"""調度資料夾的檔案邊界：逐層不跟隨 symlink、壞檔標成讀取失敗、只建不刪。"""
import ast
import json
import os
import re
import threading
import time
import weakref
from pathlib import Path

import pytest

from fledge_sidecar.dispatch import files, limits, schema


@pytest.fixture(autouse=True)
def root(tmp_path, monkeypatch) -> Path:
    path = tmp_path / "root"
    monkeypatch.setenv("FLEDGE_DISPATCH_DIR", str(path))
    return path


def _proposals(root: Path, run_id: str = "r1") -> Path:
    path = root / "runs" / run_id / "proposals"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _inbox(root: Path) -> Path:
    path = root / "inbox"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _put(folder: Path, name: str, data: bytes = b"{}", mtime: int | None = None) -> Path:
    path = folder / name
    path.write_bytes(data)
    if mtime is not None:
        os.utime(path, (mtime, mtime))
    return path


def _listing(**kwargs):
    return files.list_requests("proposals", "r1", **kwargs)


def _then(fn, change):
    return lambda *args: change(fn(*args))


def _by_id(listing):
    return {f.id: f for f in listing.files}


@pytest.mark.parametrize("level", ["root", "runs", "run", "proposals", "inbox"])
def test_symlink_at_any_level_is_unreadable(level, root, tmp_path):
    # 外部資料夾裡放合格的請求檔：若有跟隨 symlink，files 就不會是空的
    _put(_proposals(root), "p1.json")
    _put(_inbox(root), "p1.json")
    target = {
        "root": root,
        "runs": root / "runs",
        "run": root / "runs" / "r1",
        "proposals": root / "runs" / "r1" / "proposals",
        "inbox": root / "inbox",
    }[level]
    outside = tmp_path / "outside"
    target.rename(outside)
    target.symlink_to(outside, target_is_directory=True)

    where = "inbox" if level == "inbox" else "proposals"
    run_id = None if level == "inbox" else "r1"
    listing = files.list_requests(where, run_id)
    assert listing.status == "unreadable"
    assert listing.files == []
    assert listing.names is None
    # 單筆讀取也一樣：讀不到不得講成「檔案不存在」
    one = files.read_request(where, "p1", run_id)
    assert one is not None
    assert (one.status, one.data) == ("unreadable", b"")


def test_missing_folder_is_absent_not_unreadable(root):
    for listing in (files.list_requests("inbox"), _listing()):
        assert listing.status == "absent"
        assert listing.files == []
        assert (listing.truncated, listing.skipped) == (False, 0)
        assert listing.names == frozenset()   # 沒有資料夾＝完整地知道一個都沒有
    assert files.read_request("inbox", "p1") is None
    _inbox(root)
    assert files.read_request("inbox", "p1") is None


@pytest.mark.parametrize("make", ["symlink", "fifo", "directory", "too_big"])
def test_bad_entry_is_unreadable_and_others_still_read(make, root, tmp_path):
    folder = _proposals(root)
    _put(folder, "good.json", b'{"id": "good"}')
    bad = folder / "bad.json"
    if make == "symlink":
        secret = _put(tmp_path, "secret.json", b"secret")
        bad.symlink_to(secret)
    elif make == "fifo":
        os.mkfifo(bad)
    elif make == "directory":
        bad.mkdir()
    else:
        bad.write_bytes(b"x" * (limits.REQUEST_MAX_BYTES + 1))

    result = {}

    def read():
        result["listing"] = _listing()
        result["one"] = files.read_request("proposals", "bad", "r1")

    # 放在另一條 thread：FIFO 若用阻塞方式開啟，要紅在斷言而不是卡住整套測試
    worker = threading.Thread(target=read, daemon=True)
    worker.start()
    worker.join(5)
    assert not worker.is_alive(), "讀取卡住了"

    listing = result["listing"]
    assert listing.status == "ok"
    got = _by_id(listing)
    assert (got["bad"].status, got["bad"].data) == ("unreadable", b"")
    assert (got["good"].status, got["good"].data) == ("ok", b'{"id": "good"}')
    assert (result["one"].status, result["one"].data) == ("unreadable", b"")


