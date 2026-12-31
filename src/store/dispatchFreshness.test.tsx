// @vitest-environment jsdom
// 內容太舊時不能操作：斷線、換 port、時鐘跳動、背景服務重啟、回應先後不定。
// 只透過「假的 sidecar 怎麼回」與「能不能操作」判斷，不看 store 內部怎麼記。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import type { DispatchState } from "../lib/dispatchApi";

let app: typeof import("./useAppStore").useAppStore;
let dispatch: typeof import("./useDispatchStore").useDispatchStore;
let poll: typeof import("../lib/dispatchPoll");

const KEY = "fledge.dispatch.pendingEnds";
const HOURS = 3_600_000;

const run = (runId: string) => ({
  run_id: runId, active: true, ended_reason: null,
  dispatcher: { session_id: `d-${runId}`, alive: true, title: "", project_path: "/p", account: "w" },
  proposals: { status: "ok" as const, truncated: false, skipped: 0, items: [] },
  workers: [],
});
const live = (over: Partial<DispatchState> = {}): DispatchState => ({
  enabled: true, boot_id: "b1", config_readable: true, limits: { per_run: 3, total: 6 }, total_active: 0,
  inbox: { status: "absent", truncated: false, skipped: 0, items: [] }, runs: [run("r1")], ...over,
});
const restarted = () => live({ boot_id: "b2" });
const disabled = () => live({ enabled: false, runs: [] });

const reply = (status: number, body: unknown) =>
  ({ ok: status === 200, status, json: async () => body }) as unknown as Response;
const ok = (body: unknown) => reply(200, body);
const busy = () => reply(503, { boot_id: "b1", error: "busy" });
const bootChanged = () => reply(409, { boot_id: "b2", error: "boot_changed" });
const notFound = () => reply(404, { boot_id: "b1", error: "not_found" });
const ended = () => ok({ boot_id: "b1", run_id: "r1", ended: true });

/** 扣住不回的回應，測試決定什麼時候放行。 */
function held() {
  let release!: (r: Response) => void;
  const promise = new Promise<Response>((resolve) => { release = resolve; });
  return { reply: () => promise, release };
}
/** 依送出的順序各扣住一個；超過的一直不回。 */
function heldInOrder(count: number) {
  const each = Array.from({ length: count }, held);
  let next = 0;
  return { each, reply: () => (each[next++] ?? held()).reply() };
}

let onState: (port: string) => Response | Promise<Response>;
let onEnd: () => Response | Promise<Response>;
let asked: string[];          // 每次讀狀態問的是哪個 port
let endsSent: number;

const store = () => dispatch.getState();
const canAct = () => store().canAct();
const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const settle = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });    // 不動計時器
const change = (over: object) => act(async () => { app.setState(over); });
/** 幾個改變擠在同一次畫面更新裡：畫面一次都沒有重畫。 */
const changeAtOnce = (...steps: object[]) => act(async () => { steps.forEach((step) => app.setState(step)); });
/** 斷線又恢復，兩次之間畫面有更新。 */
const blink = async (status = "down") => { await change({ backendStatus: status }); await change({ backendStatus: "up" }); };
const release = async (one: ReturnType<typeof held>, response: Response) => { one.release(response); await wait(); };
/** 只動牆上時間，計時器與單調時間不動。 */
const moveClock = (ms: number) => vi.setSystemTime(Date.now() + ms);
const endLocally = (runId = "r1") => act(async () => { store().endRunLocally(runId); });

