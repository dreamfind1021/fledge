import json
import os
import select
import stat
import subprocess
import sys
import textwrap
from dataclasses import dataclass
from pathlib import Path

import pytest
from fastapi.testclient import TestClient


@pytest.fixture(autouse=True)
def _default_test_unauth(monkeypatch):
    """預設讓所有測試以 opt-out（無認證）跑——既有測試不必逐一帶 token。
    要測 enforced 的測試自行 monkeypatch.delenv('FLEDGE_TEST_UNAUTH') + setenv('FLEDGE_TOKEN')。"""
    monkeypatch.setenv("FLEDGE_TEST_UNAUTH", "1")


@pytest.fixture(autouse=True)
def _no_codex_account_poll(monkeypatch):
    """app 的 lifespan 會起 Codex 帳號用量的背景更新；測試預設一律不起，不得啟動真的 codex、打到 OpenAI
    （spec 5.4）。要測背景更新本身的測試自行 monkeypatch.delenv('FLEDGE_TEST_NO_CODEX_POLL')。"""
    monkeypatch.setenv("FLEDGE_TEST_NO_CODEX_POLL", "1")


@pytest.fixture(autouse=True)
def _no_real_pi_home(monkeypatch, tmp_path):
    """`scan_all`／`_scan_sync` 會掃 Pi 的 session 目錄（Pi spec §6.1 #9／#12）；測試預設指到空的 tmp，
    不得掃到開發機真的 `~/.pi/agent`（會讓 recent／用量隨本機資料飄）。要測 Pi 的測試自己再 setenv。"""
    monkeypatch.setenv("FLEDGE_PI_HOME", str(tmp_path / "no-pi-home"))


@pytest.fixture(autouse=True)
def _no_real_dispatch_dir(monkeypatch, tmp_path):
    """調度資料夾預設指到空的 tmp，不得讀寫開發機真的 `~/.fledge/dispatch`。要測調度的測試自己再 setenv。"""
    monkeypatch.setenv("FLEDGE_DISPATCH_DIR", str(tmp_path / "no-dispatch"))


@pytest.fixture(autouse=True)
def _no_real_attention_query():
    """讀調度狀態會在背景問 `claude agents --json`；測試一律問不到，不得執行真的 claude，也不會動到假的 claude。
    要測查詢本身的測試自己換掉 `attention.find_command`。

    不用 monkeypatch：它在測試結束時還原，晚一拍才跑到的背景查詢就會執行真的那個。"""
    module = sys.modules.get("fledge_sidecar.dispatch.attention")
    if module is not None:
        module.find_command = lambda: None


def _reset_dispatch_registry() -> None:
    # 已經載入才重設：為了重設而匯入，會讓沒用到調度的測試也付匯入的時間，還會改變匯入順序
    module = sys.modules.get("fledge_sidecar.dispatch.registry")
    if module is not None:
        module.reset_for_tests()
    module = sys.modules.get("fledge_sidecar.dispatch.attention")
    if module is not None:
        module.shutdown()                # 前一條測試的查詢可能還在跑
        module.reset_for_tests()


@pytest.fixture(autouse=True)
def _fresh_dispatch_registry():
    """調度登記表整個程序共用一份。`with TestClient(...)` 結束時會把它標成正在關閉，不清掉的話，
    之後每條測試都開不了工；前一條開過的一輪也會留下來。"""
    _reset_dispatch_registry()
    yield
    _reset_dispatch_registry()


