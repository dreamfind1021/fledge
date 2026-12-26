"""Session 路由：建立/關閉 + WebSocket 雙向 PTY 串流。spec §8.2-8.4。"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import shutil
import threading
import time
import uuid
from collections import deque
from collections.abc import Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict

from fledge_sidecar.app_config import CONFIG_READ_ERRORS, AppConfig
from fledge_sidecar.auth import require_ws_token
from fledge_sidecar.backup import restore
from fledge_sidecar.backup.containment import check_backup_dir, source_roots
from fledge_sidecar.backup.script import (
    build_argv,
    python3_available,
    restore_script_available,
    script_available,
    scripts_root,
)
from fledge_sidecar.dispatch.registry import Gate, registry
from fledge_sidecar.paths import expand_and_validate, probe_dir
from fledge_sidecar.pty_bridge import PtyBridge, ResizeFailed, Session
from fledge_sidecar.routes.pi import judge_error_response
from fledge_sidecar.setup.install_specs import get_install_command
from fledge_sidecar.usage import account_activity
from fledge_sidecar.vault.judge import PiRoute, RouteError, judge_route, log_config_unreadable, read_error_kind
from fledge_sidecar.vault.workstation import panel_env, vault_env_remove, vault_pi_argv

logger = logging.getLogger(__name__)

router = APIRouter()

# 已 record_open 的 session id（僅 claude session）。terminal session 不歸屬、不在此集合，
# 故 session 關閉時不會誤補 orphan close 事件（活動 log 只記被歸屬的 claude session）。
_opened_session_ids: set[str] = set()

# 保險室 Pi 的 session id：子程序結束後再把緩衝區剩下的讀完才關 WebSocket（設計 §6.5）。
# 這是防禦：在目前測過的平台上，最後的輸出在子程序結束前就已經送到畫面；留著是為了萬一這個前提
# 不成立時，最後印出的拒絕原因、收尾結果不會遺失（見 ws 迴圈收尾處）。一般分頁不讀。
_vault_session_ids: set[str] = set()

# 讀完緩衝區的時間上限：子程序結束後，若還有別的程序握著終端機一直寫，不設上限會永遠讀不完。
_DRAIN_MAX_SECONDS = 2.0

# ---- 以下只用在調度建立的 session（tracked）----
# 關閉回 False 時再試多久。等於 pty_bridge._TRACKED_CLOSE_STEPS 各步時間的總和：比它短，別人正在關
# （連按兩次）時還沒等到結果就說關不掉；比它長，真的關不掉的會整輪重來，使用者多等一倍。
_CLOSE_RETRY_SECONDS = 3.5
_CLOSE_RETRY_INTERVAL_SECONDS = 0.1


def _record_close_once(session_id: str) -> None:
    """補 close 事件，恰好一次。

    查與拿掉是同一個動作：分成兩步的話，兩條執行緒同時收尾會都通過檢查，記兩次結束。"""
    try:
        _opened_session_ids.remove(session_id)
    except KeyError:
        return
    account_activity.record_close(session_id, time.time())


def _on_close(sess) -> None:
    """session 關閉 → 補 close 事件（live span 收尾），但僅限有 record_open 的 claude session。

    可能在調度登記表的鎖與建立閘門都被握著時呼叫（bridge 關閉後才建立的 session 會當場關掉）：
    這裡與它呼叫的一切不得取設定檔的鎖，也不得呼叫登記表。"""
    _vault_session_ids.discard(sess.session_id)
    _record_close_once(sess.session_id)


# 單一共用 bridge（spec：共用一個 sidecar 管理多 session）；on_close wiring 收尾 live span。
_bridge = PtyBridge(on_close=_on_close)
# 每次都重新取 `_bridge`：測試會換掉它
registry.close_session = lambda session_id: _bridge.close_session(session_id)


class _TrackedInput:
    """調度 session 還沒寫進終端機的輸入，依 session 分開排隊。一般分頁的在 `pty_bridge._PlainIo`。

    程式不讀輸入時，寫入會一直等；在事件迴圈裡等會卡住整個 sidecar，在接收迴圈裡等會收不到
    「恢復讀取」而互等。所以接收迴圈只管放進來，由寫入執行緒一筆一筆寫。

    - 跟著 session 走、不跟著連線走：斷線後繼續寫，重新連上的新輸入排在舊的後面。
    - 佇列存在＝有一條執行緒正在寫它；寫完最後一筆就連佇列一起拿掉、結束，沒有人在空等。
      session 沒了以後 bridge 的寫入會立刻返回，剩下的很快清空，所以不必另外通知。
    - 不用 asyncio 的共用執行緒池：卡住的寫入會占掉其他分頁讀輸出用的執行緒。
    - 不設上限。到上限就得停止接收，而停止接收時連線的保活也收不到回應，連線會被切斷：還在路上的
      輸入丟掉，重新連上後新舊順序也可能對調。代價是程式一直不讀時，記憶體會長到 session 結束。
    - 已知限制：關閉已經開始、程序還沒結束的整段期間，輪到寫的輸入會被略過，最後沒關成也補不回來。
      拿不到讀取權而沒送出訊號、訊號送了但程序還在、重試期間都算。程式有在讀，排著的會輪到；
      前面沒有卡著的一筆，新輸入的會立刻輪到。
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()               # 短鎖（事件迴圈也會拿）：握著時不寫入
        self._queues: dict[str, deque[bytes]] = {}

    def put(self, session_id: str, data: bytes) -> None:
        with self._lock:
            queue = self._queues.get(session_id)
            if queue is not None:
                queue.append(data)
                return
            # 先啟動再登記：啟動失敗時不能留下一個沒有人寫的佇列。新執行緒要等這把鎖放開才會動手
            queue = deque([data])
            threading.Thread(target=self._write_out, args=(session_id, queue),
                             name=f"dispatch-input-{session_id}", daemon=True).start()
            self._queues[session_id] = queue

    def _write_out(self, session_id: str, queue: deque[bytes]) -> None:
        while True:
            with self._lock:
                if not queue:       # 看有沒有下一筆與拿掉佇列同一步，才不會漏掉剛好放進來的
                    del self._queues[session_id]
                    return
                data = queue[0]
            try:
                _bridge.write(session_id, data)
            except BaseException:
                # 接這麼寬：執行緒一停，佇列就留在原地，後面的輸入再也沒有人寫，session 關了也不會釋放。
                # 出錯的那一筆不重送，可能已經寫了一部分
                logger.exception("session %s 的輸入沒有寫進去", session_id)
            with self._lock:
                queue.popleft()


