"""同意開工的端點（票 69）：從 HTTP 一路走到開出程序。

程序是一支假的 claude：把收到的參數與環境寫進檔案，然後睡著。這是第一個會從端點真的開程序的測試檔，
所以 `rig` 一律先換掉 claude 的位置；拿掉那個設定的測試，要連尋找執行檔的函式一起換掉。
"""
from __future__ import annotations

import contextlib
import hashlib
import json
import os
import shutil
import sys
import threading
import time
import uuid
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from fledge_sidecar import pty_bridge
from fledge_sidecar.dispatch import files, launcher, limits, schema, view
from fledge_sidecar.dispatch import registry as registry_module
from fledge_sidecar.dispatch.compose import LaunchSnapshot, dispatcher_preamble, fingerprint
from fledge_sidecar.dispatch.registry import registry
from fledge_sidecar.paths import dir_identity
from fledge_sidecar.routes import config as config_routes
from fledge_sidecar.routes import dispatch as dispatch_routes
from fledge_sidecar.routes import sessions as sr
from test_dispatch_registry import Background
from test_dispatch_routes import EN, ZH, Rig, _assert_others_are_served, _until

_CLAUDE = """
import json, os, sys, time
where = sys.argv.pop(1)
path = f"{where}/{os.getpid()}"
with open(path + ".part", "w") as f:
    json.dump({"argv": sys.argv[1:], "env": dict(os.environ), "cwd": os.getcwd(), "pid": os.getpid()}, f)
os.rename(path + ".part", path + ".json")
time.sleep(60)
"""


class LaunchRig(Rig):
    def __init__(self, tmp_path: Path, monkeypatch) -> None:
        super().__init__(tmp_path, monkeypatch)
        self.started = self.tmp / "started"
        self.started.mkdir()
        program = self.tmp / "claude.py"
        program.write_text(_CLAUDE, encoding="utf-8")
        self.command = f"{sys.executable} {program} {self.started}"
        monkeypatch.setenv("FLEDGE_TEST_COMMAND", self.command)

    # --- 看開了什麼 ---

    def programs(self) -> list[dict]:
        """到目前為止開出來的，照先後。"""
        found = sorted(self.started.glob("*.json"), key=lambda p: p.stat().st_mtime_ns)
        return [json.loads(p.read_text(encoding="utf-8")) for p in found]

    def program(self, count: int = 1) -> dict:
        """等到剛好開了 count 個，回最後一個。"""
        _until(lambda: len(self.programs()) >= count, 10, what=f"開出 {count} 個程序")
        assert len(self.programs()) == count
        return self.programs()[-1]

    def assert_no_program(self) -> None:
        assert self.bridge.sessions == {}, "開出了 session"
        time.sleep(0.2)
        assert self.programs() == []

    # --- 端點 ---

    def ask_draft(self, lang: str = ZH, brief: str = "", client=None, **body):
        return (client or self.client).post("/api/dispatch/manual-draft", json={"lang": lang, "brief": brief} | body)

    def check_name(self, name: str):
        return self.client.post("/api/dispatch/name-check", json={"name": name})

    def draft(self, lang: str = ZH, brief: str = "", request_id: str | None = None) -> dict:
        response = self.ask_draft(lang, brief, **({} if request_id is None else {"id": request_id}))
        assert response.status_code == 200, response.text
        assert response.json()["boot_id"] == registry.boot_id
        return response.json()["item"]

    def card(self, kind: str, request_id: str = "x1", run_id: str = "", lang: str = ZH) -> dict:
        """面板上的那一張。"""
        if kind == "manual":
            return self.draft(lang)
        state = self.state(lang)
        folder = state["inbox"] if kind == "inbox" else next(
            r for r in state["runs"] if r["run_id"] == run_id)["proposals"]
        return next(i for i in folder["items"] if i["id"] == request_id)

    def post(self, *cards: dict, lang: str = ZH, attempts: list[str] | None = None, client=None, **body):
        attempts = attempts or [str(uuid.uuid4()) for _ in cards]
        items = [{"kind": c["kind"], "run_id": c["run_id"], "id": c["id"], "fingerprint": c["fingerprint"],
                  "attempt_id": a} | self._written(c) for c, a in zip(cards, attempts)]
        return (client or self.client).post(
            "/api/dispatch/launch", json={"boot_id": registry.boot_id, "lang": lang, "items": items} | body)

    @staticmethod
    def _written(card: dict) -> dict:
        """使用者自己寫的兩格，只有手動的有。`name` 不在卡片上，測試自己加。"""
        if card["kind"] != "manual":
            return {}
        return {"name": card.get("name", ""), "brief": (card["snapshot"] or {"brief": ""})["brief"]}

    def launch(self, *cards: dict, lang: str = ZH, attempts: list[str] | None = None) -> list[dict]:
        response = self.post(*cards, lang=lang, attempts=attempts)
        assert response.status_code == 200, response.text
        assert response.json()["boot_id"] == registry.boot_id
        return response.json()["results"]

    def ask_settle(self, attempt_id: str, card: dict, client=None, **body):
        ref = {name: card[name] for name in ("kind", "run_id", "id")}
        return (client or self.client).post(
            f"/api/dispatch/attempts/{attempt_id}/settle", json={"boot_id": registry.boot_id} | ref | body)

    def settle(self, attempt_id: str, card: dict) -> dict:
        response = self.ask_settle(attempt_id, card)
        assert response.status_code == 200, response.text
        return response.json()["result"]

    def real_run(self) -> str:
        """照使用者的步驟開一個總調度，回 run_id。"""
        [result] = self.launch(self.draft())
        assert result["outcome"] == "created", result
        self.program(1)
        return result["run_id"]


