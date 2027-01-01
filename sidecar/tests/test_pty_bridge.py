import contextlib
import errno
import fcntl
import functools
import gc
import hashlib
import os
import select
import signal
import socket
import stat
import struct
import subprocess
import sys
import termios
import threading
import time
import types

import ptyprocess.ptyprocess as pp
import pytest

from fledge_sidecar.pty_bridge import PtyBridge, ResizeFailed


def test_create_and_echo_roundtrip(tmp_path):
    bridge = PtyBridge()
    # 用 cat 當假命令：寫進去什麼就回什麼
    session = bridge.create_session(
        command=["cat"],
        cwd=str(tmp_path),
        env_overrides={},
    )
    assert session.session_id in bridge.sessions

    bridge.write(session.session_id, b"hello\n")
    time.sleep(0.2)
    output = bridge.read_nonblocking(session.session_id)
    assert b"hello" in output

    bridge.close_session(session.session_id)
    assert session.session_id not in bridge.sessions


def test_write_to_missing_session_is_silent():
    bridge = PtyBridge()
    bridge.write("no-such-session", b"data")  # 不拋例外即通過


def test_has_session_and_is_alive_on_missing():
    bridge = PtyBridge()
    assert bridge.has_session("nope") is False
    assert bridge.is_alive("nope") is False


def test_env_overrides_passed(tmp_path):
    bridge = PtyBridge()
    # 用 sh 印出環境變數驗證 CLAUDE_CONFIG_DIR 有傳進去
    session = bridge.create_session(
        command=["sh", "-c", "echo CFG=$CLAUDE_CONFIG_DIR; sleep 0.3"],
        cwd=str(tmp_path),
        env_overrides={"CLAUDE_CONFIG_DIR": "/tmp/fake-claude"},
    )
    time.sleep(0.3)
    output = bridge.read_nonblocking(session.session_id)
    assert b"CFG=/tmp/fake-claude" in output
    bridge.close_session(session.session_id)


def test_close_session_closes_pty_fd(tmp_path):
    # close_session 必須關閉 PTY master fd（用 close 而非只 terminate），
    # 否則每開關一個 session 漏一個 fd，最終撞 EMFILE（Codex 對抗式審查 HIGH）。
    bridge = PtyBridge()
    session = bridge.create_session(
        command=["cat"], cwd=str(tmp_path), env_overrides={}
    )
    assert session.pty.fd >= 0  # fd 開著
    bridge.close_session(session.session_id)
    assert session.pty.fd == -1  # close() 會把 fd 設 -1；terminate() 不會


def test_close_all_closes_every_session(tmp_path):
    bridge = PtyBridge()
    s1 = bridge.create_session(command=["cat"], cwd=str(tmp_path), env_overrides={})
    s2 = bridge.create_session(command=["cat"], cwd=str(tmp_path), env_overrides={})
    assert len(bridge.sessions) == 2
    bridge.close_all()
    assert bridge.sessions == {}
    assert s1.pty.fd == -1 and s2.pty.fd == -1  # close() 把 fd 設 -1


def test_close_all_is_best_effort_when_one_fails(tmp_path):
    bridge = PtyBridge()
    good = bridge.create_session(command=["cat"], cwd=str(tmp_path), env_overrides={})

    class _BadPty:
        fd = 7
        def close(self, force=False):
            raise OSError("boom")

    from fledge_sidecar.pty_bridge import Session
    bridge.sessions["bad"] = Session(session_id="bad", pty=_BadPty())  # type: ignore[arg-type]
    bridge.close_all()  # 不應拋
    assert bridge.sessions == {}
    assert good.pty.fd == -1


class _FakePty:
    """假的程式。建立時會把 fd 設成非阻塞，所以要一個自己的，不能拿測試程序的標準輸入。"""

    def __init__(self):
        self.fd = os.open(os.devnull, os.O_RDWR)

    def close(self, force=False):
        os.close(self.fd)


def _fake_spawn(captured: dict):
    def spawn(command, cwd, env):
        captured["env"] = env
        return _FakePty()
    return staticmethod(spawn)


def test_create_session_strips_secrets_from_child_env(monkeypatch):
    from fledge_sidecar import pty_bridge

    captured = {}
    monkeypatch.setattr(pty_bridge.PtyProcess, "spawn", _fake_spawn(captured))
    monkeypatch.setenv("FLEDGE_TOKEN", "secret")
    monkeypatch.setenv("FLEDGE_TEST_UNAUTH", "1")
    monkeypatch.setenv("FLEDGE_PORT", "54321")
    # 模擬 GUI 啟動（不繼承 terminal 的 TERM），才能驗證顏色能力預設真的被鋪進子進程
    monkeypatch.delenv("TERM", raising=False)
    monkeypatch.delenv("COLORTERM", raising=False)

    bridge = pty_bridge.PtyBridge()
    # 連 caller 若不慎在 overrides 傳入 secret 也要被剔除（最終 env 剔除）
    bridge.create_session(command=["x"], cwd=".",
                          env_overrides={"CLAUDE_CONFIG_DIR": "/tmp/cc", "FLEDGE_TOKEN": "sneaky"})
    bridge.close_all()
    env = captured["env"]
    assert "FLEDGE_TOKEN" not in env
    assert "FLEDGE_TEST_UNAUTH" not in env
    assert "FLEDGE_PORT" not in env  # 內部協定變數不洩進子進程（含使用者 terminal shell）
    assert env["CLAUDE_CONFIG_DIR"] == "/tmp/cc"  # 正常 override 仍在
    # 顏色能力宣告必須鋪進子進程，否則 GUI 啟動下 claude 偵測為無色 → 終端機全黑白
    assert env["TERM"] == "xterm-256color"
    assert env["COLORTERM"] == "truecolor"


def test_create_session_uses_passed_session_id():
    bridge = PtyBridge()
    s = bridge.create_session(command=["true"], cwd=".", env_overrides={},
                              project_path="/p", account="work", session_id="fixed-id")
    assert s.session_id == "fixed-id"
    assert bridge.has_session("fixed-id")
    bridge.close_session("fixed-id")


def test_live_ids_reflects_open_sessions():
    bridge = PtyBridge()
    bridge.create_session(command=["sleep", "5"], cwd=".", env_overrides={}, session_id="a")
    bridge.create_session(command=["sleep", "5"], cwd=".", env_overrides={}, session_id="b")
    assert bridge.live_ids() == {"a", "b"}
    bridge.close_session("a")
    assert bridge.live_ids() == {"b"}
    bridge.close_session("b")


def test_on_close_called_with_session():
    closed = []
    bridge = PtyBridge(on_close=lambda sess: closed.append(sess.session_id))
    bridge.create_session(command=["sleep", "5"], cwd=".", env_overrides={}, session_id="x")
    bridge.close_session("x")
    assert closed == ["x"]


def test_create_session_seeds_lang_when_absent(monkeypatch):
    # prod（GUI 啟動的 sidecar）os.environ 無 LANG → 應 seed UTF-8 預設給 claude（直接 exec、
    # 無 login shell 設 locale）。修「缺 locale → claude 多行 bracketed paste 一閃就消」。
    captured = {}
    monkeypatch.setattr("fledge_sidecar.pty_bridge.PtyProcess.spawn", _fake_spawn(captured))
    monkeypatch.delenv("LANG", raising=False)
    monkeypatch.delenv("LC_CTYPE", raising=False)
    monkeypatch.delenv("LC_ALL", raising=False)
    bridge = PtyBridge()
    bridge.create_session(command=["true"], cwd=".", env_overrides={}, session_id="x")
    bridge.close_all()
    assert captured["env"]["LANG"] == "en_US.UTF-8"


def test_create_session_real_lang_overrides_seed(monkeypatch):
    # dev：從 terminal 起、os.environ 有真實 LANG → 覆蓋 seed（放在 os.environ 之前）
    captured = {}
    monkeypatch.setattr("fledge_sidecar.pty_bridge.PtyProcess.spawn", _fake_spawn(captured))
    monkeypatch.setenv("LANG", "zh_TW.UTF-8")
    bridge = PtyBridge()
    bridge.create_session(command=["true"], cwd=".", env_overrides={}, session_id="y")
    bridge.close_all()
    assert captured["env"]["LANG"] == "zh_TW.UTF-8"


def test_create_session_env_remove_pops_key(monkeypatch):
    # 比照既有 test_create_session_strips_secrets_from_child_env：monkeypatch spawn 直接檢查
    # env，不真起 bash（避免 shell/PTY timing flaky，plan review #3）。
    from fledge_sidecar import pty_bridge

    captured = {}
    monkeypatch.setattr(pty_bridge.PtyProcess, "spawn", _fake_spawn(captured))
    bridge = pty_bridge.PtyBridge()
    bridge.create_session(
        command=["x"], cwd=".",
        env_overrides={"CLAUDE_CONFIG_DIR": "/should/be/removed"},
        env_remove=["CLAUDE_CONFIG_DIR"],
    )
    bridge.close_all()
    assert "CLAUDE_CONFIG_DIR" not in captured["env"]


# close 失敗時 handle 的去留（Codex 票 24 R2 Medium）：close_session 是先 pop 再 close，
# 失敗就丟掉 handle 的話，還活著的子進程會就此失聯——連 shutdown 的 close_all() 都回收不到。
def _bridge_with_bad_close(alive):
    from fledge_sidecar.pty_bridge import PtyBridge, Session

    class _BadPty:
        fd = 7
        def close(self, force=False):
            raise OSError("boom")
        def isalive(self):
            if isinstance(alive, Exception):
                raise alive
            return alive

    bridge = PtyBridge()
    bridge.sessions["s"] = Session(session_id="s", pty=_BadPty())  # type: ignore[arg-type]
    return bridge


def test_close_failure_keeps_handle_when_process_still_alive(monkeypatch):
    monkeypatch.setattr("fledge_sidecar.pty_bridge._CLOSE_GRACE_SECONDS", 0.05)  # 永遠不死，別等滿
    bridge = _bridge_with_bad_close(alive=True)
    bridge.close_session("s")  # 不應拋
    # 進程還在跑 → handle 必須留著，否則永久 orphan（close_all 也找不到它）
    assert "s" in bridge.sessions


def test_close_failure_drops_handle_when_process_already_exited():
    bridge = _bridge_with_bad_close(alive=False)
    bridge.close_session("s")
    # close 失敗最常見的原因就是進程已自行結束；留著只會讓 live_ids 多報一個活 session
    assert bridge.sessions == {}