_tracked_input = _TrackedInput()


# 總調度自己結束時的收尾。要等建立閘門，不能用 asyncio 共用的執行緒：所有分頁讀輸出都靠它們
_ending = ThreadPoolExecutor(4, thread_name_prefix="dispatch-ending")


def _is_tracked(session_id: str) -> bool:
    # 要經過 bridge 的鎖：close_all 會先清空名單再放回調度的，直接讀 sessions 可能剛好看到空的
    session = _bridge._get(session_id)
    return session is not None and session.tracked


def live_session_ids() -> set[str]:
    """存活 session id 集合（給 usage route 取活躍歸屬的 live 集合）。"""
    return _bridge.live_ids()


def close_session_by_id(session_id: str, *, retry_seconds: float = 0) -> bool:
    """關閉任何一種 session；是調度的總調度就先撤銷角色，關不掉也不會再開出新的工作。

    True＝已經不在，或保證有人會收尾；False＝程序還在，可以再關。會等，不能在事件迴圈裡呼叫。
    `retry_seconds`＝回 False 時再試多久；預設只關一次。"""
    registry.end_run_by_session(session_id)     # 不是總調度、或已經撤銷的不拿任何鎖，立刻返回
    deadline = time.monotonic() + retry_seconds     # 撤銷完才起算：等閘門的時間不能吃掉重試的時間
    is_closed = _bridge.close_session(session_id)
    while not is_closed and (left := deadline - time.monotonic()) > 0:
        time.sleep(min(left, _CLOSE_RETRY_INTERVAL_SECONDS))
        if time.monotonic() >= deadline:        # 到期才開始的那次可能又花滿一整輪
            break
        is_closed = _bridge.close_session(session_id)
    return is_closed


