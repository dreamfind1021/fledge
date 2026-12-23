"""PTY 橋接：起子進程、雙向轉發 raw bytes。spec §4.2 §6.2。

不解析 ANSI、不解析 Claude TUI 結構，原樣轉送（spec §2.3）。
"""
from __future__ import annotations

import contextlib
import logging
import os
import select
import signal
import threading
import time
import uuid
from collections.abc import Iterator
from contextlib import AbstractContextManager
from dataclasses import dataclass, field
from typing import Callable

from ptyprocess import PtyProcess

logger = logging.getLogger(__name__)

# close() 失敗後等子進程結束的上限與探測間隔。ptyprocess 的 close(force=True) 送出 SIGKILL 後
# 只等 0.1 秒就判失敗，被強制結束的進程可能還在收尾；SIGKILL 無法攔截，多等一下它就會自己結束。
# 不等的話它會被放回 registry、usage span 不收尾，一直到 app 關閉才清（票 10）。
_CLOSE_GRACE_SECONDS = 2.0
_CLOSE_POLL_SECONDS = 0.05

# ---- 以下只用在調度建立的 session（tracked）----
# 關閉的步驟：先請它自己結束，不聽再強制。
_TRACKED_KILL_STEP = (signal.SIGKILL, 2.0)
_TRACKED_CLOSE_STEPS = ((signal.SIGHUP, 1.5), _TRACKED_KILL_STEP)
_TRACKED_POLL_SECONDS = 0.02
# 每次讀最多拿著讀取權多久；關閉流程等讀取權的時間要比它長，才等得到目前的讀取者放手。
_READ_HOLD_SECONDS = 0.2
_READ_RIGHT_WAIT_SECONDS = 0.5
_WRITE_WAIT_SECONDS = 0.2
# 每輪排空的上限：程序不停輸出時也要能回去查存活、看期限。
_DRAIN_SLICE_SECONDS = 0.02
_READ_CHUNK = 65536
# app 關閉時 tracked 合計最多 1 秒；少的 0.1 秒留給執行緒啟動與返回。
_SHUTDOWN_TRACKED_SECONDS = 0.9
_INIT_REAP_SECONDS = 2.0
# 沒有人掛著超過這麼久，才可以把輸出讀掉丟棄。不能更短，兩個理由：
# ① 剛建立的分頁前端還沒接上，開頭的輸出含「貼上帶標記」等模式設定；第一次掛上不會重畫，也不會補設定。
# ② 前端斷線會自動重連（1、2、4、8、8 秒，共約 23 秒），這種重連也不重畫，丟掉輸出畫面會殘缺。
#    超過之後前端把分頁標成結束，使用者重新掛上時才會重畫。
_UNATTENDED_SECONDS = 60.0


def _poll_exit(pid: int) -> tuple[bool, int | None]:
    """不等待地問作業系統：(已結束而且已回收, 結束狀態)。只能用在本程序自己建立的子程序。

    「沒有這個子程序」＝別處已經回收，一樣是結束；其他錯誤不能當成結束，否則還在跑的會沒人管。
    """
    try:
        done, status = os.waitpid(pid, os.WNOHANG)
    except ChildProcessError:
        return True, None
    except OSError as e:
        logger.debug("waitpid %s failed: %s", pid, e)
        return False, None
    if done == 0 or not (os.WIFEXITED(status) or os.WIFSIGNALED(status)):
        return False, None
    return True, status


