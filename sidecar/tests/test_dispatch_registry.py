"""調度登記表：同一筆只開一次、名額、撤銷與建立的先後。

並行的交錯一律用 Event／Barrier 固定，只有 `test_no_process_appears_after_end_returns` 是隨機的。
「還在等」只能用有限時間證明：等一小段，確認它還沒完成。可能卡住的呼叫都放在另一條執行緒，
程式改壞時會紅在斷言，不會把整個 pytest 卡死。
"""
import gc
import itertools
import random
import threading
import time
import weakref
from dataclasses import replace

import pytest

from fledge_sidecar.dispatch import limits
from fledge_sidecar.dispatch import registry as registry_module
from fledge_sidecar.dispatch.compose import LaunchSnapshot
from fledge_sidecar.dispatch.registry import DispatchRegistry, Revoked
from fledge_sidecar.pty_bridge import PtyBridge, moment

STILL_WAITING = 0.2     # 等這麼久還沒完成，就當它在等
DEADLINE = 5.0
_FAKE_PIDS = itertools.count(9_000_000)      # 比系統會用的都大


def _nothing(*_args) -> None:
    pass


class FakeSession:
    def __init__(self, session_id: str) -> None:
        self.session_id = session_id
        self.is_running = True
        self.pid = next(_FAKE_PIDS)
        self.created_at = moment()
        self.on_alive = _nothing      # 查存活的途中讓別人插進來

    def alive(self) -> bool:
        self.on_alive()
        return self.is_running


class FakeBridge:
    """跟真的 bridge 一樣：程序確認結束才移出；`close_result` 可以假裝關不掉。"""

    def __init__(self, registry: DispatchRegistry) -> None:
        self.registry = registry
        self.sessions: dict[str, FakeSession] = {}
        self.closed: list[str] = []
        self.locks_held_while_closing: list[bool] = []
        self.close_result: bool | Exception = True

    def create(self, session_id: str) -> FakeSession:
        session = FakeSession(session_id)
        self.sessions[session_id] = session
        return session

    def live_ids(self) -> set[str]:
        return set(self.sessions)

    def close_session(self, session_id: str) -> bool:
        self.closed.append(session_id)
        self.locks_held_while_closing.append(
            self.registry._lock.locked() or self.registry._gate.locked())
        if isinstance(self.close_result, Exception):
            raise self.close_result
        if self.close_result and session_id in self.sessions:
            self.sessions.pop(session_id).is_running = False
        return self.close_result

    def close_all(self) -> None:
        for session_id in list(self.sessions):
            self.close_session(session_id)


class Background:
    """在另一條執行緒跑一個呼叫。"""

    def __init__(self, call) -> None:
        self.done = threading.Event()
        self._result = self._error = None

        def run() -> None:
            try:
                self._result = call()
            except BaseException as e:
                self._error = e
            self.done.set()

        threading.Thread(target=run, daemon=True).start()

    def is_waiting(self) -> bool:
        return not self.done.wait(STILL_WAITING)

    def result(self, timeout: float = DEADLINE):
        assert self.done.wait(timeout), "這個呼叫沒有在時限內完成"
        if self._error is not None:
            raise self._error
        return self._result


class Rig:
    def __init__(self) -> None:
        self.registry = DispatchRegistry()
        self.bridge = FakeBridge(self.registry)
        self.registry.close_session = self.bridge.close_session
        self.spawned: list[str] = []     # spawn 被呼叫的次數
        self.created: list[str] = []     # 真的開出來的程序
        self._ids = itertools.count(1)

    def fresh(self, prefix: str) -> str:
        return f"auto-{prefix}{next(self._ids)}"     # 不會撞到測試自己寫死的編號

    def spawn(self, *, before_gate=_nothing, before_fork=_nothing, after_insert=_nothing,
              after_gate=_nothing):
        def run(_snap, session_id, gate):
            self.spawned.append(session_id)
            before_gate()

            def create():
                before_fork()
                self.created.append(session_id)
                session = self.bridge.create(session_id)
                after_insert()
                return session

            session = gate(create)
            after_gate()
            return session
        return run

    def snap(self, role: str, run_id: str, ws: str | None = None) -> LaunchSnapshot:
        return LaunchSnapshot(
            role=role, run_id=run_id, ws=ws, project_path=f"/projects/{role}",
            project_identity=(1, 10 if role == "dispatcher" else 20), account="main",
            config_dir="/config/main", session_name="n", preamble="前言", brief="內容")

    def open_run(self, *, spawn=None, request_id: str | None = None, identity=(1, 10)):
        """開一個總調度，回它的結果。"""
        request_id = request_id or self.fresh("i")
        run_id = self.registry.run_id_for("inbox", request_id)
        snap = replace(self.snap("dispatcher", run_id), project_identity=identity)
        return self.registry.launch(("inbox", "", request_id), self.fresh("a"), snap, "總調度",
                                    "digest", (1, 2, 3, 4), spawn or self.spawn())

    def launch(self, run_id: str, proposal_id: str | None = None, *, attempt_id: str | None = None,
               spawn=None, digest: str = "digest"):
        proposal_id = proposal_id or self.fresh("p")
        ws = self.registry.ws_for(run_id, proposal_id)
        return self.registry.launch(
            ("proposal", run_id, proposal_id), attempt_id or self.fresh("a"),
            self.snap("worker", run_id, ws), f"標題 {proposal_id}", digest, (5, 6, 7, 8),
            spawn or self.spawn())

    def exit(self, outcome) -> None:
        """程序自己結束，沒有通知任何人。"""
        self.bridge.sessions[outcome.session_id].is_running = False

    def shut_down(self) -> None:
        """關閉不能等任何鎖。放在另一條執行緒：呼叫的地方常常正握著閘門，改壞時會卡死。"""
        Background(self.registry.shutdown).result()

    def run_record(self, run_id: str):
        return next(r for r in self.registry.view().runs if r.run_id == run_id)

    def worker_ids(self, run_id: str) -> list[str]:
        return [w.session_id for w in self.run_record(run_id).workers]


@pytest.fixture
def rig() -> Rig:
    return Rig()


def _meet(barrier: threading.Barrier) -> None:
    """等其他人到齊；有鎖的話別人進不來，等一下就自己走。"""
    try:
        barrier.wait(timeout=STILL_WAITING)
    except threading.BrokenBarrierError:
        pass


def _answer(outcome) -> tuple[str, str | None]:
    return outcome.outcome, outcome.code


# ---- 同一筆只開一次 ----

def test_two_threads_same_proposal_spawn_once(rig):
    run_id = rig.open_run().run_id
    start, inside = threading.Barrier(2), threading.Barrier(2)
    spawn = rig.spawn(before_gate=lambda: _meet(inside))

    def press(attempt_id: str):
        start.wait(DEADLINE)
        return rig.launch(run_id, "p1", attempt_id=attempt_id, spawn=spawn)

    presses = [Background(lambda a=a: press(a)) for a in ("first", "second")]
    answers = sorted(_answer(p.result()) for p in presses)

    assert answers == [("created", None), ("rejected", "already_handled")]
    assert len(rig.spawned) == 2      # 總調度一次、工作一次
    assert len(rig.worker_ids(run_id)) == 1


def test_same_attempt_returns_original_result(rig):
    run_id = rig.open_run().run_id
    first = rig.launch(run_id, "p1", attempt_id="same")

    assert rig.launch(run_id, "p1", attempt_id="same") == first
    assert rig.registry.settle(("proposal", run_id, "p1"), "same") == first
    assert len(rig.spawned) == 2


def test_created_is_permanent_after_exit(rig):
    run_id = rig.open_run().run_id
    rig.exit(rig.launch(run_id, "p1"))

    assert _answer(rig.launch(run_id, "p1")) == ("rejected", "already_handled")
    assert rig.worker_ids(run_id) == []
    assert rig.registry.view().outcomes["proposal", run_id, "p1"].outcome == "created"


def test_id_cannot_be_reused_in_same_boot(rig):
    run_id = rig.open_run(request_id="i-same").run_id
    rig.launch(run_id, "p1", digest="old")

    assert _answer(rig.launch(run_id, "p1", digest="new")) == ("rejected", "already_handled")
    assert _answer(rig.open_run(request_id="i-same")) == ("rejected", "already_handled")
    assert len(rig.spawned) == 2
    assert rig.registry.view().settled_digests["proposal", run_id, "p1"] == "old"


