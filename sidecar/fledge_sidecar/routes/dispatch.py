"""調度面板的端點：讀狀態、新的總調度的草稿與名字檢查、同意開工、查開工的結果、結束一輪、讓重新掛上的分頁重畫。

每個回應都帶 `boot_id`，前端才分得出 sidecar 是不是重啟過；只有檢查名字的不帶，它跟哪一次啟動無關。讀狀態會等進行中的開工，關閉會等程序結束，
重畫中間要停一下，都不能占住事件迴圈：會等的都在執行緒裡做，可能等很久的另外用自己的名額。

鎖的順序：設定檔的鎖 → 登記表的鎖 → 建立閘門。開工三把都會拿，不得反過來。
"""
from __future__ import annotations

import json
import logging
import threading
import time
from collections.abc import Callable
from dataclasses import asdict
from typing import Annotated, Any, Literal, Protocol

import anyio
import anyio.to_thread
from fastapi import APIRouter, BackgroundTasks, Path, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator, model_validator

from fledge_sidecar.dispatch import attention, launcher, limits, view
from fledge_sidecar.dispatch.compose import Lang
from fledge_sidecar.dispatch.registry import Outcome, RequestKey, registry
from fledge_sidecar.dispatch.schema import check_name
from fledge_sidecar.pty_bridge import ResizeFailed
from fledge_sidecar.routes import config, sessions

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


class _Turn(Protocol):
    def acquire(self, blocking: bool = ...) -> bool: ...
    def release(self) -> None: ...


# 這幾種都可能等一筆卡住的開工很久，而前端 10 秒就放棄、之後再問；放棄的那次在這裡仍占著一條執行緒。
# 都等下去的話會占滿所有同步端點共用的執行緒，其他分頁也跟著停住。所以各有上限，滿了立刻回 busy。
# busy 一定代表「什麼都沒做」：拿到名額之前只能做不會等、也不留紀錄的檢查
_state_turn = threading.Lock()
_draft_turn = threading.Lock()
_settle_turns = threading.BoundedSemaphore(4)
_launch_turns = threading.BoundedSemaphore(6)

_REDRAW_PAUSE_SECONDS = 0.1          # 改了大小之後停多久才放回：太快的話，程式看不到中間的變化
_MAX_TERMINAL_SIDE = 2000            # 列數與欄數的上限：比任何螢幕都大，又不會讓程式畫出巨大的畫面


class _AsciiJSON(JSONResponse):
    """非 ASCII 一律寫成跳脫：設定檔的內容可能帶著不成對的半個字元，直接編成 UTF-8 會變成 500。"""

    def render(self, content: Any) -> bytes:
        return json.dumps(content, separators=(",", ":")).encode("ascii")


class BootBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    boot_id: str


_Id = Annotated[str, StringConstraints(pattern=r"\A[a-z0-9-]{1,32}\z")]
# 前端用 UUID。登記表會一直記著，所以要有長度上限
_AttemptId = Annotated[str, StringConstraints(pattern=r"\A[a-z0-9-]{1,64}\z")]


class _RequestRef(BaseModel):
    """面板上的哪一張卡片。"""
    model_config = ConfigDict(extra="forbid")
    kind: Literal["proposal", "inbox", "manual"]
    run_id: _Id
    id: _Id

    @property
    def key(self) -> RequestKey:
        # 提案以外的 run_id 是預先配的，會換，以登記表的為準
        return self.kind, self.run_id if self.kind == "proposal" else "", self.id


class SettleBody(_RequestRef):
    boot_id: str


# 使用者自己寫的字：這裡只擋超大的，能不能用由內容檢查說
_Written = Annotated[str, StringConstraints(max_length=limits.MANUAL_TEXT_MAX_CHARS)]


class DraftBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    lang: Lang
    brief: _Written
    id: _Id | None = None


class NameBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: _Written


class LaunchItem(_RequestRef):
    fingerprint: Annotated[str, StringConstraints(max_length=64)]
    attempt_id: _AttemptId
    # 只有 manual 能帶：其他種類的內容以檔案為準，不收畫面送來的
    name: _Written = ""
    brief: _Written = ""

    @model_validator(mode="after")
    def _only_manual_is_written_here(self) -> LaunchItem:
        if self.kind != "manual" and self.model_fields_set & {"name", "brief"}:
            raise ValueError("only a manual launch may carry name or brief")
        return self


class LaunchBody(BootBody):
    lang: Lang
    items: list[LaunchItem] = Field(min_length=1, max_length=limits.LAUNCH_BATCH_MAX)

    @field_validator("items")
    @classmethod
    def _has_own_attempts(cls, items: list[LaunchItem]) -> list[LaunchItem]:
        if len({item.attempt_id for item in items}) != len(items):
            raise ValueError("attempt_id must be unique within a batch")
        return items


