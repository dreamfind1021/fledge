"""調度的分頁是不是停著等使用者（票 96）。

查詢指令一律是這裡寫的假程式，照設定目錄裡的檔案回答；不執行真的 claude。時鐘也是假的，不用真的等 10 秒。
"""
import json
import os
import shutil
import threading
import time
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from fledge_sidecar.app import create_app
from fledge_sidecar.dispatch import attention, view
from fledge_sidecar.dispatch.attention import Target
from fledge_sidecar.dispatch.compose import LaunchSnapshot
from fledge_sidecar.dispatch.registry import registry
from fledge_sidecar.paths import folder_identity
from fledge_sidecar.pty_bridge import Moment
from fledge_sidecar.routes import dispatch as dispatch_routes
from fledge_sidecar.routes import sessions
from test_dispatch_registry import Background
from test_dispatch_routes import Rig, rig  # noqa: F401  rig 是 fixture
from test_sessions import _until

_real_find_command = attention.find_command      # 匯入時就拿：conftest 之後會換掉它

# 記下怎麼被叫的；`hold` 在就一直等（自己再開一個子程序等，才看得出有沒有整組收掉）
_CLAUDE = """#!/bin/sh
echo "$$|$PWD|$CLAUDE_CONFIG_DIR|$*|$FLEDGE_TOKEN$FLEDGE_PORT$FLEDGE_TEST_UNAUTH" >> "$(dirname "$0")/calls"
while [ -e "$CLAUDE_CONFIG_DIR/hold" ]; do sleep 0.02; done
if [ -e "$CLAUDE_CONFIG_DIR/child" ]; then sleep 30 & echo $! > "$CLAUDE_CONFIG_DIR/child"; wait; fi
cat "$CLAUDE_CONFIG_DIR/reply"
exit "$(cat "$CLAUDE_CONFIG_DIR/code")"
"""


class Lab:
    def __init__(self, tmp: Path, monkeypatch) -> None:
        self.tmp, self.monkeypatch = tmp.resolve(), monkeypatch
        self.now = Moment(1_900_000_000.0, 5_000.0)
        monkeypatch.setattr(attention, "moment", lambda: self.now)
        self.claude = self.tmp / "claude"
        self.claude.write_text(_CLAUDE)
        self.claude.chmod(0o755)
        monkeypatch.setattr(attention, "find_command", lambda: [str(self.claude), "agents", "--json"])
        monkeypatch.setattr(attention, "QUERY_LIMIT_SECONDS", 20.0)      # 機器忙的時候不能真的逾時
        self.config = self.folder("config")

    def folder(self, name: str) -> Path:
        path = self.tmp / name
        path.mkdir(parents=True)
        self.fill(path)
        return path

    def fill(self, path: Path) -> None:
        """已經用過的設定目錄，加上假程式要看的檔。"""
        (path / "code").write_text("0")
        self.settings(path)
        self.reply([], path)

    def settings(self, folder: Path | None = None, text: str = "{}", *, is_known: bool = True) -> None:
        """寫設定檔。`is_known`＝當成上一輪就看過這個樣子了，這一輪可以直接查。"""
        path = folder or self.config
        (path / ".claude.json").write_text(text)
        if is_known and hasattr(attention, "_settings_stamp"):
            attention._watcher._stamps[folder_identity(str(path))] = attention._settings_stamp(str(path))

    def reply(self, rows, folder: Path | None = None) -> None:
        """`rows` 是 [(pid, status)]，或原封不動的文字。"""
        text = rows if isinstance(rows, str) else json.dumps(
            [{"pid": pid, "status": status, "kind": "interactive", "cwd": "/", "startedAt": 1} for pid, status in rows])
        ((folder or self.config) / "reply").write_text(text)

    def tick(self, seconds: float) -> None:
        self.now = Moment(self.now.wall + seconds, self.now.mono + seconds)

    def target(self, name: str = "s1", pid: int = 101, folder: Path | str | None = None, *, age: float = 60) -> Target:
        path = str(folder or self.config)
        return Target(name, pid, Moment(self.now.wall - age, self.now.mono - age), path, folder_identity(path))

    def settle(self) -> None:
        _until(lambda: not attention._watcher._running, what="查詢做完")

    def ask(self, *targets: Target) -> list[str]:
        """離上次夠久、查完一次，回每個分頁的值。"""
        self.tick(2)
        attention.watch(targets)
        self.settle()
        return [attention.read(t.session_id)[0] for t in targets]

    def calls(self) -> list[list[str]]:
        path = self.tmp / "calls"
        return [line.split("|") for line in path.read_text().splitlines()] if path.exists() else []

    def hold(self, folder: Path | None = None):
        """讓之後的查詢卡住；回放開用的函式。"""
        flag = (folder or self.config) / "hold"
        flag.touch()
        return flag.unlink


@pytest.fixture
def lab(tmp_path, monkeypatch):
    lab = Lab(tmp_path, monkeypatch)
    yield lab
    attention.shutdown()


# --- 怎麼判斷 ---

@pytest.mark.parametrize(("status", "value"), [
    ("waiting", "waiting"), ("busy", "none"), ("idle", "none"), ("brand_new", "unknown"), (None, "unknown"), (["waiting"], "unknown")])