def test_existing_run_is_never_replaced(rig):
    """編號重複時蓋掉原本那一輪，它的工作就從登記表消失：名額放掉、面板也找不到。"""
    first = rig.open_run()
    worker = rig.launch(first.run_id)

    second = rig.registry.launch(("inbox", "", "other"), "a1", rig.snap("dispatcher", first.run_id),
                                 "總調度", "digest", None, rig.spawn())

    assert _answer(second) == ("failed", "spawn_failed")
    assert rig.created == [first.session_id, worker.session_id]
    run = rig.run_record(first.run_id)
    assert (run.active, run.session_id) == (True, first.session_id)
    assert [w.session_id for w in run.workers] == [worker.session_id]
    # 換了新編號就開得起來
    assert rig.open_run(request_id="other").outcome == "created"


# ---- 名額 ----

def test_many_threads_never_exceed_quota(rig):
    run_id = rig.open_run().run_id
    start, inside = threading.Barrier(8), threading.Barrier(8)
    spawn = rig.spawn(before_gate=lambda: _meet(inside))

    def press(proposal_id: str):
        start.wait(DEADLINE)
        return rig.launch(run_id, proposal_id, spawn=spawn)

    presses = [Background(lambda n=n: press(f"p{n}")) for n in range(8)]
    answers = [_answer(p.result()) for p in presses]

    assert answers.count(("created", None)) == limits.MAX_PER_RUN == 3
    assert answers.count(("rejected", "run_quota")) == 5
    assert len(rig.worker_ids(run_id)) == 3


def test_total_quota_counts_workers_of_ended_runs(rig):
    for _ in range(2):
        run_id = rig.open_run().run_id
        for _ in range(limits.MAX_PER_RUN):
            assert rig.launch(run_id).outcome == "created"
        assert rig.registry.end_run(run_id) is True

    third = rig.open_run()      # 名額只管工作分頁，總調度照樣開得起來

    assert third.outcome == "created"
    assert _answer(rig.launch(third.run_id)) == ("rejected", "total_quota")


def test_run_quota_is_reported_before_total_quota(rig):
    """兩個同時滿時先說這一輪滿了：等這一輪的工作結束就能再開，跟別輪無關。"""
    first, second = rig.open_run().run_id, rig.open_run().run_id
    for run_id in (first, second):
        assert [rig.launch(run_id).outcome for _ in range(limits.MAX_PER_RUN)] == ["created"] * 3
    assert rig.registry.view().total_active == limits.MAX_TOTAL

    assert _answer(rig.launch(first)) == ("rejected", "run_quota")


def test_quota_released_only_when_dead(rig):
    run_id = rig.open_run().run_id
    workers = [rig.launch(run_id) for _ in range(limits.MAX_PER_RUN)]

    # 關不掉，而且 bridge 已經沒有它：程序還活著就仍占名額
    rig.bridge.close_result = False
    assert rig.bridge.close_session(workers[0].session_id) is False
    leftover = rig.bridge.sessions.pop(workers[0].session_id)
    assert _answer(rig.launch(run_id)) == ("rejected", "run_quota")

    leftover.is_running = False      # 沒有通知任何人
    assert rig.launch(run_id).outcome == "created"
    assert _answer(rig.launch(run_id)) == ("rejected", "run_quota")


def test_total_active_matches_what_quota_counts(rig):
    """面板顯示的占用數就是擋人的那個數：活著的工作，加上所有失聯的（含總調度的）。"""
    def total() -> int:
        return rig.registry.view().total_active

    first, second = rig.open_run().run_id, rig.open_run().run_id
    assert total() == 0                                       # 總調度本身不占名額
    workers = [rig.launch(first) for _ in range(3)]
    assert total() == 3
    rig.launch(second, spawn=rig.spawn(after_insert=_fail))   # 失聯的工作
    assert total() == 4
    rig.open_run(spawn=rig.spawn(after_insert=_fail))         # 失聯的總調度
    assert total() == 5
    rig.registry.end_run(first)                               # 結束一輪不釋放
    assert total() == 5

    assert rig.launch(second).outcome == "created"
    assert total() == limits.MAX_TOTAL == 6
    assert _answer(rig.launch(second)) == ("rejected", "total_quota")
    rig.exit(workers[0])
    assert total() == 5
    assert rig.launch(second).outcome == "created"


# ---- 開工失敗 ----

def _fail(*_args) -> None:
    raise OSError("失敗")


def test_error_before_gate_allows_new_attempt(rig):
    run_id = rig.open_run().run_id
    first = rig.launch(run_id, "p1", attempt_id="a-old", spawn=rig.spawn(before_gate=_fail))
    again = rig.launch(run_id, "p1", attempt_id="a-old")

    assert _answer(first) == ("failed", "spawn_failed")
    assert again == first
    assert len(rig.spawned) == 2
    assert rig.bridge.closed == []
    assert rig.launch(run_id, "p1").outcome == "created"


class _LeavingFails:
    """放開之後才拋錯一次的閘門。"""

    def __init__(self, lock) -> None:
        self.lock, self.is_armed = lock, False

    def __enter__(self):
        return self.lock.__enter__()

    def __exit__(self, *exc):
        self.lock.__exit__(*exc)
        if self.is_armed:
            self.is_armed = False
            raise OSError("離開閘門時失敗")

    def locked(self) -> bool:
        return self.lock.locked()


@pytest.mark.parametrize(
    "where", ["create_raises_before_fork", "create_raises_without_handle", "after_record", "leaving_gate"])
def test_any_error_after_gate_is_final(rig, where):
    run_id = rig.open_run().run_id
    if where == "create_raises_before_fork":
        spawn = rig.spawn(before_fork=_fail)
    elif where == "create_raises_without_handle":
        def lose_it():
            rig.bridge.sessions.popitem()     # 程序開過，但沒有人拿著它
            raise OSError("拿不到控制物件")
        spawn = rig.spawn(after_insert=lose_it)
    elif where == "after_record":
        spawn = rig.spawn(after_gate=_fail)
    else:
        gate = rig.registry._gate = _LeavingFails(rig.registry._gate)
        spawn = rig.spawn(before_fork=lambda: setattr(gate, "is_armed", True))

    outcome = rig.launch(run_id, "p1", spawn=spawn)

    if where.startswith("create_raises"):
        assert _answer(outcome) == ("failed", "start_lost")
        assert rig.worker_ids(run_id) == []
        assert [rig.launch(run_id).outcome for _ in range(3)] == ["created", "created", "rejected"]
        rig.registry.end_run(run_id)          # 結束這一輪也不釋放
        second, third = rig.open_run().run_id, rig.open_run().run_id
        assert [rig.launch(second).outcome for _ in range(3)] == ["created"] * 3
        assert _answer(rig.launch(third)) == ("rejected", "total_quota")
        spawned = 9                           # 3 個總調度、這一筆、另外 5 個工作
    else:
        assert _answer(outcome) == ("created", None)
        assert rig.worker_ids(run_id) == [outcome.session_id]
        assert rig.bridge.closed == []
        assert rig.bridge.close_session(outcome.session_id) is True
        assert rig.worker_ids(run_id) == []
        spawned = 2
    assert _answer(rig.launch(run_id, "p1")) == ("rejected", "already_handled")
    assert len(rig.spawned) == spawned


@pytest.mark.parametrize("close_result", [True, False, OSError("關閉失敗")])
def test_start_lost_closes_leftover_bridge_session(rig, close_result):
    run_id = rig.open_run().run_id
    rig.bridge.close_result = close_result

    outcome = rig.launch(run_id, "p1", spawn=rig.spawn(after_insert=_fail))

    assert _answer(outcome) == ("failed", "start_lost")     # 關不掉也不改變結果
    assert rig.bridge.closed == [rig.spawned[-1]]           # 恰好一次
    assert rig.bridge.locks_held_while_closing == [False]
    assert (rig.spawned[-1] in rig.bridge.sessions) is (close_result is not True)


def test_lost_dispatcher_takes_total_quota_only(rig):
    """失聯的總調度可能也還在跑，照樣占合計名額；它沒有自己的一輪，不影響別輪的上限。"""
    lost = rig.open_run(request_id="i1", spawn=rig.spawn(after_insert=_fail))
    assert _answer(lost) == ("failed", "start_lost")
    assert _answer(rig.open_run(request_id="i1")) == ("rejected", "already_handled")

    first, second = rig.open_run().run_id, rig.open_run().run_id
    assert [rig.launch(first).outcome for _ in range(3)] == ["created"] * 3
    assert [rig.launch(second).outcome for _ in range(2)] == ["created"] * 2
    assert _answer(rig.launch(second)) == ("rejected", "total_quota")


class _Interrupt(BaseException):
    """不用 KeyboardInterrupt：沒接住時 pytest 會整個停掉，看起來像沒有失敗。"""


class _FailsOnce(dict):
    """第一次寫入時記憶體不足；寫不進去的字典維持原狀。"""

    has_failed = False

    def __setitem__(self, key, value) -> None:
        if not self.has_failed:
            self.has_failed = True
            raise MemoryError
        super().__setitem__(key, value)