def test_file_at_size_limit_is_still_read(root):
    _put(_proposals(root), "big.json", b"x" * limits.REQUEST_MAX_BYTES)
    one = files.read_request("proposals", "big", "r1")
    assert (one.status, len(one.data)) == ("ok", limits.REQUEST_MAX_BYTES)


def test_stamp_and_mtime_describe_the_file(root):
    path = _put(_inbox(root), "a.json", b"abc", mtime=1_000_000)
    st = path.stat()
    for got in (files.list_requests("inbox").files[0], files.read_request("inbox", "a")):
        assert got.stamp == (st.st_dev, st.st_ino, 3, st.st_mtime_ns)
        assert got.mtime == 1_000_000


@pytest.mark.parametrize(
    "name", ["A.json", "a_b.json", "a" * 33 + ".json", "..json", "a\n.json"],
    ids=["upper", "underscore", "too_long", "dot", "newline"])
def test_illegal_ids_are_never_opened(name, root, monkeypatch):
    folder = _proposals(root)
    _put(folder, name)
    (folder / "sub").mkdir()
    (folder / "Sub.json").mkdir()
    _put(folder, "notes.txt")
    opened = []
    real_open = os.open

    def spy(path, *args, **kwargs):
        opened.append(path)
        return real_open(path, *args, **kwargs)

    monkeypatch.setattr(files.os, "open", spy)
    listing = _listing()
    assert listing.files == []
    assert listing.skipped == 1
    assert listing.names == frozenset()
    assert opened, "哨兵：攔截沒生效的話下一條斷言是空的"
    assert name not in opened


@pytest.mark.parametrize("bad", ["..", "a/b", "../x", "", "A", "a\n"],
                         ids=["dotdot", "slash", "up", "empty", "upper", "newline"])
def test_illegal_id_arguments_touch_nothing(bad, root, monkeypatch):
    _proposals(root)
    opened = []
    real_open = os.open

    def spy(path, *args, **kwargs):
        opened.append(path)
        return real_open(path, *args, **kwargs)

    monkeypatch.setattr(files.os, "open", spy)
    assert files.list_requests("proposals", bad).status == "absent"
    assert files.read_request("proposals", "p1", bad) is None
    assert files.read_request("inbox", bad) is None
    assert opened == []
    with pytest.raises(Exception) as caught:
        files.create_run_dir(bad)
    assert caught.type is ValueError


@pytest.mark.parametrize("where, cap", [("proposals", limits.PROPOSALS_MAX),
                                        ("inbox", limits.INBOX_MAX)])
def test_listing_stops_at_limit_and_says_truncated(where, cap, root, monkeypatch):
    # 列舉順序倒過來：檔案系統剛好照檔名回的話，「同時間依檔名」等於沒測
    monkeypatch.setattr(files, "_entry_names", _then(files._entry_names, lambda names: sorted(names, reverse=True)))
    folder = _proposals(root) if where == "proposals" else _inbox(root)
    run_id = "r1" if where == "proposals" else None
    for i in range(cap - 1):
        _put(folder, f"new{i:02d}.json", mtime=2_000_000 + i)
    _put(folder, "old-b.json", mtime=1_000_000)
    exactly = files.list_requests(where, run_id)
    assert (len(exactly.files), exactly.truncated) == (cap, False)   # 剛好到上限
    # 再多一個：兩個同時間的舊檔只剩一個名額，依檔名取 old-a
    _put(folder, "old-a.json", mtime=1_000_000)
    listing = files.list_requests(where, run_id)
    assert len(listing.files) == cap
    assert listing.truncated is True
    got = _by_id(listing)
    assert "old-a" in got and "old-b" not in got
    assert listing.files[0].id == f"new{cap - 2:02d}"   # 新的在前


