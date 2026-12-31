"""調度的分頁是不是停著等使用者回答：背景問 Claude Code（`claude agents --json`），面板只讀最近一次的答案。

這是提示，不是保證，所以不確定一律說 `unknown`：

- `waiting`：Claude Code 說它在等。
- `not_listed`：查得到清單，但從來沒有它，程序又已經開了一陣子。停在信任詢問時就是這樣。
- `none`：沒有要說的。不代表它一定沒有停住。
- `unknown`：其他全部。

**設定目錄認的是資料夾的實際身分**，在建立程序之前取一次、跟著 session 走。同一個路徑之後可能換成別的
資料夾，那裡的清單說的不是這個分頁；所以查詢前與寫回前各比一次，對不上就不採用。建立時沒取到的一直是
`unknown`，不拿後來看到的補上。

**設定目錄裡的 `.claude.json` 還沒有、是空的、或剛變過，就不查**：查詢自己會建一份、會把空的換成新的，而剛開的
claude 可能正在寫同一個檔。連續兩輪看到的一樣才查；這降低碰到半份檔案的機會，不能證明已經寫完。看過之後到查詢
真的執行之間仍有空檔，檔案剛好在那時被刪掉或換掉的話，擋不住。

**兩秒是從安排查詢算起的**，看目錄、找指令、執行、解析都在內：用完了就不開始下一步，拿到的答案也不要。但是卡在
檔案系統裡的那一步沒辦法中斷，要等它自己回來；那段時間同一個目錄不會再查，讀狀態的人不受影響。

`_lock` 只在讀寫記憶體的那一下握著，查身分、執行指令時都不握，讀狀態的人不會等查詢。
"""
from __future__ import annotations

import contextlib
import json
import logging
import os
import signal
import stat
import subprocess
import threading
import time
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from fledge_sidecar.dispatch.compose import LaunchSnapshot
from fledge_sidecar.paths import folder_identity
from fledge_sidecar.pty_bridge import Moment, child_env, moment
from fledge_sidecar.routes import sessions

logger = logging.getLogger(__name__)

Value = Literal["waiting", "not_listed", "unknown", "none"]
Identity = tuple[int, int]
Stamp = tuple[int, int, int, int]

QUERY_INTERVAL_SECONDS = 2.0     # 同一個設定目錄，兩次查詢的開始至少隔這麼久
QUERY_LIMIT_SECONDS = 2.0        # 從安排查詢到答案可以用
STARTUP_SECONDS = 10.0           # 程序開了這麼久還沒出現在清單上，才說查不到
_SHUTDOWN_SECONDS = 0.3          # 關閉時等查詢收尾的上限；其他分頁還等著清理


@dataclass(frozen=True)
class Target:
    """要看的一個活著的分頁。"""

    session_id: str
    pid: int
    created_at: Moment
    config_dir: str | None       # 絕對路徑
    identity: Identity | None    # 建立程序之前取的


@dataclass
class _Seen:
    has_appeared: bool = False
    value: Value = "unknown"
    asked_at: Moment | None = None       # None＝還沒有任何一次查詢有結果


def config_dir_of(snap: LaunchSnapshot) -> str | None:
    """啟動當時的設定目錄，絕對路徑。相對的從專案算起：claude 是在那裡執行的。"""
    try:
        return os.path.join(snap.project_path, Path(snap.config_dir).expanduser())
    except RuntimeError:         # `~某個不存在的使用者`
        return None


def identity_of(config_dir: str | None) -> Identity | None:
    return None if config_dir is None else folder_identity(config_dir)


def _settings_stamp(config_dir: str) -> Stamp | None:
    """設定檔現在的樣子，不讀內容。沒有、不是檔案、是空的都回 None。"""
    try:
        found = os.stat(os.path.join(config_dir, ".claude.json"))
    except OSError:
        return None
    if not stat.S_ISREG(found.st_mode) or found.st_size == 0:
        return None
    return found.st_dev, found.st_ino, found.st_size, found.st_mtime_ns


def find_command() -> list[str] | None:
    """查詢用的指令。測試會換掉它，不得真的執行 claude。"""
    claude = sessions._resolve_command("claude")
    return None if claude is None else [*claude, "agents", "--json"]


def _since(start: Moment, end: Moment) -> float:
    """兩個時刻差幾秒，取兩種時鐘裡較久的：電腦睡眠時單調的那個可能停住，校時會改動牆上的那個。"""
    return max(end.wall - start.wall, end.mono - start.mono)


def _left(deadline: float) -> float:
    return deadline - time.monotonic()