async function loadModules() {
  vi.resetModules();
  ({ useAppStore: app } = await import("./useAppStore"));
  ({ useDispatchStore: dispatch } = await import("./useDispatchStore"));
  poll = await import("../lib/dispatchPoll");
  app.setState({ startup: "ready", port: 1, backendStatus: "up", config: null });
}
/** 重新載入畫面：待送的結束從儲存空間來，還沒讀到任何內容。 */
async function reload(pending: { run_id: string; boot_id: string }[]) {
  localStorage.setItem(KEY, JSON.stringify(pending));
  await loadModules();
}
async function start() {
  const hook = renderHook(() => poll.useDispatchPoller());
  await wait();
  return hook;
}

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  asked = [];
  endsSent = 0;
  onState = () => ok(live());
  onEnd = busy;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.endsWith("/end")) {
      endsSent += 1;
      return onEnd();
    }
    const port = /:(\d+)\//.exec(url)![1];
    asked.push(port);
    return onState(port);
  }));
  await loadModules();
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("斷線與換 port", () => {
  it.each([["一小時", HOURS], ["半秒", 500]])("斷線%s，恢復後要讀到新的才能操作", async (_name, ms) => {
    await start();
    expect(canAct()).toBe(true);
    await change({ backendStatus: "down" });
    await wait(ms);
    const fresh = held();
    onState = fresh.reply;
    await change({ backendStatus: "up" });
    await wait();
    expect(canAct()).toBe(false);
    await release(fresh, ok(live()));
    expect(canAct()).toBe(true);
  });

  it.each([["", 0], ["，期間時鐘往回調", -2500]])("斷線之前送出的，恢復之後才到：不能用%s", async (_name, clock) => {
    await start();
    const old = held();
    onState = old.reply;
    await wait(2000);
    moveClock(clock);
    await change({ backendStatus: "down" });
    await wait(500);
    const fresh = held();
    onState = fresh.reply;
    await change({ backendStatus: "up" });
    await wait(3000);
    await release(old, ok(live()));
    expect(canAct()).toBe(false);
    await release(fresh, ok(live()));
    expect(canAct()).toBe(true);
  });

  it("port 換走又換回來：第一次的回應不能用，也不會擋住新的請求", async () => {
    await start();
    const old = held();
    onState = old.reply;
    await wait(2000);
    onState = busy;
    await change({ port: 2 });
    await wait(100);
    const fresh = held();
    onState = fresh.reply;
    const before = asked.length;
    await change({ port: 1 });
    await wait();
    expect(asked.length).toBe(before + 1);
    await release(old, ok(live()));
    expect(canAct()).toBe(false);
    await release(fresh, ok(live()));
    expect(canAct()).toBe(true);
  });

  it.each([
    ["斷線又恢復", [{ backendStatus: "down" }, { backendStatus: "up" }]],
    ["port 換走又換回來", [{ port: 2 }, { port: 1 }]],
  ])("同一次畫面更新內%s：之前送出的不能用", async (_name, steps) => {
    await start();
    const old = held();
    onState = old.reply;
    await wait(2000);
    const fresh = held();
    onState = fresh.reply;
    await changeAtOnce(...steps);
    expect(canAct()).toBe(false);
    await release(old, ok(live()));
    expect(canAct()).toBe(false);
    await wait(100);
    await release(fresh, ok(live()));
    expect(canAct()).toBe(true);
  });

  it("連線狀態一變，不等畫面更新就不能操作；變回來也還不行", async () => {
    await start();
    await act(async () => {
      app.setState({ backendStatus: "suspect" });
      app.setState({ backendStatus: "up" });
      expect(canAct()).toBe(false);
    });
  });

  it("舊連線的失敗不算在新連線上", async () => {
    await start();
    const old = held();
    onState = old.reply;
    await wait(2000);
    onState = () => ok(live());
    await blink();
    await wait();
    await release(old, busy());
    expect(store().failures).toBe(0);
    expect(canAct()).toBe(true);
  });

  it("新內容已經採用，舊連線的回應才到：不蓋掉新的", async () => {
    await start();
    const old = held();
    onState = old.reply;
    await wait(2000);
    onState = () => ok(live({ total_active: 7 }));
    await blink();
    await wait();
    onState = held().reply;
    await release(old, ok(live()));
    expect(store().data!.total_active).toBe(7);
    expect(canAct()).toBe(true);
  });

  it("輪詢的訂閱者當場換了 port：不再問舊的，舊 port 的內容不能用", async () => {
    const ports: Record<string, ReturnType<typeof held>> = { 1: held(), 2: held() };
    onState = (port) => ports[port].reply();
    let isSwitched = false;
    const off = poll.onPoll(() => {
      if (isSwitched) return;
      isSwitched = true;
      app.setState({ port: 2 });
    });
    await start();
    await wait(100);
    await release(ports[1], ok(live()));
    expect(canAct()).toBe(false);
    expect(asked).toEqual(["2"]);
    await release(ports[2], ok(restarted()));
    expect(canAct()).toBe(true);
    off();
  });

  it("重設一定換一段連線：之前送出的不能用", async () => {
    await start();
    const before = store().link;
    await act(async () => { store().resetForSidecar(); });
    expect(store().link).toBeGreaterThan(before);
  });
});