def test_status_of_the_one_match_decides(lab, status, value):
    lab.reply([(101, status), (999, "waiting")])
    assert lab.ask(lab.target()) == [value]


def test_unknown_until_the_first_answer_and_reading_does_not_wait(lab):
    release = lab.hold()
    lab.reply([(101, "waiting")])
    attention.watch([lab.target()])
    _until(lambda: lab.calls(), what="查詢開始")
    assert Background(lambda: attention.read("s1")).result(1) == ("unknown", None)
    Background(lambda: attention.watch([lab.target()])).result(1)
    release()
    lab.settle()
    assert attention.read("s1") == ("waiting", 0)
    assert attention.read("沒看過的") == ("unknown", None)


def test_listed_then_gone_is_unknown_not_a_trust_question(lab):
    """第 2 秒出現、第 4 秒不見。"""
    target = lab.target(age=0)
    lab.reply([(101, "busy")])
    assert lab.ask(target) == ["none"]
    lab.reply([])
    assert lab.ask(target) == ["unknown"]
    lab.tick(60)
    assert lab.ask(target) == ["unknown"]


@pytest.mark.parametrize(("age", "value"), [(9.99, "none"), (10.0, "not_listed"), (60, "not_listed")])
def test_never_listed_depends_on_how_long_it_has_been_running(lab, age, value):
    assert lab.ask(lab.target(age=age - 2)) == [value]      # ask 自己先過 2 秒


def test_time_asleep_counts_as_running(lab):
    """單調時鐘在電腦睡眠時可能停住。"""
    target = replace(lab.target(), created_at=Moment(lab.now.wall - 60, lab.now.mono))
    assert lab.ask(target) == ["not_listed"]


def test_two_rows_with_the_same_pid_are_not_a_match(lab):
    lab.reply([(101, "waiting"), (101, "idle")])
    target = lab.target()
    assert lab.ask(target) == ["unknown"]
    lab.reply([])
    assert lab.ask(target) == ["unknown"]                    # 算出現過


@pytest.mark.parametrize("break_it", [
    pytest.param(lambda lab: (lab.config / "code").write_text("1"), id="exit-1"),
    pytest.param(lambda lab: lab.reply("{寫到一"), id="bad-json"),
    pytest.param(lambda lab: lab.reply('{"sessions": []}'), id="not-a-list"),
    pytest.param(lambda lab: lab.reply("[1]"), id="not-objects"),
    pytest.param(lambda lab: lab.reply('[{"process": 101, "status": "idle", "kind": "interactive"}]'), id="no-pid"),
    pytest.param(lambda lab: lab.reply('[{"pid": true, "kind": "interactive"}]'), id="bool-pid"),
    pytest.param(lambda lab: lab.reply('[{"pid": 0, "status": "idle", "kind": "interactive"}]'), id="zero-pid"),
    pytest.param(lambda lab: lab.reply('[{"pid": -101, "status": "idle", "kind": "interactive"}]'), id="negative-pid"),
    pytest.param(lambda lab: lab.monkeypatch.setattr(attention, "find_command", lambda: None), id="no-claude"),
    pytest.param(lambda lab: lab.monkeypatch.setattr(attention, "find_command", lambda: ["/nowhere/claude"]), id="cannot-run"),
])
def test_a_failed_query_replaces_the_old_answer(lab, break_it):
    lab.reply([(101, "waiting")])
    listed, unlisted = lab.target(), lab.target("s2", 102)
    assert lab.ask(listed, unlisted) == ["waiting", "not_listed"]
    break_it(lab)
    assert lab.ask(listed, unlisted) == ["unknown", "unknown"]
    assert attention.read("s1")[1] == 0                      # 是新的一次觀測，不是舊的留著


@pytest.mark.parametrize("what", ["missing", "folder", "broken-link"])
def test_folder_never_used_by_claude_is_not_asked(lab, what):
    """查詢自己會建 `.claude.json`，不能和剛開的 claude 搶著建。有了之後照常查。"""
    lab.reply([(101, "waiting")])
    target, settings = lab.target(), lab.config / ".claude.json"
    assert lab.ask(target) == ["waiting"]
    settings.unlink()
    if what == "folder":
        settings.mkdir()
    elif what == "broken-link":
        settings.symlink_to(lab.tmp / "nowhere")
    assert lab.ask(target) == ["unknown"] and attention.read("s1")[1] == 0      # 蓋掉先前的答案
    assert lab.ask(target) == ["unknown"]
    assert len(lab.calls()) == 1

    if what == "folder":
        settings.rmdir()
    elif what == "broken-link":
        settings.unlink()
    settings.write_text("{}")
    assert lab.ask(target) == ["unknown"]                    # 剛出現：可能還在寫，先看一輪
    assert len(lab.calls()) == 1
    assert lab.ask(target) == ["waiting"]


def test_empty_settings_are_not_asked(lab):
    """查詢會把空的設定檔換成一份新的。"""
    lab.reply([(101, "waiting")])
    target = lab.target()
    assert lab.ask(target) == ["waiting"]
    lab.settings(text="")
    assert [lab.ask(target) for _ in range(3)] == [["unknown"]] * 3
    assert len(lab.calls()) == 1
    lab.settings(is_known=False)
    assert [lab.ask(target) for _ in range(2)] == [["unknown"], ["waiting"]]


