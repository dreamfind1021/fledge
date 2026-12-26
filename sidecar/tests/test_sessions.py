import asyncio
import contextlib
import errno
import itertools
import json
import os
import select
import signal
import sys
import threading
import time
from collections import deque
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import anyio
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from conftest import StatusSeq, make_vault_env
from conftest import pi_client as _pi_client
from fledge_sidecar import pty_bridge
from fledge_sidecar.api import workstation_status
from fledge_sidecar.api.workstation_status import WorkstationStatusError
from fledge_sidecar.app import create_app
from fledge_sidecar.app_config import vault_marker_path
from fledge_sidecar.dispatch.compose import LaunchSnapshot
from fledge_sidecar.dispatch.registry import Outcome, Revoked, registry
from fledge_sidecar.pty_bridge import PtyBridge, Session
from fledge_sidecar.routes import sessions as sr
from fledge_sidecar.vault.workstation import SHELL_WRAPPER, panel_env, parse_vault, vault_env_remove
from test_plain_tab_io import high_fd  # noqa: F401


@pytest.fixture(autouse=True)
def _clear_shared_bridge():
    from fledge_sidecar.routes import sessions as sr
    sr._bridge.close_all()
    # 替身 bridge 建的保險室 session 不會走到 close，id 留在集合裡會帶到下一條測試；原地清（不換物件）
    sr._vault_session_ids.clear()
    yield
    sr._bridge.close_all()
    sr._vault_session_ids.clear()


