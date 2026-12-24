import json
import sys
import threading
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from conftest import make_vault_env
from fledge_sidecar.app import create_app
from fledge_sidecar.app_config import AppConfig, vault_marker_path
from fledge_sidecar.dispatch import view
from fledge_sidecar.dispatch.registry import registry
from fledge_sidecar.routes import config as config_routes
from test_dispatch_registry import Background, FakeSession


def _write_config(tmp_path: Path, monkeypatch):
    cfg_path = tmp_path / "config.json"
    cfg_path.write_text(
        json.dumps(
            {
                "version": 1,
                "roots": [{"path": "/root-a", "default_account": "work"}],
                "accounts": {
                    "work": {"config_dir": "~/.claude", "label": "工作"},
                    "personal": {"config_dir": "~/.claude-tc", "label": "私人"},
                },
                "manual_projects": [],
                "project_overrides": {},
                "ui": {"theme": "dark"},
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("FLEDGE_CONFIG_PATH", str(cfg_path))
    return cfg_path


def test_get_config(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    resp = client.get("/api/config")
    assert resp.status_code == 200
    assert resp.json()["roots"] == [{"path": "/root-a", "default_account": "work"}]


def test_add_and_remove_root(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    d = tmp_path / "root-b"
    d.mkdir()
    client = TestClient(create_app())
    resp = client.post("/api/config/roots", json={"path": str(d), "account": "personal"})
    assert resp.status_code == 200
    assert {"path": str(d.resolve()), "default_account": "personal"} in resp.json()["roots"]

    resp = client.request("DELETE", "/api/config/roots", json={"path": str(d)})
    assert resp.status_code == 200
    assert all(r["path"] != str(d.resolve()) for r in resp.json()["roots"])


def test_set_root_account(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    resp = client.patch("/api/config/roots", json={"path": "/root-a", "account": "personal"})
    assert resp.json()["roots"][0]["default_account"] == "personal"


def test_manual_and_override(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    m = tmp_path / "m"
    m.mkdir()
    client = TestClient(create_app())
    resp = client.post("/api/config/manual", json={"path": str(m), "account": "work"})
    assert {"path": str(m.resolve()), "account": "work"} in resp.json()["manual_projects"]

    resp = client.put("/api/config/overrides", json={"path": "/p", "account": "personal"})
    assert resp.json()["project_overrides"]["/p"] == {"account": "personal"}

    resp = client.request("DELETE", "/api/config/overrides", json={"path": "/p"})
    assert "/p" not in resp.json()["project_overrides"]


def test_unknown_account_rejected(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    d = tmp_path / "x"
    d.mkdir()
    client = TestClient(create_app())
    resp = client.post("/api/config/roots", json={"path": str(d), "account": "nope"})
    assert resp.status_code == 400


def test_duplicate_root_rejected(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    d = tmp_path / "dup"
    d.mkdir()
    client = TestClient(create_app())
    assert client.post("/api/config/roots", json={"path": str(d), "account": "work"}).status_code == 200
    resp = client.post("/api/config/roots", json={"path": str(d), "account": "work"})
    assert resp.status_code == 400


def test_duplicate_manual_rejected(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    m = tmp_path / "m"
    m.mkdir()
    client = TestClient(create_app())
    assert client.post("/api/config/manual", json={"path": str(m), "account": "work"}).status_code == 200
    resp = client.post("/api/config/manual", json={"path": str(m), "account": "work"})
    assert resp.status_code == 400


def test_writes_persist_to_disk(tmp_path: Path, monkeypatch):
    cfg_path = _write_config(tmp_path, monkeypatch)
    d = tmp_path / "root-b"
    d.mkdir()
    client = TestClient(create_app())
    client.post("/api/config/roots", json={"path": str(d), "account": "work"})
    on_disk = json.loads(cfg_path.read_text(encoding="utf-8"))
    assert any(r["path"] == str(d.resolve()) for r in on_disk["roots"])


def test_get_config_first_run_true_when_no_file(tmp_path: Path, monkeypatch):
    # 指向不存在的設定檔 → is_first_run True、roots 空（in-memory DEFAULT）
    monkeypatch.setenv("FLEDGE_CONFIG_PATH", str(tmp_path / "nope.json"))
    client = TestClient(create_app())
    resp = client.get("/api/config")
    assert resp.status_code == 200
    assert resp.json()["is_first_run"] is True


def test_get_config_first_run_false_when_file_exists(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    assert client.get("/api/config").json()["is_first_run"] is False


def test_onboard_writes_multiple_roots(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("FLEDGE_CONFIG_PATH", str(tmp_path / "config.json"))
    r1 = tmp_path / "r1"; r1.mkdir()
    r2 = tmp_path / "r2"; r2.mkdir()
    client = TestClient(create_app())
    resp = client.post("/api/config/onboard", json={"roots": [
        {"path": str(r1), "default_account": "default"},
        {"path": str(r2), "default_account": "default"},
    ]})
    assert resp.status_code == 200
    assert [r["path"] for r in resp.json()["roots"]] == [str(r1.resolve()), str(r2.resolve())]
    assert resp.json()["is_first_run"] is False  # 寫入後不再是首次


def test_onboard_dedup_same_batch(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("FLEDGE_CONFIG_PATH", str(tmp_path / "config.json"))
    dup = tmp_path / "dup"; dup.mkdir()
    client = TestClient(create_app())
    resp = client.post("/api/config/onboard", json={"roots": [
        {"path": str(dup), "default_account": "default"},
        {"path": str(dup), "default_account": "default"},
    ]})
    assert [r["path"] for r in resp.json()["roots"]] == [str(dup.resolve())]  # 同批重複只留第一個


def test_onboard_empty_rejected(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("FLEDGE_CONFIG_PATH", str(tmp_path / "config.json"))
    client = TestClient(create_app())
    assert client.post("/api/config/onboard", json={"roots": []}).status_code == 400


def test_onboard_unknown_account_rejected_atomically(tmp_path: Path, monkeypatch):
    cfg = tmp_path / "config.json"
    monkeypatch.setenv("FLEDGE_CONFIG_PATH", str(cfg))
    client = TestClient(create_app())
    resp = client.post("/api/config/onboard", json={"roots": [
        {"path": "/r1", "default_account": "work"},
        {"path": "/r2", "default_account": "nope"},
    ]})
    assert resp.status_code == 400
    assert not cfg.exists()  # 整批不寫：save 前就 raise，檔案不被建立


def test_onboard_rejects_when_config_exists(tmp_path: Path, monkeypatch):
    # first-run guard：設定檔已存在時 onboard 回 409，不覆蓋既有 config（Codex F-1）
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    resp = client.post("/api/config/onboard", json={"roots": [
        {"path": "/r1", "default_account": "work"},
    ]})
    assert resp.status_code == 409


def test_add_account(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    resp = client.post("/api/config/accounts", json={"key": "team", "config_dir": "~/.claude-team", "label": "團隊"})
    assert resp.status_code == 200
    assert resp.json()["accounts"]["team"] == {"config_dir": "~/.claude-team", "label": "團隊"}


def test_add_account_duplicate_or_bad_key(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    assert client.post("/api/config/accounts", json={"key": "work", "config_dir": "~/.x", "label": ""}).status_code == 400
    assert client.post("/api/config/accounts", json={"key": "a b", "config_dir": "~/.x", "label": ""}).status_code == 400
    assert client.post("/api/config/accounts", json={"key": "a/b", "config_dir": "~/.x", "label": ""}).status_code == 400
    assert client.post("/api/config/accounts", json={"key": "", "config_dir": "~/.x", "label": ""}).status_code == 400


def test_patch_account(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    resp = client.patch("/api/config/accounts/work", json={"config_dir": "~/.claude-x", "label": "上班"})
    assert resp.status_code == 200
    assert resp.json()["accounts"]["work"] == {"config_dir": "~/.claude-x", "label": "上班"}
    assert client.patch("/api/config/accounts/nope", json={"label": "x"}).status_code == 404


def test_delete_account_cascade_reassign(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    rp = tmp_path / "root-p"; rp.mkdir()
    client = TestClient(create_app())
    client.post("/api/config/roots", json={"path": str(rp), "account": "personal"})
    resp = client.request("DELETE", "/api/config/accounts/personal", json={"reassign_to": "work"})
    assert resp.status_code == 200
    body = resp.json()
    assert "personal" not in body["accounts"]
    assert all(r["default_account"] == "work" for r in body["roots"])


def test_delete_account_needs_reassign_when_referenced(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    resp = client.request("DELETE", "/api/config/accounts/work", json={})
    assert resp.status_code == 400


def test_delete_account_last_one_rejected(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    client.request("DELETE", "/api/config/accounts/personal", json={"reassign_to": "work"})
    resp = client.request("DELETE", "/api/config/accounts/work", json={})
    assert resp.status_code == 400


def test_delete_account_cascade_manual_and_overrides(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    m = tmp_path / "m"; m.mkdir()
    client = TestClient(create_app())
    client.post("/api/config/manual", json={"path": str(m), "account": "personal"})
    client.put("/api/config/overrides", json={"path": "/p", "account": "personal"})
    resp = client.request("DELETE", "/api/config/accounts/personal", json={"reassign_to": "work"})
    assert resp.status_code == 200
    body = resp.json()
    assert all(m["account"] == "work" for m in body["manual_projects"])
    assert all(o["account"] == "work" for o in body["project_overrides"].values())


def test_delete_account_invalid_reassign_rejected(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    resp = client.request("DELETE", "/api/config/accounts/personal", json={"reassign_to": "nope"})
    assert resp.status_code == 400


def test_delete_account_reassign_to_self_rejected(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    resp = client.request("DELETE", "/api/config/accounts/personal", json={"reassign_to": "personal"})
    assert resp.status_code == 400


def test_add_root_rejects_missing(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    resp = client.post("/api/config/roots", json={"path": str(tmp_path / "nope"), "account": "work"})
    assert resp.status_code == 400


def test_add_root_rejects_file(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    f = tmp_path / "f.txt"
    f.write_text("x")
    client = TestClient(create_app())
    resp = client.post("/api/config/roots", json={"path": str(f), "account": "work"})
    assert resp.status_code == 400


def test_add_root_rejects_relative(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    resp = client.post("/api/config/roots", json={"path": "relative/x", "account": "work"})
    assert resp.status_code == 400


def test_add_root_canonicalizes_symlink(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    real = tmp_path / "real"
    real.mkdir()
    link = tmp_path / "link"
    link.symlink_to(real)
    client = TestClient(create_app())
    resp = client.post("/api/config/roots", json={"path": str(link), "account": "work"})
    assert resp.status_code == 200
    assert any(r["path"] == str(real.resolve()) for r in resp.json()["roots"])


def test_add_root_allows_denied(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    from fledge_sidecar.routes import config as config_route
    monkeypatch.setattr(config_route, "probe_dir", lambda _p: "denied")
    d = tmp_path / "secret"
    d.mkdir()
    client = TestClient(create_app())
    resp = client.post("/api/config/roots", json={"path": str(d), "account": "work"})
    assert resp.status_code == 200
    assert any(r["path"] == str(d.resolve()) for r in resp.json()["roots"])  # 不只 200，要確實寫入


def test_remove_nonexistent_path_ok(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    resp = client.request("DELETE", "/api/config/roots", json={"path": str(tmp_path / "long-gone")})
    assert resp.status_code == 200


def test_put_kms_root(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    resp = client.put("/api/config/kms-root", json={"path": "~/vault"})
    assert resp.status_code == 200
    assert resp.json()["kms_root"] == "~/vault"  # raw（含 ~）原樣存，不展開


def test_put_kms_root_clears(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    client.put("/api/config/kms-root", json={"path": "~/vault"})
    resp = client.put("/api/config/kms-root", json={"path": ""})
    assert resp.status_code == 200
    assert resp.json()["kms_root"] == ""  # 空字串清除


def test_check_dir_status(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    f = tmp_path / "f.txt"
    f.write_text("x")
    assert client.post("/api/config/check-dir", json={"path": str(tmp_path)}).json()["status"] == "dir"
    assert client.post("/api/config/check-dir", json={"path": str(tmp_path / "nope")}).json()["status"] == "missing"
    assert client.post("/api/config/check-dir", json={"path": str(f)}).json()["status"] == "not_dir"


def test_put_backup_dir(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    out = tmp_path / "backups"
    out.mkdir()
    client = TestClient(create_app())
    resp = client.put("/api/config/backup-dir", json={"path": str(out)})
    assert resp.status_code == 200
    assert resp.json()["backup_dir"] == str(out)


def test_put_backup_dir_keeps_tilde_raw(tmp_path: Path, monkeypatch):
    """存 raw 不展開——與 kms_root 同構，換使用者名時 ~ 才會跟著走。"""
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    resp = client.put("/api/config/backup-dir", json={"path": "~/backups"})
    assert resp.status_code == 200
    assert resp.json()["backup_dir"] == "~/backups"


def test_put_backup_dir_clears(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    client.put("/api/config/backup-dir", json={"path": "~/backups"})
    resp = client.put("/api/config/backup-dir", json={"path": ""})
    assert resp.status_code == 200
    assert resp.json()["backup_dir"] == ""


def test_put_backup_dir_rejects_relative_path(tmp_path: Path, monkeypatch):
    """相對路徑必須擋：備份 session 跑在家目錄、sidecar 的 cwd 是別的地方，
    `"foo"` 會讓「檢查的目錄」與「實際寫入的目錄」變成兩個不同的地方。"""
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    resp = client.put("/api/config/backup-dir", json={"path": "foo"})
    assert resp.status_code == 400
    assert resp.json()["error"] == "backup_dir_invalid"


def test_rejected_backup_dir_is_not_written(tmp_path: Path, monkeypatch):
    """被拒的值不能落進設定檔——否則下次啟動會帶著一個非法值進來。"""
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    client.put("/api/config/backup-dir", json={"path": "foo"})
    assert client.get("/api/config").json().get("backup_dir", "") == ""


def test_put_backup_dir_rejects_unknown_field(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    resp = client.put("/api/config/backup-dir", json={"path": "/tmp/x", "extra": 1})
    assert resp.status_code == 422


def test_put_backup_dir_rejects_inside_source(tmp_path: Path, monkeypatch):
    """輸出目錄落在被備份的目錄裡，腳本會把正在寫入的暫存區收進備份包。"""
    _write_config(tmp_path, monkeypatch)
    inside = tmp_path / "claude" / "projects" / "backups"
    inside.mkdir(parents=True)
    client = TestClient(create_app())
    client.patch("/api/config/accounts/work", json={"config_dir": str(tmp_path / "claude")})
    resp = client.put("/api/config/backup-dir", json={"path": str(inside)})
    assert resp.status_code == 400
    assert resp.json()["error"] == "backup_dir_inside_source"


def test_put_backup_dir_rejects_home(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    resp = client.put("/api/config/backup-dir", json={"path": str(Path.home())})
    assert resp.status_code == 400
    assert resp.json()["error"] == "backup_dir_is_home"


def test_rejected_containment_is_not_written(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    client.put("/api/config/backup-dir", json={"path": str(Path.home())})
    assert client.get("/api/config").json().get("backup_dir", "") == ""


def test_delete_account_with_workspace_only_override_is_not_500(tmp_path: Path, monkeypatch):
    cfg_path = _write_config(tmp_path, monkeypatch)
    data = json.loads(cfg_path.read_text(encoding="utf-8"))
    data["project_overrides"] = {"/p": {"vault_workspace": "proj-a"}}
    cfg_path.write_text(json.dumps(data), encoding="utf-8")
    resp = TestClient(create_app()).request("DELETE", "/api/config/accounts/personal", json={})
    assert resp.status_code == 200
    assert resp.json()["project_overrides"] == {"/p": {"vault_workspace": "proj-a"}}


def test_put_vault_workspace(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch, projects=("proj-a", "foo", "會議"))
    client = TestClient(create_app())
    put = lambda name, ws: client.put("/api/config/vault-workspace",
                                      json={"path": env.project(name), "workspace": ws})
    resp = put("會議", " meeting ")
    assert resp.status_code == 200
    assert resp.json()["project_overrides"][env.project("會議")] == {"vault_workspace": "meeting"}
    assert put("會議", "Bad Name").json() == {"error": "workspace_invalid"}
    resp = put("會議", "foo")                              # 別的專案的自動名稱
    assert (resp.status_code, resp.json()) == (400, {"error": "workspace_taken"})
    assert put("foo", "foo").status_code == 200           # 自己的名稱不算撞
    assert env.project("會議") not in put("會議", "").json()["project_overrides"]


def test_put_vault_workspace_keeps_the_account(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch)
    client = TestClient(create_app())
    path = env.project("proj-a")
    client.put("/api/config/overrides", json={"path": path, "account": "work"})
    client.put("/api/config/vault-workspace", json={"path": path, "workspace": "custom"})
    resp = client.put("/api/config/vault-workspace", json={"path": path, "workspace": ""})
    assert resp.json()["project_overrides"][path] == {"account": "work"}


def test_put_vault_validates_only_when_enabled_and_moves_the_marker(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch, vault="omit")
    marker = vault_marker_path(env.config_path)
    client = TestClient(create_app())
    resp = client.put("/api/config/vault", json={"enabled": True, "repo": str(env.repo),
                                                 "python": str(tmp_path / "nope"), "localai_home": ""})
    assert (resp.status_code, resp.json()) == (400, {"error": "vault_python_invalid"})
    assert "vault" not in json.loads(env.config_path.read_text(encoding="utf-8"))
    assert not marker.exists()
    resp = client.put("/api/config/vault", json={"enabled": True, "repo": f" {env.repo} ",
                                                 "python": sys.executable, "localai_home": ""})
    assert resp.json()["vault"] == {"enabled": True, "repo": str(env.repo),
                                    "python": sys.executable, "localai_home": ""}
    assert marker.exists()
    resp = client.put("/api/config/vault", json={"enabled": False, "repo": " rel ", "python": "", "localai_home": ""})
    assert resp.status_code == 200
    assert resp.json()["vault"] == {"enabled": False, "repo": "rel", "python": "", "localai_home": ""}
    assert not marker.exists()


def test_put_vault_nul_byte_is_the_field_code_not_a_500(tmp_path, monkeypatch):   # Codex C8
    env = make_vault_env(tmp_path, monkeypatch, vault="omit")
    resp = TestClient(create_app()).put("/api/config/vault", json={
        "enabled": True, "repo": str(env.repo) + "\x00x", "python": sys.executable, "localai_home": ""})
    assert (resp.status_code, resp.json()) == (400, {"error": "vault_repo_invalid"})


def test_put_vault_enabled_must_be_a_real_bool(tmp_path, monkeypatch):
    make_vault_env(tmp_path, monkeypatch, vault="omit")
    resp = TestClient(create_app()).put("/api/config/vault", json={"enabled": "yes"})
    assert resp.status_code == 422


def _save_fails(self):
    raise OSError("disk full")


@pytest.mark.parametrize("start, enabled", [("omit", True), ("on", False)])
def test_put_vault_leaves_the_marker_when_the_save_fails(tmp_path, monkeypatch, start, enabled):
    env = make_vault_env(tmp_path, monkeypatch, vault=start)
    monkeypatch.setattr(AppConfig, "save", _save_fails)
    body = {"enabled": enabled, "repo": str(env.repo), "python": sys.executable, "localai_home": ""}
    resp = TestClient(create_app(), raise_server_exceptions=False).put("/api/config/vault", json=body)
    assert resp.status_code == 500
    assert vault_marker_path(env.config_path).exists()   # 打開先寫記號、關掉存好才刪：停在不放行那邊


# --- 總調度專案 ---

@pytest.fixture
def dispatcher_setting(tmp_path, monkeypatch):
    """根目錄 projects/ 下有 hub、app-a；回（client, 設定檔, projects/）。"""
    cfg_path = _write_config(tmp_path, monkeypatch)
    root = (tmp_path / "projects").resolve()
    for name in ("hub", "app-a"):
        (root / name).mkdir(parents=True)
    data = json.loads(cfg_path.read_text(encoding="utf-8"))
    data["roots"] = [{"path": str(root), "default_account": "work"}]
    cfg_path.write_text(json.dumps(data), encoding="utf-8")
    return TestClient(create_app(), raise_server_exceptions=False), cfg_path, root


def _put_dispatcher(client: TestClient, path) -> tuple[int, dict]:
    response = client.put("/api/config/dispatcher-project", json={"path": str(path)})
    assert response.status_code < 500, response.text
    return response.status_code, response.json()


def _saved_dispatcher(cfg_path: Path) -> str:
    return json.loads(cfg_path.read_text(encoding="utf-8")).get("dispatcher_project", "")


def _launch_dispatcher(project: Path, spawn=None):
    """開一個假的總調度；回登記表的結果。"""
    loaded = view.load_launch("manual", "", "m1", "zh-TW")
    assert loaded.blocked is None and loaded.snapshot.project_path == str(project)
    return registry.launch(loaded.key, "a1", loaded.snapshot, "", loaded.digest, None,
                           spawn or (lambda _s, sid, gate: gate(lambda: FakeSession(sid))))


def test_put_dispatcher_project_saves_the_canonical_path(dispatcher_setting, tmp_path):
    client, cfg_path, root = dispatcher_setting
    alias = tmp_path / "alias"
    alias.symlink_to(root / "hub")
    status, body = _put_dispatcher(client, alias)
    assert (status, body["dispatcher_project"]) == (200, str(root / "hub"))
    assert body["accounts"]["work"]["label"] == "工作"          # 回的是整份設定
    assert _saved_dispatcher(cfg_path) == str(root / "hub")
    assert _put_dispatcher(client, "")[1]["dispatcher_project"] == ""
    assert _saved_dispatcher(cfg_path) == ""


def test_put_dispatcher_project_does_not_need_a_usable_account(dispatcher_setting):
    """專案在側欄上就能設；帳號對不上由面板在每張卡片上說明。"""
    client, cfg_path, root = dispatcher_setting
    data = json.loads(cfg_path.read_text(encoding="utf-8"))
    data["roots"][0]["default_account"] = "ghost"
    cfg_path.write_text(json.dumps(data), encoding="utf-8")
    assert _put_dispatcher(client, root / "hub")[0] == 200
    assert _saved_dispatcher(cfg_path) == str(root / "hub")


@pytest.mark.parametrize("wanted", ["elsewhere", "missing", "relative", "nul"])
def test_put_unknown_dispatcher_project_is_400(dispatcher_setting, tmp_path, monkeypatch, wanted):
    client, cfg_path, root = dispatcher_setting
    assert _put_dispatcher(client, root / "hub")[0] == 200
    (tmp_path / "elsewhere").mkdir()
    monkeypatch.chdir(root)                                     # 相對路徑不能用工作目錄解析
    path = {"elsewhere": tmp_path / "elsewhere", "missing": root / "nope",
            "relative": "app-a", "nul": f"{root}/app-a\0"}[wanted]
    assert _put_dispatcher(client, path) == (400, {"error": "unknown_project"})
    assert _saved_dispatcher(cfg_path) == str(root / "hub")


def test_broken_dispatcher_project_does_not_break_other_settings(dispatcher_setting):
    """設定檔裡這一欄壞掉（孤立的半個字元）：App 照樣開得起來，其他設定照樣存得進去。"""
    client, cfg_path, _ = dispatcher_setting
    data = json.loads(cfg_path.read_text(encoding="utf-8"))
    data["dispatcher_project"] = "/p\ud800"
    cfg_path.write_text(json.dumps(data), encoding="utf-8")
    config = client.get("/api/config")
    assert config.status_code == 200
    assert config.json()["dispatcher_project"] == ""
    state = client.get("/api/dispatch/state?lang=zh-TW")
    assert (state.status_code, state.json()["enabled"]) == (200, False)
    saved = client.put("/api/config/subscriptions", json={"subscriptions": [{"name": "Max", "monthly_cost": 100}]})
    assert saved.status_code == 200
    written = json.loads(cfg_path.read_text(encoding="utf-8"))
    assert (written["subscriptions"][0]["name"], written["dispatcher_project"]) == ("Max", "")


@pytest.mark.parametrize("path,status", [("", 200), ("/nowhere", 400)], ids=["clear", "set"])
def test_dispatcher_project_before_first_setup_leaves_no_config(tmp_path, monkeypatch, path, status):
    """設定檔還不存在：不能因為清除一個沒設過的東西就建出來，首次設定會被當成做過了。"""
    cfg_path = tmp_path / "fresh" / "config.json"
    monkeypatch.setenv("FLEDGE_CONFIG_PATH", str(cfg_path))
    client = TestClient(create_app(), raise_server_exceptions=False)
    assert client.get("/api/config").json()["is_first_run"] is True
    got, body = _put_dispatcher(client, path)
    assert got == status
    if status == 200:
        assert body["dispatcher_project"] == ""
    assert not cfg_path.exists()
    assert client.get("/api/config").json()["is_first_run"] is True


def test_put_dispatcher_project_rejects_unknown_fields(dispatcher_setting):
    client, _, root = dispatcher_setting
    body = {"path": str(root / "hub"), "account": "work"}
    assert client.put("/api/config/dispatcher-project", json=body).status_code == 422
    assert client.put("/api/config/dispatcher-project", json={}).status_code == 422      # 漏帶不能當成清除


def test_dispatcher_project_cannot_change_while_in_use(dispatcher_setting):
    client, cfg_path, root = dispatcher_setting
    _put_dispatcher(client, root / "hub")
    assert _launch_dispatcher(root / "hub").outcome == "created"
    before = cfg_path.read_bytes()
    for path in (root / "app-a", ""):
        assert _put_dispatcher(client, path) == (409, {"error": "dispatch_in_use"})
    assert cfg_path.read_bytes() == before


def test_clearing_waits_for_the_first_dispatcher(dispatcher_setting):
    """第一個總調度正在建立、還沒登記：清除要等它，然後被拒絕。卡在進閘門之前，檢查若不在
    設定檔的鎖內，這時去問會得到「沒有活著的」。"""
    client, cfg_path, root = dispatcher_setting
    _put_dispatcher(client, root / "hub")
    is_creating, go = threading.Event(), threading.Event()

    def slow(_snap, session_id, gate):
        is_creating.set()
        assert go.wait(10)
        return gate(lambda: FakeSession(session_id))

    def launch():
        with config_routes._config_lock:                        # 開工全程握著它
            return _launch_dispatcher(root / "hub", slow)

    launching = Background(launch)
    try:
        assert is_creating.wait(5)
        clearing = Background(lambda: _put_dispatcher(client, ""))
        assert clearing.is_waiting()
    finally:
        go.set()
    assert launching.result().outcome == "created"
    assert clearing.result() == (409, {"error": "dispatch_in_use"})
    assert _saved_dispatcher(cfg_path) == str(root / "hub")