# 假 codex：講 app-server 同一套 JSON-RPC 的 Python 腳本（test_codex_usage 與 test_codex_account_poll 共用，
# 出現第二個使用點才抽進來，比照 make_staging）。FAKE_CODEX_MODE：normal／noise（夾雜通知與非 JSON 行）／
# silent（不讀 stdin、睡 60 秒）／exit-after-init／hang-usage（account/usage/read 不回，寫 FAKE_CODEX_MARKER 後
# 繼續讀 stdin，EOF 才結束——跟真的 app-server 一樣）。
FAKE_CODEX = r'''#!%(py)s
import json, os, sys, time
mode = os.environ.get("FAKE_CODEX_MODE", "normal")
out = os.environ.get("FAKE_CODEX_OUT")
if out:
    with open(out, "w") as f:
        json.dump({"pid": os.getpid(), "CODEX_HOME": os.environ.get("CODEX_HOME"), "argv": sys.argv[1:]}, f)
if mode == "silent":
    time.sleep(60); sys.exit(0)
def emit(o): sys.stdout.write(json.dumps(o) + "\n"); sys.stdout.flush()
for line in sys.stdin:
    try: m = json.loads(line)
    except json.JSONDecodeError: continue
    if "id" not in m: continue                          # 通知（initialized）不回
    if mode == "noise":
        sys.stdout.write("warning: something on stdout\n"); sys.stdout.flush()
        emit({"jsonrpc": "2.0", "method": "remoteControl/status/changed", "params": {"status": "disabled"}})
    if m["method"] == "initialize":
        emit({"jsonrpc": "2.0", "id": m["id"], "result": {"userAgent": "fake", "codexHome": os.environ.get("CODEX_HOME")}})
        if mode == "exit-after-init": sys.exit(0)
    elif m["method"] == "account/read":
        emit({"jsonrpc": "2.0", "id": m["id"], "result": {"account": {"type": "chatgpt", "planType": "plus"}, "requiresOpenaiAuth": True}})
    elif m["method"] == "account/rateLimits/read":
        emit({"jsonrpc": "2.0", "id": m["id"], "result": {"accountId": "acc-fake", "rateLimits": {"planType": "plus",
              "primary": {"usedPercent": 12, "windowDurationMins": 300, "resetsAt": 1789408745}, "secondary": None}}})
    elif m["method"] == "account/usage/read" and mode == "hang-usage":
        open(os.environ["FAKE_CODEX_MARKER"], "w").close()       # 通知測試：已經卡在這裡，不回、繼續讀 stdin 直到 EOF
    elif m["method"] == "account/usage/read":
        emit({"jsonrpc": "2.0", "id": m["id"], "result": {"dailyUsageBuckets": [{"startDate": "2026-10-21", "tokens": 7}],
              "summary": {"lifetimeTokens": 7}}})
    elif m["method"] == "model/list":
        emit({"jsonrpc": "2.0", "id": m["id"], "result": {"data": [{"id": "m", "model": "gpt-fake", "isDefault": True}],
              "nextCursor": None}})
    else:
        emit({"jsonrpc": "2.0", "id": m["id"], "error": {"code": -32601, "message": "method not found"}})
'''


@pytest.fixture
def fake_codex(tmp_path, monkeypatch):
    """PATH 上放一支講同一套協定的假 codex；回 (執行檔路徑, 它會寫 pid／env 的檔案)。"""
    script = tmp_path / "bin" / "codex"
    script.parent.mkdir()
    script.write_text(FAKE_CODEX % {"py": sys.executable}, encoding="utf-8")
    script.chmod(script.stat().st_mode | stat.S_IXUSR)
    out = tmp_path / "fake-codex-out.json"
    monkeypatch.setenv("FAKE_CODEX_OUT", str(out))
    home = tmp_path / ".codex"
    home.mkdir()
    return script, out, home


def make_staging(base: Path, *, home: str = "/Users/olduser") -> Path:
    """造一份最小的展開目錄（含 manifest），比照 backup-claude.sh 的產出佈局。

    test_install 與 test_restore_routes 共用（出現第二個使用點才抽進來）。"""
    root = base / "staging"
    (root / "accounts" / "work" / "skills").mkdir(parents=True)
    (root / "accounts" / "work" / "skills" / "a.md").write_text("SKILL", encoding="utf-8")
    (root / "accounts" / "work" / "CLAUDE.md").write_text("RULES", encoding="utf-8")
    (root / "manifest.json").write_text(json.dumps({
        "format": 1,
        "created": "20260731-1200",
        "host": "old-mac",
        "home": home,
        "accounts": {"work": f"{home}/.claude"},
        "extra": {},
        "excludes_credentials": True,
    }), encoding="utf-8")
    return root


_SIDECAR_ROOT = Path(__file__).parents[1]

# install 子行程：在指定窗口停住等父行程送 SIGKILL。停頓點靠臨時替換函式達成，
# production 不動。`test_install_interrupt`（模組層恢復契約）與 `test_restore_routes`
# （route 的殘骸回報端到端）共用——出現第二個使用點才抽進來，比照 `make_staging`。
_INSTALL_BARRIER_CHILD = textwrap.dedent('''
    import os
    import sys
    import time

    stage, fifo, src, tgt = sys.argv[1:5]

    from fledge_sidecar.backup import install as inst
    from fledge_sidecar.setup import safe_fs

    def _reach():
        """通知父行程「我到窗口了」，然後停住——這個函式永遠不返回。"""
        with open(fifo, "w", encoding="utf-8") as fh:
            fh.write(stage)
        while True:
            time.sleep(3600)

    if stage in ("after_temp", "after_link"):
        _real_link = safe_fs.os.link

        def _link(temp_name, name, **kwargs):
            # 只在指定的那個檔案上停，才有確定性（scandir 順序不保證）
            if name != "CLAUDE.md":
                return _real_link(temp_name, name, **kwargs)
            if stage == "after_temp":
                _reach()                 # 暫存檔已完整落盤，最終名還沒出現
            result = _real_link(temp_name, name, **kwargs)
            _reach()                     # after_link：最終名已在，暫存檔還沒清
            return result

        safe_fs.os.link = _link
    elif stage == "before_links":
        _real_publish = inst._publish_links

        def _publish(*args, **kwargs):
            _reach()                     # 第一階段全部發布完，第一條 symlink 之前
            return _real_publish(*args, **kwargs)

        inst._publish_links = _publish

    inst.install(inst.plan(src, {"work": {"config_dir": tgt, "label": ""}}))
''')


