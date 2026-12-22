import json
import os
import sys

import pytest

from conftest import StatusSeq, make_vault_env
from fledge_sidecar.api.workstation_status import WorkstationStatusError
from fledge_sidecar.app_config import vault_marker_path
from fledge_sidecar.vault.judge import PiRoute, RouteError, judge_route
from fledge_sidecar.vault.workstation import panel_env, parse_vault


def _code(fn) -> str:
    with pytest.raises(RouteError) as exc:
        fn()
    return exc.value.code


def test_missing_config_is_unreadable_and_never_asks(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch)
    env.config_path.unlink()
    seq = StatusSeq()
    assert _code(lambda: judge_route(env.project("proj-a"), run_status=seq)) == "config_unreadable"
    assert seq.calls == []


def test_broken_json_is_unreadable(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch)
    env.config_path.write_text("{", encoding="utf-8")
    assert _code(lambda: judge_route(env.project("proj-a"), run_status=StatusSeq())) == "config_unreadable"


@pytest.mark.parametrize("vault", [{"enabled": "true"}, [], None, {"enabled": True, "repo": 1},
                                   {"repo": "/r", "python": "/p", "localai_home": ""}])
def test_malformed_vault_section_is_unreadable_not_off(tmp_path, monkeypatch, vault):   # Review Focus 1
    env = make_vault_env(tmp_path, monkeypatch, vault=vault)
    assert _code(lambda: judge_route(env.project("proj-a"), run_status=StatusSeq())) == "config_unreadable"


def test_switch_off_is_normal_without_asking_or_checking_paths(tmp_path, monkeypatch):
    seq = StatusSeq()
    env = make_vault_env(tmp_path, monkeypatch, vault="omit")
    route = judge_route(env.project("proj-a"), run_status=seq)
    assert route == PiRoute("normal") and route.checked_mode is False
    env2 = make_vault_env(tmp_path / "2", monkeypatch,
                          vault={"enabled": False, "repo": "relative", "python": "nope"})
    assert judge_route(env2.project("proj-a"), run_status=seq) == PiRoute("normal")
    assert seq.calls == []


def test_switch_reads_off_but_the_marker_is_there_is_unreadable(tmp_path, monkeypatch):   # 計劃審查第 3 條
    env = make_vault_env(tmp_path, monkeypatch)                  # 開關打開，記號在
    data = json.loads(env.config_path.read_text(encoding="utf-8"))
    del data["vault"]                                             # 設定檔被別的存檔重建成沒有開關
    env.config_path.write_text(json.dumps(data), encoding="utf-8")
    seq = StatusSeq()
    assert _code(lambda: judge_route(env.project("proj-a"), run_status=seq)) == "config_unreadable"
    vault_marker_path(env.config_path).unlink()
    vault_marker_path(env.config_path).symlink_to(tmp_path / "nowhere")   # 壞掉的連結也算在
    assert _code(lambda: judge_route(env.project("proj-a"), run_status=seq)) == "config_unreadable"
    assert seq.calls == []


def test_a_marker_that_cannot_be_checked_is_unreadable(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch, vault="omit")
    real = os.lstat

    def denied(p, *a, **k):
        if os.fspath(p).endswith("vault-enabled"):
            raise PermissionError(13, "denied")
        return real(p, *a, **k)
    monkeypatch.setattr(os, "lstat", denied)
    assert _code(lambda: judge_route(env.project("proj-a"), run_status=StatusSeq())) == "config_unreadable"


def test_bad_paths_with_the_switch_on_never_ask(tmp_path, monkeypatch):
    seq = StatusSeq()
    env = make_vault_env(tmp_path, monkeypatch,
                         vault={"enabled": True, "repo": "relative", "python": sys.executable})
    assert _code(lambda: judge_route(env.project("proj-a"), run_status=seq)) == "vault_config_invalid"
    assert seq.calls == []


def test_status_failure_is_mode_unknown(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch)
    seq = StatusSeq(WorkstationStatusError("boom"))
    assert _code(lambda: judge_route(env.project("proj-a"), run_status=seq)) == "mode_unknown"


def test_maintenance_is_normal_after_asking_with_the_panel_env(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch)
    seq = StatusSeq("maintenance")
    route = judge_route(env.project("proj-a"), run_status=seq)
    assert route == PiRoute("normal") and route.checked_mode is True
    vault = parse_vault(json.loads(env.config_path.read_text(encoding="utf-8"))["vault"])
    assert seq.calls == [(sys.executable, str(env.repo), panel_env(vault))]


