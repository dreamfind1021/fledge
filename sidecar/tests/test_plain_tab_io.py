"""一般分頁（不是調度建立的）的讀、寫、建立、關閉：一個分頁塞住不能拖住別人，關分頁不能無限等（票 76、82）。

都用真的終端機程序。這裡直接測 bridge；經過連線的在 test_sessions.py。
"""
import errno
import fcntl
import gc
import os
import resource
import select
import signal
import sys
import threading
import time
import types
import weakref
from pathlib import Path

import ptyprocess.ptyprocess as pp
import pytest
from ptyprocess import PtyProcess, PtyProcessError
from test_pty_bridge import _children, _gone, _read_until, _Rig, _spawned_thread, _until, _within, rig  # noqa: F401

from fledge_sidecar import pty_bridge
from fledge_sidecar.vault.workstation import SHELL_WRAPPER

_WEDGE = b"x" * 100_000        # 遠超過終端機的輸入緩衝，程式不讀就一定寫不完

# 用檔案和測試互相通知，不靠輸出入：要測的就是輸出入。
_CHILD = r"""
import os, select, signal, sys, termios, time, tty
where, mode = sys.argv[1:3]
def mark(name): open(f"{where}/{name}", "w").close()
def log(name, text):
    fd = os.open(f"{where}/{name}", os.O_WRONLY | os.O_CREAT | os.O_APPEND); os.write(fd, text); os.close(fd)
def wait(name):
    while not os.path.exists(f"{where}/{name}"): time.sleep(0.002)
def hear(seconds):
    end = time.time() + seconds
    while time.time() < end:
        if select.select([0], [], [], 0.005)[0]: log("heard", os.read(0, 65536))
def shut():
    for fd in (0, 1, 2): os.close(fd)

if mode == "agent":            # 收到第一個訊號後花 1.5 秒收尾
    got = []
    for s in (signal.SIGHUP, signal.SIGINT): signal.signal(s, lambda n, _: got.append(signal.Signals(n).name))
if mode == "signals":          # 記下每個訊號與時間，都不理
    for s in (signal.SIGHUP, signal.SIGINT, signal.SIGCONT):
        signal.signal(s, lambda n, _: log("signals", f"{signal.Signals(n).name} {time.monotonic()}\n".encode()))
if mode in ("stubborn", "gone", "reopen"):
    for s in (signal.SIGHUP, signal.SIGINT): signal.signal(s, signal.SIG_IGN)
if mode == "flusher": signal.signal(signal.SIGUSR1, lambda *_: termios.tcflush(1, termios.TCOFLUSH))
name = os.ttyname(0); tty.setraw(0); os.write(1, b"READY")

if mode == "deaf": wait("listen"); hear(60)
if mode == "agent":
    while not got: time.sleep(0.02)
    time.sleep(1.5); log("done", got[0].encode()); os._exit(0)
if mode == "flusher": wait("print"); os.write(1, b"last")
if mode == "exit": wait("go"); os._exit(3)
if mode in ("gone", "reopen"): shut(); mark("closed")
if mode == "reopen":
    wait("reopen")
    for _ in range(3): os.open(name, os.O_RDWR)
    tty.setraw(0); mark("open"); hear(float(sys.argv[3])); shut(); mark("shut")
time.sleep(60)
"""


class _Tab:
    """一個一般分頁，跑上面的假程式。"""

    def __init__(self, rig, where: Path, mode: str, *args: str, wrap: tuple[str, ...] = (), session_id=None):
        self.bridge, self.where = rig.bridge, where
        where.mkdir()
        self.session = rig.bridge.create_session(
            command=[*wrap, sys.executable, "-c", _CHILD, str(where), mode, *args], cwd=str(where),
            env_overrides={}, session_id=session_id)
        rig.sessions.append(self.session)
        self.id, self.pid, self.fd = self.session.session_id, self.session.pty.pid, self.session.pty.fd
        _read_until(rig.bridge, self.session, b"READY")

    def mark(self, name: str) -> None:
        (self.where / name).touch()

    def wait(self, name: str, seconds: float = 5.0) -> None:
        _until((self.where / name).exists, seconds, f"假程式做到 {name}")

    def heard(self, name: str = "heard") -> bytes:
        path = self.where / name
        return path.read_bytes() if path.exists() else b""

    def send(self, *chunks: bytes) -> threading.Thread:
        """依序送。放在另一條執行緒：會卡住的寫法要紅在斷言，不是停住整套。"""
        return _spawned_thread(lambda: [self.bridge.write(self.id, c) for c in chunks])[0]

    def wedge(self) -> None:
        """送到塞住：終端機已經收了一部分，而且再也寫不進去。"""
        self.send(_WEDGE)
        _until(lambda: not select.select([], [self.fd], [], 0)[1], what="寫入塞住")

    def close(self) -> bool:
        return self.bridge.close_session(self.id)


