"""把調度資料夾、設定與登記表組成面板要的狀態，以及同意前重算單一請求。

卡片與開工用同一份判斷（`_Reading`）：指紋相同，就代表將要送出的內容跟使用者看到的逐字相同。

這裡不取設定檔的鎖：開工時呼叫端已經握著它，而那把鎖不能重複取得。
"""
from __future__ import annotations

import logging
from dataclasses import asdict, dataclass
from functools import cached_property
from pathlib import Path
from typing import Any

from fledge_sidecar.app_config import CONFIG_READ_ERRORS, AppConfig
from fledge_sidecar.dispatch import attention, files, limits
from fledge_sidecar.dispatch.compose import (
    Lang, LaunchSnapshot, content_digest, dispatcher_preamble, fingerprint, neutralize_at, session_name,
    worker_preamble,
)
from fledge_sidecar.dispatch.files import FileStamp, RawFile
from fledge_sidecar.dispatch.registry import RegistryView, RequestKey, RequestKind, RunRecord, registry
from fledge_sidecar.dispatch.schema import Request, check_brief, has_banned, parse_request
from fledge_sidecar.paths import folder_identity
from fledge_sidecar.project_scanner import scan_all

logger = logging.getLogger(__name__)

# 多出來的 RuntimeError：設定裡有 `~某個不存在的使用者`，展開時拋的是它
_CONFIG_ERRORS = (*CONFIG_READ_ERRORS, RuntimeError)


@dataclass(frozen=True)
class ResolvedProject:
    path: str                        # 側欄上那一列的路徑，不是請求裡寫的那串
    identity: tuple[int, int]
    account: str
    config_dir: str


@dataclass(frozen=True)
class LoadedLaunch:
    key: RequestKey
    title: str
    blocked: str | None
    snapshot: LaunchSnapshot | None
    fingerprint: str
    digest: str                      # 開不了的不算，是空字串
    stamp: FileStamp | None          # 與 digest 來自同一次讀檔；manual 沒有檔案
    maybe_processed: bool            # 收件匣的提醒。卡片與開工前的重算都用這一個，不另外算


# ---- 設定與專案 ----

def _read_config() -> tuple[AppConfig | None, bool]:
    """回（設定, 調度有沒有打開）；設定 None＝讀不出來，不用預設值代替。

    沒有設定檔＝還沒做初始設定，算沒打開。檔案在、內容讀不出來時不知道有沒有打開，不能說成
    關閉：照常列出，各筆標示設定讀不到。"""
    try:
        config = AppConfig.load_existing()
    except FileNotFoundError:
        return None, False
    except _CONFIG_ERRORS as e:
        logger.debug("調度讀不到設定檔：%s", type(e).__name__)
        return None, True
    return config, bool(config.dispatcher_project)


def is_enabled() -> bool:
    return _read_config()[1] or registry.has_live()


class _Projects:
    """側欄上的專案。真的要查才掃，而且只掃一次。"""

    def __init__(self, config: AppConfig) -> None:
        self._config = config

    @cached_property
    def _rows(self) -> list[tuple[tuple[int, int] | None, dict[str, Any]]] | None:
        try:
            return [(folder_identity(row["path"]), row) for row in scan_all(self._config)[0]]
        except _CONFIG_ERRORS as e:
            logger.debug("調度掃不出專案：%s", type(e).__name__)
            return None

    def _find(self, wanted: str) -> tuple[tuple[int, int], list[dict[str, Any]]] | str:
        """跟 `wanted` 是同一個資料夾的每一列：字串不同也可能是同一個（大小寫、連結）。"""
        identity = folder_identity(wanted)
        if identity is None:
            return "project_missing"
        if self._rows is None:
            return "config_unreadable"
        found = [row for row_identity, row in self._rows if row_identity == identity]
        return (identity, found) if found else "project_unknown"

    def path_of(self, wanted: str) -> str | None:
        found = self._find(wanted)
        return None if isinstance(found, str) else found[1][0]["path"]

    def resolve(self, wanted: str) -> ResolvedProject | str:
        found = self._find(wanted)
        if isinstance(found, str):
            return found
        identity, rows = found
        try:
            # 帳號照側欄的，跟平常點開它一樣；對不上時不替使用者選別的
            accounts = {row["account"] for row in rows}
            if len(accounts) > 1:
                return "account_ambiguous"
            [account] = accounts
            config_dir = self._config.accounts.get(account, {}).get("config_dir")
            if not isinstance(config_dir, str) or not config_dir:
                return "account_unresolved"
            return ResolvedProject(rows[0]["path"], identity, account, str(Path(config_dir).expanduser()))
        except _CONFIG_ERRORS:
            return "config_unreadable"


