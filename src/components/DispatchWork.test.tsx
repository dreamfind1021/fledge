// @vitest-environment jsdom
// 進行中的工作清單：切過去、掛上、關閉。假的 sidecar，真的輪詢、store 與面板。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import i18n from "../i18n";
import type { DispatchState, RunView } from "../lib/dispatchApi";
import * as launch from "../lib/dispatchLaunch";
import { fakeLaunchLayout } from "../testing/fakeLayout";
import { launchDirectly } from "../testing/launchDirectly";
import { useDispatchPoller } from "../lib/dispatchPoll";
import { attachWorker, closeFromList } from "../lib/dispatchWork";
import { registerTerminal, unregisterTerminal } from "../lib/terminalRegistry";
import en from "../locales/en/dispatch.json";
import { useAppStore, type Tab } from "../store/useAppStore";
import { useDispatchStore } from "../store/useDispatchStore";
import { Dispatch } from "./Dispatch";
import { attentionOf } from "./DispatchWork";

const worker = (n = 1) => ({ ws: `w${n}`, session_id: `s${n}`, title: `工作 ${n}`, project_path: `/p/app${n}`, account: "work" });
const run = (over: Partial<RunView> = {}): RunView => ({
  run_id: "r1", active: true, ended_reason: null,
  dispatcher: { session_id: "d1", alive: true, title: "", project_path: "/p/hub", account: "work" },
  proposals: { status: "ok", truncated: false, skipped: 0, items: [] }, workers: [worker()], ...over,
});
const state = (over: Partial<RunView> = {}, top: Partial<DispatchState> = {}): DispatchState => ({
  enabled: true, boot_id: "b1", config_readable: true, limits: { per_run: 3, total: 6 }, total_active: 1,
  inbox: { status: "absent", truncated: false, skipped: 0, items: [] }, runs: [run(over)], ...top,
});
const ended = { active: false, ended_reason: "closed" } as Partial<RunView>;
const tab = (over: Partial<Tab> = {}): Tab => ({
  id: "t1", projectPath: "/p/app1", account: "work", title: "工作 1", sessionId: "s1", status: "ready", kind: "claude",
  dispatch: { role: "worker", runId: "r1", ws: "w1", reattached: false }, ...over,
});
const reply = (status: number, body: unknown) =>
  ({ ok: status === 200, status, json: async () => body }) as unknown as Response;
const closedOne = (sessionId = "s1") => reply(200, { closed: sessionId });

let current: DispatchState;
let onState: (() => Response | Promise<Response>) | null;
let onDelete: () => Response | Promise<Response>;
let calls: string[];