@pytest.fixture
def tab(rig, tmp_path):  # noqa: F811
    made = []

    def make(mode: str, *args: str, **kw) -> _Tab:
        made.append(_Tab(rig, tmp_path / f"tab{len(made)}", mode, *args, **kw))
        return made[-1]
    yield make
    for each in made:      # 沒關的由 rig 清掉程序；這裡讓寫入執行緒跟著結束
        _within(5, each.close)
    _until(lambda: not _writers(), what="寫入執行緒結束")


def _writers() -> list[threading.Thread]:
    return [t for t in threading.enumerate() if t.name.startswith("session-input")]


class _Writes:
    """記下寫進某個分頁終端機的每一次：成功寫了多少、出了什麼錯。`script` 依序注入錯誤，None＝照常寫。"""

    def __init__(self, monkeypatch, tab: _Tab, script=(), limit: int | None = None):
        self.sizes, self.errors, self.asked, script, real = [], [], [], list(script), os.write

        def write(fd, data):
            if fd != tab.fd:
                return real(fd, data)
            self.asked.append(len(data))
            fault = script.pop(0) if script else None
            try:
                if fault is not None:
                    raise fault
                self.sizes.append(real(fd, data if limit is None else bytes(data)[:limit]))
            except BaseException as e:
                self.errors.append(e)
                raise
            return self.sizes[-1]
        monkeypatch.setattr(os, "write", write)

    def saw(self, kind: type) -> bool:
        return any(isinstance(e, kind) for e in self.errors)


def _waiting_on(monkeypatch, tab: _Tab) -> threading.Event:
    """有人開始等這個分頁的終端機就設起來。"""
    waiting, real = threading.Event(), pty_bridge._wait_ready

    def wait_ready(fd, *args):
        if fd == tab.fd:
            waiting.set()
        return real(fd, *args)
    monkeypatch.setattr(pty_bridge, "_wait_ready", wait_ready)
    return waiting


def _flush_after_select(monkeypatch, flusher: _Tab) -> list[bool]:
    """`select` 說可讀之後，程式才把輸出清掉。"""
    real_select, flushed = select.select, []

    def patched(r, w, x, timeout=None):
        result = real_select(r, w, x, timeout)
        if result[0] == [flusher.fd] and not flushed:
            os.kill(flusher.pid, signal.SIGUSR1)
            _until(lambda: not real_select([flusher.fd], [], [], 0)[0], what="輸出被清掉")
            flushed.append(True)
        return result
    monkeypatch.setattr(select, "select", patched)
    flusher.mark("print")
    return flushed


# --- 票 82：讀取與關閉不能等程式 ---

def test_read_returns_when_output_is_flushed(tab, monkeypatch):
    flusher = tab("flusher")
    flushed = _flush_after_select(monkeypatch, flusher)
    assert _within(2, flusher.bridge.read_nonblocking, flusher.id, 10, 5) == b""
    assert flushed == [True]


@pytest.mark.parametrize("how", ["close_session", "close_all"])
def test_close_does_not_wait_for_a_flushed_reader(tab, monkeypatch, how):
    flusher = tab("flusher")
    flushed = _flush_after_select(monkeypatch, flusher)
    _spawned_thread(flusher.bridge.read_nonblocking, flusher.id, 10, 5)
    _until(lambda: flushed, what="輸出被清掉")
    _within(2, flusher.close if how == "close_session" else flusher.bridge.close_all)
    assert _gone(flusher.pid)


@pytest.mark.parametrize("how", ["close_session", "close_all"])
def test_close_while_a_write_is_stuck(tab, how):
    deaf = tab("deaf")
    deaf.wedge()
    _within(2, deaf.close if how == "close_session" else deaf.bridge.close_all)
    assert _gone(deaf.pid)
    _until(lambda: not _writers(), 1, "寫入執行緒離開")


@pytest.mark.parametrize("busy", ["writing", "reading"])
def test_wrapped_agent_gets_hangup_and_time_to_finish(tab, monkeypatch, busy):
    """包一層 shell 的 agent（保險室）：讀寫到一半關分頁，照樣先收到終端機斷線，做得完收尾。"""
    agent = tab("agent", wrap=SHELL_WRAPPER)
    if busy == "writing":
        agent.wedge()
    else:
        waiting = _waiting_on(monkeypatch, agent)
        _spawned_thread(agent.bridge.read_nonblocking, agent.id, 10, 5)
        assert waiting.wait(5)
    _within(2, agent.close)
    agent.wait("done", 4)
    assert agent.heard("done") == b"SIGHUP"