class _FullList(list):
    def append(self, _item) -> None:
        raise MemoryError


def _fail_promotion_once(monkeypatch) -> None:
    """讓「轉成已建立」那一個動作失敗一次。"""
    record, has_failed = registry_module._Settled, []

    def set_once(self, name, value):
        if name == "outcome" and hasattr(self, "outcome") and not has_failed:
            has_failed.append(True)
            raise MemoryError
        object.__setattr__(self, name, value)

    monkeypatch.setattr(record, "__setattr__", set_once)


def _raise_memory_error(*_args, **_kwargs):
    raise MemoryError


@pytest.mark.parametrize("role", ["dispatcher", "worker"])
@pytest.mark.parametrize("step", ["prepare_member", "prepare_record", "enlist", "reserve"])
def test_error_before_create_leaves_nothing(rig, monkeypatch, step, role):
    """還沒呼叫 create 就出錯：沒有程序、不占名額、不留下假的一輪，換一個 attempt 就能再開。"""
    registry, run_id = rig.registry, rig.open_run().run_id

    def start():
        return rig.open_run(request_id="i1") if role == "dispatcher" else rig.launch(run_id, "p1")

    with monkeypatch.context() as patch:
        if step == "prepare_member":
            patch.setattr(registry_module, "_Member", _raise_memory_error)
        elif step == "prepare_record":
            patch.setattr(registry_module, "_Settled", _raise_memory_error)
        elif step == "reserve":
            registry._settled = _FailsOnce(registry._settled)
        elif role == "dispatcher":
            registry._runs = _FailsOnce(registry._runs)
        else:
            registry._runs[run_id].workers = _FullList()
        outcome = start()
    registry._runs[run_id].workers = list(registry._runs[run_id].workers)

    assert _answer(outcome) == ("failed", "spawn_failed")
    key = ("inbox", "", "i1") if role == "dispatcher" else ("proposal", run_id, "p1")
    assert registry.settle(key, outcome.attempt_id) == outcome
    assert len(rig.created) == 1                    # 只有原本的總調度
    assert rig.bridge.closed == []
    assert registry.view().total_active == 0
    assert [run.run_id for run in registry.view().runs] == [run_id]
    assert start().outcome == "created"


@pytest.mark.parametrize("close_result", [True, False])
def test_error_while_recording_worker_is_final(rig, monkeypatch, close_result):
    """程序開出來之後登記出錯：不開第二次、不說沒開過、只占一個名額，這一輪不受影響。"""
    run_id = rig.open_run().run_id
    rig.bridge.close_result = close_result
    _fail_promotion_once(monkeypatch)

    outcome = rig.launch(run_id, "p1", attempt_id="a1")

    assert _answer(outcome) == ("failed", "start_lost")
    assert rig.registry.settle(("proposal", run_id, "p1"), "a1") == outcome
    assert rig.bridge.closed == [rig.created[-1]]
    assert rig.registry.view().total_active == 1
    # 關不掉的，面板看得到，可以再關
    assert rig.worker_ids(run_id) == ([] if close_result else [rig.created[-1]])
    assert rig.run_record(run_id).active is True
    rig.registry.reject(("proposal", run_id, "p1"), rig.fresh("a"), "標題", "stale")
    assert _answer(rig.launch(run_id, "p1")) == ("rejected", "already_handled")
    assert len(rig.created) == 2
    answers = [_answer(rig.launch(run_id)) for _ in range(3)]
    assert answers == [("created", None), ("created", None), ("rejected", "run_quota")]


def _break_dispatcher(registry, monkeypatch, step: str) -> None:
    if step == "index":
        registry._run_by_dispatcher = _FailsOnce()
    else:
        _fail_promotion_once(monkeypatch)


@pytest.mark.parametrize("step", ["index", "promote"])
def test_error_while_recording_dispatcher_is_final(rig, monkeypatch, step):
    _break_dispatcher(rig.registry, monkeypatch, step)
    rig.bridge.close_result = False

    outcome = rig.open_run(request_id="i1")

    assert _answer(outcome) == ("failed", "start_lost")
    assert rig.registry.settle(("inbox", "", "i1"), outcome.attempt_id) == outcome
    assert rig.bridge.closed == rig.created
    assert _answer(rig.open_run(request_id="i1")) == ("rejected", "already_handled")
    assert len(rig.created) == 1

    # 沒有角色，不能再接提案；程序關不掉，所以看得到、可以再關
    run, = rig.registry.view().runs
    assert (run.active, run.alive, run.ended_reason) == (False, True, "closed")
    assert _answer(rig.launch(run.run_id)) == ("rejected", "run_ended")
    assert rig.registry.revoke(run.run_id) == rig.created[0]
    assert rig.registry.has_live() is True
    assert rig.registry.view().total_active == 1
    rig.bridge.close_result = True
    rig.bridge.close_session(rig.created[0])
    assert rig.registry.take_dead_sessions() == rig.created


@pytest.mark.parametrize("role", ["dispatcher", "worker"])
def test_failed_create_leaves_no_trace_in_the_list(rig, role):
    """名單上的位置在建立之前就占好；沒開成的話，哪個查詢都不該看到它。"""
    first = rig.open_run()
    registry, spawn = rig.registry, rig.spawn(before_fork=_fail)
    lost = rig.open_run(spawn=spawn) if role == "dispatcher" else rig.launch(first.run_id, spawn=spawn)

    assert _answer(lost) == ("failed", "start_lost")
    seen = registry.view()
    assert [run.run_id for run in seen.runs] == [first.run_id]
    assert seen.runs[0].workers == ()
    assert seen.total_active == 1                       # 失聯的那一份，不是名單上的
    rig.exit(first)
    assert registry.has_live() is False
    assert registry.take_dead_sessions() == [first.session_id]
    assert registry._runs[first.run_id].workers == []   # 占著的位置也清掉了


def test_view_during_create_never_shows_the_reserved_place(rig):
    first = rig.open_run()
    reached, go = threading.Event(), threading.Event()

    def hold():
        reached.set()
        go.wait(DEADLINE)

    launching = Background(lambda: rig.open_run(spawn=rig.spawn(before_fork=hold)))
    assert reached.wait(DEADLINE)
    readers = [Background(call) for call in (rig.registry.view, rig.registry.take_dead_sessions)]
    assert all(reader.is_waiting() for reader in readers)
    go.set()

    second = launching.result()
    assert [run.active for run in readers[0].result().runs] == [True, True]
    assert readers[1].result() == []
    assert rig.registry.revoke(second.run_id) == second.session_id
    assert first.outcome == second.outcome == "created"


@pytest.mark.parametrize("where", ["create", "promote"])
def test_leftover_is_closed_even_if_bookkeeping_fails(rig, monkeypatch, where):
    """永久紀錄寫好之後，換編號之類的收尾再出錯，也不能漏掉補關。"""
    run_id = rig.open_run().run_id
    if where == "promote":
        _fail_promotion_once(monkeypatch)
    spawn = rig.spawn(after_insert=_fail) if where == "create" else rig.spawn()
    with monkeypatch.context() as patch:
        patch.setattr(rig.registry, "_forget_run_id", _raise_memory_error)
        launching = Background(lambda: rig.launch(run_id, "p1", attempt_id="a1", spawn=spawn))
        assert launching.done.wait(DEADLINE)

    assert rig.bridge.closed == [rig.created[-1]]
    assert rig.bridge.locks_held_while_closing == [False]
    assert _answer(rig.registry.settle(("proposal", run_id, "p1"), "a1")) == ("failed", "start_lost")
    assert _answer(rig.launch(run_id, "p1")) == ("rejected", "already_handled")


def test_revoked_raised_inside_create_is_not_retryable(rig):
    """只有閘門自己的檢查算「沒開過」；create 裡拋出同一種例外時，程序可能已經開了。"""
    def revoke():
        raise Revoked("run_ended")

    run_id = rig.open_run().run_id
    outcome = rig.launch(run_id, "p1", spawn=rig.spawn(after_insert=revoke))

    assert _answer(outcome) == ("failed", "start_lost")
    assert rig.bridge.closed == [rig.created[-1]]
    assert _answer(rig.launch(run_id, "p1")) == ("rejected", "already_handled")


def test_broken_log_after_failed_close_changes_nothing(rig, monkeypatch):
    run_id = rig.open_run().run_id
    rig.bridge.close_result = False
    monkeypatch.setattr(registry_module.logger, "warning", _raise_memory_error)

    launching = Background(
        lambda: rig.launch(run_id, "p1", attempt_id="a1", spawn=rig.spawn(after_insert=_fail)))
    assert launching.done.wait(DEADLINE)

    assert _answer(rig.registry.settle(("proposal", run_id, "p1"), "a1")) == ("failed", "start_lost")
    assert rig.bridge.closed == [rig.created[-1]]
    assert launching._error is None


