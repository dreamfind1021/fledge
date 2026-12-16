import json
import sys
import time

import pytest

from fledge_sidecar.api.workstation_status import (
    STATUS_TIMEOUT_SECONDS, WorkstationMode, WorkstationStatusError, run_workstation_status,
)

# 假的 admin/workstation.py：照 cwd 裡的 mode.txt 決定輸出，並把看到的 argv、env、cwd 寫進 seen.json
_FAKE_STATUS = r'''
import json, os, pathlib, sys, time
here = pathlib.Path.cwd()
(here / "seen.json").write_text(json.dumps({"argv": sys.argv, "env": dict(os.environ), "cwd": str(here)}))
mode = (here / "mode.txt").read_text().strip()
out = {
    "sensitive": {"mode": {"name": "sensitive", "session": {"id": "s-123"}}},
    "maintenance": {"mode": {"name": "maintenance", "session": None}},
    "intid": {"mode": {"name": "sensitive", "session": {"id": 5}}},
    "noname": {"mode": {"problems": []}},
    "emptyname": {"mode": {"name": ""}},
    "listmode": {"mode": []},
}
if mode == "sleep":
    time.sleep(30)
if mode == "fail":
    sys.exit(2)
if mode == "garbage":
    print("warning: something")
    print(json.dumps(out["sensitive"]))
    sys.exit(0)
print(json.dumps(out[mode]))
'''


def _env(tmp_path):
    # 假路徑放在 tmp_path 底下，內容與面板那組環境同形
    home = tmp_path / "h"
    return {"HOME": str(home), "PATH": "/usr/bin:/bin", "LOCALAI_HOME": str(home / "lh"),
            "PYTHONIOENCODING": "utf-8"}


def _repo(tmp_path, mode):
    repo = tmp_path / "lw"
    (repo / "admin").mkdir(parents=True)
    (repo / "admin" / "workstation.py").write_text(_FAKE_STATUS)
    (repo / "mode.txt").write_text(mode)
    return repo


def test_reads_mode_and_session_id_with_only_the_given_env(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEDGE_TOKEN", "secret")
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", "/x")
    env = _env(tmp_path)
    repo = _repo(tmp_path, "sensitive")
    assert run_workstation_status(sys.executable, str(repo), env) == WorkstationMode("sensitive", "s-123")
    seen = json.loads((repo / "seen.json").read_text())
    assert seen["argv"] == ["admin/workstation.py", "status", "--json"]
    assert seen["cwd"] == str(repo.resolve())
    assert {k: seen["env"][k] for k in env} == env
    # 子程序自己加的只有這兩個：Python 的 C locale 強制（PEP 538）與 macOS CoreFoundation
    assert set(seen["env"]) <= set(env) | {"LC_CTYPE", "__CF_USER_TEXT_ENCODING"}


def test_maintenance_has_no_session(tmp_path):
    repo = _repo(tmp_path, "maintenance")
    assert run_workstation_status(sys.executable, str(repo), _env(tmp_path)) == WorkstationMode("maintenance", None)


def test_non_string_session_id_becomes_none(tmp_path):
    repo = _repo(tmp_path, "intid")
    assert run_workstation_status(sys.executable, str(repo), _env(tmp_path)) == WorkstationMode("sensitive", None)


@pytest.mark.parametrize("mode", ["fail", "garbage", "noname", "emptyname", "listmode"])
def test_bad_runs_raise(tmp_path, mode):
    with pytest.raises(WorkstationStatusError):
        run_workstation_status(sys.executable, str(_repo(tmp_path, mode)), _env(tmp_path))


def test_missing_python_raises(tmp_path):
    with pytest.raises(WorkstationStatusError):
        run_workstation_status(str(tmp_path / "nope"), str(_repo(tmp_path, "sensitive")), _env(tmp_path))


def test_timeout_raises_without_waiting_for_the_child(tmp_path):
    started = time.monotonic()
    with pytest.raises(WorkstationStatusError):
        run_workstation_status(sys.executable, str(_repo(tmp_path, "sleep")), _env(tmp_path), timeout=1.0)
    assert time.monotonic() - started < 10


def test_default_timeout_is_15_seconds():
    assert STATUS_TIMEOUT_SECONDS == 15.0