def test_sensitive_is_vault_with_session_and_workspace(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch)
    route = judge_route(env.project("proj-a"), run_status=StatusSeq(("sensitive", "s-1")))
    assert route == PiRoute("vault", "s-1", "proj-a")
    assert route.settings is not None and route.settings.repo == str(env.repo)


@pytest.mark.parametrize("name", ["attention", "exit_now", "frozen"])
def test_any_other_mode_name_is_vault(tmp_path, monkeypatch, name):
    env = make_vault_env(tmp_path, monkeypatch)
    assert judge_route(env.project("proj-a"), run_status=StatusSeq((name, None))) == PiRoute("vault", None, "proj-a")


def test_vault_with_an_underivable_project_is_workspace_unset(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch, projects=("會議",))
    seq = StatusSeq(("sensitive", "s-1"))
    assert _code(lambda: judge_route(env.project("會議"), run_status=seq)) == "workspace_unset"


def test_manual_workspace_found_through_symlinked_root(tmp_path, monkeypatch):   # Review Focus 3
    env = make_vault_env(tmp_path, monkeypatch, projects=("proj-x",))
    link = tmp_path / "link"
    link.symlink_to(env.root)
    data = json.loads(env.config_path.read_text(encoding="utf-8"))
    data["roots"] = [{"path": str(link), "default_account": "work"}]
    data["project_overrides"] = {env.project("proj-x"): {"vault_workspace": "custom-x"}}
    env.config_path.write_text(json.dumps(data), encoding="utf-8")
    route = judge_route(str(link / "proj-x"), run_status=StatusSeq(("sensitive", "s-1")))
    assert route.workspace == "custom-x"


def test_every_call_asks_again(tmp_path, monkeypatch):   # 不快取（設計 §10）
    env = make_vault_env(tmp_path, monkeypatch)
    seq = StatusSeq("maintenance", ("sensitive", "s-1"))
    assert judge_route(env.project("proj-a"), run_status=seq).route == "normal"
    assert judge_route(env.project("proj-a"), run_status=seq).route == "vault"
    assert len(seq.calls) == 2


# ── config_unreadable 留下讀取錯誤的種類（票 64）：只記種類，不記路徑 ──────────────

JUDGE_LOGGER = "fledge_sidecar.vault.judge"


def _unreadable_logs(caplog) -> list[str]:
    return [r.getMessage() for r in caplog.records if r.name == JUDGE_LOGGER and r.levelname == "WARNING"]


def test_missing_config_logs_the_errno_not_the_path(tmp_path, monkeypatch, caplog):
    env = make_vault_env(tmp_path, monkeypatch)
    env.config_path.unlink()
    with caplog.at_level("WARNING", logger=JUDGE_LOGGER):
        _code(lambda: judge_route(env.project("proj-a"), run_status=StatusSeq()))
    assert _unreadable_logs(caplog) == ["pi route: config_unreadable (config: ENOENT)"]
    assert str(tmp_path) not in caplog.text


def test_broken_json_logs_the_exception_class(tmp_path, monkeypatch, caplog):
    env = make_vault_env(tmp_path, monkeypatch)
    env.config_path.write_text("{", encoding="utf-8")
    with caplog.at_level("WARNING", logger=JUDGE_LOGGER):
        _code(lambda: judge_route(env.project("proj-a"), run_status=StatusSeq()))
    assert _unreadable_logs(caplog) == ["pi route: config_unreadable (config: JSONDecodeError)"]


def test_a_marker_that_cannot_be_checked_logs_the_errno(tmp_path, monkeypatch, caplog):
    env = make_vault_env(tmp_path, monkeypatch, vault="omit")
    real = os.lstat

    def denied(p, *a, **k):
        if os.fspath(p).endswith("vault-enabled"):
            raise PermissionError(13, "denied", os.fspath(p))
        return real(p, *a, **k)
    monkeypatch.setattr(os, "lstat", denied)
    with caplog.at_level("WARNING", logger=JUDGE_LOGGER):
        _code(lambda: judge_route(env.project("proj-a"), run_status=StatusSeq()))
    assert _unreadable_logs(caplog) == ["pi route: config_unreadable (marker: EACCES)"]
    assert str(tmp_path) not in caplog.text


def test_a_marker_present_while_the_switch_reads_off_logs_its_own_kind(tmp_path, monkeypatch, caplog):
    env = make_vault_env(tmp_path, monkeypatch, vault="omit")
    vault_marker_path(env.config_path).touch()
    with caplog.at_level("WARNING", logger=JUDGE_LOGGER):
        _code(lambda: judge_route(env.project("proj-a"), run_status=StatusSeq()))
    assert _unreadable_logs(caplog) == ["pi route: config_unreadable (marker: present_while_off)"]
