import plistlib
import sys
import textwrap
import time
from pathlib import Path

import pytest

from conftest import make_fake_workstation_repo as _repo
from fledge_sidecar.pty_bridge import PtyBridge
from fledge_sidecar.vault.workstation import (
    PANEL_PATH, SHELL_WRAPPER, VaultSettings, panel_env, parse_vault, read_panel_paths,
    validate_vault, vault_env_remove, vault_pi_argv,
)


def test_parse_vault_empty_means_off():
    assert parse_vault({}) == VaultSettings(enabled=False, repo="", python="", localai_home="")


def test_parse_vault_reads_fields_and_ignores_extra_keys():
    raw = {"enabled": True, "repo": "/r", "python": "/p", "localai_home": "", "x": 1}
    assert parse_vault(raw) == VaultSettings(True, "/r", "/p", "")


@pytest.mark.parametrize("raw", [[], "on", None, {"enabled": "true"}, {"enabled": 1},
                                 {"enabled": True, "repo": 5}, {"enabled": True, "python": None},
                                 {"repo": "/r", "python": "/p", "localai_home": ""}, {"x": 1}])
def test_parse_vault_rejects_malformed(raw):
    with pytest.raises(ValueError):
        parse_vault(raw)


def test_validate_vault_accepts_good_settings(tmp_path):
    assert validate_vault(VaultSettings(True, str(_repo(tmp_path)), sys.executable, "")) is None


def test_validate_vault_reports_the_first_bad_field(tmp_path):
    repo = _repo(tmp_path)
    ok = {"enabled": True, "repo": str(repo), "python": sys.executable, "localai_home": ""}
    assert validate_vault(VaultSettings(**{**ok, "repo": "lw", "python": "x"})) == "vault_repo_invalid"
    (repo / "scripts" / "agent.py").unlink()
    assert validate_vault(VaultSettings(**ok)) == "vault_repo_invalid"
    (repo / "scripts" / "agent.py").mkdir()                 # 同名但是資料夾
    assert validate_vault(VaultSettings(**ok)) == "vault_repo_invalid"
    good = {**ok, "repo": str(_repo(tmp_path / "b"))}
    assert validate_vault(VaultSettings(**{**good, "python": str(tmp_path)})) == "vault_python_invalid"
    noexec = tmp_path / "python"
    noexec.write_text("")
    noexec.chmod(0o644)
    assert validate_vault(VaultSettings(**{**good, "python": str(noexec)})) == "vault_python_invalid"
    assert validate_vault(VaultSettings(**{**good, "python": "python3"})) == "vault_python_invalid"
    dangling = tmp_path / "dangling"
    dangling.symlink_to(tmp_path / "nowhere")
    assert validate_vault(VaultSettings(**{**good, "python": str(dangling)})) == "vault_python_invalid"
    assert validate_vault(VaultSettings(**{**good, "localai_home": "relative-home"})) == "vault_localai_home_invalid"


def test_validate_vault_rejects_nul_bytes_with_the_field_code(tmp_path):   # Codex C8：NUL 讓 os.stat 拋 ValueError
    good = {"enabled": True, "repo": str(_repo(tmp_path)), "python": sys.executable, "localai_home": ""}
    assert validate_vault(VaultSettings(**{**good, "repo": good["repo"] + "\x00x"})) == "vault_repo_invalid"
    assert validate_vault(VaultSettings(**{**good, "python": sys.executable + "\x00x"})) == "vault_python_invalid"
    assert validate_vault(VaultSettings(**{**good, "localai_home": "/tmp/h\x00x"})) == "vault_localai_home_invalid"


def test_symlinked_venv_python_is_valid_and_argv_keeps_the_link(tmp_path):   # Review Focus 2
    link = tmp_path / "venv" / "bin" / "python"
    link.parent.mkdir(parents=True)
    link.symlink_to(sys.executable)
    s = VaultSettings(True, str(_repo(tmp_path)), str(link), "")
    assert validate_vault(s) is None
    assert vault_pi_argv(s, "proj-a") == ["/bin/sh", "-c", '"$@"; rc=$?; exit $rc', "sh",
                                          str(link), "scripts/agent.py", "pi", "--workspace", "proj-a"]


