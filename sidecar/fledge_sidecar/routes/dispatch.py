"""調度面板的端點：讀狀態、結束一輪。

每個回應都帶 `boot_id`，前端才分得出 sidecar 是不是重啟過。全部是同步函式：讀狀態會等進行中的開工，
關閉會等程序結束，都不能占住事件迴圈。
"""
from __future__ import annotations

import json
import logging
import threading
from typing import Any

from fastapi import APIRouter, BackgroundTasks
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict

from fledge_sidecar.dispatch import view
from fledge_sidecar.dispatch.compose import Lang
from fledge_sidecar.dispatch.registry import registry
from fledge_sidecar.routes import sessions

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/dispatch")

_state_turn = threading.Lock()       # 正在讀狀態的人握著


class _AsciiJSON(JSONResponse):
    """非 ASCII 一律寫成跳脫：設定檔的內容可能帶著不成對的半個字元，直接編成 UTF-8 會變成 500。"""

    def render(self, content: Any) -> bytes:
        return json.dumps(content, separators=(",", ":")).encode("ascii")


class BootBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    boot_id: str


def _error(status: int, code: str) -> JSONResponse:
    return JSONResponse(status_code=status, content={"boot_id": registry.boot_id, "error": code})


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
    state = view.build_state(lang)
    for session_id in registry.take_dead_sessions():
        try:                         # 每個只交出一次，前面的出錯不能讓後面的沒收到
            sessions._bridge.close_session(session_id)
        except Exception:
            logger.exception("調度的 session %s 已經結束，但收尾失敗", session_id)
    return _AsciiJSON(state)


@router.post("/runs/{run_id}/end")
def end_run(run_id: str, body: BootBody, background: BackgroundTasks) -> JSONResponse:
    """返回 ended 時角色已撤銷，不會再開出新的工作；程序在回應之後才關。

    整條路徑只能用不拿登記表那把鎖的方法：別的開工卡住時也要立刻回應。"""
    if body.boot_id != registry.boot_id:
        return _error(409, "boot_changed")
    if not registry.end_run(run_id):
        return _error(404, "not_found")
    background.add_task(_close_dispatcher, run_id)
    return JSONResponse({"boot_id": registry.boot_id, "run_id": run_id, "ended": True})


def _close_dispatcher(run_id: str) -> None:
    """關不掉也不恢復角色：面板會繼續列出它，再送一次結束就再試一輪。"""
    try:                             # 回應已經送出，出錯只剩這裡留得下紀錄
        session_id = registry.dispatcher_session(run_id)
        if session_id is not None and not sessions.close_session_by_id(
                session_id, retry_seconds=sessions._CLOSE_RETRY_SECONDS):
            logger.warning("調度 %s 的總調度關不掉，程序還在", run_id)
    except Exception:
        logger.exception("調度 %s 的總調度關閉失敗", run_id)