const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const Panel = () => { useDispatchPoller(); launch.useDispatchLaunches(); return <Dispatch isActive />; };
const open = async (first: DispatchState) => { current = first; const ui = render(<Panel />); await wait(); return ui; };
const show = async (next: DispatchState) => { current = next; await wait(2000); };
const row = (name = "工作 1") => screen.getByRole("article", { name });
const DISPATCHER = en.run.name.replace("{{id}}", "r1");
const button = (name: string, of = row()) => within(of).queryByRole<HTMLButtonElement>("button", { name });
const names = (of = row()) => within(of).queryAllByRole("button").map((b) => b.textContent);
const click = async (el: HTMLElement | null) => { await act(async () => { fireEvent.click(el!); }); };
const close = async () => { await click(button(en.work.close)); await click(button(en.work.close_confirm)); };
const deletes = () => calls.filter((c) => c.startsWith("DELETE"));
const app = () => useAppStore.getState();

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  await i18n.changeLanguage("en");
  vi.spyOn(console, "error").mockImplementation(() => {});
  onState = null;
  onDelete = () => closedOne();
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === "/api/dispatch/state") return onState ? onState() : reply(200, current);
    calls.push(`${init?.method} ${path}`);
    if (init?.method === "DELETE") return onDelete();
    return reply(503, { boot_id: "b1", error: "busy" });
  }));
  useDispatchStore.setState(useDispatchStore.getInitialState(), true);
  useAppStore.setState({ startup: "ready", port: 1, backendStatus: "up", config: null, tabs: [], activeTabId: null });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("切過去與掛上", () => {
  it("程式在、沒有分頁：說分頁未掛上。掛上用原本的程式，沒有開新的；之後切過去只換作用中的分頁", async () => {
    await open(state());
    expect(row().textContent).toContain(en.work.unattached);
    expect(["/p/app1", "work", "w1"].every((s) => row().textContent!.includes(s))).toBe(true);
    await click(button(en.work.attach));
    expect(app().tabs).toMatchObject([{ sessionId: "s1", projectPath: "/p/app1", account: "work", title: "工作 1", status: "ready",
      dispatch: { role: "worker", runId: "r1", ws: "w1", reattached: true } }]);
    expect(app().tabs[0].dispatch?.launchedAt).toBeUndefined();
    expect(app().activeTabId).toBe(app().tabs[0].id);
    expect(row().textContent).not.toContain(en.work.unattached);
    await act(async () => { app().setActive("other"); });
    const before = app().tabs;
    await click(button(en.work.goto));
    expect(app().tabs).toBe(before);
    expect(app().activeTabId).toBe(before[0].id);
    expect(calls).toEqual([]);
  });

  it("分頁斷線中仍算掛著；重連失敗變成 ended 才提供掛上，掛回同一個分頁", async () => {
    useAppStore.setState({ tabs: [tab({ status: "offline" })] });
    await open(state());
    expect(names()).toEqual([en.work.goto, en.work.close]);
    await act(async () => { app().setTabStatus("t1", "ended"); });
    expect(names()).toEqual([en.work.attach, en.work.close]);
    await click(button(en.work.attach));
    expect(app().tabs.map((t) => [t.id, t.status])).toEqual([["t1", "ready"]]);
    expect(names()).toEqual([en.work.goto, en.work.close]);
  });

  it("重新載入後，分頁與設定都是空的：活著的工作與總調度都掛得回來", async () => {
    await open(state({ workers: [worker(1), worker(2)] }));
    for (const name of [DISPATCHER, "工作 1", "工作 2"]) await click(button(en.work.attach, row(name)));
    expect(app().tabs.map((t) => [t.sessionId, t.dispatch?.role, t.dispatch?.reattached])).toEqual([
      ["d1", "dispatcher", true], ["s1", "worker", true], ["s2", "worker", true]]);
    expect(app().tabs[0]).toMatchObject({ title: "", dispatch: { role: "dispatcher", runId: "r1" } });
  });

  it("有名字的總調度按「掛上」：分頁存的是名字本身", async () => {
    const named = state();
    named.runs[0].dispatcher.title = "地端AI {{id}}";
    await open(named);
    await click(button(en.work.attach, row(`${DISPATCHER} 地端AI {{id}}`)));
    expect(app().tabs.map((t) => [t.sessionId, t.title])).toEqual([["d1", "地端AI {{id}}"]]);
  });

  it("內容太舊：畫面沒有重畫時直接按，不掛上、說等更新", async () => {
    await open(state());
    vi.setSystemTime(Date.now() + 7000);
    expect(button(en.work.attach)!.disabled).toBe(false);
    onState = () => new Promise(() => {});
    for (const name of [DISPATCHER, "工作 1"]) {
      await click(button(en.work.attach, row(name)));
      expect(row(name).textContent).toContain(en.status.outdated);
    }
    expect(app().tabs).toEqual([]);
  });

  it("讀不到新內容時按鈕停用；已經掛著的仍可切過去", async () => {
    useAppStore.setState({ tabs: [tab()] });
    await open(state({ workers: [worker(1), worker(2)] }));
    onState = () => reply(503, { boot_id: "b1", error: "busy" });
    await wait(2000);
    expect([button(en.work.goto)!.disabled, button(en.work.close)!.disabled]).toEqual([false, true]);
    expect(button(en.work.attach, row("工作 2"))!.disabled).toBe(true);
  });

  it("開工之後斷過線：不自動掛上，清單說分頁未掛上，按了才掛", async () => {
    await open(state({ workers: [] }));
    let answer!: (r: Response) => void;
    const answered = new Promise<Response>((r) => { answer = r; });
    let attemptId = "";
    const inner = fetch;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (!url.endsWith("/launch")) return inner(url, init);
      attemptId = JSON.parse(String(init!.body)).items[0].attempt_id;
      return answered;
    }));
    fakeLaunchLayout();
    await act(async () => {
      const count = launchDirectly({ launch, dispatch: useDispatchStore, app: useAppStore }, [{ kind: "proposal", run_id: "r1", id: "p1", title: "t", mtime: null, state: "pending", blocked: null,
        maybe_processed: false, fingerprint: "f", result: null,
        snapshot: { project_path: "/p", account: "a", config_dir: "/c", ws: "w1", session_name: "n", preamble: "", brief: "" } }]);
      expect(count).toBe(1);
    });
    vi.restoreAllMocks();
    await act(async () => { useAppStore.setState({ backendStatus: "suspect" }); });
    await act(async () => { useAppStore.setState({ backendStatus: "up" }); });
    current = state();
    answer(reply(200, { boot_id: "b1", results: [{ attempt_id: attemptId, outcome: "created", code: null, role: "worker",
      run_id: "r1", ws: "w1", session_id: "s1", title: "t", project_path: "/p", account: "a" }] }));
    await wait(6000);
    expect(app().tabs).toEqual([]);
    expect(row().textContent).toContain(en.work.unattached);
    await click(button(en.work.attach));
    expect(app().tabs).toHaveLength(1);
  });
});