describe("什麼時候要再問、什麼時候不問", () => {
  it("沒啟用、換過 port 又回來：至少再問一次，找得到活著的工作", async () => {
    onState = () => ok(disabled());
    await start();
    onState = busy;
    await change({ port: 2 });
    await wait(10_000);
    onState = () => ok(live());
    const askedFirst = () => asked.filter((port) => port === "1").length;
    const before = askedFirst();
    await change({ port: 1 });
    await wait(100);
    expect(askedFirst()).toBeGreaterThan(before);
    expect(canAct()).toBe(true);
  });

  it("沒啟用：健康檢查抖一下不重問；同一次畫面更新內換走又換回 port 要再問一次", async () => {
    onState = () => ok(disabled());
    await start();
    const before = asked.length;
    await change({ backendStatus: "suspect" });
    await wait(5000);
    await change({ backendStatus: "up" });
    await wait(5000);
    await changeAtOnce({ backendStatus: "suspect" }, { backendStatus: "up" });
    await wait(5000);
    expect(asked.length).toBe(before);
    await changeAtOnce({ port: 2 }, { port: 1 });
    await wait(5000);
    expect(asked.length).toBe(before + 1);
  });

  it("沒啟用、第一次的回應太晚被丟掉：會再問，找得到活著的工作", async () => {
    const first = held();
    onState = first.reply;
    await start();
    moveClock(2 * HOURS);
    onState = () => ok(live());
    await release(first, ok(disabled()));
    await wait(5000);
    expect(asked.length).toBeGreaterThan(1);
    expect(canAct()).toBe(true);
  });

  it("已經問到過而停問，最後那筆太晚回來：不能操作、算一次失敗，不再問", async () => {
    onState = () => ok(disabled());
    await start();
    const last = held();
    onState = last.reply;
    await change({ config: { dispatcher_project: "/p" } });
    await wait(100);
    await change({ config: null });
    moveClock(2 * HOURS);
    await release(last, ok(disabled()));
    await wait(10_000);
    expect(store().failures).toBe(1);
    expect(canAct()).toBe(false);
    expect(asked.length).toBe(2);
  });

  it("舊連線的請求做完時，新連線那一次還在路上：不再疊一個", async () => {
    await start();
    const old = held();
    onState = old.reply;
    await wait(2000);
    onState = held().reply;
    await blink();
    await wait();
    const before = asked.length;
    await release(old, ok(live()));
    await wait(4000);
    expect(asked.length).toBe(before);
  });

  it("輪詢已經收掉，舊回應才到：不再問", async () => {
    const last = held();
    onState = last.reply;
    const { unmount } = await start();
    unmount();
    const before = asked.length;
    await release(last, ok(live()));
    await wait(10_000);
    expect(asked.length).toBe(before);
  });
});