@pytest.mark.parametrize("change", [
    pytest.param(lambda lab, n: lab.settings(text="{}" + " " * n, is_known=False), id="size"),
    pytest.param(lambda lab, n: os.utime(lab.config / ".claude.json", ns=(n, n)), id="mtime"),
    pytest.param(lambda lab, n: _replace_same(lab.config / ".claude.json"), id="inode"),
])
def test_settings_that_keep_changing_are_not_asked_and_the_old_answer_only_gets_older(lab, change):
    """可能有人正在寫：這一輪不查，連續兩輪一樣才查。舊的答案留著，但不能被說成剛看到的。"""
    lab.reply([(101, "waiting")])
    target = lab.target()
    assert lab.ask(target) == ["waiting"]
    lab.reply([(101, "idle")])
    for n in range(1, 4):
        change(lab, n)
        assert lab.ask(target) == ["waiting"]
        assert attention.read("s1")[1] == 2000 * n           # 從真的看到的那一次算起，一直變舊
    assert len(lab.calls()) == 1
    assert lab.ask(target) == ["none"] and attention.read("s1")[1] == 0


def _replace_same(path: Path) -> None:
    """換成大小與時間都一樣的另一個檔案。"""
    old, new = path.stat(), path.with_name("new")
    new.write_bytes(path.read_bytes())
    os.utime(new, ns=(old.st_mtime_ns, old.st_mtime_ns))
    new.replace(path)


def test_a_replaced_folder_loses_its_answer_even_when_nothing_is_asked(lab):
    """設定檔剛變過而沒查的那一輪，換掉的目錄還是不能留著舊答案。"""
    first, second, link = _swapped(lab)
    direct, linked = lab.target("direct", 101, first), lab.target("linked", 101, link)
    assert lab.ask(direct, linked) == ["none", "none"]
    _point(link, second)
    lab.settings(first, text="{ }", is_known=False)
    assert lab.ask(direct, linked) == ["none", "unknown"]
    assert len(lab.calls()) == 1


def test_folder_replaced_while_looking_at_settings_that_changed(lab, monkeypatch):
    """比過身分之後、看設定檔之前換掉：看到的是別的目錄的檔。那一輪不查，但也不能留著舊答案，
    也不能把那個檔記成原本目錄的樣子。"""
    first, second, link = _swapped(lab)
    linked, direct = lab.target("linked", 101, link), lab.target("direct", 101, first)
    assert lab.ask(linked, direct) == ["none", "none"]
    before, real = dict(attention._watcher._stamps), attention._settings_stamp

    def swap_then_look(path):
        _point(link, second)
        return real(path)
    monkeypatch.setattr(attention, "_settings_stamp", swap_then_look)
    assert lab.ask(linked, direct) == ["unknown", "none"]
    assert attention.read("direct")[1] == 2000               # 沒有換的那個：舊的留著，繼續變舊
    assert len(lab.calls()) == 1
    assert attention._watcher._stamps[folder_identity(str(first))] == before[folder_identity(str(first))]


def test_settings_are_looked_at_after_the_command_is_found(lab, monkeypatch):
    """找指令可能很慢。先看設定檔再去找的話，等真的查的時候，檔案可能早就不在了。"""
    lab.reply([(101, "waiting")])
    real = attention.find_command
    monkeypatch.setattr(attention, "find_command", lambda: ((lab.config / ".claude.json").unlink(), real())[1])
    assert lab.ask(lab.target()) == ["unknown"] and lab.calls() == []


def test_folder_is_looked_at_after_the_command_is_found(lab, monkeypatch):
    _first, second, link = _swapped(lab)
    target, real = lab.target(folder=link), attention.find_command
    monkeypatch.setattr(attention, "find_command", lambda: (_point(link, second), real())[1])
    assert lab.ask(target) == ["unknown"] and lab.calls() == []


def test_settings_kept_elsewhere_through_a_link_count(lab):
    (lab.config / ".claude.json").rename(lab.tmp / "real.json")
    (lab.config / ".claude.json").symlink_to(lab.tmp / "real.json")
    lab.reply([(101, "waiting")])
    assert lab.ask(lab.target()) == ["waiting"]


def test_background_sessions_without_a_process_are_fine(lab):
    lab.reply('[{"kind": "background", "state": "blocked"}, {"kind": "interactive", "pid": 101, "status": "waiting"}]')
    assert lab.ask(lab.target()) == ["waiting"]


def test_timeout_replaces_the_old_answer_and_kills_the_whole_group(lab, monkeypatch):
    lab.reply([(101, "waiting")])
    assert lab.ask(lab.target()) == ["waiting"]
    monkeypatch.setattr(attention, "QUERY_LIMIT_SECONDS", 0.6)
    child = lab.config / "child"
    child.touch()
    started = time.monotonic()
    assert lab.ask(lab.target()) == ["unknown"]
    assert time.monotonic() - started < 5
    assert child.read_text().strip(), "假程式還沒走到開子程序那一步，這次不算"
    _assert_gone(int(lab.calls()[-1][0]), int(child.read_text()))
    assert not attention._watcher._processes


class Clock:
    """查詢用的單調時鐘，只有自己撥才會走。"""

    def __init__(self, monkeypatch) -> None:
        self.now = 1_000.0
        monkeypatch.setattr(attention, "time", SimpleNamespace(monotonic=lambda: self.now))

    def spend(self, seconds: float, result=None):
        self.now += seconds
        return result


