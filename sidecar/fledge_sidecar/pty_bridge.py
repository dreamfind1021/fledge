"""PTY 橋接：起子進程、雙向轉發 raw bytes。spec §4.2 §6.2。

不解析 ANSI、不解析 Claude TUI 結構，原樣轉送（spec §2.3）。
"""
from __future__ import annotations

import contextlib
import logging
import os
import queue
import select
import signal
import threading
import time
import uuid
from collections.abc import Iterator, Mapping
from contextlib import AbstractContextManager
from dataclasses import dataclass, field
from typing import Callable, NamedTuple

from ptyprocess import PtyProcess, PtyProcessError

logger = logging.getLogger(__name__)

# close() 失敗後等子進程結束的上限與探測間隔。ptyprocess 的 close(force=True) 送出 SIGKILL 後
# 只等 0.1 秒就判失敗，被強制結束的進程可能還在收尾；SIGKILL 無法攔截，多等一下它就會自己結束。
# 不等的話它會被放回 registry、usage span 不收尾，一直到 app 關閉才清（票 10）。
_CLOSE_GRACE_SECONDS = 2.0
_CLOSE_POLL_SECONDS = 0.05
# 等可寫、或寫入出錯後再試，每次最多等多久。
_WRITE_WAIT_SECONDS = 0.2
# 一般分頁每次最多寫這麼多。非阻塞只保證不等空位：整行模式沒有換行時，核心會把整筆逐字處理完才返回
# （實測 1 MB 約 20 毫秒），這段時間關分頁要等它。4 KB 約 0.1 毫秒；raw 模式一次本來就只收 1 KB 左右。
_WRITE_CHUNK = 4096
# 一般分頁讀到結尾或出錯時歇一下：這時等待會立刻返回，不歇的話讀取迴圈會空轉。
_IDLE_SECONDS = 0.05

# ---- 以下只用在調度建立的 session（tracked）----
# 關閉的步驟：先請它自己結束，不聽再強制。
_TRACKED_KILL_STEP = (signal.SIGKILL, 2.0)
_TRACKED_CLOSE_STEPS = ((signal.SIGHUP, 1.5), _TRACKED_KILL_STEP)
_TRACKED_POLL_SECONDS = 0.02
# 每次讀最多拿著讀取權多久；關閉流程等讀取權的時間要比它長，才等得到目前的讀取者放手。
_READ_HOLD_SECONDS = 0.2
_READ_RIGHT_WAIT_SECONDS = 0.5
# 每輪排空的上限：程序不停輸出時也要能回去查存活、看期限。
_DRAIN_SLICE_SECONDS = 0.02
_READ_CHUNK = 65536
# app 關閉時 tracked 合計最多 1 秒；少的 0.1 秒留給執行緒啟動與返回。
_SHUTDOWN_TRACKED_SECONDS = 0.9
_CREATE_FAILED_REAP_SECONDS = 2.0
# 沒有人掛著超過這麼久，才可以把輸出讀掉丟棄。不能更短，兩個理由：
# ① 剛建立的分頁前端還沒接上，開頭的輸出含「貼上帶標記」等模式設定；第一次掛上不會重畫，也不會補設定。
# ② 前端斷線會自動重連（1、2、4、8、8 秒，共約 23 秒）。連回來會重畫，但不補模式設定：斷線期間丟掉的
#    輸出若含模式設定，就補不回來。超過之後前端把分頁標成結束，重新掛上時會補「貼上帶標記」再重畫。
_UNATTENDED_SECONDS = 60.0


def _wait_ready(fd: int, for_write: bool, timeout: float) -> bool:
    """等到可以讀（寫）；True 只表示值得試一次，編號可能已經換人，呼叫端要在鎖內重看退休旗標。"""
    try:
        try:
            return any(select.select([] if for_write else [fd], [fd] if for_write else [], [], timeout))
        except ValueError:       # select 不收 1024 以上的編號
            if hasattr(select, "poll"):
                poller = select.poll()
                poller.register(fd, select.POLLOUT if for_write else select.POLLIN)
                events = poller.poll(timeout * 1000)     # 毫秒
                if not any(event & select.POLLNVAL for _, event in events):
                    return bool(events)
    except OSError:              # 剛被關掉，或 poll 暫時要不到資源
        pass
    time.sleep(_IDLE_SECONDS)    # 沒有辦法等：只保證會繼續，不保證速度
    return True


