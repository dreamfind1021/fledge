import json
import plistlib

from conftest import StatusSeq, make_vault_env
from conftest import pi_client as _client
from fledge_sidecar.api.workstation_status import WorkstationStatusError
from fledge_sidecar.routes.pi import JUDGE_ERROR_STATUS
from fledge_sidecar.vault.judge import ROUTE_ERROR_CODES


def test_route_switch_off_is_normal(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch, vault="omit")
    resp = _client(monkeypatch, StatusSeq()).post("/api/pi/route", json={"path": env.project("proj-a")})
    assert resp.status_code == 200 and resp.json() == {"route": "normal"}


def test_route_vault_payload(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch)
    resp = _client(monkeypatch, StatusSeq(("sensitive", "s-1"))).post(
        "/api/pi/route", json={"path": env.project("proj-a")})
    assert resp.json() == {"route": "vault", "session_id": "s-1", "workspace": "proj-a"}


def test_route_errors_map_to_http_status(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch, projects=("proj-a", "會議"))
    client = _client(monkeypatch, StatusSeq(WorkstationStatusError("x"), ("sensitive", "s-1")))
    resp = client.post("/api/pi/route", json={"path": env.project("proj-a")})
    assert (resp.status_code, resp.json()) == (503, {"error": "mode_unknown"})
    resp = client.post("/api/pi/route", json={"path": env.project("會議")})
    assert (resp.status_code, resp.json()) == (400, {"error": "workspace_unset"})
    env.config_path.write_text("{", encoding="utf-8")
    resp = client.post("/api/pi/route", json={"path": env.project("proj-a")})
    assert (resp.status_code, resp.json()) == (500, {"error": "config_unreadable"})


# 判斷會丟的判別碼與端點的 HTTP 狀態表是兩份清單：判斷多了一種、表沒跟上，那條路會 KeyError 變成 500
def test_every_judge_error_code_has_an_http_status():
    assert set(ROUTE_ERROR_CODES) == set(JUDGE_ERROR_STATUS)


def test_route_with_invalid_vault_paths_is_400(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch, vault={"enabled": True, "repo": "x", "python": "y"})
    resp = _client(monkeypatch, StatusSeq()).post("/api/pi/route", json={"path": env.project("proj-a")})
    assert (resp.status_code, resp.json()) == (400, {"error": "vault_config_invalid"})


def test_route_rejects_unknown_fields(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch)
    resp = _client(monkeypatch, StatusSeq()).post(
        "/api/pi/route", json={"path": env.project("proj-a"), "command": "x"})
    assert resp.status_code == 422


def test_lost_config_rebuilt_by_another_save_still_refuses(tmp_path, monkeypatch):   # 計劃審查第 3 條
    env = make_vault_env(tmp_path, monkeypatch)                    # 開關打開，記號在
    client = _client(monkeypatch, StatusSeq())
    env.config_path.unlink()
    assert client.put("/api/config/subscriptions", json={"subscriptions": []}).status_code == 200
    assert json.loads(env.config_path.read_text(encoding="utf-8"))["vault"] == {}   # 真的被重建成沒有開關
    resp = client.post("/api/pi/route", json={"path": env.project("proj-a")})
    assert (resp.status_code, resp.json()) == (500, {"error": "config_unreadable"})


def test_workspace_suggestion(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch, projects=("proj-a", "會議", "x"),
                         overrides=None)
    client = _client(monkeypatch, StatusSeq())
    ask = lambda name: client.post("/api/pi/workspace-suggestion", json={"path": env.project(name)}).json()
    assert ask("proj-a") == {"suggestion": "proj-a"}
    assert ask("會議") == {"suggestion": None}
    client.put("/api/config/vault-workspace", json={"path": env.project("x"), "workspace": "custom"})
    assert ask("x") == {"suggestion": "custom"}


def test_panel_paths(tmp_path, monkeypatch):
    make_vault_env(tmp_path, monkeypatch)
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    client = _client(monkeypatch, StatusSeq())
    resp = client.get("/api/pi/panel-paths")
    assert (resp.status_code, resp.json()) == (404, {"error": "panel_not_found"})
    plist = tmp_path / "home/Applications/WorkstationPanel.app/Contents/Info.plist"
    plist.parent.mkdir(parents=True)
    plist.write_bytes(plistlib.dumps({"WorkstationRepo": "/r", "WorkstationPython": "/p",
                                      "WorkstationLocalAIHome": "/h"}))
    assert client.get("/api/pi/panel-paths").json() == {"repo": "/r", "python": "/p", "localai_home": "/h"}