@pytest.fixture
def clock(lab, monkeypatch):
    monkeypatch.setattr(attention, "QUERY_LIMIT_SECONDS", 2.0)
    return Clock(monkeypatch)


@pytest.mark.parametrize("where", ["thread", "command", "folder", "settings"])
def test_time_spent_before_asking_counts(lab, clock, monkeypatch, where):
    """開執行緒、找指令、看目錄與設定檔都算在兩秒裡：用完了就不建立程序。"""
    lab.reply([(101, "waiting")])
    target, opened, real_open = lab.target(), [], attention.subprocess.Popen
    owner, name = {"thread": (threading.Thread, "start"), "command": (attention, "find_command"),
                   "folder": (attention, "identity_of"), "settings": (attention, "_settings_stamp")}[where]
    real = getattr(owner, name)
    monkeypatch.setattr(owner, name, lambda *args: (clock.spend(2.0), real(*args))[1])
    monkeypatch.setattr(attention.subprocess, "Popen", lambda *a, **k: (opened.append(a), real_open(*a, **k))[1])
    assert lab.ask(target) == ["unknown"] and opened == []


def test_waiting_for_the_answer_only_gets_what_is_left(lab, clock, monkeypatch):
    real, limits = attention.find_command, []
    monkeypatch.setattr(attention, "find_command", lambda: clock.spend(1.5, real()))
    wait = attention.subprocess.Popen.communicate
    monkeypatch.setattr(attention.subprocess.Popen, "communicate",
                        lambda self, timeout=None: (limits.append(timeout), wait(self, timeout=20))[1])
    lab.ask(lab.target())
    assert limits == [0.5]


def test_an_answer_that_is_too_late_is_dropped(lab, clock, monkeypatch):
    """拿到答案之後、寫回之前拖過期限。"""
    lab.reply([(101, "waiting")])
    target = lab.target()
    assert lab.ask(target) == ["waiting"]
    real, count = attention.identity_of, len(lab.calls())
    monkeypatch.setattr(attention, "identity_of",
                        lambda path: clock.spend(2.0 if len(lab.calls()) > count else 0, real(path)))
    assert lab.ask(target) == ["unknown"]
    assert len(lab.calls()) == count + 1


@pytest.mark.parametrize("where", ["thread", "command", "folder", "settings"])
def test_too_late_wins_over_keeping_the_old_answer(lab, clock, monkeypatch, where):
    """設定檔剛變過而不查的那一輪，如果同時也逾時，就是失敗：舊的「在等你」不能留著。"""
    lab.reply([(101, "waiting")])
    target = lab.target()
    assert lab.ask(target) == ["waiting"]
    lab.settings(text="{ }", is_known=False)
    owner, name = {"thread": (threading.Thread, "start"), "command": (attention, "find_command"),
                   "folder": (attention, "identity_of"), "settings": (attention, "_settings_stamp")}[where]
    real = getattr(owner, name)
    monkeypatch.setattr(owner, name, lambda *args: (real(*args), clock.spend(2.1))[0])
    assert lab.ask(target) == ["unknown"] and attention.read("s1")[1] == 0
    assert len(lab.calls()) == 1


def test_settings_are_forgotten_once_no_tab_uses_the_folder(lab):
    """分頁都關了再開：claude 可能更新過、新的分頁可能還沒整理完設定檔，所以不能拿以前看到的樣子來比。"""
    other = lab.folder("other")
    kept = lab.target("kept", 201, other)
    lab.reply([(101, "idle"), (102, "idle")])
    lab.reply([(201, "idle")], other)
    assert lab.ask(lab.target(), kept) == ["none", "none"]
    assert lab.ask(kept) == ["none"]                         # 只剩另一個目錄的分頁
    count = len(lab.calls())
    reopened = lab.target("s2", 102)
    assert lab.ask(reopened, kept) == ["unknown", "none"]    # 剛開的這一輪不查；另一個不受影響
    assert len(lab.calls()) == count + 1
    assert lab.ask(reopened, kept) == ["none", "none"]


def test_a_look_that_ends_after_the_tab_closed_is_not_remembered(lab, monkeypatch):
    target = lab.target()
    lab.reply([(101, "idle")])
    assert lab.ask(target) == ["none"]
    lab.settings(text="{ }", is_known=False)
    looking, go, real = threading.Event(), threading.Event(), attention._settings_stamp

    def slow(path):
        looking.set()
        go.wait(5)
        return real(path)
    monkeypatch.setattr(attention, "_settings_stamp", slow)
    lab.tick(2)
    attention.watch([target])
    assert looking.wait(5)
    attention.watch([])
    go.set()
    lab.settle()
    assert attention._watcher._stamps == {}


def test_steps_stop_once_time_is_up(lab, clock, monkeypatch):
    """找指令就用完了兩秒：不再去看目錄與設定檔，那裡可能更慢。"""
    target, looked = lab.target(), []
    real = attention.find_command
    monkeypatch.setattr(attention, "find_command", lambda: clock.spend(2.0, real()))
    monkeypatch.setattr(attention, "identity_of", lambda path: looked.append(path))
    monkeypatch.setattr(attention, "_settings_stamp", lambda path: looked.append(path))
    assert lab.ask(target) == ["unknown"] and looked == []