@pytest.mark.parametrize("where", ["before_gate", "after_insert", "after_gate"])
def test_broken_log_changes_nothing(rig, monkeypatch, where):
    """記 log 在最後：它自己出錯時結果已經寫好，該關的也關了。"""
    run_id = rig.open_run().run_id
    monkeypatch.setattr(registry_module.logger, "warning", _raise_memory_error)

    launching = Background(
        lambda: rig.launch(run_id, "p1", attempt_id="a1", spawn=rig.spawn(**{where: _fail})))
    assert launching.done.wait(DEADLINE)

    expected = {"before_gate": ("failed", "spawn_failed"), "after_insert": ("failed", "start_lost"),
                "after_gate": ("created", None)}[where]
    assert _answer(rig.registry.settle(("proposal", run_id, "p1"), "a1")) == expected
    assert rig.bridge.closed == (rig.created[-1:] if where == "after_insert" else [])
    assert launching.result() == rig.registry.settle(("proposal", run_id, "p1"), "a1")


def test_interrupt_after_fork_still_leaves_a_result(rig):
    """中斷也要留下結果：沒有紀錄的話，settle 會說「沒有執行過」，而程序可能存在。"""
    def interrupt():
        raise _Interrupt

    run_id = rig.open_run().run_id
    launching = Background(
        lambda: rig.launch(run_id, "p1", attempt_id="a1", spawn=rig.spawn(after_insert=interrupt)))
    assert launching.done.wait(DEADLINE)

    assert _answer(rig.registry.settle(("proposal", run_id, "p1"), "a1")) == ("failed", "start_lost")
    assert _answer(rig.launch(run_id, "p1")) == ("rejected", "already_handled")
    assert launching.result() == rig.registry.settle(("proposal", run_id, "p1"), "a1")


def _fail_with_path(*_args) -> None:
    raise FileNotFoundError(2, "找不到", "/secret/project")


@pytest.mark.parametrize("where", ["before_gate", "after_insert", "after_gate", "closing"])
def test_log_never_contains_error_message(rig, caplog, where):
    """錯誤訊息裡會有專案路徑，只能記類別與錯誤碼。"""
    run_id = rig.open_run().run_id
    if where == "closing":
        rig.bridge.close_result = FileNotFoundError(2, "找不到", "/secret/project")
        spawn = rig.spawn(before_fork=rig.shut_down)
    else:
        spawn = rig.spawn(**{where: _fail_with_path})

    rig.launch(run_id, spawn=spawn)

    assert "FileNotFoundError errno=2" in caplog.text      # 真的記了，不是因為沒有 log 才沒有路徑
    assert "/secret" not in caplog.text


def test_launch_waits_for_gate_used_by_another_thread(rig):
    """spawn 先返回、閘門還被它開的執行緒用著：要等登記完才判定，不能說成失聯。"""
    reached, go = threading.Event(), threading.Event()

    def hand_over(_snap, session_id, gate):
        def create():
            reached.set()
            go.wait(DEADLINE)
            return rig.bridge.create(session_id)

        Background(lambda: gate(create))
        assert reached.wait(DEADLINE)

    run_id = rig.open_run().run_id
    launching = Background(lambda: rig.launch(run_id, spawn=hand_over))
    assert reached.wait(DEADLINE)
    assert launching.is_waiting()
    go.set()

    outcome = launching.result()
    assert outcome.outcome == "created"
    assert rig.worker_ids(run_id) == [outcome.session_id]
    assert rig.bridge.closed == []


def test_gate_cannot_be_used_twice(rig):
    def greedy(_snap, session_id, gate):
        gate(lambda: rig.bridge.create(session_id))
        return gate(lambda: rig.created.append("第二個程序"))

    run_id = rig.open_run().run_id
    outcome = rig.launch(run_id, spawn=greedy)

    assert outcome.outcome == "created"
    assert "第二個程序" not in rig.created


@pytest.mark.parametrize("is_failing", [True, False])
def test_gate_is_useless_after_spawn_returns(rig, is_failing):
    """留到之後才用的話，登記表的鎖已經放開：會多開一個程序，還會蓋掉已經給出去的結果。"""
    kept = []

    def keep_it(_snap, _session_id, gate):
        kept.append(gate)
        if is_failing:
            raise OSError("失敗")

    run_id = rig.open_run().run_id
    outcome = rig.launch(run_id, "p1", attempt_id="a1", spawn=keep_it)
    late = Background(lambda: kept[0](lambda: rig.created.append("晚到的程序")))

    assert late.done.wait(DEADLINE)
    assert "晚到的程序" not in rig.created
    assert rig.registry.settle(("proposal", run_id, "p1"), "a1") == outcome
    assert rig.worker_ids(run_id) == []


def test_spawn_that_skips_gate_is_not_retryable(rig):
    """沒有拋錯也沒有登記：證明不了沒有程序，不能當成可以重試的失敗。"""
    run_id = rig.open_run().run_id

    outcome = rig.launch(run_id, "p1", spawn=lambda _snap, session_id, _gate: rig.bridge.create(session_id))

    assert _answer(outcome) == ("failed", "start_lost")
    assert len(rig.bridge.closed) == 1
    assert _answer(rig.launch(run_id, "p1")) == ("rejected", "already_handled")


# ---- 結清與拒絕 ----

def test_settle_unknown_attempt_fences_late_launch(rig):
    run_id = rig.open_run().run_id

    assert _answer(rig.registry.settle(("proposal", run_id, "p1"), "late")) == ("never_ran", None)
    assert _answer(rig.launch(run_id, "p1", attempt_id="late")) == ("rejected", "attempt_cancelled")
    late_reject = rig.registry.reject(("proposal", run_id, "p1"), "late", "標題", "stale")
    assert _answer(late_reject) == ("rejected", "attempt_cancelled")
    assert _answer(rig.registry.settle(("proposal", run_id, "p1"), "late")) == ("never_ran", None)
    assert len(rig.spawned) == 1
    assert rig.launch(run_id, "p1").outcome == "created"


def test_settle_waits_for_running_launch(rig):
    run_id = rig.open_run().run_id
    reached, go = threading.Event(), threading.Event()

    def hold():
        reached.set()
        go.wait(DEADLINE)

    launching = Background(
        lambda: rig.launch(run_id, "p1", attempt_id="a1", spawn=rig.spawn(before_gate=hold)))
    assert reached.wait(DEADLINE)
    settling = Background(lambda: rig.registry.settle(("proposal", run_id, "p1"), "a1"))
    assert settling.is_waiting()
    go.set()

    assert _answer(settling.result()) == ("created", None)
    assert settling.result() == launching.result()


def test_reject_is_remembered_but_not_final(rig):
    run_id = rig.open_run().run_id
    key = ("proposal", run_id, "p1")

    rejected = rig.registry.reject(key, "a1", "標題", "stale")
    assert _answer(rejected) == ("rejected", "stale")
    assert rig.registry.settle(("proposal", run_id, "p1"), "a1") == rejected
    assert rig.registry.view().outcomes[key] == rejected
    assert rig.registry.view().settled_digests.get(key) is None

    created = rig.launch(run_id, "p1", attempt_id="a2")
    assert created.outcome == "created"
    assert _answer(rig.registry.reject(key, "a3", "標題", "gone")) == ("rejected", "gone")
    assert rig.registry.view().outcomes[key] == created
    assert rig.registry.reject(key, "a2", "標題", "gone") == created     # 結清過的不會改口


@pytest.mark.parametrize("settled_as", ["created", "start_lost"])
def test_later_rejection_never_unsettles(rig, settled_as):
    run_id = rig.open_run().run_id
    spawn = rig.spawn(after_insert=_fail) if settled_as == "start_lost" else rig.spawn()
    first = rig.launch(run_id, "p1", spawn=spawn)
    key = ("proposal", run_id, "p1")

    rig.registry.reject(key, rig.fresh("a"), "標題", "stale")

    assert _answer(rig.launch(run_id, "p1")) == ("rejected", "already_handled")
    assert rig.registry.view().outcomes[key] == first
    assert rig.registry.view().settled_digests[key] == "digest"
    # 同一個 attempt 再收到拒絕也不改口
    assert rig.registry.reject(key, first.attempt_id, "標題", "stale") == first
    answers = [_answer(rig.launch(run_id)) for _ in range(3)]
    assert answers == [("created", None), ("created", None), ("rejected", "run_quota")]


# ---- 結束一輪與建立的先後 ----