def close_all_sessions() -> None:
    """關閉共用 _bridge 的所有 session（app lifespan shutdown 呼叫，避免 PTY orphan）。"""
    _bridge.close_all()


class CreateSessionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")  # 未知欄位（如注入 "command"）→ 422
    path: str
    account: str = ""  # install kind 不需帳號；其餘 kind 會驗證
    kind: Literal["claude", "terminal", "install", "login", "backup", "restore"] = "claude"
    # kind=claude 時跑哪個 agent CLI。獨立欄位、不擴 kind：前端十幾處 `kind === "claude"` 的語意是
    # 「這是 AI 分頁」，與 binary 無關（spec 2026-10-29 §5.1）
    agent: Literal["claude", "pi"] = "claude"
    # agent=pi 時畫面帶回的問路結果（設計 §6.4）；後端再判斷一次、任一欄不同就 409。舊版前端不帶＝要求 normal
    pi_route: Literal["normal", "vault"] | None = None
    pi_session_id: str | None = None
    pi_workspace: str | None = None
    install_id: str | None = None   # kind=install 必填
    login_target: Literal["claude", "codex"] = "claude"  # kind=login 用
    backup_mode: Literal["list", "run"] | None = None    # kind=backup 必填
    # kind=restore 的來源，二擇一（票 11）：名字過 `list_bundles` 的 allowlist；
    # 路徑是使用者用系統檔案選擇器挑的（移機時包不在備份輸出目錄裡）。
    restore_bundle: str | None = None
    restore_bundle_path: str | None = None
    restore_dest: str | None = None     # kind=restore 選填，未給＝後端算的預設展開位置


class ResizeRequest(BaseModel):
    rows: int
    cols: int


def _login_shell() -> str:
    return os.environ.get("SHELL") or "/bin/zsh"


def _resolve_command(kind: str = "claude", login_target: str = "claude",
                     agent: str = "claude") -> list[str] | None:
    """claude session 跑 agent 的 binary（claude／pi，**絕對路徑**；claude 可用 FLEDGE_TEST_COMMAND 替代）；
    terminal session 跑使用者登入 shell（不進 claude），spec §1.2；
    login session 跑 claude（觸發 OAuth）或 codex login。

    agent 分支回 None＝找不到 binary，呼叫端轉 400：裸指令名全靠 PATH，找不到時 spawn 的
    FileNotFoundError 會冒成 500、前端只看到「Load failed」（spec 2026-10-29 §5.7）。"""
    if kind == "terminal":
        return [_login_shell(), "-l"]
    if kind == "login":
        return ["codex", "login"] if login_target == "codex" else ["claude"]
    test_cmd = os.environ.get("FLEDGE_TEST_COMMAND")
    if test_cmd and agent == "claude":
        return test_cmd.split()
    found = shutil.which(agent)
    return [found] if found else None


def _apply_flow_control(text: str, flow_gate: asyncio.Event) -> None:
    """WS text frame 控制訊息 → 調整 flow_gate（PTY→WS 方向的閘）。

    安全不變式：text frame 永不寫入 PTY（杜絕「終端機輸入/輸出內容偽裝控制指令」注入面）。
    未知 type／非法 JSON／非物件一律 log + 忽略——向前相容，不斷線（design §4）。
    """
    try:
        msg = json.loads(text)
    except json.JSONDecodeError:
        logger.debug("flow control 忽略非法 JSON: %r", text)
        return
    if not isinstance(msg, dict):
        logger.debug("flow control 忽略非物件訊息: %r", text)
        return
    msg_type = msg.get("type")
    if msg_type == "pause":
        flow_gate.clear()  # 停讀 PTY
    elif msg_type == "resume":
        flow_gate.set()  # 恢復讀
    else:
        logger.debug("flow control 忽略未知 type: %r", msg_type)