@pytest.mark.parametrize("how", ["close_session", "close_all"])
def test_close_keeps_signal_order_and_timing(tab, how):
    program = tab("signals")
    _within(3, program.close if how == "close_session" else program.bridge.close_all)
    rows = [line.split() for line in program.heard("signals").decode().splitlines()]
    assert rows, "沒有收到斷線就被強制結束了"
    first_at = {name: float(at) for name, at in reversed(rows)}
    assert rows[0][0] == "SIGHUP" and _gone(program.pid)
    assert first_at["SIGCONT"] - first_at["SIGHUP"] > 0.08       # 斷線之後 ptyprocess 每步各等 0.1 秒
    assert first_at["SIGINT"] - first_at["SIGCONT"] > 0.08


# --- 存活判斷 ---

def test_alive_check_returns_when_program_dropped_its_terminal(tab):
    gone = tab("gone")
    gone.wait("closed")
    _within(2, lambda: [gone.bridge.read_nonblocking(gone.id) for _ in range(3)])      # 讀到結尾
    assert _within(1, gone.bridge.is_alive, gone.id) is True
    ends, count = time.monotonic() + 0.5, 0
    while time.monotonic() < ends:
        assert gone.bridge.read_nonblocking(gone.id) == b""
        count += 1
    assert count < 20, "讀到結尾之後在空轉"


def test_alive_check_when_another_thread_reaps_first(tab, monkeypatch):
    program = tab("exit")
    real_waitpid, reaped, release = os.waitpid, threading.Event(), threading.Event()

    def waitpid(pid, options):
        result = real_waitpid(pid, options)
        if pid == program.pid and result[0] and not reaped.is_set():
            reaped.set()              # 已經收走結束狀態、還沒記下來
            release.wait(5)
        return result
    monkeypatch.setattr(pp.os, "waitpid", waitpid)
    program.mark("go")
    first, box = _spawned_thread(lambda: _until(lambda: not program.bridge.is_alive(program.id), what="發現結束"))
    assert reaped.wait(5)
    try:
        assert program.bridge.is_alive(program.id) is False
    finally:
        release.set()
    first.join(5)
    assert "error" not in box


def test_alive_check_does_not_mistake_a_stopped_program_for_ended(tab, monkeypatch):
    program = tab("stubborn")

    def isalive():
        raise PtyProcessError("isalive() encountered condition where child process is stopped.")
    with monkeypatch.context() as m:
        m.setattr(program.session.pty, "isalive", isalive)
        assert program.bridge.is_alive(program.id) is True


# --- 輸入：一個都不少、順序不變、不寫到別的地方 ---

@pytest.fixture
def high_fd(monkeypatch):
    """讓新開的終端機編號落在 1024 以上：select 不收這種編號。"""
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    if soft < 4096:
        resource.setrlimit(resource.RLIMIT_NOFILE, (4096, hard))
    real_fork = pp.pty.fork

    def fork():
        pid, fd = real_fork()
        if pid == 0:
            return pid, fd
        high = fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 1100)
        os.close(fd)
        return pid, high
    monkeypatch.setattr(pp.pty, "fork", fork)
    yield
    resource.setrlimit(resource.RLIMIT_NOFILE, (soft, hard))


_MANY = b"".join(b"%09d|" % i for i in range(100_000))       # 1 MB，每一段都不同：少一段或重複都看得出來


class _WatchedPoll:
    """真的 poll，另外記下每次等的方向與毫秒數；`faults` 是要依序拋出的錯。"""

    def __init__(self, monkeypatch, tab: _Tab, event: int, faults=()):
        self.waits, self.faults, self.entered = [], list(faults), threading.Event()
        watch, real_poll = self, select.poll

        class Poll:
            def __init__(self):
                self.real = real_poll()

            def register(self, fd, events):
                self.is_mine = fd == tab.fd and events == event
                self.real.register(fd, events)

            def poll(self, timeout):
                if self.is_mine:
                    watch.waits.append(timeout)
                    watch.entered.set()
                    if watch.faults:
                        raise watch.faults.pop(0)
                return self.real.poll(timeout)
        monkeypatch.setattr(select, "poll", Poll)


def test_high_numbered_terminal_gets_every_byte(high_fd, tab, monkeypatch):
    deaf = tab("deaf")
    assert deaf.fd >= 1024
    poll, writes = _WatchedPoll(monkeypatch, deaf, select.POLLOUT), _Writes(monkeypatch, deaf)
    deaf.send(_MANY)
    assert poll.entered.wait(5) and sum(writes.sizes) > 0 and writes.saw(BlockingIOError)      # 寫了一部分、真的在等
    deaf.mark("listen")
    _until(lambda: len(deaf.heard()) >= len(_MANY), 8, "1 MB 送完")
    assert deaf.heard() == _MANY
    assert poll.waits[0] == pytest.approx(pty_bridge._WRITE_WAIT_SECONDS * 1000), "poll 的單位是毫秒"