def test_end_run_before_gate_spawns_nothing(rig):
    run_id = rig.open_run().run_id
    reached, go = threading.Event(), threading.Event()

    def hold():
        reached.set()
        go.wait(DEADLINE)

    launching = Background(lambda: rig.launch(run_id, spawn=rig.spawn(before_gate=hold)))
    assert reached.wait(DEADLINE)
    assert Background(lambda: rig.registry.end_run(run_id)).result(0.1) is True
    go.set()

    assert _answer(launching.result()) == ("rejected", "run_ended")
    assert len(rig.created) == 1      # 只有總調度
    assert rig.run_record(run_id).ended_reason == "closed"


def test_end_run_does_not_wait_for_other_checks(rig):
    first, second = rig.open_run().run_id, rig.open_run().run_id
    reached, go = threading.Event(), threading.Event()

    def hold():
        reached.set()
        go.wait(DEADLINE)

    launching = Background(lambda: rig.launch(first, spawn=rig.spawn(before_gate=hold)))
    assert reached.wait(DEADLINE)
    assert Background(lambda: rig.registry.end_run(second)).result(0.1) is True
    go.set()

    assert launching.result().outcome == "created"
    assert rig.run_record(second).active is False


def test_revoke_tells_which_session_to_close(rig):
    """結束一輪之後要去關程序：不能被另一輪開工前的準備拖住，程序已經結束的也回得出來。"""
    first, second = rig.open_run().run_id, rig.open_run()
    reached, go = threading.Event(), threading.Event()

    def hold():
        reached.set()
        go.wait(DEADLINE)

    launching = Background(lambda: rig.launch(first, spawn=rig.spawn(before_gate=hold)))
    assert reached.wait(DEADLINE)
    assert Background(lambda: rig.registry.revoke(second.run_id)).result(0.1) == second.session_id
    go.set()
    launching.result()

    rig.exit(second)
    assert rig.registry.revoke(second.run_id) == second.session_id
    assert rig.registry.revoke("nosuchrun") is None


def test_revoked_dispatcher_is_closed_without_waiting_for_the_gate(rig):
    """撤銷過的不必再等別人的開工；還沒撤銷的一定要等，不然會說結束了卻又開出新的。"""
    registry, active, revoked = rig.registry, rig.open_run(), rig.open_run()
    worker = rig.launch(active.run_id)
    assert [registry.needs_revoking(o.session_id) for o in (active, revoked, worker)] == [True, True, False]
    registry.end_run(revoked.run_id)
    assert [registry.needs_revoking(o.session_id) for o in (active, revoked, worker)] == [True, False, False]
    assert registry.needs_revoking("nosuchsession") is False
    with registry._gate:
        for done in (revoked, worker):
            Background(lambda done=done: registry.end_run_by_session(done.session_id)).result(1)
        assert Background(lambda: registry.needs_revoking(active.session_id)).result(1) is True
        waiting = Background(lambda: registry.end_run_by_session(active.session_id))
        assert waiting.is_waiting()
    waiting.result()
    assert registry.needs_revoking(active.session_id) is False


@pytest.mark.parametrize("stop_at", ["before_fork", "after_insert"])
def test_end_run_during_gate_waits_and_keeps_worker(rig, stop_at):
    _check_end_run_waits(rig, stop_at)


def test_end_run_between_bridge_insert_and_record(rig):
    session_id = _check_end_run_waits(rig, "after_insert")
    assert session_id in rig.bridge.live_ids()


def _check_end_run_waits(rig, stop_at: str) -> str:
    dispatcher = rig.open_run()
    run_id = dispatcher.run_id
    reached, go, left_gate, finish = (threading.Event() for _ in range(4))

    def hold():
        reached.set()
        go.wait(DEADLINE)

    def linger():
        left_gate.set()
        finish.wait(DEADLINE)

    spawn = rig.spawn(**{stop_at: hold}, after_gate=linger)
    launching = Background(lambda: rig.launch(run_id, spawn=spawn))
    assert reached.wait(DEADLINE)
    assert (len(rig.bridge.sessions) == 2) is (stop_at == "after_insert")
    ending = Background(lambda: rig.registry.end_run(run_id))
    assert ending.is_waiting()
    go.set()
    assert ending.result() is True
    assert left_gate.wait(DEADLINE)

    # 這一刻 launch 還沒返回。讓總調度結束，還有活著的就只可能是剛登記的工作
    rig.exit(dispatcher)
    assert Background(rig.registry.has_live).result() is True
    finish.set()

    outcome = launching.result()
    assert outcome.outcome == "created"
    assert rig.run_record(run_id).active is False
    assert rig.run_record(run_id).ended_reason == "closed"
    assert rig.worker_ids(run_id) == [outcome.session_id]
    return outcome.session_id


class _InspectedGate:
    """真正放開底層的鎖之前，先看一眼登記了什麼。"""

    def __init__(self, lock, look) -> None:
        self.lock, self.look = lock, look

    def __enter__(self):
        return self.lock.__enter__()

    def __exit__(self, *exc):
        try:
            self.look()
        finally:                      # 看的時候出錯也要放開，否則整個測試會卡死
            self.lock.__exit__(*exc)

    def locked(self) -> bool:
        return self.lock.locked()


@pytest.mark.parametrize("role", ["dispatcher", "worker"])
def test_everything_is_recorded_before_gate_is_released(rig, role):
    run_id = rig.open_run().run_id
    registry, seen = rig.registry, []

    def look():
        # 只看建立之後第一次放開：再晚的話，等著撤銷的人已經可以進來了
        if len(rig.created) == 2 and not seen:
            session_id = rig.created[-1]
            sessions = [member.session for run in registry._runs.values()
                        for member in (run.dispatcher, *run.workers) if member.session_id == session_id]
            seen.append({
                "名單": [session is rig.bridge.sessions[session_id] for session in sessions],
                "總調度的對應": registry._run_by_dispatcher.get(session_id),
                "永久紀錄": [(r.outcome, r.digest, r.stamp) for r in registry._settled.values()
                         if r.session_id == session_id],
            })

    registry._gate = _InspectedGate(registry._gate, look)
    outcome = rig.open_run() if role == "dispatcher" else rig.launch(run_id)

    assert outcome.outcome == "created"
    is_dispatcher = role == "dispatcher"
    assert seen == [{
        "名單": [True],
        "總調度的對應": outcome.run_id if is_dispatcher else None,
        "永久紀錄": [(outcome, "digest", (1, 2, 3, 4) if is_dispatcher else (5, 6, 7, 8))],
    }]


def test_view_waits_for_launch_that_has_not_reached_gate(rig):
    """名額已經算過、程序還沒開：這時先回的話，結果與名單會跟下一刻對不上。"""
    run_id = rig.open_run().run_id
    reached, go = threading.Event(), threading.Event()

    def hold():
        reached.set()
        go.wait(DEADLINE)

    launching = Background(lambda: rig.launch(run_id, spawn=rig.spawn(before_gate=hold)))
    assert reached.wait(DEADLINE)
    viewing = Background(rig.registry.view)
    assert viewing.is_waiting()
    go.set()

    assert launching.result().outcome == "created"
    assert viewing.result().total_active == 1


def test_dispatcher_exit_seen_by_other_thread_during_gate(rig):
    dispatcher = rig.open_run()
    reached, go = threading.Event(), threading.Event()

    def exit_then_hold():
        rig.exit(dispatcher)
        reached.set()
        go.wait(DEADLINE)

    launching = Background(
        lambda: rig.launch(dispatcher.run_id, spawn=rig.spawn(before_fork=exit_then_hold)))
    assert reached.wait(DEADLINE)
    # WebSocket 收尾、輪詢、收拾已結束的 session：都已經能看到總調度結束，但都不能先說
    others = [Background(call) for call in (
        lambda: rig.registry.end_run_by_session(dispatcher.session_id),
        rig.registry.view, rig.registry.has_live, rig.registry.take_dead_sessions)]
    assert all(other.is_waiting() for other in others)
    assert len(rig.created) == 1
    go.set()

    worker = launching.result()
    assert worker.outcome == "created"
    _, seen, has_live, dead = [other.result() for other in others]
    for run in (*seen.runs, rig.run_record(dispatcher.run_id)):
        assert (run.active, run.alive, run.ended_reason) == (False, False, "exited")
        assert [w.session_id for w in run.workers] == [worker.session_id]
    assert has_live is True
    assert dead == [dispatcher.session_id]


def test_dispatcher_dies_between_check_and_gate(rig):
    dispatcher = rig.open_run()

    outcome = rig.launch(dispatcher.run_id,
                         spawn=rig.spawn(before_gate=lambda: rig.exit(dispatcher)))

    assert _answer(outcome) == ("rejected", "run_ended")
    assert len(rig.created) == 1
    assert rig.run_record(dispatcher.run_id).ended_reason == "exited"