def _settle(folder: Path, count: int):
    """建 count 個檔案並回它們目前的戳記（當成已處理過的）。"""
    settled = {}
    for i in range(count):
        path = _put(folder, f"done{i:02d}.json", mtime=2_000_000 + i)
        st = path.stat()
        settled[f"done{i:02d}"] = (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)
    return settled


def test_settled_files_do_not_block_new_ones(root):
    folder = _proposals(root)
    settled = _settle(folder, 60)
    _put(folder, "fresh.json", mtime=1_000_000)
    listing = _listing(settled=settled)
    assert [f.id for f in listing.files] == ["fresh"]
    assert listing.truncated is False
    assert listing.names == frozenset(settled) | {"fresh"}


def test_settled_but_changed_file_is_read_again(root):
    folder = _proposals(root)
    settled = _settle(folder, 2)
    _put(folder, "done00.json", b'{"changed": true}', mtime=2_000_000)
    listing = _listing(settled=settled)
    assert [(f.id, f.data) for f in listing.files] == [("done00", b'{"changed": true}')]
    assert listing.files[0].stamp != settled["done00"]


def test_names_cover_everything_or_none(root, monkeypatch):
    folder = _proposals(root)
    for i in range(100):
        _put(folder, f"p{i:03d}.json")
    listing = _listing()
    assert len(listing.files) == limits.PROPOSALS_MAX
    assert listing.names == frozenset(f"p{i:03d}" for i in range(100))
    monkeypatch.setattr(limits, "NAMES_MAX", 100)
    assert len(_listing().names) == 100
    monkeypatch.setattr(limits, "NAMES_MAX", 99)
    assert _listing().names is None
    assert _listing().status == "ok"

    folder.chmod(0)
    try:
        listing = _listing()
    finally:
        folder.chmod(0o755)
    assert (listing.status, listing.files, listing.names) == ("unreadable", [], None)


def test_entry_removed_while_listing_is_left_out(root, monkeypatch):
    folder = _proposals(root)
    _put(folder, "stays.json")
    _put(folder, "goes.json")

    def remove(names):
        names = list(names)
        (folder / "goes.json").unlink()
        return names

    monkeypatch.setattr(files, "_entry_names", _then(files._entry_names, remove))
    listing = _listing()
    assert listing.status == "ok"
    assert [f.id for f in listing.files] == ["stays"]
    # 看過的就要算數：漏掉它，檔案再出現時會被誤當成新的
    assert listing.names == {"stays", "goes"}


def test_only_a_few_candidates_are_kept_while_listing(root, monkeypatch):
    """檔案再多，手上同時留著的也只有最新的那幾筆。數個數，不看時間。"""
    folder = _proposals(root)
    for i in range(5_000):
        (folder / f"p{i:04d}.json").touch()
        os.utime(folder / f"p{i:04d}.json", (1_000_000 + i, 1_000_000 + i))

    class _Stat:
        def __init__(self, st):
            for name in ("st_dev", "st_ino", "st_size", "st_mtime", "st_mtime_ns", "st_mode"):
                setattr(self, name, getattr(st, name))

    kept, most = weakref.WeakSet(), [0]

    def remember(st):
        wrapped = _Stat(st)
        kept.add(wrapped)
        most[0] = max(most[0], len(kept))
        return wrapped

    monkeypatch.setattr(files, "_lstat_entry", _then(files._lstat_entry, remember))
    listing = _listing()
    assert [f.id for f in listing.files] == [f"p{i:04d}" for i in range(4_999, 4_949, -1)]
    assert listing.truncated is True and listing.names is None
    assert limits.PROPOSALS_MAX <= most[0] <= limits.PROPOSALS_MAX + 3