def _write_config(tmp_path: Path, monkeypatch):
    cfg_path = tmp_path / "config.json"
    cfg_path.write_text(
        json.dumps(
            {
                "version": 1,
                "roots": [],
                "accounts": {"work": {"config_dir": "/tmp/fake-claude", "label": "工作"}},
                "manual_projects": [],
                "project_overrides": {},
                "ui": {"theme": "dark"},
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("FLEDGE_CONFIG_PATH", str(cfg_path))


def _capture_bridge_create(monkeypatch, session_id: str) -> dict:
    """monkeypatch 共用 bridge 的 create_session（不真的開 PTY），回傳捕捉 kwargs 的 dict。"""
    captured = {}

    def _fake_create_session(**kwargs):
        captured.update(kwargs)
        return SimpleNamespace(session_id=session_id)

    from fledge_sidecar.routes import sessions as sr
    monkeypatch.setattr(sr._bridge, "create_session", _fake_create_session)
    return captured


def _try_recv_message(ws, timeout: float):
    """有限等待 app→client 訊息；逾時回 None。透過 TestClient 的 portal 包 anyio.move_on_after
    取內部 _send_rx：逾時以 cancel 結束 receive、不消耗訊息、不留 orphan thread（之後 receive_bytes
    仍能正常收）。回傳原始 ASGI message dict 或 None。"""
    async def _recv():
        with anyio.move_on_after(timeout):
            return await ws._send_rx.receive()
        return None
    return ws.portal.call(_recv)


def test_create_session_then_ws_echo(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    # 測試模式用 cat 取代 claude，透過 env 指示（見實作 Step 3）
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", "cat")

    client = TestClient(create_app())
    resp = client.post(
        "/api/sessions",
        json={"path": str(tmp_path), "account": "work"},
    )
    assert resp.status_code == 200
    body = resp.json()
    session_id = body["session_id"]
    assert body["ws_url"] == f"/ws/{session_id}"

    with client.websocket_connect(f"/ws/{session_id}") as ws:
        ws.send_bytes(b"ping\n")
        data = ws.receive_bytes()
        assert b"ping" in data

    # 關閉
    resp = client.delete(f"/api/sessions/{session_id}")
    assert resp.status_code == 200


def test_ws_disconnect_keeps_session(tmp_path: Path, monkeypatch):
    # 模式 A：WS 斷線不關 session（session 生命週期歸前端 store、由 DELETE 關）
    _write_config(tmp_path, monkeypatch)
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", "cat")
    from fledge_sidecar.routes.sessions import _bridge

    client = TestClient(create_app())
    resp = client.post("/api/sessions", json={"path": str(tmp_path), "account": "work"})
    session_id = resp.json()["session_id"]

    with client.websocket_connect(f"/ws/{session_id}") as ws:
        ws.send_bytes(b"hi\n")
        ws.receive_bytes()
    # WS 斷線後 session 仍存在（不像 plan-01 #3 會被關掉）
    assert session_id in _bridge.sessions
    # 只有 DELETE 才關閉
    resp = client.delete(f"/api/sessions/{session_id}")
    assert resp.status_code == 200
    assert session_id not in _bridge.sessions


def test_resize_session(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", "cat")
    client = TestClient(create_app())
    resp = client.post("/api/sessions", json={"path": str(tmp_path), "account": "work"})
    sid = resp.json()["session_id"]

    resp = client.post(f"/api/sessions/{sid}/resize", json={"rows": 40, "cols": 120})
    assert resp.status_code == 200
    assert resp.json() == {"resized": sid, "rows": 40, "cols": 120}

    client.delete(f"/api/sessions/{sid}")


def test_plain_resize_failure_is_still_quiet(tracked, monkeypatch):
    """一般分頁改大小失敗照舊回 200：前端沒有重送的機制，改了反而多一種錯誤。"""
    session = tracked.plain()

    def broken(_rows, _cols):
        raise OSError(errno.EIO, "改不了")
    monkeypatch.setattr(session.pty, "setwinsize", broken, raising=False)
    with tracked.serve() as client:
        resp = client.post(f"/api/sessions/{session.session_id}/resize", json={"rows": 40, "cols": 120})
    assert (resp.status_code, resp.json()) == (200, {"resized": session.session_id, "rows": 40, "cols": 120})


def test_ws_pty_eof_closes_4001_and_cleans_session(tmp_path: Path, monkeypatch):
    """claude 退出（PTY EOF）→ WS 以 code 4001 關閉、dead session 從 bridge 清掉。"""
    _write_config(tmp_path, monkeypatch)
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", "true")  # 立刻退出 → PTY EOF
    from fledge_sidecar.routes.sessions import _bridge

    client = TestClient(create_app())
    resp = client.post("/api/sessions", json={"path": str(tmp_path), "account": "work"})
    session_id = resp.json()["session_id"]

    with client.websocket_connect(f"/ws/{session_id}") as ws:
        with pytest.raises(WebSocketDisconnect) as exc:
            # process 已退出 → server pump 偵測 is_alive False → close 4001
            while True:
                ws.receive_bytes()
        assert exc.value.code == 4001
    # dead session 已被清（不需等 DELETE）
    assert session_id not in _bridge.sessions


def test_close_all_sessions_uses_shared_bridge(tmp_path):
    from fledge_sidecar.routes import sessions as sr
    s = sr._bridge.create_session(command=["cat"], cwd=str(tmp_path), env_overrides={})
    assert s.session_id in sr._bridge.sessions
    sr.close_all_sessions()
    assert sr._bridge.sessions == {}


def test_app_lifespan_shutdown_closes_sessions(tmp_path):
    from fastapi.testclient import TestClient
    from fledge_sidecar.app import create_app
    from fledge_sidecar.routes import sessions as sr
    s = sr._bridge.create_session(command=["cat"], cwd=str(tmp_path), env_overrides={})
    with TestClient(create_app()):
        assert s.session_id in sr._bridge.sessions
    assert sr._bridge.sessions == {}


def test_apply_flow_control_pause_clears_gate():
    from fledge_sidecar.routes.sessions import _apply_flow_control
    gate = asyncio.Event()
    gate.set()
    _apply_flow_control(json.dumps({"type": "pause"}), gate)
    assert not gate.is_set()  # pause → 停讀


def test_apply_flow_control_resume_sets_gate():
    from fledge_sidecar.routes.sessions import _apply_flow_control
    gate = asyncio.Event()
    gate.clear()
    _apply_flow_control(json.dumps({"type": "resume"}), gate)
    assert gate.is_set()  # resume → 恢復讀


def test_apply_flow_control_unknown_type_noop():
    from fledge_sidecar.routes.sessions import _apply_flow_control
    gate = asyncio.Event()
    gate.set()
    _apply_flow_control(json.dumps({"type": "bogus"}), gate)
    assert gate.is_set()  # 未知 type：不動 gate、不拋（向前相容）


def test_apply_flow_control_bad_json_noop():
    from fledge_sidecar.routes.sessions import _apply_flow_control
    gate = asyncio.Event()
    gate.clear()
    _apply_flow_control("not json at all", gate)
    assert not gate.is_set()  # 壞 JSON：不動 gate、不拋


def test_apply_flow_control_non_object_noop():
    from fledge_sidecar.routes.sessions import _apply_flow_control
    gate = asyncio.Event()
    gate.set()
    _apply_flow_control("123", gate)  # 合法 JSON 但非物件
    assert gate.is_set()  # 非 dict：不動 gate、不拋


def test_flow_pause_actually_gates_pty_to_ws(tmp_path: Path, monkeypatch):
    """pause 真的閘住 PTY→WS：暫停期間 server 不交付輸出，resume 後才補送。
    核心防呆——漏掉 pump 的 flow_gate.wait() 時，唯獨此測試會失敗（design §9「pause 後 server 停送」）。"""
    _write_config(tmp_path, monkeypatch)
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", "cat")
    client = TestClient(create_app())
    sid = client.post("/api/sessions", json={"path": str(tmp_path), "account": "work"}).json()["session_id"]

    with client.websocket_connect(f"/ws/{sid}") as ws:
        ws.send_bytes(b"first\n")
        assert b"first" in ws.receive_bytes()  # baseline：未暫停 echo 正常
        # drain 掉 baseline 殘留的 echo chunk，回到 quiet（否則殘留會被後面誤判成 held 漏出）
        while _try_recv_message(ws, 0.3) is not None:
            pass
        # 送 pause 後 sleep > read_nonblocking 的 poll timeout(0.2s)：讓任何「已通過 gate、正卡在
        # select」的在途 read 先返回、pump 卡回「已 clear」的 gate。否則該在途 read 會讀到隨後寫入的
        # held（design §9「在途 ≤1 chunk」），正確實作下仍偽失敗。time.sleep 在測試 thread；
        # TestClient 的 app 跑在另一條 portal thread，不阻塞 server。
        ws.send_text(json.dumps({"type": "pause"}))
        time.sleep(0.35)
        ws.send_bytes(b"held\n")
        # 此刻 pump 已確定阻塞在 gate → held echo 不被讀 → 有界視窗內必為 None
        assert _try_recv_message(ws, 0.5) is None
        # resume → 暫停期間累積的輸出補送（證明解閘）
        ws.send_text(json.dumps({"type": "resume"}))
        data = b""
        while b"held" not in data:
            data += ws.receive_bytes()

    client.delete(f"/api/sessions/{sid}")


def test_flow_pause_resume_roundtrip_no_data_loss(tmp_path: Path, monkeypatch):
    """pause/resume 一個週期不破壞 echo、不丟資料：暫停期間的輸出 resume 後完整補送。"""
    _write_config(tmp_path, monkeypatch)
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", "cat")
    client = TestClient(create_app())
    sid = client.post("/api/sessions", json={"path": str(tmp_path), "account": "work"}).json()["session_id"]

    with client.websocket_connect(f"/ws/{sid}") as ws:
        ws.send_bytes(b"first\n")
        assert b"first" in ws.receive_bytes()
        ws.send_text(json.dumps({"type": "pause"}))
        ws.send_bytes(b"second\n")
        ws.send_text(json.dumps({"type": "resume"}))
        # `first\n` 會產生兩份輸出（tty 回顯 + cat 的輸出），有時合在一個訊框、有時分兩個；
        # 分兩個時上面那次 receive 只吃掉回顯，這裡第一個訊框是 cat 的 `first` 而不是 `second`。
        # 所以累積讀到 `second` 出現為止（同 test_flow_pause_holds_output 的寫法），設上限避免
        # 真的丟資料時掛住。
        data = b""
        for _ in range(10):
            data += ws.receive_bytes()
            if b"second" in data:
                break
        assert b"second" in data

    client.delete(f"/api/sessions/{sid}")


def test_flow_text_frame_never_reaches_pty(tmp_path: Path, monkeypatch):
    """安全不變式：text 控制 frame 不被當輸入寫進 PTY（否則 cat 會 echo 出 JSON）。"""
    _write_config(tmp_path, monkeypatch)
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", "cat")
    client = TestClient(create_app())
    sid = client.post("/api/sessions", json={"path": str(tmp_path), "account": "work"}).json()["session_id"]

    with client.websocket_connect(f"/ws/{sid}") as ws:
        ws.send_text(json.dumps({"type": "pause"}))
        ws.send_text(json.dumps({"type": "resume"}))  # 回到可讀
        ws.send_bytes(b"clean\n")
        data = ws.receive_bytes()
        # 若 JSON 被誤寫進 cat，第一個 chunk 會是 echo 出來的 JSON（含 "type"）
        assert b"clean" in data
        assert b"type" not in data

    client.delete(f"/api/sessions/{sid}")


def test_flow_bad_control_frame_does_not_disconnect(tmp_path: Path, monkeypatch):
    """壞 JSON / 未知 type 不斷線：之後仍能正常雙向通訊。"""
    _write_config(tmp_path, monkeypatch)
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", "cat")
    client = TestClient(create_app())
    sid = client.post("/api/sessions", json={"path": str(tmp_path), "account": "work"}).json()["session_id"]

    with client.websocket_connect(f"/ws/{sid}") as ws:
        ws.send_text("not json")
        ws.send_text(json.dumps({"type": "bogus"}))
        ws.send_bytes(b"alive\n")
        assert b"alive" in ws.receive_bytes()  # 連線仍活著

    client.delete(f"/api/sessions/{sid}")


def test_flow_paused_pty_eof_still_closes_4001(tmp_path: Path, monkeypatch):
    """paused 中 PTY EOF：pump 仍在 ≤1s 內醒來偵測 is_alive False → 清 session + close 4001。"""
    _write_config(tmp_path, monkeypatch)
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", "cat")
    from fledge_sidecar.routes.sessions import _bridge

    client = TestClient(create_app())
    sid = client.post("/api/sessions", json={"path": str(tmp_path), "account": "work"}).json()["session_id"]

    with client.websocket_connect(f"/ws/{sid}") as ws:
        ws.send_text(json.dumps({"type": "pause"}))  # 閘住 PTY→WS
        ws.send_bytes(b"\x04")  # Ctrl-D：cat 在行首讀到 EOF → 退出 → PTY master EOF
        with pytest.raises(WebSocketDisconnect) as exc:
            while True:
                ws.receive_bytes()
        assert exc.value.code == 4001
    assert sid not in _bridge.sessions


def test_resolve_command_terminal_returns_login_shell(monkeypatch):
    from fledge_sidecar.routes.sessions import _resolve_command
    monkeypatch.setenv("SHELL", "/bin/bash")
    assert _resolve_command("terminal") == ["/bin/bash", "-l"]


def test_resolve_command_terminal_fallback_when_no_shell(monkeypatch):
    from fledge_sidecar.routes.sessions import _resolve_command
    monkeypatch.delenv("SHELL", raising=False)
    assert _resolve_command("terminal") == ["/bin/zsh", "-l"]


def test_resolve_command_claude_default(monkeypatch):
    # 回絕對路徑、不再回裸指令名（spec §5.7）：裸名全靠 PATH，找不到時 FileNotFoundError 冒成 500
    from fledge_sidecar.routes import sessions as sr
    monkeypatch.delenv("FLEDGE_TEST_COMMAND", raising=False)
    monkeypatch.setattr(sr.shutil, "which", lambda name: f"/opt/bin/{name}")
    assert sr._resolve_command("claude") == ["/opt/bin/claude"]


def test_resolve_command_pi_absolute_path_and_ignores_test_command(monkeypatch):
    # FLEDGE_TEST_COMMAND 只覆蓋 claude（與現況一致）；pi 永遠走 which
    from fledge_sidecar.routes import sessions as sr
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", "cat")
    monkeypatch.setattr(sr.shutil, "which", lambda name: f"/opt/homebrew/bin/{name}")
    assert sr._resolve_command("claude", agent="pi") == ["/opt/homebrew/bin/pi"]
    assert sr._resolve_command("claude", agent="claude") == ["cat"]


def test_resolve_command_returns_none_when_agent_missing(monkeypatch):
    from fledge_sidecar.routes import sessions as sr
    monkeypatch.delenv("FLEDGE_TEST_COMMAND", raising=False)
    monkeypatch.setattr(sr.shutil, "which", lambda _name: None)
    assert sr._resolve_command("claude", agent="pi") is None
    assert sr._resolve_command("claude", agent="claude") is None


def test_resolve_command_test_command_only_affects_claude(monkeypatch):
    from fledge_sidecar.routes.sessions import _resolve_command
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", "cat")
    monkeypatch.setenv("SHELL", "/bin/bash")
    assert _resolve_command("claude") == ["cat"]           # claude 受測試命令影響
    assert _resolve_command("terminal") == ["/bin/bash", "-l"]  # terminal 不受影響


def test_create_session_passes_terminal_command(tmp_path, monkeypatch):
    """POST kind=terminal → create_session 收到 [$SHELL, -l]。用 spy 攔命令、實際以 cat 起無害 session。"""
    _write_config(tmp_path, monkeypatch)
    monkeypatch.setenv("SHELL", "/bin/bash")
    from fledge_sidecar.routes import sessions as sr
    captured = {}
    real = sr._bridge.create_session

    def spy(command, **kw):
        captured["command"] = command
        return real(command=["cat"], **kw)  # 用 cat 起真 Session、避免 spawn 互動 shell

    monkeypatch.setattr(sr._bridge, "create_session", spy)
    client = TestClient(create_app())
    resp = client.post("/api/sessions", json={"path": str(tmp_path), "account": "work", "kind": "terminal"})
    assert resp.status_code == 200
    assert captured["command"] == ["/bin/bash", "-l"]
    client.delete(f"/api/sessions/{resp.json()['session_id']}")


def test_create_session_defaults_to_claude_when_kind_omitted(tmp_path, monkeypatch):
    """不傳 kind → 預設 claude（向後相容）；命令是 which 解析出的絕對路徑（spec 2026-10-29 §5.7）。"""
    _write_config(tmp_path, monkeypatch)
    monkeypatch.delenv("FLEDGE_TEST_COMMAND", raising=False)
    from fledge_sidecar.routes import sessions as sr
    monkeypatch.setattr(sr.shutil, "which", lambda name: f"/opt/bin/{name}")
    captured = {}
    real = sr._bridge.create_session

    def spy(command, **kw):
        captured["command"] = command
        return real(command=["cat"], **kw)

    monkeypatch.setattr(sr._bridge, "create_session", spy)
    client = TestClient(create_app())
    resp = client.post("/api/sessions", json={"path": str(tmp_path), "account": "work"})
    assert resp.status_code == 200
    assert captured["command"] == ["/opt/bin/claude"]
    client.delete(f"/api/sessions/{resp.json()['session_id']}")


def test_create_session_unknown_account_400(tmp_path, monkeypatch):
    import json
    from pathlib import Path
    from fastapi.testclient import TestClient
    from fledge_sidecar.app import create_app
    cfg = tmp_path / "config.json"
    cfg.write_text(json.dumps({"version": 1, "roots": [], "manual_projects": [],
        "project_overrides": {}, "ui": {}, "subscriptions": [],
        "accounts": {"work": {"config_dir": str(tmp_path / "c"), "label": "工作"}}}), encoding="utf-8")
    monkeypatch.setenv("FLEDGE_CONFIG_PATH", str(cfg))
    monkeypatch.setenv("FLEDGE_TEST_UNAUTH", "1")
    monkeypatch.setenv("FLEDGE_ACCOUNT_ACTIVITY", str(tmp_path / "activity.jsonl"))
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", "true")
    with TestClient(create_app()) as client:
        r = client.post("/api/sessions", json={"path": str(tmp_path), "account": "nope", "kind": "claude"})
        assert r.status_code == 400
        assert not (tmp_path / "activity.jsonl").exists() or \
               (tmp_path / "activity.jsonl").read_text() == ""


def test_create_claude_session_records_open(tmp_path, monkeypatch):
    import json
    from fastapi.testclient import TestClient
    from fledge_sidecar.app import create_app
    cfg = tmp_path / "config.json"
    cfg.write_text(json.dumps({"version": 1, "roots": [], "manual_projects": [],
        "project_overrides": {}, "ui": {}, "subscriptions": [],
        "accounts": {"work": {"config_dir": str(tmp_path / "c"), "label": "工作"}}}), encoding="utf-8")
    monkeypatch.setenv("FLEDGE_CONFIG_PATH", str(cfg))
    monkeypatch.setenv("FLEDGE_TEST_UNAUTH", "1")
    monkeypatch.setenv("FLEDGE_ACCOUNT_ACTIVITY", str(tmp_path / "activity.jsonl"))
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", "true")
    with TestClient(create_app()) as client:
        r = client.post("/api/sessions", json={"path": str(tmp_path), "account": "work", "kind": "claude"})
        assert r.status_code == 200
        sid = r.json()["session_id"]
    events = [json.loads(l) for l in (tmp_path / "activity.jsonl").read_text().splitlines() if l.strip()]
    opens = [e for e in events if e["event"] == "open"]
    assert len(opens) == 1
    assert opens[0]["account"] == "work" and opens[0]["session"] == sid
    from pathlib import Path
    assert opens[0]["project"] == str(Path(tmp_path).resolve())


def test_terminal_session_does_not_record(tmp_path, monkeypatch):
    import json
    from fastapi.testclient import TestClient
    from fledge_sidecar.app import create_app
    cfg = tmp_path / "config.json"
    cfg.write_text(json.dumps({"version": 1, "roots": [], "manual_projects": [],
        "project_overrides": {}, "ui": {}, "subscriptions": [],
        "accounts": {"work": {"config_dir": str(tmp_path / "c"), "label": "工作"}}}), encoding="utf-8")
    monkeypatch.setenv("FLEDGE_CONFIG_PATH", str(cfg))
    monkeypatch.setenv("FLEDGE_TEST_UNAUTH", "1")
    monkeypatch.setenv("FLEDGE_ACCOUNT_ACTIVITY", str(tmp_path / "activity.jsonl"))
    with TestClient(create_app()) as client:
        r = client.post("/api/sessions", json={"path": str(tmp_path), "account": "work", "kind": "terminal"})
        assert r.status_code == 200
    assert not (tmp_path / "activity.jsonl").exists() or \
           (tmp_path / "activity.jsonl").read_text() == ""


def test_spawn_failure_records_close(tmp_path, monkeypatch):
    # SC6a：spawn 失敗 → open 後立即補 close（不留 phantom live span）
    import json
    from fastapi.testclient import TestClient
    from fledge_sidecar.app import create_app
    cfg = tmp_path / "config.json"
    cfg.write_text(json.dumps({"version": 1, "roots": [], "manual_projects": [],
        "project_overrides": {}, "ui": {}, "subscriptions": [],
        "accounts": {"work": {"config_dir": str(tmp_path / "c"), "label": "工作"}}}), encoding="utf-8")
    monkeypatch.setenv("FLEDGE_CONFIG_PATH", str(cfg))
    monkeypatch.setenv("FLEDGE_TEST_UNAUTH", "1")
    monkeypatch.setenv("FLEDGE_ACCOUNT_ACTIVITY", str(tmp_path / "activity.jsonl"))
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", "/nonexistent/binary/xyz")   # PtyProcess.spawn 拋 FileNotFoundError
    with TestClient(create_app(), raise_server_exceptions=False) as client:
        r = client.post("/api/sessions", json={"path": str(tmp_path), "account": "work", "kind": "claude"})
        assert r.status_code == 500   # spawn 失敗重拋 → 500
    events = [json.loads(l) for l in (tmp_path / "activity.jsonl").read_text().splitlines() if l.strip()]
    opens = [e for e in events if e["event"] == "open"]
    closes = [e for e in events if e["event"] == "close"]
    assert len(opens) == 1 and len(closes) == 1
    assert closes[0]["session"] == opens[0]["session"]


def test_install_session_rejects_unknown_id(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    client = TestClient(create_app())
    resp = client.post("/api/sessions", json={
        "path": str(tmp_path), "account": "work", "kind": "install",
        "install_id": "rm-rf-slash",
    })
    assert resp.status_code == 400
    assert resp.json()["error"] == "unknown_install_id"


def test_install_session_uses_allowlist_command_no_account_env(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    captured = _capture_bridge_create(monkeypatch, "sess-install")
    # 用已知 id（node）；命令應來自 install_specs，而非請求帶入
    resp = TestClient(create_app()).post("/api/sessions", json={
        "path": str(tmp_path), "account": "work", "kind": "install", "install_id": "node",
    })
    assert resp.status_code == 200
    # 命令是 [shell, "-lc", "brew install node"]，不是請求傳入的字串
    assert captured["command"][-1] == "brew install node"
    assert captured["command"][-2] == "-lc"
    # 安裝 session：env_overrides 不含 CLAUDE_CONFIG_DIR，且要求移除它
    assert "CLAUDE_CONFIG_DIR" not in captured["env_overrides"]
    assert "CLAUDE_CONFIG_DIR" in (captured.get("env_remove") or [])
    # 安裝跑在 home、不在專案目錄；不傳 account（不歸屬）（plan review #5）
    assert captured["cwd"] == str(Path.home())
    assert captured["project_path"] == str(tmp_path)
    assert "account" not in captured


# ── agent=pi（Pi 作為第二種 agent，spec 2026-10-29 §5.7／§5.8／§6.1 #1-#5）────────────────


def test_pi_session_runs_pi_without_claude_env_and_without_activity(tmp_path: Path, monkeypatch):
    # Pi 沒有帳號概念：帳號照常驗（§5.8），但不注入 CLAUDE_CONFIG_DIR、主動剔除它、不進活動歸屬；
    # 注入 PI_PROGRAM_STATUS=1 讓 Pi 不發支援查詢就送 OSC 7501（§8）
    _write_config(tmp_path, monkeypatch)
    from fledge_sidecar.routes import sessions as sr
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", "cat")   # 不得影響 pi
    monkeypatch.setattr(sr.shutil, "which", lambda name: f"/opt/homebrew/bin/{name}")
    captured = _capture_bridge_create(monkeypatch, "sess-pi")
    resp = TestClient(create_app()).post("/api/sessions", json={
        "path": str(tmp_path), "account": "work", "agent": "pi",
    })
    assert resp.status_code == 200
    assert captured["command"] == ["/opt/homebrew/bin/pi"]
    assert captured["cwd"] == str(tmp_path)
    assert captured["env_overrides"] == {"PI_PROGRAM_STATUS": "1"}
    assert "CLAUDE_CONFIG_DIR" in (captured.get("env_remove") or [])
    assert captured["account"] == "work"                 # wire 上仍帶帳號（§5.8）
    assert captured["session_id"] not in sr._opened_session_ids   # 不記帳號活動


def test_claude_session_still_injects_account_env_and_records_activity(tmp_path: Path, monkeypatch):
    # 對照組：agent 預設 claude 的行為一字不動
    _write_config(tmp_path, monkeypatch)
    from fledge_sidecar.routes import sessions as sr
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", "cat")
    captured = _capture_bridge_create(monkeypatch, "sess-claude")
    resp = TestClient(create_app()).post("/api/sessions", json={
        "path": str(tmp_path), "account": "work",
    })
    assert resp.status_code == 200
    assert captured["command"] == ["cat"]
    assert captured["env_overrides"] == {"CLAUDE_CONFIG_DIR": "/tmp/fake-claude"}
    assert captured.get("env_remove") is None
    assert captured["session_id"] in sr._opened_session_ids


def test_agent_not_found_returns_400_not_500(tmp_path: Path, monkeypatch):
    # 找不到 binary → 400 agent_not_found（前端據此顯示「找不到 pi」），不是 FileNotFoundError 冒成 500；
    # 也不能先 record_open 再失敗（會留 phantom live span）
    _write_config(tmp_path, monkeypatch)
    from fledge_sidecar.routes import sessions as sr
    monkeypatch.delenv("FLEDGE_TEST_COMMAND", raising=False)
    monkeypatch.setattr(sr.shutil, "which", lambda _name: None)
    captured = _capture_bridge_create(monkeypatch, "never")
    opened_before = set(sr._opened_session_ids)      # 模組層集合，別的測試可能留有 id：只看有沒有新增
    client = TestClient(create_app())
    for agent in ("pi", "claude"):
        resp = client.post("/api/sessions", json={"path": str(tmp_path), "account": "work", "agent": agent})
        assert resp.status_code == 400
        assert resp.json() == {"error": "agent_not_found", "agent": agent}
    assert captured == {}
    assert sr._opened_session_ids == opened_before


def test_pi_session_still_requires_valid_account(tmp_path: Path, monkeypatch):
    # §5.8：Pi 不用帳號，但帳號驗證在 agent 分支之前、照常擋。替身擋住 spawn：驗證被跳過時要紅在 400 的斷言，不是真的起 pi
    _write_config(tmp_path, monkeypatch)
    from fledge_sidecar.routes import sessions as sr
    monkeypatch.setattr(sr.shutil, "which", lambda name: f"/opt/homebrew/bin/{name}")
    captured = _capture_bridge_create(monkeypatch, "never")
    resp = TestClient(create_app()).post("/api/sessions", json={
        "path": str(tmp_path), "account": "ghost", "agent": "pi",
    })
    assert resp.status_code == 400
    assert resp.json()["error"] == "unknown_account"
    assert captured == {}


def test_session_rejects_unknown_agent(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    resp = TestClient(create_app()).post("/api/sessions", json={
        "path": str(tmp_path), "account": "work", "agent": "opencode",
    })
    assert resp.status_code == 422


def test_session_rejects_unknown_field_fail_closed(tmp_path: Path, monkeypatch):
    # spec §9 驗收：注入 raw command 應被拒（extra="forbid" → 422），plan review #1
    _write_config(tmp_path, monkeypatch)
    resp = TestClient(create_app()).post("/api/sessions", json={
        "path": str(tmp_path), "account": "work", "command": "rm -rf /",
    })
    assert resp.status_code == 422


def test_codex_login_needs_no_account_and_no_claude_env(tmp_path: Path, monkeypatch):
    # codex 登入是全域的（不分帳號，B-1 收尾票已確認）：不驗帳號、不注入 CLAUDE_CONFIG_DIR，
    # 比照 kind=install。否則前端只能借一個帳號去通過驗證，等於把 workaround 固化在 UI。
    _write_config(tmp_path, monkeypatch)
    captured = _capture_bridge_create(monkeypatch, "sess-codex")
    resp = TestClient(create_app()).post("/api/sessions", json={
        "path": "", "kind": "login", "login_target": "codex",
    })
    assert resp.status_code == 200
    assert captured["command"] == ["codex", "login"]
    assert captured["cwd"] == str(Path.home())
    assert "CLAUDE_CONFIG_DIR" not in captured["env_overrides"]
    assert "CLAUDE_CONFIG_DIR" in (captured.get("env_remove") or [])
    assert "account" not in captured          # 不歸屬、不綁帳號


def test_claude_login_still_requires_valid_account(tmp_path: Path, monkeypatch):
    # 只有 codex 目標免帳號；claude 登入的重點就是寫進「哪一個」帳號的 config_dir
    _write_config(tmp_path, monkeypatch)
    resp = TestClient(create_app()).post("/api/sessions", json={
        "path": "", "account": "nope", "kind": "login", "login_target": "claude",
    })
    assert resp.status_code == 400
    assert resp.json()["error"] == "unknown_account"


def test_login_session_runs_in_home_not_project(tmp_path: Path, monkeypatch):
    # 登入不屬於任何專案（它也刻意不進活動歸屬），而精靈的登入頁根本沒有專案路徑可傳——
    # 沿用 cwd=req.path 的話前端只能編一個假路徑，空字串則直接 spawn 失敗。與 kind=install 一致跑在 home。
    _write_config(tmp_path, monkeypatch)
    captured = _capture_bridge_create(monkeypatch, "sess-login-home")
    resp = TestClient(create_app()).post("/api/sessions", json={
        "path": "", "account": "work", "kind": "login",
    })
    assert resp.status_code == 200
    assert captured["cwd"] == str(Path.home())
    # 帳號 env 仍要注入（登入的重點就是寫進該帳號的 config_dir）
    assert captured["env_overrides"]["CLAUDE_CONFIG_DIR"] == "/tmp/fake-claude"


def test_login_session_injects_account_env_claude(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    captured = _capture_bridge_create(monkeypatch, "sess-login")
    from fledge_sidecar.routes import sessions as sr
    resp = TestClient(create_app()).post("/api/sessions", json={
        "path": str(tmp_path), "account": "work", "kind": "login", "login_target": "claude",
    })
    assert resp.status_code == 200
    assert captured["command"] == ["claude"]
    # 登入 session：注入該帳號 CLAUDE_CONFIG_DIR（_write_config 設 work=/tmp/fake-claude）
    assert captured["env_overrides"]["CLAUDE_CONFIG_DIR"] == "/tmp/fake-claude"
    # login 不是 claude → 不歸屬（不進 _opened_session_ids），與 terminal 對稱（plan review #6）
    assert captured["session_id"] not in sr._opened_session_ids


def test_login_session_codex_target_runs_codex_login(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    captured = _capture_bridge_create(monkeypatch, "sess-login2")
    resp = TestClient(create_app()).post("/api/sessions", json={
        "path": str(tmp_path), "account": "work", "kind": "login", "login_target": "codex",
    })
    assert resp.status_code == 200
    assert captured["command"] == ["codex", "login"]


def test_login_session_unknown_account_400(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    resp = TestClient(create_app()).post("/api/sessions", json={
        "path": str(tmp_path), "account": "ghost", "kind": "login",
    })
    assert resp.status_code == 400
    assert resp.json()["error"] == "unknown_account"


# ── kind=backup（票 05）────────────────────────────────────────────────────────


def _backup_config(tmp_path: Path, monkeypatch, backup_dir: str, with_script: bool = True) -> None:
    cfg = tmp_path / "config.json"
    cfg.write_text(json.dumps({
        "version": 1, "roots": [],
        "accounts": {"default": {"config_dir": str(tmp_path / "claude"), "label": ""}},
        "backup_dir": backup_dir,
    }), encoding="utf-8")
    monkeypatch.setenv("FLEDGE_CONFIG_PATH", str(cfg))
    scripts = tmp_path / "scripts"
    scripts.mkdir(exist_ok=True)
    if with_script:
        (scripts / "backup-claude.sh").write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8")
    monkeypatch.setenv("FLEDGE_BACKUP_SCRIPTS_DIR", str(scripts))


def _post_backup(client, mode: str | None = "run"):
    body = {"path": "", "kind": "backup"}
    if mode is not None:
        body["backup_mode"] = mode
    return client.post("/api/sessions", json=body)


def _capture_create(captured: dict):
    class _Session:
        session_id = "test-backup-session"

    def _create(**kwargs):
        captured.update(kwargs)
        return _Session()

    return _create


def test_backup_session_rejects_injected_command(tmp_path: Path, monkeypatch):
    """安全不變式：未知欄位一律擋掉，命令字串永遠不可能從前端進來。"""
    out = tmp_path / "backups"
    out.mkdir()
    _backup_config(tmp_path, monkeypatch, backup_dir=str(out))
    client = TestClient(create_app())
    resp = client.post("/api/sessions", json={
        "path": "", "kind": "backup", "backup_mode": "run", "command": "rm -rf /",
    })
    assert resp.status_code == 422


def test_backup_session_rejects_unknown_mode(tmp_path: Path, monkeypatch):
    out = tmp_path / "backups"
    out.mkdir()
    _backup_config(tmp_path, monkeypatch, backup_dir=str(out))
    assert _post_backup(TestClient(create_app()), mode="wipe").status_code == 422


def test_backup_session_requires_mode(tmp_path: Path, monkeypatch):
    out = tmp_path / "backups"
    out.mkdir()
    _backup_config(tmp_path, monkeypatch, backup_dir=str(out))
    resp = _post_backup(TestClient(create_app()), mode=None)
    assert resp.status_code == 400
    assert resp.json()["error"] == "backup_mode_required"


def test_backup_session_blocked_when_not_configured(tmp_path: Path, monkeypatch):
    _backup_config(tmp_path, monkeypatch, backup_dir="")
    resp = _post_backup(TestClient(create_app()))
    assert resp.status_code == 400
    assert resp.json()["error"] == "backup_dir_not_set"


def test_backup_session_blocked_on_relative_path(tmp_path: Path, monkeypatch):
    _backup_config(tmp_path, monkeypatch, backup_dir="foo")
    resp = _post_backup(TestClient(create_app()))
    assert resp.json()["error"] == "backup_dir_invalid"


def test_backup_session_blocked_when_inside_source(tmp_path: Path, monkeypatch):
    """spawn 前的閘才是真正的守門：存檔時合法的值可能因為新增帳號而變得不合法。"""
    inside = tmp_path / "claude" / "projects" / "backups"
    inside.mkdir(parents=True)
    _backup_config(tmp_path, monkeypatch, backup_dir=str(inside))
    resp = _post_backup(TestClient(create_app()))
    assert resp.json()["error"] == "backup_dir_inside_source"


def test_backup_session_blocked_when_dir_missing(tmp_path: Path, monkeypatch):
    _backup_config(tmp_path, monkeypatch, backup_dir=str(tmp_path / "gone"))
    resp = _post_backup(TestClient(create_app()))
    assert resp.json()["error"] == "backup_dir_unusable"


def test_backup_session_blocked_when_script_missing(tmp_path: Path, monkeypatch):
    out = tmp_path / "backups"
    out.mkdir()
    _backup_config(tmp_path, monkeypatch, backup_dir=str(out), with_script=False)
    resp = _post_backup(TestClient(create_app()))
    assert resp.json()["error"] == "backup_script_missing"


def test_backup_session_blocked_when_python3_missing(tmp_path: Path, monkeypatch):
    out = tmp_path / "backups"
    out.mkdir()
    _backup_config(tmp_path, monkeypatch, backup_dir=str(out))
    monkeypatch.setattr("fledge_sidecar.routes.sessions.python3_available", lambda: False)
    resp = _post_backup(TestClient(create_app()))
    assert resp.json()["error"] == "python3_missing"


def test_backup_session_gate_order_matches_card(tmp_path: Path, monkeypatch):
    """多個阻斷條件同時成立時回優先序最前的——卡片顯示的修復指引必須與後端
    下一個會擋的東西一致。"""
    _backup_config(tmp_path, monkeypatch, backup_dir="", with_script=False)
    monkeypatch.setattr("fledge_sidecar.routes.sessions.python3_available", lambda: False)
    assert _post_backup(TestClient(create_app())).json()["error"] == "backup_dir_not_set"


def test_backup_session_spawns_with_backend_built_argv(tmp_path: Path, monkeypatch):
    """成功路徑：跑的是後端組的 argv（前端沒有任何影響力），且不綁帳號。"""
    out = tmp_path / "My Backups"  # 含空白，驗證不經 shell
    out.mkdir()
    _backup_config(tmp_path, monkeypatch, backup_dir=str(out))
    captured: dict = {}
    monkeypatch.setattr(
        "fledge_sidecar.routes.sessions._bridge.create_session", _capture_create(captured)
    )
    resp = _post_backup(TestClient(create_app()), mode="list")
    assert resp.status_code == 200
    assert captured["command"][0] == "/bin/bash"
    assert str(out) in captured["command"]
    assert captured["command"][-1] == "--list"
    assert captured["cwd"] == str(Path.home())
    assert captured["env_overrides"] == {}
    assert "CLAUDE_CONFIG_DIR" in captured["env_remove"]


# ── 保險室 Pi：開分頁時再判斷、包一層、讀完緩衝區（設計 §6.4／§6.5）────────────────


def _pi_body(env, **expected) -> dict:
    return {"path": env.project("proj-a"), "account": "work", "agent": "pi", **expected}


def _watch_live(seq: StatusSeq):
    """包住 StatusSeq：每次被呼叫時記下當下活著的 session 數（證明第二次判斷在 Pi 起好之後）"""
    seen: list[int] = []

    def run(python, repo, env):
        seen.append(len(sr._bridge.live_ids()))
        return seq(python, repo, env)
    return run, seen


def test_pi_maintenance_spawns_then_judges_again(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch)
    monkeypatch.setattr(sr.shutil, "which", lambda name: f"/opt/homebrew/bin/{name}")
    captured = _capture_bridge_create(monkeypatch, "sess-n")
    seq = StatusSeq("maintenance", "maintenance")
    resp = _pi_client(monkeypatch, seq).post("/api/sessions", json=_pi_body(env, pi_route="normal"))
    assert resp.status_code == 200
    assert captured["command"] == ["/opt/homebrew/bin/pi"]
    assert captured["env_overrides"] == {"PI_PROGRAM_STATUS": "1"}
    assert len(seq.calls) == 2


def test_pi_normal_is_closed_when_the_mode_flips_after_spawn(tmp_path, monkeypatch):   # 設計 §12 第 1 條
    env = make_vault_env(tmp_path, monkeypatch)
    monkeypatch.setattr(sr.shutil, "which", lambda name: "/bin/cat")      # 真的起一個 PTY
    before = set(sr._bridge.live_ids())
    run, seen = _watch_live(StatusSeq("maintenance", ("sensitive", "s-1")))
    monkeypatch.setattr(workstation_status, "run_workstation_status", run)
    resp = TestClient(create_app()).post("/api/sessions", json=_pi_body(env, pi_route="normal"))
    assert (resp.status_code, resp.json()) == (409, {"error": "pi_route_changed"})
    assert seen[1] == seen[0] + 1                   # 第二次判斷時 Pi 已經起好（計劃審查第 1 條）
    assert sr._bridge.live_ids() == before


def test_pi_close_that_leaves_the_session_live_is_logged(tmp_path, monkeypatch, caplog):   # Codex C2：只記錄
    env = make_vault_env(tmp_path, monkeypatch)
    monkeypatch.setattr(sr.shutil, "which", lambda name: "/bin/cat")
    before = set(sr._bridge.live_ids())
    real_close = sr._bridge.close_session
    monkeypatch.setattr(sr._bridge, "close_session", lambda sid: None)    # 關不掉：session 留在活著清單
    run, _seen = _watch_live(StatusSeq("maintenance", ("sensitive", "s-1")))
    monkeypatch.setattr(workstation_status, "run_workstation_status", run)
    try:
        with caplog.at_level("ERROR", logger="fledge_sidecar.routes.sessions"):
            resp = TestClient(create_app()).post("/api/sessions", json=_pi_body(env, pi_route="normal"))
        leaked = sr._bridge.live_ids() - before
        assert (resp.status_code, resp.json()) == (409, {"error": "pi_route_changed"})
        assert len(leaked) == 1
        assert any(r.levelname == "ERROR" and next(iter(leaked)) in r.getMessage() for r in caplog.records)
    finally:
        for sid in sr._bridge.live_ids() - before:     # 測試自己留下的 PTY 自己收
            real_close(sid)


def test_pi_normal_is_closed_when_the_second_judgment_crashes(tmp_path, monkeypatch):   # 計劃審查第 1 條
    env = make_vault_env(tmp_path, monkeypatch)
    data = json.loads(env.config_path.read_text(encoding="utf-8"))
    data["accounts"]["broken"] = None          # 掃描專案時對它 .get() 會拋 AttributeError
    env.config_path.write_text(json.dumps(data), encoding="utf-8")
    monkeypatch.setattr(sr.shutil, "which", lambda name: "/bin/cat")
    before = set(sr._bridge.live_ids())
    run, seen = _watch_live(StatusSeq("maintenance", ("sensitive", "s-1")))
    monkeypatch.setattr(workstation_status, "run_workstation_status", run)
    resp = TestClient(create_app(), raise_server_exceptions=False).post(
        "/api/sessions", json=_pi_body(env, pi_route="normal"))
    assert resp.status_code == 500
    assert seen[1] == seen[0] + 1
    assert sr._bridge.live_ids() == before


def test_pi_normal_is_closed_when_the_second_judgment_fails(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch)
    monkeypatch.setattr(sr.shutil, "which", lambda name: "/bin/cat")
    resp = _pi_client(monkeypatch, StatusSeq("maintenance", WorkstationStatusError("x"))).post(
        "/api/sessions", json=_pi_body(env, pi_route="normal"))
    assert (resp.status_code, resp.json()) == (503, {"error": "mode_unknown"})
    assert sr._bridge.live_ids() == set()


def test_pi_switch_off_spawns_once_without_asking(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch, vault="omit")
    monkeypatch.setattr(sr.shutil, "which", lambda name: f"/opt/homebrew/bin/{name}")
    captured = _capture_bridge_create(monkeypatch, "sess-off")
    resp = _pi_client(monkeypatch, StatusSeq()).post("/api/sessions", json=_pi_body(env))
    assert resp.status_code == 200 and captured["command"] == ["/opt/homebrew/bin/pi"]


def _turn_on_switch_during_spawn(monkeypatch, env, *, marker_only: bool) -> None:
    """包住真的 create_session：session 建好、回傳之前，模擬使用者在這段空窗打開開關"""
    real = sr._bridge.create_session

    def wrapped(*args, **kwargs):
        session = real(*args, **kwargs)
        vault_marker_path(env.config_path).touch()
        if not marker_only:
            data = json.loads(env.config_path.read_text(encoding="utf-8"))
            data["vault"] = {"enabled": True, "repo": str(env.repo), "python": sys.executable,
                             "localai_home": ""}
            env.config_path.write_text(json.dumps(data), encoding="utf-8")
        return session
    monkeypatch.setattr(sr._bridge, "create_session", wrapped)


def test_pi_switch_turned_on_during_spawn_and_vault_mode_is_409(tmp_path, monkeypatch):   # Codex C1
    env = make_vault_env(tmp_path, monkeypatch, vault="omit")
    monkeypatch.setattr(sr.shutil, "which", lambda name: "/bin/cat")
    before = set(sr._bridge.live_ids())
    _turn_on_switch_during_spawn(monkeypatch, env, marker_only=False)
    seq = StatusSeq(("sensitive", "s-1"))                 # 恰好一次：第一次判斷（開關關著）沒問
    resp = _pi_client(monkeypatch, seq).post("/api/sessions", json=_pi_body(env))
    assert (resp.status_code, resp.json()) == (409, {"error": "pi_route_changed"})
    assert set(sr._bridge.live_ids()) == before
    assert len(seq.calls) == 1


def test_pi_only_the_marker_appears_during_spawn_is_closed(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch, vault="omit")
    monkeypatch.setattr(sr.shutil, "which", lambda name: "/bin/cat")
    before = set(sr._bridge.live_ids())
    _turn_on_switch_during_spawn(monkeypatch, env, marker_only=True)
    seq = StatusSeq()
    resp = _pi_client(monkeypatch, seq).post("/api/sessions", json=_pi_body(env))
    assert (resp.status_code, resp.json()) == (500, {"error": "config_unreadable"})
    assert set(sr._bridge.live_ids()) == before
    assert seq.calls == []


def test_pi_switch_turned_on_during_spawn_but_maintenance_is_allowed(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch, vault="omit")
    monkeypatch.setattr(sr.shutil, "which", lambda name: "/bin/cat")
    _turn_on_switch_during_spawn(monkeypatch, env, marker_only=False)
    seq = StatusSeq("maintenance")
    resp = _pi_client(monkeypatch, seq).post("/api/sessions", json=_pi_body(env))
    try:
        assert resp.status_code == 200
        assert len(seq.calls) == 1
    finally:
        if resp.status_code == 200:
            sr._bridge.close_session(resp.json()["session_id"])


def test_pi_vault_spawns_the_wrapper_with_the_panel_env(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch)
    captured = _capture_bridge_create(monkeypatch, "sess-v")
    resp = _pi_client(monkeypatch, StatusSeq(("sensitive", "s-1"))).post("/api/sessions", json=_pi_body(
        env, pi_route="vault", pi_session_id="s-1", pi_workspace="proj-a"))
    assert resp.status_code == 200
    assert captured["command"] == [*SHELL_WRAPPER, sys.executable, "scripts/agent.py", "pi",
                                   "--workspace", "proj-a"]
    assert captured["cwd"] == str(env.repo)
    vault = parse_vault(json.loads(env.config_path.read_text(encoding="utf-8"))["vault"])
    assert captured["env_overrides"] == panel_env(vault)
    assert captured["env_remove"] == vault_env_remove(vault)      # localai_home 空白：LOCALAI_HOME 一起剔除
    assert "LOCALAI_HOME" not in captured["env_overrides"]
    assert captured["project_path"] == env.project("proj-a")
    assert "sess-v" in sr._vault_session_ids and "sess-v" not in sr._opened_session_ids


# 上一條用替身 bridge 建 session，id 進了保險室集合卻不會有 close 把它拿掉；autouse fixture 要清掉，
# 否則它一路帶到後面的測試。這條要排在上一條後面才驗得到（單獨跑永遠是空的）
def test_vault_ids_from_the_previous_test_do_not_leak():
    assert sr._vault_session_ids == set()


@pytest.mark.parametrize("expected", [
    {},                                                               # 舊版前端：當成要 normal
    {"pi_route": "normal"},
    {"pi_route": "vault", "pi_session_id": "s-OLD", "pi_workspace": "proj-a"},
    {"pi_route": "vault", "pi_session_id": "s-1", "pi_workspace": "other"},
])
def test_pi_expected_mismatch_is_409_without_spawning(tmp_path, monkeypatch, expected):
    env = make_vault_env(tmp_path, monkeypatch)
    captured = _capture_bridge_create(monkeypatch, "never")
    resp = _pi_client(monkeypatch, StatusSeq(("sensitive", "s-1"))).post(
        "/api/sessions", json=_pi_body(env, **expected))
    assert (resp.status_code, resp.json()) == (409, {"error": "pi_route_changed"})
    assert captured == {}


def test_pi_expected_vault_but_now_maintenance_is_409(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch)
    captured = _capture_bridge_create(monkeypatch, "never")
    resp = _pi_client(monkeypatch, StatusSeq("maintenance")).post("/api/sessions", json=_pi_body(
        env, pi_route="vault", pi_session_id="s-1", pi_workspace="proj-a"))
    assert resp.status_code == 409 and captured == {}


def test_pi_with_a_broken_config_never_spawns(tmp_path, monkeypatch):
    env = make_vault_env(tmp_path, monkeypatch)
    env.config_path.write_text("{", encoding="utf-8")
    captured = _capture_bridge_create(monkeypatch, "never")
    resp = _pi_client(monkeypatch, StatusSeq()).post("/api/sessions", json=_pi_body(env))
    assert (resp.status_code, resp.json()) == (500, {"error": "config_unreadable"})
    assert captured == {}


def test_pi_with_a_broken_config_logs_the_read_error_kind(tmp_path, monkeypatch, caplog):   # 票 64
    env = make_vault_env(tmp_path, monkeypatch)
    env.config_path.write_text("{", encoding="utf-8")
    _capture_bridge_create(monkeypatch, "never")
    with caplog.at_level("WARNING", logger="fledge_sidecar.vault.judge"):
        resp = _pi_client(monkeypatch, StatusSeq()).post("/api/sessions", json=_pi_body(env))
    assert resp.json() == {"error": "config_unreadable"}
    assert [r.getMessage() for r in caplog.records if r.name == "fledge_sidecar.vault.judge"] == [
        "pi route: config_unreadable (config: JSONDecodeError)"]


def test_pi_with_a_vault_section_missing_enabled_never_spawns(tmp_path, monkeypatch):   # 計劃審查第 2 條
    env = make_vault_env(tmp_path, monkeypatch)
    data = json.loads(env.config_path.read_text(encoding="utf-8"))
    del data["vault"]["enabled"]                     # 手改時刪錯一行，三個路徑還在
    env.config_path.write_text(json.dumps(data), encoding="utf-8")
    vault_marker_path(env.config_path).unlink()      # 這條只驗解析規則，不靠記號
    captured = _capture_bridge_create(monkeypatch, "never")
    client = _pi_client(monkeypatch, StatusSeq())
    resp = client.post("/api/pi/route", json={"path": env.project("proj-a")})
    assert (resp.status_code, resp.json()) == (500, {"error": "config_unreadable"})
    resp = client.post("/api/sessions", json=_pi_body(env))            # 舊前端：沒帶預期結果
    assert (resp.status_code, resp.json()) == (500, {"error": "config_unreadable"})
    assert captured == {}


def test_pi_after_the_config_is_rebuilt_without_the_switch_never_spawns(tmp_path, monkeypatch):   # 計劃審查第 3 條
    env = make_vault_env(tmp_path, monkeypatch)                        # 開關打開，記號在
    captured = _capture_bridge_create(monkeypatch, "never")
    client = _pi_client(monkeypatch, StatusSeq())
    env.config_path.unlink()
    assert client.put("/api/config/subscriptions", json={"subscriptions": []}).status_code == 200
    resp = client.post("/api/sessions", json={"path": env.project("proj-a"), "account": "default",
                                              "agent": "pi"})        # 重建的設定檔只有內建的 default 帳號
    assert (resp.status_code, resp.json()) == (500, {"error": "config_unreadable"})
    assert captured == {}


def _child_script(tmp_path: Path, body: str) -> str:
    path = tmp_path / "child.sh"
    path.write_text("#!/bin/sh\n" + body, encoding="utf-8")
    path.chmod(0o755)
    return str(path)


def _collect_until_close(ws, limit: float) -> tuple[bytes, dict | None, float]:
    """有限時間內收 bytes 直到 close；逾時回 close=None，讓測試紅在斷言而不是卡住整套。"""
    data, started = b"", time.monotonic()
    while time.monotonic() - started < limit:
        msg = _try_recv_message(ws, 0.5)
        if msg is None:
            continue
        if msg["type"] == "websocket.close":
            return data, msg, time.monotonic() - started
        data += msg.get("bytes") or b""
    return data, None, time.monotonic() - started


def _fake_dead_vault_session(monkeypatch, sid: str, read) -> None:
    """替身：子程序已經結束、id 在保險室集合裡，讀緩衝區交給 read（直接驗讀完緩衝區本身，不靠平台的 PTY 行為）。"""
    monkeypatch.setattr(sr, "_vault_session_ids", {sid})
    monkeypatch.setattr(sr._bridge, "has_session", lambda _sid: True)
    monkeypatch.setattr(sr._bridge, "is_alive", lambda _sid: False)
    monkeypatch.setattr(sr._bridge, "read_nonblocking", lambda _sid, *a, **k: read())


def test_vault_drain_sends_leftover_output_before_4001(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    chunks = [b"TAIL-", b"MARK-7c1"]
    _fake_dead_vault_session(monkeypatch, "fake-v", lambda: chunks.pop(0) if chunks else b"")
    with TestClient(create_app()).websocket_connect("/ws/fake-v") as ws:
        data, closed, _ = _collect_until_close(ws, 5.0)
    assert closed is not None and closed["code"] == 4001
    assert data == b"TAIL-MARK-7c1"


def test_vault_drain_stops_at_the_time_limit_when_output_never_ends(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)

    def endless() -> bytes:
        time.sleep(0.05)                # 跑在 executor thread：模擬 select 的等待，避免空轉灌爆佇列
        return b"x"
    _fake_dead_vault_session(monkeypatch, "fake-v", endless)
    with TestClient(create_app()).websocket_connect("/ws/fake-v") as ws:
        data, closed, elapsed = _collect_until_close(ws, 10.0)
    assert closed is not None and closed["code"] == 4001
    assert elapsed < 8                  # 上限 2 秒，留足餘裕
    assert b"x" in data                 # 真的進了讀完緩衝區，不是直接收尾


@pytest.mark.parametrize("numbering", ["low", "high"])
def test_vault_tail_reaches_the_screen_after_pause_and_resume(tmp_path: Path, monkeypatch, request, numbering):
    if numbering == "high":
        request.getfixturevalue("high_fd")
    # 守的是使用者看得到的結果（最後的輸出送到畫面、之後才 4001），不是讀完緩衝區的機制
    _write_config(tmp_path, monkeypatch)
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", _child_script(tmp_path, "sleep 1\nprintf 'TAIL-MARK-7c1'\n"))
    client = TestClient(create_app())
    sid = client.post("/api/sessions", json={"path": str(tmp_path), "account": "work"}).json()["session_id"]
    sr._vault_session_ids.add(sid)
    with client.websocket_connect(f"/ws/{sid}") as ws:
        ws.send_text(json.dumps({"type": "pause"}))     # 子程序印出最後一段時正好暫停中
        time.sleep(2.0)
        ws.send_text(json.dumps({"type": "resume"}))
        data, closed, _ = _collect_until_close(ws, 10.0)
    assert closed is not None and closed["code"] == 4001
    assert b"TAIL-MARK-7c1" in data


def test_vault_drain_is_bounded_when_a_grandchild_keeps_writing(tmp_path: Path, monkeypatch):
    # 守的是：就算孫程序還握著終端機，4001 也在幾秒內送到（讀完緩衝區的上限由上面的替身測試守）
    _write_config(tmp_path, monkeypatch)
    stop = tmp_path / "stop"
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", _child_script(tmp_path, (
        f"( trap '' HUP; while [ ! -f '{stop}' ]; do echo x; sleep 0.05; done ) &\n"
        "sleep 0.5\nexit 0\n")))
    client = TestClient(create_app())
    sid = client.post("/api/sessions", json={"path": str(tmp_path), "account": "work"}).json()["session_id"]
    sr._vault_session_ids.add(sid)
    try:
        with client.websocket_connect(f"/ws/{sid}") as ws:
            started = time.monotonic()
            closed = None
            while time.monotonic() - started < 10:
                msg = _try_recv_message(ws, 1.0)
                if msg is not None and msg["type"] == "websocket.close":
                    closed = msg
                    break
            assert closed is not None and closed["code"] == 4001
            assert time.monotonic() - started < 8
    finally:
        stop.touch()


def test_vault_id_is_dropped_when_the_session_closes(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", "cat")
    client = TestClient(create_app())
    sid = client.post("/api/sessions", json={"path": str(tmp_path), "account": "work"}).json()["session_id"]
    sr._vault_session_ids.add(sid)
    client.delete(f"/api/sessions/{sid}")
    assert sid not in sr._vault_session_ids


# ── 調度的 session：建立、關閉、WebSocket（票 68）──────────────────────────────
#
# 兩件事決定這一段的寫法：
# - 「其他請求照常」只有在同一個事件迴圈裡才測得出來。TestClient 沒用 with 時，每個請求與每條
#   WebSocket 各開一個迴圈，卡住其中一個別的照樣通過。所以一律走 `tracked.serve()`。
# - 可能卡住的呼叫放在有時限的背景執行緒：程式改壞時要紅在斷言，不是整套停住。

_STILL_WAITING = 0.4        # 等這麼久還沒發生，就當它在等

# 不讀輸入，直到 go 檔案出現；之後把收到的逐段寫進 out。帶第三個參數時從頭到尾一直輸出，
# 看得出這時輸出有沒有送到畫面。父程序換人（sidecar 沒了）就自己結束，不留孤兒。
_DEAF = """
import os, select, sys, time, tty
go, out, ticks = sys.argv[1], sys.argv[2], len(sys.argv) > 3
parent = os.getppid()
tty.setraw(0)
os.write(1, b"READY")
while os.getppid() == parent:
    if ticks:
        os.write(1, b"tick ")
    if os.path.exists(go) and select.select([0], [], [], 0.01)[0]:
        with open(out, "ab") as f:
            f.write(os.read(0, 65536))
    else:
        time.sleep(0.01)
"""

# 一行一個指令的假程式：回話、報自己的視窗大小、結束。
_TALKER = """
while read -r line; do
  case "$line" in
    size) echo "size:$(stty size)" ;;
    quit) exit 0 ;;
    *) echo "got:$line" ;;
  esac
done
"""


def _until(check: Callable, seconds: float = 5.0, what: str = "條件"):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(0.01)
    raise AssertionError(f"{seconds} 秒內沒有等到：{what}")


class _Background:
    """在另一條執行緒跑一個呼叫。"""

    def __init__(self, fn: Callable, *args) -> None:
        self.done = threading.Event()
        self._value = self._error = None

        def run() -> None:
            try:
                self._value = fn(*args)
            except BaseException as e:
                self._error = e
            self.done.set()

        threading.Thread(target=run, daemon=True).start()

    def is_waiting(self) -> bool:
        return not self.done.wait(_STILL_WAITING)

    def result(self, seconds: float = 5.0):
        assert self.done.wait(seconds), f"{seconds} 秒內沒有返回"
        if self._error is not None:
            raise self._error
        return self._value


def _within(seconds: float, fn: Callable, *args):
    return _Background(fn, *args).result(seconds)


def _collect(ws, wanted: bytes, seconds: float = 5.0) -> bytes:
    """收到出現 wanted 為止。"""
    got = b""
    deadline = time.monotonic() + seconds
    while wanted not in got:
        left = deadline - time.monotonic()
        assert left > 0, f"沒有等到 {wanted!r}，只收到 {got[-200:]!r}"
        msg = _within(left + 1, _try_recv_message, ws, min(left, 0.5))
        got += (msg or {}).get("bytes") or b""
    return got


def _still_flows(ws, wanted: bytes) -> bool:
    """看一小段時間，到最後還有沒有在送；暫停前已經在路上的不算。"""
    end = time.monotonic() + _STILL_WAITING
    last = b""
    while time.monotonic() < end:
        last = (_within(5, _try_recv_message, ws, 0.05) or {}).get("bytes") or b""
    return wanted in last


class _Tracked:
    """換上全新的 bridge（用過 close_all 的永久不收調度的 session），並收拾開過的程序。"""

    def __init__(self, tmp_path: Path, monkeypatch) -> None:
        self.tmp_path = tmp_path
        self.monkeypatch = monkeypatch
        self.activity = tmp_path / "activity.jsonl"
        self.sessions: list[Session] = []
        self.bridge = PtyBridge(on_close=sr._on_close)
        monkeypatch.setattr(sr, "_bridge", self.bridge)
        monkeypatch.setenv("FLEDGE_ACCOUNT_ACTIVITY", str(self.activity))

    # --- 開程序 ---

    def start(self, command: str = "cat", *, session_id: str | None = None, gate=None, **extra) -> Session:
        self.monkeypatch.setenv("FLEDGE_TEST_COMMAND", command)
        session = sr.start_claude_session(
            path=str(self.tmp_path), account="work", config_dir=str(self.tmp_path / "claude"),
            session_id=session_id or f"tracked-{len(self.sessions)}",
            gate=gate or (lambda create: create()), **extra)
        self.sessions.append(session)
        return session

    def plain(self, command: str = "cat", *, session_id: str = "plain") -> Session:
        """一般分頁。不進 `sessions`：那份清單的收拾與等斷線都靠調度專用的狀態。"""
        self.monkeypatch.setenv("FLEDGE_TEST_COMMAND", command)
        return sr.start_claude_session(
            path=str(self.tmp_path), account="work", config_dir=str(self.tmp_path / "claude"),
            session_id=session_id)

    def script(self, name: str, body: str) -> str:
        path = self.tmp_path / name
        path.write_text("#!/bin/sh\n" + body, encoding="utf-8")
        path.chmod(0o755)
        return str(path)

    def deaf(self, name: str = "deaf", *, ticks: bool = False, is_tracked: bool = True) -> "_Deaf":
        source = self.tmp_path / "deaf.py"
        source.write_text(_DEAF, encoding="utf-8")
        go, out = self.tmp_path / f"{name}.go", self.tmp_path / f"{name}.out"
        command = f"{sys.executable} {source} {go} {out}" + (" ticks" if ticks else "")
        if is_tracked:
            session = self.start(command, session_id=name)
        else:
            session = self.plain(command, session_id=name)
        # 等它切到 raw 模式：在那之前終端機會替它收下輸入、裝不下的直接丟掉，寫入不會卡住
        got = b""

        def is_ready() -> bool:
            nonlocal got
            got += self.bridge.read_nonblocking(name)
            return b"READY" in got

        _until(is_ready, what="假程式就緒")
        return _Deaf(session, go, out)

    def dispatcher(self, command: str = "cat", request_id: str = "m1") -> tuple[str, Session]:
        """經過登記表開一個總調度，回（run_id, session）。"""
        result = self.launch_dispatcher(command, request_id)
        assert result.outcome == "created"
        return result.run_id, self.sessions[-1]

    def launch_dispatcher(self, command: str = "cat", request_id: str = "m1") -> Outcome:
        run_id = registry.run_id_for("manual", request_id)
        snap = LaunchSnapshot(
            role="dispatcher", run_id=run_id, ws=None, project_path=str(self.tmp_path),
            project_identity=(1, 1), account="work", config_dir=str(self.tmp_path / "claude"),
            session_name="n", preamble="", brief="")
        return registry.launch(
            ("manual", "", request_id), f"attempt-{request_id}", snap, "總調度", "digest", None,
            lambda _snap, session_id, gate: self.start(command, session_id=session_id, gate=gate))

    # --- 連線 ---

    def _release(self) -> None:
        """放開卡住的寫入：事件迴圈被占住時，不先放開就連離開都走不完。"""
        for session in list(self.bridge.sessions.values()):
            if not session.tracked:      # 程式被改壞時一般分頁可能關不掉，先讓它結束
                with contextlib.suppress(OSError):
                    os.kill(session.pty.pid, signal.SIGKILL)
        self.bridge.close_all()

    @contextlib.contextmanager
    def serve(self) -> Iterator[TestClient]:
        """所有請求共用同一個事件迴圈的 client。"""
        with TestClient(create_app(), raise_server_exceptions=False) as client:
            try:
                yield client
            finally:
                self._release()

    @contextlib.contextmanager
    def connect(self, client: TestClient, session_id: str, *, wait_detached: bool = True):
        with client.websocket_connect(f"/ws/{session_id}") as ws:
            send = ws.send
            ws.send = lambda message: _within(5, send, message)      # 事件迴圈被占住時紅在這裡，不是停住
            try:
                yield ws
            except BaseException:
                self._release()
                raise
            if wait_detached:
                # 等 sidecar 真的處理完斷線：client 一離開就會取消那條處理，留下沒人管的讀取
                tracked = next(s for s in self.sessions if s.session_id == session_id)
                before = tracked._control._attached
                ws.close()
                _until(lambda: tracked._control._attached < max(before, 1), what="sidecar 處理完斷線")
                # 取消的那次讀取還會在執行緒裡跑一下（最多 0.2 秒），讀到的沒有人收。前端隔 1 秒以上
                # 才重連，碰不到；這裡馬上重連，要先等它放手
                with tracked.reading(1) as is_free:
                    assert is_free or tracked._control._attached

    # --- 查帳 ---

    def events(self, session_id: str) -> list[str]:
        if not self.activity.exists():
            return []
        rows = map(json.loads, self.activity.read_text(encoding="utf-8").splitlines())
        return [row["event"] for row in rows if row["session"] == session_id]

    def cleanup(self) -> None:
        self.bridge.close_all()
        for session in self.sessions:
            session._control.signal(signal.SIGKILL)      # 已經回收的不會送


class _Deaf(SimpleNamespace):
    """不讀輸入的程式；`listen()` 之後才開始讀。"""

    def __init__(self, session: Session, go: Path, out: Path) -> None:
        super().__init__(session=session, id=session.session_id, go=go, out=out)

    def listen(self) -> None:
        self.go.touch()

    def heard(self) -> bytes:
        return self.out.read_bytes() if self.out.exists() else b""


def _pending(session_id: str) -> int:
    """還沒寫進終端機的位元組數。"""
    inputs = sr._tracked_input
    with inputs._lock:
        return sum(map(len, inputs._queues.get(session_id, ())))


@pytest.fixture
def tracked(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    rig = _Tracked(tmp_path, monkeypatch)
    yield rig
    rig.cleanup()
    # 寫入執行緒跟著 session 走：session 沒了就不能還留著
    _until(lambda: not [t for t in threading.enumerate() if t.name.startswith("dispatch-input")],
           what="寫入執行緒結束")
    assert [s.session_id for s in rig.sessions if _pending(s.session_id)] == []
    assert [s.session_id for s in rig.sessions if s.alive()] == [], "留下子程序"


# --- 建立 ---

def _fake_which(monkeypatch, found: bool = True) -> None:
    monkeypatch.delenv("FLEDGE_TEST_COMMAND", raising=False)
    monkeypatch.setattr(sr.shutil, "which", lambda name: f"/opt/bin/{name}" if found else None)


def test_plain_claude_argv_unchanged(tmp_path: Path, monkeypatch):
    """一般分頁：指令恰好是 claude 的路徑、環境只多 CLAUDE_CONFIG_DIR，也不帶任何調度的參數。"""
    _write_config(tmp_path, monkeypatch)
    monkeypatch.setenv("FLEDGE_ACCOUNT_ACTIVITY", str(tmp_path / "activity.jsonl"))
    _fake_which(monkeypatch)
    captured = _capture_bridge_create(monkeypatch, "sess-c")
    resp = TestClient(create_app()).post("/api/sessions", json={"path": str(tmp_path), "account": "work"})
    assert (resp.status_code, resp.json()) == (200, {"session_id": "sess-c", "ws_url": "/ws/sess-c"})
    assert len(captured.pop("session_id")) == 32
    assert captured == {
        "command": ["/opt/bin/claude"], "cwd": str(tmp_path), "project_path": str(tmp_path),
        "env_overrides": {"CLAUDE_CONFIG_DIR": "/tmp/fake-claude"}, "account": "work"}


def test_agent_not_found_shape_unchanged(tmp_path: Path, monkeypatch):
    _write_config(tmp_path, monkeypatch)
    _fake_which(monkeypatch, found=False)
    opened: list = []
    monkeypatch.setattr(sr.account_activity, "record_open", lambda *a: opened.append(a))
    resp = TestClient(create_app()).post("/api/sessions", json={"path": str(tmp_path), "account": "work"})
    assert (resp.status_code, resp.json()) == (400, {"error": "agent_not_found", "agent": "claude"})
    assert opened == []


def test_dispatch_start_without_claude_leaves_no_activity(tracked, monkeypatch):
    _fake_which(monkeypatch, found=False)
    entered: list = []
    with pytest.raises(sr.AgentNotFound):
        sr.start_claude_session(path="/p", account="work", config_dir="/c", session_id="s1",
                                gate=lambda create: entered.append(create))
    assert entered == [] and tracked.events("s1") == []


def test_extra_args_are_appended_verbatim(tracked, monkeypatch):
    _fake_which(monkeypatch)
    captured = _capture_bridge_create(monkeypatch, "s1")
    extra = ("--name", "w1", "--", "第一行\n--model x")
    sr.start_claude_session(path="/p", account="work", config_dir="~/c", session_id="s1", extra_args=extra,
                            extra_env={"FLEDGE_X": "1", "CLAUDE_CONFIG_DIR": "/wrong"},
                            gate=lambda create: create())
    assert captured["command"][:1] == ["/opt/bin/claude"]
    assert tuple(captured["command"][1:]) == extra
    # 帳號的資料夾一定以呼叫端指定的帳號為準，否則工作會跑在別的帳號上
    assert captured["env_overrides"] == {"FLEDGE_X": "1", "CLAUDE_CONFIG_DIR": str(Path("~/c").expanduser())}
    assert captured.get("tracked") is True


def test_revoked_records_close(tracked):
    """閘門拒絕：有開始也有結束，沒有開出程序。"""
    def refuse(_create):
        assert tracked.events("s1") == ["open"]      # 進閘門之前就記了開始
        raise Revoked("run_ended")

    with pytest.raises(Revoked):
        tracked.start(session_id="s1", gate=refuse)
    assert tracked.events("s1") == ["open", "close"]
    assert tracked.bridge.live_ids() == set()


def test_error_after_create_leaves_activity_open_until_closed(tracked):
    """程序開出來之後才出錯：它還在跑，提早記結束的話，之後的用量就不算在這個帳號上。"""
    def fail_after_create(create):
        tracked.sessions.append(create())
        raise RuntimeError("late")

    with pytest.raises(RuntimeError, match="late"):
        tracked.start(session_id="s1", gate=fail_after_create)
    assert tracked.events("s1") == ["open"]
    assert sr.close_session_by_id("s1") is True
    assert tracked.events("s1") == ["open", "close"]


class _Interrupted(BaseException):
    """不是 Exception 的中斷。"""


def test_interrupted_start_without_session_records_close(tracked):
    """登記表會接住中斷、不往外拋；這裡不補記的話，活動就一直開著，用量算錯帳號。"""
    interrupt = _Interrupted()

    def interrupted(_create):
        raise interrupt

    with pytest.raises(_Interrupted) as caught:
        tracked.start(session_id="s1", gate=interrupted)
    assert caught.value is interrupt
    assert tracked.events("s1") == ["open", "close"]
    assert "s1" not in sr._opened_session_ids


def test_interrupted_start_with_session_leaves_activity_open(tracked):
    """中斷時程序已經在 bridge 裡跑：真的結束時才記。"""
    def interrupted(create):
        tracked.sessions.append(create())
        raise _Interrupted

    with pytest.raises(_Interrupted):
        tracked.start(session_id="s1", gate=interrupted)
    assert tracked.events("s1") == ["open"]
    assert sr.close_session_by_id("s1") is True
    assert tracked.events("s1") == ["open", "close"]


def test_plain_start_failure_never_touches_bridge_lock(tracked, monkeypatch):
    """一般分頁開不起來：直接補記結束，不必等別人放開 bridge 的鎖。"""
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", "/nonexistent/claude")
    asked: list[str] = []
    monkeypatch.setattr(tracked.bridge, "has_session", lambda sid: asked.append(sid) or False)
    with tracked.bridge._lock:
        start = _Background(lambda: sr.start_claude_session(
            path=str(tracked.tmp_path), account="work", config_dir="/c", session_id="s1"))
        with pytest.raises(FileNotFoundError):
            start.result()
    assert asked == []
    assert tracked.events("s1") == ["open", "close"]


def test_plain_tab_that_cannot_be_prepared_is_an_error_with_its_activity_closed(tracked, monkeypatch):
    """設非阻塞失敗，前端看到的和開不起終端機程序一樣：500、活動恰好補記一次結束、不留登記。"""
    hits = []

    def set_blocking(fd: int, _blocking: bool) -> None:
        hits.append(fd)
        raise OSError("人工注入")
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", "cat")
    with tracked.serve() as client:
        with monkeypatch.context() as m:
            m.setattr(os, "set_blocking", set_blocking)
            resp = client.post("/api/sessions", json={"path": str(tracked.tmp_path), "account": "work"})
        # 要在這裡看：離開 serve 時會把還留著的都收掉
        assert resp.status_code == 500 and len(hits) == 1
        assert tracked.bridge.live_ids() == set()
        rows = [json.loads(line) for line in tracked.activity.read_text(encoding="utf-8").splitlines()]
        assert [row["event"] for row in rows] == ["open", "close"] and rows[0]["session"] == rows[1]["session"]


def test_plain_tab_opens_even_when_no_thread_can_be_started_for_it(tracked, monkeypatch):
    """寫入執行緒一時開不起來：分頁照常開、活動照常記，打的字先排著，開得起來就送到。"""
    real_start, tries, is_broken = threading.Thread.start, [], True

    def start(self) -> None:
        if self.name.startswith("session-input"):
            tries.append(self.name)
            if is_broken:
                raise RuntimeError("can't start new thread")
        real_start(self)
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", tracked.script("talker", _TALKER))
    monkeypatch.setattr(threading.Thread, "start", start)
    with tracked.serve() as client:
        resp = client.post("/api/sessions", json={"path": str(tracked.tmp_path), "account": "work"})
        assert resp.status_code == 200
        sid = resp.json()["session_id"]
        with client.websocket_connect(f"/ws/{sid}") as ws:
            ws.send_bytes(b"hello\n")
            _until(lambda: len(tries) >= 2, what="有在再試")
            assert tracked.bridge.live_ids() == {sid} and tracked.events(sid) == ["open"]
            is_broken = False
            _collect(ws, b"got:hello")
        assert client.delete(f"/api/sessions/{sid}").status_code == 200
        assert tracked.events(sid) == ["open", "close"]


def test_activity_is_closed_exactly_once(tracked, monkeypatch):
    """兩條執行緒同時收尾：讓「看有沒有」的人在動手拿掉之前停住，等另一個也看過。"""
    barrier = threading.Barrier(2)

    class Racing(set):
        def __contains__(self, item) -> bool:
            is_in = super().__contains__(item)
            with contextlib.suppress(threading.BrokenBarrierError):
                barrier.wait(_STILL_WAITING)
            return is_in

    monkeypatch.setattr(sr, "_opened_session_ids", Racing({"s1"}))
    ends = [_Background(sr._on_close, SimpleNamespace(session_id="s1")) for _ in range(2)]
    for end in ends:
        end.result()
    assert tracked.events("s1") == ["close"]


def test_launch_after_bridge_shutdown_starts_nothing(tracked):
    """bridge 已經關閉：不開程式。活動紀錄仍然有開始也有結束，不會被當成一直開著。"""
    tracked.bridge.close_all()
    result = _within(5, tracked.launch_dispatcher)
    assert (result.outcome, result.code) == ("failed", "start_lost")
    assert tracked.sessions == [] and tracked.bridge.live_ids() == set()
    lost, = registry._settled.values()
    assert tracked.events(lost.session_id) == ["open", "close"]


def test_shutdown_during_launch_does_not_deadlock(tracked, monkeypatch):
    """建立途中 bridge 開始關閉：新開的會當場關掉並回呼，這時登記表的鎖與閘門都還握著。"""
    real = tracked.bridge._register

    def register(session):
        assert registry._gate.locked()
        _within(3, tracked.bridge.close_all)
        return real(session)
    monkeypatch.setattr(tracked.bridge, "_register", register)
    _, session = _within(5, tracked.dispatcher)
    assert not session.alive()
    assert tracked.events(session.session_id) == ["open", "close"]


# --- 關閉 ---

def test_registry_closes_through_current_bridge(tracked):
    """登記表補關時用的是模組現在的 bridge，不是匯入當下的那一個。"""
    session = tracked.start()
    assert registry.close_session(session.session_id) is True
    assert tracked.bridge.live_ids() == set()


@pytest.mark.parametrize("kind", ["claude", "terminal", "pi"])
@pytest.mark.parametrize("how", ["delete", "exit"])
def test_plain_close_does_not_wait_for_gate(tracked, monkeypatch, kind, how):
    """調度開工卡住（兩把鎖都被握著）時，一般分頁照常關閉與收尾。"""
    talker = tracked.script("pi", _TALKER)
    monkeypatch.setenv("PATH", f"{tracked.tmp_path}{os.pathsep}{os.environ['PATH']}")
    monkeypatch.setenv("SHELL", talker)
    tracked.dispatcher()
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", talker)
    body = {"path": str(tracked.tmp_path), "account": "work"}
    body |= {"agent": "pi"} if kind == "pi" else {"kind": kind}
    with tracked.serve() as client:
        sid = client.post("/api/sessions", json=body).json()["session_id"]
        if how == "delete":
            with registry._lock, registry._gate:
                resp = _within(3, client.delete, f"/api/sessions/{sid}")
                assert (resp.status_code, resp.json()) == (200, {"closed": sid})
        else:
            with client.websocket_connect(f"/ws/{sid}") as ws, registry._lock, registry._gate:
                ws.send_bytes(b"quit\n")
                _, closed, _ = _within(6, _collect_until_close, ws, 5.0)
                assert closed is not None and closed["code"] == 4001
        assert sid not in tracked.bridge.live_ids()
    assert tracked.events(sid) == (["open", "close"] if kind == "claude" else [])


def test_plain_delete_response_ignores_close_result(tracked, monkeypatch):
    """一般分頁關不掉時，回應維持原樣，也不重試。"""
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", "cat")
    client = TestClient(create_app())
    sid = client.post("/api/sessions", json={"path": str(tracked.tmp_path), "account": "work"}).json()["session_id"]
    calls: list[str] = []
    with monkeypatch.context() as m:
        m.setattr(tracked.bridge, "close_session", lambda s: calls.append(s) or False)
        resp = client.delete(f"/api/sessions/{sid}")
    assert (resp.status_code, resp.json(), calls) == (200, {"closed": sid}, [sid])


def _ended_reason(run_id: str) -> str | None:
    # 不用 view()：它自己會去查存活並寫下記號，分不出是誰先寫的
    return registry._runs[run_id].ended_reason


def test_delete_revokes_role_before_closing(tracked, monkeypatch):
    run_id, session = tracked.dispatcher()
    seen: list = []
    real = tracked.bridge.close_session
    monkeypatch.setattr(tracked.bridge, "close_session",
                        lambda sid: seen.append(_ended_reason(run_id)) or real(sid))
    resp = TestClient(create_app()).delete(f"/api/sessions/{session.session_id}")
    assert (resp.status_code, resp.json()) == (200, {"closed": session.session_id})
    assert seen == ["closed"]


def test_delete_revokes_role_even_if_close_raises(tracked, monkeypatch):
    run_id, session = tracked.dispatcher()

    def broken(_sid):
        raise RuntimeError("boom")

    with monkeypatch.context() as m:
        m.setattr(tracked.bridge, "close_session", broken)
        client = TestClient(create_app(), raise_server_exceptions=False)
        assert client.delete(f"/api/sessions/{session.session_id}").status_code == 500
    assert _ended_reason(run_id) == "closed"


def test_failed_close_keeps_activity_open(tracked, monkeypatch):
    """真的關不掉：試到時限才回 409，活動紀錄不能提早結束；之後關掉了才記，恰好一次。"""
    monkeypatch.setattr(sr, "_CLOSE_RETRY_SECONDS", 0.35)
    session = tracked.start()
    sid = session.session_id
    tries: list = []
    session._control.end_process = tries.append        # 送不出訊號：程序照常活著
    client = TestClient(create_app())
    started = time.monotonic()
    resp = client.delete(f"/api/sessions/{sid}")
    assert (resp.status_code, resp.json()) == (409, {"error": "still_running"})
    assert time.monotonic() - started >= 0.3 and 2 <= len(tries) <= 5
    assert tracked.events(sid) == ["open"]
    assert sid in tracked.bridge.live_ids()

    del session._control.end_process
    assert client.delete(f"/api/sessions/{sid}").status_code == 200
    assert client.delete(f"/api/sessions/{sid}").status_code == 200      # 已經不在了，跟一般分頁一樣
    assert tracked.events(sid) == ["open", "close"]


def test_slow_failed_close_is_not_retried(tracked, monkeypatch):
    """一次關閉本身就花滿時限的，不再重來一輪。"""
    monkeypatch.setattr(sr, "_CLOSE_RETRY_SECONDS", 0.2)
    session = tracked.start()
    tries: list = []
    session._control.end_process = lambda steps: (tries.append(steps), time.sleep(0.25))
    assert TestClient(create_app()).delete(f"/api/sessions/{session.session_id}").status_code == 409
    assert len(tries) == 1
    del session._control.end_process


class _Clock:
    """假時鐘：只在 sleep 與測試指定的地方前進，順便擋掉真的等待。"""

    def __init__(self) -> None:
        self.now = 0.0

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += seconds


def _fake_close(monkeypatch, *, revoke: float, close: float, results: Iterator[bool]) -> tuple[_Clock, list[float]]:
    """撤銷與每次關閉各花指定的時間；回（時鐘, 每次關閉開始的時間）。"""
    clock, starts = _Clock(), []

    def close_session(_sid) -> bool:
        starts.append(clock.now)
        clock.sleep(close)
        return next(results)

    monkeypatch.setattr(sr, "time", clock)
    monkeypatch.setattr(sr._bridge, "_get", lambda _sid: SimpleNamespace(tracked=True))
    monkeypatch.setattr(sr._bridge, "close_session", close_session)
    monkeypatch.setattr(registry, "end_run_by_session", lambda _sid: clock.sleep(revoke))
    return clock, starts


def test_waiting_to_revoke_does_not_use_up_close_retry(monkeypatch):
    """撤銷要等進行中的開工；等得再久，別人正在關的時候還是要等到結果，不能誤報關不掉。"""
    _, starts = _fake_close(monkeypatch, revoke=4.0, close=0.0, results=iter([False, True]))
    assert sr.delete_session("s1") == {"closed": "s1"}
    assert starts == pytest.approx([4.0, 4.1])


@pytest.mark.parametrize("close", [0.0, 0.03, 3.42])
def test_no_close_starts_after_deadline(monkeypatch, close):
    """期限前一刻的重試若照開，又是一整輪，使用者多等一倍；睡過頭也一樣。"""
    clock, starts = _fake_close(monkeypatch, revoke=0.0, close=close, results=itertools.repeat(False))
    assert sr.delete_session("s1").status_code == 409
    assert max(starts) < sr._CLOSE_RETRY_SECONDS
    # 沒有睡過期限（只容許浮點誤差）
    assert clock.now <= max(sr._CLOSE_RETRY_SECONDS, starts[-1] + close) + 1e-9
    assert len(starts) == 1 if close > 3 else len(starts) > 20


def test_close_retry_matches_bridge_close_steps():
    steps = sum(limit for _sig, limit in pty_bridge._TRACKED_CLOSE_STEPS)
    assert sr._CLOSE_RETRY_SECONDS == steps, (
        "關閉的重試時間要等於 bridge 各步的總和：較短的話，別人正在關時會誤報關不掉；較長的話，"
        "真的關不掉的會整輪重來。改了 _TRACKED_CLOSE_STEPS 就要一起改 _CLOSE_RETRY_SECONDS")


def test_pressing_close_twice_never_reports_failure(tracked):
    """第二次按下時第一次還在關：那不是「關不掉」，等它有結果再回答。"""
    stubborn = tracked.script("stubborn", "trap '' HUP\necho READY\nwhile :; do sleep 0.1; done\n")
    session = tracked.start(stubborn)
    closing = threading.Event()
    real = session._control.end_process
    session._control.end_process = lambda steps: (closing.set(), real(steps))
    with tracked.serve() as client:
        with tracked.connect(client, session.session_id, wait_detached=False) as ws:
            _collect(ws, b"READY")
        url = f"/api/sessions/{session.session_id}"
        first = _Background(client.delete, url)
        assert closing.wait(5)
        second = _Background(client.delete, url)
        assert second.is_waiting()                  # 不聽 SIGHUP，第一次要 1.5 秒後才有結果
        assert [first.result(8).status_code, second.result(8).status_code] == [200, 200]
    assert tracked.events(session.session_id) == ["open", "close"]


def test_lifespan_shutdown_stops_launch_before_close_all(tracked, monkeypatch):
    calls: list[str] = []
    monkeypatch.setattr(registry, "shutdown", lambda: calls.append("registry.shutdown"))
    real = tracked.bridge.close_all
    monkeypatch.setattr(tracked.bridge, "close_all", lambda: calls.append("close_all") or real())
    with TestClient(create_app()):
        assert calls == []
    assert calls == ["registry.shutdown", "close_all"]


@pytest.mark.parametrize("_again", [1, 2])
def test_registry_is_fresh_in_every_test(_again):
    """上一條測試關過 sidecar，這一條仍要能開工（conftest 的重設）。"""
    assert registry._is_shutting_down is False
    registry.shutdown()


# --- WebSocket 收尾 ---

def _spy_ws_close(monkeypatch, note: Callable[[], object]) -> list:
    """記下送出關閉碼的當下看到的狀態。"""
    seen: list = []
    real = sr.WebSocket.close

    async def close(self, code: int = 1000, reason: str | None = None) -> None:
        seen.append((code, note()))
        await real(self, code, reason)

    monkeypatch.setattr(sr.WebSocket, "close", close)
    return seen


def test_ws_exit_ends_run_then_closes_4001(tracked, monkeypatch):
    """總調度自己結束：先撤銷角色才通知前端；等閘門的期間不占住事件迴圈。"""
    run_id, session = tracked.dispatcher(tracked.script("talker", _TALKER))
    seen = _spy_ws_close(monkeypatch, lambda: _ended_reason(run_id))
    with tracked.serve() as client:
        with tracked.connect(client, session.session_id, wait_detached=False) as ws:
            with registry._gate:                     # 有別的工作正在開
                ws.send_bytes(b"quit\n")
                _until(lambda: not session.alive(), what="程序結束")
                assert _within(2, client.get, "/api/health").status_code == 200
                time.sleep(_STILL_WAITING)
                assert seen == []                    # 還沒寫下記號，不能先說它結束了
            _, closed, _ = _within(6, _collect_until_close, ws, 5.0)
        assert closed is not None and closed["code"] == 4001
        assert seen == [(4001, "exited")]
        assert tracked.bridge.live_ids() == set()
    assert tracked.events(session.session_id) == ["open", "close"]


def test_ending_dispatchers_do_not_stop_other_terminals(tracked, monkeypatch):
    """每個分頁讀輸出都靠 asyncio 共用的執行緒。總調度自己結束要等閘門，不能把那些執行緒占滿。"""
    talker = tracked.script("talker", _TALKER)
    dispatchers = [tracked.dispatcher(talker, f"m{i}")[1] for i in range(5)]
    worker = tracked.start(talker)
    ticker = tracked.plain(tracked.script("ticker", "while :; do echo tick; sleep 0.05; done\n"))
    seen = _spy_ws_close(monkeypatch, lambda: None)
    with tracked.serve() as client, contextlib.ExitStack() as stack:
        async def few_threads() -> None:                    # 正式的條數隨電腦不同；兩條就看得出誰占住
            asyncio.get_running_loop().set_default_executor(ThreadPoolExecutor(2))
        client.portal.call(few_threads)
        connect = lambda s: stack.enter_context(client.websocket_connect(f"/ws/{s.session_id}"))  # noqa: E731
        view, tab, *others = [connect(s) for s in (ticker, worker, *dispatchers)]
        with registry._gate:                                # 有別的工作正在開
            for ws in others:
                ws.send_bytes(b"quit\n")
            _until(lambda: not [s for s in dispatchers if s.alive()], what="總調度都結束")
            time.sleep(_STILL_WAITING)
            for _ in range(20):
                assert b"tick" in _within(2, view.receive_bytes)
            tab.send_bytes(b"quit\n")
            _until(lambda: len(seen) == 1, what="工作分頁不必等閘門")
            assert [code for code, _ in seen] == [4001]     # 五個總調度還沒撤銷，不能先說它們結束了
        _until(lambda: len(seen) == 6, what="放開之後都收到")
        assert {code for code, _ in seen} == {4001}


def test_app_shutdown_while_ending_waits_for_gate(tracked, monkeypatch):
    """總調度結束、收尾正在執行緒裡等閘門時 app 關閉：開始與結束各記一次、不留東西、放開後走得完。"""
    run_id, session = tracked.dispatcher(tracked.script("talker", _TALKER))
    sid = session.session_id
    is_waiting = threading.Event()
    real = registry.end_run_by_session
    monkeypatch.setattr(registry, "end_run_by_session", lambda s: (is_waiting.set(), real(s)))
    client = TestClient(create_app())
    with contextlib.ExitStack() as stack:
        stack.enter_context(client)
        ws = stack.enter_context(client.websocket_connect(f"/ws/{sid}"))
        with registry._gate:                         # 有別的工作正在開
            ws.send_bytes(b"quit\n")
            assert is_waiting.wait(5)
            leaving = _Background(stack.pop_all().close)      # 連線斷掉、app 關閉
            _until(lambda: tracked.events(sid) == ["open", "close"], what="程序由 app 關閉收尾")
            assert tracked.bridge.live_ids() == set()
        leaving.result(5)
    assert tracked.events(sid) == ["open", "close"]
    _until(lambda: _ended_reason(run_id) == "exited", what="收尾的執行緒記下這一輪結束")


def test_ws_disconnect_keeps_tracked_session(tracked):
    run_id, session = tracked.dispatcher()
    with tracked.serve() as client:
        for text in (b"one\n", b"two\n"):
            with tracked.connect(client, session.session_id) as ws:
                assert session._control._attached == 1      # 掛著的期間不能把輸出當成沒人看
                ws.send_bytes(text)
                _collect(ws, text.strip())
            assert session._control._attached == 0
        assert session.alive() and _ended_reason(run_id) is None
        assert tracked.events(session.session_id) == ["open"]


def test_paused_tracked_session_counts_as_attached(tracked):
    """暫停讀取的期間也算有人看：這時長時間沒有人讀，輸出不能被當成沒人要而丟掉。"""
    session = tracked.start()
    with tracked.serve() as client, tracked.connect(client, session.session_id) as ws:
        ws.send_text(json.dumps({"type": "pause"}))
        time.sleep(_STILL_WAITING)
        assert session._control._attached == 1


# --- 連線處理被直接取消：收輸入、送輸出兩個工作要一起收掉 ---
# 關閉 sidecar 等太久時 uvicorn 會這樣取消。TestClient 控制不了在哪一步取消，所以直接呼叫 `session_ws`：
# 連線處理、bridge、終端機程序與背景執行緒裡的讀取都是真的，只有網路那一端是替身。

class _DirectWs:
    def __init__(self, rig: _Tracked, session_id: str) -> None:
        self.inbox: asyncio.Queue = asyncio.Queue()
        self.inbox.put_nowait({"type": "websocket.connect"})
        self.sent, self.closed_with = b"", None
        self.workers: set[asyncio.Task] = set()
        self.unfinished_at_detach: list[asyncio.Task] | None = None      # 計數減回去的當下還沒結束的工作
        self.reads = 0                                                   # 正在背景執行緒裡的讀取
        self.on_output: Callable | None = None
        real_attach, real_read = rig.bridge.attach, rig.bridge.read_nonblocking

        @contextlib.contextmanager
        def attach(sid: str) -> Iterator[None]:
            with real_attach(sid):
                try:
                    yield
                finally:
                    self.unfinished_at_detach = [t for t in self.workers if not t.done()]

        def read(sid: str) -> bytes:
            self.reads += 1
            try:
                return real_read(sid)
            finally:
                self.reads -= 1

        rig.monkeypatch.setattr(rig.bridge, "attach", attach)
        rig.monkeypatch.setattr(rig.bridge, "read_nonblocking", read)
        scope = {"type": "websocket", "path": f"/ws/{session_id}", "headers": [], "query_string": b""}
        others = asyncio.all_tasks()
        self.handler = asyncio.create_task(sr.session_ws(sr.WebSocket(scope, self.inbox.get, self._send), session_id))
        self._others = others | {self.handler}

    async def _send(self, message: dict) -> None:
        if message["type"] == "websocket.close":
            self.closed_with = message["code"]
        self.sent += message.get("bytes") or b""
        if message.get("bytes") and self.on_output:
            await self.on_output()

    async def until(self, check: Callable, what: str) -> None:
        async with asyncio.timeout(5):
            while not check():
                await asyncio.sleep(0.001)
        assert check(), what

    async def is_running(self) -> None:
        """兩個工作都開始了：一個在等輸入，一個的讀取正在背景執行緒裡。"""
        await self.until(lambda: len(asyncio.all_tasks() - self._others) == 2 and self.reads, "兩個工作開始")
        self.workers = asyncio.all_tasks() - self._others

    async def ended(self) -> list[asyncio.Task]:
        """等連線處理結束，回還活著的工作；順便收掉它們，測試失敗時才不會連累後面。"""
        await asyncio.wait([self.handler], timeout=5)
        assert self.handler.done(), "連線處理 5 秒內沒有結束"
        left = [t for t in self.workers if not t.done()]
        for t in left:
            t.cancel()
        await asyncio.gather(*left, return_exceptions=True)
        return left


# 活不久的 cat：一般分頁的讀取萬一卡住，關閉也會跟著卡住，要等程序結束才放得開
_SHORT_CAT_SECONDS = 15
_SHORT_CAT = [sys.executable, "-c",
              f"import os, signal; signal.alarm({_SHORT_CAT_SECONDS}); os.execv('/bin/cat', ['cat'])"]


def _start_cat(rig: _Tracked, kind: str) -> str:
    if kind == "tracked":
        return rig.start().session_id
    return rig.bridge.create_session(command=_SHORT_CAT, cwd=str(rig.tmp_path), env_overrides={}).session_id


@pytest.mark.parametrize("kind", ["tracked", "plain"])
async def test_cancelled_ws_stops_both_workers(tracked, kind):
    sid = _start_cat(tracked, kind)
    conn = _DirectWs(tracked, sid)
    await conn.is_running()
    conn.handler.cancel()
    still_running = len(await conn.ended())
    attached = tracked.sessions[0]._control._attached if kind == "tracked" else 0      # 一般分頁沒有計數
    assert (still_running, attached) == (0, 0)
    assert conn.unfinished_at_detach == []       # 先收完才能說沒人在看
    assert conn.handler.cancelled() and conn.closed_with is None
    # 已經在執行緒裡的那次讀取停不下來，讀到的沒有人收：等它放手再接新的連線
    await conn.until(lambda: not conn.reads, "舊的讀取結束")
    again = _DirectWs(tracked, sid)
    await again.is_running()
    again.inbox.put_nowait({"type": "websocket.receive", "bytes": b"again\n"})
    await again.until(lambda: b"again" in again.sent, "新的連線收到輸出")
    again.inbox.put_nowait({"type": "websocket.disconnect", "code": 1000})
    assert await again.ended() == []
    again.handler.result()                       # 正常斷線要正常結束；例外不取出來的話，測試看不到


@pytest.mark.parametrize("kind", ["tracked", "plain"])
async def test_ws_cancelled_while_stopping_workers_still_waits_for_them(tracked, kind):
    """斷線後正在收尾時才被取消：照樣等兩個工作結束，而且取消要往外傳，不能當成工作自己的取消吞掉。"""
    sid = _start_cat(tracked, kind)
    conn = _DirectWs(tracked, sid)
    is_sending, is_stopping, may_stop = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def slow_to_stop() -> None:
        is_sending.set()
        try:
            await asyncio.Event().wait()
        finally:
            is_stopping.set()
            await may_stop.wait()

    conn.on_output = slow_to_stop
    await conn.is_running()
    async with asyncio.timeout(5):
        conn.inbox.put_nowait({"type": "websocket.receive", "bytes": b"x\n"})
        await is_sending.wait()
        conn.inbox.put_nowait({"type": "websocket.disconnect", "code": 1000})
        await is_stopping.wait()
    conn.handler.cancel()
    await asyncio.sleep(0.05)
    ended_early = conn.handler.done()
    may_stop.set()
    assert await conn.ended() == []
    assert not ended_early
    assert conn.unfinished_at_detach == []
    assert conn.handler.cancelled()


@pytest.mark.parametrize("kind", ["tracked", "plain"])
async def test_cancel_does_not_wait_for_read_that_cannot_stop(tracked, kind):
    """已經交給背景執行緒的讀取取消不了：連線處理不等執行緒返回。"""
    sid = _start_cat(tracked, kind)
    can_return, has_returned = threading.Event(), threading.Event()
    real = tracked.bridge.read_nonblocking

    def held(s: str) -> bytes:
        data = real(s)
        can_return.wait(10)
        has_returned.set()
        return data

    tracked.monkeypatch.setattr(tracked.bridge, "read_nonblocking", held)
    conn = _DirectWs(tracked, sid)               # 在 held 之後建立：占著執行緒的期間也算「還在讀」
    try:
        await conn.is_running()
        conn.handler.cancel()
        assert await conn.ended() == []
        assert not has_returned.is_set()
    finally:
        can_return.set()


def _close_within_5s(rig: _Tracked, sid: str) -> bool:
    closing = _Background(rig.bridge.close_session, sid)
    try:
        return closing.result(5)
    finally:
        closing.done.wait(_SHORT_CAT_SECONDS)       # 失敗時也等它結束，不留到下一條測試


async def test_tracked_close_after_cancel_waits_for_running_read(tracked, monkeypatch):
    """取消後立刻關調度分頁，那次讀取還握著讀取權：關閉等它放手，然後關得掉。"""
    sid = _start_cat(tracked, "tracked")
    control = tracked.sessions[0]._control
    is_held, is_closing = threading.Event(), threading.Event()
    real_select, real_reading = pty_bridge.select.select, control.reading

    def select_until_closing(r, w, x, timeout=None):
        is_held.set()
        is_closing.wait(5)
        time.sleep(0.1)                  # 關閉接著就要拿讀取權；讓它真的撞上，再放手
        return real_select(r, w, x, 0)

    def reading(timeout: float):
        if is_held.is_set():             # 讀取的人已經在裡面，這次是關閉來拿
            is_closing.set()
        return real_reading(timeout)

    monkeypatch.setattr(pty_bridge, "select", SimpleNamespace(select=select_until_closing))
    monkeypatch.setattr(control, "reading", reading)
    conn = _DirectWs(tracked, sid)
    await conn.is_running()
    await conn.until(is_held.is_set, "讀取握著讀取權")
    conn.handler.cancel()
    assert await conn.ended() == []
    assert _close_within_5s(tracked, sid) is True
    assert is_closing.is_set()                   # 真的撞上了，不是等不到才放手


async def test_plain_close_after_cancel_while_read_is_waiting(tracked, monkeypatch):
    """取消後立刻關一般分頁，那次讀取還在等輸出：關得掉。

    只涵蓋「等輸出」這一段。可讀之後輸出被清掉的在 test_plain_tab_io.py。"""
    sid = _start_cat(tracked, "plain")
    real_select = pty_bridge.select.select
    # 一次等 6 秒，比下面關閉的時限長：關閉的時候它一定還沒自己等完
    monkeypatch.setattr(pty_bridge, "select", SimpleNamespace(select=lambda r, w, x, _: real_select(r, w, x, 6)))
    pty = tracked.bridge._get(sid).pty
    real_close, reads_at_close = pty.close, []

    def close(force: bool = True) -> None:
        reads_at_close.append(conn.reads)
        real_close(force=force)

    monkeypatch.setattr(pty, "close", close)
    conn = _DirectWs(tracked, sid)
    await conn.is_running()
    conn.handler.cancel()
    assert await conn.ended() == []
    assert _close_within_5s(tracked, sid) is True
    assert reads_at_close == [1]                 # 關終端機的當下，那次讀取還沒返回


# --- 輸入：排隊寫，事件迴圈與接收迴圈都不等它 ---

_WEDGE = b"x" * 100_000        # 遠超過終端機的輸入緩衝，程式不讀就一定寫不完
_BACKLOG = [bytes([65 + i]) * 1_000_000 for i in range(5)]      # 很多：停止接收的話早就停了


def test_no_terminal_write_happens_on_the_event_loop(tracked, monkeypatch):
    """真正寫進終端機的那一步：一般分頁在它專屬的執行緒，調度的在調度的執行緒。"""
    writers: dict[int, set[str]] = {}
    real = os.write

    def write(fd: int, data) -> int:
        writers.setdefault(fd, set()).add(threading.current_thread().name)
        return real(fd, data)
    monkeypatch.setattr(os, "write", write)
    session = tracked.start()
    with tracked.serve() as client:
        plain = client.post("/api/sessions", json={"path": str(tracked.tmp_path), "account": "work"}
                            ).json()["session_id"]
        fds = tracked.bridge.sessions[plain].pty.fd, session.pty.fd
        writers.clear()
        with tracked.connect(client, session.session_id) as ws, \
                client.websocket_connect(f"/ws/{plain}") as plain_ws:
            for each in (ws, plain_ws):
                each.send_bytes(b"hello\n")
                _collect(each, b"hello")
            seen = [set(writers[fd]) for fd in fds]        # 現在就記：關掉之後編號會給別人用
    assert seen == [{f"session-input-{plain}"}, {f"dispatch-input-{session.session_id}"}]


def _unwritten(session: Session, sent: int) -> int:
    """送出的裡面還沒寫進終端機的；一般分頁的佇列不含正在寫的那一筆，只能確定塞住了沒有。"""
    if session.tracked:
        return _pending(session.session_id)
    return 0 if select.select([], [session.pty.fd], [], 0)[1] else sent


@pytest.mark.parametrize("is_tracked", [True, False], ids=["tracked", "plain"])
@pytest.mark.parametrize("probe", ["health", "other_tab", "delete"])
def test_blocked_write_does_not_stall_others(tracked, monkeypatch, probe, is_tracked):
    deaf = tracked.deaf(is_tracked=is_tracked)
    monkeypatch.setenv("FLEDGE_TEST_COMMAND", tracked.script("talker", _TALKER))
    with tracked.serve() as client:
        plain = client.post("/api/sessions", json={"path": str(tracked.tmp_path), "account": "work"}
                            ).json()["session_id"]
        with client.websocket_connect(f"/ws/{plain}") as other, \
                tracked.connect(client, deaf.id, wait_detached=False) as ws:
            ws.send_bytes(_WEDGE)
            _until(lambda: not select.select([], [deaf.session.pty.fd], [], 0)[1], what="寫入塞住")
            if probe == "health":
                assert _within(2, client.get, "/api/health").status_code == 200
            elif probe == "other_tab":
                _within(2, other.send_bytes, b"hello\n")
                _collect(other, b"got:hello", 2)      # 程式讀到了才會這樣回；只收 hello 的話，終端機自己的回顯就夠了
            else:
                assert _within(4, client.delete, f"/api/sessions/{deaf.id}").status_code == 200
                _, closed, _ = _within(6, _collect_until_close, ws, 5.0)
                assert closed is not None and closed["code"] == 4001
            if probe != "delete":
                assert _unwritten(deaf.session, len(_WEDGE)) == len(_WEDGE)      # 還卡著，不是已經寫完


@pytest.mark.parametrize("is_tracked", [True, False], ids=["tracked", "plain"])
def test_resume_works_while_write_is_blocked(tracked, is_tracked):
    """恢復讀取的控制訊息排在輸入後面：接收迴圈若在等寫入，就永遠收不到它。"""
    deaf = tracked.deaf(ticks=True, is_tracked=is_tracked)
    with tracked.serve() as client, tracked.connect(client, deaf.id, wait_detached=is_tracked) as ws:
        _collect(ws, b"tick")
        ws.send_text(json.dumps({"type": "pause"}))
        ws.send_bytes(_WEDGE)
        _until(lambda: not _still_flows(ws, b"tick"), what="輸出暫停")
        _within(2, ws.send_text, json.dumps({"type": "resume"}))
        _collect(ws, b"tick")
        assert _unwritten(deaf.session, len(_WEDGE)) == len(_WEDGE)


def test_large_backlog_does_not_stop_receiving(tracked):
    """積壓很多時照常接收：停下來的話，恢復讀取與斷線都看不到，連線的保活也收不到回應而被切斷。"""
    deaf = tracked.deaf(ticks=True)
    with tracked.serve() as client:
        with tracked.connect(client, deaf.id) as ws:            # 離開時會確認斷線有被處理
            for chunk in _BACKLOG:
                ws.send_bytes(chunk)
            ws.send_text(json.dumps({"type": "pause"}))
            _until(lambda: not _still_flows(ws, b"tick"), what="輸出暫停")
            ws.send_text(json.dumps({"type": "resume"}))
            _collect(ws, b"tick")
            ws.send_bytes(b"last")
            _until(lambda: _pending(deaf.id) == 5_000_004, what="全部收下")
        assert deaf.heard() == b""


def test_input_survives_disconnect_and_keeps_order(tracked):
    """斷線前送的全部排在重新連上之後送的前面，一個位元組都不少；積壓再多也一樣。"""
    deaf = tracked.deaf()
    rounds = [[*_BACKLOG, *(b"%d" % i * 1_000 for i in range(5))],
              [bytes([97 + i]) * 700 for i in range(5)],
              [bytes([107 + i]) * 700 for i in range(5)]]
    sent = b"".join(chunk for batch in rounds for chunk in batch)
    with tracked.serve() as client:
        for batch in rounds:
            with tracked.connect(client, deaf.id) as ws:       # 送完立刻斷線，不等它收下
                for chunk in batch:
                    ws.send_bytes(chunk)
        assert _pending(deaf.id) == len(sent)                   # 沒有人連著，都還在
        deaf.listen()
        _until(lambda: len(deaf.heard()) >= len(sent), seconds=20, what="程式收到全部輸入")
    assert deaf.heard() == sent


def test_plain_input_survives_disconnect_and_keeps_order(tracked, monkeypatch):
    """一般分頁也一樣：sidecar 收下的，斷線、重連之後照原順序全部送到，中文不會被切壞。"""
    deaf = tracked.deaf(is_tracked=False)
    io, received = deaf.session._io, []
    real_put = io.put
    monkeypatch.setattr(io, "put", lambda data: (real_put(data), received.append(data)))
    rounds = [[f"第{i}段中文".encode() * 500 for i in range(4)], ["斷線後".encode(), b"b" * 3000, "尾".encode()]]
    sent = [chunk for batch in rounds for chunk in batch]
    with tracked.serve() as client:
        for batch in rounds:
            before = len(received)
            with tracked.connect(client, deaf.id, wait_detached=False) as ws:
                for chunk in batch:
                    ws.send_bytes(chunk)
                _until(lambda: len(received) == before + len(batch), what="sidecar 收下")
        assert received == sent and deaf.heard() == b""
        deaf.listen()
        _until(lambda: len(deaf.heard()) >= len(b"".join(sent)), what="程式收到全部輸入")
        assert deaf.heard() == b"".join(sent)


def test_every_connection_hears_the_end_after_the_close_is_recorded(tracked, monkeypatch):
    """兩條連線同時發現程式結束：活動恰好記一次，而且都在記完之後才送 4001。"""
    talker = tracked.plain(tracked.script("talker", _TALKER))
    sid, seen = talker.session_id, []
    real_close = sr.WebSocket.close

    async def close(self, code: int = 1000, reason=None) -> None:
        seen.append((code, tracked.events(sid)))
        await real_close(self, code, reason)
    monkeypatch.setattr(sr.WebSocket, "close", close)
    with tracked.serve() as client:
        with tracked.connect(client, sid, wait_detached=False) as one, \
                tracked.connect(client, sid, wait_detached=False) as two:
            one.send_bytes(b"quit\n")
            for ws in (one, two):
                assert _within(6, _collect_until_close, ws, 5.0)[1] is not None
    assert seen == [(4001, ["open", "close"])] * 2


@pytest.mark.parametrize("round_", range(5))
def test_natural_end_and_delete_together_close_once(tracked, monkeypatch, round_):
    """程式自己結束的收尾與使用者關分頁同時走到關閉；接下來誰先是真的競爭，所以跑幾輪。"""
    talker = tracked.plain(tracked.script("talker", _TALKER))
    sid, pid, closes, callbacks = talker.session_id, talker.pty.pid, [], []
    both, deleting = threading.Barrier(2), threading.Event()
    real_close, real_callback, real_session = talker.pty.close, tracked.bridge.on_close, tracked.bridge.close_session

    def close_session(session_id: str) -> bool:
        deleting.set()
        both.wait(5)
        return real_session(session_id)
    monkeypatch.setattr(talker.pty, "close", lambda force=True: (closes.append(force), real_close(force)))
    monkeypatch.setattr(tracked.bridge, "on_close", lambda s: (callbacks.append(s.session_id), real_callback(s)))
    with tracked.serve() as client, tracked.connect(client, sid, wait_detached=False) as ws:
        with monkeypatch.context() as m:
            m.setattr(tracked.bridge, "close_session", close_session)
            delete = _Background(client.delete, f"/api/sessions/{sid}")
            assert deleting.wait(5)
            ws.send_bytes(b"quit\n")
            assert delete.result(6).status_code == 200
            assert _within(6, _collect_until_close, ws, 5.0)[1] is not None
        _until(lambda: tracked.events(sid) == ["open", "close"], what="記下結束")
    assert (closes, callbacks, tracked.events(sid)) == ([True], [sid], ["open", "close"])
    assert not both.broken
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


def test_input_never_crosses_sessions_or_connections(tracked):
    """兩個 session 同時卡住，其中一個還有兩條連線：各自收到自己的，每筆恰好一次。"""
    left, right = tracked.deaf("left"), tracked.deaf("right")
    with tracked.serve() as client:
        with tracked.connect(client, left.id) as one, tracked.connect(client, left.id) as two, \
                tracked.connect(client, right.id) as other:
            sent = 0
            for ws, letter in ((one, b"1"), (other, b"r"), (two, b"2"), (other, b"R"), (one, b"3")):
                ws.send_bytes(letter * 5_000)
                sent += 5_000                        # 等這一筆真的收下才送下一筆，先後才是固定的
                _until(lambda: _pending(left.id) + _pending(right.id) == sent, what=f"收下第 {sent} 個位元組")
            assert (_pending(left.id), _pending(right.id)) == (15_000, 10_000)
            left.listen()
            right.listen()
            _until(lambda: _pending(left.id) + _pending(right.id) == 0, what="全部寫完")
            _until(lambda: len(left.heard()) >= 15_000 and len(right.heard()) >= 10_000, what="都收到")
    assert left.heard() == b"1" * 5_000 + b"2" * 5_000 + b"3" * 5_000
    assert right.heard() == b"r" * 5_000 + b"R" * 5_000


@pytest.mark.parametrize("inject_at, expected", [
    (1, [b"first", b"late", b"second"]),
    (2, [b"first", b"second", b"late"]),
])
def test_input_put_while_writer_is_leaving_is_not_stranded(monkeypatch, inject_at, expected):
    """寫完最後一筆、正要離開時又放進新的：不能留在佇列裡沒有人寫。

    寫入執行緒放開鎖、而佇列已經空了又還登記著，就是能插進來的空檔。先後放兩筆，每筆寫完各有一個；
    離開時若多放開一次鎖，第二個空檔就會落在「看過是空的」與「拿掉佇列」之間。"""
    written: list[bytes] = []
    monkeypatch.setattr(sr._bridge, "write", lambda _sid, data: written.append(data))
    inputs = sr._TrackedInput()
    gaps = 0
    is_injected = False

    class GapLock:
        def __init__(self, lock) -> None:
            self._lock = lock

        def __enter__(self) -> None:
            self._lock.acquire()

        def __exit__(self, *_exc) -> None:
            nonlocal gaps, is_injected
            is_gap = threading.current_thread().name.startswith("dispatch-input") and inputs._queues.get("s") == deque()
            self._lock.release()
            if is_gap:
                gaps += 1
                if gaps == inject_at:
                    _within(2, inputs.put, "s", b"late")
                    is_injected = True

    inputs._lock = GapLock(inputs._lock)
    for item in (b"first", b"second"):
        inputs.put("s", item)
        _until(lambda: not inputs._queues, what="寫入執行緒離開")
    assert is_injected
    assert written == expected


def test_writer_survives_being_interrupted(monkeypatch):
    """寫一筆時遇到連 Exception 都不是的中斷：後面的照樣寫完，佇列也要拿掉。"""
    written: list[bytes] = []

    def write(_sid, data: bytes) -> None:
        if data == b"bad":
            raise SystemExit
        written.append(data)

    monkeypatch.setattr(sr._bridge, "write", write)
    inputs = sr._TrackedInput()
    for item in (b"bad", b"one", b"two"):
        inputs.put("s", item)
    _until(lambda: not inputs._queues, what="佇列拿掉")
    assert written == [b"one", b"two"]           # 中斷的那一筆不重送：可能已經寫了一部分


def test_one_failed_write_does_not_block_the_rest(tracked, monkeypatch):
    session = tracked.start()
    real = tracked.bridge.write

    def flaky(sid, data):
        if data == b"bad\n":
            raise MemoryError
        real(sid, data)

    monkeypatch.setattr(tracked.bridge, "write", flaky)
    with tracked.serve() as client, tracked.connect(client, session.session_id) as ws:
        ws.send_bytes(b"bad\n")
        ws.send_bytes(b"good\n")
        _collect(ws, b"good")


# --- 輸入：積壓與關閉 ---

@pytest.mark.parametrize("how", ["delete", "exit"])
def test_backlog_is_released_when_session_ends(tracked, how):
    """還有很多沒寫就結束：處理與寫入執行緒都要離開，佇列要拿掉，不能一直占著記憶體。"""
    deaf = tracked.deaf()
    with tracked.serve() as client:
        with tracked.connect(client, deaf.id, wait_detached=False) as ws:
            for chunk in _BACKLOG:
                ws.send_bytes(chunk)
            _until(lambda: _pending(deaf.id) == 5_000_000, what="全部收下")
            if how == "delete":
                assert _within(4, client.delete, f"/api/sessions/{deaf.id}").status_code == 200
            else:
                os.kill(deaf.session.pty.pid, signal.SIGKILL)
            _, closed, _ = _within(6, _collect_until_close, ws, 5.0)
            assert closed is not None and closed["code"] == 4001
            _until(lambda: deaf.session._control._attached == 0, what="處理結束")
        _until(lambda: deaf.id not in sr._tracked_input._queues, what="佇列拿掉")


def test_many_small_inputs_are_released_quickly(tracked):
    """剩下的一筆一筆清掉；筆數再多也不能拖著不走。"""
    deaf = tracked.deaf()
    sr._tracked_input.put(deaf.id, _WEDGE)
    for _ in range(100_000):
        sr._tracked_input.put(deaf.id, b"x")
    assert _pending(deaf.id) == len(_WEDGE) + 100_000
    assert sr.close_session_by_id(deaf.id) is True
    _until(lambda: deaf.id not in sr._tracked_input._queues, seconds=5, what="佇列拿掉")


def test_backlog_is_kept_when_close_fails(tracked, monkeypatch):
    """關不掉，而且有一筆卡著：它擋住後面的，積壓一筆都沒少，之後照順序寫完。

    程式有在讀，或前面沒有卡著的一筆時，關閉期間輪到寫的會被略過；那是已知限制，這裡不守。"""
    monkeypatch.setattr(sr, "_CLOSE_RETRY_SECONDS", 0.5)
    deaf = tracked.deaf()
    chunks = [bytes([65 + i]) * 20_000 for i in range(5)]
    control = deaf.session._control
    signal_for_real, end_process = control.signal, control.end_process
    with tracked.serve() as client:
        with tracked.connect(client, deaf.id) as ws:
            for chunk in chunks:
                ws.send_bytes(chunk)
        assert _pending(deaf.id) == 100_000
        control.signal = lambda _sig: None                                  # 訊號送不出去
        control.end_process = lambda _steps: end_process(((signal.SIGHUP, 0.3),))     # 走真的流程，只是等短一點
        assert client.delete(f"/api/sessions/{deaf.id}").status_code == 409
        assert _pending(deaf.id) == 100_000
        control.signal, control.end_process = signal_for_real, end_process
        deaf.listen()
        _until(lambda: len(deaf.heard()) >= 100_000, what="程式收到全部輸入")
    assert deaf.heard() == b"".join(chunks)


# --- 一般分頁與調度分頁互不影響 ---

def test_mixed_sessions_are_isolated(tmp_path, monkeypatch):
    """調度的關閉失敗、重試與關閉登記表，都不影響同時開著的其他四種分頁。"""
    env = make_vault_env(tmp_path, monkeypatch)
    rig = _Tracked(tmp_path, monkeypatch)
    monkeypatch.setattr(sr, "_CLOSE_RETRY_SECONDS", 0.2)
    talker = rig.script("pi", _TALKER)
    (env.repo / "scripts" / "agent.py").write_text(
        f"import os\nos.execv('/bin/sh', ['sh', {talker!r}])\n", encoding="utf-8")
    monkeypatch.setenv("PATH", f"{tmp_path}{os.pathsep}{os.environ['PATH']}")
    monkeypatch.setenv("SHELL", talker)
    run_id, session = rig.dispatcher(talker)
    monkeypatch.setattr(workstation_status, "run_workstation_status",
                        StatusSeq("maintenance", "maintenance", ("sensitive", "s-1")))
    project = env.project("proj-a")
    bodies = {
        "claude": {"path": project, "account": "work"},
        "terminal": {"path": project, "account": "work", "kind": "terminal"},
        "pi": _pi_body(env, pi_route="normal"),
        "vault": _pi_body(env, pi_route="vault", pi_session_id="s-1", pi_workspace="proj-a"),
    }

    with rig.serve() as client, contextlib.ExitStack() as stack:
        ids, sockets = {}, {}
        for i, (name, body) in enumerate(bodies.items()):
            resp = client.post("/api/sessions", json=body)
            assert resp.status_code == 200, (name, resp.json())
            ids[name] = resp.json()["session_id"]
            sockets[name] = stack.enter_context(client.websocket_connect(f"/ws/{ids[name]}"))
            client.post(f"/api/sessions/{ids[name]}/resize", json={"rows": 30 + i, "cols": 100 + i})
        assert ids["vault"] in sr._vault_session_ids

        def all_unchanged(step: str) -> None:
            for i, name in enumerate(bodies):
                sockets[name].send_bytes(f"size\n{step}\n".encode())
                got = _collect(sockets[name], f"got:{step}".encode())
                assert f"size:{30 + i} {100 + i}".encode() in got, (step, name)
            assert {name: rig.events(sid) for name, sid in ids.items()} == {
                "claude": ["open"], "terminal": [], "pi": [], "vault": []}, step

        all_unchanged("start")
        url = f"/api/sessions/{session.session_id}"
        session._control.end_process = lambda _steps: None
        assert client.delete(url).status_code == 409
        assert _ended_reason(run_id) == "closed" and rig.events(session.session_id) == ["open"]
        all_unchanged("failed")
        del session._control.end_process
        assert client.delete(url).status_code == 200
        assert rig.events(session.session_id) == ["open", "close"]
        all_unchanged("retried")
        registry.shutdown()
        all_unchanged("shutdown")

        for name in ("claude", "vault"):         # 自己結束
            sockets[name].send_bytes(b"quit\n")
            _, closed, _ = _within(6, _collect_until_close, sockets[name], 5.0)
            assert closed is not None and closed["code"] == 4001, name
        for name in ("terminal", "pi"):          # 使用者關閉
            resp = client.delete(f"/api/sessions/{ids[name]}")
            assert (resp.status_code, resp.json()) == (200, {"closed": ids[name]})
        assert rig.bridge.live_ids() == set() and ids["vault"] not in sr._vault_session_ids
        assert {name: rig.events(sid) for name, sid in ids.items()} == {
            "claude": ["open", "close"], "terminal": [], "pi": [], "vault": []}
    rig.cleanup()
