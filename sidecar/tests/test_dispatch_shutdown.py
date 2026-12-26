"""關閉 app 時，剛好有一筆調度開工做到一半：不能留下程式，也不能拖到被強制結束。

用獨立的程序跑真的啟動入口、uvicorn、登記表與終端機，送真的 SIGTERM；`TestClient` 走不到這條路。
替身只有兩個：不理斷線的假 claude，以及一個臨時的開工端點，用來停在指定的那一步、一直不放行。
"""
from __future__ import annotations

import contextlib
import json
import os
import signal
import subprocess
import sys
import threading
import time
import urllib.request
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import pytest

_SIDECAR_ROOT = Path(__file__).resolve().parents[1]
_KILLED_AFTER = 3.0        # app 送出 SIGTERM 之後等這麼久，還沒結束就強制結束
# 不理斷線：理會的話，sidecar 一結束它就跟著結束，看不出有沒有人管
_CLAUDE = """trap "" HUP; echo "claude $$" >> "$1"; while :; do sleep 0.2; done"""

# 停在哪一步：
#   preopen     還沒記活動開始
#   opened      記了活動開始，還沒進建立閘門
#   gate        在閘門裡，還沒開程式
#   exec        已經開出子程序、父程序也拿到控制物件，子程序還沒換成 claude
#   spawned     claude 已經在跑，還沒登記
#   registered  已經登記，登記表還沒交接完
_STEPS = ("preopen", "opened", "gate", "exec", "spawned", "registered")
_STARTED = ("exec", "spawned", "registered")

_SERVER = r'''
import os, signal, sys, threading, time
from fledge_sidecar import __main__ as entry, pty_bridge
from fledge_sidecar.dispatch.compose import LaunchSnapshot
from fledge_sidecar.dispatch.registry import registry
from fledge_sidecar.routes import sessions

where, step, is_other_closing = sys.argv[1], sys.argv[2], sys.argv[3] == "1"
bridge = sessions._bridge

def log(what):                       # 每次重新開檔：子程序在換成 claude 之前，繼承來的檔案都關掉了
    fd = os.open(where + "/log", os.O_WRONLY | os.O_CREAT | os.O_APPEND)
    os.write(fd, (what + "\n").encode())
    os.close(fd)

def stop_at(name):
    if name == step:
        log("stopped " + name)
        time.sleep(60)               # 一直不放行

real_create, real_register, real_close_all = bridge.create_session, bridge._register, bridge.close_all
real_init, real_exec = pty_bridge._TrackedPty.__init__, os.execvpe

def create_session(*args, **kwargs):
    stop_at("gate")
    session = real_create(*args, **kwargs)
    stop_at("registered")
    return session

def register(session):
    if session.session_id != "other":
        if step == "spawned":
            while "claude" not in open(where + "/log").read():
                time.sleep(0.01)
        stop_at("spawned")
    return real_register(session)

def init(self, pid, fd):
    real_init(self, pid, fd)
    log(f"parent {pid}")             # 父程序已經拿到控制物件

def execvpe(*args):
    if step == "exec":
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        while "parent" not in open(where + "/log").read():
            time.sleep(0.01)
        stop_at("exec")
    real_exec(*args)

def close_all():
    log("close_all")
    for line in open(where + "/log").read().splitlines():
        if line.startswith("claude "):
            try:
                os.kill(int(line.split()[1]), 0)
                log("still running at close_all")
            except ProcessLookupError:
                pass
    if is_other_closing:             # 另一個調度分頁正由別人關，關到一半
        threading.Thread(target=bridge.close_session, args=("other",), daemon=True).start()
        while bridge.sessions["other"]._control._idle.is_set():
            time.sleep(0.001)
        log("closing other")
    real_close_all()
    log("closed")

def launch():
    info = os.stat(where)
    snap = LaunchSnapshot("dispatcher", "run1", None, where, (info.st_dev, info.st_ino), "work", where, "n", "p", "b")

    def spawn(snap, session_id, gate):
        stop_at("preopen")

        def late_gate(create):
            stop_at("opened")
            return gate(create)
        return sessions.start_claude_session(path=where, account="work", config_dir=where,
                                             session_id=session_id, gate=late_gate)
    return registry.launch(("inbox", "", "x"), "attempt", snap, "t", "d", None, spawn).outcome

if is_other_closing:
    real_create(["/bin/sh", "-c", 'trap "" HUP; echo "other $$" >> "$1"; while :; do sleep 0.2; done', "sh", where + "/log"],
                where, {}, session_id="other", tracked=True)
bridge.create_session, bridge._register, bridge.close_all = create_session, register, close_all
pty_bridge._TrackedPty.__init__, os.execvpe = init, execvpe
real_app = entry.create_app

def tab():
    # 一般分頁：收到結束訊號就記下來
    real_create(["/bin/sh", "-c", 'trap \'echo "tab told" >> "$1"; exit\' HUP; echo "tab ready" >> "$1"; while :; do sleep 0.05; done',
                 "sh", where + "/log"], where, {})

def create_app():
    app = real_app()
    app.add_api_route("/test/tab", tab)
    app.add_api_route("/test/launch", launch)       # 同步端點：uvicorn 只替進行中的請求等
    return app

entry.create_app = create_app
entry.main()
'''