def spawn_install_until_barrier(tmp_path: Path, src: Path, tgt: Path,
                                stage: str) -> subprocess.Popen:
    """起 install 子行程，等它真的走到 `stage` 才返回。

    **不能用 monkeypatch 拋例外代替 SIGKILL**：例外走得到 Python 的清理邏輯，硬中斷
    走不到，而後者正是要防的失敗模式。barrier 讓停頓點有確定性——靠 sleep 或輪詢會有
    排程競態，可能在寫入前或發布後才殺掉，斷言照樣通過卻完全沒覆蓋恢復路徑。"""
    fifo = tmp_path / f"barrier-{stage}.fifo"
    os.mkfifo(fifo)
    script = tmp_path / f"child-{stage}.py"
    script.write_text(_INSTALL_BARRIER_CHILD, encoding="utf-8")
    env = {
        **os.environ,
        "PYTHONPATH": str(_SIDECAR_ROOT),
        "PYTHONDONTWRITEBYTECODE": "1",
    }
    proc = subprocess.Popen(
        [sys.executable, str(script), stage, str(fifo), str(src), str(tgt)],
        env=env)
    # 讀端先開起來（O_NONBLOCK 即使還沒有 writer 也立即返回），子行程的寫端才不會卡住。
    # select 帶超時：子行程若在抵達窗口前就早夭，測試要失敗而不是永久掛住。
    fd = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)
    try:
        ready, _, _ = select.select([fd], [], [], 30)
        if not ready:
            proc.kill()
            proc.wait(timeout=10)
            raise AssertionError(f"子行程未在時限內抵達窗口 {stage}")
        assert os.read(fd, 64).decode("utf-8").strip() == stage
    finally:
        os.close(fd)
    return proc


def make_fake_workstation_repo(base: Path) -> Path:
    """造一個假的地端工作站 repo（只有兩個空檔，驗路徑用）。

    test_vault_workstation 與 make_vault_env 共用。"""
    repo = base / "lw"
    (repo / "admin").mkdir(parents=True)
    (repo / "scripts").mkdir()
    (repo / "admin" / "workstation.py").write_text("")
    (repo / "scripts" / "agent.py").write_text("")
    return repo


@dataclass
class VaultEnv:
    root: Path
    repo: Path
    config_path: Path

    def project(self, name: str) -> str:
        return str((self.root / name).resolve())


def make_vault_env(tmp_path, monkeypatch, *, projects=("proj-a",), vault="on",
                   overrides=None) -> VaultEnv:
    """保險室判斷／路由測試共用：tmp 裡的設定檔、專案根目錄與假工作站 repo。

    vault="on" 寫入開關並建記號檔（同真的打開開關）；"omit" 不寫這個鍵；
    其他值原樣寫進去（含 None → null）。"""
    from fledge_sidecar.app_config import vault_marker_path

    root = tmp_path / "root"
    for name in projects:
        (root / name).mkdir(parents=True)
    if not projects:
        root.mkdir(parents=True)
    repo = make_fake_workstation_repo(tmp_path)
    config_path = tmp_path / "config.json"
    data = {
        "accounts": {"work": {"config_dir": str(tmp_path / "fake-claude"), "label": ""}},
        "roots": [{"path": str(root), "default_account": "work"}],
        "project_overrides": overrides or {},
    }
    if vault == "on":
        data["vault"] = {"enabled": True, "repo": str(repo), "python": sys.executable,
                         "localai_home": ""}
        vault_marker_path(config_path).touch()
    elif vault != "omit":
        data["vault"] = vault
    config_path.write_text(json.dumps(data), encoding="utf-8")
    monkeypatch.setenv("FLEDGE_CONFIG_PATH", str(config_path))
    return VaultEnv(root=root, repo=repo, config_path=config_path)


class StatusSeq:
    """依序回答狀態指令的假 runner；取完還被呼叫就失敗。"""

    def __init__(self, *items):
        self._items = list(items)
        self.calls: list[tuple[str, str, dict]] = []

    def __call__(self, python, repo, env):
        from fledge_sidecar.api.workstation_status import WorkstationMode

        self.calls.append((python, repo, dict(env)))
        if not self._items:
            raise AssertionError("多呼叫了狀態指令")
        item = self._items.pop(0)
        if isinstance(item, Exception):
            raise item
        if isinstance(item, str):
            return WorkstationMode(item, None)
        return WorkstationMode(item[0], item[1])


def pi_client(monkeypatch, seq: StatusSeq) -> TestClient:
    """注入假狀態指令的 TestClient（test_pi_routes 與 test_sessions 共用）。"""
    from fledge_sidecar.api import workstation_status
    from fledge_sidecar.app import create_app

    monkeypatch.setattr(workstation_status, "run_workstation_status", seq)
    return TestClient(create_app())