class _PlainIo:
    """一般分頁（不是調度建立的）終端機的讀寫，加上一條專屬的寫入執行緒。

    程式不讀輸入時，寫入會一直等；在事件迴圈裡等會卡住整個 sidecar。所以輸入只管放進佇列，由執行緒寫。

    - 不經過 ptyprocess 的 read／write：它們的緩衝物件有鎖，卡住的讀寫會讓關閉也卡住；讀到結尾
      還會讓之後的 `isalive()` 變成會等待。終端機設成非阻塞，也不能再用有緩衝的物件（沒資料會被當成結尾）。
    - 每次真正的讀寫都在 `_lock` 內、先看退休旗標。關閉之前先退休，之後沒有人再碰這個編號，
      編號給了別的分頁也不會讀錯、寫錯。鎖內不等待，但一次寫入仍要一點時間。
    - 放入輸入用另一把鎖，事件迴圈才不必和寫入搶：長輸入分很多次寫，放開鎖馬上又拿，
      Python 3.12 的鎖會讓等著的人一直搶不到（實測和一次寫完一樣久）。
    - 旗標不清除，關不掉而被放回登記的也一樣：那時終端機已經關了，編號卻還是舊的。
    - 執行緒只拿這個物件，不拿 `Session` 或程式物件，也不查存活：第一次沒關成的要靠程式物件釋放時
      再關一次，多一個人拿著會延後它；多一個人回收，送訊號時就可能撞上。
    - 佇列不設上限，理由同 `_TrackedInput`。分頁關閉時還沒寫的會丟掉。
    """

    def __init__(self, session_id: str, fd: int) -> None:
        os.set_blocking(fd, False)
        self._session_id, self._fd = session_id, fd
        self._lock = threading.Lock()
        self._is_retired = False
        self._inbox_lock = threading.Lock()
        self._inbox: queue.SimpleQueue[bytes | None] = queue.SimpleQueue()    # None＝結束記號
        self._nudge = threading.Event()      # 有新輸入或退休：不必等滿就再試
        self._only_writer = threading.Lock()     # 第一條寫入執行緒拿走，不還

    def start(self) -> None:
        threading.Thread(target=self._write_out, name=f"session-input-{self._session_id}", daemon=True).start()

    def retire(self) -> None:
        """返回之後不再有人讀寫。只等正在進行的那一次系統呼叫，不等讀寫的人離開。"""
        self._is_retired = True      # 在鎖外先設：長輸入寫到一半的，寫完這一小段就停
        with self._inbox_lock:
            self._inbox.put(None)
        self._nudge.set()
        with self._lock:
            pass

    def put(self, data: bytes) -> None:
        with self._inbox_lock:       # 和退休互斥：結束記號後面不能再有東西
            if not self._is_retired:
                self._inbox.put(data)
                self._nudge.set()

    def read(self, size: int, timeout: float) -> bytes:
        if not self._is_retired and not _wait_ready(self._fd, False, timeout):
            return b""
        data = b""
        with self._lock:
            if not self._is_retired:
                try:
                    data = os.read(self._fd, size)
                except BlockingIOError:      # 說可讀之後，程式把輸出清掉了
                    return b""
                except OSError:
                    pass
        if not data:
            time.sleep(_IDLE_SECONDS)
        return data

    def _write_out(self) -> None:
        # 「開不起來」可能是開成之後才出錯，重試就多一條；兩條一起寫，順序會亂
        if not self._only_writer.acquire(blocking=False):
            return
        while (data := self._inbox.get()) is not None and not self._is_retired:
            try:
                self._write(data)
            except Exception:    # 執行緒一停，後面的輸入就沒有人寫。這一筆不重送，可能已經寫了一部分
                logger.exception("session %s 的輸入沒有寫進去", self._session_id)
            del data             # 等下一筆的時候不要還留著這一筆

    def _write(self, data: bytes) -> None:
        """寫到完或退休為止。出錯也留著再試：程式可能只是暫時關掉自己的終端機。"""
        rest = memoryview(data)
        while rest:
            with self._lock:
                self._nudge.clear()      # 要在看旗標與試著寫之前：之後才來的一定叫得醒
                if self._is_retired:
                    return
                try:
                    rest = rest[os.write(self._fd, rest[:_WRITE_CHUNK]):]
                    continue
                except BlockingIOError:
                    is_full = True
                except OSError:
                    is_full = False
            if is_full:
                _wait_ready(self._fd, True, _WRITE_WAIT_SECONDS)
            else:
                self._nudge.wait(_WRITE_WAIT_SECONDS)