def test_high_numbered_terminal_survives_a_failing_poll(high_fd, tab, monkeypatch):
    """寫了一部分之後 poll 自己出錯（系統暫時要不到資源）：剩下的不能丟。"""
    deaf, busy = tab("deaf"), OSError(errno.EAGAIN, "人工注入")
    poll, writes = _WatchedPoll(monkeypatch, deaf, select.POLLOUT, [busy] * 3), _Writes(monkeypatch, deaf)
    data = "中文".encode() * 5_000
    deaf.send(data, b"tail")
    _until(lambda: not poll.faults, what="poll 出過錯")
    assert sum(writes.sizes) > 0
    deaf.mark("listen")
    _until(lambda: deaf.heard().endswith(b"tail"), 8, "送完")
    assert deaf.heard() == data + b"tail"


def test_high_numbered_terminal_read_survives_a_failing_poll(high_fd, tab, monkeypatch):
    deaf = tab("deaf")
    _WatchedPoll(monkeypatch, deaf, select.POLLIN, [OSError(errno.EAGAIN, "人工注入")])
    assert _within(2, deaf.bridge.read_nonblocking, deaf.id) == b""


@pytest.mark.parametrize("busy", ["reading", "writing"])
def test_high_numbered_terminal_closed_during_the_real_wait(high_fd, tab, monkeypatch, busy):
    deaf = tab("deaf")
    poll = _WatchedPoll(monkeypatch, deaf, select.POLLIN if busy == "reading" else select.POLLOUT)
    if busy == "reading":
        thread, box = _spawned_thread(deaf.bridge.read_nonblocking, deaf.id, 10, 5)
    else:
        deaf.send(_WEDGE)
        [thread], box = _writers(), {"value": b""}
    assert poll.entered.wait(5)
    assert _within(2, deaf.close) is True and _gone(deaf.pid)
    thread.join(6 if busy == "reading" else 1)          # 讀取最多等滿自己的 5 秒
    assert not thread.is_alive() and box == {"value": b""}


@pytest.mark.parametrize("missing", ["not_supported", "no_poll"])
def test_high_numbered_terminal_without_poll(high_fd, tab, monkeypatch, missing):
    """較舊的系統可能說這種編號無效、或沒有 poll：慢，但不能少。"""
    class _Refuses:
        def register(self, fd, _event):
            self.fd = fd

        def poll(self, _timeout):
            return [(self.fd, select.POLLNVAL)]
    if missing == "no_poll":
        monkeypatch.delattr(select, "poll")
    else:
        monkeypatch.setattr(select, "poll", _Refuses)
    data = _MANY[:20_000]
    deaf = tab("deaf")
    deaf.send(data)
    deaf.mark("listen")
    _until(lambda: len(deaf.heard()) >= len(data), 8, "送完")
    assert deaf.heard() == data


def test_high_numbered_terminal_flush_and_close(high_fd, tab, monkeypatch):
    flusher = tab("flusher")
    real_poll, flushed = select.poll, []

    class _FlushAfterPoll:
        def __init__(self):
            self.real = real_poll()

        def register(self, fd, event):
            self.fd = fd
            self.real.register(fd, event)

        def poll(self, timeout):
            assert timeout == pytest.approx(5000), "poll 的單位是毫秒"
            result = self.real.poll(timeout)
            if self.fd == flusher.fd and not flushed:
                os.kill(flusher.pid, signal.SIGUSR1)
                check = real_poll()
                check.register(flusher.fd, select.POLLIN)
                _until(lambda: not check.poll(0), what="輸出被清掉")
                flushed.append(True)
            return result
    with monkeypatch.context() as m:
        m.setattr(select, "poll", _FlushAfterPoll)
        flusher.mark("print")
        assert _within(3, flusher.bridge.read_nonblocking, flusher.id, 10, 5) == b""
    assert flushed == [True]
    assert _within(2, flusher.close) is True


@pytest.mark.parametrize("busy", ["reading", "writing"])
@pytest.mark.parametrize("numbering", ["low", "high"])
def test_reused_terminal_number_belongs_to_the_new_tab(tab, monkeypatch, request, busy, numbering):
    """關分頁之後編號馬上給了新分頁，舊的讀取或寫入這時才醒來：碰不到新分頁。"""
    if numbering == "high":
        request.getfixturevalue("high_fd")
    old = tab("deaf")
    waiting, release = threading.Event(), threading.Event()
    real_wait = pty_bridge._wait_ready

    def wait_ready(fd, *args):
        if fd != old.fd or release.is_set():
            return real_wait(fd, *args)
        waiting.set()
        release.wait(5)
        return True               # 編號已經是別人的：看起來可以讀寫
    monkeypatch.setattr(pty_bridge, "_wait_ready", wait_ready)
    if busy == "writing":
        old.send(_WEDGE)
        reader = box = None
    else:
        reader, box = _spawned_thread(old.bridge.read_nonblocking, old.id, 100, 5)
    assert waiting.wait(5)
    assert _within(2, old.close) is True
    new = PtyProcess.spawn(["/bin/sh", "-c", "stty raw -echo; printf hello; cat >heard"], cwd=str(old.where))
    try:
        assert new.fd == old.fd, "編號沒有被重用，這條測不到東西"
        assert real_wait(new.fd, False, 5), "新分頁沒有輸出"
        release.set()
        if reader is not None:
            reader.join(2)
            assert box["value"] == b""
        _until(lambda: not _writers(), 2, "寫入執行緒離開")
        assert old.heard() == b""
        assert _within(2, os.read, new.fd, 100) == b"hello"
    finally:
        new.close(force=True)