describe("關閉工作", () => {
  it("要先確認；取消不送出", async () => {
    await open(state());
    await click(button(en.work.close));
    expect(row().textContent).toContain(en.work.close_ask);
    await click(button(en.card.cancel));
    expect(deletes()).toEqual([]);
    expect(names()).toEqual([en.work.attach, en.work.close]);
  });

  it("確認之後只送一次；說關掉了，那一列等狀態裡沒有它才消失，期間不能掛上或再關", async () => {
    await open(state());
    await click(button(en.work.close));
    const yes = button(en.work.close_confirm)!;
    onState = () => reply(503, { boot_id: "b1", error: "busy" });
    await act(async () => { fireEvent.click(yes); fireEvent.click(yes); });
    expect(deletes()).toEqual(["DELETE /api/sessions/s1"]);
    await wait(2000);
    expect(row().textContent).toContain(en.work.closing);
    expect(names()).toEqual([]);
    onState = null;
    current = state({ workers: [] });
    await wait(2000);
    expect(screen.queryByRole("article", { name: "工作 1" })).toBeNull();
    expect(useDispatchStore.getState().closings).toEqual({});
  });

  it("關閉途中不能掛上，也不能再關；直接呼叫也一樣", async () => {
    onDelete = () => new Promise(() => {});
    await open(state());
    await close();
    expect(row().textContent).toContain(en.work.closing);
    expect(names()).toEqual([]);
    await act(async () => { expect([attachWorker("s1"), closeFromList("s1")]).toEqual([false, false]); });
    expect(app().tabs).toEqual([]);
    expect(deletes()).toHaveLength(1);
  });

  it("打開確認之後內容過期才按：不送出，說等更新", async () => {
    await open(state());
    await click(button(en.work.close));
    onState = () => new Promise(() => {});
    vi.setSystemTime(Date.now() + 10_000);
    await click(button(en.work.close_confirm));
    expect(deletes()).toEqual([]);
    expect(row().textContent).toContain(en.status.outdated);
  });

  describe("沒有關成", () => {
    let redraws: string[];
    beforeEach(() => {
      redraws = [];
      for (const id of ["t1", "t2"]) registerTerminal(id, { paste: () => {}, isComposing: () => false, redraw: () => { redraws.push(id); } });
      useAppStore.setState({ tabs: [tab(), tab({ id: "t2", sessionId: "s2" })] });
    });
    afterEach(() => { ["t1", "t2"].forEach(unregisterTerminal); });

    it("still_running：馬上說沒關掉、重畫那一個分頁，可以再關一次", async () => {
      onDelete = () => reply(409, { error: "still_running" });
      await open(state({ workers: [worker(1), worker(2)] }));
      await close();
      expect(row().textContent).toContain(en.work.failed);
      expect(redraws).toEqual(["t1"]);
      expect(names()).toEqual([en.work.goto, en.work.close]);
      onDelete = () => closedOne();
      current = state({ workers: [worker(2)] });
      await close();
      await wait(2000);
      expect(screen.queryByRole("article", { name: "工作 1" })).toBeNull();
    });

    it.each([
      ["沒收到回應", () => Promise.reject(new TypeError("Failed to fetch"))],
      ["200 但內容讀不懂", () => reply(200, null)],
      ["200 但關的是別個", () => closedOne("s9")],
      ["伺服器出錯", () => reply(500, {})],
    ])("%s：先說正在確認；送出 10 秒之後的狀態仍說它還在，才說不確定、重畫一次、可以再試", async (_name, answer) => {
      await open(state({ workers: [worker(1), worker(2)] }));
      onDelete = answer;
      await close();
      await wait(9900);                               // 一直讀得到，也一直說它還在：可能只是還在關
      expect(row().textContent).toContain(en.work.checking);
      expect(names()).toEqual([en.work.goto]);
      await act(async () => { expect([attachWorker("s1"), closeFromList("s1")]).toEqual([false, false]); });
      expect(redraws).toEqual([]);
      await wait(2200);
      expect(row().textContent).toContain(en.work.unsure);
      expect(redraws).toEqual(["t1"]);
      expect(names()).toEqual([en.work.goto, en.work.close]);
      await wait(6000);
      expect(redraws).toEqual(["t1"]);
    });

    it.each([["關掉了", () => closedOne()], ["沒關掉", () => reply(409, { error: "still_running" })]])(
      "途中斷過線才回來說%s：當成結果不明，讀到新的才算", async (_name, answer) => {
        let release!: () => void;
        onDelete = () => new Promise((r) => { release = () => r(answer()); });
        await open(state({ workers: [worker(1), worker(2)] }));
        await close();
        onState = () => reply(503, { boot_id: "b1", error: "busy" });
        await act(async () => { useAppStore.setState({ backendStatus: "suspect" }); });
        await act(async () => { useAppStore.setState({ backendStatus: "up" }); });
        await act(async () => { release(); });
        expect(row().textContent).toContain(en.work.checking);
        expect(redraws).toEqual([]);
        onState = null;
        await wait(12_000);
        expect(row().textContent).toContain(en.work.unsure);
        expect(redraws).toEqual(["t1"]);
      });

    it("等夠久之後讀到的那一份在路上太久、已經不能操作：不算數，等下一份", async () => {
      await open(state({ workers: [worker(1), worker(2)] }));
      onDelete = () => Promise.reject(new TypeError("x"));
      onState = () => reply(503, { boot_id: "b1", error: "busy" });
      await close();
      await wait(12_000);
      onState = () => new Promise((r) => { setTimeout(() => r(reply(200, current)), 8000); });
      await wait(2000);
      onState = () => new Promise(() => {});
      await wait(8000);
      expect(row().textContent).toContain(en.work.checking);
      expect(redraws).toEqual([]);
      onState = null;
      await wait(14_000);
      expect(row().textContent).toContain(en.work.unsure);
      expect(redraws).toEqual(["t1"]);
    });

    it("沒收到回應，但其實關掉了：那一列消失，不重畫", async () => {
      onDelete = () => Promise.reject(new TypeError("x"));
      await open(state({ workers: [worker(1), worker(2)] }));
      current = state({ workers: [worker(2)] });
      await close();
      await wait(2000);
      expect(screen.queryByRole("article", { name: "工作 1" })).toBeNull();
      expect(redraws).toEqual([]);
    });

    it("回應之前就送出的讀取說它還在：不算數", async () => {
      await open(state({ workers: [worker(1), worker(2)] }));
      let early!: (r: Response) => void;
      onState = () => new Promise((r) => { early = r; });
      await wait(2000);
      onDelete = () => Promise.reject(new TypeError("x"));
      await close();
      onState = () => new Promise(() => {});
      await act(async () => { early(reply(200, state({ workers: [worker(1), worker(2)] }))); });
      expect(row().textContent).toContain(en.work.checking);
      expect(redraws).toEqual([]);
    });
  });

  it("已經確認關掉，關掉之前送出的讀取才回來說它還在：不會又能掛上", async () => {
    await open(state({ workers: [worker(1), worker(2)] }));
    let early!: (r: Response) => void;
    onState = () => new Promise((r) => { early = r; });
    await wait(2000);
    await close();
    onState = () => new Promise(() => {});
    await act(async () => { early(reply(200, state({ workers: [worker(1), worker(2)] }))); });
    await act(async () => { expect([attachWorker("s1"), closeFromList("s1")]).toEqual([false, false]); });
  });

  it("從分頁關：清單也知道正在關，不能又掛上去", async () => {
    onDelete = () => new Promise(() => {});
    useAppStore.setState({ tabs: [tab()] });
    await open(state());
    await act(async () => { void app().closeTab("t1"); });
    expect(app().tabs).toEqual([]);
    expect(deletes()).toEqual(["DELETE /api/sessions/s1"]);
    expect(row().textContent).toContain(en.work.closing);
    expect(names()).toEqual([]);
  });

  it("從分頁關不看內容新不新：一定送得出去", async () => {
    useAppStore.setState({ tabs: [tab()] });
    await open(state());
    onState = () => new Promise(() => {});
    vi.setSystemTime(Date.now() + 60_000);
    await act(async () => { await app().closeTab("t1"); });
    expect(deletes()).toEqual(["DELETE /api/sessions/s1"]);
  });

  it("背景服務換過：晚到的回應不留下記號", async () => {
    let answer!: (r: Response) => void;
    onDelete = () => new Promise((r) => { answer = r; });
    await open(state());
    await close();
    await show(state({ workers: [] }, { boot_id: "b2" }));
    await wait(2000);
    onState = () => new Promise(() => {});          // 之後不再讀到新的：不能靠下一份狀態順便清掉
    await wait(2000);
    await act(async () => { answer(reply(409, { error: "still_running" })); });
    expect(useDispatchStore.getState().closings).toEqual({});
  });
});