def resolve_project(config: AppConfig, wanted: str) -> ResolvedProject | str:
    """找出 `wanted` 在側欄上的專案與帳號；失敗回 blocked 的代碼。"""
    return _Projects(config).resolve(wanted)


def known_project_path(config: AppConfig, wanted: str) -> str | None:
    """`wanted` 是側欄上的專案就回那一列的路徑；不管它的帳號能不能用。"""
    return _Projects(config).path_of(wanted)


# ---- 判斷 ----

class _Reading:
    """一次回應的依據。設定、登記表與專案各讀一次，前後的判斷才不會互相矛盾。"""

    def __init__(self, lang: Lang, config: AppConfig | None, known: RegistryView) -> None:
        self._lang = lang
        self._config = config
        self._known = known
        self._runs = {run.run_id: run for run in known.runs}
        self._projects = _Projects(config) if config is not None else None
        self._run_ids: dict[RequestKey, str] = {}

    @cached_property
    def _dispatcher_identities(self) -> frozenset[tuple[int, int] | None]:
        """總調度的資料夾：現在設定的，加上執行中各輪啟動當下的（之後可能改名或換了設定）。"""
        return self._known.dispatcher_identities | {folder_identity(self._config.dispatcher_project)}

    def _run_id_of(self, key: RequestKey) -> str:
        """這一次回應裡，同一筆請求只決定一次：途中剛好開好的話，登記表會換新的編號，
        卡片外層、前言與指紋就會各說各的。"""
        if key not in self._run_ids:
            self._run_ids[key] = self._pick_run_id(key)
        return self._run_ids[key]

    def _pick_run_id(self, key: RequestKey) -> str:
        kind, run_id, request_id = key
        if kind == "proposal":
            return run_id
        outcome = self._known.outcomes.get(key)
        if outcome is not None and outcome.outcome == "created":
            # 預先配的編號在建立後就換新。沿用當時的，重送同一張卡片指紋才對得上，登記表也才會
            # 回「處理過了」，不會說成「內容變了」
            return outcome.run_id
        return registry.run_id_for(kind, request_id)

    def _ws_of(self, key: RequestKey) -> str:
        """工作編號。開好的沿用當時的：登記表可能正好在開工途中收回了預先配的。"""
        outcome = self._known.outcomes.get(key)
        if outcome is not None and outcome.outcome == "created":
            return outcome.ws
        return registry.ws_for(key[1], key[2])

    def _reuse_problem(self, key: RequestKey, request: Request) -> str | None:
        """處理過的編號：None＝檔案還是當時同意的那一份。"""
        if request.problem == "unreadable":     # 可能正在重寫，還看不出是不是同一份
            return "unreadable"
        # 先看 problem：禁用字元在算摘要前已經從標題拿掉，只比摘要會說成同一份
        if request.problem is not None or content_digest(request) != self._known.settled_digests[key]:
            return "id_reused"
        return None

    def _blocked(self, key: RequestKey, request: Request) -> str | None:
        """跟設定、專案無關的理由。順序就是優先序。"""
        if key in self._known.settled_digests:
            problem = self._reuse_problem(key, request)
            if problem is not None:
                return problem
            if self._known.outcomes[key].code == "start_lost":
                return "start_lost"
        return "run_ended" if self._is_over(key) else request.problem

    def _is_over(self, key: RequestKey) -> bool:
        """提案所屬的那一輪已經結束，不能再開工。"""
        if key[0] != "proposal":
            return False
        run = self._runs.get(key[1])
        return run is None or not run.active

    def _snapshot(self, key: RequestKey, request: Request) -> LaunchSnapshot | str:
        """啟動快照；不能開就回代碼。"""
        if self._config is None or self._projects is None:
            return "config_unreadable"
        if not self._config.dispatcher_project:
            return "project_unknown"
        is_worker = key[0] == "proposal"
        project = self._projects.resolve(request.project if is_worker else self._config.dispatcher_project)
        if isinstance(project, str):
            return project
        if is_worker and project.identity in self._dispatcher_identities:
            return "project_is_dispatcher"

        run_id = self._run_id_of(key)
        brief = neutralize_at(request.brief)
        if is_worker:
            role, ws = "worker", self._ws_of(key)
            preamble = worker_preamble(self._lang, ws=ws, run_id=run_id,
                                       dispatcher_name=self._runs[run_id].snapshot.session_name)
        else:
            role, ws = "dispatcher", None
            run_dir = str(files.dispatch_root() / "runs" / run_id)
            if has_banned(run_dir):
                return "path_unsupported"
            preamble = dispatcher_preamble(self._lang, run_id=run_id, run_dir=run_dir, has_brief=bool(brief))
        if "@" in preamble:          # 會被當成檔案引用；路徑又不能替換，換掉就指到別的地方
            return "path_unsupported"
        # 看不見的字或改變文字方向的字：卡片上看到的路徑、帳號會跟實際用的不一樣
        if any(map(has_banned, (project.path, project.account, project.config_dir))):
            return "path_unsupported"
        return LaunchSnapshot(
            role=role, run_id=run_id, ws=ws, project_path=project.path,
            project_identity=project.identity, account=project.account, config_dir=project.config_dir,
            session_name=session_name(role, run_id=run_id, ws=ws, title=request.title),
            preamble=preamble, brief=brief)

    def _loaded(self, key: RequestKey, title: str, blocked: str | None, snapshot: LaunchSnapshot | None,
                digest: str, stamp: FileStamp | None) -> LoadedLaunch:
        reminded = key[0] == "inbox" and not registry.is_new_inbox(key[2], stamp[3] if stamp else None)
        mark = fingerprint(key[0], self._run_id_of(key), key[2], title, snapshot, maybe_processed=reminded)
        return LoadedLaunch(key, title, blocked, snapshot, mark, digest, stamp, reminded)

    def judge(self, key: RequestKey, request: Request, stamp: FileStamp | None) -> LoadedLaunch:
        blocked, snapshot = self._blocked(key, request), None
        if blocked is None:
            made = self._snapshot(key, request)
            if isinstance(made, str):
                blocked = made
            else:
                snapshot = made
        # 摘要只有登記開工時用得到。擋下的不算：內容可能很長，每次輪詢又都要重讀
        digest = "" if snapshot is None else content_digest(request)
        return self._loaded(key, request.title, blocked, snapshot, digest, stamp)

    def _recorded(self, key: RequestKey, stamp: FileStamp | None) -> LoadedLaunch:
        """處理過、檔案也沒換內容：用登記表的紀錄。設定或語言之後怎麼變都跟它無關。"""
        outcome = self._known.outcomes[key]
        blocked = "start_lost" if outcome.code == "start_lost" else None
        return self._loaded(key, outcome.title, blocked, None, self._known.settled_digests[key], stamp)

    # ---- 組成回應 ----

    def folder(self, kind: RequestKind, run_id: str = "") -> dict[str, Any]:
        """一個資料夾的卡片，新的在前。"""
        handled = {key[2] for key in self._known.settled_digests if key[:2] == (kind, run_id)}
        # 只略過手上查得到紀錄的：剛剛才開好的還不在這份紀錄裡，略過的話這次就兩邊都沒有它
        stamps = {i: stamp for i, stamp in registry.settled(kind, run_id).items() if i in handled}
        numbered = registry.numbered(kind, run_id)
        listing = files.list_requests("inbox" if kind == "inbox" else "proposals", run_id or None,
                                      settled=stamps, watched=handled | numbered)
        if kind == "inbox":
            registry.note_inbox(listing.names)          # 要在問 `is_new_inbox` 之前
        if listing.seen is not None:                    # None＝資料夾讀不到，不知道還在不在
            registry.forget_vanished(kind, run_id, numbered - listing.seen)

        found: list[LoadedLaunch] = []
        for raw in listing.files:
            key = (kind, run_id, raw.id)
            # 不能開工的不檢查內容：會一直累積，換過內容的每次輪詢又都要重讀。處理過的靠摘要就分得出來：
            # 摘要相同＝和當時檢查過、同意的那一份一樣
            request = _parse(key, raw, checks_body=raw.id not in handled and not self._is_over(key))
            if raw.id in handled and self._reuse_problem(key, request) is None:
                # 記下這次驗過的戳記，下次就不再讀它；不記的話，重寫過的舊檔案會一直占著名額
                registry.refresh_stamp(key, raw.stamp)
                stamps[raw.id] = raw.stamp
            else:
                found.append(self.judge(key, request, raw.stamp))
                handled.discard(raw.id)
        for request_id in handled:
            loaded = self._recorded((kind, run_id, request_id), stamps.get(request_id))
            is_lost = loaded.blocked is not None
            has_file = listing.seen is None or request_id in listing.seen     # None＝資料夾讀不到，當成還在
            # 失聯的占著名額直到重啟，檔案刪了也要列，不然看不出名額被誰占著。開好的：提案跟著檔案走，
            # inbox 不再列出
            if is_lost or (kind == "proposal" and has_file):
                found.append(loaded)
        found.sort(key=lambda item: files.newest_first(item.stamp[3] if item.stamp else 0, item.key[2]))
        return {"status": listing.status, "truncated": listing.truncated, "skipped": listing.skipped,
                "items": [self._card(loaded) for loaded in found]}

    def _card(self, loaded: LoadedLaunch) -> dict[str, Any]:
        kind, _, request_id = loaded.key
        outcome = self._known.outcomes.get(loaded.key)
        mtime_ns = loaded.stamp[3] if loaded.stamp else None
        return {
            "kind": kind, "run_id": self._run_id_of(loaded.key), "id": request_id, "title": loaded.title,
            "mtime": mtime_ns / 1e9 if mtime_ns else None,
            "state": "created" if outcome is not None and outcome.outcome == "created" else "pending",
            "blocked": loaded.blocked,
            "maybe_processed": loaded.maybe_processed,
            "fingerprint": loaded.fingerprint,
            "snapshot": None if loaded.snapshot is None else {
                name: getattr(loaded.snapshot, name) for name in _SNAPSHOT_SHOWN},
            "result": None if outcome is None else asdict(outcome),
        }

    def run(self, run: RunRecord) -> dict[str, Any]:
        return {
            "run_id": run.run_id, "active": run.active, "ended_reason": run.ended_reason,
            "dispatcher": {"session_id": run.session_id, "alive": run.alive, "title": run.title,
                           "project_path": run.snapshot.project_path, "account": run.snapshot.account,
                           "attention": _attention(run.session_id)},
            "proposals": self.folder("proposal", run.run_id),
            "workers": [{"ws": worker.ws, "session_id": worker.session_id, "title": worker.title,
                         "project_path": worker.snapshot.project_path, "account": worker.snapshot.account,
                         "attention": _attention(worker.session_id)}
                        for worker in run.workers],
        }