def _is_running(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


@pytest.fixture
def rig(tmp_path: Path, monkeypatch):
    rig = LaunchRig(tmp_path, monkeypatch)
    yield rig
    rig.cleanup()
    _until(lambda: not [p for p in rig.programs() if _is_running(p["pid"])], what="假程式都結束")


def _answer(result: dict) -> tuple[str, str | None]:
    return result["outcome"], result["code"]


def _prepare(rig: LaunchRig, kind: str, **fields) -> tuple[str, int]:
    """備好一筆請求，回（run_id, 已經開了幾個程序）。"""
    if kind == "proposal":
        run_id = rig.real_run()
        rig.write("x1", run_id, **fields)
        return run_id, 1
    if kind == "inbox":
        rig.write("x1", **fields)
    return "", 0


KINDS = ["proposal", "inbox", "manual"]


# --- 只有使用者按了才開；開的就是卡片上的 ---

def test_writing_files_alone_never_spawns(rig):
    run = rig.open_run()                       # 假的總調度，不算程序
    rig.bridge.sessions.clear()
    rig.write("p1", run.run_id)
    rig.write("i1")
    for _ in range(5):
        rig.state()
        rig.draft()
    rig.assert_no_program()


@pytest.mark.parametrize("lang", [ZH, EN])
@pytest.mark.parametrize("kind", KINDS)
def test_argv_matches_card_exactly(rig, kind, lang):
    run_id, before = _prepare(rig, kind, title="標題 — ok", brief="第一行\n\t第二行 @file \U0001f468\u200d\U0001f469\n")
    card = rig.card(kind, run_id=run_id, lang=lang)
    [result] = rig.launch(card, lang=lang)
    assert result["outcome"] == "created", result
    seen, shown = rig.program(before + 1), card["snapshot"]
    assert seen["argv"] == ["--name", shown["session_name"], "--", shown["preamble"] + shown["brief"]]
    assert seen["cwd"] == os.path.realpath(shown["project_path"])
    assert seen["env"]["CLAUDE_CONFIG_DIR"] == shown["config_dir"]
    assert "@" not in seen["argv"][-1]
    assert (result["role"], result["title"], result["project_path"], result["account"]) == (
        "worker" if kind == "proposal" else "dispatcher", card["title"], shown["project_path"], shown["account"])
    assert result["ws"] == shown["ws"] and result["run_id"] == card["run_id"]
    assert rig.bridge.live_ids() >= {result["session_id"]}


@pytest.mark.parametrize("kind", ["proposal", "inbox"])
def test_request_cannot_add_flags(rig, kind):
    run_id, before = _prepare(rig, kind, model="opus", permission_mode="bypassPermissions", account="home",
                              args=["--dangerously-skip-permissions"], brief="--help\n--model x")
    [result] = rig.launch(rig.card(kind, run_id=run_id))
    argv = rig.program(before + 1)["argv"]
    assert len(argv) == 4 and [argv[0], argv[2]] == ["--name", "--"]
    assert argv[3].endswith("--help\n--model x") and result["account"] == "work"


def test_dispatch_tabs_get_the_same_env_as_a_plain_tab(rig):
    """總調度與工作都不多拿東西：要知道的都寫在前言裡，使用者看得到。"""
    run_id = rig.real_run()
    rig.write("p1", run_id)
    [result] = rig.launch(rig.card("proposal", "p1", run_id))
    assert result["outcome"] == "created"
    dispatcher, worker = rig.program(1), rig.program(2)
    opened = rig.client.post("/api/sessions", json={"path": rig.path("app-a"), "account": "work"})
    assert opened.status_code == 200
    plain = rig.program(3)
    assert plain["argv"] == []
    assert dispatcher["env"] == plain["env"] and worker["env"] == plain["env"]


# --- 使用者看過之後變了，就不能照舊開 ---

def _replace_folder(rig: LaunchRig, name: str) -> None:
    folder = rig.root / name
    folder.rename(rig.tmp / f"old-{name}")
    folder.mkdir()


def _change(rig: LaunchRig, kind: str, run_id: str, change: str) -> None:
    name = "app-a" if kind == "proposal" else "hub"
    if change in ("title", "brief"):
        rig.write("x1", run_id or None, **{change: "換掉的內容"})
    elif change == "project":
        if kind == "proposal":
            rig.write("x1", run_id, project=rig.path("app-b"))
        else:
            rig.save_config(dispatcher_project=rig.path("app-b"))
    elif change == "config_dir":
        accounts = rig.config["accounts"] | {"work": {"config_dir": str(rig.tmp / "elsewhere"), "label": ""}}
        rig.save_config(accounts=accounts)
    elif change == "project_account":
        rig.save_config(project_overrides={rig.path(name): {"account": "home"}})
    else:
        _replace_folder(rig, name)


@pytest.mark.parametrize(("kind", "change"), [
    (kind, change) for kind in KINDS
    for change in ("title", "brief", "project", "config_dir", "project_account", "project_replaced")
    if not (kind == "manual" and change in ("title", "brief"))])
def test_change_after_card_is_stale(rig, kind, change):
    run_id, before = _prepare(rig, kind)
    card = rig.card(kind, run_id=run_id)
    assert card["blocked"] is None
    _change(rig, kind, run_id, change)
    assert _answer(rig.launch(card)[0]) == ("rejected", "stale")
    assert len(rig.bridge.live_ids()) == before
    if before == 0:
        rig.assert_no_program()


def test_switching_language_makes_the_card_stale(rig):
    card = rig.draft(ZH)
    assert _answer(rig.launch(card, lang=EN)[0]) == ("rejected", "stale")
    rig.assert_no_program()


@pytest.mark.parametrize("kind", KINDS)
def test_folder_replaced_just_before_opening(rig, monkeypatch, kind):
    """重算之後、開程序之前，專案資料夾被換成另一個：不是使用者同意的那一個，不開。"""
    run_id, before = _prepare(rig, kind)
    card = rig.card(kind, run_id=run_id)
    real = registry.launch

    def replace_first(*args):
        _replace_folder(rig, "app-a" if kind == "proposal" else "hub")
        return real(*args)

    monkeypatch.setattr(registry, "launch", replace_first)
    assert _answer(rig.launch(card)[0]) == ("failed", "spawn_failed")
    assert len(rig.bridge.live_ids()) == before


@pytest.mark.parametrize("kind", ["proposal", "inbox"])
def test_request_that_vanished_and_came_back_needs_a_new_look(rig, kind):
    """檔案不見時收回了預先配的編號，回來的是一張新卡片：拿舊的同意不能開。"""
    run_id, before = _prepare(rig, kind)
    card = rig.card(kind, run_id=run_id)
    path = rig.folder(run_id or None) / "x1.json"
    body = path.read_bytes()
    path.unlink()
    rig.state()
    path.write_bytes(body)
    assert _answer(rig.launch(card)[0]) == ("rejected", "stale")
    assert len(rig.bridge.live_ids()) == before
    assert _answer(rig.launch(rig.card(kind, run_id=run_id))[0]) == ("created", None)


@pytest.mark.parametrize("is_renumbered", [False, True])
def test_worker_keeps_its_number_when_the_file_flickers_during_launch(rig, monkeypatch, is_renumbered):
    """重算完、還沒登記時，剛好有一次讀狀態沒看到檔案而收回編號，甚至又配了新的。開出來的不變，
    之後重送也要說「處理過了」。"""
    run_id = rig.real_run()
    path = rig.write("x1", run_id)
    card, body, real = rig.card("proposal", run_id=run_id), path.read_bytes(), registry.launch

    def flicker(*args):
        path.unlink()
        read = lambda: view._Reading(ZH, view._read_config()[0], registry.view()).folder("proposal", run_id)["items"]
        assert read() == [] and (run_id, "x1") not in registry._ws
        path.write_bytes(body)
        if is_renumbered:
            assert read()[0]["snapshot"]["ws"] != card["snapshot"]["ws"]
        return real(*args)

    monkeypatch.setattr(registry, "launch", flicker)
    [created] = rig.launch(card)
    monkeypatch.setattr(registry, "launch", real)
    assert (created["outcome"], created["ws"]) == ("created", card["snapshot"]["ws"])
    assert _answer(rig.launch(card)[0]) == ("rejected", "already_handled")
    assert view.load_launch("proposal", run_id, "x1", ZH).snapshot.ws == created["ws"]
    assert rig.run(run_id)["workers"][0]["ws"] == created["ws"]
    rig.program(2)


# --- 設定與開工的先後 ---

@contextlib.contextmanager
def _launch_stuck(rig: LaunchRig, card: dict, where: str, client=None):
    """真的從端點送出一筆開工，卡在指定的地方。給（那個請求, attempt_id, 放開）。

    preparing＝握著設定檔與登記表的鎖，還沒進建立閘門；inside＝三把都握著。"""
    reached, go, attempt = threading.Event(), threading.Event(), str(uuid.uuid4())

    def pause() -> None:
        reached.set()
        assert go.wait(40)

    with pytest.MonkeyPatch.context() as patch:
        if where == "preparing":
            real_identity = launcher.dir_identity
            patch.setattr(launcher, "dir_identity", lambda path: (pause(), real_identity(path))[1])
        else:
            real_create = rig.bridge.create_session

            def create(**options):
                if options.get("tracked"):          # 一般分頁不能一起卡住
                    pause()
                return real_create(**options)
            patch.setattr(rig.bridge, "create_session", create)
        launching = Background(lambda: rig.post(card, attempts=[attempt], client=client))
        try:
            assert reached.wait(10), "沒有卡住"
            yield launching, attempt, go.set
        finally:
            go.set()
            launching.done.wait(20)


def _launched(request: Background) -> dict:
    response = request.result(20)
    assert response.status_code == 200, response.text
    return response.json()["results"][0]


@pytest.mark.parametrize("where", ["preparing", "inside"])
def test_config_change_waits_for_launch(rig, where):
    card = rig.draft()
    with _launch_stuck(rig, card, where) as (launching, _, let_go):
        body = {"path": rig.path("hub"), "account": "home"}
        changing = Background(lambda: rig.client.put("/api/config/overrides", json=body))
        assert changing.is_waiting()
        let_go()
        assert _launched(launching)["account"] == "work"
        assert changing.result(10).status_code == 200


@pytest.mark.parametrize("where", ["preparing", "inside"])
def test_clear_setting_during_first_dispatcher(rig, where):
    """第一個總調度還在建立，清除設定要等它，然後因為有活著的分頁被拒絕。"""
    with _launch_stuck(rig, rig.draft(), where) as (launching, _, let_go):
        clearing = Background(lambda: rig.set_dispatcher(""))
        assert clearing.is_waiting()
        let_go()
        assert _launched(launching)["outcome"] == "created"
        response = clearing.result(10)
    assert (response.status_code, response.json()) == (409, {"error": "dispatch_in_use"})
    assert len(rig.bridge.live_ids()) == 1


def test_launch_finishes_while_holding_the_config_lock(rig):
    """設定檔的鎖不能重複取得：重算時再拿一次就會永遠卡住。"""
    seen = []
    real = view.load_launch
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(view, "load_launch", lambda *a, **k: (seen.append(config_routes._config_lock.locked()), real(*a, **k))[1])
        request = Background(lambda: rig.launch(rig.draft()))
        assert _answer(request.result(10)[0]) == ("created", None)
    assert seen == [True]
    assert not config_routes._config_lock.locked()


# --- 失敗、重試與部分成功 ---

@pytest.mark.parametrize("kind", ["inbox", "manual"])
def test_retry_after_spawn_failed(rig, kind):
    """資料夾建好之後才發現找不到 claude：修好再同意一次，用新的編號，不會撞到上次留下的資料夾。"""
    _prepare(rig, kind)
    card = rig.card(kind)
    with pytest.MonkeyPatch.context() as patch:
        patch.delenv("FLEDGE_TEST_COMMAND")
        patch.setattr(sr.shutil, "which", lambda _name: None)      # 不換的話，會開出這台電腦真的 claude
        assert shutil.which("claude") is None
        assert _answer(rig.launch(card)[0]) == ("failed", "spawn_failed")
    rig.assert_no_program()
    assert (rig.dispatch / "runs" / card["run_id"] / "proposals").is_dir()
    assert _answer(rig.launch(card)[0]) == ("rejected", "stale")
    again = rig.card(kind)
    [result] = rig.launch(again)
    assert result["outcome"] == "created" and result["run_id"] == again["run_id"] != card["run_id"]


def test_run_dir_conflict_is_failed_without_process(rig):
    card = rig.draft()
    (rig.dispatch / "runs" / card["run_id"]).mkdir(parents=True)
    assert _answer(rig.launch(card)[0]) == ("failed", "spawn_failed")
    rig.assert_no_program()


def test_missing_and_blocked_do_not_stop_the_others(rig):
    run_id = rig.real_run()
    for name in ("gone", "broken", "fine"):
        rig.write(name, run_id)
    cards = [rig.card("proposal", name, run_id) for name in ("gone", "broken", "fine")]
    (rig.folder(run_id) / "gone.json").unlink()
    rig.write("broken", run_id, project="/nowhere")
    results = rig.launch(*cards)
    assert [_answer(r) for r in results] == [("rejected", "gone"), ("rejected", "project_missing"), ("created", None)]
    rig.program(2)


@pytest.mark.parametrize("broken", ["load_launch", "launch"])
def test_unexpected_error_in_one_does_not_stop_the_others(rig, monkeypatch, broken):
    """預期外的錯：那一筆照登記表的答案回，後面的照開。"""
    run_id = rig.real_run()
    for name in ("p1", "p2"):
        rig.write(name, run_id)
    cards, attempts = [rig.card("proposal", name, run_id) for name in ("p1", "p2")], ["a1", "a2"]
    if broken == "load_launch":
        real_load = view.load_launch
        monkeypatch.setattr(view, "load_launch", lambda kind, run, i, lang, **k: 1 / 0 if i == "p1" else real_load(kind, run, i, lang, **k))
    else:
        real_launch = registry.launch

        def launch(key, *args):
            outcome = real_launch(key, *args)
            if key[2] == "p1":
                raise MemoryError               # 紀錄已經寫好，記帳才出錯
            return outcome
        monkeypatch.setattr(registry, "launch", launch)
    first, second = rig.launch(*cards, attempts=attempts)
    assert _answer(first) == (("never_ran", None) if broken == "load_launch" else ("created", None))
    assert second["outcome"] == "created"
    assert [rig.settle(a, card) for a, card in zip(attempts, cards)] == [first, second]
    rig.program(2 if broken == "load_launch" else 3)


@pytest.mark.parametrize("broken", [False, True])
def test_reused_attempt_never_gets_the_other_cards_result(rig, monkeypatch, broken):
    """兩張卡片用了同一個嘗試編號：第二張不論正常拒絕、途中出錯，或回應遺失後再問，都不能說成開好了。"""
    mine, theirs = rig.draft(), rig.draft()
    [created] = rig.launch(mine, attempts=["same"])
    if broken:
        real = view.load_launch
        monkeypatch.setattr(view, "load_launch", lambda kind, run, i, lang, **k: 1 / 0 if i == theirs["id"] else real(kind, run, i, lang, **k))
    [refused] = rig.launch(theirs, attempts=["same"])
    assert _answer(refused) == ("rejected", "attempt_cancelled") and refused["session_id"] is None
    assert _answer(rig.settle("same", theirs)) == ("rejected", "attempt_cancelled")
    assert rig.settle("same", mine) == created
    rig.program(1)


def test_ended_proposal_is_still_read_in_full_when_agreed(rig, monkeypatch):
    """面板上略過檢查只為了顯示。同意時一定重新完整檢查，然後才說這一輪已經結束。"""
    run_id = rig.real_run()
    rig.write("p1", run_id)
    card = rig.card("proposal", "p1", run_id)
    assert rig.end(run_id).status_code == 200
    checked, real = [], schema._brief_problem
    monkeypatch.setattr(schema, "_brief_problem", lambda brief: checked.append(brief) or real(brief))
    rig.state()
    assert checked == []
    assert _answer(rig.launch(card)[0]) == ("rejected", "run_ended")
    assert checked == ["交接內容"]
    rig.program(1)


def test_partial_success_keeps_order(rig):
    run_id = rig.real_run()
    for number in range(5):
        rig.write(f"p{number}", run_id)
    cards = [rig.card("proposal", f"p{number}", run_id) for number in range(5)]
    results = rig.launch(*cards)
    assert [_answer(r) for r in results] == [("created", None)] * 3 + [("rejected", "run_quota")] * 2
    assert [r["title"] for r in results] == [f"標題 p{number}" for number in range(5)]
    rig.program(4)


def test_ended_run_proposals_are_rejected(rig):
    run_id = rig.real_run()
    rig.write("p1", run_id)
    card = rig.card("proposal", "p1", run_id)
    assert rig.end(run_id).status_code == 200
    assert _answer(rig.launch(card)[0]) == ("rejected", "run_ended")
    rig.program(1)


# --- 回應遺失、重送 ---

def test_lost_response_then_settle(rig):
    card = rig.draft()
    [created] = rig.launch(card, attempts=["a1"])
    assert rig.settle("a1", card) == created and created["outcome"] == "created"
    assert rig.launch(card, attempts=["a1"]) == [created]                   # 同一次點按重送
    assert _answer(rig.launch(card, attempts=["a2"])[0]) == ("rejected", "already_handled")
    rig.program(1)


@pytest.mark.parametrize("kind", ["inbox", "manual"])
@pytest.mark.parametrize("fails", [False, True])
def test_result_is_found_after_the_reserved_run_id_changed(rig, monkeypatch, kind, fails):
    """收件匣與手動的 run_id 是預先配的，開過就換。用哪一個來問，都是同一張卡片、同一個答案。"""
    if kind == "inbox":
        rig.write("x1")
    card = rig.card(kind)
    if fails:
        monkeypatch.setattr(launcher, "dir_identity", lambda _path: None)
    [result] = rig.launch(card, attempts=["a1"])
    assert _answer(result) == (("failed", "spawn_failed") if fails else ("created", None))
    assert rig.settle("a1", card) == rig.settle("a1", card | {"run_id": "another"}) == result


def test_settle_before_launch_then_late_launch(rig):
    card = rig.draft()
    assert _answer(rig.settle("a1", card)) == ("never_ran", None)
    assert _answer(rig.launch(card, attempts=["a1"])[0]) == ("rejected", "attempt_cancelled")
    rig.assert_no_program()
    assert _answer(rig.launch(card, attempts=["a2"])[0]) == ("created", None)


def test_settled_answer_does_not_change_with_the_file(rig):
    run_id = rig.real_run()
    rig.write("p1", run_id)
    card = rig.card("proposal", "p1", run_id)
    [created] = rig.launch(card, attempts=["a1"])
    rig.write("p1", run_id, brief="換了內容")
    assert rig.launch(card, attempts=["a1"]) == [created] and rig.settle("a1", card) == created
    (rig.folder(run_id) / "p1.json").unlink()
    assert rig.launch(card, attempts=["a1"]) == [created] and rig.settle("a1", card) == created
    rig.program(2)


def test_same_card_twice_in_one_request_opens_once(rig):
    card = rig.draft()
    results = rig.launch(card, card)
    assert [_answer(r) for r in results] == [("created", None), ("rejected", "already_handled")]
    rig.program(1)


# --- inbox 與手動 ---

def test_inbox_creates_dispatcher_and_keeps_file(rig):
    path = rig.write("x1")
    before, card = path.read_bytes(), rig.card("inbox")
    [result] = rig.launch(card)
    assert (result["outcome"], result["run_id"]) == ("created", card["run_id"])
    assert (rig.dispatch / "runs" / card["run_id"] / "proposals").is_dir()
    assert path.read_bytes() == before
    state = rig.state()
    assert state["inbox"]["items"] == [] and [r["run_id"] for r in state["runs"]] == [card["run_id"]]


@pytest.mark.parametrize("where", ["preparing", "inside"])
def test_inbox_replaced_while_opening_is_not_lost(rig, where):
    """開的是同意的那一份；途中換進去的新內容還看得到。"""
    rig.write("x1", brief="同意的內容")
    card = rig.card("inbox")
    with _launch_stuck(rig, card, where) as (launching, _, let_go):
        rig.write("x1", brief="之後換掉的")
        let_go()
        assert _launched(launching)["outcome"] == "created"
    assert rig.program(1)["argv"][-1].endswith("同意的內容")
    assert rig.inbox()["x1"]["blocked"] == "id_reused"


def test_manual_draft_then_launch_uses_same_run_id(rig):
    card, other = rig.draft(), rig.draft()
    assert (card["kind"], card["state"], card["blocked"], card["title"]) == ("manual", "pending", None, "")
    assert card["id"] != other["id"] and card["run_id"] != other["run_id"]
    [result] = rig.launch(card)
    assert result["run_id"] == card["run_id"]
    assert _answer(rig.launch(card)[0]) == ("rejected", "already_handled")
    assert rig.launch(other)[0]["run_id"] == other["run_id"]             # 同時可以有兩輪


# --- 新的總調度：使用者自己寫的名字與第一句話 ---

@pytest.fixture
def spawned(rig, monkeypatch):
    """在真的建立程序的那一下攔住，回（指令, 工作目錄, 環境變數）。每次從乾淨的登記表、固定的編號開始。"""
    seen: list[tuple] = []

    def stop(_control, *asked):
        seen.append(asked)
        raise RuntimeError("stop here")

    monkeypatch.setattr(pty_bridge, "_spawn_tracked", stop)
    monkeypatch.setattr(registry_module, "new_id", lambda prefix="", length=12: prefix + "0" * length)

    def spawn(name: str, brief: str) -> tuple:
        registry_module.reset_for_tests()
        shutil.rmtree(rig.dispatch / "runs", ignore_errors=True)
        [result] = rig.launch(rig.draft(brief=brief, request_id="m1") | {"name": name})
        assert (_answer(result), result["title"]) == (("failed", "start_lost"), name)
        return seen[-1]
    return spawn


def test_empty_fields_change_nothing(rig):
    """兩格都沒填：快照、前言與指紋都和還沒有這兩格時相同。"""
    card = rig.draft()
    snapshot = LaunchSnapshot(
        role="dispatcher", run_id=card["run_id"], ws=None, project_path=rig.path("hub"),
        project_identity=dir_identity(rig.path("hub")), account="work", config_dir=str(rig.tmp / "claude-work"),
        session_name=f"dispatcher-{card['run_id']}",
        preamble=dispatcher_preamble(ZH, run_id=card["run_id"], has_brief=False,
                                     run_dir=str(rig.dispatch / "runs" / card["run_id"])), brief="")
    assert card["snapshot"] == {name: getattr(snapshot, name) for name in card["snapshot"]}
    assert card["fingerprint"] == fingerprint("manual", card["run_id"], card["id"], "", snapshot)
    assert card["title"] == ""
    assert rig.draft(brief=" \r\n\u3000", request_id=card["id"]) == card          # 只有空白也算沒寫


@pytest.mark.parametrize("lang, preamble, mark", [
    (ZH, "7ef64fe741662df6aaf8620ec0adf15e0ed9dc38b7940fe931f8e456d3a86c81", "27873d84f6ae2e3e01750208092cbbd6f0fd52e68dbb0bb8f147d93156375997"),
    ("en", "08a78b94fd713e563e1327bc86f3de50ce907e1d915a773364299ddf5986192c", "3600fa32cbd93c11467487eb9e1155683a7dbaf2170173c0a0b6a787f16d7945"),
], ids=["zh", "en"])
def test_blank_draft_is_what_it_was_before_the_two_fields(lang, preamble, mark):
    """這幾個值是加上兩格之前的版本（82edcf8）算出來的，不是現在的程式：兩邊一起改掉也看得出來。
    有意改前言時才更新。"""
    text = dispatcher_preamble(lang, run_id="0" * 12, run_dir="/runs/x", has_brief=False)
    snapshot = LaunchSnapshot("dispatcher", "0" * 12, None, "/p/hub", (1, 2), "work", "/c", "dispatcher-" + "0" * 12, text, "")
    assert hashlib.sha256(text.encode()).hexdigest() == preamble
    assert fingerprint("manual", "0" * 12, "m1", "", snapshot) == mark


@pytest.mark.parametrize("brief, kept", [
    ("-x --help", "-x --help"), ("/help", "/help"), ("第一行\r\n第二行", "第一行\n第二行"),
    ("看 @README.md", "看 ＠README.md"), ("\U0001f468\u200d\U0001f469 好", "\U0001f468\u200d\U0001f469 好"), ("字" * 8000, "字" * 8000),
], ids=["dash", "slash", "crlf", "at", "emoji", "8000"])
def test_first_message_reaches_the_program_as_shown(rig, brief, kept):
    card = rig.draft(brief=brief)
    assert card["snapshot"]["brief"] == kept
    assert _answer(rig.launch(card | {"name": "地端AI"})[0]) == ("created", None)
    assert rig.program(1)["argv"] == ["--name", f"dispatcher-{card['run_id']}", "--", card["snapshot"]["preamble"] + kept]


@pytest.mark.parametrize("brief, code", [("字" * 8001, "brief_too_long"), ("a\u200bb", "brief_has_control")], ids=["long", "hidden"])
def test_unusable_first_message_is_blocked(rig, brief, code):
    card = rig.draft(brief=brief)
    assert (card["blocked"], card["snapshot"]) == (code, None)
    item = {name: card[name] for name in ("kind", "run_id", "id", "fingerprint")}
    response = rig.client.post("/api/dispatch/launch", json={"boot_id": registry.boot_id, "lang": ZH, "items": [
        item | {"attempt_id": "a1", "name": "", "brief": brief}]})
    assert _answer(response.json()["results"][0]) == ("rejected", code)
    rig.assert_no_program()


def test_changed_first_message_is_stale(rig):
    card = rig.draft(brief="內容A")
    forged = card | {"snapshot": card["snapshot"] | {"brief": "內容B"}}
    assert _answer(rig.launch(forged)[0]) == ("rejected", "stale")
    rig.assert_no_program()


@pytest.mark.parametrize("raw", ["看 @README.md", "一\r\n二", " \n"], ids=["at", "crlf", "blank"])
def test_opened_draft_asked_again_with_the_same_words_is_not_a_reused_number(rig, raw):
    """開工時送回來的是整理過的字，再要草稿時是原文：有效的內容相同就是同一份。"""
    card = rig.draft(brief=raw)
    assert rig.launch(card)[0]["outcome"] == "created"
    assert rig.draft(brief=raw, request_id=card["id"])["blocked"] is None
    assert rig.draft(brief=card["snapshot"]["brief"], request_id=card["id"])["blocked"] is None
    assert rig.draft(brief=raw + "別的", request_id=card["id"])["blocked"] == "id_reused"


def test_proposal_digest_still_tells_at_signs_apart(rig):
    """收件匣與提案有檔案在：內容換了一個字就是換過，不因為送出去會一樣就當成沒換。"""
    rig.write("x1", brief="看 @x")
    assert rig.launch(rig.card("inbox"))[0]["outcome"] == "created"
    rig.write("x1", brief="看 ＠x")
    assert {name: card["blocked"] for name, card in rig.inbox().items()} == {"x1": "id_reused"}


def test_updating_keeps_the_numbers(rig):
    """按「更新內容」：同一張卡片換一版，舊的那一版不能再開。"""
    first = rig.draft(brief="內容A")
    second = rig.draft(brief="內容B", request_id=first["id"])
    assert (second["id"], second["run_id"]) == (first["id"], first["run_id"])
    assert second["fingerprint"] != first["fingerprint"]
    [result] = rig.launch(second)
    assert (result["outcome"], result["run_id"]) == ("created", first["run_id"])


@pytest.mark.parametrize("name", ["整理週報", "x" * 12, "x" * 13, "a\nb", "a\u200bb", "看 @x", "`x`", "/clear", " ", " " * 13],
                         ids=["ok", "12", "13", "newline", "hidden", "at", "tick", "command", "blank", "long-blank"])
def test_name_check_and_launch_agree(rig, name):
    answer = rig.check_name(name).json()
    [result] = rig.launch(rig.draft() | {"name": name})
    assert answer["max"] == 12
    if answer["problem"] is None:
        assert (result["outcome"], result["title"]) == ("created", answer["name"])
    else:
        assert (*_answer(result), result["title"], answer["name"]) == ("rejected", "title_invalid", "", "")
        rig.assert_no_program()


def test_name_never_reaches_the_program(rig, spawned):
    calls = [spawned(name, "看 @README.md") for name in ("", "地端AI", "weekly")]
    assert calls[0] == calls[1] == calls[2]
    command, _cwd, env = calls[0]
    assert command[-1].endswith("看 ＠README.md") and "CLAUDE_CONFIG_DIR" in env


@pytest.mark.parametrize("extra", [{"name": ""}, {"name": None}, {"brief": ""}, {"brief": None}], ids=["n", "n-null", "b", "b-null"])
@pytest.mark.parametrize("kind", ["proposal", "inbox"])
def test_only_manual_launch_may_carry_content(rig, kind, extra):
    item = {"kind": kind, "run_id": "r1", "id": "x1", "fingerprint": "f", "attempt_id": "a1"}
    assert rig.post(items=[item]).status_code == 200                # 沒帶的照常處理
    assert rig.post(items=[item | extra]).status_code == 422
    rig.assert_no_program()


@pytest.mark.parametrize("size, status", [(131_072, 200), (131_073, 422)])
def test_oversized_text_is_refused(rig, size, status):
    """以字元計，不是位元組。"""
    text, card = "字" * size, rig.draft()
    item = {name: card[name] for name in ("kind", "run_id", "id", "fingerprint")}
    assert rig.check_name(text).status_code == status
    assert rig.ask_draft(brief=text).status_code == status
    for number, field in enumerate(("name", "brief")):
        assert rig.post(items=[item | {"attempt_id": f"a{number}", field: text}]).status_code == status
    rig.assert_no_program()


@pytest.mark.parametrize("body", [{"brief": None}, {"brief": "a\ud800"}, {"id": "../x"}, {"name": "x"}, {"lang": "fr"}],
                         ids=["null", "surrogate", "id", "name", "lang"])
def test_invalid_draft_request_is_refused(rig, body):
    # 自己轉成 ASCII：半個字元不能直接編成 UTF-8
    response = rig.client.post("/api/dispatch/manual-draft", content=json.dumps({"lang": ZH, "brief": ""} | body),
                               headers={"Content-Type": "application/json"})
    assert (response.status_code, response.json()) == (422, {"boot_id": registry.boot_id, "error": "invalid_request"})


def test_draft_and_name_check_leave_nothing_behind(rig):
    for _ in range(3):
        rig.draft(brief="內容")
        assert rig.check_name("地端AI").json() == {"name": "地端AI", "problem": None, "max": 12}
    assert rig.state()["runs"] == [] and not (rig.dispatch / "runs").exists()
    rig.assert_no_program()


def test_name_check_does_not_wait_for_anything(rig):
    """草稿與開工的名額都滿、設定檔的鎖被握著、設定檔也讀不到時，照常回答。"""
    rig.config_path.unlink()
    turns = [dispatch_routes._draft_turn, *[dispatch_routes._launch_turns] * 6, config_routes._config_lock, registry._lock]
    with contextlib.ExitStack() as held:
        for turn in turns:
            held.enter_context(turn)
        assert rig.ask_draft().status_code == 503
        assert Background(lambda: rig.check_name("地端AI")).result(5).status_code == 200


def test_panel_knows_the_name_of_each_dispatcher(rig):
    rig.write("x1", title="標" * 80)
    named, plain = rig.launch(rig.draft() | {"name": "地端AI"}), rig.launch(rig.draft())
    asked = rig.launch(rig.card("inbox"))
    want = {named[0]["run_id"]: "地端AI", plain[0]["run_id"]: "", asked[0]["run_id"]: "標" * 80}
    assert {r["run_id"]: r["dispatcher"]["title"] for r in rig.state()["runs"]} == want
    assert rig.end(named[0]["run_id"]).status_code == 200
    _until(lambda: not rig.run(named[0]["run_id"])["dispatcher"]["alive"], what="總調度結束")
    assert rig.run(named[0]["run_id"])["dispatcher"]["title"] == "地端AI"


# --- 沒啟用、參數不對、重啟過 ---

def _ask_all(rig: LaunchRig, card: dict, **body) -> list:
    return [rig.post(card, **body), rig.ask_settle("a1", card, **body)]


def test_disabled_rejects_launch_and_draft(rig):
    card = rig.draft()
    rig.save_config(dispatcher_project="")
    draft = rig.ask_draft()
    for response in (rig.post(card), draft):
        assert (response.status_code, response.json()) == (400, {"boot_id": registry.boot_id, "error": "disabled"})
    rig.assert_no_program()


def test_broken_config_is_not_the_same_as_disabled(rig):
    card = rig.draft()
    rig.config_path.write_text("{", encoding="utf-8")
    assert rig.draft()["blocked"] == "config_unreadable"
    assert _answer(rig.launch(card)[0]) == ("rejected", "config_unreadable")
    rig.assert_no_program()


def test_boot_id_mismatch_runs_nothing(rig):
    for response in _ask_all(rig, rig.draft(), boot_id="old"):
        assert (response.status_code, response.json()) == (409, {"boot_id": registry.boot_id, "error": "boot_changed"})
    assert registry._attempts == {}
    rig.assert_no_program()


BAD = {"kind": "other", "id": "../x", "run_id": "A", "attempt_id": "a b", "fingerprint": "x" * 200}


@pytest.mark.parametrize("field", [*BAD, "newline", "extra", "none", "seven", "same-attempt", "lang"])
def test_invalid_launch_is_refused_whole(rig, field):
    card = rig.draft()
    item = {"kind": "manual", "run_id": card["run_id"], "id": card["id"], "fingerprint": card["fingerprint"], "attempt_id": "a1"}
    items, lang = [item], ZH
    if field in BAD:
        item[field] = BAD[field]
    elif field == "newline":
        item["attempt_id"] = "a1\n"
    elif field == "extra":
        item["model"] = "opus"
    elif field == "none":
        items = []
    elif field == "seven":
        items = [item | {"attempt_id": f"a{n}"} for n in range(limits.LAUNCH_BATCH_MAX + 1)]
    elif field == "same-attempt":                    # 每一筆各有結果，要分得出是誰的
        other = rig.draft()
        items = [item, item | {name: other[name] for name in ("run_id", "id", "fingerprint")}]
    else:
        lang = "fr"
    response = rig.client.post("/api/dispatch/launch", json={"boot_id": registry.boot_id, "lang": lang, "items": items})
    assert (response.status_code, response.json()) == (422, {"boot_id": registry.boot_id, "error": "invalid_request"})
    assert registry._attempts == {}
    rig.assert_no_program()


@pytest.mark.parametrize("attempt_id", ["A", "a%20b", "a" * 65, "a%0A"])
def test_invalid_attempt_id_is_not_remembered(rig, attempt_id):
    """登記表會一直記著問過的編號。"""
    assert rig.ask_settle(attempt_id, rig.draft()).status_code == 422 and registry._attempts == {}


@pytest.mark.parametrize("field", ["kind", "id", "run_id"])
def test_settle_must_say_which_card(rig, field):
    card = rig.draft()
    assert rig.ask_settle("a1", card, **{field: BAD[field]}).status_code == 422
    ref = {name: card[name] for name in ("kind", "run_id", "id") if name != field}
    missing = rig.client.post("/api/dispatch/attempts/a1/settle", json={"boot_id": registry.boot_id} | ref)
    assert missing.status_code == 422 and registry._attempts == {}


# --- 一筆開工卡住時 ---

def _ask_settle(rig: LaunchRig, client: TestClient, attempt_id: str, card: dict) -> Background:
    return Background(lambda: rig.ask_settle(attempt_id, card, client))


def _finished(request: Background) -> Background:
    assert request.done.wait(5), "滿了還在等，沒有立刻回答"
    return request


def _is_busy(request: Background) -> bool:
    if not request.done.is_set() or request.result().status_code != 503:
        return False
    assert request.result().json() == {"boot_id": registry.boot_id, "error": "busy"}
    return True


@pytest.mark.parametrize("where", ["preparing", "inside"])
def test_many_settles_do_not_hold_up_others_and_all_get_answers(rig, where):
    """前端沒收到結果會一直重問，每一個都要等那筆開工。放行之後，每一筆都問得到自己的結果。"""
    run_id = rig.real_run()
    names = ("made", "refused", "failed", "stuck", "later")
    for name in names:
        rig.write(name, run_id)
    cards = {name: rig.card("proposal", name, run_id) for name in names}
    known = {"made": rig.launch(cards["made"], attempts=["made"])[0]}
    rig.write("refused", run_id, brief="換了")
    known["refused"] = rig.launch(cards["refused"], attempts=["refused"])[0]
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(launcher, "dir_identity", lambda _path: None)
        known["failed"] = rig.launch(cards["failed"], attempts=["failed"])[0]
    known["never"] = rig.settle("never", cards["later"])
    assert [_answer(k) for k in known.values()] == [
        ("created", None), ("rejected", "stale"), ("failed", "spawn_failed"), ("never_ran", None)]

    with TestClient(rig.app) as client:
        with _launch_stuck(rig, cards["stuck"], where, client) as (launching, attempt, let_go):
            about = {name: cards[name] for name in ("made", "refused", "failed")}
            about |= {"never": cards["later"], attempt: cards["stuck"]}
            names = [*known, attempt]
            asked = [(names[n % 5], _ask_settle(rig, client, names[n % 5], about[names[n % 5]])) for n in range(60)]
            _until(lambda: sum(_is_busy(r) for _, r in asked) == 56, what="四個在等，其他的立刻回 busy")
            _assert_others_can_read(client)
            assert sum(not r.done.is_set() for _, r in asked) == 4 and not launching.done.is_set()
            assert _is_busy(_finished(_ask_settle(rig, client, "later", cards["later"])))
            if where == "inside":            # 準備中的那一段握著設定檔的鎖，開一般分頁不受影響
                _assert_others_are_served(rig, client)
            let_go()
            known[attempt] = _launched(launching)
        assert known[attempt]["outcome"] == "created"
        for name, request in asked:
            if _is_busy(request):            # 忙＝沒有執行：重問一次要有答案，而且不能被記成「沒有執行過」
                request = _ask_settle(rig, client, name, about[name])
            assert request.result(10).json()["result"] == known[name], name
        # 說忙的那次沒有執行，也不能記成「問過了、沒有執行過」：之後才送到的開工要照常開
        late = rig.post(cards["later"], attempts=["later"], client=client).json()["results"][0]
        assert _answer(late) == ("created", None)


def _assert_others_can_read(client: TestClient) -> None:
    for path in ("/api/health", "/api/config"):
        assert Background(lambda path=path: client.get(path)).result(2).status_code == 200


def test_every_kind_of_waiting_has_its_own_places(rig):
    """一筆開工卡住，把其他開工、查結果、草稿、讀狀態各自占滿：互相不擠，一般請求也照常。"""
    run_id = rig.real_run()
    rig.write("stuck", run_id)
    card, spare = rig.card("proposal", "stuck", run_id), rig.draft()
    remembered = set(registry._attempts)
    with TestClient(rig.app) as client:
        with _launch_stuck(rig, card, "inside", client) as (launching, attempt, let_go):
            def ask(kind: str, number: int):
                if kind == "launch":
                    return rig.post(spare, attempts=[f"extra-{number}"], client=client)
                if kind == "settle":
                    return rig.ask_settle(attempt, card, client)
                if kind == "end":
                    return client.post(f"/api/dispatch/runs/{run_id}/end", json={"boot_id": registry.boot_id})
                return rig.ask_draft(client=client) if kind == "draft" else client.get("/api/dispatch/state", params={"lang": ZH})

            # 一筆已經卡著，所以開工只剩 5 個位置
            places = {"launch": 5, "settle": 4, "draft": 1, "state": 1}
            asked = {kind: [Background(lambda k=kind, n=n: ask(k, n)) for n in range(count + 3)]
                     for kind, count in places.items()}
            ends = [Background(lambda: ask("end", 0)) for _ in range(10)]
            for kind, count in places.items():
                _until(lambda k=kind: sum(_is_busy(r) for r in asked[k]) == 3, what=f"{kind} 滿了就說忙")
            time.sleep(0.2)
            for kind, count in places.items():
                assert sum(not r.done.is_set() for r in asked[kind]) == count, kind
            assert not [e for e in ends if e.done.is_set()]
            _assert_others_are_served(rig, client)
            turned_away = {f"extra-{n}" for n, r in enumerate(asked["launch"]) if _is_busy(r)}
            let_go()
            assert _launched(launching)["outcome"] == "created"
        for requests in [*asked.values(), ends]:
            for request in requests:
                assert request.result(20).status_code == 200 or _is_busy(request)
    # 說忙的沒有任何副作用：登記表沒看過它，其他的恰好開一個
    seen = set(registry._attempts) | {r.outcome.attempt_id for r in registry._settled.values()}
    assert not turned_away & seen and len(turned_away) == 3
    assert remembered <= seen
    outcomes = [r.result().json()["results"][0]["outcome"] for r in asked["launch"] if not _is_busy(r)]
    assert sorted(outcomes) == ["created", *["rejected"] * 4]


# ---- 「可能已經處理過」的提醒（票 102）----

def test_reminder_that_appears_after_reading_needs_another_look(rig):
    """使用者看的時候沒有提醒，按下確認時已經該有了：不能開，要重新看過。內容從頭到尾都一樣。"""
    assert rig.client.get("/api/dispatch/state", params={"lang": ZH}).json()["inbox"]["items"] == []
    path = rig.write("x1")
    seen = rig.card("inbox")
    assert seen["maybe_processed"] is False

    an_hour_ago = time.time() - 3600
    os.utime(path, (an_hour_ago, an_hour_ago))
    [result] = rig.launch(seen)
    assert (result["outcome"], result["code"]) == ("rejected", "stale")
    rig.assert_no_program()

    again = rig.card("inbox")
    assert again["maybe_processed"] is True
    assert again["snapshot"]["brief"] == seen["snapshot"]["brief"]
    [result] = rig.launch(again)
    assert result["outcome"] == "created"


def _touch(path: Path, seconds_from_now: float) -> None:
    when = time.time() + seconds_from_now
    os.utime(path, (when, when))


def test_reminder_that_goes_away_needs_another_look(rig):
    """反過來也一樣：看的時候有提醒，現在沒有了。"""
    assert rig.inbox() == {}
    path = rig.write("x1", mtime=time.time() - 3600)
    seen = rig.card("inbox")
    assert seen["maybe_processed"] is True

    _touch(path, 0)
    assert _answer(rig.launch(seen)[0]) == ("rejected", "stale")
    rig.assert_no_program()
    assert rig.card("inbox")["maybe_processed"] is False


@pytest.mark.parametrize("before, after, reminded", [(0, 60, False), (-7200, -3600, True)], ids=["new", "old"])
def test_file_time_alone_does_not_ask_for_another_look(rig, before, after, reminded):
    """檔案的時間變了、提醒沒有變：指紋不變，照樣開得了。放進去的是「有沒有提醒」，不是時間。"""
    assert rig.inbox() == {}
    path = rig.write("x1")
    _touch(path, before)
    seen = rig.card("inbox")
    _touch(path, after)
    again = rig.card("inbox")
    assert seen["maybe_processed"] is again["maybe_processed"] is reminded
    assert seen["mtime"] != again["mtime"] and seen["fingerprint"] == again["fingerprint"]
    assert rig.launch(seen)[0]["outcome"] == "created"


def test_proposals_never_depend_on_the_file_time(rig):
    run_id = rig.real_run()
    path = rig.write("x1", run_id)
    seen = rig.card("proposal", run_id=run_id)
    _touch(path, -3600)
    again = rig.card("proposal", run_id=run_id)
    assert seen["maybe_processed"] is again["maybe_processed"] is False
    assert rig.launch(seen)[0]["outcome"] == "created"


@pytest.mark.parametrize("age", [0, -3600], ids=["new", "old"])
def test_card_and_recheck_give_the_same_reminder(rig, age):
    """建立卡片和按下確認用同一個判斷。"""
    assert rig.inbox() == {}
    _touch(rig.write("x1"), age)
    card = rig.card("inbox")
    loaded = view.load_launch("inbox", "", "x1", ZH)
    assert loaded.fingerprint == card["fingerprint"]
    assert loaded.maybe_processed is card["maybe_processed"] is (age < 0)


def test_request_pushed_off_the_list_can_be_confirmed_once_it_is_listed_again(rig):
    """時間變舊之後排到第 21 筆，清單上看不到它：一樣不能開；別的處理掉、又列出來了就能重新確認。"""
    assert rig.inbox() == {}
    others = [rig.write(f"o{i}", mtime=time.time() - 60) for i in range(limits.INBOX_MAX)]
    path = rig.write("x1")
    seen = rig.card("inbox")
    _touch(path, -3600)
    assert _answer(rig.launch(seen)[0]) == ("rejected", "stale")
    rig.assert_no_program()
    state = rig.state()["inbox"]
    assert "x1" not in {i["id"] for i in state["items"]} and state["truncated"] is True

    others[0].unlink()
    again = rig.card("inbox")
    assert again["maybe_processed"] is True
    assert rig.launch(again)[0]["outcome"] == "created"


def test_answers_after_it_was_started_and_the_reminder_changed(rig):
    """開成之後提醒才變：同一次送出照原本的答案；另一次拿舊卡片送，說內容變了。都不會再開一個。"""
    assert rig.inbox() == {}
    path = rig.write("x1")
    seen = rig.card("inbox")
    [first] = rig.launch(seen, attempts=["first"])
    assert first["outcome"] == "created"
    rig.program(1)

    assert _answer(rig.launch(seen)[0]) == ("rejected", "already_handled")      # 提醒還沒變
    _touch(path, -3600)
    assert rig.launch(seen, attempts=["first"]) == [first]
    assert _answer(rig.launch(seen)[0]) == ("rejected", "stale")
    assert rig.settle("first", seen) == first

    [second] = rig.launch(seen, attempts=["second"])
    assert _answer(second) == ("rejected", "stale")
    assert rig.settle("second", seen) == second
    now = view.load_launch("inbox", "", "x1", ZH)           # 開成過的不再列出來，直接問現在的指紋
    assert _answer(rig.launch(seen | {"fingerprint": now.fingerprint})[0]) == ("rejected", "already_handled")
    assert registry.view().outcomes[("inbox", "", "x1")].outcome == "created"
    rig.program(1)
