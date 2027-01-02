"""調度的狀態與結束一輪的端點（票 68）。

登記表多半用假程序：這裡要看的是「檔案、設定、登記表」怎麼組成畫面，不是程序本身。要看真的關閉與
收尾的，才開真的子程序（`Rig.start`）。

`TestClient` 會等背景工作做完才返回，所以「多快回應」量的是最後一段內容送出的時刻（`Rig.end_timed`）。
"""
import ast
import asyncio
import contextlib
import errno
import json
import logging
import os
import signal
import socket
import threading
import time
import unicodedata
import weakref
from dataclasses import asdict
from pathlib import Path

import anyio.to_thread
import pytest
import uvicorn
from fastapi.testclient import TestClient

from fledge_sidecar import project_scanner, pty_bridge
from fledge_sidecar.app import create_app
from fledge_sidecar.app_config import AppConfig
from fledge_sidecar.dispatch import attention, files, limits, schema, view
from fledge_sidecar.dispatch.compose import content_digest, fingerprint
from fledge_sidecar.dispatch.registry import Outcome, registry
from fledge_sidecar.paths import dir_identity
from fledge_sidecar.pty_bridge import PtyBridge
from fledge_sidecar.routes import dispatch as dispatch_routes
from fledge_sidecar.routes import sessions as sr
from test_dispatch_registry import Background, FakeSession
from test_sessions import _until

ZH, EN = "zh-TW", "en"
IGNORES_HANGUP = "trap '' HUP\nwhile :; do sleep 0.05; done\n"


class Rig:
    """tmp 裡的設定檔、專案與調度資料夾，加上全新的 bridge。

        projects/hub（總調度）、projects/app-a、projects/app-b   ← 根目錄，帳號 work
    """

    def __init__(self, tmp_path: Path, monkeypatch) -> None:
        self.tmp = tmp_path.resolve()
        self.monkeypatch = monkeypatch
        self.root = self.tmp / "projects"
        for name in ("hub", "app-a", "app-b"):
            (self.root / name).mkdir(parents=True)
        self.dispatch = self.tmp / "dispatch"
        self.dispatch.mkdir()
        self.config_path = self.tmp / "config.json"
        self.config = {
            "version": 1,
            "accounts": {name: {"config_dir": str(self.tmp / f"claude-{name}"), "label": ""}
                         for name in ("work", "home")},
            "roots": [{"path": str(self.root), "default_account": "work"}],
            "manual_projects": [],
            "project_overrides": {},
            "dispatcher_project": self.path("hub"),
        }
        self.save_config()
        self.activity = self.tmp / "activity.jsonl"
        monkeypatch.setenv("FLEDGE_CONFIG_PATH", str(self.config_path))
        monkeypatch.setenv("FLEDGE_DISPATCH_DIR", str(self.dispatch))
        monkeypatch.setenv("FLEDGE_ACCOUNT_ACTIVITY", str(self.activity))
        self.bridge = PtyBridge(on_close=sr._on_close)
        monkeypatch.setattr(sr, "_bridge", self.bridge)
        self.app = create_app()
        # 不用 with：結束時會把登記表標成正在關閉。伺服器出錯要看到 500，不是把例外拋進測試
        self.client = TestClient(self.app, raise_server_exceptions=False)
        self.fakes: dict[str, FakeSession] = {}
        self.real: list[pty_bridge.Session] = []
        self._attempts = 0

    def path(self, name: str) -> str:
        return str(self.root / name)

    def save_config(self, **changes) -> None:
        self.config.update(changes)
        self.config_path.write_text(json.dumps(self.config), encoding="utf-8")

    # --- 請求檔 ---

    def folder(self, run_id: str | None = None) -> Path:
        """None＝inbox。"""
        return self.dispatch / "runs" / run_id / "proposals" if run_id else self.dispatch / "inbox"

    def write(self, request_id: str, run_id: str | None = None, *, mtime: float | None = None,
              **fields) -> Path:
        body = {"id": request_id, "title": f"標題 {request_id}", "brief": "交接內容"}
        if run_id:
            body["project"] = self.path("app-a")
        folder = self.folder(run_id)
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / f"{request_id}.json"
        path.write_text(json.dumps(body | fields), encoding="utf-8")
        if mtime is not None:
            os.utime(path, (mtime, mtime))
        return path

    # --- 開工（票 69 的端點還沒有，這裡照它要做的順序：重算、登記）---

    def fake(self, session_id: str) -> FakeSession:
        self.fakes[session_id] = FakeSession(session_id)
        return self.fakes[session_id]

    def agree(self, kind: str, request_id: str, run_id: str = "", *, lang: str = ZH, spawn=None) -> Outcome:
        """同意一筆；預設開假程序。"""
        loaded = view.load_launch(kind, run_id, request_id, lang)
        assert loaded is not None and loaded.blocked is None, loaded
        self._attempts += 1
        return registry.launch(
            loaded.key, f"attempt-{self._attempts}", loaded.snapshot, loaded.title, loaded.digest,
            loaded.stamp, spawn or (lambda _s, sid, gate: gate(lambda: self.fake(sid))))

    def lose(self, kind: str, request_id: str, run_id: str = "") -> Outcome:
        """進了閘門卻沒拿到程序：start_lost。"""
        def broken():
            raise OSError("no pty")
        outcome = self.agree(kind, request_id, run_id, spawn=lambda _s, _sid, gate: gate(broken))
        assert outcome.code == "start_lost"
        return outcome

    def open_run(self, request_id: str = "m1", *, spawn=None) -> Outcome:
        outcome = self.agree("manual", request_id, spawn=spawn)
        assert outcome.outcome == "created"
        files.create_run_dir(outcome.run_id)
        return outcome

    def start(self, body: str):
        """真的開一個程序；回可以交給 `agree` 的 spawn。"""
        script = self.tmp / f"program-{len(list(self.tmp.glob('program-*')))}"
        script.write_text("#!/bin/sh\n" + body, encoding="utf-8")
        script.chmod(0o755)

        def spawn(snap, session_id, gate):
            self.monkeypatch.setenv("FLEDGE_TEST_COMMAND", str(script))
            session = sr.start_claude_session(
                path=snap.project_path, account=snap.account, config_dir=snap.config_dir,
                session_id=session_id, gate=gate)
            self.real.append(session)
            return session
        return spawn

    # --- 端點 ---

    def state(self, lang: str = ZH) -> dict:
        response = self.client.get("/api/dispatch/state", params={"lang": lang})
        assert response.status_code == 200, response.text
        return response.json()

    def run(self, run_id: str, lang: str = ZH) -> dict:
        return next(r for r in self.state(lang)["runs"] if r["run_id"] == run_id)

    def proposals(self, run_id: str, lang: str = ZH) -> dict[str, dict]:
        return {i["id"]: i for i in self.run(run_id, lang)["proposals"]["items"]}

    def inbox(self) -> dict[str, dict]:
        return {i["id"]: i for i in self.state()["inbox"]["items"]}

    def end(self, run_id: str, **body):
        return self.client.post(f"/api/dispatch/runs/{run_id}/end",
                                json={"boot_id": registry.boot_id} | body)

    def end_timed(self, run_id: str) -> tuple[Background, threading.Event]:
        """回（請求, 內容送完的事件）。請求要等背景關閉做完才會返回。"""
        sent = threading.Event()

        async def app(scope, receive, send):
            async def note(message):
                await send(message)
                if message["type"] == "http.response.body" and not message.get("more_body"):
                    sent.set()
            await self.app(scope, receive, note)

        return Background(lambda: TestClient(app).post(
            f"/api/dispatch/runs/{run_id}/end", json={"boot_id": registry.boot_id})), sent

    def redraw(self, session_id: str, rows: int = 40, cols: int = 120, **body):
        return self.client.post(f"/api/dispatch/sessions/{session_id}/redraw",
                                json={"boot_id": registry.boot_id, "rows": rows, "cols": cols} | body)

    def set_dispatcher(self, path: str):
        return self.client.put("/api/config/dispatcher-project", json={"path": path})

    def events(self, session_id: str) -> list[str]:
        rows = map(json.loads, self.activity.read_text(encoding="utf-8").splitlines())
        return [row["event"] for row in rows if row["session"] == session_id]

    def cleanup(self) -> None:
        self.bridge.close_all()
        for session in self.real:
            session._control.signal(signal.SIGKILL)      # 已經回收的不會送


@pytest.fixture
def rig(tmp_path: Path, monkeypatch):
    rig = Rig(tmp_path, monkeypatch)
    yield rig
    rig.cleanup()
    _until(lambda: not [s for s in rig.real if s.alive()], what="子程序都結束")


# --- 開著還是關著 ---

def _forbid_files(monkeypatch) -> list[str]:
    """`files` 的函式一被呼叫就記下名字。"""
    called: list[str] = []
    for name in ("dispatch_root", "list_requests", "read_request", "create_run_dir", "_walk", "_open_dir"):
        def spy(*_args, _name=name, **_kwargs):
            called.append(_name)
            raise AssertionError(f"不該碰調度資料夾：{_name}")
        monkeypatch.setattr(files, name, spy)
    return called


def test_disabled_does_not_touch_folder(rig, monkeypatch):
    rig.write("i1")
    rig.save_config(dispatcher_project="")
    called = _forbid_files(monkeypatch)
    state = rig.state()
    assert called == []
    assert state["enabled"] is False and view.is_enabled() is False
    assert state["inbox"] == {"status": "absent", "truncated": False, "skipped": 0, "items": []}
    assert state["runs"] == []


def test_enabled_state_shape(rig):
    state = rig.state()
    assert state["enabled"] is True and view.is_enabled() is True
    assert state["boot_id"] == registry.boot_id
    assert state["limits"] == {"per_run": 3, "total": 6} and state["total_active"] == 0


def test_first_use_without_config_file_is_disabled(rig, monkeypatch):
    """還沒做初始設定：不算打開，也不能因此多出一份設定檔。"""
    rig.config_path.unlink()
    called = _forbid_files(monkeypatch)
    assert rig.state()["enabled"] is False and view.is_enabled() is False
    assert called == [] and not rig.config_path.exists()


def test_broken_config_is_not_the_same_as_disabled(rig):
    rig.write("i1")
    rig.config_path.write_text("{", encoding="utf-8")
    assert rig.state()["enabled"] is True and view.is_enabled() is True
    assert rig.inbox()["i1"]["blocked"] == "config_unreadable"


def test_state_says_when_config_is_unreadable(rig):
    """一筆提案都沒有時，也說得出是設定檔壞了；還沒有設定檔不算壞掉。"""
    def seen() -> tuple:
        state = rig.state()
        assert state["runs"] == [] and state["inbox"]["items"] == []
        return state.get("config_readable"), state["enabled"]

    assert seen() == (True, True)
    rig.config_path.write_text("{", encoding="utf-8")
    assert seen() == (False, True)
    rig.save_config()
    assert seen() == (True, True)
    rig.save_config(dispatcher_project="")
    assert seen() == (True, False)
    rig.config_path.unlink()
    assert seen() == (True, False)


def test_live_run_stays_visible_when_config_file_vanishes(rig):
    """整份設定檔不見、但還有活著的一輪：面板要留著，提案說明是設定讀不到。"""
    run = rig.open_run()
    rig.write("p1", run.run_id)
    rig.config_path.unlink()
    state = rig.state()
    assert (state["enabled"], view.is_enabled()) == (True, True)
    assert rig.proposals(run.run_id)["p1"]["blocked"] == "config_unreadable"


def test_live_sessions_stay_visible_when_setting_vanishes(rig):
    run = rig.open_run()
    rig.write("p1", run.run_id)
    rig.write("p2", run.run_id)
    worker = rig.agree("proposal", "p1", run.run_id)
    rig.write("i1")
    rig.save_config(dispatcher_project="")

    state = rig.state()
    assert state["enabled"] is True and view.is_enabled() is True
    assert state["total_active"] == 1
    [seen] = state["runs"]
    for shown in (seen["dispatcher"], *seen["workers"]):      # 值看查詢做完了沒，在 test_dispatch_attention 測
        assert set(shown.pop("attention")) == {"value", "age_ms"}
    assert seen["workers"] == [{
        "ws": worker.ws, "session_id": worker.session_id, "title": "標題 p1",
        "project_path": rig.path("app-a"), "account": "work"}]
    assert seen["dispatcher"] == {"session_id": run.session_id, "alive": True, "title": "",
                                  "project_path": rig.path("hub"), "account": "work"}
    by_id = {i["id"]: i for i in seen["proposals"]["items"]}
    assert by_id["p2"]["blocked"] == "project_unknown" and by_id["p2"]["snapshot"] is None
    assert state["inbox"]["items"] == []              # 設定沒了就不讀 inbox

    rig.fakes[run.session_id].is_running = False      # 總調度也結束了，只剩工作
    state = rig.state()
    assert state["enabled"] is True
    assert [w["session_id"] for r in state["runs"] for w in r["workers"]] == [worker.session_id]

    for fake in rig.fakes.values():
        fake.is_running = False
    assert rig.state()["enabled"] is False