def test_put_back_tab_stays_retired(tab, monkeypatch):
    """第一次關不掉而放回登記：終端機已經關了、編號可能是別人的，讀寫與再關一次都不能碰它。"""
    monkeypatch.setattr(pty_bridge, "_CLOSE_GRACE_SECONDS", 0.05)
    old = tab("stubborn")
    with monkeypatch.context() as m:
        m.setattr(old.session.pty, "terminate", lambda force=False: False)
        assert _within(3, old.close) is False
    assert old.bridge.live_ids() == {old.id}
    new = PtyProcess.spawn(["/bin/sh", "-c", "stty raw -echo; printf hello; cat >heard"], cwd=str(old.where))
    try:
        assert new.fd == old.fd, "編號沒有被重用，這條測不到東西"
        _until(lambda: select.select([new.fd], [], [], 0)[0], what="新分頁的輸出")
        old.send(b"stray", b"stray").join(2)
        assert _within(2, old.bridge.read_nonblocking, old.id) == b""
        _until(lambda: not _writers(), 1, "寫入執行緒離開")
        assert old.session._io._inbox.empty(), "已退休的分頁還在收輸入"
        assert _within(3, old.close) is True
        time.sleep(0.1)
        assert old.heard() == b""
        assert os.read(new.fd, 100) == b"hello"
    finally:
        new.close(force=True)


def test_nothing_is_queued_behind_the_end_mark(tab):
    """放入輸入放到一半時關分頁：結束記號之後不能還有東西，沒有人會再處理。"""
    deaf = tab("deaf")
    io, order, entered, release = deaf.session._io, [], threading.Event(), threading.Event()

    class _SlowInbox:
        def __init__(self, real):
            self.get, self.real_put = real.get, real.put

        def put(self, item):
            if item is not None:
                entered.set()
                release.wait(5)
            order.append(item)
            self.real_put(item)
    io._inbox = _SlowInbox(io._inbox)
    deaf.send(b"x")
    assert entered.wait(2)
    closer, box = _spawned_thread(deaf.close)
    _until(lambda: io._is_retired, what="關閉跑到退休那一步")
    time.sleep(0.05)                 # 它接著就要放結束記號；「正在等鎖」從外面看不到，只能給它一點時間
    release.set()
    closer.join(3)
    assert box == {"value": True}
    assert order == [b"x", None]


def test_long_write_never_holds_up_the_event_loop_or_a_close(tab, monkeypatch):
    """一次系統呼叫正在寫的時候：放下一筆不必等它（事件迴圈做的事）；關閉只等這一次，而且每次都不大。"""
    deaf, real_write = tab("deaf"), os.write
    io, inside, release, asked = deaf.session._io, threading.Event(), threading.Event(), []

    def write(fd, data):
        if fd == deaf.fd:
            asked.append(len(data))
            inside.set()
            release.wait(5)
        return real_write(fd, data)
    monkeypatch.setattr(os, "write", write)
    deaf.send(_WEDGE)
    assert inside.wait(5)
    _within(1, io.put, b"next")
    retiring, _ = _spawned_thread(io.retire)
    _until(lambda: io._is_retired, what="開始退休")
    retiring.join(0.2)
    assert retiring.is_alive(), "還有人在寫就說退休完成，接著關終端機會讓它寫到別的分頁"
    release.set()
    retiring.join(1)
    assert not retiring.is_alive()
    _until(lambda: not _writers(), 1, "寫入執行緒離開")
    assert asked == [pty_bridge._WRITE_CHUNK]


def test_writer_lets_go_of_what_it_finished_and_of_what_it_never_will(tab):
    class Paste(bytearray):          # bytes 不能弱參照
        pass
    deaf = tab("deaf")
    deaf.mark("listen")
    data = Paste(b"x" * 10_000)
    kept = weakref.ref(data)
    deaf.session._io.put(data)
    del data
    _until(lambda: len(deaf.heard()) == 10_000, what="寫完")
    _until(lambda: kept() is None, 1, "寫完的那一筆放掉")

    stuck = tab("deaf")
    stuck.wedge()
    stuck.send(*[b"y"] * 50).join(2)
    _within(2, stuck.close)
    _until(lambda: not _writers() or {t.name for t in _writers()} == {f"session-input-{deaf.id}"}, 1, "寫入執行緒離開")
    assert stuck.session._io._inbox.qsize() >= 50, "退休之後還在逐筆處理"