class _TrackedPty(PtyProcess):
    """fork 之後立刻把自己交出去的控制物件：之後哪一步出錯，建立者都還管得到這個子程序。"""

    created: "list[_TrackedPty]"   # 由每次建立各自的子類別提供，並行建立才不會拿錯

    def __init__(self, pid: int, fd: int) -> None:
        self.pid, self.fd = pid, fd
        self.init_error: BaseException | None = None
        self.created.append(self)
        try:
            super().__init__(pid, fd)
            # 只有一個讀取者也不夠：select 說可讀之後，程序仍可以把輸出清掉（tcflush），
            # 阻塞的 read 會就此卡住，關閉流程走不到 SIGKILL。
            os.set_blocking(fd, False)
        except BaseException as e:
            # 不往外拋：spawn 裡 exec 用的 pipe 只有它自己關得掉，拋出去每次會多留 2 個 fd。
            # 連 KeyboardInterrupt 也先記下，收拾完再由建立者拋出，否則會交出一個不完整的物件
            self.init_error = e
        self.delayafterclose = 0   # close() 只在程序已回收後才呼叫，不必再等核心更新狀態

    def __del__(self) -> None:
        """不做事：父類別的版本會 close()，可能等待、送訊號或搶著回收，收尾一律由 PtyBridge 負責。"""

    def release_master(self) -> None:
        """初始化失敗時關掉主控端，恰好一次。

        父類別一建立讀取用的檔案物件，fd 就歸它所有、釋放時會自己關；再 os.close 一次，
        可能關到別的分頁剛拿到的同一個編號。所以先從失敗的那一層找出它建立了沒有。
        """
        reader = None
        tb = self.init_error.__traceback__ if self.init_error else None
        while tb is not None:
            if tb.tb_frame.f_code is PtyProcess.__init__.__code__:
                reader = tb.tb_frame.f_locals.get("readf")
            tb = tb.tb_next
        owner = getattr(self, "fileobj", None) or reader
        if owner is not None:
            owner.close()
        else:
            os.close(self.fd)
        self.fd = -1


def _spawn_tracked(command: list[str], cwd: str, env: dict[str, str]) -> _TrackedPty:
    """建立子程序。拿不到任何控制資訊才拋錯；回傳的物件可能初始化不完整（看 init_error）。"""
    made: list[_TrackedPty] = []

    class _Reporting(_TrackedPty):
        created = made

    error: BaseException | None = None
    parent = os.getpid()
    try:
        _Reporting.spawn(command, cwd=cwd, env=env)
    except BaseException as e:
        if os.getpid() != parent:
            # 這裡是 fork 出來的子程序，exec 之前就出錯（cwd 進不去、參數含 NUL）。讓它往外拋會變成
            # 一個繼續跑的 sidecar 分身，父程序也永遠等不到它。鎖的狀態不可信，除了結束什麼都不做。
            os._exit(1)
        error = e
    if not made:
        assert error is not None   # spawn 正常返回就一定建立過控制物件
        raise error
    pty = made.pop()
    if isinstance(error, Exception):
        # 程序已經開過、也管得到，就是建立成功；拋錯會讓呼叫端以為可以重試，同一份工作開兩次。
        # 只記類別與錯誤碼，訊息裡會有路徑。這裡看得到的是 exec 失敗；cwd 進不去是子程序
        # 自己結束的，父程序收不到錯誤，不會有任何紀錄。
        logger.warning("spawn 在取得控制物件之後出錯，照常登記：%s errno=%s",
                       type(error).__name__, getattr(error, "errno", None))
    elif error is not None:
        pty.init_error = pty.init_error or error   # 中斷不能吞掉：交給建立者收拾完再拋出
    return pty


