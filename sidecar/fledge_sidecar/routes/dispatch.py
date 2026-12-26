"""調度面板的端點：讀狀態、結束一輪、讓重新掛上的分頁重畫。

每個回應都帶 `boot_id`，前端才分得出 sidecar 是不是重啟過。讀狀態會等進行中的開工，關閉會等程序結束，
重畫中間要停一下，都不能占住事件迴圈：會等的都在執行緒裡做，可能等很久的另外用自己的名額。
"""
from __future__ import annotations

import json
import logging
import threading
import time
from collections.abc import Callable
from typing import Any

import anyio
import anyio.to_thread
from fastapi import APIRouter, BackgroundTasks, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field

from fledge_sidecar.dispatch import view
from fledge_sidecar.dispatch.compose import Lang
from fledge_sidecar.dispatch.registry import registry
from fledge_sidecar.pty_bridge import ResizeFailed
from fledge_sidecar.routes import sessions

logger = logging.getLogger(__name__)


def _error(status: int, code: str) -> JSONResponse:
    return JSONResponse(status_code=status, content={"boot_id": registry.boot_id, "error": code})


class _DispatchRoute(APIRoute):
    """參數不對時也回同一個形狀，帶 `boot_id`，而且不把送來的內容照樣送回去。只影響這個 router。"""

    def get_route_handler(self) -> Callable[[Request], Any]:
        handle = super().get_route_handler()

        async def handle_or_reject(request: Request) -> Response:
            try:
                return await handle(request)
            except RequestValidationError:
                return _error(422, "invalid_request")

        return handle_or_reject


router = APIRouter(prefix="/api/dispatch", route_class=_DispatchRoute)

_state_turn = threading.Lock()       # 正在讀狀態的人握著

_REDRAW_PAUSE_SECONDS = 0.1          # 改了大小之後停多久才放回：太快的話，程式看不到中間的變化
_MAX_TERMINAL_SIDE = 2000            # 列數與欄數的上限：比任何螢幕都大，又不會讓程式畫出巨大的畫面


class _AsciiJSON(JSONResponse):
    """非 ASCII 一律寫成跳脫：設定檔的內容可能帶著不成對的半個字元，直接編成 UTF-8 會變成 500。"""

    def render(self, content: Any) -> bytes:
        return json.dumps(content, separators=(",", ":")).encode("ascii")


class BootBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    boot_id: str


class RedrawBody(BootBody):
    rows: int = Field(ge=1, le=_MAX_TERMINAL_SIDE)
    cols: int = Field(ge=1, le=_MAX_TERMINAL_SIDE)


# 以下用到的 bridge 每次都從 `sessions` 重新取：測試會換掉它

@router.get("/state")
def get_state(lang: Lang) -> JSONResponse:
    """同一時間只跑一個，其他的立刻回 busy。

    讀狀態會等進行中的開工。前端等太久會放棄、之後再問，但放棄的那次在這裡仍占著一條執行緒；
    都等下去的話會占滿所有同步端點共用的執行緒池，其他分頁也跟著停住。"""
    if not _state_turn.acquire(blocking=False):
        return _error(503, "busy")
    try:
        return _read_state(lang)
    finally:
        _state_turn.release()


def _read_state(lang: Lang) -> _AsciiJSON:
    sessions._bridge.reap_pending()
    # 沒有人掛著的分頁由這裡讀掉輸出：不讀的話程序結束不了，登記表也查不出它結束
    sessions._bridge.drain_unattended()
    # 先收尾再組狀態：反過來的話，收尾時才發現結束的，回應裡還會說它在進行
    for session_id in registry.take_dead_sessions():
        try:                         # 每個只交出一次，前面的出錯不能讓後面的沒收到
            sessions._bridge.close_session(session_id)
        except Exception:
            logger.exception("調度的 session %s 已經結束，但收尾失敗", session_id)
    return _AsciiJSON(view.build_state(lang))


# 結束一輪要等建立閘門，關程序最久約 8 秒：各用自己的名額，不占同步端點共用的那 40 個，也不互相擠。
# 滿了就排隊，不拒絕：和同步端點一樣是請求等它做完，所以關閉 app 時 uvicorn 照樣會等
_END_TURNS = anyio.CapacityLimiter(40)
_CLOSE_TURNS = anyio.CapacityLimiter(40)


@router.post("/runs/{run_id}/end")
async def end_run(run_id: str, body: BootBody, background: BackgroundTasks) -> JSONResponse:
    """返回 ended 時角色已撤銷，不會再開出新的工作；程序在回應之後才關。

    整條路徑只能用不拿登記表那把鎖的方法：別的開工卡住時也要立刻回應。"""
    if body.boot_id != registry.boot_id:
        return _error(409, "boot_changed")
    session_id = await anyio.to_thread.run_sync(registry.revoke, run_id, limiter=_END_TURNS)
    if session_id is None:
        return _error(404, "not_found")
    background.add_task(_close_after_response, run_id, session_id)
    return JSONResponse({"boot_id": registry.boot_id, "run_id": run_id, "ended": True})


async def _close_after_response(run_id: str, session_id: str) -> None:
    await anyio.to_thread.run_sync(_close_dispatcher, run_id, session_id, limiter=_CLOSE_TURNS)


def _close_dispatcher(run_id: str, session_id: str) -> None:
    """關不掉也不恢復角色：面板會繼續列出它，再送一次結束就再試一輪。"""
    try:                             # 回應已經送出，出錯只剩這裡留得下紀錄
        if not sessions.close_session_by_id(session_id, retry_seconds=sessions._CLOSE_RETRY_SECONDS):
            logger.warning("調度 %s 的總調度關不掉，程序還在", run_id)
    except Exception:
        logger.exception("調度 %s 的總調度關閉失敗", run_id)


@router.post("/sessions/{session_id}/redraw")
def redraw_session(session_id: str, body: RedrawBody) -> JSONResponse:
    """讓程式重畫整個畫面：改一下終端機大小再放回。不送任何輸入。

    兩次改大小要在同一個請求裡：分成兩個的話，到達的順序不一定。關閉進行中改大小會被略過，不算錯。
    停的那段時間裡有人改了大小（另一個請求、另一次重畫），就不放回：較新的那次才是對的。"""
    if body.boot_id != registry.boot_id:
        return _error(409, "boot_changed")
    if not (sessions._is_tracked(session_id) and sessions._bridge.is_alive(session_id)):
        return _error(404, "not_found")
    nudged = body.rows - 1 if body.rows > 1 else body.rows + 1      # 不能縮成 0 列
    try:
        version = sessions._bridge.setwinsize(session_id, nudged, body.cols)
        time.sleep(_REDRAW_PAUSE_SECONDS)
        sessions._bridge.setwinsize(session_id, body.rows, body.cols, if_version=version)
    except ResizeFailed:
        return _error(503, "resize_failed")
    return JSONResponse({"boot_id": registry.boot_id})