def test_close_failure_drops_handle_when_liveness_unknown():
    bridge = _bridge_with_bad_close(alive=OSError("cannot tell"))
    bridge.close_session("s")
    assert bridge.sessions == {}   # 問不出狀態就當已死，不留一個狀態不明的 handle


# 被恢復的 session 還活著 → usage span 不能收尾：on_close 會 discard _opened_session_ids
# 並寫 record_close，而 load_sessions 讓 close event 蓋過 live_session_ids——提前呼叫等於讓
# 這個仍在跑的 session 之後的用量歸屬不到帳號，且真正關掉那次也不會再補 close（Codex R3 Medium）。
def test_close_failure_defers_on_close_while_process_alive(monkeypatch):
    from fledge_sidecar.pty_bridge import PtyBridge, Session

    monkeypatch.setattr("fledge_sidecar.pty_bridge._CLOSE_GRACE_SECONDS", 0.05)  # 永遠不死，別等滿

    alive = {"v": True}
    closed = []

    class _BadThenGoodPty:
        fd = 7
        def close(self, force=False):
            if alive["v"]:
                raise OSError("boom")     # 第一次關不掉
        def isalive(self):
            return alive["v"]

    bridge = PtyBridge(on_close=lambda s: closed.append(s.session_id))
    bridge.sessions["s"] = Session(session_id="s", pty=_BadThenGoodPty())  # type: ignore[arg-type]

    bridge.close_session("s")
    assert "s" in bridge.sessions      # 還活著 → handle 留著
    assert closed == []                # span 尚未收尾

    alive["v"] = False                 # 進程結束後重試
    bridge.close_session("s")
    assert bridge.sessions == {}
    assert closed == ["s"]             # 這次才收尾，且只收一次


# ptyprocess 的 close(force=True) 送出 SIGKILL 後只等 0.1 秒就判失敗，被強制結束的進程
# 可能還在收尾。第一次探測就判「還活著」的話，這個馬上會自己結束的 session 會被放回
# registry、span 不收尾，一直到 app 關閉才清（票 10）。
def test_close_failure_waits_for_killed_process_to_exit():
    from ptyprocess import PtyProcessError

    from fledge_sidecar.pty_bridge import PtyBridge, Session

    closed = []
    probes = {"n": 0}

    class _SlowDyingPty:
        fd = 7
        def close(self, force=False):
            raise PtyProcessError("Could not terminate the child.")
        def isalive(self):
            probes["n"] += 1
            return probes["n"] < 3     # 前兩次探測還在收尾，之後結束

    bridge = PtyBridge(on_close=lambda s: closed.append(s.session_id))
    bridge.sessions["s"] = Session(session_id="s", pty=_SlowDyingPty())  # type: ignore[arg-type]
    bridge.close_session("s")
    assert bridge.sessions == {}       # 等到它結束 → 不放回
    assert closed == ["s"]             # span 照常收尾


# 寬限期間 app 剛好關閉：uvicorn 只等在途請求 2 秒就跑 lifespan 的 close_all()。
# 若等待時 handle 不在 registry，close_all() 找不到它、等完才放回就沒人收（Codex 票 10 R1）。
def test_close_all_during_grace_still_takes_the_session(monkeypatch):
    import threading

    from ptyprocess import PtyProcessError

    from fledge_sidecar.pty_bridge import PtyBridge, Session

    monkeypatch.setattr("fledge_sidecar.pty_bridge._CLOSE_GRACE_SECONDS", 0.3)
    alive = {"v": True}
    closes = {"n": 0}
    probes = {"n": 0}
    in_grace = threading.Event()
    close_all_done = threading.Event()
    closed = []

    class _StubbornPty:
        fd = 7
        def close(self, force=False):
            closes["n"] += 1
            if closes["n"] == 1:
                raise PtyProcessError("Could not terminate the child.")
            alive["v"] = False           # close_all 那次關得掉
        def isalive(self):
            probes["n"] += 1
            if probes["n"] == 2:         # 第二次探測＝已進入寬限期
                in_grace.set()
                close_all_done.wait(5)   # 卡住，讓 close_all 插進來
            return alive["v"]

    bridge = PtyBridge(on_close=lambda s: closed.append(s.session_id))
    bridge.sessions["s"] = Session(session_id="s", pty=_StubbornPty())  # type: ignore[arg-type]
    worker = threading.Thread(target=bridge.close_session, args=("s",))
    worker.start()
    assert in_grace.wait(5)
    bridge.close_all()
    close_all_done.set()
    worker.join(5)

    assert closes["n"] == 2              # close_all 有接到它並再關一次
    assert bridge.sessions == {}         # 事後沒有被放回 registry
    assert closed == ["s"]               # span 收尾且只收一次


def test_close_failure_still_fires_on_close_when_process_exited():
    from fledge_sidecar.pty_bridge import PtyBridge, Session

    closed = []

    class _BadPty:
        fd = 7
        def close(self, force=False):
            raise OSError("boom")
        def isalive(self):
            return False               # 進程已自行結束＝關閉其實已達成

    bridge = PtyBridge(on_close=lambda s: closed.append(s.session_id))
    bridge.sessions["s"] = Session(session_id="s", pty=_BadPty())  # type: ignore[arg-type]
    bridge.close_session("s")
    assert closed == ["s"]             # 丟棄 handle 的路徑照常收尾 span


# ---- 調度 session（tracked=True）的存活與關閉 ----
# 用真的程序：要驗的是作業系統的行為（結束前卡在輸出、忽略 SIGHUP、fd 重用），替身驗不出來。

_BEHAVIOURS = {
    "plain": "echo READY; exec sleep 60",
    "ignores_hup": "trap '' HUP; echo READY; while :; do sleep 0.2; done",
    "floods_output": "trap '' HUP; echo READY; exec yes",
    "closes_its_output": "echo READY; exec sleep 60 </dev/null >/dev/null 2>&1",
    "already_exited": "exit 3",
}
_QUIET_LOOP = "while :; do sleep 0.2; done"


def _children() -> dict[int, str]:
    """這個測試程序目前的直接子程序（含還沒回收的），pid → 狀態與指令。"""
    ps = subprocess.Popen(["ps", "-axo", "pid=,ppid=,stat=,command="], stdout=subprocess.PIPE, text=True)
    out = ps.communicate()[0]
    rows = (line.split(None, 2) for line in out.splitlines())
    return {int(pid): rest for pid, ppid, rest in rows
            if int(ppid) == os.getpid() and int(pid) != ps.pid}


def _until(check, seconds: float = 5.0, what: str = "條件"):
    """輪詢到成立為止；不靠固定 sleep 猜順序。"""
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(0.01)
    raise AssertionError(f"{seconds} 秒內沒有等到：{what}")


def _spawned_thread(fn, *args):
    """在背景執行緒跑；回 (執行緒, 結果字典)。daemon：程式被改壞而卡住時不拖住整個測試程序。"""
    box: dict = {}

    def run():
        try:
            box["value"] = fn(*args)
        except BaseException as e:
            box["error"] = e

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    return thread, box


def _within(seconds: float, fn, *args):
    """fn 必須在時限內返回；卡住時紅在這條斷言，而不是整個測試停住。"""
    thread, box = _spawned_thread(fn, *args)
    thread.join(seconds)
    assert not thread.is_alive(), f"{seconds} 秒內沒有返回"
    if "error" in box:
        raise box["error"]
    return box["value"]


def _gone(pid: int) -> bool:
    """已結束而且已回收：這個 pid 不存在了。"""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    return False


def _same_open_file(fd: int, other: int) -> bool:
    """fd 還開著，而且和 other 是同一個檔案。"""
    try:
        return os.path.sameopenfile(fd, other)
    except OSError:
        return False


def _read_until(bridge, session, wanted: bytes, seconds: float = 5.0) -> bytes:
    got = bytearray()

    def step():
        got.extend(bridge.read_nonblocking(session.session_id))
        return wanted in got

    _until(step, seconds, f"輸出 {wanted!r}")
    return bytes(got)


class _Rig:
    """一個 bridge 加上它開過的 session；測試結束時確認沒有留下子程序。"""

    def __init__(self, cwd):
        self.cwd = str(cwd)
        self.closed: list[str] = []
        self.sessions: list = []
        self.bridge = PtyBridge(on_close=lambda s: self.closed.append(s.session_id))

    def start(self, script: str = "", *, ready: bool = True, command=None, tracked: bool = True):
        extra = {"tracked": True} if tracked else {}
        session = self.bridge.create_session(
            command=command or ["/bin/sh", "-c", script], cwd=self.cwd, env_overrides={}, **extra)
        self.sessions.append(session)
        if ready:
            _read_until(self.bridge, session, b"READY")
        return session

    def start_behaviour(self, name: str):
        if name != "already_exited":
            return self.start(_BEHAVIOURS[name])
        session = self.start(_BEHAVIOURS[name], ready=False)
        # 用 ps 看它已經結束但還沒回收；不能用 alive() 等，那會先把它收掉
        _until(lambda: "Z" in _children().get(session.pty.pid, "").split(" ")[0], what="程序自己結束")
        return session

    def cleanup(self) -> None:
        for session in self.sessions:
            pid = session.pty.pid
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                try:
                    if os.waitpid(pid, os.WNOHANG)[0]:
                        break
                    os.kill(pid, signal.SIGKILL)
                    if session.pty.fd >= 0 and select.select([session.pty.fd], [], [], 0.02)[0]:
                        os.read(session.pty.fd, 65536)
                except OSError:
                    break


@pytest.fixture
def rig(tmp_path):
    before = set(_children())
    rig = _Rig(tmp_path)
    yield rig
    left = {pid: what for pid, what in _children().items() if pid not in before}
    rig.cleanup()   # 先清掉再斷言，紅的測試才不會影響下一條
    for pid in left:      # 建立失敗的拿不到 Session，只能直接清
        with contextlib.suppress(OSError):
            if os.waitpid(pid, os.WNOHANG)[0] == 0:
                os.kill(pid, signal.SIGKILL)
    assert left == {}, "留下子程序"