def test_language_must_be_known(rig):
    assert rig.client.get("/api/dispatch/state", params={"lang": "fr"}).status_code == 422
    assert rig.client.get("/api/dispatch/state").status_code == 422


# --- 卡片 ---

def test_cards_show_what_will_be_launched(rig):
    run = rig.open_run()
    rig.write("p1", run.run_id, title="改登入頁", brief="請看 @README.md")
    rig.write("i1", brief="開始吧")

    card = rig.proposals(run.run_id)["p1"]
    snap = card["snapshot"]
    assert (card["kind"], card["run_id"], card["title"]) == ("proposal", run.run_id, "改登入頁")
    assert (card["state"], card["blocked"], card["result"], card["maybe_processed"]) == (
        "pending", None, None, False)
    assert card["mtime"] == pytest.approx((rig.folder(run.run_id) / "p1.json").stat().st_mtime)
    assert (snap["project_path"], snap["account"]) == (rig.path("app-a"), "work")
    assert snap["config_dir"] == str(rig.tmp / "claude-work")
    assert snap["ws"] == registry.ws_for(run.run_id, "p1") and snap["ws"] in snap["preamble"]
    assert snap["session_name"] == f"{snap['ws']} 改登入頁"
    assert f"dispatcher-{run.run_id}" in snap["preamble"]
    assert set(snap) == {"project_path", "account", "config_dir", "ws", "session_name", "preamble", "brief"}

    inbox = rig.inbox()["i1"]
    assert inbox["run_id"] == registry.run_id_for("inbox", "i1")
    assert inbox["snapshot"]["ws"] is None
    assert inbox["snapshot"]["project_path"] == rig.path("hub")
    assert str(rig.dispatch / "runs" / inbox["run_id"]) in inbox["snapshot"]["preamble"]
    assert "交接內容 ---" in inbox["snapshot"]["preamble"]


def test_message_never_contains_halfwidth_at(rig):
    """初始訊息裡的 @檔名 會被 Claude Code 真的拿去讀檔。"""
    run = rig.open_run()
    rig.write("p1", run.run_id, brief="看 @a 與 @b")
    rig.write("i1", brief="看 @a 與 @b")
    cards = [("proposal", run.run_id, rig.proposals(run.run_id)["p1"]), ("inbox", "", rig.inbox()["i1"])]
    for kind, run_id, card in cards:
        snap = card["snapshot"]
        assert snap["brief"] == "看 ＠a 與 ＠b"
        assert "@" not in snap["preamble"] + snap["brief"] + snap["session_name"]
        assert "@" not in view.load_launch(kind, run_id, card["id"], ZH).snapshot.message


def test_state_fingerprints_stable_across_polls(rig):
    run = rig.open_run()
    for request_id in ("p1", "p2", "p3"):
        rig.write(request_id, run.run_id)
    rig.write("bad", run.run_id, title="")
    rig.write("i1")
    rig.agree("proposal", "p1", run.run_id)
    rig.write("p1", run.run_id, mtime=2_000_000_000)      # 內容沒變、時間變了：第一次讀內容，之後不讀
    first = rig.state()
    assert rig.state() == first
    cards = first["runs"][0]["proposals"]["items"] + first["inbox"]["items"]
    assert len({card["fingerprint"] for card in cards}) == 5


def test_cards_are_newest_first(rig):
    """處理過的用登記表的紀錄補上，也要排在該在的位置。"""
    run = rig.open_run()
    for request_id, mtime in (("mid", 2_000), ("new", 3_000), ("old", 1_000)):
        rig.write(request_id, run.run_id, mtime=mtime)
    rig.agree("proposal", "new", run.run_id)
    items = rig.run(run.run_id)["proposals"]["items"]
    assert [(i["id"], i["mtime"]) for i in items] == [("new", 3_000), ("mid", 2_000), ("old", 1_000)]


def test_fingerprint_covers_the_whole_title(rig):
    """分頁名稱只取標題前 40 字，後面的差別只有指紋看得出來。"""
    run = rig.open_run()
    cards = []
    for ending in "甲乙":
        rig.write("p1", run.run_id, title="字" * limits.SESSION_TITLE_CHARS + ending)
        cards.append(rig.proposals(run.run_id)["p1"])
    assert cards[0]["snapshot"] == cards[1]["snapshot"]
    assert cards[0]["fingerprint"] != cards[1]["fingerprint"]


def test_only_inbox_cards_are_marked_maybe_processed(rig):
    run = rig.open_run()
    rig.write("x1")
    rig.write("x1", run.run_id)                           # 編號剛好跟 inbox 的一樣
    assert rig.inbox()["x1"]["maybe_processed"] is True
    assert rig.proposals(run.run_id)["x1"]["maybe_processed"] is False


def test_too_many_requests_are_reported_as_truncated(rig):
    for number in range(limits.INBOX_MAX):
        rig.write(f"i{number}")
    assert rig.state()["inbox"]["truncated"] is False
    rig.write("one-more")
    seen = rig.state()["inbox"]
    assert seen["truncated"] is True and len(seen["items"]) == limits.INBOX_MAX


def test_config_dir_is_expanded(rig, monkeypatch):
    monkeypatch.setenv("HOME", str(rig.tmp / "home"))
    run = rig.open_run()
    _set_config_dir(rig, "~/.claude-x")
    rig.write("p1", run.run_id)
    assert rig.proposals(run.run_id)["p1"]["snapshot"]["config_dir"] == str(rig.tmp / "home/.claude-x")


def test_language_switch_changes_fingerprint(rig):
    run = rig.open_run()
    rig.write("p1", run.run_id)
    zh, en = rig.proposals(run.run_id, ZH)["p1"], rig.proposals(run.run_id, EN)["p1"]
    assert zh["snapshot"]["preamble"].startswith("[Fledge 開工]")
    assert en["snapshot"]["preamble"].startswith("[Fledge work start]")
    assert zh["fingerprint"] != en["fingerprint"]