def _backup_blocked(config: AppConfig) -> str | None:
    """spawn 前的閘：回判別碼代表擋下、`None` 代表放行。

    前端本來就 disable 按鈕，這層是防繞過——**route 才是安全邊界，不是 UI**。
    順序即優先序，且與備份卡顯示阻斷原因的順序一致：使用者看到的修復指引，
    就是後端下一個會擋的東西。"""
    raw = (config.backup_dir or "").strip()
    if not raw:
        return "backup_dir_not_set"
    try:
        abs_dir = expand_and_validate(raw)
    except ValueError:
        return "backup_dir_invalid"
    verdict = check_backup_dir(abs_dir, source_roots(config, scripts_root()))
    if verdict != "ok":
        return f"backup_dir_{verdict}"
    if probe_dir(abs_dir) != "dir":
        return "backup_dir_unusable"
    if not script_available():
        return "backup_script_missing"
    if not python3_available():
        return "python3_missing"
    return None


def _restore_gate(
    config: AppConfig, bundle: str | None, bundle_path: str | None, dest: str | None,
) -> str | tuple[str, str]:
    """kind=restore 的 spawn 前閘。同 `_backup_blocked`：**route 才是安全邊界，不是 UI**。

    回**判別碼字串**代表擋下，回 `(bundle_abs, dest_abs)` 代表放行——**放行時回的就是它驗過
    的那一組值，呼叫端直接拿去組 argv，不要再解析一次**（Codex 票 11 審查）。閘裡算一組、
    組 argv 時又算一組的話，實際跑的可能是**沒被 `check_dest` 驗過**的另一個位置：
    `resolve_dest` 的撞名迴圈會探測檔案系統，兩次之間狀態變了就給出不同答案；而重解析本身
    也可能拋 `ValueError` 變成裸 500（例如隨身碟在這中間被拔掉）。

    順序即優先序，與還原卡顯示阻斷原因的順序一致：來源給了沒有（請求本身壞掉優先於環境
    問題）→ 備份目錄（**只有名字模式需要**）→ 環境前提 → 備份包 → 展開位置。
    `dest_*` 的判別碼與 `check_dest` 的 verdict 同名，前端以顯式表映射（動態組 i18n key 會讓
    沒見過的狀態變成畫面上的 key 原文）。

    **來源的二擇一在這裡多判一次**（`resolve_source_and_dest` 內也有）：不是為了規則，而是
    為了**優先序與判別碼**——本端點的欄位叫 `restore_bundle`，缺席碼是既有的
    `restore_bundle_required`（前端映射表與既有測試都依賴它），而模組層是欄位中立的
    `bundle_required`。實際解析仍只走模組那一份。"""
    has_name = bool((bundle or "").strip())
    has_path = bool((bundle_path or "").strip())
    if has_name and has_path:
        return "bundle_source_ambiguous"
    if not has_name and not has_path:
        return "restore_bundle_required"
    # 路徑模式跳過備份目錄：新機器上 `backup_dir` 還是空字串是**正常狀態**，那正是路徑模式
    # 存在的理由（票 11／增補 spec §2.7）——拿它擋只會擋死移機。
    if not has_path:
        try:
            restore.resolve_backup_dir(config)
        except ValueError as exc:
            return str(exc)
    if not restore_script_available():
        return "restore_script_missing"
    if not python3_available():
        return "python3_missing"
    try:
        bundle_abs, dest_abs = restore.resolve_source_and_dest(
            config, name=bundle, path=bundle_path, dest_raw=dest)
    except ValueError as exc:
        return str(exc)
    verdict = restore.check_dest(dest_abs, source_roots(config, scripts_root()))
    return (bundle_abs, dest_abs) if verdict == "ok" else f"dest_{verdict}"


class AgentNotFound(RuntimeError):
    """這台機器上找不到 claude。"""


