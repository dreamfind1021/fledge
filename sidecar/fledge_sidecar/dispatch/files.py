"""調度資料夾的開啟、讀取與建 run 資料夾。

    <root>/inbox/<id>.json
    <root>/runs/<run_id>/proposals/<id>.json

這個資料夾由別的程式寫入，內容與目錄項目都不可信（比照 `tasks/scanner.py`）：`<root>` 的
上層照常解析，`<root>` 本身以下每一層都用 `O_DIRECTORY|O_NOFOLLOW` 加 `dir_fd` 逐層開啟，
而且要是自己的、別人寫不進去；只讀一般檔案、有大小上限。

本模組唯一的寫入是建資料夾，**不刪除、不搬移任何東西**。
"""
from __future__ import annotations

import os
import re
import secrets
import stat as stat_module
import time
from bisect import insort
from collections.abc import Collection, Mapping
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
_PRIVATE = 0o700                         # 交接內容只有自己讀得到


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
    seen: frozenset[str] | None          # `watched` 裡這次真的看到的，檔案再多都算得出來；讀不到 → None


def dispatch_root() -> Path:
    # 呼叫時才算，測試改環境變數就跟著變
    override = os.environ.get("FLEDGE_DISPATCH_DIR")
    root = Path(override) if override else default_config_path().with_name("dispatch")
    # 一律絕對路徑：這個位置會寫進總調度的前言，它在別的資料夾裡跑，相對的會指到別處
    return root.absolute()


def new_id(prefix: str = "", length: int = 12) -> str:
    """prefix 之後接 length 個小寫十六進位字元。"""
    return prefix + secrets.token_hex((length + 1) // 2)[:length]


def _open_dir(name: str | Path, dir_fd: int | None = None) -> int:
    """開一層資料夾。不是自己的、或別人寫得進去的就拋 PermissionError：裡面的東西可能不是自己這邊寫的。

    只看開到的那一個，不看路徑：看完再開的話，中間可以被換掉。"""
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dir_fd)
    try:
        st = os.fstat(fd)
        if st.st_uid != os.geteuid() or st.st_mode & (stat_module.S_IWGRP | stat_module.S_IWOTH):
            raise PermissionError("dispatch folder is not private to this user")
    except BaseException:
        os.close(fd)
        raise
    return fd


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
        # 別人的檔案也不收：資料夾只有自己寫得進去，但檔案可能是連同擁有者一起搬進來的，之後還能被改
        if not stat_module.S_ISREG(opened.st_mode) or opened.st_uid != os.geteuid():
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


def _is_misnamed_file(folder_fd: int, entry: str) -> bool:
    """檔名不合格的檔案。子資料夾不算，已經不見的也不算。"""
    try:
        st = os.stat(entry, dir_fd=folder_fd, follow_symlinks=False)
    except FileNotFoundError:
        return False
    except OSError:
        return True
    return not stat_module.S_ISDIR(st.st_mode)


def newest_first(mtime_ns: int, request_id: str) -> tuple[bool, int, str]:
    """排序的鍵：新的在前，同時間的依檔名。

    修改時間在未來的一律排最後：時鐘不準、從別處複製來、或蓄意設的，都不能把真的請求擠掉。"""
    return (mtime_ns > time.time_ns(), -mtime_ns, request_id)


def _entry_names(folder_fd: int) -> Iterator[str]:
    """逐項給，不先收成一整份：資料夾只增不減，用久了會有很多檔。"""
    with os.scandir(folder_fd) as entries:
        for entry in entries:
            yield entry.name


def list_requests(where: Where, run_id: str | None = None, *,
                  settled: Mapping[str, FileStamp] = {}, watched: Collection[str] = ()) -> Listing:
    """列出並讀取一個資料夾裡的請求檔，新的在前。手上同時留著的只有要讀的那幾筆。

    `settled` 是已建立過的編號與當時的檔案戳記：戳記沒變的不讀內容、不占名額。
    `watched` 是要另外回答「還在不在」的編號。"""
    absent = Listing("absent", [], False, 0, frozenset(), frozenset())
    parts = _folder_parts(where, run_id)
    if parts is None:
        return absent
    cap = limits.INBOX_MAX if where == "inbox" else limits.PROPOSALS_MAX
    try:
        with _walk(*parts) as folder_fd:
            names: set[str] | None = set()       # None＝太多了，不再記
            seen: set[str] = set()
            skipped = total = 0
            best: list[tuple[tuple[bool, int, str], str, os.stat_result | None]] = []   # 照順序排好
            for entry in _entry_names(folder_fd):
                if not entry.endswith(_SUFFIX):
                    continue
                request_id = entry[:-len(_SUFFIX)]
                if not ID_RE.fullmatch(request_id):
                    skipped += _is_misnamed_file(folder_fd, entry)
                    continue
                if names is not None:
                    names.add(request_id)      # 之後才不見的也算看過
                    if len(names) > limits.NAMES_MAX:
                        names = None
                if request_id in watched:
                    seen.add(request_id)
                st: os.stat_result | None = None
                try:
                    st = _lstat_entry(folder_fd, request_id)
                except FileNotFoundError:
                    continue
                except OSError:
                    pass                       # 照樣列出，標成讀不到
                if st is not None and settled.get(request_id) == _stamp(st):
                    continue
                total += 1
                # 鍵裡有檔名，不會相同，比不到後面的東西
                insort(best, (newest_first(st.st_mtime_ns if st else 0, request_id), request_id, st))
                del best[cap:]

            found = [_read_entry(folder_fd, request_id, st)
                     for _, request_id, st in best]
    except FileNotFoundError:
        return absent
    except OSError:
        return Listing("unreadable", [], False, 0, None, None)
    return Listing(
        "ok",
        [f for f in found if f is not None],
        total > cap,
        skipped,
        None if names is None else frozenset(names),
        frozenset(seen),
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
        os.mkdir(name, _PRIVATE, dir_fd=dir_fd)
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
    try:
        os.mkdir(root, _PRIVATE)
    except FileExistsError:
        pass

    # 全程用已開啟的 dir_fd 建立：中途有哪一層被換掉，也不會寫到別的地方
    fds: list[int] = []
    try:
        fds.append(_open_dir(root))
        fds.append(_open_or_make("runs", fds[-1]))
        os.mkdir(run_id, _PRIVATE, dir_fd=fds[-1])  # 不容許已存在
        fds.append(_open_dir(run_id, fds[-1]))
        os.mkdir("proposals", _PRIVATE, dir_fd=fds[-1])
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