describe("已經結束的一輪", () => {
  it("工作列照常可以掛上、切過去、關閉，並標示所屬的調度已結束", async () => {
    await open(state({ ...ended, dispatcher: { ...run().dispatcher, alive: false } }));
    expect(row().textContent).toContain(en.work.run_ended);
    await click(button(en.work.attach));
    expect(app().tabs).toHaveLength(1);
    await click(button(en.work.goto));
    await close();
    expect(deletes()).toEqual(["DELETE /api/sessions/s1"]);
    expect(screen.queryByRole("article", { name: DISPATCHER })).toBeNull();
  });

  it("總調度的程式還在：只有再關閉一次；按了重送結束", async () => {
    await open(state(ended));
    expect(row(DISPATCHER).textContent).toContain(en.work.lingering);
    expect(names(row(DISPATCHER))).toEqual([en.work.close_again]);
    await click(button(en.work.close_again, row(DISPATCHER)));
    expect(button(en.work.close_again, row(DISPATCHER))!.disabled).toBe(true);
    await wait(2000);
    expect(calls).toContain("POST /api/dispatch/runs/r1/end");
    expect(app().tabs).toEqual([]);
  });

  it("再關閉一次也要內容夠新", async () => {
    await open(state(ended));
    onState = () => new Promise(() => {});
    vi.setSystemTime(Date.now() + 7000);
    await click(button(en.work.close_again, row(DISPATCHER)));
    expect(useDispatchStore.getState().pendingEnds).toEqual([]);
    expect(row(DISPATCHER).textContent).toContain(en.status.outdated);
  });

  it("還在進行、總調度的程式已經結束：說明，不能掛上", async () => {
    await open(state({ dispatcher: { ...run().dispatcher, alive: false } }));
    expect(row(DISPATCHER).textContent).toContain(en.work.exited);
    expect(names(row(DISPATCHER))).toEqual([]);
  });

  it("沒有工作時照樣說一聲", async () => {
    await open(state({ workers: [] }));
    expect(screen.getByTestId("dispatch-panel").textContent).toContain(en.working.empty);
  });
});