def test_unknown_or_dead_run_is_refused_before_spawn(rig):
    dispatcher = rig.open_run()
    rig.exit(dispatcher)

    assert _answer(rig.launch(dispatcher.run_id)) == ("rejected", "run_ended")
    assert _answer(rig.launch("nosuchrun")) == ("rejected", "run_ended")
    assert rig.registry.end_run("nosuchrun") is False
    assert len(rig.spawned) == 1


def test_no_process_appears_after_end_returns(rig):
    clock = itertools.count()     # 共用的遞增計數器：只比先後，不比時間

    def race(*, before_gate, before_end) -> str:
        run_id = rig.open_run().run_id
        forked: list[int] = []
        has_forked, has_ended = threading.Event(), threading.Event()

        def fork():
            has_forked.set()
            time.sleep(random.uniform(0, 0.001))      # 給提早返回的 end_run 一點機會露餡
            forked.append(next(clock))

        def end() -> int:
            before_end(has_forked)
            assert rig.registry.end_run(run_id) is True
            at = next(clock)
            has_ended.set()
            return at

        spawn = rig.spawn(before_gate=lambda: before_gate(has_ended), before_fork=fork)
        launching = Background(lambda: rig.launch(run_id, spawn=spawn))
        ended_at = Background(end).result()
        outcome = launching.result()

        assert all(at < ended_at for at in forked)
        assert bool(forked) is (outcome.outcome == "created")
        for session in rig.bridge.sessions.values():
            session.is_running = False
        return outcome.outcome

    def wait(event: threading.Event) -> None:
        assert event.wait(DEADLINE)

    # 兩種先後各固定跑一次；隨機的只檢查不變量，不要求兩種都碰得到
    assert race(before_gate=wait, before_end=_nothing) == "rejected"
    assert race(before_gate=_nothing, before_end=wait) == "created"
    for _ in range(200):
        race(before_gate=lambda _event: time.sleep(random.uniform(0, 0.002)),
             before_end=lambda _event: time.sleep(random.uniform(0, 0.003)))


# ---- 不等閘門的查詢 ----

def test_ordinary_session_never_gets_role(rig):
    dispatcher = rig.open_run()
    worker = rig.launch(dispatcher.run_id)

    rig.registry.end_run_by_session("ordinary")
    rig.registry.end_run_by_session(worker.session_id)     # 工作分頁關掉不影響這一輪

    run, = rig.registry.view().runs
    assert run.active is True
    assert run.session_id == dispatcher.session_id
    assert "ordinary" not in {run.session_id, *(w.session_id for w in run.workers)}


@pytest.mark.parametrize("role", ["dispatcher", "worker"])
def test_closing_inside_create_does_not_deadlock(rig, role):
    """bridge 已經全關時，會在 create 裡直接關掉剛建立的 session 並回呼收尾，這時正握著閘門。"""
    run_id = rig.open_run().run_id

    def close_inside():
        rig.registry.end_run_by_session(rig.spawned[-1])
        rig.registry.end_run_by_session("ordinary")
        rig.bridge.sessions[rig.spawned[-1]].is_running = False

    spawn = rig.spawn(after_insert=close_inside)
    launching = Background(
        lambda: rig.open_run(spawn=spawn) if role == "dispatcher" else rig.launch(run_id, spawn=spawn))

    outcome = launching.result()
    assert outcome.outcome == "created"
    # 回呼來得比登記早、之後不會再來：靠下一次查存活收掉，不會一直掛在「進行中」
    record = rig.run_record(outcome.run_id)
    assert record.active is (role == "worker")
    assert record.workers == ()
    assert outcome.session_id in rig.registry.take_dead_sessions()


def test_ordinary_close_does_not_wait_for_gate(rig):
    reached, go = threading.Event(), threading.Event()

    def hold():
        reached.set()
        go.wait(DEADLINE)

    launching = Background(lambda: rig.open_run(spawn=rig.spawn(before_fork=hold)))
    assert reached.wait(DEADLINE)
    Background(lambda: rig.registry.end_run_by_session("ordinary")).result(0.1)
    go.set()
    launching.result()


# ---- sidecar 關閉 ----

def test_shutdown_leaves_no_orphan(rig):
    run_id = rig.open_run().run_id

    # 建立途中寫下，close_all 已經跑完才放進 bridge：由這次呼叫關掉
    def shut_down_then_close_all():
        rig.shut_down()
        rig.bridge.close_all()

    late = rig.launch(run_id, "p1", attempt_id="late", spawn=rig.spawn(before_fork=shut_down_then_close_all))
    assert late.outcome == "created"
    assert rig.bridge.sessions == {}
    assert rig.bridge.closed.count(late.session_id) == 1
    assert rig.bridge.locks_held_while_closing[-1] is False

    # 之後連 spawn 都不呼叫；先前的結果仍查得到
    assert _answer(rig.launch(run_id)) == ("rejected", "shutting_down")
    assert _answer(rig.open_run()) == ("rejected", "shutting_down")
    assert _answer(rig.launch(run_id, "p1", attempt_id="late")) == ("rejected", "shutting_down")
    assert rig.registry.settle(("proposal", run_id, "p1"), "late") == late
    assert len(rig.spawned) == 2


def test_shutdown_closes_late_session_even_if_spawn_fails(rig):
    """建立途中開始關閉、登記之後又拋錯：結果是已建立，仍然要由這次呼叫關掉。"""
    run_id = rig.open_run().run_id

    outcome = rig.launch(
        run_id, spawn=rig.spawn(before_fork=rig.shut_down, after_gate=_fail))

    assert outcome.outcome == "created"
    assert rig.bridge.closed == [outcome.session_id]


def test_shutdown_during_last_liveness_check_creates_nothing(rig):
    dispatcher = rig.open_run()
    session = rig.bridge.sessions[dispatcher.session_id]

    outcome = rig.launch(dispatcher.run_id, spawn=rig.spawn(
        before_gate=lambda: setattr(session, "on_alive", rig.shut_down)))

    assert _answer(outcome) == ("rejected", "shutting_down")
    assert len(rig.created) == 1


@pytest.mark.parametrize("role", ["dispatcher", "worker"])
def test_shutdown_before_gate_creates_nothing(rig, role):
    run_id = rig.open_run().run_id
    spawn = rig.spawn(before_gate=rig.shut_down)

    outcome = rig.open_run(spawn=spawn) if role == "dispatcher" else rig.launch(run_id, spawn=spawn)

    assert _answer(outcome) == ("rejected", "shutting_down")
    assert len(rig.created) == 1


# ---- 查存活 ----

def test_dispatcher_exit_ends_run_without_websocket(rig):
    dispatcher = rig.open_run()
    assert rig.run_record(dispatcher.run_id).active is True

    rig.exit(dispatcher)

    run = rig.run_record(dispatcher.run_id)
    assert (run.active, run.alive, run.ended_reason) == (False, False, "exited")
    rig.registry.end_run(dispatcher.run_id)      # 先寫下的原因不會被改掉
    assert rig.run_record(dispatcher.run_id).ended_reason == "exited"


def test_ended_dispatcher_still_alive_counts_as_live(rig):
    dispatcher = rig.open_run(identity=(7, 7))
    rig.registry.end_run_by_session(dispatcher.session_id)

    run = rig.run_record(dispatcher.run_id)
    assert (run.active, run.alive, run.ended_reason) == (False, True, "closed")
    assert rig.registry.has_live() is True
    assert rig.registry.view().dispatcher_identities == {(7, 7)}

    rig.exit(dispatcher)
    assert rig.registry.has_live() is False
    assert rig.registry.view().dispatcher_identities == frozenset()


def test_live_worker_keeps_dispatcher_identity(rig):
    dispatcher = rig.open_run(identity=(7, 7))
    worker = rig.launch(dispatcher.run_id)
    rig.exit(dispatcher)

    assert rig.registry.has_live() is True
    assert rig.registry.view().dispatcher_identities == {(7, 7)}

    rig.exit(worker)
    assert rig.registry.view().dispatcher_identities == frozenset()


def test_dead_sessions_are_taken_once_and_run_is_ended_first(rig):
    dispatcher = rig.open_run()
    worker = rig.launch(dispatcher.run_id)
    assert rig.registry.take_dead_sessions() == []

    rig.exit(dispatcher)
    rig.exit(worker)

    assert sorted(rig.registry.take_dead_sessions()) == sorted(
        [dispatcher.session_id, worker.session_id])
    assert rig.registry._runs[dispatcher.run_id].ended_reason == "exited"   # 交出去之前就寫好了
    assert rig.registry.take_dead_sessions() == []


class _FailsOnNthRead(list):
    """第 n 次被走過時記憶體不足。"""

    def __init__(self, items, countdown: int) -> None:
        super().__init__(items)
        self.countdown = countdown

    def __iter__(self):
        self.countdown -= 1
        if self.countdown == 0:
            raise MemoryError
        return super().__iter__()