def test_settings_are_not_looked_at_once_time_is_up(lab, clock, monkeypatch):
    target, looked, real = lab.target(), [], attention.identity_of
    monkeypatch.setattr(attention, "identity_of", lambda path: clock.spend(2.0, real(path)))
    monkeypatch.setattr(attention, "_settings_stamp", lambda path: looked.append(path))
    assert lab.ask(target) == ["unknown"] and looked == []


def test_an_answer_that_expires_while_waiting_for_the_lock_is_dropped(lab, clock, monkeypatch):
    """最後一次看時間之後，等鎖的那一下才過期。"""
    lab.reply([(101, "waiting")])
    target = lab.target()
    assert lab.ask(target) == ["waiting"]
    count, real_lock, real_identity, late = len(lab.calls()), attention._watcher._lock, attention.identity_of, []

    class SlowLock:
        def __enter__(self):
            real_lock.acquire()
            if len(late) == 2:                               # 查完之後，兩次比對身分都做完了
                clock.spend(2.0)

        def __exit__(self, *_):
            real_lock.release()

    def identity(path):
        if len(lab.calls()) > count:
            late.append(path)
        return real_identity(path)
    monkeypatch.setattr(attention, "identity_of", identity)
    monkeypatch.setattr(attention._watcher, "_lock", SlowLock())
    assert lab.ask(target) == ["unknown"]
    assert (len(late), len(lab.calls())) == (2, count + 1)


def _assert_gone(*pids: int) -> None:
    def is_running(pid: int) -> bool:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        return True
    _until(lambda: not any(map(is_running, pids)), what="查詢的程序都不在了")


# --- 答案給誰 ---

def test_a_late_answer_is_not_given_to_a_new_session_with_the_same_pid(lab):
    release = lab.hold()
    lab.reply([(101, "waiting")])
    attention.watch([lab.target("old")])
    _until(lambda: lab.calls(), what="查詢開始")
    attention.watch([lab.target("new")])                     # 舊的結束了，編號給了新的
    release()
    lab.settle()
    assert (attention.read("old"), attention.read("new")) == (("unknown", None), ("unknown", None))
    assert lab.ask(lab.target("new")) == ["waiting"]


def test_having_been_listed_belongs_to_the_session_not_the_pid(lab):
    lab.reply([(101, "busy")])
    assert lab.ask(lab.target("old")) == ["none"]
    lab.reply([])
    assert lab.ask(lab.target("new")) == ["not_listed"]


def test_sessions_that_ended_are_forgotten(lab):
    lab.ask(lab.target("a"), lab.target("b", 102))
    lab.ask(lab.target("b", 102))
    assert set(attention._watcher._seen) == {"b"}
    attention.watch([])
    assert attention._watcher._seen == {}


# --- 設定目錄的身分 ---

def test_same_folder_written_differently_is_asked_once(lab):
    link = lab.tmp / "link"
    link.symlink_to(lab.config)
    names = [lab.config, link]
    if (lab.tmp / "CONFIG").exists():                        # 不分大小寫的磁碟
        names.append(lab.tmp / "CONFIG")
    lab.reply([(101 + i, "waiting") for i in range(len(names))])
    targets = [lab.target(f"s{i}", 101 + i, name) for i, name in enumerate(names)]
    assert lab.ask(*targets) == ["waiting"] * len(names)
    assert len(lab.calls()) == 1


def test_same_relative_setting_in_two_projects_is_two_folders(lab):
    """寫法相同、專案不同，就是兩個目錄：各問各的，不能收到另一邊的答案。"""
    snaps = []
    for name, status in (("app-a", "waiting"), ("app-b", "idle")):
        lab.reply([(101, status)], lab.folder(f"{name}/conf"))
        snaps.append(LaunchSnapshot("worker", "r", "w", str(lab.tmp / name), (1, 2), "work", "conf", "n", "p", "b"))
    dirs = [attention.config_dir_of(snap) for snap in snaps]
    assert dirs == [str(lab.tmp / "app-a/conf"), str(lab.tmp / "app-b/conf")]
    assert lab.ask(*(lab.target(f"s{i}", 101, path) for i, path in enumerate(dirs))) == ["waiting", "none"]
    assert sorted(call[2] for call in lab.calls()) == dirs


def test_config_dir_of_absolute_home_and_unresolvable(lab):
    snap = LaunchSnapshot("worker", "r", "w", "/projects/app", (1, 2), "work", "/conf", "n", "p", "b")
    assert attention.config_dir_of(snap) == "/conf"
    assert attention.config_dir_of(replace(snap, config_dir="~/conf")) == os.path.expanduser("~/conf")
    assert attention.config_dir_of(replace(snap, config_dir="~no-such-user-here/conf")) is None
    assert attention.identity_of(None) is None


@pytest.mark.parametrize("path", ["later", "a-file", "bad\0name"])
def test_without_an_identity_at_launch_it_stays_unknown(lab, path):
    """建立時不存在、後來才出現的，不拿來補上。"""
    (lab.tmp / "a-file").touch()
    target = lab.target(folder=str(lab.tmp / path))
    assert target.identity is None
    if path == "later":
        lab.reply([(101, "waiting")], lab.folder("later"))
    assert lab.ask(target) == ["unknown"] and lab.ask(target) == ["unknown"]
    assert attention.read("s1") == ("unknown", None) and lab.calls() == []