def start_claude_session(
    *, path: str, account: str, config_dir: str, session_id: str,
    extra_args: Sequence[str] = (), extra_env: Mapping[str, str] | None = None,
    gate: Gate | None = None,
) -> Session:
    """開一個 claude session，並記帳號活動。一般分頁與調度共用。

    有 `gate` 就是調度的 session：由閘門決定能不能建立，閘門拋的例外原樣往外拋。
    找不到 claude 時拋 `AgentNotFound`，不留活動紀錄。"""
    # binary 先解析再 record_open：找不到就不留 phantom live span
    command = _resolve_command("claude")
    if command is None:
        raise AgentNotFound("claude")
    options = {
        "command": [*command, *extra_args],
        "cwd": path,
        "env_overrides": {**(extra_env or {}), "CLAUDE_CONFIG_DIR": str(Path(config_dir).expanduser())},
        "project_path": path,
        "account": account,
        "session_id": session_id,
    }
    # spawn 前記 open（消除 claude 先吐 usage 的競態）
    account_activity.record_open(path, account, session_id, time.time())
    _opened_session_ids.add(session_id)            # 標記為被歸屬，on_close 才會補 close
    if gate is None:
        try:
            return _bridge.create_session(**options)
        except Exception:                          # spawn 失敗 → 補 close（不留 phantom live span）
            _record_close_once(session_id)
            raise
    try:
        return gate(lambda: _bridge.create_session(**options, tracked=True))
    except BaseException:                          # 含中斷：登記表會接住它，不補記就一直開著
        # 建立之後才出錯的，程序可能還在 bridge 裡跑：真的結束時由 on_close 記
        if not _bridge.has_session(session_id):
            _record_close_once(session_id)
        raise


def _unattributed_session(command: list[str], project_path: str) -> dict:
    """開一個不綁帳號的 session（安裝、codex 登入）：跑在 home、不注入帳號 env 且主動剔除
    `CLAUDE_CONFIG_DIR`（即便 sidecar 自身環境有），不進活動歸屬。

    這兩種工作都不屬於任何專案也不屬於任何帳號——安裝是系統層、codex 登入是全域的。
    """
    session = _bridge.create_session(
        command=command,
        cwd=str(Path.home()),
        env_overrides={},
        env_remove=["CLAUDE_CONFIG_DIR"],
        project_path=project_path,
    )
    return {"session_id": session.session_id, "ws_url": f"/ws/{session.session_id}"}


def _create_pi_session(req: CreateSessionRequest) -> dict | JSONResponse:
    """agent=pi 的分頁：前端帶回的問路結果不可信，這裡自己再判斷一次（設計 §6.4）。
    讀不到就不放行：嚴格讀設定、判斷出錯都不開任何 Pi。"""
    try:
        config = AppConfig.load_existing()
    except CONFIG_READ_ERRORS as exc:
        log_config_unreadable("config", read_error_kind(exc))
        return judge_error_response("config_unreadable")
    # Pi 沒有帳號概念（模型在 Pi 裡用 /model 切）：帳號照常驗、wire 上照常帶（§5.8），驗證排在 agent 之前
    if req.account not in config.accounts:
        return JSONResponse(status_code=400, content={"error": "unknown_account"})
    try:
        route = judge_route(req.path)
    except RouteError as exc:
        return judge_error_response(exc.code)
    expected = PiRoute(req.pi_route or "normal", req.pi_session_id, req.pi_workspace)
    if route != expected:
        return JSONResponse(status_code=409, content={"error": "pi_route_changed"})

    if route.route == "vault":
        # 經一層不 exec 的 shell 跑（理由見 vault/workstation.py 的 SHELL_WRAPPER），不記帳號活動
        session = _bridge.create_session(
            command=vault_pi_argv(route.settings, route.workspace),
            cwd=route.settings.repo,
            env_overrides=panel_env(route.settings),
            env_remove=vault_env_remove(route.settings),
            project_path=req.path,
            account=req.account,
        )
        _vault_session_ids.add(session.session_id)
        return {"session_id": session.session_id, "ws_url": f"/ws/{session.session_id}"}

    command = _resolve_command("claude", agent="pi")
    if command is None:
        return JSONResponse(status_code=400, content={"error": "agent_not_found", "agent": req.agent})
    # 不注入也不繼承 CLAUDE_CONFIG_DIR、不進帳號活動；PI_PROGRAM_STATUS=1 讓 Pi 不發支援查詢
    # 就送 OSC 7501 狀態回報（xterm.js 不會回答查詢，§8）
    session = _bridge.create_session(
        command=command,
        cwd=req.path,
        env_overrides={"PI_PROGRAM_STATUS": "1"},
        project_path=req.path,
        account=req.account,
        session_id=uuid.uuid4().hex,
        env_remove=["CLAUDE_CONFIG_DIR"],
    )
    # 普通 Pi 一律等程序起好之後再判斷一次才交給畫面（開關開著或關著都一樣）：開關可能就在 Pi 啟動的
    # 這段時間裡被打開、模式也可能在這段時間切換，起之前讀到的結果到程序真的存在之間有空窗，
    # 算數的是程序已經存在之後的那次判斷。開關關著時這次判斷只嚴格讀一次設定檔、看記號檔在不在，
    # 不跑狀態指令（設計 §6.1）。
    # 用 finally 而不是只接預期內的錯誤：判斷意外拋錯（例如設定裡某個值被手改壞）也一樣要關掉，
    # 沒確定放行就不留著。畫面拿到 session id 才接得上 WebSocket，判斷通過前打不了任何字。
    passed = False
    try:
        try:
            again = judge_route(req.path)
        except RouteError as exc:
            return judge_error_response(exc.code)
        if again != route:
            return JSONResponse(status_code=409, content={"error": "pi_route_changed"})
        passed = True
    finally:
        if not passed:
            _bridge.close_session(session.session_id)
            if session.session_id in _bridge.live_ids():
                # 只記錄、不重試：關不掉的程序要留下線索，之後才查得到
                logger.error("保險室判斷未放行的 Pi session 關閉後仍在執行：%s", session.session_id)
    return {"session_id": session.session_id, "ws_url": f"/ws/{session.session_id}"}


