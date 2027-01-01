"""調度登記表：同一筆請求只開一次、名額，以及「撤銷」與「建立程序」的先後順序。

全部只在記憶體，sidecar 重啟就清空。

兩把鎖，順序固定為 登記表的鎖 → 建立閘門（→ Session → bridge 的鎖），不得反向：

- **登記表的鎖 `_lock`**：`_attempts`、`_outcomes`、`_settled`、`_ws`、`_run_ids`、`_inbox_baseline`。
  `launch` 全程持有，所以同一時間只有一筆在開工，「查過了」到「開出來」之間不會有另一筆插進來。
- **建立閘門 `_gate`**：`_runs` 與裡面的每一筆（撤銷記號、總調度與工作的 session）。撤銷只拿這一把，
  不必等開工前的準備。新增 run 與工作時兩把都握著，所以只握著登記表的鎖時，名單不會變多。
- 不拿鎖：`_is_shutting_down`（只會從 False 變 True）、`_run_by_dispatcher`（只在閘門內寫入，
  只用 `get` 讀）、`needs_revoking`（沿著已登記的總調度找到那一輪，只看撤銷記號：登記之後不會換成
  別的一輪，撤銷之後不會恢復。不能這樣走訪名單或判斷存活）。

**先保留、再轉正**：呼叫 `create()` 之前就在名單上占好位置，並把永久紀錄放進 `_settled`，內容是
`start_lost`；程序登記好之後換掉紀錄裡的 `outcome`，變成 `created`。兩邊各只有一個動作，所以不論哪一步出錯，留下的都是完整的
答案：放不進去＝還沒開過，可以重試；放進去之後、轉正之前＝可能開過，不能重試。這一筆與這個 attempt 的
答案都從這份紀錄取，不另外抄一份。登記到一半的紀錄不會被看到：讀它的都要拿登記表的鎖。

閘門內查總調度的存活與寫下撤銷記號一定一起做（`_check_dispatcher`）：看到它結束卻還沒寫記號就說
出去，另一條執行緒可能正好在開新的工作。

`spawn` 執行時登記表的鎖還握著，裡面不得呼叫這個物件的方法；唯一的例外是 `end_run_by_session`，
它對不是總調度的 session 不拿任何鎖。
"""
from __future__ import annotations

import contextlib
import logging
import threading
import time
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field, replace
from typing import Literal

from fledge_sidecar.dispatch import limits
from fledge_sidecar.dispatch.compose import LaunchSnapshot
from fledge_sidecar.dispatch.files import FileStamp, new_id
from fledge_sidecar.pty_bridge import Moment, Session

logger = logging.getLogger(__name__)

RequestKind = Literal["proposal", "inbox", "manual"]
RequestKey = tuple[RequestKind, str, str]            # (種類, run_id 或 "", id)
EndedReason = Literal["closed", "exited"]


class Revoked(RuntimeError):
    """閘門拒絕建立：這一輪已經結束，或 sidecar 正在關閉。"""

    def __init__(self, code: Literal["run_ended", "shutting_down"]) -> None:
        super().__init__(code)
        self.code = code


# gate(create)：檢查、呼叫 create()、登記，整段在閘門內。每次開工只能用一次，而且要在 spawn 返回之前
Gate = Callable[[Callable[[], Session]], Session]
# (快照, session_id, 閘門)。交給閘門的 create 只能是建立程序那一個呼叫：閘門被占住的時間
# 就是別人結束一輪要等的時間
Spawn = Callable[[LaunchSnapshot, str, Gate], Session]


@dataclass(frozen=True)
class Outcome:
    attempt_id: str
    outcome: Literal["created", "rejected", "failed", "never_ran"]
    code: str | None
    role: Literal["dispatcher", "worker"] | None
    run_id: str | None
    ws: str | None                   # ws 與 session_id 只有 created 才有
    session_id: str | None
    title: str
    project_path: str
    account: str


@dataclass(frozen=True)
class LiveProcess:
    """還活著的程序，給查它停在哪裡用。"""
    pid: int
    created_at: Moment
    config_identity: tuple[int, int] | None      # 設定目錄的身分，建立程序之前取的；取不到就是 None


@dataclass(frozen=True)
class WorkerRecord:
    ws: str
    session_id: str
    title: str
    snapshot: LaunchSnapshot
    process: LiveProcess