def _attention(session_id: str) -> dict[str, Any]:
    value, age_ms = attention.read(session_id)
    return {"value": value, "age_ms": age_ms}


def _watched(known: RegistryView) -> list[attention.Target]:
    """現在活著的每個分頁。"""
    live = [(run.session_id, run.snapshot, run.process) for run in known.runs]
    live += [(worker.session_id, worker.snapshot, worker.process) for run in known.runs for worker in run.workers]
    return [attention.Target(session_id, process.pid, process.created_at, attention.config_dir_of(snap),
                             process.config_identity)
            for session_id, snap, process in live if process is not None]


_SNAPSHOT_SHOWN = ("project_path", "account", "config_dir", "ws", "session_name", "preamble", "brief")


def _parse(key: RequestKey, raw: RawFile, *, checks_body: bool = True) -> Request:
    # 讀不到的檔案內容是空的，解析的結果同樣是 unreadable
    return parse_request(raw.id, raw.data, needs_project=key[0] == "proposal", checks_body=checks_body)


# ---- 對外 ----

def build_state(lang: Lang) -> dict[str, Any]:
    """面板的全部內容。會等進行中的開工，不能在事件迴圈裡呼叫。"""
    known = registry.view()
    attention.watch(_watched(known))     # 只有這條路會安排查詢；草稿與開工重算也會看登記表，但不查
    config, is_on = _read_config()
    # 設定不見了，活著的工作也不能從面板消失
    is_shown = is_on or any(run.alive or run.workers for run in known.runs)
    reading = _Reading(lang, config, known)
    return {
        "enabled": is_shown,
        "config_readable": config is not None or not is_on,   # 還沒有設定檔不算壞掉
        "boot_id": registry.boot_id,
        "limits": {"per_run": limits.MAX_PER_RUN, "total": limits.MAX_TOTAL},
        "total_active": known.total_active,
        "inbox": reading.folder("inbox") if is_on
        else {"status": "absent", "truncated": False, "skipped": 0, "items": []},
        "runs": [reading.run(run) for run in known.runs] if is_shown else [],
    }