class _WriterOpener:
    """替一般分頁開寫入執行緒的常駐執行緒，整個程序一條。

    開執行緒可能要等，也可能失敗。放在建立分頁的請求裡，會拖長關閉 app 的時間、讓關閉的清單少一頁，
    或占住請求的名額；放在這裡，建立分頁就沒有新的步驟要等或會失敗。
    它卡住或停掉時，只有還沒開好的分頁打不了字（輸入先排著），已經開好的不受影響。
    """

    def __init__(self) -> None:
        self._queue: queue.SimpleQueue[_PlainIo] = queue.SimpleQueue()
        threading.Thread(target=self._run, name="plain-writer-opener", daemon=True).start()

    def open(self, io: _PlainIo) -> None:
        self._queue.put(io)

    def _run(self) -> None:
        waiting: list[_PlainIo] = []      # 還沒開成的。每輪全部試一次，一直失敗的不會擋住別的
        while True:
            try:
                with contextlib.suppress(queue.Empty):
                    waiting.append(self._queue.get(timeout=_WRITE_WAIT_SECONDS if waiting else None))
                waiting = [io for io in waiting if not self._is_settled(io)]
            except Exception:      # 這條一停，之後新開的分頁全都打不了字
                logger.exception("代開寫入執行緒時出錯，稍後再試")
                time.sleep(_WRITE_WAIT_SECONDS)

    @staticmethod
    def _is_settled(io: _PlainIo) -> bool:
        """開好了，或分頁已經退休、不必開。"""
        if io._is_retired:
            return True
        try:
            io.start()
            return True
        except Exception as e:
            logger.warning("session %s 的寫入執行緒開不起來，稍後再試：%s", io._session_id, e)
            return False


# 載入時就開：那時還沒有分頁，也還沒開始收請求。開不起來就讓 sidecar 起不來，之後也不會有執行緒可用
_writer_opener = _WriterOpener()


class _TrackedPty(PtyProcess):
    """調度子程序的 pid 與終端機主控端；fork 之後立刻交給 `control`，之後哪一步出錯都有人管得到。

    不呼叫父類別的 __init__：它會另建檔案物件搶著擁有 fd，出錯時分不清誰該關，多關一次就可能
    關到別的分頁剛拿到的同一個編號。所以父類別的 read／write／isalive／terminate 都不能用。
    """

    control: "_TrackedControl"   # 由每次建立各自的子類別提供，並行建立才不會拿錯
    terminated = False           # 用類別預設值：交接當下收拾要用的欄位就都有值
    status = exitstatus = signalstatus = None

    def __init__(self, pid: int, fd: int) -> None:
        self.pid, self.fd, self.closed = pid, fd, False
        self.control.pty = self   # 立刻交接；之前出錯的話，子程序沒有人管
        if self.control.is_doomed:       # 先交接再看：doom() 是先設記號再看有沒有程式，至少有一邊看得到對方
            self.control.signal(signal.SIGKILL)

    def close(self, force: bool = True) -> None:
        """關主控端，恰好一次；不等待、不送訊號、不回收。"""
        if not self.closed:
            fd, self.fd, self.closed = self.fd, -1, True   # 先記下已關：寧可漏關，也不能關兩次
            os.close(fd)


class ResizeFailed(Exception):
    """調度分頁的終端機大小改不了。"""