def _swapped(lab) -> tuple[Path, Path, Path]:
    """連結現在指向 first；兩邊的清單上都有它，答案不同。"""
    first, second, link = lab.folder("first"), lab.folder("second"), lab.tmp / "link"
    lab.reply([(101, "idle")], first)
    lab.reply([(101, "waiting")], second)
    link.symlink_to(first)
    return first, second, link


def _point(link: Path, to: Path) -> None:
    link.unlink()
    link.symlink_to(to)


def test_folder_replaced_before_the_first_query(lab):
    _first, second, link = _swapped(lab)
    target = lab.target(folder=link)
    _point(link, second)
    assert lab.ask(target) == ["unknown"] and lab.calls() == []


def test_folder_replaced_while_asking(lab):
    first, second, link = _swapped(lab)
    direct, linked = lab.target("direct", 101, first), lab.target("linked", 101, link)
    release = lab.hold(first)
    lab.tick(2)
    attention.watch([direct, linked])
    _until(lambda: lab.calls(), what="查詢開始")
    _point(link, second)
    release()
    lab.settle()
    # 直接寫的那個目錄沒有變，答案有效；經過連結的不算
    assert (attention.read("direct")[0], attention.read("linked")[0]) == ("none", "unknown")


def test_answer_is_dropped_when_the_folder_that_was_asked_was_replaced(lab):
    """問的是連結那條路，途中換掉：清單可能來自另一個目錄，連沒有變的那個分頁也不能用。"""
    first, second, link = _swapped(lab)
    release = lab.hold(first)
    lab.tick(2)
    attention.watch([lab.target("linked", 101, link), lab.target("direct", 101, first)])
    _until(lambda: lab.calls(), what="查詢開始")
    _point(link, second)
    release()
    lab.settle()
    assert (attention.read("linked")[0], attention.read("direct")[0]) == ("unknown", "unknown")


# --- 多久問一次、怎麼問 ---

def test_one_query_at_a_time_and_at_least_two_seconds_apart(lab):
    target, release = lab.target(), lab.hold()
    attention.watch([target])
    _until(lambda: lab.calls(), what="查詢開始")
    for _ in range(5):
        lab.tick(2)
        attention.watch([target])                            # 前一次還沒做完
    assert len(lab.calls()) == 1
    release()
    lab.settle()
    lab.tick(2)
    attention.watch([target])
    lab.settle()
    lab.tick(1.9)
    attention.watch([target])
    lab.settle()
    assert len(lab.calls()) == 2
    lab.tick(0.1)
    attention.watch([target])
    lab.settle()
    assert len(lab.calls()) == 3


def test_a_stuck_folder_does_not_hold_up_another(lab):
    other = lab.folder("other")
    lab.reply([(102, "waiting")], other)
    release = lab.hold()
    attention.watch([lab.target(), lab.target("s2", 102, other)])
    _until(lambda: attention.read("s2")[0] == "waiting", what="另一個目錄有答案")
    assert attention.read("s1") == ("unknown", None)
    release()


def test_how_claude_is_called(lab, monkeypatch):
    monkeypatch.setenv("FLEDGE_TOKEN", "secret")
    monkeypatch.setenv("FLEDGE_PORT", "1")
    lab.ask(lab.target())
    [[_pid, cwd, config_dir, args, secrets]] = lab.calls()
    assert (cwd, config_dir, args, secrets) == ("/", str(lab.config), "agents --json", "")


def test_command_is_the_same_claude_the_tabs_use(monkeypatch):
    monkeypatch.setattr(sessions, "_resolve_command", lambda kind: [f"/opt/{kind}"])
    assert _real_find_command() == ["/opt/claude", "agents", "--json"]
    monkeypatch.setattr(sessions, "_resolve_command", lambda _kind: None)
    assert _real_find_command() is None


def test_nothing_is_asked_when_no_session_is_alive(lab):
    attention.watch([])
    lab.settle()
    assert lab.calls() == []


def test_age_counts_from_when_the_question_was_asked(lab):
    release = lab.hold()
    lab.reply([(101, "waiting")])
    attention.watch([lab.target()])
    _until(lambda: lab.calls(), what="查詢開始")
    lab.tick(1.5)
    release()
    lab.settle()
    assert attention.read("s1") == ("waiting", 1500)
    lab.now = Moment(lab.now.wall + 30, lab.now.mono)        # 睡了一覺：單調時鐘沒有走
    assert attention.read("s1") == ("waiting", 31500)
    lab.now = Moment(lab.now.wall - 3600, lab.now.mono + 1)  # 時鐘往回調：算不出來
    assert attention.read("s1") == ("unknown", None)


def test_when_no_thread_can_be_started_the_old_answer_goes(lab, monkeypatch):
    lab.reply([(101, "waiting")])
    assert lab.ask(lab.target()) == ["waiting"]

    def refuse(_self):
        raise RuntimeError("can't start new thread")
    with monkeypatch.context() as m:
        m.setattr(threading.Thread, "start", refuse)
        lab.tick(2)
        attention.watch([lab.target()])
    assert attention.read("s1")[0] == "unknown"
    assert lab.ask(lab.target()) == ["waiting"]              # 之後照常再問