@pytest.mark.parametrize("behaviour", list(_BEHAVIOURS))
def test_tracked_close_really_ends_process(rig, behaviour):
    session = rig.start_behaviour(behaviour)
    seen = {}

    def on_close(s):
        # 回呼要在所有鎖之外：這幾個都要拿鎖，被握著的話會卡住或拿不到
        with s.reading(0) as mine:
            seen["reading"] = mine
        seen["alive"], seen["live_ids"] = s.alive(), rig.bridge.live_ids()
        rig.closed.append(s.session_id)
        raise RuntimeError("回呼出錯不得阻斷關閉")

    rig.bridge.on_close = on_close
    pid, fd = session.pty.pid, session.pty.fd
    assert _within(4, rig.bridge.close_session, session.session_id) is True
    assert _gone(pid)
    assert rig.closed == [session.session_id]
    assert seen == {"reading": True, "alive": False, "live_ids": set()}
    assert session.pty.fd == -1 and session.pty.closed
    with pytest.raises(OSError):
        os.fstat(fd)
    assert rig.bridge.close_session(session.session_id) is True   # 本來就沒有也是 True
    assert rig.closed == [session.session_id]


@pytest.mark.parametrize("behaviour", list(_BEHAVIOURS))
def test_alive_never_blocks(rig, behaviour):
    session = rig.start_behaviour(behaviour)
    session.pty.flag_eof = True   # ptyprocess 看過 EOF 之後會改用會等待的 waitpid；alive() 不得受影響

    def timed():      # 在同一條執行緒內計時：量的是 alive() 本身，不含執行緒排程
        t = time.monotonic()
        return session.alive(), time.monotonic() - t

    results = [_within(2, timed) for _ in range(20)]
    assert max(took for _, took in results) < 0.1
    assert {alive for alive, _ in results} == {behaviour != "already_exited"}
    _within(4, rig.bridge.close_session, session.session_id)


def test_close_reads_pending_output(rig, monkeypatch):
    # 有些程序被強制結束後，久一點也會自己走完，光看「關得掉」分不出有沒有排空；
    # 所以直接記錄關閉流程讀到了什麼，讀到之前不讓訊號生效
    session = rig.start("stty -echo; echo READY; read l; echo KEEP; exec sleep 60")
    rig.bridge.write(session.session_id, b"\n")
    _until(lambda: _pending(session), what="還沒被讀走的輸出")
    real_read, real_kill, fd, drained = os.read, os.kill, session.pty.fd, []

    def read(target, size):
        data = real_read(target, size)
        if target == fd and data:
            drained.append((threading.current_thread(), data))
        return data

    monkeypatch.setattr(os, "read", read)
    monkeypatch.setattr(os, "kill", lambda pid, sig: real_kill(pid, sig) if drained else None)
    closer, box = _spawned_thread(rig.bridge.close_session, session.session_id)
    closer.join(4)
    assert box == {"value": True}
    assert drained[0] == (closer, b"KEEP\r\n")


def test_alive_records_exit_status(rig):
    session = rig.start_behaviour("already_exited")
    assert session.alive() is False
    assert (session.pty.terminated, session.pty.exitstatus) == (True, 3)
    rig.bridge.close_session(session.session_id)


def test_alive_when_reaped_elsewhere(rig):
    session = rig.start_behaviour("already_exited")
    os.waitpid(session.pty.pid, 0)
    assert session.alive() is False
    assert rig.bridge.is_alive(session.session_id) is False
    assert rig.bridge.close_session(session.session_id) is True


def test_alive_keeps_session_on_unexpected_error(rig, monkeypatch):
    session = rig.start_behaviour("plain")
    with monkeypatch.context() as m:
        def broken(*_a):
            raise OSError(errno.EINVAL, "假的")
        m.setattr(os, "waitpid", broken)
        assert session.alive() is True    # 問不出來就不能當成結束，否則會釋放名額
    assert _within(4, rig.bridge.close_session, session.session_id) is True


def test_failed_close_changes_nothing(rig, monkeypatch):
    session = rig.start(
        "trap '' HUP; stty -echo; echo READY; while read l; do echo \"got:$l:$(stty size)\"; done")
    with monkeypatch.context() as m:
        m.setattr(os, "kill", lambda *_a: None)      # 訊號送不到：等同關不掉
        assert _within(4, rig.bridge.close_session, session.session_id) is False
    assert rig.bridge.live_ids() == {session.session_id}
    assert rig.closed == []
    rig.bridge.setwinsize(session.session_id, 33, 101)
    rig.bridge.write(session.session_id, b"hi\n")
    _read_until(rig.bridge, session, b"got:hi:33 101")
    assert _within(4, rig.bridge.close_session, session.session_id) is True
    assert rig.closed == [session.session_id]


def test_close_without_read_right_does_nothing(rig, monkeypatch):
    # 拿不到讀取權就不能排空，送了訊號也收不了尾：整件事當作沒發生
    session = rig.start_behaviour("ignores_hup")
    sent = []
    real_kill = os.kill
    with session.reading(0) as mine:
        assert mine is True
        with session.reading(0) as second:
            assert second is False                    # 同一時間只有一個讀取者
        with monkeypatch.context() as m:
            m.setattr(os, "kill", lambda pid, sig: (sent.append(sig), real_kill(pid, sig)))
            assert _within(1, rig.bridge.close_session, session.session_id) is False
    assert sent == []
    assert rig.bridge.live_ids() == {session.session_id} and rig.closed == []
    assert _within(4, rig.bridge.close_session, session.session_id) is True


def test_concurrent_close_and_alive(rig):
    session = rig.start_behaviour("ignores_hup")
    control = session._control
    entered, second_done, real = threading.Event(), threading.Event(), control.end_process

    def end_process(steps):      # 第一個已握著關閉權，等第二個來過才繼續
        entered.set()
        second_done.wait(5)
        real(steps)
    control.end_process = end_process

    def poll():
        for _ in range(200):
            session.alive()
            time.sleep(0.01)      # 跨過整段 SIGHUP → SIGKILL
    first = _spawned_thread(rig.bridge.close_session, session.session_id)
    assert entered.wait(5)
    poller = _spawned_thread(poll)
    # 後來的那個直接回目前結果（還沒結束＝False），不會也去關
    assert _within(1, rig.bridge.close_session, session.session_id) is False
    second_done.set()
    for thread, box in (first, poller):
        thread.join(6)
        assert not thread.is_alive() and "error" not in box
    assert first[1]["value"] is True
    assert rig.closed == [session.session_id]
    assert rig.bridge.live_ids() == set()


@pytest.mark.parametrize("died", ["before_release", "after_release", "reaped_by_poll"])
def test_true_from_close_means_someone_finishes(rig, died):
    # 甲關閉逾時、正要放棄時程序剛好結束：只要有人回 True，收尾就一定有人做，而且只做一次
    session = rig.start_behaviour("ignores_hup")
    control, sid = session._control, session.session_id
    gave_up, first_go, refused, second_go = (threading.Event() for _ in range(4))
    real_end, real_claim = control.end_process, control.claim_close

    def end_process(_steps):
        real_end(())             # 不送訊號：等同等到逾時、程序還在跑
        gave_up.set()
        first_go.wait(5)

    def claim_close():
        is_mine = real_claim()
        if not is_mine and not refused.is_set():
            refused.set()
            second_go.wait(5)
        return is_mine

    def die():
        os.kill(session.pty.pid, signal.SIGKILL)
        _until(lambda: "Z" in _children().get(session.pty.pid, "").split(" ")[0], what="程序結束")

    control.end_process = end_process
    first, first_box = _spawned_thread(rig.bridge.close_session, sid)
    assert gave_up.wait(5)
    if died == "reaped_by_poll":
        die()
        assert session.alive() is False      # 更新面板時先回收了
        first_go.set()
        first.join(2)
        assert first_box == {"value": True}
    else:
        control.claim_close = claim_close
        second, second_box = _spawned_thread(rig.bridge.close_session, sid)
        assert refused.wait(5)               # 乙搶不到關閉權，還沒查存活
        if died == "before_release":
            die()
            second_go.set()
            second.join(2)                   # 乙回收了程序，靠甲收尾
            assert second_box == {"value": True}
            first_go.set()
            first.join(2)
            assert first_box == {"value": True}
        else:
            first_go.set()
            first.join(2)                    # 甲放手時程序還在跑
            assert first_box == {"value": False}
            die()
            second_go.set()
            second.join(2)                   # 甲已經走了，乙要自己收尾
            assert second_box == {"value": True}
    assert rig.closed == [sid]
    assert rig.bridge.live_ids() == set()
    assert session.pty.fd == -1


class _PausingLock:
    """`who` 這條執行緒第一次放開這把鎖之後，先停下來。"""

    def __init__(self, real, who):
        self.real, self.who = real, who
        self.paused, self.go = threading.Event(), threading.Event()

    def __enter__(self):
        self.real.acquire()

    def __exit__(self, *_a):
        self.real.release()
        if threading.current_thread() is self.who and not self.paused.is_set():
            self.paused.set()
            self.go.wait(5)


def test_giving_up_and_checking_exit_are_one_step(rig):
    # 甲查到「還在跑」與「放開關閉權」若是兩步，程序在中間結束又被乙回收，就沒有人收尾
    session = rig.start_behaviour("ignores_hup")
    control, sid = session._control, session.session_id
    real_end, locks = control.end_process, []

    def end_process(_steps):
        real_end(())
        locks.append(_PausingLock(control._state_lock, threading.current_thread()))
        control._state_lock = locks[0]
    control.end_process = end_process
    first, first_box = _spawned_thread(rig.bridge.close_session, sid)
    _until(lambda: locks, what="甲等到逾時")
    assert locks[0].paused.wait(5)
    os.kill(session.pty.pid, signal.SIGKILL)
    _until(lambda: "Z" in _children().get(session.pty.pid, "").split(" ")[0], what="程序結束")
    control.end_process = real_end
    assert _within(4, rig.bridge.close_session, sid) is True
    locks[0].go.set()
    first.join(2)
    assert not first.is_alive() and "error" not in first_box
    assert rig.closed == [sid]
    assert rig.bridge.live_ids() == set()
    assert session.pty.fd == -1


def test_never_signals_reaped_pid(rig, monkeypatch):
    session = rig.start_behaviour("already_exited")
    assert session.alive() is False       # 已被旁人回收：這個 pid 之後可能是別人的
    sent = []
    with monkeypatch.context() as m:
        m.setattr(os, "kill", lambda pid, sig: sent.append((pid, sig)))
        assert rig.bridge.close_session(session.session_id) is True
        rig.bridge.close_session(session.session_id)
        rig.bridge.close_all()
    assert sent == []
    assert rig.closed == [session.session_id] and session.pty.fd == -1   # 收尾照做，恰一次