class _TrackedControl:
    """調度 session 的回收、讀寫與關閉都由這裡統一管。在開子程序之前就建好。

    - `_state_lock`：短鎖，裡面不得有任何等待（事件迴圈也會拿）。
    - `_read_right`：讀取權，同一時間只有一個讀取者。
    - `_write_turn`：一次寫入分成好幾段時，不讓兩次寫入交錯。
    - `_idle`：清除＝有人握著關閉權。
    - `_size_lock`：改大小與大小版本。葉節點，排在所有鎖的最後：先取得 fd 才拿它，握著時不得再取任何鎖，
      也不得等待；拿它的人不得握著 `_state_lock`（放開 fd 時要拿那一把）。
    """

    def __init__(self) -> None:
        self.pty: _TrackedPty | None = None   # fork 之後才有
        self.is_doomed = False                # 一開出來就要結束；只會從 False 變 True
        self._state_lock = threading.Lock()
        self._read_right = threading.Lock()
        self._write_turn = threading.Lock()
        self._idle = threading.Event()
        self._idle.set()
        self._fd_users = 0
        self._retired = False                 # 不再給出 fd，最後一個離開的人關
        self._is_terminal_closed = False
        self._attached = 0
        self._unattended_since = time.monotonic()
        self._size_lock = threading.Lock()
        self._size_version = 0                # 每次真的改了大小就加一

    # --- 存活 ---

    def alive(self) -> bool:
        with self._state_lock:
            return self._alive_locked()

    def _alive_locked(self) -> bool:
        pty = self.pty
        if pty.terminated:   # 回收過的 pid 可能已經是別人的，不能再查
            return False
        try:
            done, status = os.waitpid(pty.pid, os.WNOHANG)
        except ChildProcessError:   # 別處已經回收，一樣是結束
            pty.terminated = True
            return False
        except OSError as e:        # 問不出來不能當成結束，否則還在跑的會沒人管
            logger.debug("waitpid %s failed: %s", pty.pid, e)
            return True
        if done == 0 or not (os.WIFEXITED(status) or os.WIFSIGNALED(status)):
            return True
        pty.status = status
        if os.WIFEXITED(status):
            pty.exitstatus = os.WEXITSTATUS(status)
        else:
            pty.signalstatus = os.WTERMSIG(status)
        pty.terminated = True
        return False

    def signal(self, sig: int) -> None:
        """送訊號；與最後一次存活檢查在同一把鎖內，不會送給已回收、被重用的 pid。"""
        with self._state_lock:
            if self._alive_locked():
                with contextlib.suppress(OSError):
                    os.kill(self.pty.pid, sig)

    def doom(self) -> None:
        """app 正在關閉、這個還在建立：已經開出來的立刻強制結束，還沒的一開出來就結束。不等待。

        只送訊號、不收尾，也不拿關閉權：收尾由建立它的那條執行緒做，才不會收兩次。
        不先請它自己結束：剛建立的沒有東西要保存，sidecar 又隨時會先結束。
        """
        self.is_doomed = True
        if self.pty is not None:
            self.signal(signal.SIGKILL)

    # --- 終端機 fd 的使用與關閉 ---

    def _is_open_locked(self) -> bool:
        return self._idle.is_set() and not self._retired

    @contextlib.contextmanager
    def using_fd(self) -> Iterator[int | None]:
        with self._state_lock:
            fd = self.pty.fd if self._is_open_locked() else None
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
        """握著關閉權的人與補收呼叫，可以重複：不再給出 fd；沒有人在用就當場關。"""
        with self._state_lock:
            self._retired = True
            is_unused = self._fd_users == 0
        if is_unused:
            self._close_terminal()

    def _close_terminal(self) -> None:
        with self._state_lock:   # 補收會重複呼叫；兩個人同時關，後一個會關到別人剛拿到的編號
            is_mine, self._is_terminal_closed = not self._is_terminal_closed, True
        if not is_mine:
            return
        try:
            self.pty.close()
        except OSError as e:
            logger.debug("close terminal of %s failed: %s", self.pty.pid, e)

    def resize(self, rows: int, cols: int, if_version: int | None) -> int:
        """改大小，回目前的版本。有給 `if_version` 就只在版本沒變時才改；已關或正在關閉就略過，
        底層改不了才拋 `ResizeFailed`：當成成功的話，呼叫的人不會再試。

        比版本、不比大小：較新的那次可能剛好改成同樣的大小。比完到改完在同一把鎖內，中間才插不進較新的。"""
        with self.using_fd() as fd, self._size_lock:
            if fd is not None and if_version in (None, self._size_version):
                try:
                    self.pty.setwinsize(rows, cols)
                except (OSError, ValueError) as e:
                    raise ResizeFailed(str(e)) from e
                self._size_version += 1
            return self._size_version

    # --- 讀寫 ---

    @contextlib.contextmanager
    def reading(self, timeout: float) -> Iterator[bool]:
        is_mine = self._read_right.acquire(timeout=timeout)
        try:
            yield is_mine
        finally:
            if is_mine:
                self._read_right.release()

    def _read_now(self) -> bytes:
        """不等待地讀一段；沒有就回 b""。只給握著關閉權或 `_state_lock` 的人用：fd 不會在途中被關。"""
        try:
            return os.read(self.pty.fd, _READ_CHUNK)
        except OSError:
            return b""

    def _read_available(self, size: int, timeout: float) -> bytes:
        """最多等 timeout 秒，讀一段現有輸出；沒有、結尾或不給用都回 b""。呼叫前要先取得讀取權。"""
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

        with self.reading(left()) as is_mine:
            data = self._read_available(size, left()) if is_mine else b""
        while not data and left() > 0 and self.alive():
            time.sleep(min(_TRACKED_POLL_SECONDS, left()))
        return data

    def write_all(self, data: bytes) -> None:
        """寫到完、程序結束、終端機退休或出錯為止；對方讀得慢時分段續寫，不丟輸入。"""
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
                        with self._state_lock:   # 只看退休：一般關閉中，已經進來的寫入要照常寫完
                            if self._retired or not self._alive_locked():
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
            unattended = time.monotonic() - self._unattended_since
            if self._attached or not self._is_open_locked() or unattended <= _UNATTENDED_SECONDS:
                return False
            return bool(self._read_now())

    # --- 關閉 ---

    def claim_close(self) -> bool:
        """取得關閉權。已有別人握著、或已經收尾 → False。"""
        with self._state_lock:
            is_mine = self._is_open_locked()
            if is_mine:
                self._idle.clear()
            return is_mine

    def release_if_alive(self) -> bool:
        """程序還在才放開關閉權；已結束回 False、繼續握著，由呼叫的人收尾。

        查存活與放開在同一把鎖內：分開的話，中間程序結束又被別人回收，就沒有人收尾了。
        """
        with self._state_lock:
            is_alive = self._alive_locked()
            if is_alive:
                self._idle.set()
            return is_alive

    def end_process(self, steps: tuple[tuple[int, float], ...]) -> None:
        """依序送訊號並等它結束。拿不到讀取權就什麼都不做。要先取得關閉權。"""
        with self.reading(_READ_RIGHT_WAIT_SECONDS) as is_mine:
            if not is_mine:
                return
            for sig, limit in steps:
                self.signal(sig)
                deadline = time.monotonic() + limit
                while self.alive() and time.monotonic() < deadline:
                    # 把輸出讀掉：不讀的話程序會卡在輸出，連 SIGKILL 都結束不了（實測）
                    until = time.monotonic() + _DRAIN_SLICE_SECONDS
                    while time.monotonic() < until and self._read_now():
                        pass
                    time.sleep(_TRACKED_POLL_SECONDS)