# --- 關閉 ---

def test_shutdown_ends_the_running_query_at_once(lab):
    lab.hold()
    attention.watch([lab.target()])
    _until(lambda: lab.calls(), what="查詢開始")
    started = time.monotonic()
    attention.shutdown()
    assert time.monotonic() - started < 1
    lab.settle()
    _assert_gone(int(lab.calls()[0][0]))
    lab.monkeypatch.setattr(attention, "find_command", lambda: pytest.fail("關閉之後又去查了"))
    lab.tick(10)
    attention.watch([lab.target()])
    assert not attention._watcher._running                   # 連執行緒都不開


@pytest.mark.parametrize("where", ["find_command", "identity_of", "_settings_stamp"], ids=["command", "folder", "settings"])
def test_nothing_is_started_once_shutdown_has_returned(lab, monkeypatch, where):
    """關閉時還卡在建立程序之前的步驟：之後就算走得下去，也不能再開程序。"""
    real, reached, go, opened = getattr(attention, where), threading.Event(), threading.Event(), []

    def slow(*args):
        reached.set()
        go.wait(5)
        return real(*args)
    target = lab.target()
    monkeypatch.setattr(attention, where, slow)

    def refuse(*args, **_kwargs):
        opened.append(args)
        raise OSError("不該走到這裡")
    monkeypatch.setattr(attention.subprocess, "Popen", refuse)
    attention.watch([target])
    assert reached.wait(5)
    attention.shutdown()
    assert attention._watcher._running                       # 還卡著，shutdown 沒有等它
    go.set()
    lab.settle()
    assert opened == []


@pytest.mark.parametrize("where", ["env", "open"])
def test_query_that_was_just_starting_is_ended_too(lab, monkeypatch, where):
    """最後一次看過「有沒有在關閉」之後才關的，擋不住：開出來之後要自己結束。"""
    lab.hold()
    real, reached, go, opened = attention.subprocess.Popen, threading.Event(), threading.Event(), []
    real_env = attention.child_env

    def pause(here):
        if here == where:
            reached.set()
            go.wait(5)

    def slow(*args, **kwargs):
        pause("open")
        opened.append(real(*args, **kwargs))
        return opened[0]
    monkeypatch.setattr(attention, "child_env", lambda extra: (pause("env"), real_env(extra))[1])
    monkeypatch.setattr(attention.subprocess, "Popen", slow)
    attention.watch([lab.target()])
    assert reached.wait(5)
    attention.shutdown()
    assert opened == []                                      # 關閉已經返回，程序還沒開
    go.set()
    lab.settle()
    assert opened[0].returncode == -9
    _assert_gone(opened[0].pid)


def test_closing_the_app_ends_the_query_before_the_tabs(lab, monkeypatch):
    """走真的 app 關閉流程：先不准再開工，查詢收掉了才輪到關分頁，而且不等到查詢逾時。"""
    order = []
    real = sessions.close_all_sessions
    monkeypatch.setattr(sessions, "close_all_sessions",
                        lambda: (order.append((registry._is_shutting_down, len(attention._watcher._running))), real()))
    lab.hold()
    with TestClient(create_app()):
        attention.watch([lab.target()])
        _until(lambda: lab.calls(), what="查詢開始")
        started = time.monotonic()
    assert time.monotonic() - started < 3
    assert order == [(True, 0)]
    _assert_gone(int(lab.calls()[0][0]))


# --- 接到狀態與開工（真的端點、假的分頁）---

@pytest.fixture
def desk(rig, monkeypatch):  # noqa: F811
    """`Rig` 加上假的查詢指令；帳號的設定目錄真的存在。"""
    (rig.tmp / "lab").mkdir()
    lab = Lab(rig.tmp / "lab", monkeypatch)
    rig.lab, rig.home = lab, rig.tmp / "claude-work"
    rig.home.mkdir()
    lab.fill(rig.home)
    monkeypatch.setattr(dispatch_routes.launcher, "spawn", lambda _s, sid, gate: gate(lambda: rig.fake(sid)))
    monkeypatch.setattr("test_dispatch_registry.moment", lambda: lab.now)

    def launch_from_panel(request_id="m1"):
        """照面板的路開一個總調度。"""
        item = rig.client.post("/api/dispatch/manual-draft", json={"lang": "en", "brief": "", "id": request_id}).json()["item"]
        body = {"boot_id": registry.boot_id, "lang": "en", "items": [
            {k: item[k] for k in ("kind", "run_id", "id", "fingerprint")} | {"attempt_id": f"a-{request_id}"}]}
        [result] = rig.client.post("/api/dispatch/launch", json=body).json()["results"]
        assert result["outcome"] == "created", result
        return result
    rig.launch_from_panel = launch_from_panel

    def seen(run_id):
        lab.tick(2)
        rig.state()
        lab.settle()
        return rig.run(run_id)["dispatcher"]["attention"]
    rig.seen = seen
    yield rig
    attention.shutdown()


def test_state_shows_what_the_query_found(desk):
    run = desk.launch_from_panel()
    pid = desk.fakes[run["session_id"]].pid
    desk.lab.reply([(pid, "waiting")], desk.home)
    assert desk.seen(run["run_id"]) == {"value": "waiting", "age_ms": 0}
    desk.lab.reply([], desk.home)
    assert desk.seen(run["run_id"])["value"] == "unknown"