def test_close_all_order(rig, monkeypatch):
    stuck = [rig.start_behaviour("ignores_hup") for _ in range(3)]
    normal_tracked = [rig.start_behaviour(name) for name in ("ignores_hup", "floods_output", "plain")]
    plain = [rig.start(_BEHAVIOURS["plain"], tracked=False) for _ in range(2)]
    events: list[tuple[str, float]] = []
    tracked_pids = {s.pty.pid for s in stuck + normal_tracked}
    real_kill = os.kill

    def kill(pid, sig):
        if pid in tracked_pids:
            events.append((signal.Signals(sig).name, time.monotonic()))
        real_kill(pid, sig)

    def record_close(session):
        real = session.pty.close

        def close(force=True):
            events.append(("一般開始", time.monotonic()))
            real(force=force)
            events.append(("一般結束", time.monotonic()))
        session.pty.close = close

    for s in plain:
        record_close(s)
    for s in stuck:
        s._control._alive_locked = lambda: True       # 一直查不到結束：模擬核心還沒收完
    with monkeypatch.context() as m:
        m.setattr(os, "kill", kill)
        t0 = time.monotonic()
        _within(10, rig.bridge.close_all)
        t1 = time.monotonic()

    names = [name for name, _ in events]
    first_normal, last_normal = names.index("一般開始"), len(names) - 1 - names[::-1].index("一般結束")
    assert names[:first_normal] == ["SIGHUP"] * 6           # 先全部送 SIGHUP
    assert "SIGKILL" not in names[:last_normal]             # 一般的全部關完才處理 tracked
    assert names[last_normal + 1:].count("SIGKILL") >= 4
    assert events[first_normal][1] - t0 < 0.2               # 一般的不因 tracked 延後開始
    assert t1 - events[last_normal][1] <= 1.0               # 三個卡住的合計也不超過 1 秒
    assert rig.bridge.live_ids() == {s.session_id for s in stuck}   # 沒確認結束的不丟掉
    assert sorted(rig.closed) == sorted(s.session_id for s in normal_tracked + plain)

    for s in stuck:
        del s._control._alive_locked
        # close_all 的執行緒可能還沒放手；放手後要能再關
        _until(lambda s=s: rig.bridge.close_session(s.session_id), what="卡住的再關一次")
    # 回 True 只代表程序已結束；收尾可能還在另一個執行緒上跑
    _until(lambda: len(rig.closed) == 8, what="全部收尾")
    assert len(set(rig.closed)) == 8


def test_plain_tabs_do_not_shorten_tracked_grace(rig, tmp_path):
    """一般分頁逐一關，調度的程序在這段時間收尾；一般分頁變成同時關的話，這段時間就沒了。"""
    done = tmp_path / "done"
    rig.start(f"trap 'sleep 0.28; echo x >{done}; exit' HUP; echo READY; while :; do sleep 0.02; done")
    for _ in range(5):
        rig.start("echo READY; exec cat", tracked=False)
    _within(4, rig.bridge.close_all)
    assert done.exists()


def test_close_all_takes_over_running_close(rig):
    # 使用者按了關閉、還在等 SIGHUP 時 app 結束：不能等滿 1.5 秒，也不能收尾兩次
    session = rig.start_behaviour("ignores_hup")
    thread, box = _spawned_thread(rig.bridge.close_session, session.session_id)
    _until(lambda: not session._control._idle.is_set(), what="關閉已開始")
    t = time.monotonic()
    _within(3, rig.bridge.close_all)
    assert time.monotonic() - t <= 1.0
    assert rig.closed == [session.session_id]
    thread.join(2)
    assert box == {"value": True}


def test_reader_attached_when_process_goes_quiet(rig):
    session = rig.start(f"trap '' HUP; echo READY; echo last; {_QUIET_LOOP}")
    calls = []

    def pump():      # 與 WebSocket 迴圈同一個形狀
        while rig.bridge.is_alive(session.session_id):
            calls.append(time.monotonic())
            rig.bridge.read_nonblocking(session.session_id)

    reader, box = _spawned_thread(pump)
    _until(lambda: len(calls) > 2, what="讀取迴圈開始")
    t = time.monotonic()
    assert _within(4, rig.bridge.close_session, session.session_id) is True
    took = time.monotonic() - t
    reader.join(1)
    assert not reader.is_alive() and "error" not in box
    # 關閉流程占著讀取權時迴圈不能空轉：每次至多 0.2 秒一圈，留一倍餘裕
    during = [c for c in calls if t <= c <= t + took]
    assert took > 1.4 and len(during) <= took / 0.2 * 2 + 3


@pytest.mark.parametrize("why", ["right_taken", "closing"])
def test_reader_waits_when_it_may_not_read(rig, why):
    # 不能讀的時候要把時間等掉才返回，否則 WebSocket 迴圈會空轉
    session = rig.start_behaviour("plain")
    taken = session.reading(0) if why == "right_taken" else contextlib.nullcontext(session._control.claim_close())
    with taken as mine:
        assert mine
        t = time.monotonic()
        assert [rig.bridge.read_nonblocking(session.session_id) for _ in range(3)] == [b""] * 3
        assert 0.55 <= time.monotonic() - t < 1.5
    if why == "closing":
        assert session._control.release_if_alive()
    assert _within(4, rig.bridge.close_session, session.session_id) is True


def test_viewer_never_reads_while_right_is_taken(rig):
    session = rig.start("stty -echo; echo READY; read l; echo KEEP; exec sleep 60")
    rig.bridge.write(session.session_id, b"\n")
    _until(lambda: _pending(session), what="還沒被讀走的輸出")
    with session.reading(0) as mine:
        assert mine
        assert _within(1, rig.bridge.read_nonblocking, session.session_id) == b""
        assert _pending(session)             # 沒有被搶讀
    assert rig.bridge.read_nonblocking(session.session_id) == b"KEEP\r\n"
    assert _within(4, rig.bridge.close_session, session.session_id) is True


def test_closing_session_takes_no_new_input(rig):
    session = rig.start("stty raw -echo; echo READY; exec cat")
    assert session._control.claim_close()
    with session.using_fd() as fd:
        assert fd is None
    rig.bridge.write(session.session_id, b"late")
    rig.bridge.setwinsize(session.session_id, 53, 120)
    assert session.pty.getwinsize() == (24, 80)
    assert session._control.release_if_alive()     # 關不掉：恢復原狀
    rig.bridge.setwinsize(session.session_id, 53, 120)
    assert session.pty.getwinsize() == (53, 120)
    rig.bridge.write(session.session_id, b"again")
    assert _read_until(rig.bridge, session, b"again") == b"again"
    assert _within(4, rig.bridge.close_session, session.session_id) is True


_FLUSHER = (      # 收到 SIGUSR1 就把還沒被讀走的輸出清掉；不理 SIGHUP、不再輸出
    "import os, signal, termios, time\n"
    "signal.signal(signal.SIGHUP, signal.SIG_IGN)\n"
    "signal.signal(signal.SIGUSR1, lambda *a: termios.tcflush(1, termios.TCOFLUSH))\n"
    "os.write(1, b'last')\n"
    "while True: time.sleep(9)\n"
)


def test_output_flushed_between_select_and_read(rig, monkeypatch):
    # 只有一個讀取者也不夠：select 說可讀之後，程序可以把輸出清掉，阻塞的 read 就會卡住
    session = rig.start(ready=False, command=[sys.executable, "-c", _FLUSHER])
    fd, real_select = session.pty.fd, select.select
    flushed = []
    _until(lambda: real_select([fd], [], [], 0)[0], what="最後一批輸出")

    def flush_after_select(r, w, x, timeout=None):
        result = real_select(r, w, x, timeout)
        if result[0] == [fd] and not flushed:
            os.kill(session.pty.pid, signal.SIGUSR1)
            _until(lambda: not real_select([fd], [], [], 0)[0], what="輸出被清掉")
            flushed.append(True)
        return result

    monkeypatch.setattr(select, "select", flush_after_select)
    assert _within(1, rig.bridge.read_nonblocking, session.session_id) == b""
    assert flushed == [True]
    assert _within(4, rig.bridge.close_session, session.session_id) is True


@pytest.mark.parametrize("is_tracked, closing", [(False, False), (True, False), (True, True)],
                         ids=["plain", "idle", "closing"])
def test_slow_reader_gets_every_byte_in_order(rig, monkeypatch, tmp_path, is_tracked, closing):
    data = b"".join(b"%07d " % i for i in range(5000))   # 40 KB，遠超過終端機緩衝區；亂序或漏掉都會改變摘要
    child = (
        "import hashlib, os, sys, time, tty\n"
        "tty.setraw(0); os.write(1, b'READY')\n"
        "h = hashlib.sha256(); left = int(sys.argv[1])\n"
        "while not os.path.exists(sys.argv[2]): time.sleep(0.01)\n"      # 放行之前不讀
        "while left:\n"
        "    d = os.read(0, min(left, 700)); h.update(d); left -= len(d); time.sleep(0.002)\n"
        "os.write(1, h.hexdigest().encode()); time.sleep(60)\n"
    )
    go, blocked, real_write = tmp_path / "go", threading.Event(), os.write
    session = rig.start(command=[sys.executable, "-c", child, str(len(data)), str(go)], tracked=is_tracked)
    fd = session.pty.fd

    def write(target, chunk):
        try:
            return real_write(target, chunk)
        except BlockingIOError:
            if target == fd:
                blocked.set()
            raise
    monkeypatch.setattr(os, "write", write)
    writer, _ = _spawned_thread(rig.bridge.write, session.session_id, data)
    assert blocked.wait(5)     # 緩衝區滿了，寫入端等過一輪、再試仍寫不進去
    if closing:      # 關閉開始之前已經進來的寫入照常做完
        assert session._control.claim_close()
    go.touch()
    writer.join(15)
    assert not writer.is_alive()
    if closing:
        assert session._control.release_if_alive()
    _read_until(rig.bridge, session, hashlib.sha256(data).hexdigest().encode())
    assert _within(4, rig.bridge.close_session, session.session_id) is True


