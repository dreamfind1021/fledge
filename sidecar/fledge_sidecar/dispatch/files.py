"""調度資料夾的開啟、讀取與建 run 資料夾。

    <root>/inbox/<id>.json
    <root>/runs/<run_id>/proposals/<id>.json

這個資料夾由別的程式寫入，內容與目錄項目都不可信（比照 `tasks/scanner.py`）：`<root>` 的
上層照常解析，`<root>` 本身以下每一層都用 `O_DIRECTORY|O_NOFOLLOW` 加 `dir_fd` 逐層開啟，
只讀一般檔案、有大小上限。

本模組唯一的寫入是建資料夾，**不刪除、不搬移任何東西**。
"""
from __future__ import annotations

import os
import re
import secrets
import stat as stat_module
from collections.abc import Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator, Literal

from fledge_sidecar.app_config import default_config_path
from fledge_sidecar.dispatch import limits

ID_RE = re.compile(r"[a-z0-9-]{1,32}")   # 一律用 fullmatch：`$` 會放過結尾的換行
_SUFFIX = ".json"

Where = Literal["inbox", "proposals"]
FileStamp = tuple[int, int, int, int]    # (st_dev, st_ino, size, mtime_ns)
_NO_STAMP: FileStamp = (0, 0, 0, 0)      # 連 stat 都失敗時用


@dataclass(frozen=True)
class RawFile:
    id: str
    status: Literal["ok", "unreadable"]
    data: bytes                          # unreadable 一律是空的
    mtime: float
    stamp: FileStamp


@dataclass(frozen=True)
class Listing:
    status: Literal["ok", "absent", "unreadable"]
    files: list[RawFile]
    truncated: bool
    skipped: int                         # 檔名不合格的數量
    names: frozenset[str] | None         # 全部合格編號；超過 NAMES_MAX 或讀不到 → None


def dispatch_root() -> Path:
    # 呼叫時才算，測試改環境變數就跟著變
    override = os.environ.get("FLEDGE_DISPATCH_DIR")
    if override:
        return Path(override)
    return default_config_path().with_name("dispatch")


def new_id(prefix: str = "", length: int = 12) -> str:
    """prefix 之後接 length 個小寫十六進位字元。"""
    return prefix + secrets.token_hex((length + 1) // 2)[:length]


def _open_dir(name: str | Path, dir_fd: int | None = None) -> int:
    return os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dir_fd)