@router.post("/api/sessions")
def create_session(req: CreateSessionRequest):
    # Pi 分頁另走：要嚴格讀設定（寬鬆的 load() 讀不到會退回預設，被當成開關關著）
    if req.kind == "claude" and req.agent == "pi":
        return _create_pi_session(req)
    config = AppConfig.load()

    # --- kind=install：allowlist 命令、最小 env（不帶 CLAUDE_CONFIG_DIR），不歸屬 ---
    if req.kind == "install":
        cmd = get_install_command(req.install_id)
        if cmd is None:
            return JSONResponse(status_code=400, content={"error": "unknown_install_id"})
        return _unattributed_session([_login_shell(), "-lc", cmd], req.path)

    # --- kind=backup：與 install 同一類（系統層工作，不屬於任何帳號也不屬於任何專案）---
    if req.kind == "backup":
        if req.backup_mode is None:
            return JSONResponse(status_code=400, content={"error": "backup_mode_required"})
        blocked = _backup_blocked(config)
        if blocked is not None:
            return JSONResponse(status_code=400, content={"error": blocked})
        # argv 全部由後端從 config 與 backup_script_path() 組出來——前端只送 kind 與
        # backup_mode，永不送命令字串也不送路徑（沿用 kind=install 的 allowlist 不變式）。
        abs_dir = expand_and_validate(config.backup_dir.strip())
        return _unattributed_session(build_argv(abs_dir, req.backup_mode), req.path)

    # --- kind=restore：同 backup 的系統層工作。**展開的是備份包、寫的是獨立的新位置，
    #     這條路沒有任何寫入現役目錄的能力**（票 09 驗收 #6）。修復共通設置斷鏈是另一條
    #     路（POST /api/setup/common-config/repair），要使用者明確按下去。---
    if req.kind == "restore":
        gate = _restore_gate(
            config, req.restore_bundle, req.restore_bundle_path, req.restore_dest)
        if isinstance(gate, str):
            return JSONResponse(status_code=400, content={"error": gate})
        # argv 由後端組，**用閘剛驗過的那一組值**（不重新解析，理由見 `_restore_gate`）。
        # 名字模式仍走 list_bundles 的 allowlist（沿用 kind=install 只送 install_id 的
        # 不變式）；路徑模式的鬆綁與其理由見 `restore.bundle_from_path`。
        return _unattributed_session(restore.build_restore_argv(*gate), req.path)

    # --- codex 登入是全域的（不分帳號，B-1 收尾票已確認）→ 與 install 同樣不綁帳號 ---
    if req.kind == "login" and req.login_target == "codex":
        return _unattributed_session(_resolve_command(req.kind, req.login_target), req.path)

    # --- 其餘 kind 需要合法帳號 ---
    if req.account not in config.accounts:        # 驗證帳號合法（不 spawn 偽造/拼錯 key）
        return JSONResponse(status_code=400, content={"error": "unknown_account"})
    account = config.accounts[req.account]
    config_dir = account.get("config_dir", "~/.claude")
    session_id = uuid.uuid4().hex
    if req.kind == "claude":                       # 帳號活動只記 claude agent（Pi 在上面另走、不屬於任何帳號）
        try:
            session = start_claude_session(
                path=req.path, account=req.account, config_dir=config_dir, session_id=session_id)
        except AgentNotFound:
            return JSONResponse(status_code=400, content={"error": "agent_not_found", "agent": req.agent})
    else:
        session = _bridge.create_session(
            command=_resolve_command(req.kind, req.login_target),
            # 登入不屬於任何專案（它也不進活動歸屬），跑在 home——與 kind=install 一致。
            # 精靈的登入頁沒有專案路徑可傳，沿用 req.path 只會逼前端編一個假路徑。
            cwd=str(Path.home()) if req.kind == "login" else req.path,
            env_overrides={"CLAUDE_CONFIG_DIR": str(Path(config_dir).expanduser())},
            project_path=req.path,
            account=req.account,
            session_id=session_id,
        )
    return {"session_id": session.session_id, "ws_url": f"/ws/{session.session_id}"}