def test_inflight_resize_during_close(rig):
    session = rig.start_behaviour("plain")
    old_fd = session.pty.fd
    entered, release, closes = threading.Event(), threading.Event(), []

    def slow_resize(rows, cols):
        fd = session.pty.fd            # 已經拿到 fd 編號，之後才真的用它
        entered.set()
        release.wait(10)
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    real_close = session.pty.close
    session.pty.setwinsize = slow_resize
    session.pty.close = lambda *a, **k: (closes.append(threading.current_thread()), real_close(*a, **k))
    resizer, _ = _spawned_thread(rig.bridge.setwinsize, session.session_id, 50, 132)
    assert entered.wait(5)
    try:
        assert _within(4, rig.bridge.close_session, session.session_id) is True
        other = rig.start(_BEHAVIOURS["plain"], tracked=False)
    finally:
        release.set()
    resizer.join(5)
    assert not resizer.is_alive()
    assert other.pty.getwinsize() == (24, 80)
    assert closes == [resizer]         # 還有人在用時不關，最後離開的人關，恰一次
    assert session.pty.fd == -1
    with pytest.raises(OSError):
        os.fstat(old_fd)
    rig.bridge.close_session(other.session_id)


def test_blocked_write_released_on_close(rig):
    session = rig.start("stty raw -echo; echo READY; exec sleep 60")
    writer, box = _spawned_thread(rig.bridge.write, session.session_id, b"x" * 1_000_000)
    _until(lambda: not select.select([], [session.pty.fd], [], 0)[1], what="緩衝區寫滿")
    assert writer.is_alive()
    assert _within(4, rig.bridge.close_session, session.session_id) is True
    writer.join(1)
    assert not writer.is_alive() and "error" not in box
    assert session.pty.fd == -1


def test_blocked_write_leaves_when_terminal_is_retired(rig):
    # 建立失敗的補收會先讓終端機退休；寫入的人不走，主控端就關不掉，程序也可能因此結束不了
    session = rig.start("trap '' HUP; stty raw -echo; echo READY; while :; do sleep 0.2; done")
    control = session._control
    writer, box = _spawned_thread(rig.bridge.write, session.session_id, b"x" * 1_000_000)
    _until(lambda: not select.select([], [session.pty.fd], [], 0)[1], what="緩衝區寫滿")
    assert control.claim_close()
    control.retire_fd()
    writer.join(1)
    assert not writer.is_alive() and "error" not in box
    assert session.alive() is True        # 不是因為程序結束才放開
    assert session.pty.fd == -1
    control.signal(signal.SIGKILL)
    _until(lambda: not session.alive(), what="程序結束")


def test_error_after_control_object_returns_session(rig, monkeypatch):
    def broken(self, *_a):
        raise OSError(errno.EIO, "假的")
    with monkeypatch.context() as m:
        m.setattr(pp.PtyProcess, "setwinsize", broken)
        session = rig.start(_BEHAVIOURS["plain"])
    assert rig.bridge.live_ids() == {session.session_id}
    assert session.alive() is True
    assert _within(4, rig.bridge.close_session, session.session_id) is True


def _record_fork(monkeypatch) -> list[tuple[int, int]]:
    """記下每次 fork 的 (pid, 主控端 fd)；建立失敗時拿不到 Session，只能從這裡知道。"""
    made = []
    real = pp.pty.fork

    def fork():
        pid, fd = real()
        if pid:
            made.append((pid, fd))
        return pid, fd
    monkeypatch.setattr(pp.pty, "fork", fork)
    return made


class _BrokenRegistry(dict):
    """登記時出錯；is_stored＝已經放進去才出錯。"""

    def __init__(self, is_stored: bool):
        self.is_stored = is_stored

    def __setitem__(self, key, value):
        if self.is_stored:
            super().__setitem__(key, value)
        raise RuntimeError("建立途中出錯")


@pytest.mark.parametrize("stage", ["spawn_interrupted", "set_blocking", "make_session", "register", "registered"])
def test_init_failure_is_cleaned_up(rig, monkeypatch, stage):
    # 從拿到子程序到完成登記，每一段出錯都要有人收拾；同時開著的一般分頁不受影響
    from fledge_sidecar import pty_bridge

    neighbour = rig.start("stty -echo; echo READY; exec cat", tracked=False)
    made = _record_fork(monkeypatch)
    reused: list[int] = []
    real_close, test_pid = os.close, os.getpid()
    other = os.open("/dev/null", os.O_RDONLY)

    def close(fd):
        # 主控端一放開，編號就給別人用：再關一次（不論是誰、什麼時候）都會關到別人
        real_close(fd)
        if os.getpid() == test_pid and made and fd == made[-1][1] and not reused:
            reused.append(os.dup2(other, fd))
    monkeypatch.setattr(os, "close", close)

    error = KeyboardInterrupt if stage == "spawn_interrupted" else RuntimeError

    def boom(*_a, **_k):
        raise error("建立途中出錯")

    with monkeypatch.context() as m:
        if stage == "spawn_interrupted":        # 中斷不算「拿得到控制物件就是成功」，也不能吞掉
            m.setattr(pp.PtyProcess, "setwinsize", boom)
        elif stage == "set_blocking":
            m.setattr(os, "set_blocking", boom)
        elif stage == "make_session":
            m.setattr(pty_bridge, "Session", boom)
        else:
            rig.bridge.sessions = _BrokenRegistry(is_stored=stage == "registered")
        gc.collect()
        fds = len(os.listdir("/dev/fd"))
        for i in range(20):
            with pytest.raises(error, match="建立途中出錯") as caught:
                _within(4, lambda: rig.start(_BEHAVIOURS["ignores_hup"], ready=False))
            assert len(made) == i + 1
            pid, master = made[-1]
            assert _gone(pid)
            del caught
            gc.collect()
            assert reused == [master]                # 關過
            assert _same_open_file(master, other)   # 而且只關一次
            real_close(reused.pop())
        assert len(os.listdir("/dev/fd")) == fds
    assert rig.bridge._unreaped == [] and rig.bridge._creating == [] and rig.closed == []
    if stage in ("register", "registered"):
        assert rig.bridge.sessions == {}

    neighbour.pty.setwinsize(30, 90)
    assert neighbour.pty.getwinsize() == (30, 90)
    neighbour.pty.write(b"ping\n")
    assert select.select([neighbour.pty.fd], [], [], 5)[0] and b"ping" in neighbour.pty.read()
    real_close(other)
    neighbour.pty.close(force=True)


def test_interrupt_right_after_fork_is_cleaned_up(rig, monkeypatch):
    # 控制物件記下 pid、fd 之後的下一步就出錯：這時必須已經交給建立者，否則程序沒有人管
    from fledge_sidecar import pty_bridge

    made = _record_fork(monkeypatch)
    armed = [True]

    def interrupt():
        if armed:
            armed.clear()
            raise KeyboardInterrupt("交接之後")

    class _Pty(pty_bridge._TrackedPty):
        def __setattr__(self, name, value):
            if name not in ("pid", "fd", "closed"):
                interrupt()
            super().__setattr__(name, value)

    class _Control(pty_bridge._TrackedControl):
        def __setattr__(self, name, value):
            super().__setattr__(name, value)
            if name == "pty" and value is not None:
                interrupt()

    monkeypatch.setattr(pty_bridge, "_TrackedPty", _Pty)
    monkeypatch.setattr(pty_bridge, "_TrackedControl", _Control)
    fds = set(os.listdir("/dev/fd"))
    with pytest.raises(KeyboardInterrupt, match="交接之後"):
        _within(4, lambda: rig.start(_BEHAVIOURS["ignores_hup"], ready=False))
    pid, master = made[0]
    assert _gone(pid)
    assert rig.bridge.sessions == {} and rig.bridge._unreaped == []
    extra = [int(fd) for fd in set(os.listdir("/dev/fd")) - fds if _same_open_file(int(fd), int(fd))]
    assert master not in extra
    # 已知限制：spawn 自己開的 exec pipe 這時關不到，會多留兩端；不能再多
    assert len(extra) <= 2 and all(stat.S_ISFIFO(os.fstat(fd).st_mode) for fd in extra)
    for fd in extra:
        os.close(fd)


@pytest.mark.parametrize("retry", ["reap_pending", "close_all"])
def test_unreaped_child_is_retried(rig, monkeypatch, retry):
    made = _record_fork(monkeypatch)
    with monkeypatch.context() as m:
        def broken(*_a):
            raise RuntimeError("初始化失敗")
        m.setattr(os, "set_blocking", broken)
        m.setattr(os, "waitpid", lambda pid, flags: (0, 0))     # 一直查不到結束
        t = time.monotonic()
        with pytest.raises(RuntimeError, match="初始化失敗"):
            _within(4, rig.start, _QUIET_LOOP)
        assert 1.9 <= time.monotonic() - t < 3
        pid = made[0][0]
        rig.bridge.reap_pending()       # 還查不到 → 留在清單，不拋、不等
        assert [control.pty.pid for control in rig.bridge._unreaped] == [pid]
    again = getattr(rig.bridge, retry)

    def done():
        again()
        return rig.bridge._unreaped == []
    _until(done, what="補收成功")
    assert _gone(pid)


def test_interrupted_cleanup_is_finished_later(rig, monkeypatch):
    # 收拾到一半又出錯：程序沒被結束、終端機沒關，還留著沒讀走的輸出；補收要能把它做完
    from fledge_sidecar import pty_bridge

    made = _record_fork(monkeypatch)
    real_retire, retired = pty_bridge._TrackedControl.retire_fd, []

    def retire_fd(self):
        if not retired:
            retired.append(self)
            _until(lambda: _pending(self), what="沒讀走的輸出")
            raise MemoryError("收拾到一半")
        real_retire(self)

    def boom(*_a):
        raise RuntimeError("建立途中出錯")
    monkeypatch.setattr(pty_bridge._TrackedControl, "retire_fd", retire_fd)
    with monkeypatch.context() as m:
        m.setattr(os, "set_blocking", boom)
        with pytest.raises(MemoryError, match="收拾到一半"):
            _within(4, lambda: rig.start(_BEHAVIOURS["ignores_hup"], ready=False))
    pid, master = made[0]
    assert not _gone(pid)
    assert rig.bridge._unreaped == retired

    def done():
        rig.bridge.reap_pending()
        return rig.bridge._unreaped == []
    _until(done, 2, "補收成功")
    assert _gone(pid)
    assert retired[0].pty.fd == -1
    with pytest.raises(OSError):
        os.fstat(master)