def _check_time(deadline: float) -> None:
    """兩步之間呼叫：時間用完就不做下一步。"""
    if _left(deadline) <= 0:
        raise TimeoutError("out of time")


def _by_pid(output: bytes) -> dict[int, list[Any]]:
    """清單上每個程序編號的 `status`。形狀不對就拋 ValueError。"""
    rows = json.loads(output)
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        raise ValueError("not a list of sessions")
    found: dict[int, list[Any]] = {}
    for row in rows:
        pid = row.get("pid")
        if type(pid) is int and pid > 0:
            found.setdefault(pid, []).append(row.get("status"))
        elif row.get("kind") != "background":     # 只有背景的可以沒有程序。其他的沒有編號，就不能說誰不在清單上
            raise ValueError("session without pid")
    return found


class _Watcher:
    def __init__(self) -> None:
        self._reset()

    def _reset(self) -> None:
        self._lock = threading.Lock()
        self._is_shut_down = False
        self._seen: dict[str, _Seen] = {}                       # 只留活著的 session
        self._started: dict[Identity, Moment] = {}              # 每個目錄最近一次查詢的開始
        self._running: dict[Identity, threading.Thread] = {}
        self._stamps: dict[Identity, Stamp] = {}                # 每個目錄的設定檔，上一輪看到的樣子。只留有活著的分頁的
        self._processes: set[subprocess.Popen[bytes]] = set()

    # ---- 給組狀態的路徑用 ----

    def watch(self, targets: Sequence[Target]) -> None:
        """`targets` 是現在活著的全部。該查的在背景查，不等結果。呼叫時不得握著登記表的鎖。"""
        now, deadline = moment(), time.monotonic() + QUERY_LIMIT_SECONDS
        groups: dict[Identity, list[Target]] = {}
        for target in targets:
            if target.identity is not None:
                groups.setdefault(target.identity, []).append(target)
        with self._lock:
            self._seen = {t.session_id: self._seen.get(t.session_id) or _Seen() for t in targets}
            self._stamps = {identity: stamp for identity, stamp in self._stamps.items() if identity in groups}
            if self._is_shut_down:
                return
            self._started = {identity: at for identity, at in self._started.items()
                             if _since(at, now) < QUERY_INTERVAL_SECONDS}
            for identity, members in groups.items():
                if identity in self._running or identity in self._started:
                    continue
                thread = threading.Thread(target=self._query, args=(identity, members, now, deadline),
                                          name="dispatch-attention", daemon=True)
                self._started[identity] = now
                self._running[identity] = thread
                try:
                    thread.start()
                except RuntimeError as e:         # 開不了執行緒：這次算失敗，舊的答案不能留著
                    del self._running[identity]
                    logger.debug("調度查不了分頁的狀態：%s", type(e).__name__)
                    self._store(members, {}, now)

    def read(self, session_id: str) -> tuple[Value, int | None]:
        """（值, 那次觀測到現在幾毫秒）。不等查詢。"""
        with self._lock:
            seen = self._seen.get(session_id)
            if seen is None or seen.asked_at is None:
                return "unknown", None
            value, asked_at = seen.value, seen.asked_at
        now = moment()
        if now.wall < asked_at.wall:              # 時鐘往回調過，算不出多久以前
            return "unknown", None
        return value, int(_since(asked_at, now) * 1000)

    def shutdown(self) -> None:
        """不再開始新的；進行中的立刻結束並回收，不等到查詢逾時。"""
        with self._lock:
            self._is_shut_down = True
            running, processes = list(self._running.values()), list(self._processes)
        for process in processes:
            _kill(process)
        deadline = time.monotonic() + _SHUTDOWN_SECONDS
        for thread in running:
            thread.join(max(0.0, deadline - time.monotonic()))

    # ---- 背景的一次查詢 ----

    def _query(self, identity: Identity, members: list[Target], asked_at: Moment, deadline: float) -> None:
        """答案只給開始時的那些 session，而且程序編號以那時的為準：之後同一個編號可能是別的程式。"""
        values: dict[str, tuple[Value, bool]] = {}
        kept: set[str] = set()
        try:
            # 找指令可能很慢，所以排在最前面：看過目錄與設定檔之後，要緊接著建立程序
            command = find_command()
            if command is None:
                raise FileNotFoundError("claude")
            _check_time(deadline)
            current = [t for t in members if identity_of(t.config_dir) == identity]
            _check_time(deadline)
            stamp = _settings_stamp(current[0].config_dir) if current else None
            with self._lock:
                is_steady = self._stamps.get(identity) == stamp
            if stamp is None:
                with self._lock:
                    self._stamps.pop(identity, None)
            elif not is_steady:
                # 不是查不到，是這一輪先不查：舊的答案留著，觀測時刻不動，太久沒有新的前端自己會說看不出來。
                # 看設定檔的途中目錄可能換掉，所以再比一次：換掉的不留答案，看到的那個檔也不算這個目錄的
                still = [t for t in current if identity_of(t.config_dir) == identity]
                if current[0] in still:
                    with self._lock:
                        if any(t.session_id in self._seen for t in still):      # 看的途中分頁都關了：不記
                            self._stamps[identity] = stamp
                kept = {t.session_id for t in still}
            else:
                listed = self._ask(command, current[0].config_dir, deadline)
                # 問的那個目錄中途換掉的話，整份清單都不算
                if identity_of(current[0].config_dir) == identity:
                    values = {t.session_id: self._judge(t, listed, asked_at) for t in current
                              if identity_of(t.config_dir) == identity}
        except Exception as e:       # 只記類別：訊息裡會有路徑
            logger.debug("調度查不到分頁的狀態：%s", type(e).__name__)
        finally:
            with self._lock:
                # 握著鎖才看最後一次時間：等鎖的時候也可能過期。逾時就是失敗，連原本要留著的舊答案也不留
                if _left(deadline) <= 0:
                    values, kept = {}, set()
                self._store([t for t in members if t.session_id not in kept], values, asked_at)
                self._running.pop(identity, None)

    def _store(self, members: list[Target], values: dict[str, tuple[Value, bool]], asked_at: Moment) -> None:
        """要握著鎖。沒有答案的寫成 unknown，蓋掉先前成功的。"""
        for target in members:
            seen = self._seen.get(target.session_id)
            if seen is not None:                  # 查詢途中結束的不記
                value, is_listed = values.get(target.session_id, ("unknown", False))
                seen.has_appeared |= is_listed
                seen.value, seen.asked_at = value, asked_at

    def _judge(self, target: Target, listed: dict[int, list[Any]], asked_at: Moment) -> tuple[Value, bool]:
        """（值, 這次有沒有在清單上）"""
        statuses = listed.get(target.pid, [])
        if len(statuses) == 1:
            known: dict[Any, Value] = {"waiting": "waiting", "busy": "none", "idle": "none"}
            status = statuses[0]
            return known.get(status, "unknown") if isinstance(status, str) else "unknown", True
        if statuses:                              # 兩筆同一個編號，分不出是哪一筆
            return "unknown", True
        with self._lock:
            seen = self._seen.get(target.session_id)
            has_appeared = seen is not None and seen.has_appeared
        if has_appeared:
            return "unknown", False
        return "none" if _since(target.created_at, asked_at) < STARTUP_SECONDS else "not_listed", False

    def _ask(self, command: list[str], config_dir: str, deadline: float) -> dict[int, list[Any]]:
        """問一次。逾時、結束碼不是 0、形狀不對都拋錯；返回或拋錯時程序都已經回收。"""
        _check_time(deadline)
        with self._lock:                          # 前面的步驟可能卡了很久，那段時間裡可能已經關閉完了
            is_shut_down = self._is_shut_down
        if is_shut_down:
            raise InterruptedError("shutting down")
        process = subprocess.Popen(
            command, cwd="/", env=child_env({"CLAUDE_CONFIG_DIR": config_dir}), start_new_session=True,
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        try:
            with self._lock:
                self._processes.add(process)
                is_shut_down = self._is_shut_down
            if is_shut_down:                      # 開出來的途中開始關閉：那邊的清單裡沒有它
                raise InterruptedError("shutting down")
            output, _ = process.communicate(timeout=max(0.0, _left(deadline)))
        finally:
            _kill(process)                        # 已經回收的不會送
            process.stdout.close()
            process.wait()
            with self._lock:
                self._processes.discard(process)
        if process.returncode != 0:
            raise ValueError("query failed")
        return _by_pid(output)


def _kill(process: subprocess.Popen[bytes]) -> None:
    """強制結束它和它開的子程序。用自己的程序群組，不會碰到別人。"""
    if process.returncode is None:                # 還沒回收，編號就還是它的，就算它自己先結束了
        with contextlib.suppress(ProcessLookupError, PermissionError):
            os.killpg(process.pid, signal.SIGKILL)


_watcher = _Watcher()
watch, read, shutdown = _watcher.watch, _watcher.read, _watcher.shutdown


def reset_for_tests() -> None:
    _watcher._reset()