def test_half_written_proposal_is_isolated(rig):
    run = rig.open_run()
    path = rig.write("p1", run.run_id)
    whole = path.read_bytes()
    path.write_bytes(whole[:len(whole) // 2])
    rig.write("p2", run.run_id)

    cards = rig.proposals(run.run_id)
    assert set(cards) == {"p1", "p2"}
    assert cards["p1"]["blocked"] == "unreadable" and cards["p1"]["snapshot"] is None
    assert cards["p2"]["blocked"] is None and cards["p2"]["snapshot"] is not None

    path.write_bytes(whole)
    assert rig.proposals(run.run_id)["p1"]["blocked"] is None


def test_many_proposals_scan_projects_once(rig, monkeypatch):
    """每 2 秒輪詢一次：沒有要處理的就不掃專案，有好幾筆也只掃一次。"""
    run = rig.open_run()
    rig.write("p1", run.run_id)
    rig.agree("proposal", "p1", run.run_id)
    scans: list[int] = []
    monkeypatch.setattr(view, "scan_all", lambda config: scans.append(1) or project_scanner.scan_all(config))
    rig.state()
    assert scans == []
    for request_id in ("p2", "p3", "p4"):
        rig.write(request_id, run.run_id)
    rig.write("i1")
    rig.state()
    assert scans == [1]


# --- 處理過的 ---

def test_reused_id_is_blocked_not_hidden(rig):
    run = rig.open_run()
    rig.write("p7", run.run_id)
    created = rig.agree("proposal", "p7", run.run_id)
    rig.write("p7", run.run_id, brief="另一件事")
    card = rig.proposals(run.run_id)["p7"]
    assert (card["state"], card["blocked"], card["snapshot"]) == ("created", "id_reused", None)
    assert card["result"] == asdict(created)


def test_reuse_detected_after_worker_exit(rig):
    run = rig.open_run()
    rig.write("p7", run.run_id)
    created = rig.agree("proposal", "p7", run.run_id)
    rig.fakes[created.session_id].is_running = False
    assert rig.run(run.run_id)["workers"] == []
    rig.write("p7", run.run_id, brief="標題一樣，內容不同")
    assert rig.proposals(run.run_id)["p7"]["blocked"] == "id_reused"
    assert view.load_launch("proposal", run.run_id, "p7", ZH).blocked == "id_reused"


def test_reuse_with_invisible_title_change_is_detected(rig):
    """禁用字元在顯示前會被拿掉，摘要因此跟原本一樣；只比摘要會說成同一份。"""
    run = rig.open_run()
    rig.write("p7", run.run_id, title="改登入頁")
    rig.agree("proposal", "p7", run.run_id)
    rig.write("p7", run.run_id, title="改登\u200b入頁")
    assert rig.proposals(run.run_id)["p7"]["blocked"] == "id_reused"
    assert view.load_launch("proposal", run.run_id, "p7", ZH).blocked == "id_reused"


def test_handled_file_being_rewritten_is_unreadable_not_reused(rig):
    """寫到一半還看不出是不是同一份，不能先說編號被重用，也不能當成驗過。"""
    run = rig.open_run()
    path = rig.write("p7", run.run_id)
    whole = path.read_bytes()
    rig.agree("proposal", "p7", run.run_id)
    path.write_bytes(whole[:-5])
    for _ in range(2):
        card = rig.proposals(run.run_id)["p7"]
        assert (card["state"], card["blocked"]) == ("created", "unreadable")
    path.write_bytes(whole)
    assert rig.proposals(run.run_id)["p7"]["blocked"] is None


def test_created_item_same_content_shows_result(rig):
    run = rig.open_run()
    rig.write("p1", run.run_id)
    created = rig.agree("proposal", "p1", run.run_id)

    def check(lang: str = ZH) -> None:
        card = rig.proposals(run.run_id, lang)["p1"]
        assert (card["state"], card["blocked"], card["title"]) == ("created", None, "標題 p1")
        assert card["result"] == asdict(created) and card["result"]["outcome"] == "created"

    check()
    rig.write("p1", run.run_id, mtime=2_000_000_000)      # 相同內容重新寫入
    check()
    check()
    check(EN)
    rig.save_config(project_overrides={rig.path("app-a"): {"account": "home"}})
    rig.write("p1", run.run_id, mtime=2_000_000_100)      # 逼它在新設定下重讀一次
    check(EN)
    rig.config_path.unlink()
    rig.write("p1", run.run_id, mtime=2_000_000_200)
    check()


def test_card_of_deleted_proposal_disappears(rig):
    run = rig.open_run()
    path = rig.write("p1", run.run_id)
    rig.agree("proposal", "p1", run.run_id)
    path.unlink()
    assert rig.proposals(run.run_id) == {}
    assert len(rig.run(run.run_id)["workers"]) == 1


def test_results_survive_unreadable_folder(rig):
    """資料夾暫時讀不到，不等於處理過的紀錄不見了。"""
    run = rig.open_run()
    rig.write("p1", run.run_id)
    rig.agree("proposal", "p1", run.run_id)
    folder = rig.folder(run.run_id)
    folder.rename(folder.with_name("moved"))
    folder.symlink_to("moved")
    seen = rig.run(run.run_id)["proposals"]
    assert seen["status"] == "unreadable"
    assert [(i["id"], i["state"]) for i in seen["items"]] == [("p1", "created")]


@pytest.mark.parametrize("kind", ["proposal", "inbox"])
def test_start_lost_stays_listed(rig, kind):
    run = rig.open_run()
    run_id = run.run_id if kind == "proposal" else None
    path = rig.write("x1", run_id)
    lost = rig.lose(kind, "x1", run_id or "")

    def card() -> dict:
        cards = rig.proposals(run_id) if run_id else rig.inbox()
        assert "x1" in cards, "卡片不見了"
        return cards["x1"]

    for mtime in (None, 2_000_000_000):                   # 檔案沒動過、動過但內容相同
        rig.write("x1", run_id, mtime=mtime)
        for _ in range(2):
            assert (card()["state"], card()["blocked"]) == ("pending", "start_lost")
            assert card()["result"] == asdict(lost) and card()["title"] == "標題 x1"
    assert view.load_launch(kind, run_id or "", "x1", ZH).blocked == "start_lost"
    assert rig.state()["total_active"] == 1
    rig.write("x1", run_id, brief="換了內容")
    assert card()["blocked"] == "id_reused"
    path.unlink()                                         # 名額還占著，要看得出是誰占的
    for _ in range(2):
        assert (card()["blocked"], card()["title"]) == ("start_lost", "標題 x1")
        assert card()["result"] == asdict(lost)
    path.parent.rmdir()
    assert card()["blocked"] == "start_lost"


@pytest.mark.parametrize("kind", ["proposal", "inbox"])
def test_launch_finishing_midway_does_not_hide_the_card(rig, monkeypatch, kind):
    """讀完登記表、還沒列檔時剛好開好一筆：這次照舊顯示成未處理，不能兩邊都沒有它。"""
    run = rig.open_run()
    run_id = run.run_id if kind == "proposal" else None
    rig.write("x1", run_id)
    real, pending = registry.settled, [1]

    def settled(asked_kind, asked_run):
        if asked_kind == kind and pending:
            pending.pop()
            rig.agree(kind, "x1", run_id or "")
        return real(asked_kind, asked_run)

    monkeypatch.setattr(registry, "settled", settled)
    cards = rig.proposals(run_id) if run_id else rig.inbox()
    assert pending == [] and "x1" in cards, "卡片不見了"
    assert cards["x1"]["state"] == "pending"
    assert (rig.proposals(run_id)["x1"]["state"] == "created") if run_id else (rig.inbox() == {})


@pytest.mark.parametrize("step", ["_snapshot", "_loaded"])
def test_card_uses_one_run_id_even_if_launched_midway(rig, monkeypatch, step):
    """組卡片的途中剛好開好一筆：外層、前言、指紋要用同一個編號，不能前面用舊的、後面用新配的。"""
    rig.write("i1")
    real, pending = getattr(view._Reading, step), [1]

    def then_launch(self, key, *args):
        made = real(self, key, *args)
        if pending and key == ("inbox", "", "i1"):
            pending.pop()
            rig.agree("inbox", "i1")
        return made

    monkeypatch.setattr(view._Reading, step, then_launch)
    card = rig.inbox()["i1"]
    assert pending == [] and card["state"] == "pending"
    assert f"/runs/{card['run_id']}" in card["snapshot"]["preamble"]
    assert card["snapshot"]["session_name"] == f"dispatcher-{card['run_id']}"
    snap = next(run for run in registry.view().runs).snapshot        # 剛剛開好的那一筆就是同一份內容
    assert card["fingerprint"] == fingerprint("inbox", card["run_id"], "i1", card["title"], snap, maybe_processed=True)


@pytest.mark.parametrize("others", [2_000, 2_001])
def test_deleted_proposal_stays_gone_in_a_huge_folder(rig, others):
    """檔案多到拿不到完整清單時，也要看得出處理過的那個已經刪了。"""
    run = rig.open_run()
    deleted, kept = rig.write("p1", run.run_id), rig.write("p2", run.run_id)
    rig.agree("proposal", "p1", run.run_id)
    rig.agree("proposal", "p2", run.run_id)
    for i in range(others):
        (kept.parent / f"x{i:04d}.json").touch()
    deleted.unlink()
    created = {i: card for i, card in rig.proposals(run.run_id).items() if card["state"] == "created"}
    assert set(created) == {"p2"}


PROBLEMS = {
    "fine": {}, "hidden": {"brief": "a\u202eb"}, "empty": {"brief": " \n"}, "long": {"brief": "字" * 8_001},
    "no-brief": {"brief": 5}, "no-project": {"project": ""}, "unknown": {"project": "/nowhere"},
    "bad-path": {"project": "/a\0b"}, "title": {"title": "a\nb\u200bc"}, "wrong-id": {"id": "zz"}, "surrogate": {"brief": "壞\ud800字"},
}


def test_ended_run_looks_the_same_without_checking_the_bodies(rig, monkeypatch):
    """已結束的一輪不能再開工，每次輪詢不必再逐字檢查交接內容。看到的要和完整檢查時一模一樣。"""
    run = rig.open_run()
    for name, fields in PROBLEMS.items():
        rig.write(name, run.run_id, **fields)
    (rig.folder(run.run_id) / "broken.json").write_text("{", encoding="utf-8")
    for name in ("done", "reused"):
        rig.write(name, run.run_id)
        rig.agree("proposal", name, run.run_id)
    rig.write("lost", run.run_id)
    rig.lose("proposal", "lost", run.run_id)
    rig.write("reused", run.run_id, brief="換了內容")
    checked: list[str] = []
    for name in ("_brief_problem", "_usable_project"):
        monkeypatch.setattr(schema, name, lambda value, real=getattr(schema, name): checked.append(value) or real(value))
    digested: list[str] = []
    monkeypatch.setattr(view, "content_digest", lambda request: digested.append(request.id) or content_digest(request))
    active = rig.proposals(run.run_id)
    assert len(checked) >= len(PROBLEMS) and active["hidden"]["blocked"] == "brief_has_control"
    rig.end(run.run_id)

    checked.clear()
    digested.clear()
    seen = rig.run(run.run_id)
    assert (checked, set(digested)) == ([], {"reused"})         # 只有換過內容的要比
    with monkeypatch.context() as full:
        full.setattr(view, "parse_request", lambda *args, needs_project, checks_body=True: schema.parse_request(
            *args, needs_project=needs_project))
        assert rig.run(run.run_id) == seen
    cards = {i["id"]: i for i in seen["proposals"]["items"]}
    assert {name: cards[name]["blocked"] for name in [*PROBLEMS, "broken"]} == dict.fromkeys([*PROBLEMS, "broken"], "run_ended")
    assert (cards["title"]["title"], cards["reused"]["blocked"], cards["lost"]["blocked"]) == ("abc", "id_reused", "start_lost")
    assert (cards["done"]["state"], cards["done"]["blocked"]) == ("created", None)


@pytest.mark.parametrize("ended", [False, True])
def test_rewritten_requests_are_recognised_without_checking_the_bodies(rig, monkeypatch, ended):
    """處理過的編號又寫了別的內容：每次輪詢都要重讀，靠摘要就知道不是同一份。答案和完整檢查時一模一樣。"""
    run = rig.open_run()
    # 其他都一樣，只換專案：要靠摘要裡的專案才分得出來
    only_project = {"moved": rig.path("app-b"), "blank": "", "number": 5}
    for name in [*PROBLEMS, *only_project, "broken", "same", "respaced"]:
        rig.write(name, run.run_id)
        rig.fakes[rig.agree("proposal", name, run.run_id).session_id].is_running = False
    for name, fields in PROBLEMS.items():
        rig.write(name, run.run_id, **({"brief": "換了內容"} | fields))
    for name, project in only_project.items():
        rig.write(name, run.run_id, project=project)
    # 標題裡看不見的字會被拿掉，剩下的和當時同意的完全相同
    rig.write("title", run.run_id, title="標題\u200b title")
    (rig.folder(run.run_id) / "broken.json").write_text("{", encoding="utf-8")
    path = rig.folder(run.run_id) / "respaced.json"
    path.write_text(json.dumps(json.loads(path.read_text(encoding="utf-8")), indent=4), encoding="utf-8")
    if ended:
        rig.end(run.run_id)
    checked: list[str] = []
    for name in ("_brief_problem", "_usable_project"):
        monkeypatch.setattr(schema, name, lambda value, real=getattr(schema, name): checked.append(value) or real(value))

    first, second = rig.run(run.run_id), rig.run(run.run_id)

    assert checked == [] and first == second
    blocked = {i["id"]: i["blocked"] for i in first["proposals"]["items"]}
    assert blocked == dict.fromkeys([*PROBLEMS, *only_project], "id_reused") | {"broken": "unreadable", "same": None, "respaced": None}
    with monkeypatch.context() as full:
        full.setattr(view, "parse_request", lambda *args, needs_project, checks_body=True: schema.parse_request(
            *args, needs_project=needs_project))
        assert rig.run(run.run_id) == first


def test_ended_runs_do_not_pile_up_candidates(rig, monkeypatch):
    """結束的輪次每次也都要列：每一輪各自只留最新的幾筆，不是全部輪次的檔案一起留著。"""
    for number in range(4):
        run = rig.open_run(f"m{number}")
        for i in range(300):
            rig.write(f"p{i:03d}", run.run_id, mtime=1_000_000 + i)
        assert rig.end(run.run_id).status_code == 200

    class _Stat:
        def __init__(self, st):
            for name in ("st_dev", "st_ino", "st_size", "st_mtime", "st_mtime_ns", "st_mode"):
                setattr(self, name, getattr(st, name))

    real, kept, most = files._lstat_entry, weakref.WeakSet(), [0, 0]

    def lstat_entry(*args):
        st = _Stat(real(*args))
        kept.add(st)
        most[:] = max(most[0], len(kept)), most[1] + 1
        return st

    monkeypatch.setattr(files, "_lstat_entry", lstat_entry)
    runs = rig.state()["runs"]
    assert [(r["active"], len(r["proposals"]["items"]), r["proposals"]["truncated"]) for r in runs] == [(False, 50, True)] * 4
    assert most[1] == 1_200 and most[0] <= limits.PROPOSALS_MAX + 3


def test_numbers_of_vanished_requests_are_given_back(rig):
    run = rig.open_run()
    rig.write("done", run.run_id)
    created = rig.agree("proposal", "done", run.run_id)
    lost_file = rig.write("gone")
    rig.lose("inbox", "gone")
    lost_file.unlink()                     # 失聯的占著名額，檔案沒了也還要列
    draft = view.load_launch("manual", "", "draft", ZH).snapshot.run_id
    for i in range(200):
        paths = rig.write(f"i{i}"), rig.write(f"p{i}", run.run_id)
        rig.state()
        for path in paths:
            path.unlink()
    rig.state()
    assert set(registry._run_ids) == {("manual", "draft"), ("inbox", "gone")}
    assert set(registry._ws) == {(run.run_id, "done")}
    assert view.load_launch("manual", "", "draft", ZH).snapshot.run_id == draft
    assert rig.proposals(run.run_id)["done"]["result"] == asdict(created)
    lost = rig.inbox()["gone"]
    assert lost["blocked"] == "start_lost" and rig.inbox()["gone"] == lost      # 每次讀都是同一張卡片


def test_numbers_are_given_back_even_in_a_huge_folder(rig, monkeypatch):
    """檔案多到沒有完整清單時，也只收回確定不見的。"""
    monkeypatch.setattr(limits, "NAMES_MAX", 30)
    run = rig.open_run()
    for i in range(31):
        rig.write(f"old{i}", mtime=1_000_000 + i)
        rig.write(f"old{i}", run.run_id, mtime=1_000_000 + i)
    kept = rig.write("kept"), rig.write("kept", run.run_id)
    first = rig.inbox()["kept"]["run_id"], rig.proposals(run.run_id)["kept"]["snapshot"]["ws"]
    for i in range(50):
        paths = rig.write(f"new{i}"), rig.write(f"new{i}", run.run_id)
        rig.state()
        for path in paths:
            path.unlink()
    rig.state()
    assert kept[0].exists() and (rig.inbox()["kept"]["run_id"], rig.proposals(run.run_id)["kept"]["snapshot"]["ws"]) == first
    assert not [key for key in [*registry._run_ids, *registry._ws] if key[1].startswith("new")]


def test_unreadable_folder_does_not_give_numbers_back(rig):
    """一時讀不到不等於檔案不見了：編號換掉的話，使用者手上的卡片會說內容變了。"""
    run = rig.open_run()
    rig.write("x1")
    rig.write("x1", run.run_id)
    before = rig.inbox()["x1"], rig.proposals(run.run_id)["x1"]
    folders = rig.folder(), rig.folder(run.run_id)
    for folder in folders:
        folder.chmod(0o000)
    try:
        seen = rig.state()
        assert (seen["inbox"]["status"], seen["runs"][0]["proposals"]["status"]) == ("unreadable", "unreadable")
    finally:
        for folder in folders:
            folder.chmod(0o700)
    assert (rig.inbox()["x1"], rig.proposals(run.run_id)["x1"]) == before


def test_relative_dispatch_folder_is_the_same_place_for_everyone(rig, monkeypatch):
    """前言裡的位置會由總調度在別的資料夾裡解讀，要和真正建立的是同一個。"""
    monkeypatch.chdir(rig.tmp)
    monkeypatch.setenv("FLEDGE_DISPATCH_DIR", "dispatch")
    loaded = view.load_launch("manual", "", "m1", ZH)
    made = files.create_run_dir(loaded.snapshot.run_id)
    assert made.is_absolute() and str(made) in loaded.snapshot.preamble
    assert (rig.dispatch / "runs" / loaded.snapshot.run_id / "proposals").is_dir()


def test_total_active_is_not_clipped(rig):
    """失聯的總調度也占名額，可能超過上限；照實回傳。"""
    run = rig.open_run()
    for number in range(limits.MAX_TOTAL + 1):
        rig.write(f"i{number}")
        rig.lose("inbox", f"i{number}")
    assert rig.state()["total_active"] == limits.MAX_TOTAL + 1
    assert rig.run(run.run_id)["active"] is True


def test_rejected_result_is_shown_and_can_retry(rig):
    run = rig.open_run()
    rig.write("p1", run.run_id)
    key = ("proposal", run.run_id, "p1")
    registry.reject(key, "a-stale", "標題 p1", "stale")
    card = rig.proposals(run.run_id)["p1"]
    assert (card["state"], card["blocked"], card["result"]["code"]) == ("pending", None, "stale")


# --- inbox ---

def test_inbox_present_at_first_listing_is_maybe_processed(rig):
    rig.write("old")
    assert rig.inbox()["old"]["maybe_processed"] is True
    rig.write("old", mtime=2_000_000_000)
    assert rig.inbox()["old"]["maybe_processed"] is True
    rig.write("old", brief="換了內容")
    rig.write("new")
    seen = rig.inbox()
    assert seen["old"]["maybe_processed"] is True and seen["new"]["maybe_processed"] is False


def test_old_request_put_back_later_is_maybe_processed(rig):
    """Fledge 開著時才放回來的舊檔案（還原備份、同步晚到）：修改時間比這次啟動早，不能說成新的。"""
    assert rig.inbox() == {}
    rig.write("old", mtime=time.time() - 30 * 86_400)
    rig.write("new")
    assert {i: c["maybe_processed"] for i, c in rig.inbox().items()} == {"old": True, "new": False}


def test_files_dated_in_the_future_do_not_hide_real_requests(rig):
    later = time.time() + 90_000_000
    for i in range(limits.INBOX_MAX):
        rig.write(f"future{i}", title="", mtime=later + i)
    rig.write("real")
    state = rig.state()["inbox"]
    assert state["items"][0]["id"] == "real" and state["truncated"] is True


def test_inbox_unreadable_first_then_recovers(rig):
    folder = rig.folder()
    folder.write_text("這裡應該是資料夾", encoding="utf-8")
    assert rig.state()["inbox"]["status"] == "unreadable"
    folder.unlink()
    rig.write("i1")
    rig.write("i2")
    assert [i["maybe_processed"] for i in rig.inbox().values()] == [True, True]
    rig.write("i3")
    assert {i: c["maybe_processed"] for i, c in rig.inbox().items()} == {"i1": True, "i2": True, "i3": False}


def _handle_many(rig: Rig, count: int) -> None:
    assert count > limits.INBOX_MAX
    for number in range(count):
        rig.write(f"old{number}", mtime=1_000_000_000 + number)
        rig.agree("inbox", f"old{number}")


def test_many_handled_inbox_files_do_not_hide_new_one(rig):
    _handle_many(rig, 30)
    rig.write("new", mtime=900_000_000)                   # 比處理過的都舊，排在最後
    seen = rig.state()["inbox"]
    assert [i["id"] for i in seen["items"]] == ["new"] and seen["truncated"] is False


def test_rewritten_handled_files_do_not_hide_new_one(rig):
    _handle_many(rig, 30)
    for number in range(30):
        rig.write(f"old{number}", mtime=2_000_000_000 + number)
    rig.write("new", mtime=1_500_000_000)
    polls = [set(rig.inbox()) for _ in range(4)]
    assert polls[-1] == {"new"}, polls


def test_handled_inbox_is_hidden_and_file_untouched(rig):
    path = rig.write("i1")
    before = (path.read_bytes(), path.stat().st_mtime_ns, path.stat().st_ino)
    rig.agree("inbox", "i1")
    assert rig.inbox() == {} and rig.inbox() == {}
    assert (path.read_bytes(), path.stat().st_mtime_ns, path.stat().st_ino) == before
    rig.write("i1", brief="另一件事")
    card = rig.inbox()["i1"]
    assert (card["state"], card["blocked"]) == ("created", "id_reused")


# --- 為什麼不能同意 ---

def _alias(rig: Rig, name: str) -> str:
    alias = rig.tmp / f"alias-{name}"
    alias.symlink_to(rig.path(name))
    return str(alias)


def _move_running_dispatcher(rig: Rig) -> str:
    (rig.root / "hub").rename(rig.root / "hub-moved")
    return rig.path("hub-moved")


def _change_setting_by_hand(rig: Rig) -> str:
    """執行中的總調度在 hub，設定檔被改成 app-b。"""
    rig.save_config(dispatcher_project=rig.path("app-b"))
    return rig.path("app-b")


def _elsewhere(rig: Rig) -> str:
    (rig.tmp / "elsewhere").mkdir()
    return str(rig.tmp / "elsewhere")


def _with_manual_project(rig: Rig, name: str = "manual", **entry) -> Path:
    folder = rig.tmp / name
    folder.mkdir()
    rig.save_config(manual_projects=[{"path": str(folder), "account": "work"} | entry])
    return folder


def _deleted_manual_project(rig: Rig) -> str:
    folder = _with_manual_project(rig)
    folder.rmdir()
    return str(folder)


def _file_as_project(rig: Rig) -> str:
    (rig.root / "note").write_text("x", encoding="utf-8")
    return rig.path("note")


def _two_rows(rig: Rig, account: str = "home") -> None:
    if not (rig.root / "APP-A").exists():
        pytest.skip("這個磁碟分大小寫，同一個資料夾不會有兩種寫法")
    rig.save_config(manual_projects=[{"path": rig.path("APP-A"), "account": account}])


def _set_config_dir(rig: Rig, value) -> None:
    rig.save_config(accounts={"work": {"config_dir": value, "label": ""}})


# 每一項在總調度開好之後才動手；回傳值是提案要寫的專案，None＝app-a
MUTATIONS = {
    "unknown": _elsewhere,
    "dispatcher_alias": lambda rig: _alias(rig, "hub"),
    "no_account": lambda rig: rig.save_config(
        roots=[{"path": str(rig.root), "default_account": "ghost"}]),
    "empty_config_dir": lambda rig: _set_config_dir(rig, ""),
    "no_config_file": lambda rig: rig.config_path.unlink(),
    "config_dir_is_number": lambda rig: _set_config_dir(rig, 5),
    "deleted_manual_project": _deleted_manual_project,
    "path_is_file": _file_as_project,
    "alias_rows_two_accounts": _two_rows,
    "running_dispatcher_dir_moved": _move_running_dispatcher,
    "setting_changed_by_hand": _change_setting_by_hand,
    "at_in_run_dir": lambda rig: None,
}


@pytest.mark.parametrize("mutate,code", [
    ("unknown", "project_unknown"), ("dispatcher_alias", "project_is_dispatcher"),
    ("no_account", "account_unresolved"), ("empty_config_dir", "account_unresolved"),
    ("no_config_file", "config_unreadable"), ("config_dir_is_number", "config_unreadable"),
    ("deleted_manual_project", "project_missing"), ("path_is_file", "project_missing"),
    ("alias_rows_two_accounts", "account_ambiguous"),
    ("running_dispatcher_dir_moved", "project_is_dispatcher"),
    ("setting_changed_by_hand", "project_is_dispatcher"),
    ("at_in_run_dir", "path_unsupported")])
def test_blocked_reasons(rig, monkeypatch, mutate, code):
    if mutate == "at_in_run_dir":                         # 只有總調度的前言會寫出資料夾
        rig.dispatch = rig.tmp / "dis@patch"
        rig.dispatch.mkdir()
        monkeypatch.setenv("FLEDGE_DISPATCH_DIR", str(rig.dispatch))
        rig.write("x1")
        card, loaded = rig.inbox()["x1"], view.load_launch("inbox", "", "x1", ZH)
    else:
        run = rig.open_run()
        project = MUTATIONS[mutate](rig)
        rig.write("x1", run.run_id, **({"project": project} if project else {}))
        card, loaded = rig.proposals(run.run_id)["x1"], view.load_launch("proposal", run.run_id, "x1", ZH)
    assert (card["blocked"], card["state"], card["snapshot"]) == (code, "pending", None)
    assert (loaded.blocked, loaded.snapshot) == (code, None)
    assert loaded.fingerprint == card["fingerprint"]


HIDDEN = {"right-to-left": "safe\u202egnp.exe", "newline": "a\nb", "zero-width": "a\u200bb",
          "joiner-between-letters": "a\u200db", "tag": "a\U000e0041b"}
VISIBLE = {"chinese": "專案 資料夾", "emoji": "\U0001f468\u200d\U0001f469\u200d\U0001f467 家", "heart": "\u2764\ufe0f"}


def _with_name(rig: Rig, field: str, name: str) -> str:
    """把 `name` 放進指定的欄位，回提案要寫的專案。"""
    if field == "project":
        (rig.root / name).mkdir()
        return rig.path(name)
    account = name if field == "account" else "work"
    config_dir = str(rig.tmp / (name if field == "config_dir" else "claude-work"))
    rig.save_config(accounts={account: {"config_dir": config_dir, "label": ""}},
                    roots=[{"path": str(rig.root), "default_account": account}])
    return rig.path("app-a")


@pytest.mark.parametrize("field", ["project", "account", "config_dir"])
@pytest.mark.parametrize("name", HIDDEN)
def test_invisible_characters_in_paths_and_account_are_blocked(rig, field, name):
    """卡片上看到的路徑或帳號，順序或內容會跟實際的不一樣。"""
    run = rig.open_run()
    rig.write("p1", run.run_id, project=_with_name(rig, field, HIDDEN[name]))
    card = rig.proposals(run.run_id)["p1"]
    assert (card["blocked"], card["snapshot"]) == ("path_unsupported", None)
    assert view.load_launch("proposal", run.run_id, "p1", ZH).blocked == "path_unsupported"


@pytest.mark.parametrize("field", ["project", "account", "config_dir"])
@pytest.mark.parametrize("name", VISIBLE)
def test_ordinary_names_in_paths_and_account_still_work(rig, field, name):
    run = rig.open_run()
    rig.write("p1", run.run_id, project=_with_name(rig, field, VISIBLE[name]))
    card = rig.proposals(run.run_id)["p1"]
    assert card["blocked"] is None
    shown = {"project": "project_path"}.get(field, field)
    assert unicodedata.normalize("NFC", card["snapshot"][shown]).endswith(VISIBLE[name])


def test_invisible_characters_in_the_dispatch_folder_are_blocked(rig, monkeypatch):
    """調度資料夾的位置會寫進總調度的前言。"""
    rig.dispatch = rig.tmp / "dis\u202epatch"
    rig.dispatch.mkdir()
    monkeypatch.setenv("FLEDGE_DISPATCH_DIR", str(rig.dispatch))
    rig.write("x1")
    assert rig.inbox()["x1"]["blocked"] == "path_unsupported"


def test_folder_others_can_write_shows_nothing_to_agree_to(rig):
    rig.write("i1")
    rig.folder().chmod(0o777)
    state = rig.state()["inbox"]
    assert (state["status"], state["items"]) == ("unreadable", [])
    assert view.load_launch("inbox", "", "i1", ZH).blocked == "unreadable"


def test_two_rows_with_the_same_account_are_fine(rig):
    run = rig.open_run()
    _two_rows(rig, "work")
    assert len(rig.client.get("/api/projects").json()["projects"]) == 4      # 側欄真的有兩列
    rig.write("p1", run.run_id)
    card = rig.proposals(run.run_id)["p1"]
    assert (card["blocked"], (card["snapshot"] or {}).get("account")) == (None, "work")


@pytest.mark.parametrize("project", ["app-a", "./app-a", "~", "~nobody-here/app-a"])
def test_non_absolute_project_is_missing(rig, monkeypatch, project):
    """相對路徑不能拿 sidecar 的工作目錄去解析，即使那裡剛好有同名的專案。"""
    monkeypatch.chdir(rig.root)
    run = rig.open_run()
    rig.write("p1", run.run_id, project=project)
    assert rig.proposals(run.run_id)["p1"]["blocked"] == "project_missing"


@pytest.mark.parametrize("changes", [
    {"accounts": {"work": {"config_dir": "~nobody-here/claude", "label": ""}}},
    {"accounts": {"work": 5}},
    {"project_overrides": {"PROJECT": {"account": ["work"]}}},
    {"manual_projects": 5},
], ids=["unknown-home", "account-not-object", "account-is-list", "manual-not-list"])
def test_malformed_config_never_breaks_state(rig, changes):
    run = rig.open_run()
    rig.write("p1", run.run_id)
    rig.write("i1")
    text = json.dumps(rig.config | changes).replace("PROJECT", rig.path("app-a"))
    rig.config_path.write_text(text, encoding="utf-8")
    assert rig.proposals(run.run_id)["p1"]["blocked"] == "config_unreadable"
    assert rig.state()["inbox"]["status"] == "ok"


def test_malformed_other_project_does_not_block(rig):
    """別的專案路徑寫壞了，跟這一筆無關。"""
    rig.save_config(manual_projects=[{"path": "/bad\0path", "account": "work"}])
    run = rig.open_run()
    rig.write("p1", run.run_id)
    assert rig.proposals(run.run_id)["p1"]["blocked"] is None


def test_lone_surrogate_never_breaks_state(rig):
    """不成對的半個字元可以用 JSON 跳脫寫進檔案，直接編成 UTF-8 會變成 500。"""
    run = rig.open_run()
    bad = "壞\ud800字"
    rig.write("brief", run.run_id, brief=bad)
    rig.write("title", run.run_id, title=bad)
    rig.write("project", run.run_id, project=f"/{bad}")
    rig.write("inbox", brief=bad)
    cards = rig.proposals(run.run_id)
    assert {i: c["blocked"] for i, c in cards.items()} == {
        "brief": "brief_has_control", "title": "title_invalid", "project": "project_missing"}
    assert cards["title"]["title"] == "壞字"
    assert rig.inbox()["inbox"]["blocked"] == "brief_has_control"

    rig.write("good", run.run_id)                         # 設定檔裡的帳號代號也可能帶著
    rig.save_config(accounts={bad: rig.config["accounts"]["work"]},
                    roots=[{"path": str(rig.root), "default_account": bad}])
    assert rig.proposals(run.run_id)["good"]["blocked"] == "path_unsupported"


@pytest.mark.parametrize("has_override", [False, True], ids=["plain", "override"])
@pytest.mark.parametrize("in_root", [True, False], ids=["root-and-manual", "manual-only"])
def test_account_equals_sidebar_account(rig, in_root, has_override):
    project = rig.path("app-a") if in_root else str(_with_manual_project(rig))
    rig.save_config(
        manual_projects=[{"path": project, "account": "home"}],
        accounts=rig.config["accounts"] | {"third": {"config_dir": "/third", "label": ""}},
        project_overrides={project: {"account": "third"}} if has_override else {})
    run = rig.open_run()
    rig.write("p1", run.run_id, project=project)
    sidebar = {p["path"]: p["account"] for p in rig.client.get("/api/projects").json()["projects"]}
    snap = rig.proposals(run.run_id)["p1"]["snapshot"]
    assert snap["account"] == sidebar[project] == (
        "third" if has_override else "work" if in_root else "home")
    assert snap["config_dir"] == rig.config["accounts"][snap["account"]]["config_dir"]


def test_unreadable_differs_from_absent(rig):
    run = rig.open_run()
    folder = rig.folder(run.run_id)
    assert rig.run(run.run_id)["proposals"]["status"] == "ok"
    folder.rmdir()
    assert rig.run(run.run_id)["proposals"]["status"] == "absent"
    (rig.tmp / "real").mkdir()
    folder.symlink_to(rig.tmp / "real")
    assert rig.run(run.run_id)["proposals"]["status"] == "unreadable"


def test_skipped_files_are_counted(rig):
    run = rig.open_run()
    (rig.folder(run.run_id) / "Bad Name.json").write_text("{}", encoding="utf-8")
    assert rig.run(run.run_id)["proposals"]["skipped"] == 1


# --- 重算單一請求（票 69 會用）---

def test_resolve_project_uses_the_sidebar_row(rig):
    """請求裡寫的是連結，回的是側欄上那一列的路徑：分頁要開在跟平常點開時一樣的地方。"""
    config = AppConfig.load_existing()
    found = view.resolve_project(config, _alias(rig, "app-a"))
    assert found == view.ResolvedProject(
        path=rig.path("app-a"), identity=dir_identity(rig.path("app-a")), account="work",
        config_dir=str(rig.tmp / "claude-work"))
    assert view.resolve_project(config, _elsewhere(rig)) == "project_unknown"


@pytest.mark.parametrize("kind", ["proposal", "inbox", "manual"])
def test_consented_card_still_matches_after_creation(rig, kind):
    """連按兩下：第二次要由登記表回「處理過了」，不能因為預先配的編號換新就變成「內容變了」。"""
    run = rig.open_run()
    run_id = run.run_id if kind == "proposal" else registry.run_id_for(kind, "x1")     # 卡片上的
    if kind != "manual":
        rig.write("x1", run_id if kind == "proposal" else None)
    before = view.load_launch(kind, run_id, "x1", ZH)
    if kind == "inbox":
        card = rig.inbox()["x1"]
        assert (card["run_id"], card["fingerprint"]) == (run_id, before.fingerprint)
    rig.agree(kind, "x1", run_id)
    after = view.load_launch(kind, run_id, "x1", ZH)
    assert after.key == (kind, run_id if kind == "proposal" else "", "x1")
    assert (after.blocked, after.fingerprint) == (None, before.fingerprint)
    again = registry.launch(after.key, "second", after.snapshot, after.title, after.digest, after.stamp,
                            lambda *_: pytest.fail("不能再開一次"))
    assert again.code == "already_handled"
    if kind != "manual":
        rig.write("x1", run_id if kind == "proposal" else None, brief="另一件事")
        assert view.load_launch(kind, run_id, "x1", ZH).blocked == "id_reused"


def test_load_launch_matches_the_card(rig):
    run = rig.open_run()
    path = rig.write("p1", run.run_id)
    rig.write("i1")
    for kind, run_id, card in (("proposal", run.run_id, rig.proposals(run.run_id)["p1"]),
                               ("inbox", "", rig.inbox()["i1"])):
        loaded = view.load_launch(kind, run_id, card["id"], ZH)
        assert loaded.key == (kind, run_id, card["id"]) and loaded.title == card["title"]
        assert loaded.fingerprint == card["fingerprint"]
        assert loaded.snapshot.message == card["snapshot"]["preamble"] + card["snapshot"]["brief"]
        assert loaded.stamp is not None
    assert view.load_launch("proposal", run.run_id, "p1", ZH).stamp[1] == path.stat().st_ino
    path.unlink()
    assert view.load_launch("proposal", run.run_id, "p1", ZH) is None
    assert view.load_launch("inbox", "", "never", ZH) is None


def test_load_launch_manual_has_no_handoff(rig):
    loaded = view.load_launch("manual", "", "m9", ZH)
    assert loaded.key == ("manual", "", "m9") and loaded.stamp is None and loaded.title == ""
    assert loaded.snapshot.role == "dispatcher" and loaded.snapshot.brief == ""
    assert "交接內容 ---" not in loaded.snapshot.message


def test_proposal_of_unknown_run_is_ended(rig):
    """上一次啟動留下的資料夾：這次沒有這一輪。"""
    rig.write("p1", "leftover")
    assert view.load_launch("proposal", "leftover", "p1", ZH).blocked == "run_ended"


# --- 結束一輪 ---

def test_ended_run_blocks_all_proposals(rig):
    run = rig.open_run()
    for request_id in ("p1", "p2", "p3"):
        rig.write(request_id, run.run_id)
    rig.write("bad", run.run_id, title="")
    created = rig.agree("proposal", "p1", run.run_id)
    assert rig.end(run.run_id).status_code == 200
    seen = rig.run(run.run_id)
    assert (seen["active"], seen["ended_reason"]) == (False, "closed")
    blocked = {i["id"]: i["blocked"] for i in seen["proposals"]["items"]}
    assert blocked == {"p1": None, "p2": "run_ended", "p3": "run_ended", "bad": "run_ended"}
    assert [w["session_id"] for w in seen["workers"]] == [created.session_id]     # 工作不受影響


def test_end_run_is_idempotent_and_confirms(rig):
    run = rig.open_run()
    for _ in range(2):
        response = rig.end(run.run_id)
        assert response.status_code == 200
        assert response.json() == {"boot_id": registry.boot_id, "run_id": run.run_id, "ended": True}
    response = rig.end("nope")
    assert response.status_code == 404
    assert response.json() == {"boot_id": registry.boot_id, "error": "not_found"}


def test_end_run_responds_before_process_exits(rig):
    run = rig.open_run(spawn=rig.start(IGNORES_HANGUP))
    [session] = rig.real
    request, sent = rig.end_timed(run.run_id)
    assert sent.wait(1), "回應要等程序結束"
    assert session.alive()                                # 不理 SIGHUP，還要 1.5 秒才會被強制結束
    assert request.result(10).json()["ended"] is True
    assert not session.alive() and rig.bridge.live_ids() == set()
    assert rig.events(run.session_id) == ["open", "close"]


def _failing_close(rig: Rig, monkeypatch, result: bool | Exception = False) -> list[str]:
    """bridge 一直關不掉；回被要求關閉的 session。"""
    asked: list[str] = []

    def close(session_id: str) -> bool:
        asked.append(session_id)
        if isinstance(result, Exception):
            raise result
        return result

    monkeypatch.setattr(rig.bridge, "close_session", close)
    monkeypatch.setattr(sr, "_CLOSE_RETRY_SECONDS", 0.25)
    return asked


def test_other_requests_are_served_during_background_close(rig, monkeypatch):
    """關閉要等程序結束，不能占住事件迴圈。用 with 才會讓所有請求共用一個迴圈。"""
    run = rig.open_run()
    is_closing, go = threading.Event(), threading.Event()

    def close(_session_id: str) -> bool:
        is_closing.set()
        return go.wait(10)

    monkeypatch.setattr(rig.bridge, "close_session", close)
    with TestClient(rig.app) as client:
        ending = Background(lambda: client.post(
            f"/api/dispatch/runs/{run.run_id}/end", json={"boot_id": registry.boot_id}))
        try:
            assert is_closing.wait(5)
            other = Background(lambda: _ask_state(client))
            assert other.result(2).json()["runs"][0]["active"] is False
            assert not ending.done.is_set()               # 關閉真的還沒結束
        finally:
            go.set()
        assert ending.result().status_code == 200


def test_end_and_delete_retry_equally_long(rig, monkeypatch):
    run = rig.open_run()
    waits: list[float] = []
    monkeypatch.setattr(sr, "_CLOSE_RETRY_SECONDS", 0.123)
    monkeypatch.setattr(sr, "_is_tracked", lambda _session_id: True)
    monkeypatch.setattr(sr, "close_session_by_id",
                        lambda _session_id, *, retry_seconds=0: waits.append(retry_seconds) or True)
    assert rig.end(run.run_id).status_code == 200
    assert rig.client.delete(f"/api/sessions/{run.session_id}").status_code == 200
    assert waits == [0.123, 0.123]


def test_failed_background_close_is_tried_again(rig, monkeypatch, caplog):
    run = rig.open_run()
    asked = _failing_close(rig, monkeypatch)
    with caplog.at_level(logging.WARNING, logger="fledge_sidecar.routes.dispatch"):
        assert rig.end(run.run_id).status_code == 200
    warned = [r.levelname for r in caplog.records
              if r.name == "fledge_sidecar.routes.dispatch" and run.run_id in r.getMessage()]
    assert warned == ["WARNING"]
    first = len(asked)
    assert first > 1 and set(asked) == {run.session_id}   # 一次請求裡就會重試
    assert rig.end(run.run_id).json()["ended"] is True
    assert len(asked) > first


def test_background_close_error_is_logged(rig, monkeypatch, caplog):
    run = rig.open_run()
    _failing_close(rig, monkeypatch, RuntimeError("boom"))
    with caplog.at_level(logging.WARNING, logger="fledge_sidecar.routes.dispatch"):
        assert rig.end(run.run_id).json()["ended"] is True
    records = [r for r in caplog.records if r.name == "fledge_sidecar.routes.dispatch"]
    assert len(records) == 1
    assert run.run_id in records[0].getMessage() and records[0].exc_info is not None


def test_end_run_returns_while_a_launch_is_stuck(rig):
    run = rig.open_run()
    rig.write("i1")
    is_stuck, go = threading.Event(), threading.Event()

    def slow(_snap, session_id, gate):
        is_stuck.set()
        assert go.wait(10)
        return gate(lambda: rig.fake(session_id))

    launching = Background(lambda: rig.agree("inbox", "i1", spawn=slow))
    try:
        assert is_stuck.wait(5)
        request, _ = rig.end_timed(run.run_id)
        assert request.result(1).json()["ended"] is True  # 連背景關閉都不等那一筆
        assert not launching.done.is_set()
    finally:
        go.set()
    assert launching.result().outcome == "created"


# --- 等開工、等程序結束的，不占別人的執行緒 ---

@contextlib.contextmanager
def _gate_taken():
    """別的開工占住建立閘門。給放開它的函式；離開時一定放開。"""
    taken, go = threading.Event(), threading.Event()

    def hold() -> None:
        with registry._gate:
            taken.set()
            assert go.wait(30)

    holder = Background(hold)
    try:
        assert taken.wait(5)
        yield go.set
    finally:
        go.set()
        holder.result()


def _ask_end(client: TestClient, run_id: str) -> Background:
    return Background(lambda: client.post(f"/api/dispatch/runs/{run_id}/end", json={"boot_id": registry.boot_id}))


def _assert_others_are_served(rig: Rig, client: TestClient) -> None:
    """健康檢查、讀設定、開一個一般分頁再關掉。"""
    rig.monkeypatch.setenv("FLEDGE_TEST_COMMAND", "cat")
    for path in ("/api/health", "/api/config"):
        assert Background(lambda path=path: client.get(path)).result(2).status_code == 200
    opened = Background(lambda: client.post("/api/sessions", json={"path": rig.path("app-a"), "account": "work"})).result(2)
    assert opened.status_code == 200, opened.text
    closing = Background(lambda: client.delete(f"/api/sessions/{opened.json()['session_id']}"))
    assert closing.result(3).status_code == 200


def _waiting(limiter, client: TestClient | None = None) -> int:
    """拿到名額的加上排隊的。給了 client 就連共用的那 40 個一起算：改回共用時，紅在別人被拖住，不是紅在算不到。"""
    async def shared():
        return anyio.to_thread.current_default_thread_limiter().statistics()
    seen = [limiter.statistics(), *([client.portal.call(shared)] if client else [])]
    return sum(s.borrowed_tokens + s.tasks_waiting for s in seen)


def test_many_ends_waiting_for_a_launch_do_not_hold_up_others(rig):
    """同步端點共用 40 條執行緒。開工卡住時前端會一直重送「結束」，每一個都要等閘門。"""
    run = rig.open_run()
    with TestClient(rig.app) as client:
        with _gate_taken() as let_go:
            ends = [_ask_end(client, run.run_id) for _ in range(60)]
            _until(lambda: _waiting(dispatch_routes._END_TURNS, client) == 60, what="60 個都在等")
            _assert_others_are_served(rig, client)
            assert not [e for e in ends if e.done.is_set()]           # 還沒撤銷，一個都不能先回答
            let_go()
            answers = [e.result(10) for e in ends]
    assert [(a.status_code, a.json()["ended"]) for a in answers] == [(200, True)] * 60


def test_end_never_answers_before_a_launch_inside_the_gate_is_settled(rig):
    """說了「已結束」就不能再開出新的。開到一半的那一筆，要先等它登記好。"""
    run = rig.open_run()
    for name in ("p1", "p2"):
        rig.write(name, run.run_id)
    is_inside, go = threading.Event(), threading.Event()

    def slow(_snap, session_id, gate):
        def create():
            is_inside.set()
            assert go.wait(20)
            return rig.fake(session_id)
        return gate(create)

    with TestClient(rig.app) as client:
        launching = Background(lambda: rig.agree("proposal", "p1", run.run_id, spawn=slow))
        try:
            assert is_inside.wait(5)
            ends = [_ask_end(client, run.run_id) for _ in range(5)]
            _until(lambda: _waiting(dispatch_routes._END_TURNS) == 5, what="都在等")
            assert ends[0].is_waiting() and not [e for e in ends if e.done.is_set()]
        finally:
            go.set()
        assert launching.result().outcome == "created"
        assert [e.result(10).json()["ended"] for e in ends] == [True] * 5
    assert [len(r.workers) for r in registry.view().runs] == [1]      # 先進去的那一筆照樣登記到
    assert view.load_launch("proposal", run.run_id, "p2", ZH).blocked == "run_ended"


def test_many_runs_closing_do_not_hold_up_others(rig, monkeypatch):
    """關程序最久約 8 秒，成功開過的總調度沒有數量限制。撤銷也不能被它們擠掉。"""
    runs = [rig.open_run(f"m{i}") for i in range(45)]
    late = rig.open_run("late")
    real, go, closing, closed = rig.bridge.close_session, threading.Event(), set(), []

    def close(session_id: str) -> bool:
        if session_id not in rig.fakes:
            return real(session_id)
        closing.add(session_id)
        assert go.wait(30)
        closed.append(session_id)
        rig.fakes[session_id].is_running = False
        return True

    monkeypatch.setattr(rig.bridge, "close_session", close)
    with TestClient(rig.app) as client:
        try:
            ends = [_ask_end(client, run.run_id) for run in runs]
            _until(lambda: len(closing) == 40 and _waiting(dispatch_routes._CLOSE_TURNS, client) == 45, what="名額占滿")
            _assert_others_are_served(rig, client)
            ends.append(_ask_end(client, late.run_id))
            _until(lambda: registry._runs[late.run_id].ended_reason == "closed", what="撤銷有自己的名額")
        finally:
            go.set()
        assert {e.result(10).status_code for e in ends} == {200}
    assert sorted(closed) == sorted(run.session_id for run in [*runs, late])      # 每一輪都關到，各一次
    assert not [run for run in registry.view().runs if run.active or run.alive]


def test_repeated_ends_close_the_program_once(rig):
    """不擋重複的：真的在關的由終端機那邊保證只有一個，其他的等它。"""
    run = rig.open_run(spawn=rig.start(IGNORES_HANGUP))
    with TestClient(rig.app) as client:
        answers = [e.result(15) for e in [_ask_end(client, run.run_id) for _ in range(20)]]
    assert [a.json()["ended"] for a in answers] == [True] * 20
    assert not rig.real[0].alive() and rig.bridge.live_ids() == set()
    assert rig.events(run.session_id) == ["open", "close"]


def test_end_works_again_after_no_thread_could_be_started(rig, monkeypatch):
    """系統開不出執行緒：這次失敗，而且沒有留下排了隊卻沒人知道的工作；下一次照樣能結束。"""
    run = rig.open_run()
    asked = _failing_close(rig, monkeypatch, True)
    with TestClient(rig.app, raise_server_exceptions=False) as client:
        with monkeypatch.context() as broken:
            real, refused = threading.Thread.start, []

            def start(self):
                if type(self).__name__ == "WorkerThread":
                    refused.append(self)
                    raise RuntimeError("can't start new thread")
                real(self)
            broken.setattr(threading.Thread, "start", start)
            assert _ask_end(client, run.run_id).result(5).status_code == 500
            assert refused
        assert asked == [] and _waiting(dispatch_routes._END_TURNS) == 0
        assert _ask_end(client, run.run_id).result(5).json()["ended"] is True
    assert asked == [run.session_id]
    assert registry._runs[run.run_id].ended_reason == "closed"


def test_cancelled_while_waiting_to_close_gives_its_place_back(rig):
    """關閉 app 等太久時，uvicorn 會取消還在做的請求。角色已經撤銷；程序還在的，要能再關一次。"""
    run = rig.open_run(spawn=rig.start("cat\n"))
    turns = dispatch_routes._CLOSE_TURNS
    body = json.dumps({"boot_id": registry.boot_id}).encode()
    path = f"/api/dispatch/runs/{run.run_id}/end"
    scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "POST", "scheme": "http",
             "path": path, "raw_path": path.encode(), "query_string": b"", "server": ("test", 80), "client": ("test", 1),
             "headers": [(b"host", b"test"), (b"content-type", b"application/json")]}

    async def cancel_midway() -> None:
        others = [object() for _ in range(40)]
        for other in others:
            turns.acquire_on_behalf_of_nowait(other)          # 名額都有人用，這一個只能排隊
        sent, asked = [], asyncio.Queue()
        asked.put_nowait({"type": "http.request", "body": body, "more_body": False})

        async def send(message) -> None:
            sent.append(message)
        request = asyncio.create_task(rig.app(scope, asked.get, send))
        for _ in range(500):
            if turns.statistics().tasks_waiting == 1:
                break
            await asyncio.sleep(0.01)
        assert turns.statistics().tasks_waiting == 1 and sent[0]["status"] == 200
        request.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await request
        assert (turns.statistics().tasks_waiting, turns.borrowed_tokens) == (0, 40)
        for other in others:
            turns.release_on_behalf_of(other)

    asyncio.run(cancel_midway())
    assert turns.borrowed_tokens == dispatch_routes._END_TURNS.borrowed_tokens == 0
    seen = rig.run(run.run_id)
    assert (seen["active"], seen["dispatcher"]["alive"]) == (False, True)
    assert rig.end(run.run_id).json()["ended"] is True
    assert not rig.real[0].alive() and rig.events(run.session_id) == ["open", "close"]


def test_no_thread_to_close_with_leaves_it_manageable(rig, monkeypatch):
    """回答之後才發現開不出執行緒：角色已經撤銷、程序還在，面板看得到，再送一次就關掉。"""
    run = rig.open_run(spawn=rig.start("cat\n"))
    real, refused = anyio.to_thread.run_sync, []

    async def run_sync(fn, *args, **kwargs):
        if fn is dispatch_routes._close_dispatcher and not refused:
            refused.append(args)
            raise RuntimeError("can't start new thread")
        return await real(fn, *args, **kwargs)

    monkeypatch.setattr(anyio.to_thread, "run_sync", run_sync)
    with contextlib.suppress(RuntimeError):                    # 回應已經送出，錯誤只會進伺服器的 log
        rig.end(run.run_id)
    assert refused == [(run.run_id, run.session_id)]
    seen = rig.run(run.run_id)
    assert (seen["active"], seen["dispatcher"]["alive"]) == (False, True)
    assert rig.end(run.run_id).json()["ended"] is True and not rig.real[0].alive()


@contextlib.contextmanager
def _real_server(app):
    """真的 uvicorn，給要自己控制連線的測試。給連接埠。"""
    with socket.create_server(("127.0.0.1", 0)) as listener:
        server = uvicorn.Server(uvicorn.Config(app, log_level="error", lifespan="off"))
        running = Background(lambda: server.run(sockets=[listener]))
        try:
            _until(lambda: server.started, what="伺服器就緒")
            yield listener.getsockname()[1]
        finally:
            server.should_exit = True
            running.result(15)


def test_end_is_finished_even_if_the_client_gives_up(rig):
    """前端 10 秒就放棄。等閘門時斷線的，放行之後仍要撤銷並關掉程序。"""
    run = rig.open_run(spawn=rig.start(IGNORES_HANGUP))
    body = json.dumps({"boot_id": registry.boot_id}).encode()
    head = (f"POST /api/dispatch/runs/{run.run_id}/end HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n"
            f"Content-Length: {len(body)}\r\n\r\n").encode()
    with _real_server(rig.app) as port, _gate_taken() as let_go:
        with socket.create_connection(("127.0.0.1", port)) as client:
            client.sendall(head + body)
            _until(lambda: _waiting(dispatch_routes._END_TURNS) == 1, what="在等閘門")
        time.sleep(0.3)                                  # 讓伺服器看到斷線
        assert registry._runs[run.run_id].ended_reason is None
        let_go()
        _until(lambda: not rig.real[0].alive(), what="程序關掉")
    assert registry._runs[run.run_id].ended_reason == "closed"
    assert rig.events(run.session_id) == ["open", "close"]


def test_ended_dispatcher_still_alive_is_manageable(rig, monkeypatch):
    run = rig.open_run()
    asked = _failing_close(rig, monkeypatch)
    rig.end(run.run_id)
    seen = rig.run(run.run_id)
    assert (seen["active"], seen["dispatcher"]["alive"]) == (False, True)
    assert seen["dispatcher"]["session_id"] == run.session_id
    for path in (rig.path("app-a"), ""):
        response = rig.set_dispatcher(path)
        assert (response.status_code, response.json()) == (409, {"error": "dispatch_in_use"})
    before = len(asked)
    assert rig.end(run.run_id).json()["ended"] is True and len(asked) > before
    assert rig.run(run.run_id)["active"] is False

    rig.fakes[run.session_id].is_running = False          # 終於結束
    assert rig.run(run.run_id)["dispatcher"]["alive"] is False
    assert rig.set_dispatcher(rig.path("app-a")).status_code == 200


def test_boot_id_mismatch_is_409(rig):
    run = rig.open_run()
    response = rig.end(run.run_id, boot_id="another-boot")
    assert response.status_code == 409
    assert response.json() == {"boot_id": registry.boot_id, "error": "boot_changed"}
    assert rig.run(run.run_id)["active"] is True


# --- 讀狀態同一時間只跑一個 ---

def _ask_state(client: TestClient):
    return client.get("/api/dispatch/state", params={"lang": ZH})


@contextlib.contextmanager
def _state_waiting_for_a_launch(rig: Rig, monkeypatch, client: TestClient):
    """一筆開工卡在閘門前，第一個讀狀態正在等它。給（那個請求, 碰過 bridge 與登記表的紀錄），
    離開時放開。"""
    rig.write("stuck")
    is_stuck, go, is_reading = threading.Event(), threading.Event(), threading.Event()
    touched: list[str] = []
    real_view, real_reap = registry.view, rig.bridge.reap_pending

    def slow(_snap, session_id, gate):
        is_stuck.set()
        assert go.wait(20)
        return gate(lambda: rig.fake(session_id))

    def view_spy():
        touched.append("view")
        is_reading.set()
        return real_view()

    launching = Background(lambda: rig.agree("inbox", "stuck", spawn=slow))
    try:
        assert is_stuck.wait(5)
        monkeypatch.setattr(registry, "view", view_spy)
        monkeypatch.setattr(rig.bridge, "reap_pending", lambda: touched.append("reap") or real_reap())
        first = Background(lambda: _ask_state(client))
        assert is_reading.wait(5) and first.is_waiting()
        yield first, touched
        assert not first.done.is_set()                    # 從頭到尾都還在等
    finally:
        go.set()
    assert launching.result().outcome == "created"


def test_state_is_busy_while_another_is_waiting(rig, monkeypatch):
    with _state_waiting_for_a_launch(rig, monkeypatch, rig.client) as (first, touched):
        second = Background(lambda: _ask_state(rig.client)).result(1)
        assert second.status_code == 503
        assert second.json() == {"boot_id": registry.boot_id, "error": "busy"}
        assert touched == ["reap", "view"]                # 只有第一個碰過
    assert first.result().status_code == 200
    assert len(first.result().json()["runs"]) == 1        # 等到了，看得到剛開好的那一輪
    assert len(rig.state()["runs"]) == 1


def test_waiting_states_never_use_up_the_threads(rig, monkeypatch):
    """前端放棄的請求，在 sidecar 仍占著執行緒：都去等的話，其他分頁的請求也會跟著停住。

    同步端點共用一個執行緒池，每個事件迴圈一份，大小是 anyio 的預設 40。`with TestClient` 讓所有請求
    跑在同一個迴圈，跟真的 sidecar 一樣共用那 40 條；不用 with 的話每個請求各有一個池，永遠占不滿。
    其他請求挑的兩個都是同步端點，要拿得到執行緒才回得來。
    """
    async def pool_size() -> float:
        return anyio.to_thread.current_default_thread_limiter().total_tokens

    run = rig.open_run()
    with TestClient(rig.app) as client:
        count = int(client.portal.call(pool_size)) + 10
        assert count == 50
        with _state_waiting_for_a_launch(rig, monkeypatch, client) as (first, touched):
            flood = [Background(lambda: _ask_state(client)) for _ in range(count)]
            deadline = time.monotonic() + 3
            for request in flood:                         # 只是等它們都送到，結果最後才看
                request.done.wait(max(0.0, deadline - time.monotonic()))
            config = Background(lambda: client.get("/api/config"))
            ending = Background(lambda: client.post(
                f"/api/dispatch/runs/{run.run_id}/end", json={"boot_id": registry.boot_id}))
            assert config.result(2).status_code == 200
            assert ending.result(2).json()["ended"] is True
            assert [request.result(1).status_code for request in flood] == [503] * count
            assert touched == ["reap", "view"]
        assert first.result().status_code == 200


def test_state_recovers_after_an_error(rig, monkeypatch):
    with monkeypatch.context() as broken:
        broken.setattr(view, "build_state", lambda _lang: 1 / 0)
        assert _ask_state(rig.client).status_code == 500
    assert _ask_state(rig.client).status_code == 200


# --- 沒有人在看的時候 ---

@pytest.mark.parametrize("dies_at", [1, 2, 3], ids=["first-look", "second-look", "third-look"])
def test_one_state_never_contradicts_itself_when_things_die_midway(rig, dies_at):
    """讀狀態的途中總調度與工作結束：同一個回應裡，每一處都要說同一件事；背景服務自己已經知道結束的，不能還說在進行。"""
    run = rig.open_run()
    for name in ("p1", "p2"):
        rig.write(name, run.run_id)
    worker = rig.agree("proposal", "p1", run.run_id)
    looks = {}

    def dying(session_id):
        def alive() -> bool:
            looks[session_id] = looks.get(session_id, 0) + 1
            return looks[session_id] < dies_at
        return alive

    for session_id in (run.session_id, worker.session_id):
        rig.fakes[session_id].alive = dying(session_id)
    state = rig.state()
    [seen] = state["runs"]

    knew_dead = registry._runs[run.run_id].ended_reason is not None
    assert seen["active"] is (not knew_dead) and seen["dispatcher"]["alive"] is (not knew_dead)
    assert (seen["ended_reason"] is not None) is knew_dead
    assert {i["id"]: i["blocked"] for i in seen["proposals"]["items"]}["p2"] == ("run_ended" if knew_dead else None)
    assert state["total_active"] == len(seen["workers"])
    assert bool(seen["workers"]) is (dies_at == 3)       # 收尾看一次、組狀態看一次；第三次之後才結束的還不知道
    assert knew_dead is (dies_at != 3)


def test_dead_unmounted_worker_is_reaped(rig, monkeypatch):
    monkeypatch.setattr(pty_bridge, "_UNATTENDED_SECONDS", 0)
    run = rig.open_run()
    rig.write("p1", run.run_id)
    # 有輸出沒被讀走的程序，作業系統會一直說它還活著：狀態端點要自己把輸出讀掉
    worker = rig.agree("proposal", "p1", run.run_id, spawn=rig.start("echo 做完了\n"))
    assert worker.outcome == "created" and rig.bridge.live_ids() == {worker.session_id}
    _until(lambda: rig.run(run.run_id)["workers"] == [], what="工作從清單消失")
    assert rig.bridge.live_ids() == set()
    assert rig.events(worker.session_id) == ["open", "close"]
    assert rig.proposals(run.run_id)["p1"]["result"]["outcome"] == "created"


def test_state_reaps_and_drains_every_time(rig, monkeypatch):
    called: list[str] = []
    for name in ("reap_pending", "drain_unattended"):
        monkeypatch.setattr(rig.bridge, name, lambda _name=name: called.append(_name))
    rig.state()
    rig.save_config(dispatcher_project="")
    rig.state()
    assert sorted(called) == ["drain_unattended"] * 2 + ["reap_pending"] * 2


def test_one_failed_cleanup_does_not_skip_the_rest(rig, monkeypatch):
    """每個只交出一次：前面那個出錯就停的話，後面的再也沒有人收。"""
    runs = [rig.open_run(f"m{number}") for number in range(3)]
    asked: list[str] = []
    locks_held: list[bool] = []          # 只記下來：在這裡斷言會被端點當成關閉失敗接走

    def close(session_id: str) -> bool:
        asked.append(session_id)
        locks_held.append(registry._lock.locked() or registry._gate.locked())
        if len(asked) == 1:
            raise RuntimeError("boom")
        return True

    monkeypatch.setattr(rig.bridge, "close_session", close)
    for fake in rig.fakes.values():
        fake.is_running = False
    rig.state()
    assert asked == [run.session_id for run in runs]
    assert locks_held == [False] * 3


# --- 重新掛上時重畫 ---

@pytest.fixture
def sizes(monkeypatch) -> list[tuple[int, int, float]]:
    """依序記下調度終端機被設成的（列, 欄, 時刻）；照樣真的設。"""
    seen: list[tuple[int, int, float]] = []
    real = pty_bridge._TrackedPty.setwinsize

    def setwinsize(self, rows, cols):
        with pytest.raises(RuntimeError):          # 在事件迴圈裡等的話，所有分頁都會停住
            asyncio.get_running_loop()
        seen.append((rows, cols, time.monotonic()))
        real(self, rows, cols)

    monkeypatch.setattr(pty_bridge._TrackedPty, "setwinsize", setwinsize)
    return seen


@pytest.mark.parametrize(("rows", "nudged"), [(40, 39), (2, 1), (1, 2)])
def test_redraw_nudges_rows_and_puts_them_back(rig, sizes, rows, nudged):
    """大小真的變了程式才會重畫；只剩一列時不能縮成 0，改成多一列。"""
    run = rig.open_run(spawn=rig.start("cat\n"))
    sizes.clear()                                  # 開程序時也會設一次
    response = rig.redraw(run.session_id, rows)
    assert (response.status_code, response.json()) == (200, {"boot_id": registry.boot_id})
    assert [(r, c) for r, c, _ in sizes] == [(nudged, 120), (rows, 120)]
    assert sizes[1][2] - sizes[0][2] >= 0.1        # 太快放回，程式看不到變化
    [session] = rig.real
    assert session.pty.getwinsize() == (rows, 120)


@pytest.fixture
def pauses(monkeypatch):
    """重畫停在「縮了、還沒放回」的那一刻。`reached` 每停一次放一張票，`resume` 收一張票才往下走。"""
    reached, resume = threading.Semaphore(0), [threading.Event(), threading.Event()]
    turn = iter(resume)

    class _Time:
        @staticmethod
        def sleep(_seconds):
            mine = next(turn)
            reached.release()
            assert mine.wait(10)

    monkeypatch.setattr(dispatch_routes, "time", _Time)
    yield reached, resume
    for event in resume:
        event.set()


def _resize(rig, session_id: str, rows: int, cols: int):
    return rig.client.post(f"/api/sessions/{session_id}/resize", json={"rows": rows, "cols": cols})


# (39, 120) 剛好是暫時縮成的大小；(40, 120) 剛好是重畫要放回的大小
@pytest.mark.parametrize("newer", [(55, 90), (39, 120), (40, 120)], ids=["other", "nudged", "same"])
def test_redraw_never_overrides_a_newer_size(rig, sizes, pauses, newer):
    reached, resume = pauses
    run = rig.open_run(spawn=rig.start("cat\n"))
    [session] = rig.real
    sizes.clear()
    old = Background(lambda: rig.redraw(run.session_id, 40, 120))
    assert reached.acquire(timeout=5)
    assert session.pty.getwinsize() == (39, 120)
    assert _resize(rig, run.session_id, *newer).status_code == 200
    resume[0].set()
    assert old.result(5).status_code == 200
    assert session.pty.getwinsize() == newer
    assert [(r, c) for r, c, _ in sizes] == [(39, 120), newer]     # 舊的沒有再改一次


@pytest.mark.parametrize("first_back", [0, 1], ids=["older-first", "newer-first"])
def test_overlapping_redraws_end_at_the_later_size(rig, sizes, pauses, first_back):
    reached, resume = pauses
    run = rig.open_run(spawn=rig.start("cat\n"))
    [session] = rig.real
    redraws = []
    for rows, cols in ((40, 120), (55, 90)):
        redraws.append(Background(lambda rows=rows, cols=cols: rig.redraw(run.session_id, rows, cols)))
        assert reached.acquire(timeout=5)
    for index in (first_back, 1 - first_back):
        resume[index].set()
        assert redraws[index].result(5).status_code == 200
    assert session.pty.getwinsize() == (55, 90)


def test_redraw_works_for_workers(rig, sizes):
    run = rig.open_run()
    rig.write("p1", run.run_id)
    worker = rig.agree("proposal", "p1", run.run_id, spawn=rig.start("cat\n"))
    sizes.clear()
    assert rig.redraw(worker.session_id).status_code == 200
    assert [r for r, _, _ in sizes] == [39, 40]


def test_redraw_only_for_live_dispatch_sessions(rig, sizes):
    ordinary = rig.bridge.create_session(command=["/bin/cat"], cwd=str(rig.tmp), env_overrides={})
    before = ordinary.pty.getwinsize()
    ended = rig.open_run(spawn=rig.start("exit 0\n"))
    _until(lambda: not rig.real[0].alive(), what="總調度結束")
    assert rig.bridge.has_session(ended.session_id)      # 還沒收尾，只是程序已經結束
    sizes.clear()
    for session_id in (ordinary.session_id, ended.session_id, "nope"):
        response = rig.redraw(session_id)
        assert response.status_code == 404, session_id
        assert response.json() == {"boot_id": registry.boot_id, "error": "not_found"}
    assert sizes == [] and ordinary.pty.getwinsize() == before


def test_redraw_checks_boot_id_and_size(rig, sizes):
    run = rig.open_run(spawn=rig.start("cat\n"))
    sizes.clear()
    stale = rig.redraw(run.session_id, boot_id="old")
    assert (stale.status_code, stale.json()) == (
        409, {"boot_id": registry.boot_id, "error": "boot_changed"})
    for rows, cols in ((0, 80), (24, 0), (-1, 80), (2001, 80), (24, 2001)):
        _assert_invalid(rig.redraw(run.session_id, rows, cols))
    assert sizes == []
    assert rig.redraw(run.session_id, 2000, 2000).status_code == 200


@pytest.fixture
def broken_size(rig, monkeypatch):
    """回一個開關：開著的時候，底層改大小會失敗。只對 `rig.real` 的第一個有用。"""
    run = rig.open_run(spawn=rig.start("cat\n"))
    real, broken = rig.real[0].pty.setwinsize, [False]

    def setwinsize(rows, cols):
        if broken[0]:
            raise OSError(errno.EIO, "改不了")
        real(rows, cols)
    monkeypatch.setattr(rig.real[0].pty, "setwinsize", setwinsize, raising=False)
    return run.session_id, broken


def test_failed_resize_is_not_reported_as_done(rig, broken_size):
    """說成成功的話，前端記得「已經報過這個大小」，之後不會再送。"""
    session_id, broken = broken_size
    broken[0] = True
    response = _resize(rig, session_id, 50, 132)
    assert (response.status_code, response.json()) == (503, {"error": "resize_failed"})
    broken[0] = False
    assert _resize(rig, session_id, 50, 132).status_code == 200
    assert rig.real[0].pty.getwinsize() == (50, 132)


def test_failed_redraw_is_not_reported_as_done(rig, broken_size):
    session_id, broken = broken_size
    broken[0] = True
    response = rig.redraw(session_id)
    assert (response.status_code, response.json()) == (503, {"boot_id": registry.boot_id, "error": "resize_failed"})
    broken[0] = False
    assert rig.redraw(session_id).status_code == 200


def test_redraw_while_closing_is_skipped_without_error(rig, sizes):
    """關閉進行中改大小會被略過；關不掉的話，前端會再叫一次。"""
    run = rig.open_run(spawn=rig.start("cat\n"))
    sizes.clear()
    [session] = rig.real
    assert session._control.claim_close()
    assert rig.redraw(run.session_id).status_code == 200
    assert sizes == []
    assert session._control.release_if_alive()
    assert rig.redraw(run.session_id).status_code == 200
    assert [r for r, _, _ in sizes] == [39, 40]


# --- 參數不對 ---

def _assert_invalid(response) -> None:
    """跟其他錯誤同一個形狀，而且不把送來的內容照樣送回去。"""
    assert (response.status_code, response.json()) == (
        422, {"boot_id": registry.boot_id, "error": "invalid_request"})


def test_invalid_requests_say_which_boot(rig):
    run = rig.open_run()
    end, redraw = f"/api/dispatch/runs/{run.run_id}/end", f"/api/dispatch/sessions/{run.session_id}/redraw"
    boot = {"boot_id": registry.boot_id}
    _assert_invalid(rig.client.get("/api/dispatch/state"))
    _assert_invalid(rig.client.get("/api/dispatch/state", params={"lang": "SECRET"}))
    for url in (end, redraw):
        _assert_invalid(rig.client.post(url))
        _assert_invalid(rig.client.post(url, content=b"{SECRET", headers={"Content-Type": "application/json"}))
        _assert_invalid(rig.client.post(url, json={"boot_id": 1, "rows": 24, "cols": 80}))
        _assert_invalid(rig.client.post(url, json=boot | {"rows": 24, "cols": 80, "extra": "SECRET"}))
    _assert_invalid(rig.client.post(redraw, json=boot | {"rows": "SECRET", "cols": 80}))
    assert rig.run(run.run_id)["active"] is True


def test_internal_errors_are_not_reported_as_invalid_requests(rig, monkeypatch):
    """自己的錯誤說成「參數不對」，就不會留下錯誤紀錄，也沒有人知道該修。"""
    def broken(_lang):
        raise RuntimeError("boom")

    monkeypatch.setattr(view, "build_state", broken)
    assert rig.client.get("/api/dispatch/state", params={"lang": "en"}).status_code == 500


def test_other_routes_keep_their_own_invalid_response(rig):
    for response in (rig.client.put("/api/config/dispatcher-project", json={}),
                     rig.client.post("/api/sessions/s1/resize", json={"rows": "x", "cols": 1}),
                     rig.client.post("/api/sessions", json={})):
        assert response.status_code == 422
        assert set(response.json()) == {"detail"}
        assert {"loc", "msg", "type"} <= set(response.json()["detail"][0])


# --- 不送任何輸入、都要認證 ---

def _dispatch_routes() -> set[tuple[str, str]]:
    return {(method, route.path) for route in dispatch_routes.router.routes for method in route.methods}


def test_dispatch_code_never_writes_pty(rig, monkeypatch):
    written: list = []

    def refuse(_self, *args):
        written.append(args)             # 拋的錯可能被接走，所以也記下來
        raise AssertionError("調度不得寫終端機")

    monkeypatch.setattr(PtyBridge, "write", refuse)
    run = rig.open_run(spawn=rig.start("cat\n"))
    rig.write("p1", run.run_id)
    rig.agree("proposal", "p1", run.run_id, spawn=rig.start("cat\n"))
    rig.write("p2", run.run_id)
    rig.write("i1")
    rig.state()
    assert rig.redraw(run.session_id).status_code == 200
    draft = rig.client.post("/api/dispatch/manual-draft", json={"lang": ZH, "brief": ""}).json()["item"]
    assert rig.client.post("/api/dispatch/name-check", json={"name": "x"}).status_code == 200
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", "cat")
    item = {name: draft[name] for name in ("kind", "run_id", "id", "fingerprint")} | {"attempt_id": "a1"}
    body = {"boot_id": registry.boot_id, "lang": ZH, "items": [item]}
    assert rig.client.post("/api/dispatch/launch", json=body).json()["results"][0]["outcome"] == "created"
    ref = {name: draft[name] for name in ("kind", "run_id", "id")} | {"boot_id": registry.boot_id}
    assert rig.client.post("/api/dispatch/attempts/a1/settle", json=ref).status_code == 200
    assert rig.end(run.run_id).status_code == 200
    rig.state()
    assert written == []
    # 加了端點就要一起跑過
    assert _dispatch_routes() == {
        ("GET", "/api/dispatch/state"), ("POST", "/api/dispatch/runs/{run_id}/end"),
        ("POST", "/api/dispatch/manual-draft"), ("POST", "/api/dispatch/name-check"), ("POST", "/api/dispatch/launch"),
        ("POST", "/api/dispatch/attempts/{attempt_id}/settle"),
        ("POST", "/api/dispatch/sessions/{session_id}/redraw")}

    sources = [*Path(view.__file__).parent.glob("*.py"), Path(dispatch_routes.__file__)]
    assert len(sources) >= 8 and "launcher.py" in {source.name for source in sources}
    for source in sources:
        names = {node.attr if isinstance(node, ast.Attribute) else node.id
                 for node in ast.walk(ast.parse(source.read_text(encoding="utf-8")))
                 if isinstance(node, (ast.Attribute, ast.Name))}
        assert not names & {"write", "write_all", "_tracked_input"}, source.name


def test_all_routes_require_token(rig, monkeypatch):
    monkeypatch.delenv("FLEDGE_TEST_UNAUTH")
    monkeypatch.setenv("FLEDGE_TOKEN", "secret")
    routes = _dispatch_routes() | {("PUT", "/api/config/dispatcher-project")}
    assert len(routes) >= 3
    for method, path in routes:
        url = path.replace("{run_id}", "r1").replace("{session_id}", "s1").replace("{attempt_id}", "a1")
        assert rig.client.request(method, url).status_code == 401, (method, path)
        allowed = rig.client.request(method, url, headers={"X-Fledge-Token": "secret"})
        assert allowed.status_code == 422, (method, path)      # 過了認證，缺參數


# --- 前端的形狀檢查用的樣本 ---

_FRONTEND_STATES = Path(__file__).resolve().parents[2] / "src/lib/__fixtures__/dispatch-states.json"
_RANDOM_KEYS = ("boot_id", "run_id", "session_id", "ws", "fingerprint", "attempt_id")


def _stable(rig: Rig, state: dict) -> dict:
    """把每次都不同的值換成固定的，形狀與其他內容不動。"""
    names: dict[str, str] = {str(rig.tmp): "/fledge-test"}

    def collect(value) -> None:
        if isinstance(value, dict):
            for key, inner in value.items():
                if key in _RANDOM_KEYS and isinstance(inner, str) and inner and inner not in names:
                    taken = sum(name.startswith(key.replace("_", "-")) for name in names.values())
                    names[inner] = f"{key.replace('_', '-')}-{taken + 1}"
                collect(inner)
            if isinstance(value.get("preamble"), str):
                value["preamble"] = "（開工說明）"        # 措辭另外測，改一個字不必重產樣本
        elif isinstance(value, list):
            for inner in value:
                collect(inner)

    collect(state)
    text = json.dumps(state, ensure_ascii=False)
    for actual in sorted(names, key=len, reverse=True):
        text = text.replace(actual, names[actual])
    return json.loads(text)


def test_frontend_samples_are_what_the_sidecar_really_returns(rig, monkeypatch):
    """前端收到形狀不對的回應會當成讀取失敗。它檢查得太嚴時，沒啟用的人會一直重問，
    所以那邊的測試用這裡產生的樣本，不用手寫的。"""
    monkeypatch.setattr(attention, "watch", lambda _targets: None)     # 有沒有剛好查完，樣本會不一樣
    states = {"empty": _stable(rig, rig.state())}
    rig.save_config(dispatcher_project="")
    states["disabled"] = _stable(rig, rig.state())
    rig.config_path.write_text("{", encoding="utf-8")
    states["config_broken"] = _stable(rig, rig.state())
    rig.save_config(dispatcher_project=rig.path("hub"))

    ended = rig.open_run()
    assert rig.end(ended.run_id).status_code == 200
    states["ended_run"] = _stable(rig, rig.state())
    run = rig.open_run("m2")
    rig.write("p1", run.run_id, mtime=1_900_000_000, project="/nowhere")
    states["blocked_proposal"] = _stable(rig, rig.state())
    rig.write("p2", run.run_id, mtime=1_900_000_100)
    rig.write("i1", mtime=1_900_000_200)
    rig.agree("proposal", "p2", run.run_id)
    states["created_proposal"] = _stable(rig, rig.state())

    rig.write("i2", mtime=1_900_000_300)
    monkeypatch.setattr(limits, "INBOX_MAX", 1)           # 不必真的放二十幾個檔，樣本才不會太長
    states["inbox_truncated"] = _stable(rig, rig.state())
    rig.folder().rename(rig.tmp / "moved-inbox")
    rig.folder().write_text("這裡應該是資料夾", encoding="utf-8")
    states["inbox_unreadable"] = _stable(rig, rig.state())

    cut = states["inbox_truncated"]["inbox"]
    assert (cut["truncated"], [i["id"] for i in cut["items"]]) == (True, ["i2"])
    assert states["inbox_unreadable"]["inbox"]["status"] == "unreadable"
    [_, live] = states["created_proposal"]["runs"]
    assert {i["id"]: (i["state"], i["blocked"]) for i in live["proposals"]["items"]} == {
        "p1": ("pending", "project_missing"), "p2": ("created", None)}
    assert states["ended_run"]["runs"][0]["active"] is False
    assert (states["disabled"]["enabled"], states["config_broken"]["config_readable"]) == (False, False)

    actual = json.dumps(states, ensure_ascii=False, indent=1) + "\n"
    fresh = rig.tmp / "dispatch-states.json"
    fresh.write_text(actual, encoding="utf-8")
    assert _FRONTEND_STATES.exists() and states == json.loads(_FRONTEND_STATES.read_text(encoding="utf-8")), (
        f"回應的形狀變了：確認前端也跟著改，再把 {fresh} 蓋到 {_FRONTEND_STATES.name}")