def test_repeated_cleanup_closes_terminal_once(rig):
    # 建立者和更新面板可能同時在收拾；第二個不能再關一次，那時編號可能已經是別的分頁的
    session = rig.start_behaviour("plain")
    control, closing, go, closes = session._control, threading.Event(), threading.Event(), []
    real_close = session.pty.close

    def slow_close():
        closes.append(1)
        closing.set()
        go.wait(5)
        real_close()
    session.pty.close = slow_close
    assert control.claim_close()
    first, _ = _spawned_thread(control.retire_fd)
    assert closing.wait(5)
    second, _ = _spawned_thread(control.retire_fd)
    second.join(1)
    go.set()
    first.join(2)
    assert not first.is_alive() and not second.is_alive()
    assert closes == [1] and session.pty.fd == -1
    control.signal(signal.SIGKILL)
    _until(lambda: not session.alive(), what="程序結束")


class _RegistryThen(dict):
    """放進登記表之後先做一件事，再出錯。"""

    def __init__(self, then):
        self.then = then

    def __setitem__(self, key, value):
        super().__setitem__(key, value)
        self.then(value)
        raise RuntimeError("建立途中出錯")


def test_close_all_does_not_wait_for_failed_create(rig, monkeypatch):
    # app 結束時剛好拿到一個建立失敗、正在收拾的：收拾完要通知它，不能讓它等到期限
    from fledge_sidecar import pty_bridge

    real_claim, closers = pty_bridge._TrackedControl.claim_close, []

    def timed_close_all():
        rig.bridge.close_all()
        return time.monotonic()

    def claim_close(self):
        is_mine = real_claim(self)
        if is_mine and not closers:      # 建立者先握住關閉權、還沒移出登記，close_all 才開始
            closers.append(_spawned_thread(timed_close_all))
            _until(lambda: rig.bridge._is_shut_down, what="close_all 取得清單")
        return is_mine

    monkeypatch.setattr(pty_bridge._TrackedControl, "claim_close", claim_close)
    rig.bridge.sessions = _RegistryThen(lambda _s: None)
    with pytest.raises(RuntimeError, match="建立途中出錯"):
        _within(4, lambda: rig.start(_BEHAVIOURS["ignores_hup"], ready=False))
    cleaned = time.monotonic()
    thread, box = closers[0]
    thread.join(3)
    assert not thread.is_alive() and "error" not in box
    assert box["value"] - cleaned < 0.4        # 沒有通知的話要等滿 0.9 秒的期限
    assert rig.bridge.sessions == {} and rig.bridge._unreaped == [] and rig.closed == []


def test_failed_create_leaves_session_to_whoever_is_closing(rig):
    # 登記之後才出錯，而別人已經握著關閉權：什麼都不動，由那個人收尾
    entered, go, closers, sessions = threading.Event(), threading.Event(), [], []

    def close_elsewhere(session):
        real = session._control.end_process

        def end_process(steps):
            entered.set()
            go.wait(5)
            real(steps)
        session._control.end_process = end_process
        sessions.append(session)
        closers.append(_spawned_thread(rig.bridge._close_tracked, session))
        assert entered.wait(5)

    rig.bridge.sessions = _RegistryThen(close_elsewhere)
    with pytest.raises(RuntimeError, match="建立途中出錯"):
        _within(4, lambda: rig.start(_BEHAVIOURS["ignores_hup"], ready=False))
    session = sessions[0]
    rig.sessions.append(session)
    assert rig.bridge.live_ids() == {session.session_id}
    assert rig.bridge._unreaped == [] and rig.closed == []
    assert session.alive() is True
    assert not session.pty.closed and not session._control._retired
    go.set()
    thread, box = closers[0]
    thread.join(4)
    assert box == {"value": True}
    assert rig.closed == [session.session_id]
    assert rig.bridge.live_ids() == set() and session.pty.fd == -1


def test_error_while_closing_can_be_retried(rig):
    session = rig.start_behaviour("ignores_hup")
    control = session._control

    def broken(_steps):
        del control.end_process       # 只壞一次
        raise RuntimeError("關到一半")
    control.end_process = broken
    with pytest.raises(RuntimeError, match="關到一半"):
        _within(4, rig.bridge.close_session, session.session_id)
    assert rig.bridge.live_ids() == {session.session_id} and rig.closed == []
    with session.using_fd() as fd:
        assert fd is not None         # 關閉權有放開
    assert _within(4, rig.bridge.close_session, session.session_id) is True
    assert rig.closed == [session.session_id]


@pytest.mark.parametrize("case", ["cwd_missing", "cwd_no_permission", "argv_nul"])
def test_child_side_error_never_leaves_a_clone(rig, monkeypatch, tmp_path, case):
    # 子程序在 exec 之前拋錯時，不攔就會變成繼續跑 Python 的 sidecar 分身，父程序也永遠等不到它
    made = _record_fork(monkeypatch)
    argv = ["/bin/echo", "a\0b"] if case == "argv_nul" else ["/bin/echo", "a"]
    locked = tmp_path / "locked"
    locked.mkdir(mode=0o000)
    if case != "argv_nul":
        rig.cwd = str(locked if case == "cwd_no_permission" else tmp_path / "nope")
    test_pid, marker = os.getpid(), tmp_path / "clone"

    def create():
        try:
            return rig.start(ready=False, command=argv)
        except BaseException:
            if os.getpid() != test_pid:      # 分身：像真的 sidecar 一樣繼續活著，留下記號
                marker.write_text("分身", encoding="utf-8")
                time.sleep(5)
                os._exit(1)
            raise

    try:
        session = _within(2, create)
    finally:
        locked.chmod(0o700)
    assert [pid for pid, _ in made] == [session.pty.pid]
    assert not marker.exists()
    _until(lambda: not session.alive(), 2, "子程序結束")
    assert _gone(session.pty.pid)
    assert rig.bridge.close_session(session.session_id) is True
    assert rig.closed == [session.session_id]


def test_exec_failure_is_logged_without_paths(rig, tmp_path, caplog):
    broken = tmp_path / "secret-tool"
    broken.write_bytes(b"\x00\x01 not a program")
    broken.chmod(0o755)
    with caplog.at_level("DEBUG", logger="fledge_sidecar.pty_bridge"):
        session = _within(2, lambda: rig.start(ready=False, command=[str(broken), "secret-arg"]))
    assert f"OSError errno={errno.ENOEXEC}" in caplog.text
    assert "secret" not in caplog.text and str(tmp_path) not in caplog.text
    _until(lambda: not session.alive(), 2, "子程序結束")
    assert rig.bridge.close_session(session.session_id) is True


def test_create_after_close_all_snapshot(rig, monkeypatch):
    from fledge_sidecar import pty_bridge

    spawned, release = threading.Event(), threading.Event()
    real = pty_bridge._spawn_tracked

    def slow_spawn(*a, **k):
        pty = real(*a, **k)
        spawned.set()
        release.wait(10)
        return pty
    monkeypatch.setattr(pty_bridge, "_spawn_tracked", slow_spawn)
    sent, real_kill = [], os.kill
    monkeypatch.setattr(os, "kill", lambda pid, sig: (sent.append(sig), real_kill(pid, sig))[1])
    creator, box = _spawned_thread(lambda: rig.start(_BEHAVIOURS["ignores_hup"], ready=False))
    assert spawned.wait(5)
    _within(2, rig.bridge.close_all)     # 還沒登記，在建立中的名單裡
    assert sent.count(signal.SIGKILL) == 1        # 不等建立它的那條執行緒：sidecar 可能先結束
    release.set()
    creator.join(4)
    assert not creator.is_alive() and "error" not in box
    session = box["value"]
    # 不先請它自己結束：等待期間 sidecar 可能先消失，不理 SIGHUP 的程序就變成孤兒。
    # 建立者收尾時它剛好還沒消失的話，會再送一次
    assert [sig for sig in sent if sig] in ([signal.SIGKILL], [signal.SIGKILL] * 2)
    assert _gone(session.pty.pid) and session.pty.closed
    assert rig.bridge.live_ids() == set() and rig.bridge._creating == []
    assert rig.closed == [session.session_id]


def test_nothing_is_started_after_shutdown(rig, monkeypatch):
    made = _record_fork(monkeypatch)
    rig.bridge.close_all()
    with pytest.raises(RuntimeError, match="shut down"):
        _within(2, lambda: rig.start(_BEHAVIOURS["ignores_hup"], ready=False))
    assert made == [] and rig.closed == []
    assert rig.bridge._creating == [] and rig.bridge.sessions == {}


class _LockThen:
    """第一次放開之後，馬上在同一條執行緒做一件事。"""

    def __init__(self, then):
        self._real, self._then = threading.Lock(), [then]

    def __enter__(self):
        self._real.acquire()

    def __exit__(self, *_exc):
        self._real.release()
        if self._then:
            self._then.pop()()


def _record_kill(monkeypatch) -> list[tuple[int, int]]:
    """記下送出的每個訊號 (pid, 訊號)；不含只查存活的 0。"""
    sent, real = [], os.kill

    def kill(pid, sig):
        if sig:
            sent.append((pid, sig))
        real(pid, sig)
    monkeypatch.setattr(os, "kill", kill)
    return sent


def test_shutdown_just_before_fork_kills_the_program_at_birth(rig, monkeypatch):
    """檢查過「還沒開始關閉」之後、開程式之前，app 開始關閉：程式一開出來就要結束，不能等到登記。"""
    made, sent = _record_fork(monkeypatch), _record_kill(monkeypatch)
    rig.bridge._lock = _LockThen(rig.bridge.close_all)       # 檢查與放進名單分兩次拿鎖的話，這裡就看不到它
    before_register, real = [], rig.bridge._register

    def register(session):
        before_register.extend(sent)
        return real(session)
    monkeypatch.setattr(rig.bridge, "_register", register)

    session = _within(4, lambda: rig.start(_BEHAVIOURS["ignores_hup"], ready=False))

    pid, _master = made[0]
    assert len(made) == 1 and before_register == [(pid, signal.SIGKILL)]
    assert _gone(pid) and session.pty.closed
    assert rig.bridge._creating == [] and rig.bridge.live_ids() == set()
    assert rig.closed == [session.session_id]


def test_shutdown_right_after_register_still_asks_first(rig, monkeypatch):
    """剛登記完、還沒移出建立中的名單：照已登記的關，先請它自己結束。"""
    sent, real = _record_kill(monkeypatch), rig.bridge._register

    def register(session):
        is_shut_down = real(session)
        _within(3, rig.bridge.close_all)
        return is_shut_down
    monkeypatch.setattr(rig.bridge, "_register", register)

    session = _within(5, lambda: rig.start(_BEHAVIOURS["plain"], ready=False))

    assert sent[0] == (session.pty.pid, signal.SIGHUP)
    assert _gone(session.pty.pid) and rig.closed == [session.session_id]
    assert rig.bridge._creating == [] and rig.bridge.live_ids() == set()