def _spawn_tracked(control: _TrackedControl, command: list[str], cwd: str, env: dict[str, str]) -> None:
    """建立子程序，放進 `control.pty`。拿得到控制物件就算成功（中斷除外）。"""
    owned = type("_OwnedPty", (_TrackedPty,), {"control": control})
    parent = os.getpid()
    try:
        owned.spawn(command, cwd=cwd, env=env)
    except BaseException as e:
        if os.getpid() != parent:
            # 這裡是 fork 出來的子程序，exec 之前就出錯（cwd 進不去、參數含 NUL）。讓它往外拋會變成
            # 一個繼續跑的 sidecar 分身，父程序也永遠等不到它。鎖的狀態不可信，除了結束什麼都不做。
            os._exit(1)
        if control.pty is None or not isinstance(e, Exception):
            raise
        # 程序已經開過、也管得到，就是建立成功；拋錯會讓呼叫端以為可以重試，同一份工作開兩次。
        # 只記類別與錯誤碼，訊息裡會有路徑。這裡看得到的是 exec 失敗；cwd 進不去是子程序
        # 自己結束的，父程序收不到錯誤，不會有任何紀錄。
        logger.warning("spawn 在取得控制物件之後出錯，照常登記：%s errno=%s",
                       type(e).__name__, getattr(e, "errno", None))


class Moment(NamedTuple):
    """某個當下。兩種時鐘都記：牆上時間會被校時改動，單調時間在電腦睡眠時可能停住。"""
    wall: float
    mono: float


def moment() -> Moment:
    return Moment(time.time(), time.monotonic())