class RedrawBody(BootBody):
    rows: int = Field(ge=1, le=_MAX_TERMINAL_SIDE)
    cols: int = Field(ge=1, le=_MAX_TERMINAL_SIDE)


# 以下用到的 bridge 每次都從 `sessions` 重新取：測試會換掉它

def _in_turn(turn: _Turn, work: Callable[[], JSONResponse]) -> JSONResponse:
    if not turn.acquire(blocking=False):
        return _error(503, "busy")
    try:
        return work()
    finally:
        turn.release()


@router.get("/state")
def get_state(lang: Lang) -> JSONResponse:
    return _in_turn(_state_turn, lambda: _read_state(lang))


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


@router.post("/manual-draft")
def make_manual_draft(body: DraftBody) -> JSONResponse:
    """新的總調度的卡片內容。用 POST 是因為第一句話不能放在網址裡，網址可能進紀錄。"""
    def work() -> JSONResponse:
        if not view.is_enabled():
            return _error(400, "disabled")
        return _AsciiJSON({"boot_id": registry.boot_id, "item": view.manual_draft(body.lang, body.brief, body.id)})
    return _in_turn(_draft_turn, work)


@router.post("/name-check")
def check_manual_name(body: NameBody) -> JSONResponse:
    """打字當下問名字能不能用。只算字，不讀檔也不排隊：別的事卡住時照樣要回答。"""
    name, problem = check_name(body.name)
    return _AsciiJSON({"name": name, "problem": problem, "max": limits.MANUAL_NAME_MAX})


@router.post("/launch")
def launch(body: LaunchBody) -> JSONResponse:
    """使用者按下同意才會叫這裡；調度的分頁只從這裡開。每一筆各有結果，順序和送來的相同。"""
    if body.boot_id != registry.boot_id:
        return _error(409, "boot_changed")

    def work() -> JSONResponse:
        if not view.is_enabled():
            return _error(400, "disabled")
        results = [asdict(_launch_one(item, body.lang)) for item in body.items]
        return _AsciiJSON({"boot_id": registry.boot_id, "results": results})
    return _in_turn(_launch_turns, work)


def _launch_one(item: LaunchItem, lang: Lang) -> Outcome:
    try:
        # 從重讀設定到登記完都握著：設定的變更只會整個發生在之前（指紋不同）或之後（有活著的分頁）
        with config._config_lock:
            return _launch_if_unchanged(item, lang)
    except Exception as e:           # 一筆出錯不影響後面的
        # 只記類別：訊息裡會有路徑
        logger.error("調度開工出錯：%s", type(e).__name__)
        # 可能已經開出來了，只有登記表知道。還沒交給它的會記成沒有執行過
        return registry.settle(item.key, item.attempt_id)


def _launch_if_unchanged(item: LaunchItem, lang: Lang) -> Outcome:
    """重新算一次，和使用者看到的完全相同才開。要握著設定檔的鎖。"""
    key = item.key
    loaded = view.load_launch(*key, lang, brief=item.brief)
    if loaded is None:
        return registry.reject(key, item.attempt_id, "", "gone")
    if loaded.blocked is not None:
        return registry.reject(key, item.attempt_id, loaded.title, loaded.blocked)
    if loaded.snapshot is None or loaded.fingerprint != item.fingerprint:
        return registry.reject(key, item.attempt_id, loaded.title, "stale")
    title = loaded.title
    if item.kind == "manual":        # 名字不在指紋裡，要另外檢查
        title, problem = check_name(item.name)
        if problem is not None:
            return registry.reject(key, item.attempt_id, "", "title_invalid")
    # 要在登記表的鎖之外、程序建立之前取：之後才取，看到的可能已經是換過的資料夾
    identity = attention.identity_of(attention.config_dir_of(loaded.snapshot))
    return registry.launch(key, item.attempt_id, loaded.snapshot, title, loaded.digest, loaded.stamp,
                           launcher.spawn, identity)


@router.post("/attempts/{attempt_id}/settle")
def settle_attempt(attempt_id: Annotated[_AttemptId, Path()], body: SettleBody) -> JSONResponse:
    """沒收到開工的回應時來問結果；還在進行就等它。沒執行過的就此作廢，晚到的也不會執行。"""
    if body.boot_id != registry.boot_id:
        return _error(409, "boot_changed")
    return _in_turn(_settle_turns, lambda: _AsciiJSON(
        {"boot_id": registry.boot_id, "result": asdict(registry.settle(body.key, attempt_id))}))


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