def test_program_is_killed_even_when_it_cannot_be_put_aside(rig, monkeypatch):
    """建立失敗、收拾時又失敗（例如記憶體不足）：之後沒有人找得到它，所以要先送過強制結束。"""
    class _Full(list):
        def append(self, _control):
            raise MemoryError("記不下來")

    made = _record_fork(monkeypatch)

    def broken(*_a):
        raise OSError(errno.EIO, "設不了非阻塞")
    monkeypatch.setattr(os, "set_blocking", broken)
    rig.bridge._unreaped = _Full()

    with pytest.raises(MemoryError):
        _within(4, lambda: rig.start(_BEHAVIOURS["ignores_hup"], ready=False))

    pid, master = made[0]
    ended = []

    def is_ended():
        with contextlib.suppress(OSError):       # 沒有人讀輸出，程式可能卡在那裡結束不了
            os.read(master, 65536) if select.select([master], [], [], 0)[0] else None
        done, status = os.waitpid(pid, os.WNOHANG)
        ended.append(status)
        return done
    _until(is_ended, 2, "程式結束")
    assert os.WTERMSIG(ended[-1]) == signal.SIGKILL
    assert rig.bridge._creating == []


def test_resize_with_version_yields_to_newer_size(rig):
    session = rig.start_behaviour("plain")
    resize = functools.partial(rig.bridge.setwinsize, session.session_id)
    first = resize(39, 120)
    assert resize(40, 120, if_version=first) == first + 1
    assert session.pty.getwinsize() == (40, 120)
    newest = resize(40, 120)                     # 大小一樣也算一次較新的
    assert newest == first + 2
    assert resize(50, 132, if_version=first) == newest
    assert session.pty.getwinsize() == (40, 120)
    assert resize(50, 132) == newest + 1         # 沒帶版本的一律照做
    assert session.pty.getwinsize() == (50, 132)
    rig.bridge.close_session(session.session_id)


def test_skipped_or_failed_resize_is_not_a_newer_one(rig, monkeypatch):
    session = rig.start_behaviour("plain")
    resize = functools.partial(rig.bridge.setwinsize, session.session_id)
    version = resize(40, 120)
    assert session._control.claim_close()        # 正在關閉：略過，不算錯
    assert resize(50, 132) == version
    assert session.pty.getwinsize() == (40, 120)
    assert session._control.release_if_alive()

    def broken(rows, cols):
        raise OSError(errno.EIO, "x")
    with monkeypatch.context() as m:
        m.setattr(session.pty, "setwinsize", broken, raising=False)
        with pytest.raises(ResizeFailed):        # 略過和失敗要分得出來
            resize(50, 132)
    assert resize(33, 100, if_version=version) == version + 1
    assert rig.bridge.close_session(session.session_id) is True
    assert resize(50, 132) is None               # 已經不在了


def test_checking_version_and_resizing_are_one_step(rig):
    """比完版本、還沒改之前讓較新的插進來的話，舊的就會蓋掉它。"""
    session = rig.start_behaviour("plain")
    resize = functools.partial(rig.bridge.setwinsize, session.session_id)
    version = resize(39, 120)
    entered, release, held = threading.Event(), threading.Event(), []
    control, real = session._control, session.pty.setwinsize

    def slow(rows, cols):
        # 已經取得 fd，除了大小鎖沒有握著別的
        held.append((control._fd_users >= 1, control._size_lock.locked(),
                     control._state_lock.locked(), rig.bridge._lock.locked()))
        entered.set()
        assert release.wait(10)
        real(rows, cols)

    session.pty.setwinsize = slow
    try:
        newer, _ = _spawned_thread(resize, 55, 90)
        assert entered.wait(5)
        older, _ = _spawned_thread(functools.partial(resize, if_version=version), 40, 120)
        _until(lambda: control._fd_users == 2, what="舊的也走到要拿大小鎖的地方")
        older.join(0.2)
        assert older.is_alive()                  # 等較新的改完
    finally:
        release.set()
    newer.join(5)
    older.join(5)
    assert not newer.is_alive() and not older.is_alive()
    del session.pty.setwinsize
    assert session.pty.getwinsize() == (55, 90)
    assert held == [(True, True, False, False)]
    rig.bridge.close_session(session.session_id)


def test_closed_session_never_touches_reused_fd(rig, monkeypatch):
    old = rig.start_behaviour("plain")
    new = rig.start("stty raw -echo; echo READY; exec cat", tracked=False)
    old_fd, real_close = old.pty.fd, os.close

    def close(fd):               # 舊編號一放開就指到新分頁的終端機，不靠運氣拿到同一個
        real_close(fd)
        if fd == old_fd:
            os.dup2(new.pty.fd, old_fd)
    with monkeypatch.context() as m:
        m.setattr(os, "close", close)
        assert _within(4, rig.bridge.close_session, old.session_id) is True
    try:
        assert _same_open_file(old_fd, new.pty.fd)           # 前提：編號真的被重用
        rig.bridge.setwinsize(old.session_id, 50, 132)
        rig.bridge.write(old.session_id, b"stray")
        old._control.write_all(b"stray")     # 手上還握著舊 Session 的人也碰不到
        with old.using_fd() as fd:
            assert fd is None
        assert new.pty.getwinsize() == (24, 80)
        assert b"stray" not in rig.bridge.read_nonblocking(new.session_id)
    finally:
        real_close(old_fd)
    rig.bridge.close_session(new.session_id)


# ---- 沒人看的調度分頁：順手把輸出讀掉，才發現得了程序結束 ----

@pytest.fixture
def no_grace(monkeypatch):
    monkeypatch.setattr("fledge_sidecar.pty_bridge._UNATTENDED_SECONDS", 0.0)


def _pending(session) -> bool:
    return bool(select.select([session.pty.fd], [], [], 0)[0])


def _drain_until_dead(rig, session) -> None:
    def step():
        rig.bridge.drain_unattended()
        return not session.alive()
    _until(step, what="排空後發現程序結束")


def test_unattended_exit_is_noticed_after_drain(rig, no_grace):
    session = rig.start("echo bye; exit 3", ready=False)
    # 結束中的程序會停在「等輸出被讀走」，這時系統還不回報它結束
    _until(lambda: "E" in _children().get(session.pty.pid, "").split(" ")[0], what="程序開始結束")
    assert _pending(session)
    assert session.alive() is True
    _drain_until_dead(rig, session)
    assert rig.bridge.live_ids() == {session.session_id} and rig.closed == []   # 只排空，不關
    assert rig.bridge.close_session(session.session_id) is True


def test_output_within_grace_is_kept(rig):
    session = rig.start("printf '\\033[?2004hFIRST'; exec sleep 60", ready=False)
    _until(lambda: _pending(session), what="開頭的輸出")
    for _ in range(5):
        rig.bridge.drain_unattended()
    with rig.bridge.attach(session.session_id):
        assert _read_until(rig.bridge, session, b"FIRST").startswith(b"\x1b[?2004h")
    assert _within(4, rig.bridge.close_session, session.session_id) is True


def test_grace_starts_when_session_is_registered(rig, monkeypatch):
    # 建立得很慢時，寬限不能在前端有機會掛上之前就用完
    from fledge_sidecar import pty_bridge

    now, real_spawn = [time.monotonic()], pty_bridge._spawn_tracked
    clock = types.SimpleNamespace(sleep=time.sleep, time=time.time, monotonic=lambda: now[0])

    def slow_spawn(*args):
        real_spawn(*args)
        now[0] += 61
    with monkeypatch.context() as m:
        m.setattr(pty_bridge, "time", clock)
        m.setattr(pty_bridge, "_spawn_tracked", slow_spawn)
        session = rig.start("echo FIRST; exec sleep 60", ready=False)
        _until(lambda: _pending(session), what="開頭的輸出")
        rig.bridge.drain_unattended()
        assert _pending(session)
        now[0] += 61
        rig.bridge.drain_unattended()
        assert not _pending(session)
    assert _within(4, rig.bridge.close_session, session.session_id) is True


def test_attached_but_paused_output_is_kept(rig, monkeypatch):
    session = rig.start("stty -echo; echo READY; read l; echo ONE; read l; echo TWO; exec sleep 60")
    now = [time.monotonic()]               # 從現在起算：假時鐘比真的早，寬限會永遠不到期
    clock = types.SimpleNamespace(**{n: getattr(time, n) for n in ("sleep", "time")}, monotonic=lambda: now[0])
    monkeypatch.setattr("fledge_sidecar.pty_bridge.time", clock)
    first, second = rig.bridge.attach(session.session_id), rig.bridge.attach(session.session_id)
    first.__enter__()
    second.__enter__()
    rig.bridge.write(session.session_id, b"\n")
    _until(lambda: _pending(session), what="掛著時的輸出")
    now[0] += 10_000                       # 很久沒讀（flow control 暫停），但一直掛著
    rig.bridge.drain_unattended()
    first.__exit__(None, None, None)       # 還有另一條連線掛著
    rig.bridge.drain_unattended()
    assert _pending(session)
    second.__exit__(None, None, None)
    now[0] += 59.9                         # 離開後重新計時
    rig.bridge.drain_unattended()
    assert os.read(session.pty.fd, 100) == b"ONE\r\n"     # 一個位元組都沒丟
    rig.bridge.write(session.session_id, b"\n")
    _until(lambda: _pending(session), what="離開後的輸出")
    rig.bridge.drain_unattended()
    assert _pending(session)
    now[0] += 0.2                          # 超過 60 秒
    rig.bridge.drain_unattended()
    assert not _pending(session)
    monkeypatch.undo()
    assert _within(4, rig.bridge.close_session, session.session_id) is True