def test_files_dated_in_the_future_come_last(root):
    """時鐘不準或蓄意設成未來的檔案，不能把真的請求擠掉。"""
    folder = _inbox(root)
    later = int(time.time()) + 90_000_000
    for i in range(limits.INBOX_MAX):
        _put(folder, f"future{i:02d}.json", mtime=later + i)
    _put(folder, "real.json", mtime=1_000_000)
    listing = files.list_requests("inbox")
    assert listing.files[0].id == "real"
    assert len(listing.files) == limits.INBOX_MAX and listing.truncated is True


@pytest.mark.parametrize("others", [2_000, 2_001])
def test_watched_names_are_reported_even_without_the_full_list(root, others):
    folder = _proposals(root)
    for i in range(others - 1):
        (folder / f"p{i:04d}.json").touch()
    (folder / "here.json").touch()
    listing = _listing(watched={"here", "gone"})
    assert (listing.names is None) is (others > limits.NAMES_MAX)
    assert listing.seen == {"here"}


def test_watched_names_are_unknown_when_the_folder_cannot_be_read(root):
    assert _listing(watched={"x"}).seen == frozenset()         # 沒有資料夾＝確定都不在
    folder = _proposals(root)
    folder.chmod(0)
    try:
        assert _listing(watched={"x"}).seen is None
    finally:
        folder.chmod(0o755)


def test_create_run_dir_makes_the_whole_path(root):
    made = files.create_run_dir("r1")
    assert made == root / "runs" / "r1"
    assert (made / "proposals").is_dir()
    assert files.create_run_dir("r2").is_dir()   # root 與 runs 已存在時照樣能建
    assert _listing().status == "ok"


LEVELS = {"root": "", "runs": "runs", "run": "runs/r1", "proposals": "runs/r1/proposals"}


@pytest.mark.parametrize("umask", [0o000, 0o022], ids=["umask-0", "umask-022"])
def test_created_folders_are_private(root, umask):
    old = os.umask(umask)
    try:
        files.create_run_dir("r1")
    finally:
        os.umask(old)
    assert {name: oct((root / path).stat().st_mode & 0o777) for name, path in LEVELS.items()} == dict.fromkeys(LEVELS, "0o700")
    assert _listing().status == "ok"


@pytest.mark.parametrize("mode", [0o720, 0o702], ids=["group", "others"])
@pytest.mark.parametrize("level", [*LEVELS, "inbox"])
def test_folder_others_can_write_is_unreadable(root, level, mode):
    """別人寫得進去，裡面的請求就不一定是自己這邊寫的。"""
    folder = _inbox(root) if level == "inbox" else _proposals(root)
    where, run_id = ("inbox", None) if level == "inbox" else ("proposals", "r1")
    _put(folder, "p1.json")
    (folder if level == "inbox" else root / LEVELS[level]).chmod(mode)
    listing = files.list_requests(where, run_id)
    assert (listing.status, listing.files, listing.names) == ("unreadable", [], None)
    assert files.read_request(where, "p1", run_id).status == "unreadable"


@pytest.mark.parametrize("level", LEVELS)
def test_folder_of_someone_else_is_unreadable(root, level, monkeypatch):
    _put(_proposals(root), "p1.json")
    target = (root / LEVELS[level]).stat().st_ino
    real = os.fstat

    def fstat(fd):
        st = real(fd)
        return os.stat_result([*st[:4], st.st_uid + 1, *st[5:10]]) if st.st_ino == target else st

    monkeypatch.setattr(files.os, "fstat", fstat)
    assert _listing().status == "unreadable"
    assert files.read_request("proposals", "p1", "r1").status == "unreadable"


def test_file_of_someone_else_is_unreadable(root, monkeypatch):
    folder = _proposals(root)
    _put(folder, "mine.json", b'{"id": "mine"}')
    target = _put(folder, "theirs.json", b'{"id": "theirs"}').stat().st_ino
    real = os.fstat

    def fstat(fd):
        st = real(fd)
        return os.stat_result([*st[:4], st.st_uid + 1, *st[5:10]]) if st.st_ino == target else st

    monkeypatch.setattr(files.os, "fstat", fstat)
    got = _by_id(_listing())
    assert (got["theirs"].status, got["theirs"].data) == ("unreadable", b"")
    assert got["mine"].status == "ok"
    assert files.read_request("proposals", "theirs", "r1").status == "unreadable"