def child_env(overrides: Mapping[str, str]) -> dict[str, str]:
    """從這裡開出去的程式拿到的環境變數。"""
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
        **overrides,
    }
    # 從最終合併 env 剔除 sidecar 自己的 auth secret 與內部協定變數，不灌進子進程
    # （claude 與使用者 terminal shell 都不該看到）。
    for _k in ("FLEDGE_TOKEN", "FLEDGE_TEST_UNAUTH", "FLEDGE_PORT"):
        env.pop(_k, None)
    return env


@dataclass
class Session:
    """一個終端機 session。三個方法只給 tracked 用。`_control` 只有 tracked 有，`_io` 只有其他的有。"""

    session_id: str
    pty: PtyProcess
    project_path: str = ""
    account: str = ""
    tracked: bool = False
    created_at: Moment = field(default_factory=moment, compare=False)
    _control: _TrackedControl | None = field(default=None, repr=False, compare=False)
    _io: _PlainIo | None = field(default=None, repr=False, compare=False)

    @property
    def pid(self) -> int:
        return self.pty.pid

    def alive(self) -> bool:
        """作業系統是否還沒回報這個程序結束。不等待。

        留著輸出沒被讀走的程序會停在結束途中，這時仍回 True；讀掉之後才會回報。
        """
        return self._control.alive()

    def using_fd(self) -> AbstractContextManager[int | None]:
        """使用終端機 fd 的期間包在裡面；已關或正在關閉給 None。最後一個離開的人負責關。"""
        return self._control.using_fd()

    def reading(self, timeout: float) -> AbstractContextManager[bool]:
        """取得讀取權；時限內拿不到給 False。"""
        return self._control.reading(timeout)