def test_drain_never_eats_output_after_attach(rig, no_grace, monkeypatch, tmp_path):
    # 排空確認過「沒人看」、還沒讀的那一刻有人掛上：掛上之後會要求重畫，那份輸出不能被丟掉
    session = rig.start(
        f"stty -echo; echo READY; n=0; while read l; do n=$((n+1)); echo OUT$n; : > '{tmp_path}/out'$n; done")
    sid, fd, drainer = session.session_id, session.pty.fd, threading.get_ident()

    def next_output(n: int) -> None:
        rig.bridge.write(sid, b"\n")
        _until(lambda: (tmp_path / f"out{n}").exists(), what=f"第 {n} 份輸出")

    next_output(1)
    entered, leave = threading.Event(), threading.Event()
    real_read, redrawn = os.read, []

    def viewer():
        with rig.bridge.attach(sid):
            entered.set()
            leave.wait(10)

    threads = []

    def read(target, size):
        if target == fd and threading.get_ident() == drainer and not threads:
            threads.append(_spawned_thread(viewer)[0])
            if entered.wait(0.3):        # 這時還掛得上，代表確認與讀之間有空檔
                next_output(2)
                redrawn.append(True)
        return real_read(target, size)

    monkeypatch.setattr(os, "read", read)
    rig.bridge.drain_unattended()
    monkeypatch.setattr(os, "read", real_read)
    assert threads and entered.wait(2)
    if not redrawn:
        next_output(2)
    assert b"OUT2" in rig.bridge.read_nonblocking(sid)
    leave.set()
    threads[0].join(2)
    assert _within(4, rig.bridge.close_session, sid) is True


def test_drain_returns_while_output_keeps_coming(rig, no_grace, monkeypatch):
    session = rig.start_behaviour("floods_output")
    # 真的程序有時輸出得比排空慢，迴圈會自然停下、驗不到上限；當成永遠還有下一段
    control = type(session._control)
    real = control.discard_once
    monkeypatch.setattr(control, "discard_once", lambda self: (real(self), True)[1])
    for _ in range(5):
        t = time.monotonic()
        _within(2, rig.bridge.drain_unattended)
        assert time.monotonic() - t < 0.2       # 上限 20 毫秒，其餘是排程的餘裕
    assert _within(4, rig.bridge.close_session, session.session_id) is True


def test_drain_unblocks_process_stuck_on_output(rig, no_grace, tmp_path):
    done = tmp_path / "done"
    session = rig.start(
        f"i=0; while [ $i -lt 3000 ]; do echo line-$i-xxxxxxxxxxxxxxxx; i=$((i+1)); done; : > '{done}'", ready=False)
    _until(lambda: _pending(session), what="開始輸出")

    def step():
        rig.bridge.drain_unattended()
        return done.exists()
    _until(step, 20, "程序寫得完")
    _drain_until_dead(rig, session)
    assert rig.bridge.close_session(session.session_id) is True


def test_drain_skips_what_it_must_not_touch(rig, no_grace):
    script = "echo READY; echo KEEP; exec sleep 60"
    plain = rig.start("echo KEEP; exec sleep 60", tracked=False, ready=False)
    taken, taken2 = rig.start(script), rig.start(script)
    closing = rig.start("trap '' HUP; stty -echo; echo READY; read l; echo KEEP; exec sleep 60")
    rig.bridge.write(closing.session_id, b"\n")
    for s in (taken, taken2):
        rig.bridge.write(s.session_id, b"KEEP")       # 回顯，確保有未讀輸出
    sessions = (plain, taken, taken2, closing)
    _until(lambda: all(_pending(s) for s in sessions), what="每個都有未讀輸出")
    assert closing._control.claim_close()    # 關閉中：排空由關閉流程獨自做
    with taken.reading(0) as mine, taken2.reading(0) as mine2:
        assert mine and mine2
        t = time.monotonic()
        _within(1, rig.bridge.drain_unattended)
        assert time.monotonic() - t < 0.3    # 都不等；兩個被占住，各等 0.2 秒就會超過
        assert all(_pending(s) for s in sessions)
    assert closing._control.release_if_alive()
    for bad_id in ("沒有這個", plain.session_id):
        with rig.bridge.attach(bad_id):      # 對不存在或一般 session 什麼都不做
            pass
    for s in sessions:
        assert _within(4, rig.bridge.close_session, s.session_id) is True


def test_drain_interleaved_with_close_and_attach(rig, no_grace):
    sessions = [rig.start_behaviour("floods_output") for _ in range(3)]
    stop = threading.Event()

    def loop(fn):
        while not stop.is_set():
            fn()

    def attach_and_read():
        for s in sessions:
            with rig.bridge.attach(s.session_id):
                rig.bridge.read_nonblocking(s.session_id, poll_timeout=0.01)

    workers = [_spawned_thread(loop, rig.bridge.drain_unattended) for _ in range(2)]
    workers.append(_spawned_thread(loop, attach_and_read))
    closers = [_spawned_thread(rig.bridge.close_session, s.session_id) for s in sessions]
    for thread, _ in closers:
        thread.join(5)
    stop.set()
    for thread, _ in workers + closers:
        thread.join(2)
        assert not thread.is_alive()
    assert [box.get("error") for _, box in workers + closers] == [None] * 6
    assert [box["value"] for _, box in closers] == [True] * 3
    assert sorted(rig.closed) == sorted(s.session_id for s in sessions)


# ---- 一般 session（tracked=False）不變 ----

def test_untracked_session_behaviour_unchanged(monkeypatch):
    from ptyprocess import PtyProcess

    from fledge_sidecar.pty_bridge import Session, _PlainIo

    monkeypatch.setattr("fledge_sidecar.pty_bridge._CLOSE_GRACE_SECONDS", 0.05)
    closed = []
    bridge = PtyBridge(on_close=lambda s: closed.append(s.session_id))

    # 建立失敗：原本的錯誤照樣往外拋，不留登記
    spawn_args = []

    def failing_spawn(command, **kw):
        spawn_args.append((command, sorted(kw), kw["cwd"]))
        raise OSError(errno.EIO, "spawn 失敗")
    with monkeypatch.context() as m:
        m.setattr(PtyProcess, "spawn", failing_spawn)
        with pytest.raises(OSError, match="spawn 失敗"):
            bridge.create_session(command=["x"], cwd="/somewhere", env_overrides={})
    assert spawn_args == [(["x"], ["cwd", "env"], "/somewhere")]
    assert bridge.sessions == {}

    calls = []

    feeder, fd = socket.socketpair()         # 讀寫都要真的 fd
    feeder.settimeout(2)
    output = b"0123456789" + b"rest"
    feeder.send(output)

    class _Pty:
        answer: object = True
        size_error: object = None

        def read(self, size):
            pytest.fail("ptyprocess 的 read 有鎖，會讓關閉卡住")

        def write(self, data):
            pytest.fail("ptyprocess 的 write 有鎖，會讓關閉卡住")

        def setwinsize(self, rows, cols):
            calls.append(f"setwinsize:{rows}x{cols}")
            if isinstance(self.size_error, Exception):
                raise self.size_error

        def isalive(self):
            calls.append("isalive")
            if isinstance(self.answer, Exception):
                raise self.answer
            return self.answer

        def close(self, force=False):
            calls.append(f"close:{force}")
            raise OSError("關不掉")

    class _Forbidden:
        def __getattr__(self, name):
            pytest.fail(f"一般 session 不得經過調度專用的鎖與狀態：{name}")

    def no_alive():
        pytest.fail("一般 session 不得走 alive()")

    pty = _Pty()
    before = time.monotonic()
    session = Session(session_id="s", pty=pty)  # type: ignore[arg-type]
    assert before <= session.created_at.mono <= time.monotonic()
    # 建構時就不建立任何鎖或狀態：除了原本四個欄位，只多建立時間與這三個
    assert vars(session) == {"created_at": session.created_at,
                             "session_id": "s", "pty": pty, "project_path": "", "account": "",
                             "tracked": False, "_control": None, "_io": None}
    session._io = _PlainIo("s", fd.fileno())
    session._io.start()
    session._control = _Forbidden()  # type: ignore[assignment]
    session.alive = no_alive  # type: ignore[attr-defined,method-assign]
    bridge.sessions["s"] = session

    assert bridge.is_alive("s") is True
    pty.answer = OSError("問不出來")
    assert bridge.is_alive("s") is False
    assert calls == ["isalive", "isalive"]

    calls.clear()
    assert [bridge.read_nonblocking("s", size=10) for _ in range(2)] == [output[:10], output[10:]]
    bridge.write("s", b"in")
    bridge.setwinsize("s", 3, 4)
    assert calls == ["setwinsize:3x4"]
    assert feeder.recv(100) == b"in"

    # 改大小：同樣的大小也照送，一次呼叫送一次；這兩種錯誤吞掉，其他的往外拋；沒有版本可以回
    calls.clear()
    assert [bridge.setwinsize("s", 3, 4), bridge.setwinsize("s", 3, 4)] == [None, None]
    for error in (OSError("壞了"), ValueError("壞了")):
        pty.size_error = error
        assert bridge.setwinsize("s", 5, 6) is None
    pty.size_error = KeyError("別的錯")
    with pytest.raises(KeyError):
        bridge.setwinsize("s", 7, 8)
    assert calls == ["setwinsize:3x4"] * 2 + ["setwinsize:5x6"] * 2 + ["setwinsize:7x8"]

    # 關不掉而且還活著：留著、不收尾；結束後再關：收尾恰一次
    pty.answer = True
    calls.clear()
    bridge.close_session("s")
    assert calls[:2] == ["close:True", "isalive"]
    assert bridge.live_ids() == {"s"} and closed == []
    pty.answer = False
    bridge.close_session("s")
    assert bridge.live_ids() == set() and closed == ["s"]

    # close_all：先收尾再關，關不掉也照樣清空，不查存活
    bridge.sessions["s"] = session
    calls.clear()
    closed.clear()
    bridge.on_close = lambda s: calls.append(f"on_close:{s.session_id}")
    bridge.close_all()
    assert calls == ["on_close:s", "close:True"]
    assert bridge.live_ids() == set()
    with pytest.raises(TimeoutError):        # 沒有多寫一份
        feeder.settimeout(0.1)
        feeder.recv(100)
    fd.close()
    feeder.close()


def test_untracked_close_reports_result(monkeypatch):
    monkeypatch.setattr("fledge_sidecar.pty_bridge._CLOSE_GRACE_SECONDS", 0.05)
    bridge = _bridge_with_bad_close(alive=True)
    assert bridge.close_session("s") is False      # handle 還留著
    assert _bridge_with_bad_close(alive=False).close_session("s") is True
    assert bridge.close_session("沒有這個") is True
    s = bridge.create_session(command=["cat"], cwd=".", env_overrides={})
    assert s._control is None
    assert bridge.close_session(s.session_id) is True