def test_unexpected_error_costs_only_that_input(tab, monkeypatch, caplog):
    deaf, real_write, hits = tab("deaf"), os.write, []

    def write(fd, data):
        if fd == deaf.fd and bytes(data) == b"bad":
            hits.append(True)
            raise RuntimeError("人工注入：不是寫入錯誤")
        return real_write(fd, data)
    monkeypatch.setattr(os, "write", write)
    deaf.mark("listen")
    deaf.send(b"one", b"bad", "二".encode())
    _until(lambda: deaf.heard().endswith("二".encode()), what="後面的照寫")
    assert deaf.heard() == "one二".encode() and hits == [True]
    assert "沒有寫進去" in caplog.text


@pytest.mark.parametrize("open_for", ["60", "0.1"], ids=["stays_open", "briefly_open"])
def test_input_survives_a_terminal_closed_by_the_program(tab, monkeypatch, open_for):
    """程式暫時關掉自己的終端機又打開：關著時打的字先留著，打開後依序送到。"""
    program = tab("reopen", open_for)
    program.wait("closed")
    writes = _Writes(monkeypatch, program)
    program.send("一".encode(), b"AAAAA").join(1)
    _until(lambda: writes.saw(OSError), what="寫入遇到關著的終端機")
    program.mark("reopen")
    program.wait("open")
    program.send(b"B")
    _until(lambda: program.heard().endswith(b"B"), 2, "打開後送到")
    assert program.heard() == "一AAAAAB".encode()


def test_input_survives_other_write_errors(tab, monkeypatch):
    deaf, real_write, hits = tab("deaf"), os.write, []

    def write(fd, data):
        if fd != deaf.fd:
            return real_write(fd, data)
        hits.append(True)
        if len(hits) == 1:
            return real_write(fd, bytes(data)[:4])      # 先寫進一部分，才開始出錯
        if len(hits) <= 4:
            raise PermissionError(errno.EPERM, "人工注入")
        return real_write(fd, data)
    monkeypatch.setattr(os, "write", write)
    deaf.mark("listen")
    deaf.send("一二三".encode(), b"tail")
    _until(lambda: deaf.heard().endswith(b"tail"), what="送到")
    assert deaf.heard() == "一二三tail".encode() and len(hits) > 4


def test_waiting_for_a_closed_terminal_is_cheap_and_ends_with_the_tab(tab, monkeypatch):
    program, real_write, tries = tab("gone"), os.write, []

    def write(fd, data):
        if fd == program.fd:
            tries.append(True)
        return real_write(fd, data)
    program.wait("closed")
    monkeypatch.setattr(os, "write", write)
    program.send(b"x")
    time.sleep(1)
    assert 2 <= len(tries) <= 10, "沒有在再試，或是在空轉"
    _within(2, program.close)
    _until(lambda: not _writers(), 1, "寫入執行緒離開")
    count = len(tries)
    time.sleep(0.5)
    assert len(tries) == count, "分頁關了還在寫"


# --- 每個分頁自己的寫入執行緒 ---

def test_each_tab_has_its_own_writer_until_it_closes(tab):
    idle, stuck, ended = tab("deaf"), tab("deaf"), tab("exit")
    names = {f"session-input-{each.id}" for each in (idle, stuck, ended)}
    stuck.wedge()
    ended.mark("go")
    _until(lambda: not ended.bridge.is_alive(ended.id), what="程式自己結束")
    assert {t.name for t in _writers()} == names            # 程式結束了，分頁還在：執行緒跟著分頁
    for each in (idle, stuck, ended):
        _within(2, each.close)
        names.remove(f"session-input-{each.id}")
        _until(lambda: {t.name for t in _writers()} == names, 1, "只有它的執行緒結束")


def test_replaced_tab_stops_writing_before_its_terminal_is_released(tab, rig):  # noqa: F811
    """同一個 id 蓋掉還活著的分頁（正常不會，id 都是新產生的）：舊的沒有人會來關，程式物件一釋放，編號就空出來。
    它還排著的輸入不能寫進新分頁，也不能寫進拿到那個編號的人。"""
    old = tab("deaf", session_id="same")
    old.wedge()
    old.send(b"OLD").join(1)
    fd, where = old.fd, old.where
    new = tab("deaf", session_id="same")
    rig.sessions.remove(old.session)
    old.session = None                        # 最後一份參照：釋放時關掉終端機
    gc.collect()
    third = PtyProcess.spawn(["/bin/sh", "-c", "stty raw -echo; printf hello; cat >heard"], cwd=str(where))
    try:
        assert third.fd == fd, "編號沒有被重用，這條測不到東西"
        assert pty_bridge._wait_ready(third.fd, False, 5)
        _until(lambda: [t.name for t in _writers()] == ["session-input-same"], 2, "舊的寫入執行緒離開")
        new.mark("listen")
        new.send(b"NEW")
        _until(lambda: new.heard() == b"NEW", what="新分頁只收到自己的")
        assert (where / "heard").read_bytes() == b""
    finally:
        third.close(force=True)