def _manual_request(request_id: str, brief: str) -> Request:
    """名字不放進來：它只給人看，不是同意的內容，也不能進到 claude 收得到的任何地方。

    `@` 在這裡就換掉：開工時送回來的是換過的字，要草稿時是原文，不先統一的話同一份會被當成編號重用。"""
    text, problem = check_brief(brief)
    return Request(request_id, "", "", neutralize_at(text), problem)


def manual_draft(lang: Lang, brief: str, request_id: str | None) -> dict[str, Any]:
    """使用者自己要開的總調度，還沒同意的那一張卡片。只算出內容，不記住。

    帶著原本的編號＝同一張換了第一句話，總調度的編號才不會每改一次就換；沒帶就是新的一張。"""
    reading = _Reading(lang, _read_config()[0], registry.view())
    request = _manual_request(request_id or files.new_id(), brief)
    return reading._card(reading.judge(("manual", "", request.id), request, None))


def load_launch(kind: RequestKind, run_id: str, request_id: str, lang: Lang, *,
                brief: str = "") -> LoadedLaunch | None:
    """重新讀檔、讀設定、掃專案，算出現在會開的內容。None＝請求不存在。

    `run_id` 只有提案用得到；inbox 與 manual 的編號以登記表配的為準。
    `brief` 只有 manual 用得到：它沒有檔案，內容由畫面送回來。"""
    if kind == "manual":
        key: RequestKey = (kind, "", request_id)
        request, stamp = _manual_request(request_id, brief), None
    else:
        raw = files.read_request("inbox" if kind == "inbox" else "proposals", request_id, run_id)
        if raw is None:
            return None
        key = (kind, run_id if kind == "proposal" else "", request_id)
        request, stamp = _parse(key, raw), raw.stamp
    known = registry.view()
    return _Reading(lang, _read_config()[0], known).judge(key, request, stamp)