@dataclass
class PtyBridge:
    sessions: dict[str, Session] = field(default_factory=dict)
    _lock: threading.Lock = field(default_factory=threading.Lock)
    on_close: "Callable[[Session], None] | None" = None
    _is_shut_down: bool = False                                # close_all 之後不再開新的 tracked
    _creating: list[_TrackedControl] = field(default_factory=list)   # 正在建立、還沒登記完的 tracked
    _unreaped: list[_TrackedControl] = field(default_factory=list)   # 建立失敗、還沒回收完的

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
        env = child_env(env_overrides)
        # 呼叫端要求額外移除的 key（安裝 session 移除 CLAUDE_CONFIG_DIR，spec §6.2）
        for _k in (env_remove or ()):
            env.pop(_k, None)
        if tracked:
            return self._create_tracked(
                command, cwd, env, session_id or uuid.uuid4().hex, project_path, account)
        session_id = session_id or uuid.uuid4().hex
        pty = PtyProcess.spawn(command, cwd=cwd, env=env)
        try:
            io = _PlainIo(session_id, pty.fd)
        except BaseException:        # 還沒登記，沒有別人會收
            try:
                pty.close(force=True)
            except Exception:
                logger.exception("session %s 建立失敗後沒有收乾淨", session_id)
            raise
        session = Session(
            session_id=session_id,
            pty=pty,
            project_path=project_path,
            account=account,
            _io=io,
        )
        self._register(session)
        _writer_opener.open(io)
        return session

    def _register(self, session: Session) -> bool:
        """登記；回傳 app 是否已經開始關閉。

        同一個 id 蓋掉還活著的一般分頁時（正常不會，id 都是新產生的）讓它退休：沒有人會來關它了，
        程式物件釋放時編號會空出來，不能還有人在寫。
        """
        with self._lock:
            replaced = self.sessions.get(session.session_id)
            self.sessions[session.session_id] = session
            is_shut_down = self._is_shut_down
        if replaced is not None and replaced._io is not None:
            replaced._io.retire()
        return is_shut_down

    def _create_tracked(
        self, command: list[str], cwd: str, env: dict[str, str],
        session_id: str, project_path: str, account: str,
    ) -> Session:
        """拿得到控制物件就返回（程序可能已經結束）；拿不到才拋錯，而且不留下子程序。

        app 已經開始關閉就不開程式。開到一半才開始關閉的，在 `_creating` 裡，`close_all` 會要它結束。
        """
        control = _TrackedControl()
        with self._lock:         # 檢查與放進名單要在同一次：不是在這裡被擋下，就是 close_all 看得到它
            if self._is_shut_down:
                raise RuntimeError("bridge is shut down")
            self._creating.append(control)
        try:
            _spawn_tracked(control, command, cwd, env)
            # 只有一個讀取者也不夠：select 說可讀之後，程序仍可以把輸出清掉（tcflush），
            # 阻塞的 read 會就此卡住，關閉流程走不到 SIGKILL。
            os.set_blocking(control.pty.fd, False)
            session = Session(session_id=session_id, pty=control.pty, project_path=project_path,
                              account=account, tracked=True, _control=control)
            control._unattended_since = time.monotonic()   # 建立得慢也不能先用掉前端掛上的時間
            # 晚於 close_all 也照常登記：關不掉時才不會失聯
            if self._register(session):
                # close_all 只替它送過強制結束，收尾要自己做。不先送 SIGHUP 等它：sidecar 正在結束，
                # 等待期間可能先消失，不理 SIGHUP 的程序就變成孤兒；剛建立的也沒有東西要保存
                self._close_tracked(session, (_TRACKED_KILL_STEP,))
        except BaseException:
            if control.pty is not None:
                self._discard(session_id, control)
            raise
        finally:
            with self._lock:
                self._creating.remove(control)
        return session

    def _discard(self, session_id: str, control: _TrackedControl) -> None:
        """建立途中出錯：移出登記、關終端機、強制結束並回收；時限內收不掉的之後再試。"""
        if not control.claim_close():
            return   # 已登記而且有別人在關（或關完了）：由那邊收尾，不能兩邊都收
        control.signal(signal.SIGKILL)       # 先送：下面就出錯（例如記憶體不足）的話，再也沒有人找得到它
        with self._lock:
            self._unreaped.append(control)   # 先記下再動手，這之後再出錯也不會失聯
            session = self.sessions.get(session_id)
            if session is not None and session._control is control:
                del self.sessions[session_id]
        self.reap_pending()
        deadline = time.monotonic() + _CREATE_FAILED_REAP_SECONDS
        while control.alive() and time.monotonic() < deadline:
            time.sleep(_TRACKED_POLL_SECONDS)
        self.reap_pending()
        # 叫醒剛好拿到它的 close_all。fd 已不再給出，不會有人因此取得關閉權；還沒收完的留在清單
        control._idle.set()

    def reap_pending(self) -> None:
        """收拾建立失敗時留下的子程序，可以重複呼叫。不等待、不拋例外。

        每次都從頭做：上次可能在關終端機或送訊號之前就出錯。終端機沒關、輸出又沒人讀的話，
        連 SIGKILL 都結束不了它。
        """
        with self._lock:
            pending = list(self._unreaped)
        for control in pending:
            control.retire_fd()
            control.signal(signal.SIGKILL)
        ended = [control for control in pending if not control.alive()]
        with self._lock:
            self._unreaped = [control for control in self._unreaped if control not in ended]

    def attach(self, session_id: str) -> AbstractContextManager[None]:
        """有人在看的期間包在裡面，可以同時多個。只對 tracked 有作用。

        不能改用「最近有沒有人讀」判斷：掛著但被 flow control 暫停的分頁長時間不讀，輸出不能丟。
        """
        session = self._get(session_id)
        if session is None or not session.tracked:
            return contextlib.nullcontext()
        return session._control.attached()

    def drain_unattended(self) -> None:
        """把沒人看的 tracked session 的輸出讀掉、丟棄。不等待、不拋例外。

        沒人讀的話，程序會卡在輸出，結束了也查不出來。這裡只排空，不查存活、不關 session。
        """
        with self._lock:
            controls = [s._control for s in self.sessions.values() if s.tracked]
        for control in controls:
            with control.reading(0) as is_mine:
                until = time.monotonic() + _DRAIN_SLICE_SECONDS
                while is_mine and time.monotonic() < until and control.discard_once():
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
        """一般分頁只放進佇列、立刻返回；tracked 會等到寫完，不能在事件迴圈裡呼叫。"""
        session = self._get(session_id)
        if session is None:
            return
        if session.tracked:
            session._control.write_all(data)
        else:
            session._io.put(data)

    def read_nonblocking(
        self, session_id: str, size: int = 65536, poll_timeout: float = 0.2
    ) -> bytes:
        """讀取現有輸出：先等最多 poll_timeout 秒。

        回 b"" 可能是「暫無資料」或「已結束」——呼叫端須另以 is_alive() 區分。
        等待的時間上限讓跑在 executor thread 的此呼叫能定期返回被回收，
        避免 blocking read 卡死 thread（Py3.14 asyncio executor 關閉時 join 等待）。
        """
        session = self._get(session_id)
        if session is None:
            return b""
        if session.tracked:
            return session._control.read_for_viewer(size, poll_timeout)
        return session._io.read(size, poll_timeout)

    def setwinsize(self, session_id: str, rows: int, cols: int, *, if_version: int | None = None) -> int | None:
        """tracked 回大小的版本，`if_version` 也只對它有用，改不了會拋 `ResizeFailed`（見 `_TrackedControl.resize`）；
        其他一律回 None、不拋錯。"""
        session = self._get(session_id)
        if session is None:
            return
        if session.tracked:
            return session._control.resize(rows, cols, if_version)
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
        except PtyProcessError as e:
            # 別的執行緒剛把它回收＝已結束；其他的（程序被暫停）還在
            return not isinstance(e.__context__, ChildProcessError)
        except (OSError, ValueError):
            return False

    @staticmethod
    def _close_plain(session: Session) -> None:
        if session._io is not None:
            session._io.retire()      # 一定在關終端機之前：關了之後編號隨時可能給別的分頁
        session.pty.close(force=True)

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
            self._close_plain(session)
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
        """先確認程序結束，才移出登記、關終端機、收尾一次；沒確認結束就保持原狀。

        回 True＝收尾已完成，或有握著關閉權的人保證會做。
        """
        control = session._control
        if not control.claim_close():
            if control.alive():
                return False
            # 已經結束。還有人握著關閉權 → 他放手前會看到、負責收尾；剛好放手了 → 自己收
            if not control.claim_close():
                return True
        try:
            # 已經結束的不必等讀取權：WebSocket 收尾會在事件迴圈裡呼叫這裡
            if control.alive():
                control.end_process(steps)
        finally:
            is_ended = not control.release_if_alive()
            if is_ended:
                self._finish_tracked(session)
        return is_ended

    def _finish_tracked(self, session: Session) -> None:
        """收尾一次；要握著關閉權，而且程序已結束。"""
        with self._lock:
            if self.sessions.get(session.session_id) is session:
                del self.sessions[session.session_id]
        session._control.retire_fd()
        if self.on_close is not None:
            try:
                self.on_close(session)
            except Exception as e:   # callback 不得阻斷關閉
                logger.debug("on_close callback failed for %s: %s", session.session_id, e)
        session._control._idle.set()   # 叫醒等它收完的 close_all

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
        還在建立中的只送強制結束、不等它：sidecar 可能比建立它的那條執行緒先結束，不送就會留下來。
        取清單與「之後不再開新的調度分頁」在同一把鎖內，才不會兩邊都以為對方會處理。"""
        with self._lock:
            self._is_shut_down = True
            tracked = [s for s in self.sessions.values() if s.tracked]
            sessions = [s for s in self.sessions.values() if not s.tracked]
            self.sessions.clear()
            self.sessions.update((s.session_id, s) for s in tracked)   # 確認結束才移出
            # 剛登記完、還沒移出名單的不算：照已登記的關，先請它自己結束
            creating = [c for c in self._creating if all(c is not s._control for s in tracked)]
        for control in creating:
            control.doom()
        for session in tracked:
            session._control.signal(signal.SIGHUP)
        for session in sessions:
            if self.on_close is not None:
                try:
                    self.on_close(session)
                except Exception as e:
                    logger.debug("on_close callback failed for %s: %s", session.session_id, e)
            try:
                self._close_plain(session)
            except Exception as e:
                logger.debug("close_all: session %s failed: %s", session.session_id, e)
        self._kill_all_tracked(tracked)
        self.reap_pending()

    def _kill_all_tracked(self, sessions: list[Session]) -> None:
        """同時強制結束並排空；共用一個期限，卡住的那個不拖住 app 關閉。"""
        deadline = time.monotonic() + _SHUTDOWN_TRACKED_SECONDS

        def finish(session: Session) -> None:
            # 使用者的關閉可能正跑到一半：SIGKILL 已送出，它很快會收尾，等它做完才不會收兩次
            session._control._idle.wait(max(0.0, deadline - time.monotonic()))
            left = max(0.0, deadline - time.monotonic())
            self._close_tracked(session, ((signal.SIGKILL, left),))

        for session in sessions:
            session._control.signal(signal.SIGKILL)
        threads = [threading.Thread(target=finish, args=(s,), daemon=True) for s in sessions]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(max(0.0, deadline - time.monotonic()))