# --- 建立 ---

class _Spawns:
    """記下開出過的程式。"""

    def __init__(self, monkeypatch):
        self.made, real = [], PtyProcess.spawn.__func__

        def spawn(cls, *args, **kw):
            self.made.append(real(cls, *args, **kw))
            return self.made[-1]
        monkeypatch.setattr(PtyProcess, "spawn", classmethod(spawn))


@pytest.fixture
def no_writer(monkeypatch):
    """開寫入執行緒那一步：先停住，放行之後失敗。"""
    real_start = threading.Thread.start
    gate = types.SimpleNamespace(entered=threading.Event(), go=threading.Event())

    def start(self):
        if self.name.startswith("session-input"):
            gate.entered.set()
            gate.go.wait(5)
            raise RuntimeError("can't start new thread")
        return real_start(self)
    monkeypatch.setattr(threading.Thread, "start", start)
    return gate


_IGNORES_HUP = "trap '' HUP; echo >up; while :; do sleep 0.1; done"      # `up` 出現之後才真的不理


def _count_closes(monkeypatch) -> list[int]:
    closes, real = [], PtyProcess.close

    def close(self, force=True):
        if not self.closed:
            closes.append(self.pid)
        return real(self, force)
    monkeypatch.setattr(PtyProcess, "close", close)
    return closes


def test_tab_is_closed_when_its_writer_cannot_start(rig, monkeypatch, no_writer):  # noqa: F811
    spawns, closes = _Spawns(monkeypatch), _count_closes(monkeypatch)
    no_writer.go.set()
    with pytest.raises(RuntimeError, match="can't start new thread"):
        rig.start("sleep 60", ready=False, tracked=False)
    [pty] = spawns.made
    assert closes == [pty.pid] and _gone(pty.pid) and pty.fd == -1
    assert rig.bridge.sessions == {} and len(rig.closed) == 1


def test_tab_that_cannot_be_closed_either_waits_for_close_all(rig, tmp_path, monkeypatch, no_writer):  # noqa: F811
    """寫入執行緒開不起來、第一次又關不掉：前端沒有這個分頁，留在登記裡，關閉 Fledge 時才收得到。"""
    monkeypatch.setattr(pty_bridge, "_CLOSE_GRACE_SECONDS", 0.05)
    spawns = _Spawns(monkeypatch)
    with monkeypatch.context() as m:
        m.setattr(PtyProcess, "terminate", lambda self, force=False: False)
        creator, box = _spawned_thread(lambda: rig.start(_IGNORES_HUP, ready=False, tracked=False))
        _until((tmp_path / "up").exists, what="程式開始不理斷線")
        no_writer.go.set()
        creator.join(3)
    assert isinstance(box["error"], RuntimeError)
    [pty] = spawns.made
    assert len(rig.bridge.sessions) == 1 and not _gone(pty.pid) and rig.closed == []
    _within(3, rig.bridge.close_all)
    assert _gone(pty.pid) and len(rig.closed) == 1


@pytest.mark.parametrize("first", ["close_all", "creator"])
def test_only_one_side_closes_when_the_writer_fails_during_close_all(rig, monkeypatch, no_writer, first):  # noqa: F811
    spawns, closes, real_close = _Spawns(monkeypatch), _count_closes(monkeypatch), PtyProcess.close
    closing, go = threading.Event(), threading.Event()

    def slow_close(self, force=True):
        if not self.closed:
            closing.set()
            go.wait(5)
        return real_close(self, force)
    monkeypatch.setattr(PtyProcess, "close", slow_close)
    creator, box = _spawned_thread(lambda: rig.start("sleep 60", ready=False, tracked=False))
    assert no_writer.entered.wait(5)
    if first == "close_all":              # 清單取走了、正在關，建立者這時才發現開不起來
        ender, _ = _spawned_thread(rig.bridge.close_all)
        assert closing.wait(5)
        no_writer.go.set()
        creator.join(2)
    else:                                 # 建立者先移出登記、正在關，這時關閉 Fledge
        no_writer.go.set()
        assert closing.wait(5)
        ender, _ = _spawned_thread(rig.bridge.close_all)
        ender.join(2)
        assert not ender.is_alive(), "已經有人在關，close_all 不必等"
    go.set()
    creator.join(3)
    ender.join(3)
    [pty] = spawns.made
    assert isinstance(box["error"], RuntimeError)
    assert closes == [pty.pid] and _gone(pty.pid)
    assert rig.bridge.sessions == {} and len(rig.closed) == 1