@dataclass
class Session:
    """一個終端機 session。

    底線開頭的欄位與所有方法只給 tracked 用：程序的回收、讀取與終端機的關閉都由這裡統一管，
    不經過 ptyprocess 會等待或搶著回收的 isalive()、terminate()。鎖的分工：
    - `_state_lock`：短鎖，裡面不得有任何等待（事件迴圈也會拿）。
    - `_read_right`：讀取權，同一時間只有一個讀取者。
    - `_write_turn`：一次寫入分成好幾段時，不讓兩次寫入交錯。
    """

    session_id: str
    pty: PtyProcess
    project_path: str = ""
    account: str = ""
    tracked: bool = False
    _state_lock: threading.Lock = field(default_factory=threading.Lock, repr=False, compare=False)
    _read_right: threading.Lock = field(default_factory=threading.Lock, repr=False, compare=False)
    _write_turn: threading.Lock = field(default_factory=threading.Lock, repr=False, compare=False)
    _idle: threading.Event = field(default_factory=threading.Event, repr=False, compare=False)  # 清除＝正在關閉
    _fd_users: int = field(default=0, repr=False, compare=False)
    _retired: bool = field(default=False, repr=False, compare=False)   # 已確認結束，不再給出 fd
    _attached: int = field(default=0, repr=False, compare=False)
    _unattended_since: float = field(default_factory=time.monotonic, repr=False, compare=False)

    def __post_init__(self) -> None:
        self._idle.set()

    # --- 存活 ---

    def alive(self) -> bool:
        """作業系統是否還沒回報這個程序結束。不等待。

        留著輸出沒被讀走的程序會停在結束途中，這時仍回 True；讀掉之後才會回報。
        """
        with self._state_lock:
            return self._alive_locked()

    def _alive_locked(self) -> bool:
        if self.pty.terminated:   # 回收過的 pid 可能已經是別人的，不能再查
            return False
        ended, status = _poll_exit(self.pty.pid)
        if ended:
            self.pty.terminated = True
            self.pty.status = status
            if status is not None and os.WIFEXITED(status):
                self.pty.exitstatus = os.WEXITSTATUS(status)
            elif status is not None:
                self.pty.signalstatus = os.WTERMSIG(status)
        return not ended

    def signal(self, sig: int) -> None:
        """送訊號；與最後一次存活檢查在同一把鎖內，不會送給已回收、被重用的 pid。"""
        with self._state_lock:
            if self._alive_locked():
                with contextlib.suppress(OSError):
                    os.kill(self.pty.pid, sig)

    # --- 終端機 fd 的使用與關閉 ---

    @contextlib.contextmanager
    def using_fd(self) -> Iterator[int | None]:
        """使用終端機 fd 的期間包在裡面；已關或將關給 None。最後一個離開的人負責關。"""
        with self._state_lock:
            fd = None if self._retired else self.pty.fd
            if fd is not None:
                self._fd_users += 1
        if fd is None:
            yield None
            return
        try:
            yield fd
        finally:
            with self._state_lock:
                self._fd_users -= 1
                is_last = self._retired and self._fd_users == 0
            if is_last:
                self._close_terminal()

    def retire_fd(self) -> None:
        """程序確認結束後呼叫一次：不再給出 fd；沒有人在用就當場關。"""
        with self._state_lock:
            self._retired = True
            is_unused = self._fd_users == 0
        if is_unused:
            self._close_terminal()

    def _close_terminal(self) -> None:
        try:
            self.pty.close()   # terminated 已是 True，不會再查存活或送訊號
        except Exception as e:
            logger.debug("close terminal of %s failed: %s", self.session_id, e)

    # --- 讀寫 ---

    @contextlib.contextmanager
    def reading(self, timeout: float) -> Iterator[bool]:
        """取得讀取權；時限內拿不到給 False。"""
        is_mine = self._read_right.acquire(timeout=timeout)
        try:
            yield is_mine
        finally:
            if is_mine:
                self._read_right.release()

    def read_available(self, size: int, timeout: float) -> bytes:
        """最多等 timeout 秒，讀一段現有輸出；沒有、結尾或已關都回 b""。呼叫前要先取得讀取權。"""
        deadline = time.monotonic() + timeout
        with self.using_fd() as fd:
            while fd is not None:
                left = max(0.0, deadline - time.monotonic())
                try:
                    if not select.select([fd], [], [], left)[0]:
                        break
                    return os.read(fd, size)
                except BlockingIOError:
                    if left == 0:   # 輸出在 select 之後被程序清掉了
                        break
                except (OSError, ValueError):
                    break
        return b""

    def read_for_viewer(self, size: int, timeout: float) -> bytes:
        """給 WebSocket 迴圈讀。沒讀到就把時間等掉才返回，否則那個迴圈會變成空轉。"""
        deadline = time.monotonic() + min(timeout, _READ_HOLD_SECONDS)

        def left() -> float:
            return max(0.0, deadline - time.monotonic())

        if self._idle.is_set():
            with self.reading(left()) as is_mine:
                # 拿到之後再看一次：等待期間可能開始關閉了，要立刻讓出來
                if is_mine and self._idle.is_set():
                    data = self.read_available(size, left())
                    if data:
                        return data
        while left() > 0 and self.alive():
            time.sleep(min(_TRACKED_POLL_SECONDS, left()))
        return b""

    def write_all(self, data: bytes) -> None:
        """寫到完、程序結束或出錯為止；對方讀得慢時分段續寫，不丟輸入。"""
        with self.using_fd() as fd:
            if fd is None:
                return
            with self._write_turn, contextlib.suppress(OSError, ValueError):
                rest = memoryview(data)
                while rest:
                    try:
                        rest = rest[os.write(fd, rest):]
                    except BlockingIOError:
                        pass
                    if rest:
                        if not self.alive():
                            return
                        select.select([], [fd], [], _WRITE_WAIT_SECONDS)

    # --- 有沒有人在看 ---

    @contextlib.contextmanager
    def attached(self) -> Iterator[None]:
        with self._state_lock:
            self._attached += 1
        try:
            yield
        finally:
            with self._state_lock:
                self._attached -= 1
                self._unattended_since = time.monotonic()

    def discard_once(self) -> bool:
        """沒人看就讀掉一段、丟棄；回 True＝可能還有。呼叫前要先取得讀取權。

        「確認沒人看」與「讀」在同一把鎖內：分開的話，中間剛好有人掛上，掛上後的重畫會被丟掉。
        主控端是非阻塞的，所以不會在短鎖裡等待。
        """
        with self._state_lock:
            if self._retired or self._attached or not self._idle.is_set():
                return False
            if time.monotonic() - self._unattended_since <= _UNATTENDED_SECONDS:
                return False
            try:
                return bool(os.read(self.pty.fd, _READ_CHUNK))
            except OSError:
                return False

    # --- 關閉 ---

    def begin_close(self) -> bool:
        """標記正在關閉。已有別人在關、或已經關完 → False。"""
        with self._state_lock:
            if self._retired or not self._idle.is_set():
                return False
            self._idle.clear()
            return True

    def end_close(self) -> None:
        self._idle.set()

    def end_process(self, steps: tuple[tuple[int, float], ...]) -> bool:
        """依序送訊號並等它結束；True＝已確認結束。拿不到讀取權就什麼都不做。"""
        with self.reading(_READ_RIGHT_WAIT_SECONDS) as is_mine:
            if not is_mine:
                return not self.alive()
            for sig, limit in steps:
                self.signal(sig)
                deadline = time.monotonic() + limit
                while self.alive() and time.monotonic() < deadline:
                    self._drain()
                    time.sleep(_TRACKED_POLL_SECONDS)
                if not self.alive():
                    return True
        return False

    def _drain(self) -> None:
        """關閉時把輸出讀掉：不讀的話程序會卡在輸出，連 SIGKILL 都結束不了（實測）。"""
        until = time.monotonic() + _DRAIN_SLICE_SECONDS
        while time.monotonic() < until and self.read_available(_READ_CHUNK, 0):
            pass