describe("時間", () => {
  /** 直接交給 store 一份多久以前送出的內容。 */
  const apply = (wallMs: number, monoMs = wallMs) => store().applyState(store().epoch, live(), [], {
    port: 1, link: store().link, seq: 1, lang: "en", wall: Date.now() - wallMs, mono: performance.now() - monoMs });

  it("一直沒有回應：6 秒後不能操作", async () => {
    await start();
    onState = held().reply;
    await wait(5900);
    expect(canAct()).toBe(true);
    await wait(200);
    expect(canAct()).toBe(false);
  });

  it("剛好 6 秒還可以，多 1 毫秒不行；剛好 10 秒收下，多 1 毫秒丟掉", async () => {
    await start();
    expect(apply(6000)).toBe(true);
    expect(canAct()).toBe(true);
    expect(apply(6001)).toBe(true);
    expect(canAct()).toBe(false);
    expect(apply(10_000)).toBe(true);
    expect(apply(10_001)).toBe(false);
  });

  it("每 2 秒正常讀到、每次花 300 毫秒：一分鐘內一次都沒有停用", async () => {
    onState = () => new Promise((resolve) => { setTimeout(() => resolve(ok(live())), 300); });
    await start();
    await wait(300);
    const refused: number[] = [];
    for (let i = 0; i < 600; i++) {
      await wait(100);
      if (!canAct()) refused.push(i);
    }
    expect(refused).toEqual([]);
  });

  it("回應花了 8 秒：內容收下，但從送出算起已經太舊", async () => {
    await start();
    const slow = held();
    onState = slow.reply;
    await wait(10_000);
    onState = held().reply;
    await release(slow, ok(live({ total_active: 3 })));
    expect(store().data!.total_active).toBe(3);
    expect(canAct()).toBe(false);
  });

  it("送出後時鐘跳兩小時，舊回應先到：丟掉、算一次失敗，內容與時間不變", async () => {
    await start();
    const old = held();
    onState = old.reply;
    await wait(2000);
    const { sent } = store();
    moveClock(2 * HOURS);
    old.release(ok(live({ total_active: 5 })));
    await settle();
    expect(store().data!.total_active).toBe(0);
    expect(store().sent).toBe(sent);
    expect(store().failures).toBe(1);
    expect(canAct()).toBe(false);
  });

  it("路上超過 10 秒，但牆上時間被往回調：看單調時間，丟掉", async () => {
    await start();
    expect(apply(3000, 10_001)).toBe(false);
  });

  it("時鐘往回調很多：不能操作，下一次讀到就恢復", async () => {
    await start();
    moveClock(-60_000);
    expect(canAct()).toBe(false);
    await wait(2000);
    expect(canAct()).toBe(true);
  });

  it("還沒過期就往回調：真的過了 6 秒仍然不能操作", async () => {
    await start();
    onState = held().reply;
    await wait(3000);
    moveClock(-2500);
    expect(canAct()).toBe(true);
    await wait(3200);
    expect(canAct()).toBe(false);
  });

  it("判定太舊之後時鐘才調回來：不會又能操作，讀到新的才行", async () => {
    await start();
    await wait(1000);
    const fresh = held();
    onState = fresh.reply;
    moveClock(2 * HOURS);
    expect(canAct()).toBe(false);
    moveClock(-2 * HOURS);
    expect(canAct()).toBe(false);
    await wait(1000);
    await release(fresh, ok(live()));
    expect(canAct()).toBe(true);
  });

  it("時鐘跳走又跳回，中間只有輪詢經過、沒有人問能不能操作：一樣不能操作", async () => {
    await start();
    onState = held().reply;
    await wait(1000);
    moveClock(2 * HOURS);
    await wait(1000);
    moveClock(-2 * HOURS);
    expect(canAct()).toBe(false);
  });

  it("採用時已經太舊，還沒有人問、時鐘就調回來：一樣不能操作", async () => {
    await start();
    expect(apply(8000, 1000)).toBe(true);
    moveClock(-7000);
    expect(canAct()).toBe(false);
  });
});