def test_nothing_is_started_when_the_program_cannot_start(rig):  # noqa: F811
    with pytest.raises(FileNotFoundError):
        rig.start(command=["/沒有這個程式"], ready=False, tracked=False)
    assert rig.bridge.sessions == {} and _writers() == []


@pytest.mark.parametrize("close_fails_at", [None, "terminal", "signal", "reap"])
def test_program_is_closed_when_nonblocking_cannot_be_set(rig, tmp_path, monkeypatch, close_fails_at):  # noqa: F811
    """設非阻塞失敗，收拾時真的那一步又失敗一次：原本的錯照樣拋。它沒有登記過，沒有別人會收，
    剩下的靠程式物件釋放時再關一次。"""
    spawns, hits = _Spawns(monkeypatch), []

    def fail_once(name, real):
        def step(self, *args):
            if name not in hits:
                hits.append(name)
                raise OSError(errno.EIO, f"人工注入：{name}")
            return real(self, *args)
        return step

    def set_blocking(fd, _blocking):
        _until((tmp_path / "up").exists, what="程式開始不理斷線")
        hits.append(fd)
        raise OSError(errno.EIO, "人工注入：設不了")
    with monkeypatch.context() as m:
        m.setattr(os, "set_blocking", set_blocking)
        # 測試框架會留著 log 裡的例外，連帶留著程式物件
        m.setattr(pty_bridge.logger, "exception", lambda *_a: hits.append("logged"))
        if close_fails_at == "terminal":         # 主控端還開著
            m.setattr(PtyProcess, "flush", fail_once("terminal", PtyProcess.flush))
        elif close_fails_at == "signal":         # 主控端關了，程式還在
            m.setattr(PtyProcess, "kill", fail_once("signal", PtyProcess.kill))
        elif close_fails_at == "reap":           # 還沒回收結束狀態
            m.setattr(PtyProcess, "isalive", fail_once("reap", PtyProcess.isalive))
        with pytest.raises(OSError, match="設不了"):
            rig.start(_IGNORES_HUP, ready=False, tracked=False)
        assert hits[1:] == ([close_fails_at, "logged"] if close_fails_at else [])
        assert rig.bridge.sessions == {} and _writers() == []
        pid = spawns.made[0].pid
        if close_fails_at:
            assert not _gone(pid), "注入的失敗沒有真的讓收拾停在半路"
        spawns.made.clear()
        gc.collect()
    _until(lambda: _gone(pid), 3, "程式物件釋放時關掉")
    with pytest.raises(OSError):
        os.fstat(hits[0])


def test_program_is_registered_before_anything_can_wait(rig, monkeypatch):  # noqa: F811
    """開執行緒是唯一可能要等的一步：等的時候程式已經在登記裡，關閉 Fledge 找得到；執行緒後來才開，看到退休就離開。"""
    spawns, real_start, entered, release = _Spawns(monkeypatch), threading.Thread.start, threading.Event(), threading.Event()

    def slow_start(self):
        if self.name.startswith("session-input"):
            entered.set()
            release.wait(5)
        return real_start(self)
    monkeypatch.setattr(threading.Thread, "start", slow_start)
    creator, box = _spawned_thread(lambda: rig.start("sleep 60", ready=False, tracked=False))
    assert entered.wait(5)
    [pty] = spawns.made
    assert [s.pty for s in rig.bridge.sessions.values()] == [pty]
    rig.bridge.write(next(iter(rig.bridge.sessions)), b"early")          # 還沒有人寫，先排著
    _within(3, rig.bridge.close_all)
    assert _gone(pty.pid) and len(rig.closed) == 1
    release.set()
    creator.join(5)
    assert box["value"].pty is pty
    _until(lambda: not _writers(), 1, "寫入執行緒離開")


# --- 關閉 Fledge：流程和以前一樣 ---

def test_first_close_failing_is_still_finished_by_the_released_program(rig, tmp_path, monkeypatch):  # noqa: F811
    """`close_all` 第一次沒關成的，靠程式物件釋放時再關一次。寫入執行緒不能多抓著它，否則背景服務先結束就留下程式。"""
    tab = _Tab(rig, tmp_path / "tab", "stubborn")
    pid, bridge, real_kill, hits = tab.pid, tab.bridge, PtyProcess.kill, []

    def kill(self, sig):
        if self.pid == pid and not hits:
            hits.append(sig)
            raise OSError(errno.EIO, "人工注入")
        return real_kill(self, sig)
    monkeypatch.setattr(PtyProcess, "kill", kill)
    rig.sessions.clear()
    del tab
    _within(3, bridge.close_all)
    assert hits == [signal.SIGHUP]
    assert _gone(pid)