@pytest.mark.parametrize("nth", [1, 2, 3])
def test_dead_sessions_are_not_lost_when_taking_fails(rig, nth):
    """沒交出去就不能先忘掉：下一次還要交得出來，否則 bridge 那邊永遠不會收尾。"""
    dispatcher = rig.open_run()
    gone, kept = rig.launch(dispatcher.run_id), rig.launch(dispatcher.run_id)
    rig.exit(dispatcher)
    rig.exit(gone)
    run = rig.registry._runs[dispatcher.run_id]
    run.workers = _FailsOnNthRead(run.workers, nth)

    with pytest.raises(MemoryError):
        rig.registry.take_dead_sessions()

    assert rig.registry.take_dead_sessions() == [dispatcher.session_id, gone.session_id]
    assert rig.registry.take_dead_sessions() == []
    assert rig.worker_ids(dispatcher.run_id) == [kept.session_id]


def test_taken_sessions_are_released_but_run_stays_known(rig):
    """交出去之後不再留著整個 session；歷史畫面與重複關閉要用的身分都還在。"""
    dispatcher = rig.open_run(identity=(7, 7))
    run_id = dispatcher.run_id
    gone, kept = rig.launch(run_id, "gone"), rig.launch(run_id)
    refs = [weakref.ref(rig.bridge.sessions[o.session_id]) for o in (dispatcher, gone)]
    before = rig.run_record(run_id)
    for outcome in (dispatcher, gone):
        rig.exit(outcome)

    assert sorted(rig.registry.take_dead_sessions()) == sorted([dispatcher.session_id, gone.session_id])
    for outcome in (dispatcher, gone):
        rig.bridge.close_session(outcome.session_id)
    gc.collect()

    assert [ref() for ref in refs] == [None, None]
    after = rig.registry.view()
    run, = after.runs
    assert (run.active, run.alive, run.ended_reason) == (False, False, "exited")
    assert (run.session_id, run.snapshot) == (before.session_id, before.snapshot)
    assert [w.session_id for w in run.workers] == [kept.session_id]
    assert after.total_active == 1
    assert after.dispatcher_identities == {(7, 7)}
    assert rig.registry.revoke(run_id) == dispatcher.session_id
    assert rig.registry.end_run(run_id) is True
    rig.registry.end_run_by_session(dispatcher.session_id)
    assert rig.run_record(run_id).ended_reason == "exited"
    assert rig.registry.has_live() is True
    assert rig.registry.take_dead_sessions() == []
    assert rig.registry.settle(("proposal", run_id, "gone"), gone.attempt_id) == gone

    rig.exit(kept)
    assert rig.registry.take_dead_sessions() == [kept.session_id]
    assert rig.registry.has_live() is False


def test_view_describes_run_and_worker(rig):
    dispatcher = rig.open_run()
    worker = rig.launch(dispatcher.run_id, "p1")

    run, = rig.registry.view().runs
    assert run.snapshot.role == "dispatcher"
    assert run.run_id == dispatcher.run_id == run.snapshot.run_id
    entry, = run.workers
    assert (entry.ws, entry.session_id, entry.title) == (worker.ws, worker.session_id, "標題 p1")
    assert entry.ws == rig.registry.ws_for(run.run_id, "p1")
    assert (entry.snapshot.project_path, entry.snapshot.account) == ("/projects/worker", "main")
    assert (dispatcher.role, dispatcher.ws, worker.role) == ("dispatcher", None, "worker")
    assert (worker.title, worker.project_path, worker.account) == ("標題 p1", "/projects/worker", "main")


# ---- 編號與檔案戳記 ----

def test_ids_are_stable_until_consumed(rig):
    registry = rig.registry
    ws = registry.ws_for("r1", "p1")
    assert ws == registry.ws_for("r1", "p1")
    assert len({ws, registry.ws_for("r1", "p2"), registry.ws_for("r2", "p1")}) == 3
    assert ws[0] == "w" and len(ws) == 9 and int(ws[1:], 16) >= 0

    run_id = registry.run_id_for("inbox", "i1")
    assert run_id == registry.run_id_for("inbox", "i1")
    assert run_id != registry.run_id_for("manual", "i1")

    registry.reject(("inbox", "", "i1"), "a1", "標題", "stale")
    assert registry.run_id_for("inbox", "i1") == run_id

    failed = rig.open_run(request_id="i1", spawn=rig.spawn(before_gate=_fail))
    assert failed.code == "spawn_failed"
    after_failure = registry.run_id_for("inbox", "i1")
    assert after_failure != run_id

    created = rig.open_run(request_id="i1")
    assert created.run_id == after_failure
    assert registry.run_id_for("inbox", "i1") != after_failure


def test_refresh_stamp_only_for_settled(rig):
    run_id = rig.open_run(request_id="i1").run_id
    rig.launch(run_id, "p1")
    rig.launch(run_id, "p2", spawn=rig.spawn(after_insert=_fail))
    rig.registry.reject(("proposal", run_id, "p3"), "a", "標題", "stale")
    assert rig.registry.settled("proposal", run_id) == {"p1": (5, 6, 7, 8), "p2": (5, 6, 7, 8)}
    assert rig.registry.settled("inbox", "") == {"i1": (1, 2, 3, 4)}
    assert rig.registry.settled("proposal", "other") == {}

    for proposal_id in ("p1", "p3"):
        rig.registry.refresh_stamp(("proposal", run_id, proposal_id), (9, 9, 9, 9))
    assert rig.registry.settled("proposal", run_id) == {"p1": (9, 9, 9, 9), "p2": (5, 6, 7, 8)}

    rig.registry.refresh_stamp(("proposal", run_id, "p2"), (8, 8, 8, 8))      # 失聯的也要更新
    assert rig.registry.settled("proposal", run_id) == {"p1": (9, 9, 9, 9), "p2": (8, 8, 8, 8)}


def test_inbox_newness_needs_complete_baseline(rig):
    registry, now = rig.registry, time.time_ns()
    assert registry.is_new_inbox("i1", now) is False

    registry.note_inbox(None)
    assert registry.is_new_inbox("i1", now) is False

    registry.note_inbox(frozenset({"i1"}))
    registry.note_inbox(frozenset({"i1", "i2"}))      # 之後的清單不改變基準
    registry.note_inbox(None)
    assert registry.is_new_inbox("i1", now) is False
    assert registry.is_new_inbox("i2", now) is True
    assert registry.is_new_inbox("i2", now - 3_600_000_000_000) is False      # 比這次啟動還早：之後才放回來的舊檔案
    assert registry.is_new_inbox("i2", None) is False


def test_vanished_requests_give_back_their_numbers(rig):
    """只看過、沒開工的請求消失之後，預先配的編號要收回，不然記憶體只增不減。"""
    registry, run_id = rig.registry, rig.open_run().run_id
    numbers = {("inbox", "i1"): registry.run_id_for("inbox", "i1"),
               ("manual", "draft"): registry.run_id_for("manual", "draft")}
    ws = {(run_id, "p1"): registry.ws_for(run_id, "p1"), ("other", "p2"): registry.ws_for("other", "p2")}
    for i in range(200):
        registry.run_id_for("inbox", f"x{i}")
        registry.ws_for(run_id, f"x{i}")
        assert registry.numbered("inbox", "") == {"i1", f"x{i}"}
        assert registry.numbered("proposal", run_id) == {"p1", f"x{i}"}
        registry.forget_vanished("inbox", "", {f"x{i}"})
        registry.forget_vanished("proposal", run_id, {f"x{i}", "p2"})
    assert registry._run_ids == numbers          # 還在確認的手動草稿沒有檔案，不能當成消失了
    assert registry._ws == ws                    # 別輪的不歸這個資料夾管


def test_forgetting_never_touches_what_was_handled(rig):
    registry, run_id = rig.registry, rig.open_run(request_id="i1").run_id

    def lose():
        raise OSError("no pty")
    created = rig.launch(run_id, "p1", attempt_id="a1")
    lost = rig.launch(run_id, "p2", attempt_id="a2", spawn=rig.spawn(before_fork=lose))
    assert _answer(lost) == ("failed", "start_lost")
    before = registry.view(), dict(registry._ws)

    registry.forget_vanished("inbox", "", {"i1"})
    registry.forget_vanished("proposal", run_id, {"p1", "p2"})

    assert (registry.view(), registry._ws) == before
    assert (registry.settle(("proposal", run_id, "p1"), "a1"), registry.settle(("proposal", run_id, "p2"), "a2")) == (created, lost)
    assert _answer(rig.launch(run_id, "p1")) == ("rejected", "already_handled")