def test_refused_folder_is_closed_again(root):
    """每次輪詢都會再試一次：沒關的話，開著的資料夾會一直累積到開不了任何東西。"""
    _put(_inbox(root), "p1.json")
    (root / "inbox").chmod(0o777)
    before = len(os.listdir("/dev/fd"))
    for _ in range(50):
        assert files.list_requests("inbox").status == "unreadable"
    assert len(os.listdir("/dev/fd")) <= before + 5


def test_folder_others_can_only_read_is_accepted(root):
    """inbox 多半由別的程式建，常見的權限是 755。"""
    _put(_inbox(root), "p1.json")
    for folder in (root, root / "inbox"):
        folder.chmod(0o755)
    assert [f.status for f in files.list_requests("inbox").files] == ["ok"]


@pytest.mark.parametrize("level", ["root", "runs"])
def test_nothing_is_created_inside_a_folder_others_can_write(root, level):
    (root / "runs").mkdir(parents=True)
    (root / LEVELS[level]).chmod(0o777)
    with pytest.raises(OSError) as caught:
        files.create_run_dir("r1")
    assert not isinstance(caught.value, FileExistsError)
    assert os.listdir(root / "runs") == []


def test_create_run_dir_does_not_create_parents(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEDGE_DISPATCH_DIR", str(tmp_path / "missing" / "dispatch"))
    with pytest.raises(FileNotFoundError):
        files.create_run_dir("r1")
    assert not (tmp_path / "missing").exists()


@pytest.mark.parametrize("make", ["parent_is_file", "root_is_file", "root_is_symlink"])
def test_create_run_dir_bad_root_is_not_reported_as_existing(make, tmp_path, monkeypatch):
    # FileExistsError 只能代表「run_id 已存在」，呼叫端靠它分辨
    blocker = tmp_path / "blocker"
    if make == "root_is_symlink":
        (tmp_path / "elsewhere").mkdir()
        blocker.symlink_to(tmp_path / "elsewhere", target_is_directory=True)
    else:
        blocker.write_bytes(b"")
    target = blocker / "dispatch" if make == "parent_is_file" else blocker
    monkeypatch.setenv("FLEDGE_DISPATCH_DIR", str(target))
    with pytest.raises(OSError) as caught:
        files.create_run_dir("r1")
    assert not isinstance(caught.value, FileExistsError)


def test_create_run_dir_refuses_existing(root):
    keep = _put(_proposals(root), "p1.json", b"keep")
    with pytest.raises(FileExistsError):
        files.create_run_dir("r1")
    assert keep.read_bytes() == b"keep"
    assert sorted(os.listdir(root / "runs" / "r1")) == ["proposals"]


@pytest.mark.parametrize("level", ["root", "runs"])
def test_create_run_dir_refuses_symlinked_runs(level, root, tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    link = root if level == "root" else root / "runs"
    link.parent.mkdir(parents=True, exist_ok=True)
    link.symlink_to(outside, target_is_directory=True)
    with pytest.raises(OSError):
        files.create_run_dir("r1")
    assert os.listdir(outside) == []


def test_create_run_dir_is_pinned_to_opened_parent(root, tmp_path, monkeypatch):
    outside = tmp_path / "outside"
    outside.mkdir()
    real_mkdir = os.mkdir
    swapped = []

    def swap_then_mkdir(path, *args, **kwargs):
        if os.path.basename(path) == "r1" and not swapped:
            swapped.append(True)
            (root / "runs").rename(tmp_path / "moved-runs")
            (root / "runs").symlink_to(outside, target_is_directory=True)
        return real_mkdir(path, *args, **kwargs)

    monkeypatch.setattr(files.os, "mkdir", swap_then_mkdir)
    # 資料夾已經建到被搬走的原本那一層，從 root 重走認不到它：要拋，不能回一個假的路徑
    with pytest.raises(OSError):
        files.create_run_dir("r1")
    assert swapped, "哨兵：抽換沒發生就什麼都沒測到"
    assert os.listdir(outside) == []


def test_create_run_dir_checks_identity_after_reopening(root, tmp_path, monkeypatch):
    # 換成另一個「真的資料夾」而不是 symlink：O_NOFOLLOW 擋不到，要靠比對身分
    real_mkdir = os.mkdir

    def mkdir_then_swap(path, *args, **kwargs):
        real_mkdir(path, *args, **kwargs)
        if os.path.basename(path) == "proposals":
            (root / "runs" / "r1").rename(tmp_path / "moved-r1")
            real_mkdir(root / "runs" / "r1")
            real_mkdir(root / "runs" / "r1" / "proposals")   # 路徑走得通，只有身分不同

    monkeypatch.setattr(files.os, "mkdir", mkdir_then_swap)
    with pytest.raises(OSError):
        files.create_run_dir("r1")


def test_module_never_removes_or_renames():
    tree = ast.parse(Path(files.__file__).read_text(encoding="utf-8"))
    used, imported = set(), set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            imported.add((node.module or "").split(".")[0])
        if isinstance(node, ast.Attribute):
            used.add(node.attr)
        elif isinstance(node, ast.Name):
            used.add(node.id)
        elif isinstance(node, ast.alias):
            used.add(node.name.rsplit(".", 1)[-1])
    assert "mkdir" in used, "哨兵：掃描沒掃到東西"
    assert used & {"unlink", "remove", "rename", "replace", "link", "rmdir", "rmtree", "move", "removedirs",
                   "renames", "truncate"} == set()
    assert "os" in imported, "哨兵：沒掃到匯入"
    assert "shutil" not in imported


def test_dispatch_root_defaults_next_to_config(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEDGE_CONFIG_PATH", str(tmp_path / "cfg" / "config.json"))
    monkeypatch.delenv("FLEDGE_DISPATCH_DIR")
    assert files.dispatch_root() == tmp_path / "cfg" / "dispatch"
    monkeypatch.setenv("FLEDGE_DISPATCH_DIR", str(tmp_path / "other"))
    assert files.dispatch_root() == tmp_path / "other"
    # 相對路徑：總調度在別的資料夾裡跑，寫進前言的要是同一個地方。兩個來源都一樣
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("FLEDGE_DISPATCH_DIR")
    monkeypatch.setenv("FLEDGE_CONFIG_PATH", "local/config.json")
    assert files.dispatch_root() == Path.cwd() / "local" / "dispatch" and files.dispatch_root().is_absolute()
    monkeypatch.setenv("FLEDGE_DISPATCH_DIR", "nearby/dispatch")
    assert files.dispatch_root() == Path.cwd() / "nearby" / "dispatch" and files.dispatch_root().is_absolute()


def test_new_id_is_a_legal_id():
    a, b = files.new_id("r-"), files.new_id("r-")
    assert a != b
    assert re.fullmatch(r"r-[0-9a-f]{12}", a)
    assert re.fullmatch(r"[0-9a-f]{7}", files.new_id(length=7))
    assert files.ID_RE.fullmatch(a)


def test_full_length_brief_fits_even_when_ascii_escaped(root):
    # 寫檔端用 ASCII 跳脫時，一個 emoji 佔 12 bytes：字數沒超過上限的請求不能因為檔案大小被拒
    body = {"id": "p1", "project": "/work/demo", "title": "t", "brief": "\U0001F600" * limits.BRIEF_MAX}
    data = json.dumps(body).encode("ascii")
    _put(_proposals(root), "p1.json", data)
    one = files.read_request("proposals", "p1", "r1")
    assert (one.status, len(one.data)) == ("ok", len(data))
    assert schema.parse_request("p1", one.data, needs_project=True).problem is None