describe("背景服務換了一次啟動", () => {
  const pending = (runId: string, bootId: string) => ({ run_id: runId, boot_id: bootId });

  it("結束收到 boot_changed、狀態一直忙：立刻不能操作、不再重送、繼續問；讀到新的才恢復", async () => {
    await start();
    const end = held();
    onEnd = end.reply;
    await endLocally();
    await wait(2000);
    expect(endsSent).toBe(1);
    expect(canAct()).toBe(true);
    onState = busy;
    end.release(bootChanged());
    await settle();
    expect(canAct()).toBe(false);
    expect(store().data).toBeNull();
    const before = asked.length;
    await wait(6000);
    expect(endsSent).toBe(1);
    expect(asked.length).toBeGreaterThan(before);
    expect(canAct()).toBe(false);
    onState = () => ok(restarted());
    await wait(2000);
    expect(canAct()).toBe(true);
    expect(store().pendingEnds).toEqual([]);
  });

  it("收到 boot_changed 之後的每一次通知，都已經不能操作", async () => {
    onState = () => ok(live({ runs: [run("r1"), run("r2")] }));
    await start();
    const end = held();
    onEnd = end.reply;
    await endLocally();
    await wait(2000);
    onState = held().reply;
    expect(store().isRunOperable("r2")).toBe(true);
    const seen: boolean[] = [];
    const off = dispatch.subscribe(() => { seen.push(canAct() || store().isRunOperable("r2")); });
    end.release(bootChanged());
    await settle();
    off();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).not.toContain(true);
  });

  it("三筆同時收到 boot_changed，之後結束連不上、狀態一直忙：三筆都不再送", async () => {
    await reload(["r7", "r8", "r9"].map((id) => pending(id, "b1")));
    const ends = heldInOrder(3);
    onEnd = ends.reply;
    onState = busy;
    await start();
    expect(endsSent).toBe(3);
    onEnd = () => Promise.reject(new TypeError("Failed to fetch"));
    ends.each.forEach((one) => one.release(bootChanged()));
    await wait();
    const before = asked.length;
    await wait(6100);
    expect(endsSent).toBe(3);
    expect(asked.length).toBeGreaterThan(before);
    expect(canAct()).toBe(false);
  });

  it("重新載入後有三筆舊的待送：很快清完，讀到新的就能操作，之後不再送", async () => {
    onEnd = bootChanged;
    onState = () => ok(restarted());
    await reload(["r7", "r8", "r9"].map((id) => pending(id, "b1")));
    await start();
    await wait(100);
    expect(store().pendingEnds).toEqual([]);
    expect(canAct()).toBe(true);
    const before = [endsSent, asked.length];
    await wait(1000);
    expect([endsSent, asked.length]).toEqual(before);
  });

  it("抖動期間才收到 boot_changed：恢復後不再送，讀到新的就清掉", async () => {
    await reload([pending("r9", "b1")]);
    const end = held();
    onEnd = end.reply;
    onState = busy;
    await start();
    await change({ backendStatus: "suspect" });
    await release(end, bootChanged());
    await change({ backendStatus: "up" });
    await wait(4000);
    expect(endsSent).toBe(1);
    onState = () => ok(restarted());
    await wait(2000);
    expect(store().pendingEnds).toEqual([]);
    expect(endsSent).toBe(1);
  });

  it("還沒讀到任何內容就收到 boot_changed：之前送出的狀態晚到也不能用", async () => {
    await reload([pending("r9", "b1")]);
    const end = held();
    const states = heldInOrder(2);
    onEnd = end.reply;
    onState = states.reply;
    await start();
    await release(end, bootChanged());
    await release(states.each[0], ok(live()));
    expect(canAct()).toBe(false);
    expect(store().data).toBeNull();
    onState = () => ok(restarted());
    await wait(2000);
    expect(canAct()).toBe(true);
    expect(store().data?.boot_id).toBe("b2");
  });

  it("兩筆待送屬於不同啟動，第二筆的 boot_changed 在重讀之後才到：路上那份舊的不能用", async () => {
    await reload([pending("r8", "b0"), pending("r9", "b1")]);
    const ends = heldInOrder(2);
    const states = heldInOrder(3);
    onEnd = ends.reply;
    onState = states.reply;
    await start();
    await release(ends.each[0], bootChanged());
    await release(states.each[0], busy());
    await wait(2000);
    await release(ends.each[1], bootChanged());
    await release(states.each[1], ok(live()));
    expect(canAct()).toBe(false);
    expect(store().data).toBeNull();
    onState = () => ok(restarted());
    await release(states.each[2], ok(restarted()));
    await wait(4000);
    expect(canAct()).toBe(true);
    expect(store().data?.boot_id).toBe("b2");
  });

  it("短斷線之前送出的結束，恢復後才收到 boot_changed：路上那份舊的不能用", async () => {
    await reload([pending("r9", "b1")]);
    const end = held();
    const states = heldInOrder(2);
    onEnd = end.reply;
    onState = states.reply;
    await start();
    await blink();
    await wait();
    await release(end, bootChanged());
    await release(states.each[1], ok(live()));
    expect(canAct()).toBe(false);
    onState = () => ok(restarted());
    await wait(2000);
    expect(canAct()).toBe(true);
  });

  it("還沒有內容時收到 boot_changed，路上的其實是新的那次：照樣採用，不必重問", async () => {
    await reload([pending("r9", "b1")]);
    const states = heldInOrder(1);
    onState = states.reply;
    onEnd = bootChanged;
    await start();
    const before = asked.length;
    await release(states.each[0], ok(restarted()));
    expect(canAct()).toBe(true);
    expect(asked.length).toBe(before);
  });

  it("已重讀過，之前那段連線的 boot_changed 才到：那次啟動就是不在了，照樣作廢", async () => {
    await start();
    const end = held();
    onEnd = end.reply;
    await endLocally();
    await wait(2000);
    await blink();
    await wait();
    expect(canAct()).toBe(true);
    const fresh = held();
    onState = fresh.reply;
    const before = endsSent;
    await release(end, bootChanged());
    expect(canAct()).toBe(false);
    expect(store().data).toBeNull();
    await wait(2000);
    expect(canAct()).toBe(false);
    expect(endsSent).toBe(before);
    await release(fresh, ok(restarted()));
    expect(canAct()).toBe(true);
    expect(store().pendingEnds).toEqual([]);
  });

  it("已經讀到新的那次啟動，舊的 boot_changed 才到：不重設", async () => {
    await start();
    const end = held();
    onEnd = end.reply;
    await endLocally();
    await wait(2000);
    onState = () => ok(restarted());
    await wait(4100);
    const { epoch } = store();
    await release(end, bootChanged());
    expect(store().epoch).toBe(epoch);
    expect(store().data?.boot_id).toBe("b2");
  });

  it("另一個 port 說那次啟動不在：不再對它送；換回來它還活著，照樣能用、會再送，那一輪始終不能操作", async () => {
    await reload([pending("r1", "b1")]);
    await start();
    expect(store().isRunOperable("r1")).toBe(false);
    onEnd = bootChanged;
    onState = busy;
    await change({ port: 2 });
    await wait(100);
    const before = endsSent;
    await wait(6000);
    expect(endsSent).toBe(before);
    expect(store().pendingEnds).toEqual([pending("r1", "b1")]);
    onEnd = busy;
    onState = () => ok(live());
    await change({ port: 1 });
    await wait(100);
    expect(canAct()).toBe(true);
    expect(store().isRunOperable("r1")).toBe(false);
    expect(endsSent).toBeGreaterThan(before);
    onEnd = ended;
    await wait(2000);
    expect(store().pendingEnds).toEqual([]);
    expect(store().isRunOperable("r1")).toBe(false);
  });

  it("另一輪還在進行的：斷線、過期、啟動失效之後一樣不能操作", async () => {
    const both = () => ok(live({ runs: [run("r1"), run("r2")] }));
    const isOperable = () => store().isRunOperable("r2");
    const recover = async () => {
      onState = both;
      await blink();
      await wait();
      expect(isOperable()).toBe(true);
      onState = held().reply;
    };
    onState = both;
    await start();
    await recover();
    await change({ backendStatus: "down" });
    expect(isOperable()).toBe(false);
    await change({ backendStatus: "up" });
    expect(isOperable()).toBe(false);
    await recover();
    await wait(6001);
    expect(isOperable()).toBe(false);
    await recover();
    await act(async () => {
      store().bootIsGone(1, "b1");
      expect(isOperable()).toBe(false);
    });
  });
});