describe("分頁停著等你", () => {
  type Value = "waiting" | "not_listed" | "unknown" | "none";
  const seen = (value: Value, age_ms: number | null = 0) => ({ attention: { value, age_ms } });
  const both = (value: Value, age_ms: number | null = 0) => state({
    dispatcher: { ...run().dispatcher, ...seen(value, age_ms) }, workers: [{ ...worker(), ...seen(value, age_ms) }] });
  const TEXTS = { waiting: en.work.attn_waiting, not_listed: en.work.attn_not_listed, unknown: en.work.attn_unknown, none: null };
  /** 兩列各說了哪一句。 */
  const said = () => [DISPATCHER, "工作 1"].map((name) => {
    const found = Object.entries(TEXTS).filter(([, text]) => text !== null && row(name).textContent!.includes(text)).map(([value]) => value);
    return found.join("、") || "none";
  });

  it.each(["waiting", "not_listed", "unknown", "none"] as const)("%s：總調度與工作都說對應的那一句，不多按鈕", async (value) => {
    await open(both("none"));
    const buttons = [names(row(DISPATCHER)), names()];
    await show(both(value));
    expect(said()).toEqual([value, value]);
    expect([names(row(DISPATCHER)), names()]).toEqual(buttons);
  });

  it("兩列各看各的", async () => {
    await open(state({ dispatcher: { ...run().dispatcher, ...seen("none") }, workers: [{ ...worker(), ...seen("waiting") }] }));
    expect(said()).toEqual(["none", "waiting"]);
  });

  it.each<[string, unknown]>([
    ["沒給", undefined], ["還沒有結果", { value: "none", age_ms: null }], ["是空的", null], ["不是物件", "waiting"], ["沒看過的值", { value: "sleeping", age_ms: 0 }],
    ["值不是字", { value: ["waiting"], age_ms: 0 }], ["物件本來就有的名字", { value: "toString", age_ms: 0 }],
    ["時間是負的", { value: "waiting", age_ms: -1 }], ["時間不是數字", { value: "waiting", age_ms: "0" }], ["時間不是有限的", { value: "waiting", age_ms: Infinity }], ["沒有時間", { value: "waiting" }],
  ])("%s：說不知道，面板照常", async (_what, attention) => {
    await open(state({ dispatcher: { ...run().dispatcher, attention } as never, workers: [{ ...worker(), attention } as never] }));
    expect(said()).toEqual(["unknown", "unknown"]);
  });

  it.each(["waiting", "none"] as const)("觀測的時間加上讀取的時間超過 10 秒：%s 變成不知道，不必等新的內容", async (value) => {
    await open(both(value, 7000));
    onState = () => new Promise(() => {});           // 之後讀不到新的，也還沒算失敗
    await wait(3000);
    expect(said()).toEqual([value, value]);          // 剛好 10 秒
    await wait(1000);
    expect(said()).toEqual(["unknown", "unknown"]);
  });

  it("後端說的已經超過 10 秒：一開始就不知道；時鐘往回調也是", async () => {
    await open(both("waiting", 10_001));
    expect(said()).toEqual(["unknown", "unknown"]);
    await show(both("waiting"));
    expect(said()).toEqual(["waiting", "waiting"]);
    onState = () => new Promise(() => {});
    vi.setSystemTime(Date.now() - 60_000);
    await wait(1000);
    expect(said()).toEqual(["unknown", "unknown"]);
  });

  it("連不上、換過連線：立刻不知道，不等 10 秒", async () => {
    await open(both("waiting"));
    await act(async () => { useAppStore.setState({ backendStatus: "restarting" }); });
    expect(said()).toEqual(["unknown", "unknown"]);
    onState = () => new Promise(() => {});
    await act(async () => { useAppStore.setState({ backendStatus: "up" }); });
    expect(attentionOf({ value: "waiting", age_ms: 0 }, { ...useDispatchStore.getState().sent!, link: -1 })).toBe("unknown");
    expect(attentionOf({ value: "waiting", age_ms: 0 }, null)).toBe("unknown");
  });

  it("連線狀態一變就不算數，不必等內容清掉", async () => {
    await open(both("waiting"));
    cleanup();                                       // 輪詢會跟著重設內容，拿掉它才看得出是哪一個在擋
    const { sent } = useDispatchStore.getState();
    const ask = () => attentionOf({ value: "waiting", age_ms: 0 }, sent);
    expect(ask()).toBe("waiting");
    useAppStore.setState({ backendStatus: "restarting" });
    expect(ask()).toBe("unknown");
  });

  it("連續讀取失敗：和「讀不到最新狀態」同時變成不知道", async () => {
    await open(both("waiting"));
    onState = () => reply(503, { boot_id: "b1", error: "busy" });
    await wait(2000);
    expect(said()).toEqual(["waiting", "waiting"]);
    await wait(2000);
    expect(said()).toEqual(["unknown", "unknown"]);
  });

  it("正在關、已結束、程式不在了：不再說它在等你", async () => {
    onDelete = () => new Promise(() => {});
    await open(both("waiting"));
    await close();
    expect(said()).toEqual(["waiting", "none"]);
    await show({ ...both("waiting"), runs: [{ ...both("waiting").runs[0], ...ended }] });
    expect(said()[0]).toBe("none");
    await show({ ...both("waiting"), runs: [{ ...both("waiting").runs[0], dispatcher: { ...run().dispatcher, alive: false, ...seen("waiting") } }] });
    expect(said()[0]).toBe("none");
  });

  it("中文介面說中文", async () => {
    await act(async () => { await i18n.changeLanguage("zh-TW"); });
    await open(both("not_listed"));
    expect(document.body.textContent!.split("還查不到這個分頁的狀態，可能正在等你確認資料夾信任。切過去看看。")).toHaveLength(3);
  });
});