@dataclass
class PtyBridge:
    sessions: dict[str, Session] = field(default_factory=dict)
    _lock: threading.Lock = field(default_factory=threading.Lock)
    on_close: "Callable[[Session], None] | None" = None
    _is_shut_down: bool = False                                # close_all 之後建立的 tracked 由建立者自己關
    _unreaped: list[int] = field(default_factory=list)         # 初始化失敗、還沒回收完的 pid

    def create_session(
        self,
        command: list[str],
        cwd: str,
        env_overrides: dict[str, str],
        project_path: str = "",
        account: str = "",
        session_id: str | None = None,
        env_remove: list[str] | None = None,
        tracked: bool = False,
    ) -> Session:
        # claude 等 TUI 用 supports-color 偵測顏色：pty 的 isatty 為真，但 TERM/COLORTERM
        # 皆未設時仍判定為無色（GUI 啟動的 sidecar 不繼承 terminal 的 TERM，整個終端機會變全黑白）。
        # LANG 同理：GUI 啟動的 sidecar 無 locale，claude（直接 exec、非 login shell）在缺 UTF-8
        # locale 下多行/bracketed paste 會壞（一閃就消）；terminal session 走 $SHELL -l 會自設 locale
        # 故不受影響。先鋪 UTF-8 預設；放在 os.environ 之前，dev 從 terminal 起時的真實值仍能覆蓋。
        env = {
            "TERM": "xterm-256color",
            "COLORTERM": "truecolor",
            "LANG": "en_US.UTF-8",
            **os.environ,
            **env_overrides,
        }
        # 從最終合併 env 剔除 sidecar 自己的 auth secret 與內部協定變數，不灌進子進程
        # （claude 與使用者 terminal shell 都不該看到）。
        for _k in ("FLEDGE_TOKEN", "FLEDGE_TEST_UNAUTH", "FLEDGE_PORT"):
            env.pop(_k, None)
        # 呼叫端要求額外移除的 key（安裝 session 移除 CLAUDE_CONFIG_DIR，spec §6.2）
        for _k in (env_remove or ()):
            env.pop(_k, None)
        if tracked:
            return self._create_tracked(
                command, cwd, env, session_id or uuid.uuid4().hex, project_path, account)
        pty = PtyProcess.spawn(command, cwd=cwd, env=env)
        session_id = session_id or uuid.uuid4().hex
        session = Session(
            session_id=session_id,
            pty=pty,
            project_path=project_path,
            account=account,
        )
        with self._lock:
            self.sessions[session_id] = session
        return session

    def _create_tracked(
        self, command: list[str], cwd: str, env: dict[str, str],
        session_id: str, project_path: str, account: str,
    ) -> Session:
        """拿得到控制物件就返回（程序可能已經結束）；拿不到才拋錯，而且不留下子程序。"""
        pty = _spawn_tracked(command, cwd, env)
        if pty.init_error is not None:
            self._discard_incomplete(pty)
            raise pty.init_error
        session = Session(
            session_id=session_id, pty=pty, project_path=project_path, account=account, tracked=True)
        with self._lock:
            # 晚於 close_all 也照常登記：關不掉時才不會失聯
            self.sessions[session_id] = session
            is_late = self._is_shut_down
        if is_late:
            # close_all 的清單裡沒有它，不會有別人來關。不先送 SIGHUP 等它：sidecar 正在結束，
            # 等待期間可能先消失，不理 SIGHUP 的程序就變成孤兒；剛建立的也沒有東西要保存
            self._close_tracked(session, (_TRACKED_KILL_STEP,))
        return session

    def _discard_incomplete(self, pty: _TrackedPty) -> None:
        """控制物件沒建完整：關終端機、強制結束、回收；時限內收不掉的記下來之後再試。"""
        try:
            pty.release_master()
        except OSError as e:
            logger.debug("release pty of %s failed: %s", pty.pid, e)
        with contextlib.suppress(OSError):
            os.kill(pty.pid, signal.SIGKILL)   # 還沒有人回收過它，pid 一定還是它的
        deadline = time.monotonic() + _INIT_REAP_SECONDS
        while not _poll_exit(pty.pid)[0]:
            if time.monotonic() >= deadline:
                with self._lock:
                    self._unreaped.append(pty.pid)
                return
            time.sleep(_TRACKED_POLL_SECONDS)

    def reap_pending(self) -> None:
        """再試一次回收初始化失敗時留下的子程序。不等待、不拋例外。"""
        with self._lock:   # 查與移出要在同一把鎖內：分開的話，另一個執行緒會去收剛被重用的 pid
            self._unreaped = [pid for pid in self._unreaped if not _poll_exit(pid)[0]]

    def attach(self, session_id: str) -> AbstractContextManager[None]:
        """有人在看的期間包在裡面，可以同時多個。只對 tracked 有作用。

        不能改用「最近有沒有人讀」判斷：掛著但被 flow control 暫停的分頁長時間不讀，輸出不能丟。
        """
        session = self._get(session_id)
        if session is None or not session.tracked:
            return contextlib.nullcontext()
        return session.attached()

    def drain_unattended(self) -> None:
        """把沒人看的 tracked session 的輸出讀掉、丟棄。不等待、不拋例外。

        沒人讀的話，程序會卡在輸出，結束了也查不出來。這裡只排空，不查存活、不關 session。
        """
        with self._lock:
            sessions = [s for s in self.sessions.values() if s.tracked]
        for session in sessions:
            with session.reading(0) as is_mine:
                until = time.monotonic() + _DRAIN_SLICE_SECONDS
                while is_mine and time.monotonic() < until and session.discard_once():
                    pass

    def _get(self, session_id: str) -> Session | None:
        with self._lock:
            return self.sessions.get(session_id)

    def has_session(self, session_id: str) -> bool:
        with self._lock:
            return session_id in self.sessions

    def live_ids(self) -> set[str]:
        with self._lock:
            return set(self.sessions)

    def write(self, session_id: str, data: bytes) -> None:
        session = self._get(session_id)
        if session is None:
            return
        if session.tracked:
            session.write_all(data)
            return
        try:
            session.pty.write(data)
        except (OSError, EOFError):
            pass

    def read_nonblocking(
        self, session_id: str, size: int = 65536, poll_timeout: float = 0.2
    ) -> bytes:
        """讀取現有輸出：先用 select 等最多 poll_timeout 秒。

        回 b"" 可能是「暫無資料」或「已結束」——呼叫端須另以 is_alive() 區分。
        select 的時間上限讓跑在 executor thread 的此呼叫能定期返回被回收，
        避免 blocking read 卡死 thread（Py3.14 asyncio executor 關閉時 join 等待）。
        """
        session = self._get(session_id)
        if session is None:
            return b""
        if session.tracked:
            return session.read_for_viewer(size, poll_timeout)
        try:
            rlist, _, _ = select.select([session.pty.fd], [], [], poll_timeout)
            if not rlist:
                return b""
            return session.pty.read(size)
        except (EOFError, OSError):
            return b""

    def setwinsize(self, session_id: str, rows: int, cols: int) -> None:
        session = self._get(session_id)
        if session is None:
            return
        if session.tracked:
            with session.using_fd() as fd, contextlib.suppress(OSError, ValueError):
                if fd is not None:
                    session.pty.setwinsize(rows, cols)
            return
        try:
            session.pty.setwinsize(rows, cols)
        except (OSError, ValueError):
            pass

    def is_alive(self, session_id: str) -> bool:
        session = self._get(session_id)
        if session is None:
            return False
        if session.tracked:
            return session.alive()
        try:
            return session.pty.isalive()
        except (OSError, ValueError):
            return False

    def close_session(self, session_id: str) -> bool:
        """True＝已不在（含本來就沒有）；False＝還沒確認結束，保留原狀、可以再關。"""
        with self._lock:
            session = self.sessions.get(session_id)
            if session is None or not session.tracked:   # tracked 要確認結束才移出
                session = self.sessions.pop(session_id, None)
        if session is None:
            return True
        if session.tracked:
            return self._close_tracked(session)
        try:
            # close() 關閉 PTY master fd 並終止子進程；只用 terminate() 不關 fd，
            # 會每 session 洩漏一個 fd 直到 EMFILE（Codex 對抗式審查 HIGH）。
            session.pty.close(force=True)
        except Exception as e:
            # 清理階段 best-effort：進程可能已自行結束，記錄但不中斷關閉流程
            logger.debug("close session %s failed: %s", session_id, e)
            if self._restore_if_alive(session_id, session):
                # 進程還在跑、handle 已放回 → 這次不算關成功，usage span 留到真正關掉那次
                # 才收尾。提前呼叫 on_close 會寫下 close 事件（`load_sessions` 讓它蓋過
                # live_session_ids），使這個仍在跑的 session 之後的用量歸屬不到帳號，
                # 且 `_opened_session_ids` 一旦 discard，真正關閉時也不會再補（Codex R3 Medium）。
                return False
        if self.on_close is not None:
            try:
                self.on_close(session)
            except Exception as e:  # callback 不得阻斷關閉
                logger.debug("on_close callback failed for %s: %s", session_id, e)
        return True

    def _close_tracked(
        self, session: Session, steps: tuple[tuple[int, float], ...] = _TRACKED_CLOSE_STEPS,
    ) -> bool:
        """先確認程序結束，才移出登記、關終端機、收尾一次；沒確認結束就保持原狀。"""
        if not session.begin_close():
            return not session.alive()   # 別人正在關（或已關完）：回目前結果
        try:
            # 已經結束的不必等讀取權：WebSocket 收尾會在事件迴圈裡呼叫這裡
            if session.alive() and not session.end_process(steps):
                return False
            with self._lock:
                if self.sessions.get(session.session_id) is session:
                    del self.sessions[session.session_id]
            session.retire_fd()
            if self.on_close is not None:
                try:
                    self.on_close(session)
                except Exception as e:   # callback 不得阻斷關閉
                    logger.debug("on_close callback failed for %s: %s", session.session_id, e)
            return True
        finally:
            session.end_close()

    def _restore_if_alive(self, session_id: str, session: Session) -> bool:
        """close 失敗後決定 handle 去留（Codex 票 24 R2 Medium）。

        close_session 是先 pop 再 close，失敗就丟掉 handle 的話，仍在跑的子進程會就此失聯——
        重複 DELETE、close_all() 都再也找不到它。但 close 失敗最常見的原因正是「進程已自行
        結束」，那種情況把 handle 放回去只會讓 live_ids() 多報一個活 session，所以要分開判斷。
        問不出存活狀態時一律當已死：留一個狀態不明的 handle 只會讓 registry 失真。

        還活著的先放回、再於寬限期內輪詢（票 10）：已送出 SIGKILL 的進程多半只是還沒收尾完。
        順序不能反過來——等待時 handle 若不在 registry，app 關閉的 close_all() 找不到它，
        等完才放回就沒人收（Codex 票 10 R1）。期間結束了，只在 registry 裡仍是這個 handle 時
        才取回；已被 close_all()／另一次 close 拿走，span 由那邊收尾。

        回傳 True＝handle 仍留在 registry 或已由別處接手——呼叫端據此不收尾 usage span。
        """
        if not self._probe_alive(session_id, session):
            return False
        with self._lock:
            # setdefault：同 id 若已被新 session 佔用，不拿舊 handle 覆蓋它
            self.sessions.setdefault(session_id, session)
        deadline = time.monotonic() + _CLOSE_GRACE_SECONDS
        while time.monotonic() < deadline:
            time.sleep(_CLOSE_POLL_SECONDS)
            if not self._probe_alive(session_id, session):
                with self._lock:
                    if self.sessions.get(session_id) is not session:
                        return True
                    del self.sessions[session_id]
                return False
        return True

    @staticmethod
    def _probe_alive(session_id: str, session: Session) -> bool:
        try:
            return session.pty.isalive()
        except Exception as e:
            logger.debug("liveness probe failed for %s: %s", session_id, e)
            return False

    def close_all(self) -> None:
        """關閉所有 session：lock 內 snapshot + 清空，再逐一 best-effort close。
        app shutdown 時呼叫，避免 PTY 子進程（claude）orphan。
        單一 session close 失敗不阻斷其餘。
        tracked 的先一起送 SIGHUP，等其他的都關完，再合計最多 1 秒強制結束；
        取清單與「之後建立的由建立者自己關」在同一把鎖內，才不會兩邊都以為對方會處理。"""
        with self._lock:
            self._is_shut_down = True
            tracked = [s for s in self.sessions.values() if s.tracked]
            sessions = [s for s in self.sessions.values() if not s.tracked]
            self.sessions.clear()
            self.sessions.update((s.session_id, s) for s in tracked)   # 確認結束才移出
        for session in tracked:
            session.signal(signal.SIGHUP)
        for session in sessions:
            if self.on_close is not None:
                try:
                    self.on_close(session)
                except Exception as e:
                    logger.debug("on_close callback failed for %s: %s", session.session_id, e)
            try:
                session.pty.close(force=True)
            except Exception as e:
                logger.debug("close_all: session %s failed: %s", session.session_id, e)
        self._kill_all_tracked(tracked)
        self.reap_pending()

    def _kill_all_tracked(self, sessions: list[Session]) -> None:
        """同時強制結束並排空；共用一個期限，卡住的那個不拖住 app 關閉。"""
        deadline = time.monotonic() + _SHUTDOWN_TRACKED_SECONDS

        def finish(session: Session) -> None:
            # 使用者的關閉可能正跑到一半：SIGKILL 已送出，它很快會收尾，等它做完才不會收兩次
            session._idle.wait(max(0.0, deadline - time.monotonic()))
            left = max(0.0, deadline - time.monotonic())
            self._close_tracked(session, ((signal.SIGKILL, left),))

        for session in sessions:
            session.signal(signal.SIGKILL)
        threads = [threading.Thread(target=finish, args=(s,), daemon=True) for s in sessions]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(max(0.0, deadline - time.monotonic()))