describe("待送的結束", () => {
  it("一直忙：留著、一直重送，那一輪不能操作；成功之後才移除", async () => {
    await start();
    await endLocally();
    await wait(6000);
    expect(endsSent).toBeGreaterThanOrEqual(3);
    expect(store().pendingEnds).toHaveLength(1);
    expect(store().isRunOperable("r1")).toBe(false);
    onEnd = ended;
    await wait(2000);
    expect(store().pendingEnds).toEqual([]);
    expect(store().isRunOperable("r1")).toBe(false);
  });

  it.each([["已結束", ended], ["沒有這一輪", notFound]])("抖動期間得到答案（%s）：認這個答案，恢復後不再送", async (_name, answer) => {
    await start();
    const end = held();
    onEnd = end.reply;
    await endLocally();
    await wait(2000);
    await change({ backendStatus: "suspect" });
    await release(end, answer());
    expect(store().pendingEnds).toEqual([]);
    await change({ backendStatus: "up" });
    await wait(6000);
    expect(endsSent).toBe(1);
    expect(store().isRunOperable("r1")).toBe(false);
  });

  it("還沒得到答案就恢復：不疊著再送；答案回來就清掉", async () => {
    await start();
    const end = held();
    onEnd = end.reply;
    await endLocally();
    await wait(2000);
    await blink("suspect");
    await wait(4000);
    expect(endsSent).toBe(1);
    await release(end, ended());
    expect(store().pendingEnds).toEqual([]);
    await wait(4000);
    expect(endsSent).toBe(1);
  });

  it("只移除編號與啟動都相同的那一筆", async () => {
    await reload([{ run_id: "r9", boot_id: "b0" }, { run_id: "r9", boot_id: "b1" }]);
    store().confirmEnd({ run_id: "r9", boot_id: "b0" });
    expect(store().pendingEnds).toEqual([{ run_id: "r9", boot_id: "b1" }]);
  });

  it("存不進去：不等下一輪立刻送，提醒留到確認為止；存得進去的照平常的節奏送", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    onState = () => ok(live({ runs: [run("r1"), run("r2")] }));
    await start();
    await wait(500);
    await endLocally("r2");
    await settle();
    expect(endsSent).toBe(0);
    expect(store().isEndUnsaved).toBe(false);
    const setItem = vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("quota"); });
    await endLocally("r1");
    await settle();
    expect(endsSent).toBe(2);                       // 兩筆都存不進去了，一起送
    expect(store().isEndUnsaved).toBe(true);
    await wait(4000);
    expect(store().isEndUnsaved).toBe(true);        // 一直忙，還沒確認
    onEnd = notFound;
    await wait(2000);
    expect(store().pendingEnds).toEqual([]);
    expect(store().isEndUnsaved).toBe(false);
    setItem.mockRestore();
  });

  it("其中一筆確認時又存得進去了：提醒消失，另一筆留在儲存空間裡", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const setItem = vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("quota"); });
    await start();
    await endLocally("r1");
    await endLocally("r2");
    expect(store().isEndUnsaved).toBe(true);
    setItem.mockRestore();
    await act(async () => { store().confirmEnd({ run_id: "r1", boot_id: "b1" }); });
    expect(store().isEndUnsaved).toBe(false);
    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual([{ run_id: "r2", boot_id: "b1" }]);
  });
});