@dataclass(frozen=True)
class RunRecord:
    run_id: str
    active: bool
    ended_reason: EndedReason | None
    session_id: str                  # 總調度的
    title: str                       # 總調度的名字；沒取就是空字串
    snapshot: LaunchSnapshot         # 總調度的
    alive: bool                      # 總調度的程序；角色撤銷後可能還是 True
    process: LiveProcess | None      # 總調度的；結束了就是 None
    workers: tuple[WorkerRecord, ...]   # 程序還沒確認結束的


@dataclass(frozen=True)
class RegistryView:
    runs: tuple[RunRecord, ...]
    outcomes: Mapping[RequestKey, Outcome]       # 最近一次；created 與 start_lost 不會被後來的蓋掉
    settled_digests: Mapping[RequestKey, str]    # created 與 start_lost 的鍵，永久
    dispatcher_identities: frozenset[tuple[int, int]]
    total_active: int                # 占用中的合計名額：活著的工作，加上所有 start_lost


@dataclass
class _Member:
    """登記過的一個程序。"""

    session_id: str
    snapshot: LaunchSnapshot
    title: str
    config_identity: tuple[int, int] | None = None
    session: Session | None = None   # 只占了位置、還沒建立，或結束後已經交給 bridge 收尾

    def alive(self) -> bool:
        return self.session is not None and self.session.alive()

    def process(self) -> LiveProcess:
        """只能問還活著的。"""
        return LiveProcess(self.session.pid, self.session.created_at, self.config_identity)


@dataclass
class _Run:
    dispatcher: _Member
    workers: list[_Member] = field(default_factory=list)   # 交出收尾之後就移除
    ended_reason: EndedReason | None = None      # 撤銷記號：非 None 之後不會再有新的工作


@dataclass
class _Settled:
    """永久處理過的請求。`outcome` 是 start_lost 或 created，只會從前者換成後者。"""

    outcome: Outcome
    digest: str
    stamp: FileStamp | None
    run_id: str
    session_id: str

    @property
    def is_lost(self) -> bool:
        return self.outcome.code == "start_lost"


@dataclass
class _Launching:
    """一次 launch 的補關依據，由最外層拿著：裡面不論怎麼離開都還看得到。"""

    session_id: str
    reserved: _Settled | None = None     # 有值＝可能開過程序


def _not_connected(session_id: str) -> bool:
    logger.error("調度登記表沒有接上關閉函式，session %s 沒有關閉", session_id)
    return False


def _outcome(result: str, code: str | None, key: RequestKey, attempt_id: str, title: str,
             snap: LaunchSnapshot | None = None) -> Outcome:
    """沒有建立成功的結果。run_id 只填已經存在的：預先配給新總調度的編號不算。"""
    return Outcome(
        attempt_id=attempt_id, outcome=result, code=code,
        role="worker" if key[0] == "proposal" else "dispatcher",
        run_id=key[1] or None, ws=None, session_id=None, title=title,
        project_path=snap.project_path if snap else "", account=snap.account if snap else "")