@contextmanager
def _walk(*parts: str) -> Iterator[int]:
    """從 `<root>` 逐層開到 `<root>/<parts…>`，交出最後一層的 fd。任何一層失敗就拋 OSError。"""
    fd = _open_dir(dispatch_root())
    try:
        for part in parts:
            child = _open_dir(part, fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def _folder_parts(where: Where, run_id: str | None) -> tuple[str, ...] | None:
    """請求所在的資料夾；run_id 不合格回 None。

    `O_NOFOLLOW` 只管路徑最後一段是不是 symlink，擋不住 `..` 與 `/`——那只能靠編號檢查，
    所以要在碰檔案系統之前做完。"""
    if where == "inbox":
        return ("inbox",)
    if run_id is None or not ID_RE.fullmatch(run_id):
        return None
    return ("runs", run_id, "proposals")


def _stamp(st: os.stat_result) -> FileStamp:
    return (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)


def _read_entry(folder_fd: int, request_id: str, st: os.stat_result | None) -> RawFile | None:
    """讀一個請求檔。`st` 是列舉時不跟隨 symlink 取得的資訊；None＝連那個都拿不到。
    檔案已經不在回 None，其他任何問題都回 unreadable。"""
    mtime = st.st_mtime if st else 0.0
    stamp = _stamp(st) if st else _NO_STAMP
    unreadable = RawFile(request_id, "unreadable", b"", mtime, stamp)
    try:
        # `O_NONBLOCK`：FIFO 用阻塞方式開會一直等寫入端，把整個 sidecar 卡住
        fd = os.open(request_id + _SUFFIX, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                     dir_fd=folder_fd)
    except FileNotFoundError:
        return None
    except OSError:
        return unreadable
    try:
        opened = os.fstat(fd)
        if not stat_module.S_ISREG(opened.st_mode):
            return unreadable
        data = bytearray()
        # 多讀一個位元組，才分得出「剛好到上限」與「超過」
        while len(data) <= limits.REQUEST_MAX_BYTES:
            chunk = os.read(fd, limits.REQUEST_MAX_BYTES + 1 - len(data))
            if not chunk:
                break
            data += chunk
    except OSError:
        return unreadable
    finally:
        os.close(fd)
    if len(data) > limits.REQUEST_MAX_BYTES:
        return unreadable
    # 戳記取讀之前的 fstat：讀到一半被改寫的話，下次的戳記對不上，會再讀一次
    return RawFile(request_id, "ok", bytes(data), opened.st_mtime, _stamp(opened))


def _lstat_entry(folder_fd: int, request_id: str) -> os.stat_result:
    return os.stat(request_id + _SUFFIX, dir_fd=folder_fd, follow_symlinks=False)


def list_requests(where: Where, run_id: str | None = None, *,
                  settled: Mapping[str, FileStamp] = {}) -> Listing:
    """列出並讀取一個資料夾裡的請求檔，新的在前。

    `settled` 是已建立過的編號與當時的檔案戳記：戳記沒變的不讀內容、不占名額。"""
    absent = Listing("absent", [], False, 0, frozenset())
    parts = _folder_parts(where, run_id)
    if parts is None:
        return absent
    cap = limits.INBOX_MAX if where == "inbox" else limits.PROPOSALS_MAX
    try:
        with _walk(*parts) as folder_fd:
            names: list[str] = []
            skipped = 0
            for entry in os.listdir(folder_fd):
                if not entry.endswith(_SUFFIX):
                    continue
                request_id = entry[:-len(_SUFFIX)]
                if ID_RE.fullmatch(request_id):
                    names.append(request_id)
                    continue
                try:
                    st = os.stat(entry, dir_fd=folder_fd, follow_symlinks=False)
                except FileNotFoundError:
                    continue
                except OSError:
                    skipped += 1
                    continue
                if not stat_module.S_ISDIR(st.st_mode):   # 子資料夾不算「檔名不合格的檔案」
                    skipped += 1

            candidates: list[tuple[int, str, os.stat_result | None]] = []
            present: list[str] = []
            for request_id in names:
                try:
                    st = _lstat_entry(folder_fd, request_id)
                except FileNotFoundError:
                    continue                   # 列舉之後就不見了，不算在內
                except OSError:
                    present.append(request_id)
                    candidates.append((0, request_id, None))
                    continue
                present.append(request_id)
                if settled.get(request_id) == _stamp(st):
                    continue
                candidates.append((st.st_mtime_ns, request_id, st))
            candidates.sort(key=lambda c: (-c[0], c[1]))

            found = [_read_entry(folder_fd, request_id, st)
                     for _, request_id, st in candidates[:cap]]
    except FileNotFoundError:
        return absent
    except OSError:
        return Listing("unreadable", [], False, 0, None)
    return Listing(
        "ok",
        [f for f in found if f is not None],
        len(candidates) > cap,
        skipped,
        frozenset(present) if len(present) <= limits.NAMES_MAX else None,
    )


def read_request(where: Where, request_id: str, run_id: str | None = None) -> RawFile | None:
    """讀單一請求。None＝檔案不存在；資料夾或檔案讀不到回 unreadable，不得講成不存在。"""
    parts = _folder_parts(where, run_id)
    if parts is None or not ID_RE.fullmatch(request_id):
        return None
    try:
        with _walk(*parts) as folder_fd:
            try:
                st = _lstat_entry(folder_fd, request_id)
            except FileNotFoundError:
                return None
            return _read_entry(folder_fd, request_id, st)
    except FileNotFoundError:
        return None
    except OSError:
        return RawFile(request_id, "unreadable", b"", 0.0, _NO_STAMP)


def _open_or_make(name: str, dir_fd: int) -> int:
    """建一層（已存在就沿用）再開。已存在的是 symlink 時由 `O_NOFOLLOW` 擋下。"""
    try:
        os.mkdir(name, dir_fd=dir_fd)
    except FileExistsError:
        pass
    return _open_dir(name, dir_fd)


def _identity(fd: int) -> tuple[int, int]:
    st = os.fstat(fd)
    return (st.st_dev, st.st_ino)


def create_run_dir(run_id: str) -> Path:
    """建 `<root>/runs/<run_id>/proposals`。run_id 已存在 → FileExistsError。

    失敗時不清掉已建的部分（本模組不刪東西），呼叫端換一個編號重試即可。"""
    if not ID_RE.fullmatch(run_id):
        raise ValueError("invalid run_id")
    root = dispatch_root()
    root.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.mkdir(root)
    except FileExistsError:
        pass

    # 全程用已開啟的 dir_fd 建立：中途有哪一層被換掉，也不會寫到別的地方
    fds: list[int] = []
    try:
        fds.append(_open_dir(root))
        fds.append(_open_or_make("runs", fds[-1]))
        os.mkdir(run_id, dir_fd=fds[-1])            # 不容許已存在
        fds.append(_open_dir(run_id, fds[-1]))
        os.mkdir("proposals", dir_fd=fds[-1])
        fds.append(_open_dir("proposals", fds[-1]))
        made = _identity(fds[-1])
    finally:
        for fd in fds:
            os.close(fd)

    # 從 root 重走一次比對身分：呼叫端拿到的是路徑，它必須指向剛剛建的那一個
    with _walk("runs", run_id, "proposals") as check_fd:
        if _identity(check_fd) != made:
            raise OSError("run folder was replaced while being created")
    return root / "runs" / run_id