def test_state_does_not_wait_for_the_query(desk):
    run = desk.launch_from_panel()
    release = desk.lab.hold(desk.home)
    state = Background(desk.state).result(2)
    assert state["runs"][0]["dispatcher"]["attention"] == {"value": "unknown", "age_ms": None}
    _until(lambda: desk.lab.calls(), what="查詢開始")
    assert Background(lambda: desk.run(run["run_id"])).result(2)["dispatcher"]["alive"] is True
    release()


def test_only_reading_the_state_starts_a_query(desk):
    desk.launch_from_panel("m1")
    desk.launch_from_panel("m2")                             # 這時已經有活著的：草稿與開工重算都看得到它
    desk.client.post("/api/dispatch/manual-draft", json={"lang": "en", "brief": "x"})
    view.load_launch("manual", "", "m3", "en")
    desk.lab.settle()
    assert desk.lab.calls() == []
    desk.state()
    desk.lab.settle()
    assert len(desk.lab.calls()) == 1


def test_query_starts_after_the_registry_locks_are_released(desk, monkeypatch):
    desk.launch_from_panel()
    held = []
    monkeypatch.setattr(attention, "watch", lambda _t: held.append((registry._lock.locked(), registry._gate.locked())))
    desk.state()
    assert held == [(False, False)]


def test_identity_is_taken_before_the_launch_and_outside_its_locks(desk, monkeypatch):
    seen = []
    real = attention.identity_of

    def spy(path):
        seen.append((path, registry._lock.locked(), registry._gate.locked(), len(desk.fakes)))
        return real(path)
    monkeypatch.setattr(attention, "identity_of", spy)
    desk.launch_from_panel()
    assert seen == [(str(desk.home), False, False, 0)]


def test_changed_setting_does_not_move_an_open_tab(desk):
    """開好之後帳號改用別的設定目錄：這個分頁還是問它啟動時的那個。"""
    run = desk.launch_from_panel()
    pid = desk.fakes[run["session_id"]].pid
    desk.lab.reply([(pid, "waiting")], desk.home)
    other = desk.lab.folder("other")
    desk.config["accounts"]["work"]["config_dir"] = str(other)
    desk.save_config()
    assert desk.seen(run["run_id"])["value"] == "waiting"
    assert {call[2] for call in desk.lab.calls()} == {str(desk.home)}


def test_folder_replaced_after_launch_stays_unknown(desk):
    """開好之後、第一次查詢之前，整個資料夾被換掉。"""
    run = desk.launch_from_panel()
    pid = desk.fakes[run["session_id"]].pid
    desk.home.rename(desk.tmp / "moved")                     # 留著舊的，新的才不會拿到同一個 inode
    shutil.copytree(desk.tmp / "moved", desk.home)
    desk.lab.reply([(pid, "waiting")], desk.home)
    assert [desk.seen(run["run_id"])["value"] for _ in range(2)] == ["unknown"] * 2


def test_folder_replaced_while_launching_stays_unknown(desk, monkeypatch):
    """身分取了之後、程序建立之前被換掉：認的是取的那時候的，不拿換過的補上。"""
    def swap_then_open(session_id):
        desk.home.rename(desk.tmp / "moved")
        shutil.copytree(desk.tmp / "moved", desk.home)
        desk.lab.settings(desk.home)                         # 不是因為設定檔剛出現才不查
        return desk.fake(session_id)
    monkeypatch.setattr(dispatch_routes.launcher, "spawn", lambda _s, sid, gate: gate(lambda: swap_then_open(sid)))
    run = desk.launch_from_panel()
    desk.lab.reply([(desk.fakes[run["session_id"]].pid, "waiting")], desk.home)
    assert [desk.seen(run["run_id"])["value"] for _ in range(3)] == ["unknown"] * 3
    assert desk.lab.calls() == []


def test_ended_dispatcher_is_forgotten_though_its_run_is_kept(desk):
    run = desk.launch_from_panel()
    desk.seen(run["run_id"])
    assert set(attention._watcher._seen) == {run["session_id"]}
    desk.fakes[run["session_id"]].is_running = False
    desk.lab.tick(2)
    state = desk.state()
    assert [r["run_id"] for r in state["runs"]] in ([run["run_id"]], [])
    assert registry.view().runs[0].process is None
    assert attention._watcher._seen == {}


def test_worker_has_its_own_answer(desk):
    run = desk.launch_from_panel()
    desk.write("p1", run["run_id"])
    item = desk.proposals(run["run_id"])["p1"]
    [result] = desk.client.post("/api/dispatch/launch", json={"boot_id": registry.boot_id, "lang": "zh-TW", "items": [
        {"kind": "proposal", "run_id": run["run_id"], "id": "p1", "fingerprint": item["fingerprint"], "attempt_id": "w"}]}).json()["results"]
    assert result["outcome"] == "created", result
    desk.lab.settle()
    desk.lab.reply([(desk.fakes[run["session_id"]].pid, "busy"), (desk.fakes[result["session_id"]].pid, "waiting")], desk.home)
    assert desk.seen(run["run_id"])["value"] == "none"
    assert [w["attention"]["value"] for w in desk.run(run["run_id"])["workers"]] == ["waiting"]