@pytest.mark.parametrize("answer", ["created", "stale", "never_ran"])
@pytest.mark.parametrize("other", ["another-id", "another-run", "inbox", "manual", "inbox-manual", "manual-inbox"])
def test_attempt_of_another_card_is_not_answered_with_its_result(rig, other, answer):
    """同一個嘗試編號用在別張卡片：開工、拒絕、查結果都不能拿到原本那一張的答案，也不能照開。

    只差哪一輪、或只差哪一種的，也是別張。"""
    registry, run_id, other_run = rig.registry, rig.open_run().run_id, rig.open_run().run_id
    proposal, inbox, manual = ("proposal", run_id, "p1"), ("inbox", "", "p1"), ("manual", "", "p1")
    mine, theirs = {
        "another-id": (proposal, ("proposal", run_id, "p2")), "another-run": (proposal, ("proposal", other_run, "p1")),
        "inbox": (proposal, inbox), "manual": (proposal, manual),
        "inbox-manual": (inbox, manual), "manual-inbox": (manual, inbox),      # 真的只差種類
    }[other]

    def start(key, attempt_id: str):
        if key[0] == "proposal":
            return rig.launch(key[1], key[2], attempt_id=attempt_id)
        snap = rig.snap("dispatcher", registry.run_id_for(key[0], key[2]))
        return registry.launch(key, attempt_id, snap, "總調度", "digest", None, rig.spawn())

    original = {"created": lambda: start(mine, "a1"), "stale": lambda: registry.reject(mine, "a1", "t", "stale"),
                "never_ran": lambda: registry.settle(mine, "a1")}[answer]()
    assert original.outcome == {"stale": "rejected"}.get(answer, answer)
    before = len(rig.created)

    for result in (registry.settle(theirs, "a1"), start(theirs, "a1"), registry.reject(theirs, "a1", "t", "gone")):
        assert _answer(result) == ("rejected", "attempt_cancelled")
        assert (result.session_id, result.ws) == (None, None)
    assert len(rig.created) == before
    assert registry.settle(mine, "a1") == original
    if answer != "never_ran":
        assert start(mine, "a1") == original     # 同一張重送照舊
        assert registry.reject(mine, "a1", "t", "gone") == original
    assert _answer(start(theirs, "a2")) == ("created", None)


# ---- 模組層單例 ----

@pytest.fixture
def clean_singleton():
    yield
    registry_module.reset_for_tests()     # 測試中途失敗也不能把單例留在關閉狀態


def test_reset_replaces_contents_in_place(monkeypatch, clean_singleton):
    shared, closer = registry_module.registry, lambda _session_id: True
    monkeypatch.setattr(shared, "close_session", closer)
    old_boot_id = shared.boot_id
    shared.settle(("manual", "", "m1"), "a1")
    shared.shutdown()

    registry_module.reset_for_tests()

    assert registry_module.registry is shared      # 別的模組匯入的是同一個物件
    assert shared.boot_id != old_boot_id
    assert shared.close_session is closer          # 接線只在匯入時做一次，不能跟著清掉
    late = shared.reject(("inbox", "", "i1"), "a1", "標題", "stale")
    assert _answer(late) == ("rejected", "stale")


def test_revoked_carries_code():
    assert Revoked("run_ended").code == "run_ended"


# ---- 接上真的 bridge ----

@pytest.fixture
def real():
    registry = DispatchRegistry()
    closed: list[str] = []

    def on_close(session) -> None:
        closed.append(session.session_id)
        registry.end_run_by_session(session.session_id)

    bridge = PtyBridge(on_close=on_close)
    registry.close_session = bridge.close_session

    def spawn(_snap, session_id, gate):
        return gate(lambda: bridge.create_session(
            ["/bin/cat"], cwd="/", env_overrides={}, session_id=session_id, tracked=True))

    def start(request_id: str, attempt_id: str = "a1"):
        run_id = registry.run_id_for("manual", request_id)
        snap = LaunchSnapshot("dispatcher", run_id, None, "/", (1, 1), "main", "/config", "n", "前言", "")
        return registry.launch(("manual", "", request_id), attempt_id, snap, "總調度",
                               "digest", None, spawn)

    yield registry, bridge, start, closed
    bridge.close_all()


def test_same_manual_draft_is_already_handled(real):
    registry, _bridge, start, _closed = real
    first = start("m1")
    snap = registry.view().runs[0].snapshot

    again = registry.launch(("manual", "", "m1"), "a-again", snap, "總調度", "digest", None, _fail)

    assert (first.outcome, _answer(again)) == ("created", ("rejected", "already_handled"))
    assert registry.run_id_for("manual", "m1") != first.run_id
    assert registry.settled("manual", "") == {}      # 沒有檔案，也就沒有戳記


@pytest.mark.parametrize("step", ["index", "promote"])
def test_real_bridge_error_while_recording_never_runs_twice(real, monkeypatch, step):
    registry, bridge, start, closed = real
    _break_dispatcher(registry, monkeypatch, step)

    first = start("m1")

    assert _answer(first) == ("failed", "start_lost")
    assert registry.settle(("manual", "", "m1"), "a1") == first
    assert len(closed) == 1 and bridge.live_ids() == set()      # 開出來的那個已經關掉
    assert _answer(start("m1", "a2")) == ("rejected", "already_handled")
    assert len(closed) == 1 and bridge.live_ids() == set()
    assert registry.view().total_active == 1


@pytest.mark.parametrize("step", ["index", "promote"])
def test_real_bridge_lost_dispatcher_takes_no_work_before_closing(real, monkeypatch, step):
    """補關還沒做完時總調度還活著；這段時間接了提案，它關掉之後工作會留下來。"""
    registry, bridge, start, _closed = real
    _break_dispatcher(registry, monkeypatch, step)
    seen, spawned = [], []

    def close(session_id: str) -> bool:      # 這時兩把鎖都放開了，別人進得來
        run, = registry.view().runs
        snap = LaunchSnapshot("worker", run.run_id, "w1", "/", (2, 2), "main", "/config", "n", "", "")
        worker = registry.launch(("proposal", run.run_id, "p1"), "w-a1", snap, "工作", "digest", None,
                                 lambda *_args: spawned.append(True))
        seen.append((run.active, run.alive, _answer(worker)))
        return bridge.close_session(session_id)

    registry.close_session = close
    assert _answer(Background(lambda: start("m1")).result()) == ("failed", "start_lost")

    assert seen == [(False, True, ("rejected", "run_ended"))]
    assert spawned == []
    assert bridge.live_ids() == set()


def test_real_bridge_leftover_is_closed_even_if_bookkeeping_fails(real, monkeypatch):
    registry, bridge, start, closed = real
    _break_dispatcher(registry, monkeypatch, "index")
    monkeypatch.setattr(registry, "_forget_run_id", _raise_memory_error)

    assert Background(lambda: start("m1")).done.wait(DEADLINE)

    assert len(closed) == 1 and bridge.live_ids() == set()
    assert registry.has_live() is False
    assert _answer(registry.settle(("manual", "", "m1"), "a1")) == ("failed", "start_lost")


def test_real_bridge_close_ends_run(real):
    registry, bridge, start, closed = real
    outcome = start("m1")
    assert registry.view().runs[0].alive is True

    assert bridge.close_session(outcome.session_id) is True

    run, = registry.view().runs
    assert (run.active, run.alive) == (False, False)
    assert closed == [outcome.session_id]
    assert registry.take_dead_sessions() == [outcome.session_id]
    assert bridge.close_session(outcome.session_id) is True     # 已經收尾過，再關一次沒有作用
    assert closed == [outcome.session_id]


def test_real_bridge_already_shut_down_starts_nothing(real):
    registry, bridge, start, closed = real
    bridge.close_all()

    outcome = Background(lambda: start("m1")).result()

    assert _answer(outcome) == ("failed", "start_lost")      # 已經保留了位置：之後就當成可能開過
    assert closed == [] and bridge.live_ids() == set()
    assert registry.settle(("manual", "", "m1"), "a1") == outcome
    assert registry.has_live() is False and registry.view().runs == ()
    assert registry.view().total_active == 1                 # 仍占一個名額


def test_real_bridge_shut_down_while_launching_does_not_deadlock(real, monkeypatch):
    registry, bridge, start, closed = real
    register = bridge._register

    def shut_down_first(session):
        assert registry._gate.locked()
        Background(bridge.close_all).result()
        return register(session)
    monkeypatch.setattr(bridge, "_register", shut_down_first)

    outcome = Background(lambda: start("m1")).result()

    assert outcome.outcome == "created"
    assert closed == [outcome.session_id]
    assert bridge.live_ids() == set()
    assert registry.has_live() is False
    assert registry.view().runs[0].active is False