@router.delete("/api/sessions/{session_id}")
def delete_session(session_id: str):
    is_tracked = _is_tracked(session_id)           # 關掉之後就查不到了
    is_closed = close_session_by_id(session_id, retry_seconds=_CLOSE_RETRY_SECONDS if is_tracked else 0)
    if is_tracked and not is_closed:
        return JSONResponse(status_code=409, content={"error": "still_running"})
    return {"closed": session_id}


@router.post("/api/sessions/{session_id}/resize")
def resize_session(session_id: str, req: ResizeRequest):
    try:
        _bridge.setwinsize(session_id, req.rows, req.cols)
    except ResizeFailed:             # 只有調度分頁會：前端收到失敗，下次量到同樣的大小才會再送
        return JSONResponse(status_code=503, content={"error": "resize_failed"})
    return {"resized": session_id, "rows": req.rows, "cols": req.cols}


@router.websocket("/ws/{session_id}")
async def session_ws(websocket: WebSocket, session_id: str):
    # accept 前先驗 token（query ?token=）：不過就 close 1008、不進 bridge
    if not require_ws_token(websocket):
        await websocket.close(code=1008)
        return
    await websocket.accept()
    if not _bridge.has_session(session_id):
        await websocket.close(code=1008)
        return
    # 掛著的整段期間（含暫停讀取）都算有人在看，輸出不能被當成沒人要；對一般 session 什麼都不做
    with _bridge.attach(session_id):
        await _stream_session(websocket, session_id)


async def _stop_workers(session_id: str, *workers: asyncio.Task) -> None:
    """取消一條連線的收送工作，等它們都結束才返回（CancelledError/WebSocketDisconnect 預期、其餘 log）。

    等的途中自己被取消，也先等完再把取消往外傳。不能直接 await 工作：那樣分不出是工作的取消還是自己的，
    自己的會被吞掉，被取消的連線又繼續往下走。已經交給執行緒的讀取停不下來，這裡不等它；
    之後關分頁仍可能要等到它放手。"""
    for t in workers:
        t.cancel()
    cancelled: asyncio.CancelledError | None = None
    while not all(t.done() for t in workers):
        try:
            await asyncio.wait(workers)
        except asyncio.CancelledError as e:
            cancelled = e
    for t in workers:
        try:
            await t         # 已經結束，只是取結果
        except (asyncio.CancelledError, WebSocketDisconnect):
            pass
        except Exception:
            logger.exception("session %s task 結束於非預期例外", session_id)
    if cancelled is not None:
        raise cancelled