class DispatchRegistry:
    boot_id: str

    def __init__(self, close_session: Callable[[str], bool] = _not_connected) -> None:
        # 由建立 bridge 的一方接上；這裡反過來匯入它會循環匯入
        self.close_session = close_session
        self._reset()

    def _reset(self) -> None:
        self.boot_id = str(uuid.uuid4())
        self._started_ns = time.time_ns()
        self._is_shutting_down = False

        self._lock = threading.Lock()
        self._attempts: dict[str, tuple[RequestKey, Outcome]] = {}      # 這兩個只管還沒永久處理的
        self._outcomes: dict[RequestKey, Outcome] = {}
        self._settled: dict[RequestKey, _Settled] = {}
        self._ws: dict[tuple[str, str], str] = {}
        self._run_ids: dict[tuple[str, str], str] = {}
        self._inbox_baseline: frozenset[str] | None = None

        self._gate = threading.Lock()
        self._runs: dict[str, _Run] = {}
        self._run_by_dispatcher: dict[str, str] = {}      # 總調度的 session_id → run_id

    # ---- 編號與檔案戳記 ----

    def ws_for(self, run_id: str, proposal_id: str) -> str:
        with self._lock:
            return self._ws.setdefault((run_id, proposal_id), new_id("w", 8))

    def run_id_for(self, kind: Literal["inbox", "manual"], request_id: str) -> str:
        """預先配好的 run_id；created 或 failed 之後換新的，重試才不會撞到上次留下的資料夾。"""
        with self._lock:
            return self._run_ids.setdefault((kind, request_id), new_id())

    def note_inbox(self, names: frozenset[str] | None) -> None:
        """None＝這次沒有拿到完整清單，不能當基準。"""
        with self._lock:
            if self._inbox_baseline is None:
                self._inbox_baseline = names

    def is_new_inbox(self, request_id: str, mtime_ns: int | None) -> bool:
        """能證明是這次啟動之後才出現的才回 True。

        只看「第一次列舉時不在」不夠：還原備份或同步晚到的舊檔案，也是之後才放進來的。
        修改時間可以偽造，所以只拿來提醒，不拿來擋。"""
        with self._lock:
            return (self._inbox_baseline is not None and request_id not in self._inbox_baseline
                    and mtime_ns is not None and mtime_ns >= self._started_ns)

    def _numbers(self, kind: Literal["inbox", "proposal"], run_id: str) -> tuple[dict[tuple[str, str], str], str]:
        """預先配的編號放在哪裡、第一格是什麼。"""
        return (self._run_ids, "inbox") if kind == "inbox" else (self._ws, run_id)

    def numbered(self, kind: Literal["inbox", "proposal"], run_id: str) -> frozenset[str]:
        """這個資料夾裡，已經預先配了編號、還沒處理過的請求。"""
        with self._lock:
            numbers, group = self._numbers(kind, run_id)
            return frozenset(request_id for first, request_id in numbers
                             if first == group and (kind, run_id, request_id) not in self._settled)

    def forget_vanished(self, kind: Literal["inbox", "proposal"], run_id: str, gone: frozenset[str]) -> None:
        """`gone` 是確定檔案已經不見的請求：收回預先配的編號。

        編號是看到請求就配的，不收的話，只看不開也會一直增加。永久紀錄與手動草稿不動。
        收回之後檔案又出現，會配新的編號，等於換一張新卡片。"""
        with self._lock:
            numbers, group = self._numbers(kind, run_id)
            for request_id in gone:
                # 列檔的途中可能剛好開工了。失聯的檔案不在了也還要列出，收回的話它的編號每次都不一樣
                if (kind, run_id, request_id) not in self._settled:
                    numbers.pop((group, request_id), None)

    def settled(self, kind: RequestKind, run_id: str) -> Mapping[str, FileStamp]:
        with self._lock:
            return {key[2]: entry.stamp for key, entry in self._settled.items()
                    if key[:2] == (kind, run_id) and entry.stamp is not None}

    def refresh_stamp(self, key: RequestKey, stamp: FileStamp) -> None:
        with self._lock:
            if key in self._settled:
                self._settled[key].stamp = stamp

    # ---- 開工 ----

    def launch(self, key: RequestKey, attempt_id: str, snap: LaunchSnapshot, title: str,
               digest: str, stamp: FileStamp | None, spawn: Spawn,
               config_identity: tuple[int, int] | None = None) -> Outcome:
        """開一筆。spawn 的錯誤（含中斷）會變成結果，不往外拋。

        只保證到這裡：前後的記帳自己出錯（例如記憶體不足）仍會往外拋，這時以 `settle` 的答案為準；
        可能開過的，永久紀錄已經寫好，該關的也會關。

        同時有好幾個理由不能開時，先說的依序是：sidecar 正在關閉、這個 attempt 已有結果、這一筆
        處理過、這一輪已結束、這一輪額滿、合計額滿。

        `config_identity` 是設定目錄的身分，由呼叫端先取好：這裡握著鎖，不能碰檔案。

        spawn 執行時登記表的鎖還握著：它做多久，`settle`、`reject`、`view` 就等多久。
        """
        launching = _Launching(new_id(length=32))
        try:
            with self._lock:
                outcome, error = self._launch_locked(
                    key, attempt_id, snap, title, digest, stamp, spawn, launching, config_identity)
        finally:
            # 關閉要等程序結束，還會回呼到結束一輪那邊：一定要在兩把鎖之外。建立途中才開始關閉
            # sidecar 的也要關：close_all 可能在它放進 bridge 之前就取完清單，沒有別人會關它
            record = launching.reserved
            if record is not None and (record.is_lost or self._is_shutting_down):
                self._close_leftover(launching.session_id)
        if error is not None:        # 放在最後：記 log 也可能出錯
            self._log_error(outcome.code or outcome.outcome, error)
        return outcome

    def _launch_locked(self, key: RequestKey, attempt_id: str, snap: LaunchSnapshot, title: str,
                       digest: str, stamp: FileStamp | None, spawn: Spawn,
                       launching: _Launching, config_identity: tuple[int, int] | None,
                       ) -> tuple[Outcome, BaseException | None]:
        """回（結果, 要記下的錯誤）。檢查的順序就是優先序。"""
        session_id = launching.session_id

        def result(outcome: str, code: str | None) -> Outcome:
            return _outcome(outcome, code, key, attempt_id, title, snap)

        def refuse(code: str) -> tuple[Outcome, None]:
            return self._remember(key, result("rejected", code)), None

        if self._is_shutting_down:
            return refuse("shutting_down")
        known = self._known_attempt(key, attempt_id, title, snap)
        if known is not None:
            return known, None
        if key in self._settled:
            return refuse("already_handled")
        if snap.role == "worker":
            refusal = self._refuse_worker(snap.run_id)
            if refusal is not None:
                return refuse(refusal)

        is_over = False

        def gate(create: Callable[[], Session]) -> Session:
            with self._gate:
                # 再建一次就是同一筆開兩個程序；spawn 結束後才來的，登記表的鎖已經放開
                if is_over or key in self._settled:
                    raise RuntimeError("gate can only be used once, inside spawn")
                run = self._run_to_join(member)
                if self._is_shutting_down:     # 緊鄰建立才看：查總調度存活的途中也可能開始關閉
                    raise Revoked("shutting_down")
                try:
                    self._enlist(run, member)  # 只占位置：session 還是 None，哪個查詢都不會列出來
                    self._settled[key] = launching.reserved = record   # 保留：之後就當成可能開過
                    member.session = session = create()
                    if run.dispatcher is member:
                        # 不能更早寫：bridge 可能在 create 裡回呼 `end_run_by_session`，查得到就會死結
                        self._run_by_dispatcher[session_id] = snap.run_id
                    record.outcome = created   # 轉正
                except BaseException:
                    self._withdraw(run, member)
                    raise
            return session

        error: BaseException | None = None
        try:
            # 要用到的物件都先建好，拿到程序之後只剩把它們放進去
            record = _Settled(result("failed", "start_lost"), digest, stamp, snap.run_id, session_id)
            created = replace(result("created", None), run_id=snap.run_id, ws=snap.ws,
                              session_id=session_id)
            member = _Member(session_id, snap, title, config_identity)
            spawn(snap, session_id, gate)
        except BaseException as e:   # 中斷也要留下結果，否則 settle 會說「沒有執行過」
            error = e
        with self._gate:             # 正在閘門裡的等它做完，還沒進去的就進不去了
            is_over = True

        if key not in self._settled:
            if isinstance(error, Revoked):
                return refuse(error.code)
            if error is not None:
                return self._remember(key, result("failed", "spawn_failed")), error
            # spawn 寫錯了，沒經過閘門就返回：證明不了沒有程序，一樣當成可能開過
            self._settled[key] = launching.reserved = record
            error = RuntimeError("spawn returned without using the gate")
        self._forget_run_id(key)
        return record.outcome, error

    @staticmethod
    def _log_error(what: str, error: BaseException) -> None:
        # 只記類別與錯誤碼：訊息裡會有路徑。記不下來就算了，不能因此影響已經寫好的結果
        with contextlib.suppress(Exception):
            logger.warning("調度開工：%s：%s errno=%s", what, type(error).__name__,
                           getattr(error, "errno", None))

    def _refuse_worker(self, run_id: str) -> str | None:
        """工作分頁的前置檢查。名額看程序是否還活著，不管所屬的一輪結束了沒。"""
        with self._gate:
            live = self._survey()
            run = self._runs.get(run_id)
            if run is None or run.ended_reason is not None:
                return "run_ended"
            busy = self._occupied(live)
        if busy.count(run_id) >= limits.MAX_PER_RUN:
            return "run_quota"
        if len(busy) >= limits.MAX_TOTAL:
            return "total_quota"
        return None

    def _occupied(self, live: set[str]) -> list[str]:
        """占著名額的每一筆所屬的 run_id。要握著兩把鎖；擋人與面板顯示都用這一份，才不會對不上。

        失聯的永遠占一個。登記到一半才出錯的可能同時在工作名單裡（面板看得到、可以再關），
        是同一個程序，不重複算。"""
        lost = {record.session_id: record.run_id for record in self._settled.values() if record.is_lost}
        workers = [run_id for run_id, run in self._runs.items() for worker in run.workers
                   if worker.session_id in live and worker.session_id not in lost]
        return workers + list(lost.values())

    def _run_to_join(self, member: _Member) -> _Run:
        """這個程序要放進哪一輪；不能建立就拋錯。要握著閘門。

        前置檢查之後情況可能變了，以這一次為準。"""
        snap = member.snapshot
        if snap.role == "worker":
            run = self._runs[snap.run_id]
            self._check_dispatcher(run)
            if run.ended_reason is not None:
                raise Revoked("run_ended")
            return run
        if snap.run_id in self._runs:   # 蓋掉的話，原本那一輪的工作會從登記表消失
            raise RuntimeError("run_id already exists")
        return _Run(member)

    def _enlist(self, run: _Run, member: _Member) -> None:
        """放進名單。要握著閘門。"""
        if run.dispatcher is member:
            self._runs[member.snapshot.run_id] = run
        else:
            run.workers.append(member)

    def _withdraw(self, run: _Run, member: _Member) -> None:
        """沒有登記完就出錯。要在同一次閘門內做，而且不配置記憶體。

        工作不用處理：沒開成的位置沒人看得到，下次 `take_dead_sessions` 會清掉；開成的留著給人關。"""
        if run.dispatcher is not member:
            return
        if member.session is None:
            self._runs.pop(member.snapshot.run_id, None)     # 沒開成，不能留下一個假的一輪
        elif run.ended_reason is None:
            # 失聯的總調度等一下就會被關掉；放開閘門後還能接提案的話，開出來的工作會沒有人帶
            run.ended_reason = "closed"

    def _close_leftover(self, session_id: str) -> None:
        try:
            is_closed = self.close_session(session_id)
        except Exception as e:
            self._log_error("關閉失敗", e)
            return
        if not is_closed:
            with contextlib.suppress(Exception):
                logger.warning("調度開工：session %s 還沒結束", session_id)

    # ---- 結果 ----

    def _remember(self, key: RequestKey, outcome: Outcome) -> Outcome:
        """記下拒絕或可以重試的失敗。要握著登記表的鎖。"""
        self._attempts.setdefault(outcome.attempt_id, (key, outcome))
        self._outcomes[key] = outcome
        if outcome.outcome == "failed":
            self._forget_run_id(key)
        return outcome

    def _forget_run_id(self, key: RequestKey) -> None:
        self._run_ids.pop((key[0], key[2]), None)

    def _find_attempt(self, key: RequestKey, attempt_id: str, title: str = "",
                      snap: LaunchSnapshot | None = None) -> Outcome | None:
        """這個 attempt 對這一筆請求的答案；沒見過回 None。所有查詢都要經過這裡。

        編號是別筆請求的就拒絕：回那一筆的結果，等於說這一筆也開好了。"""
        owner, known = next(
            ((owner, record.outcome) for owner, record in self._settled.items()
             if record.outcome.attempt_id == attempt_id),
            self._attempts.get(attempt_id, (key, None)))
        return known if owner == key else _outcome("rejected", "attempt_cancelled", key, attempt_id, title, snap)

    def _known_attempt(self, key: RequestKey, attempt_id: str, title: str,
                       snap: LaunchSnapshot | None = None) -> Outcome | None:
        """開工或拒絕之前先問：已經有答案的照原本的答案。回答過「沒有執行過」的，晚到的也不能執行。"""
        known = self._find_attempt(key, attempt_id, title, snap)
        if known is not None and known.outcome == "never_ran":
            return _outcome("rejected", "attempt_cancelled", key, attempt_id, title, snap)
        return known

    def reject(self, key: RequestKey, attempt_id: str, title: str, code: str) -> Outcome:
        """開工前就知道不行的（檔案變了、不見了…）也記下來，之後 settle 才答得出來。"""
        with self._lock:
            known = self._known_attempt(key, attempt_id, title)
            if known is not None:
                return known
            return self._remember(key, _outcome("rejected", code, key, attempt_id, title))

    def settle(self, key: RequestKey, attempt_id: str) -> Outcome:
        """這次請求的最後結果；正在執行就等它。沒見過的記成 never_ran，之後才到的不會執行。"""
        with self._lock:
            known = self._find_attempt(key, attempt_id)
            if known is None:
                known = Outcome(attempt_id=attempt_id, outcome="never_ran", code=None, role=None, run_id=None,
                                ws=None, session_id=None, title="", project_path="", account="")
                self._attempts[attempt_id] = key, known
            return known

    # ---- 結束一輪 ----

    def end_run(self, run_id: str) -> bool:
        """返回之後不會再有新的程序；在那之前進了閘門的，返回時已經登記好。"""
        return self.revoke(run_id) is not None

    def revoke(self, run_id: str) -> str | None:
        """同 `end_run`，回總調度的 session_id（接著要關它）；不認得這一輪回 None。

        只拿閘門：不能像 `view()` 那樣等別輪的開工做完。"""
        with self._gate:
            run = self._runs.get(run_id)
            if run is None:
                return None
            self._check_dispatcher(run)
            if run.ended_reason is None:
                run.ended_reason = "closed"
            return run.dispatcher.session_id

    def end_run_by_session(self, session_id: str) -> None:
        # 先查再拿閘門：一般分頁的關閉不必等調度開工。bridge 也可能在閘門內建立的途中就關掉那個
        # session 並回呼到這裡，那時它還沒登記，查不到就返回，不會在同一條執行緒再拿一次閘門
        if self.needs_revoking(session_id):
            self.end_run(self._run_by_dispatcher[session_id])

    def needs_revoking(self, session_id: str) -> bool:
        """是角色還沒撤銷的總調度嗎；撤銷要等閘門。不拿鎖（見檔頭）。"""
        run = self._runs.get(self._run_by_dispatcher.get(session_id, ""))
        return run is not None and run.ended_reason is None

    def shutdown(self) -> None:
        self._is_shutting_down = True

    # ---- 查存活（都要握著閘門）----

    def _check_dispatcher(self, run: _Run) -> bool:
        """總調度還活著嗎；結束了就同時寫下撤銷記號。"""
        is_alive = run.dispatcher.alive()
        if not is_alive and run.ended_reason is None:
            run.ended_reason = "exited"
        return is_alive

    def _survey(self) -> set[str]:
        """查一輪，回還活著的 session_id。同一次回答只查一次，前後才不會互相矛盾。"""
        live = set()
        for run in self._runs.values():
            if self._check_dispatcher(run):
                live.add(run.dispatcher.session_id)
            live.update(w.session_id for w in run.workers if w.alive())
        return live

    # ---- 查詢 ----

    def view(self) -> RegistryView:
        """會等進行中的開工做完：結果與工作名單要對得上，也不能在寫下記號前說總調度已結束。"""
        with self._lock:
            with self._gate:
                live = self._survey()
                runs = tuple(self._describe(run_id, run, live) for run_id, run in self._runs.items())
                total_active = len(self._occupied(live))
            return RegistryView(
                runs=runs,
                # 永久處理過的蓋在上面：後來的拒絕改不了它
                outcomes=self._outcomes | {key: r.outcome for key, r in self._settled.items()},
                settled_digests={key: record.digest for key, record in self._settled.items()},
                dispatcher_identities=frozenset(
                    run.snapshot.project_identity for run in runs if run.alive or run.workers),
                total_active=total_active)

    @staticmethod
    def _describe(run_id: str, run: _Run, live: set[str]) -> RunRecord:
        return RunRecord(
            run_id=run_id, active=run.ended_reason is None, ended_reason=run.ended_reason,
            session_id=run.dispatcher.session_id, title=run.dispatcher.title, snapshot=run.dispatcher.snapshot,
            alive=run.dispatcher.session_id in live,
            process=run.dispatcher.process() if run.dispatcher.session_id in live else None,
            workers=tuple(WorkerRecord(w.snapshot.ws or "", w.session_id, w.title, w.snapshot, w.process())
                          for w in run.workers if w.session_id in live))

    def has_live(self) -> bool:
        """任何總調度或工作的程序還活著；角色已撤銷、還沒關掉的也算。"""
        with self._gate:
            return bool(self._survey())

    def take_dead_sessions(self) -> list[str]:
        """已經結束、還沒請 bridge 收尾的；每個只交出一次，由呼叫端逐一關閉。

        交出後就不再留著 Session。工作整筆移除（結果在永久紀錄裡），總調度留著身分給歷史畫面。"""
        with self._gate:
            live = self._survey()
            dead = [member for run in self._runs.values() for member in (run.dispatcher, *run.workers)
                    if member.session is not None and member.session_id not in live]
            session_ids = [member.session_id for member in dead]
            kept = [(run, [worker for worker in run.workers if worker.session_id in live])
                    for run in self._runs.values()]
            # 清單都備好了才動手：先忘掉、又沒能交出去的話，就再也沒有人會收尾
            for run, workers in kept:
                run.workers = workers
            for member in dead:
                member.session = None
            return session_ids


registry = DispatchRegistry()


def reset_for_tests() -> None:
    """原地換掉內容：別的模組已經匯入這個物件。接好的關閉函式留著，接線只在匯入時做一次。"""
    registry._reset()