def test_panel_env_omits_an_empty_localai_home(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    assert panel_env(VaultSettings(True, "/r", "/p", "")) == {
        "HOME": str(tmp_path), "PATH": "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        "PYTHONIOENCODING": "utf-8"}
    assert panel_env(VaultSettings(True, "/r", "/p", "/x/lh"))["LOCALAI_HOME"] == "/x/lh"
    assert PANEL_PATH == "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"


def test_vault_env_remove_drops_an_inherited_localai_home_only_when_empty():
    assert vault_env_remove(VaultSettings(True, "/r", "/p", "")) == [
        "CLAUDE_CONFIG_DIR", "PI_PROGRAM_STATUS", "LOCALAI_HOME"]
    assert vault_env_remove(VaultSettings(True, "/r", "/p", "/x/lh")) == [
        "CLAUDE_CONFIG_DIR", "PI_PROGRAM_STATUS"]


def test_read_panel_paths(tmp_path):
    plist = tmp_path / "Info.plist"
    plist.write_bytes(plistlib.dumps({"WorkstationRepo": "/r", "WorkstationPython": "/p",
                                      "WorkstationLocalAIHome": "/h", "CFBundleName": "x"}))
    assert read_panel_paths(plist) == {"repo": "/r", "python": "/p", "localai_home": "/h"}
    plist.write_bytes(plistlib.dumps({"WorkstationRepo": "/r"}))
    assert read_panel_paths(plist) is None
    plist.write_bytes(b"not a plist")
    assert read_panel_paths(plist) is None
    plist.write_bytes(b'<?xml version="1.0"?><plist><dict>')       # 截斷的 XML：expat 拋 ExpatError
    assert read_panel_paths(plist) is None
    assert read_panel_paths(tmp_path / "missing.plist") is None


# 包一層的真 PTY 測試（設計 §6.4、§11 第 1 點、主對話決定 1）。假 agent 跟保險室 Pi 的外層一樣把 SIGHUP、
# SIGINT 記下來不死，收到之後睡得比 ptyprocess 的 SIGHUP→SIGKILL 升級（約 0.4 秒）久才寫完成標記
_FAKE_AGENT = textwrap.dedent('''
    import pathlib, signal, sys, time
    out = pathlib.Path(sys.argv[1])
    got = []
    signal.signal(signal.SIGHUP, lambda *_: got.append("HUP"))
    signal.signal(signal.SIGINT, lambda *_: got.append("INT"))
    (out / "ready").write_text("1")
    while not got:
        time.sleep(0.05)
    time.sleep(1.5)
    (out / "done").write_text(",".join(got))
''')


def _spawn_then_close_tab(tmp_path: Path, argv: list[str]) -> None:
    bridge = PtyBridge()
    session = bridge.create_session(command=argv, cwd=str(tmp_path), env_overrides={})
    deadline = time.monotonic() + 10
    while not (tmp_path / "ready").exists():
        assert time.monotonic() < deadline, "假 agent 沒在時限內裝好處理器"
        time.sleep(0.05)
    bridge.close_session(session.session_id)        # 等於使用者關掉分頁


def test_wrapper_lets_the_agent_finish_its_cleanup_after_the_tab_closes(tmp_path):
    script = tmp_path / "fake_agent.py"
    script.write_text(_FAKE_AGENT)
    _spawn_then_close_tab(tmp_path, [*SHELL_WRAPPER, sys.executable, str(script), str(tmp_path)])
    deadline = time.monotonic() + 10
    while not (tmp_path / "done").exists():
        assert time.monotonic() < deadline, "收尾被砍掉了（shell 沒留在中間？）"
        time.sleep(0.05)
    assert (tmp_path / "done").read_text().startswith("HUP")


def test_without_the_wrapper_the_cleanup_is_killed(tmp_path):     # 證明上一條測得出失敗
    script = tmp_path / "fake_agent.py"
    script.write_text(_FAKE_AGENT)
    _spawn_then_close_tab(tmp_path, [sys.executable, str(script), str(tmp_path)])
    time.sleep(3.0)
    assert not (tmp_path / "done").exists()