async def _stream_session(websocket: WebSocket, session_id: str) -> None:
    is_tracked = _is_tracked(session_id)
    loop = asyncio.get_running_loop()

    # flow control gate：connection-scoped，初始 set()=可讀。clear()=暫停讀 PTY、set()=恢復。
    # 生命週期＝WS 連線：斷線即消滅、重連全新 gate(set)，與模式 A「斷線＝本來就不讀」一致，
    # 天然避免 paused 狀態殘留（design §5）。
    flow_gate = asyncio.Event()
    flow_gate.set()

    async def pump_pty_to_ws():
        # PTY → WS：is_alive False（claude 退出）時自然結束。
        # 迴圈頂部先過 flow_gate：paused 時 wait_for 每 1s timeout → continue → 回到
        # while is_alive 條件，確保 claude 在 paused 中退出也能被察覺收尾、不留 zombie task。
        while _bridge.is_alive(session_id):
            try:
                await asyncio.wait_for(flow_gate.wait(), timeout=1.0)
            except TimeoutError:
                continue
            data = await loop.run_in_executor(None, _bridge.read_nonblocking, session_id)
            if data:
                await websocket.send_bytes(data)
        # 保險室分頁：子程序結束後再把緩衝區剩下的讀完才收尾（設計 §6.5），最後印的話才不會漏送。
        # 這是防禦：在目前測過的平台上，子程序要等輸出被讀走才真正結束，上面的迴圈已經先把尾巴送完；
        # 留著是為了萬一這個前提不成立時，最後的輸出不會遺失。不看 flow_gate（子程序已結束，剩下的量有限）；
        # 還握著終端機的其他程序可能一直寫，所以讀到空或超過時間上限就停。
        if session_id in _vault_session_ids:
            deadline = time.monotonic() + _DRAIN_MAX_SECONDS
            while time.monotonic() < deadline:
                data = await loop.run_in_executor(None, _bridge.read_nonblocking, session_id)
                if not data:
                    break
                await websocket.send_bytes(data)

    async def pump_ws_to_pty():
        # WS → PTY：receive() 通用分支。receive() 不像 receive_bytes() 會自動拋
        # WebSocketDisconnect → 手動拋，保留「recv task 結束 → FIRST_COMPLETED → 收尾」競賽語義。
        while True:
            message = await websocket.receive()
            if message["type"] == "websocket.disconnect":
                raise WebSocketDisconnect(message.get("code", 1000))
            text = message.get("text")
            if text is not None:
                _apply_flow_control(text, flow_gate)  # text frame＝控制訊息，永不入 PTY
                continue
            data = message.get("bytes")
            if data is not None and is_tracked:
                _tracked_input.put(session_id, data)
            elif data is not None:
                _bridge.write(session_id, data)      # 一般分頁只放進佇列，不會卡住事件迴圈

    pump_task = asyncio.create_task(pump_pty_to_ws())
    recv_task = asyncio.create_task(pump_ws_to_pty())

    try:
        # 兩 task 競賽：先結束的決定走哪條（pump 完＝PTY EOF；recv 拋＝client 斷）
        await asyncio.wait({pump_task, recv_task}, return_when=asyncio.FIRST_COMPLETED)
    finally:
        # 外層被直接取消（sidecar 關閉逾時）也要收，否則兩個工作還在跑，`attach` 卻已經說沒人在看
        await _stop_workers(session_id, pump_task, recv_task)

    # tie-break 以 is_alive 為準（不靠「哪個 task 先回」）：
    # 死了 → 清 session 並送 4001（client 還連著才送得出，已斷則 except 吞、前端下次 reconnect 收 1008）。
    # 仍 alive（client 自己斷）→ 保留 session（模式 A：可重連）。
    if not _bridge.is_alive(session_id):
        if is_tracked:
            # 送 4001 就是對外宣告總調度結束，之前一定要先撤銷角色；撤銷要等進行中的開工，
            # 不能在事件迴圈裡等
            pool = _ending if registry.needs_revoking(session_id) else None
            await loop.run_in_executor(pool, close_session_by_id, session_id)
        else:
            _bridge.close_session(session_id)
        try:
            await websocket.close(code=4001)
        except Exception:
            pass
