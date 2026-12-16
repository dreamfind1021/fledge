"""Pi 鈕的問路端點：決定這次開普通 Pi 還是保險室 Pi，並提供工作區名稱的預填與面板路徑帶入。"""
from __future__ import annotations

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict

from fledge_sidecar.app_config import AppConfig
from fledge_sidecar.paths import resolve_best_effort
from fledge_sidecar.vault.judge import PiRoute, RouteError, judge_route
from fledge_sidecar.vault.workspace import suggest_workspace
from fledge_sidecar.vault.workstation import read_panel_paths

router = APIRouter()

# 判斷碼對應的 HTTP 狀態；Task 6 開分頁的守門也共用這張表
JUDGE_ERROR_STATUS: dict[str, int] = {
    "config_unreadable": 500,
    "vault_config_invalid": 400,
    "mode_unknown": 503,
    "workspace_unset": 400,
}


def judge_error_response(code: str) -> JSONResponse:
    return JSONResponse(status_code=JUDGE_ERROR_STATUS[code], content={"error": code})


def route_payload(route: PiRoute) -> dict:
    if route.route == "vault":
        return {"route": "vault", "session_id": route.session_id, "workspace": route.workspace}
    return {"route": "normal"}


class PiPathBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: str


# 用 def：狀態指令是阻塞的子行程，要在 FastAPI 的 threadpool 跑，不能卡住 event loop。
# 只接 RouteError；其他例外一律往上拋成 500，絕不當成「普通 Pi」（讀不到就不放行）。
@router.post("/api/pi/route")
def pi_route(body: PiPathBody):
    try:
        return route_payload(judge_route(body.path))
    except RouteError as e:
        return judge_error_response(e.code)


@router.post("/api/pi/workspace-suggestion")
def pi_workspace_suggestion(body: PiPathBody):
    # 對話框預填只是便利，用寬鬆讀取（設定壞了也不該擋住對話框）
    config = AppConfig.load()
    path = resolve_best_effort(body.path)
    return {"suggestion": suggest_workspace(path, config.project_overrides)}


@router.get("/api/pi/panel-paths")
def pi_panel_paths():
    paths = read_panel_paths()
    if paths is None:
        return JSONResponse(status_code=404, content={"error": "panel_not_found"})
    return paths