@dataclass
class _Ended:
    log: list[str]
    seconds: float
    is_forced: bool
    left: list[str]                # 關閉之後還在的程式
    error: str


def _until(check: Callable[[], bool], seconds: float, what: str) -> None:
    deadline = time.monotonic() + seconds
    while not check():
        assert time.monotonic() < deadline, f"{seconds} 秒內沒有等到：{what}"
        time.sleep(0.02)


def _is_running(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


@dataclass
class _Sidecar:
    where: Path
    server: subprocess.Popen
    base: str

    def lines(self) -> list[str]:
        return (self.where / "log").read_text(encoding="utf-8").splitlines()

    def running(self) -> dict[int, str]:       # 父程序與假 claude 各自記的都算：只看一邊的話，另一邊沒寫到就漏掉
        rows = [line for line in self.lines() if line.split()[0] in ("claude", "parent", "other")]
        return {pid: line for line in rows if _is_running(pid := int(line.split()[1]))}

    def ask(self, path: str, timeout: float, body: dict | None = None) -> dict | list | str | None:
        """失敗或逾時回 None。"""
        request = urllib.request.Request(self.base + path, headers={"Content-Type": "application/json"},
                                         data=None if body is None else json.dumps(body).encode())
        with contextlib.suppress(OSError):
            return json.loads(urllib.request.urlopen(request, timeout=timeout).read())
        return None

    def quit(self) -> _Ended:
        start = time.monotonic()
        self.server.send_signal(signal.SIGTERM)
        try:
            self.server.wait(_KILLED_AFTER)
            is_forced = False
        except subprocess.TimeoutExpired:
            self.server.kill()
            is_forced = True
        seconds = time.monotonic() - start
        # 已經送出的強制結束要一點時間才看得到結果
        with contextlib.suppress(AssertionError):
            _until(lambda: not self.running(), 1, "程式結束")
        left = list(self.running().values())
        error = (self.where / "stderr").read_text(encoding="utf-8")[-2000:]
        return _Ended(self.lines(), seconds, is_forced, left, error)


@contextlib.contextmanager
def _sidecar(where: Path, step: str, is_other_closing: bool = False) -> Iterator[_Sidecar]:
    where.mkdir()
    (where / "claude.sh").write_text(_CLAUDE, encoding="utf-8")
    (where / "config.json").write_text(
        json.dumps({"accounts": {"work": {"config_dir": str(where), "label": ""}}, "roots": []}), encoding="utf-8")
    log = where / "log"
    log.touch()
    env = {k: v for k, v in os.environ.items() if not k.startswith("FLEDGE_") and k != "CLAUDE_CONFIG_DIR"}
    env |= {
        "FLEDGE_TEST_UNAUTH": "1", "FLEDGE_TEST_NO_CODEX_POLL": "1",
        "FLEDGE_TEST_COMMAND": f"/bin/sh {where}/claude.sh {log}",
        "FLEDGE_CONFIG_PATH": str(where / "config.json"), "FLEDGE_DISPATCH_DIR": str(where / "dispatch"),
        "FLEDGE_PI_HOME": str(where / "pi"), "FLEDGE_ACCOUNT_ACTIVITY": str(where / "activity.jsonl"),
    }
    with (where / "stderr").open("w", encoding="utf-8") as errors:
        server = subprocess.Popen(
            [sys.executable, "-c", _SERVER, str(where), step, "1" if is_other_closing else "0"],
            cwd=_SIDECAR_ROOT, env=env, stdout=subprocess.PIPE, stderr=errors, text=True)
    sidecar = _Sidecar(where, server, "")
    try:
        sidecar.base = "http://127.0.0.1:" + server.stdout.readline().strip().removeprefix("FLEDGE_PORT=")
        _until(lambda: sidecar.ask("/api/health", 5) is not None, 20, "sidecar 就緒")
        yield sidecar
    finally:
        if server.poll() is None:
            server.kill()
        server.wait()
        server.stdout.close()
        for pid in sidecar.running():         # 只有這個測試自己開的
            with contextlib.suppress(ProcessLookupError):
                os.kill(pid, signal.SIGKILL)


def _quit_while_launching(where: Path, step: str, is_other_closing: bool, ready: threading.Barrier) -> _Ended:
    try:
        with _sidecar(where, step, is_other_closing) as sidecar:
            threading.Thread(target=sidecar.ask, args=("/test/launch", 60), daemon=True).start()
            _until(lambda: f"stopped {step}" in sidecar.lines(), 10, f"開工停在 {step}")
            if is_other_closing:
                _until(lambda: any(line.startswith("other ") for line in sidecar.lines()), 5, "另一個分頁就緒")
            ready.wait(60)             # 都就緒了才一起關：別人還在啟動時搶 CPU，會讓時間不準
            return sidecar.quit()
    except BaseException:
        ready.abort()
        raise


_CASES = [(step, False) for step in _STEPS] + [("spawned", True)]


@pytest.fixture(scope="module")
def ended(tmp_path_factory) -> dict[tuple[str, bool], _Ended]:
    """每種情況各關一次，同時進行：關一次要兩秒多。"""
    root = tmp_path_factory.mktemp("quit")
    ready = threading.Barrier(len(_CASES))
    with ThreadPoolExecutor(len(_CASES)) as pool:
        jobs = {case: pool.submit(_quit_while_launching, root / f"{case[0]}-{int(case[1])}", *case, ready)
                for case in _CASES}
    return {case: job.result() for case, job in jobs.items()}


@pytest.mark.parametrize("case", _CASES, ids=[f"{step}{'-other-closing' if other else ''}" for step, other in _CASES])
def test_quit_while_launching_leaves_no_program(ended, case):
    result, (step, is_other_closing) = ended[case], case
    # 先確認真的停在那裡、真的走到關閉，否則「沒有留下」什麼都沒證明
    assert f"stopped {step}" in result.log and "close_all" in result.log, result.error
    assert ("closing other" in result.log) is is_other_closing
    started = [line for line in result.log if line.split()[0] in ("claude", "parent")]
    assert bool(started) is (step in _STARTED)
    assert any(line.startswith("claude") for line in started) is (step in ("spawned", "registered"))

    assert result.left == []
    assert not result.is_forced, f"{_KILLED_AFTER} 秒還沒結束"
    assert "closed" in result.log


def test_quit_right_after_ending_a_run_waits_for_it(tmp_path):
    """剛按下結束、總調度不理斷線、背景還在關，這時關閉 app：先等它關完，才輪到其他分頁。

    不等的話，其他分頁會比現在早收到結束訊號，來不及存東西。"""
    with _sidecar(tmp_path / "quit", "no-stop") as sidecar:
        assert sidecar.ask("/test/launch", 10) == "created"
        sidecar.ask("/test/tab", 10)
        _until(lambda: any(line.startswith("claude ") for line in sidecar.lines()) and "tab ready" in sidecar.lines(),
               5, "假 claude 與一般分頁就緒")
        boot_id = sidecar.ask("/api/dispatch/state?lang=en", 5)["boot_id"]
        assert sidecar.ask("/api/dispatch/runs/run1/end", 5, {"boot_id": boot_id})["ended"] is True
        assert sidecar.running()                       # 真的還在關
        result = sidecar.quit()
    assert "close_all" in result.log and "closed" in result.log, result.error
    assert "still running at close_all" not in result.log
    assert result.log.index("tab told") > result.log.index("close_all")
    assert result.seconds > 1                          # 總調度要約 1.5 秒才會被強制結束，一般分頁排在它後面
    assert result.left == [] and not result.is_forced
