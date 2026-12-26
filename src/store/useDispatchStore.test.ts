// @vitest-environment jsdom
// 調度的狀態、輪詢，以及 App 兩條重啟路徑的接線
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import { createElement } from "react";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: () => Promise.reject(new Error("no tauri")) }));
// 只有 App 接線那幾條會掛整個 App：重量級子樹換成空殼
vi.mock("../components/Sidebar", () => ({ Sidebar: () => null }));
vi.mock("../components/Workspace", () => ({ Workspace: () => null }));
vi.mock("../components/Settings", () => ({ Settings: () => null }));
vi.mock("../components/ProjectPicker", () => ({ ProjectPicker: () => null }));
vi.mock("../components/VaultWorkspaceDialog", () => ({ VaultWorkspaceDialog: () => null }));
vi.mock("../components/Onboarding", () => ({ Onboarding: () => null }));

import { invoke } from "@tauri-apps/api/core";
import i18n from "../i18n";
import type { DispatchState } from "../lib/dispatchApi";
import type { AppConfigData } from "../lib/sidecar";

// 每條測試重新載入模組：store 有模組層的狀態，「重新載入畫面」也靠這個模擬
let useAppStore: typeof import("./useAppStore").useAppStore;
let useDispatchStore: typeof import("./useDispatchStore").useDispatchStore;
let poll: typeof import("../lib/dispatchPoll");

async function loadModules() {
  vi.resetModules();
  ({ useAppStore } = await import("./useAppStore"));
  ({ useDispatchStore } = await import("./useDispatchStore"));
  poll = await import("../lib/dispatchPoll");
}

const KEY = "fledge.dispatch.pendingEnds";
const stored = () => JSON.parse(localStorage.getItem(KEY) ?? "[]");
const s = () => useDispatchStore.getState();
const sent = () => ({ port: useAppStore.getState().port ?? 0, link: s().link, seq: 1, lang: "en" as const, wall: Date.now(), mono: performance.now() });

const config = (dispatcher?: string): AppConfigData => ({
  version: 1, roots: [], accounts: {}, manual_projects: [], project_overrides: {}, ui: { theme: "nightfall" },
  ...(dispatcher === undefined ? {} : { dispatcher_project: dispatcher }),
});

const run = (runId: string, active = true) => ({
  run_id: runId, active, ended_reason: null,
  dispatcher: { session_id: "s", alive: true, project_path: "/p/demo", account: "work" },
  proposals: { status: "ok" as const, truncated: false, skipped: 0, items: [] },
  workers: [],
});

const state = (over: Partial<DispatchState> = {}): DispatchState => ({
  enabled: false, boot_id: "b1", config_readable: true, limits: { per_run: 3, total: 6 }, total_active: 0,
  inbox: { status: "absent", truncated: false, skipped: 0, items: [] }, runs: [], ...over,
});
const live = (over: Partial<DispatchState> = {}) => state({ enabled: true, runs: [run("r1")], ...over });

const reply = (status: number, body: unknown) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;

// 假 sidecar：測試改 `onState`／`onEnd` 決定下一次怎麼回
let onState: () => Response | Promise<Response>;
let onEnd: () => Response | Promise<Response>;
let calls: { url: string; init?: RequestInit }[];
const stateCalls = () => calls.filter((c) => c.url.includes("/api/dispatch/state"));
const endCalls = () => calls.filter((c) => c.url.endsWith("/end"));

const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => { resolve = r; });
  return { promise, resolve };
}

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  calls = [];
  onState = () => reply(200, state());
  onEnd = () => reply(200, { boot_id: "b1", run_id: "r1", ended: true });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.includes("/api/dispatch/state")) return onState();
    if (url.endsWith("/end")) return onEnd();
    if (url.endsWith("/api/health")) return reply(200, { ok: true, version: "t", claude_found: true });
    if (url.endsWith("/api/config")) return reply(200, config());
    return reply(200, { projects: [], permissionError: false });
  }));
  await loadModules();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(invoke).mockReset();
});

/** 掛上輪詢；預設是啟動完成、已經連上 sidecar、沒設定調度專案。 */
async function startPoller(app: Partial<ReturnType<typeof useAppStore.getState>> = {}) {
  useAppStore.setState({ startup: "ready", port: 1234, backendStatus: "up", config: config(), ...app });
  const hook = renderHook(() => poll.useDispatchPoller());
  await tick();
  return hook;
}

describe("store", () => {
  beforeEach(() => useAppStore.setState({ backendStatus: "up" }));

  it("舊 epoch 的回應被丟掉；epoch 相同但 boot_id 不同也被丟掉，並清掉進行中的動作", () => {
    s().applyState(0, live(), s().pendingEnds, sent());
    expect(s().isCurrent(0, "b1")).toBe(true);
    s().resetForSidecar();
    s().applyState(0, live(), s().pendingEnds, sent());                  // 舊 epoch
    expect(s().data).toBeNull();

    s().applyState(1, live(), s().pendingEnds, sent());
    expect(s().isCurrent(1, "b1")).toBe(true);
    expect(s().isCurrent(1, "b2")).toBe(false);
    s().applyState(1, live({ boot_id: "b2" }), s().pendingEnds, sent()); // 同一個 epoch 內 boot_id 變了
    expect(s().epoch).toBe(2);
    expect(s().data).toBeNull();
    expect(s().isCurrent(1, "b1")).toBe(false);         // 先前送出的動作一律不再套用
    expect(s().canAct()).toBe(false);
    s().applyState(2, live({ boot_id: "b2" }), s().pendingEnds, sent());
    expect(s().data?.boot_id).toBe("b2");
  });

  it("backendStatus 變成 down，即使輪詢還沒失敗，canAct 也是 false", () => {
    s().applyState(0, live(), s().pendingEnds, sent());
    expect(s().canAct()).toBe(true);
    for (const status of ["suspect", "down", "restarting"] as const) {
      useAppStore.setState({ backendStatus: status });
      expect(s().failures).toBe(0);
      expect(s().canAct()).toBe(false);
      expect(s().isRunOperable("r1")).toBe(false);
    }
  });

  it("輪詢失敗一次：內容保留、不可操作；連續兩次才標示讀取失敗；恢復後可操作", async () => {
    const { READ_FAILED_AFTER } = await import("./useDispatchStore");
    s().applyState(0, live(), s().pendingEnds, sent());
    s().recordFailure(0, s().link);
    expect(s().data?.runs).toHaveLength(1);
    expect(s().canAct()).toBe(false);
    expect(s().failures >= READ_FAILED_AFTER).toBe(false);
    s().recordFailure(0, s().link);
    expect(s().failures >= READ_FAILED_AFTER).toBe(true);
    s().applyState(0, live(), s().pendingEnds, sent());
    expect(s().failures).toBe(0);
    expect(s().canAct()).toBe(true);
  });

  it("輪詢失敗時內容與時間都不變，不變成空清單", () => {
    vi.setSystemTime(1000);
    s().applyState(0, live(), s().pendingEnds, sent());
    vi.setSystemTime(9000);
    s().recordFailure(0, s().link);
    s().recordFailure(0, s().link);
    expect(s().sent?.wall).toBe(1000);
    expect(s().data?.runs.map((r) => r.run_id)).toEqual(["r1"]);
    s().recordFailure(7, s().link);                     // 舊 epoch 的失敗不算
    expect(s().failures).toBe(2);
  });

  it("isRunOperable 只認還在進行、沒被本地結束的那一輪", () => {
    s().applyState(0, live({ runs: [run("r1"), run("r2", false)] }), s().pendingEnds, sent());
    expect(s().isRunOperable("r1")).toBe(true);
    expect(s().isRunOperable("r2")).toBe(false);
    expect(s().isRunOperable("nope")).toBe(false);
    s().endRunLocally("r1");
    expect(s().isRunOperable("r1")).toBe(false);
    expect(stored()).toEqual([{ run_id: "r1", boot_id: "b1" }]);
    s().endRunLocally("r1");                            // 重複呼叫不重複排
    expect(stored()).toHaveLength(1);
  });

  it("重設之後本地結束與待送的關閉都還在；boot_id 換掉才清", () => {
    s().applyState(0, live(), s().pendingEnds, sent());
    s().endRunLocally("r1");
    s().resetForSidecar();
    expect(s().pendingEnds).toEqual([{ run_id: "r1", boot_id: "b1" }]);   // 還沒確認的要繼續送
    s().applyState(1, live(), s().pendingEnds, sent());
    expect(s().isRunOperable("r1")).toBe(false);
    s().confirmEnd({ run_id: "r1", boot_id: "b1" });    // 待送清單沒了，只剩本地結束擋著
    s().resetForSidecar();
    s().applyState(2, live(), s().pendingEnds, sent());                  // 重啟失敗、其實是同一個 sidecar
    expect(s().isRunOperable("r1")).toBe(false);
    s().resetForSidecar();
    s().applyState(3, live({ boot_id: "b2" }), s().pendingEnds, sent());
    expect(s().localEnded).toEqual([]);
    expect(stored()).toEqual([]);
  });

  it("還沒讀到狀態就結束的那一輪：先排著；讀到時補上啟動編號，同一刻就不可操作", async () => {
    s().endRunLocally("r1");
    s().endRunLocally("r1");
    expect(stored()).toEqual([{ run_id: "r1", boot_id: null }]);
    await loadModules();                                // 重新載入畫面：只剩 localStorage 那一份
    useAppStore.setState({ backendStatus: "up" });
    expect(s().localEnded).toEqual([]);
    const seen: boolean[] = [];
    const off = useDispatchStore.subscribe(() => seen.push(s().isRunOperable("r1")));
    s().applyState(0, live({ runs: [run("r1"), run("r2")] }), s().pendingEnds, sent());
    off();
    expect(seen).toEqual([false]);
    expect(s().isRunOperable("r2")).toBe(true);
    expect(stored()).toEqual([{ run_id: "r1", boot_id: "b1" }]);
    expect(s().pendingEnds).toEqual(stored());
  });

  it("還沒讀到狀態就結束的那一輪：狀態裡沒有它就清掉，其他待送的不動", async () => {
    localStorage.setItem(KEY, JSON.stringify([{ run_id: "r1", boot_id: "b1" }, { run_id: "gone", boot_id: null }]));
    await loadModules();                                // 第一筆是舊格式，照樣讀得懂
    expect(s().pendingEnds).toHaveLength(2);
    s().applyState(0, live(), s().pendingEnds, sent());
    expect(stored()).toEqual([{ run_id: "r1", boot_id: "b1" }]);
    expect(s().pendingEnds).toEqual(stored());
  });

  it("狀態裡沒有那一輪：送出請求時就在清單裡的才清掉，之後才排進來的留著", () => {
    s().endRunLocally("before");
    const asked = s().pendingEnds;                      // 這時送出請求
    s().endRunLocally("after");
    s().applyState(0, state({ enabled: true }), asked, sent());
    expect(stored()).toEqual([{ run_id: "after", boot_id: null }]);
    expect(s().pendingEnds).toEqual(stored());
    s().applyState(0, state({ enabled: true }), s().pendingEnds, sent());
    expect(stored()).toEqual([]);                       // 下一次的回應還是沒有，才算不在了
  });

  it("較舊的回應裡有那一輪：剛排進來的也照樣補上啟動編號", () => {
    const asked = s().pendingEnds;
    s().endRunLocally("r1");
    s().applyState(0, live(), asked, sent());
    expect(stored()).toEqual([{ run_id: "r1", boot_id: "b1" }]);
    expect(s().isRunOperable("r1")).toBe(false);
  });

  it("送出請求時還在、中間已經確認的：不可操作，也不放回清單；別次啟動的不算", async () => {
    localStorage.setItem(KEY, JSON.stringify([{ run_id: "r1", boot_id: "b1" }, { run_id: "r2", boot_id: "old" }]));
    await loadModules();
    useAppStore.setState({ backendStatus: "up" });
    const asked = s().pendingEnds;
    s().confirmEnd({ run_id: "r1", boot_id: "b1" });
    s().confirmEnd({ run_id: "r2", boot_id: "old" });
    const seen: boolean[] = [];
    const off = useDispatchStore.subscribe(() => seen.push(s().isRunOperable("r1")));
    s().applyState(0, live({ runs: [run("r1"), run("r2")] }), asked, sent());
    off();
    expect(seen).toEqual([false]);
    expect(s().localEnded).toEqual(["r1"]);
    expect(stored()).toEqual([]);
  });

  it("run_id 不是 sidecar 會產生的格式就丟掉，其他筆留著", async () => {
    const good = { run_id: "a-1", boot_id: "b1" };
    const bad = ["", "A", "a_b", "a/b", "a\n", "r\ud800", "a".repeat(33)].map((id) => ({ run_id: id, boot_id: "b1" }));
    const longest = { run_id: "a".repeat(32), boot_id: null };
    localStorage.setItem(KEY, JSON.stringify([...bad, good, longest]));
    await loadModules();
    expect(s().pendingEnds).toEqual([good, longest]);
  });

  it("localStorage 裡的內容壞掉時當成沒有待送的關閉", async () => {
    for (const bad of ["{", "{}", '[1,null,{"run_id":2,"boot_id":"b1"},{"run_id":"r1"},{"run_id":"r1","boot_id":3}]']) {
      localStorage.setItem(KEY, bad);
      await loadModules();
      expect(s().pendingEnds).toEqual([]);
    }
  });
});

describe("輪詢", () => {
  it("沒設定時，拿到一次成功回應後就停；設定後開始輪詢", async () => {
    await startPoller();
    expect(stateCalls()).toHaveLength(1);
    expect(stateCalls()[0].url).toBe(`http://127.0.0.1:1234/api/dispatch/state?lang=${i18n.language}`);
    await tick(10_000);
    expect(stateCalls()).toHaveLength(1);
    act(() => useAppStore.setState({ config: config("/p/demo") }));
    await tick();
    expect(stateCalls()).toHaveLength(2);               // 立刻，不等下一個 2 秒
    await tick(poll.POLL_INTERVAL_MS * 3);
    expect(stateCalls()).toHaveLength(5);
  });

  it("沒啟用、已經成功問過一次：連線狀態抖一下再恢復，不重問", async () => {
    await startPoller();
    act(() => useAppStore.setState({ backendStatus: "suspect" }));
    await tick(5000);
    act(() => useAppStore.setState({ backendStatus: "up" }));
    await tick(10_000);
    expect(stateCalls()).toHaveLength(1);
  });

  it.each([["連線抖了一下", false], ["輪詢已經卸載", true]])(
    "%s，之前送出的讀取才回來：不會多出一個沒人收的計時器", async (_name, isUnmounted) => {
      const first = deferred();
      onState = () => first.promise;
      const hook = await startPoller();
      if (isUnmounted) {
        hook.unmount();
      } else {
        act(() => useAppStore.setState({ backendStatus: "suspect" }));
        await tick(500);                                  // 錯開，多出來的計時器才看得到
        act(() => useAppStore.setState({ backendStatus: "up" }));
      }
      await tick();
      onState = () => reply(200, live());
      first.resolve(reply(200, live()));
      await tick();
      expect(s().data?.enabled).toBe(true);
      await tick(700);
      const asked = stateCalls().length;
      await tick(poll.POLL_INTERVAL_MS * 3);
      expect(stateCalls()).toHaveLength(asked + (isUnmounted ? 0 : 3));
    });

  it("條件成立到不成立、再成立，每次重新開始都只多問一次，不會疊出兩個計時器", async () => {
    await startPoller();
    for (const expected of [2, 4]) {
      act(() => useAppStore.setState({ config: config("/p/demo") }));
      await tick();
      expect(stateCalls()).toHaveLength(expected);
      await tick(poll.POLL_INTERVAL_MS);
      expect(stateCalls()).toHaveLength(expected + 1);
      act(() => useAppStore.setState({ config: config() }));
      await tick(10_000);
      expect(stateCalls()).toHaveLength(expected + 1);
    }
  });

  it("沒設定、第一次請求失敗 → 繼續問到成功；成功後發現有活著的工作就持續輪詢", async () => {
    onState = () => { throw new TypeError("Load failed"); };
    await startPoller({ config: null });                // 首次使用：設定檔還不存在
    await tick(poll.POLL_INTERVAL_MS * 2);
    expect(stateCalls()).toHaveLength(3);
    expect(s().failures).toBe(3);
    expect(s().data).toBeNull();
    onState = () => reply(200, live());
    await tick(poll.POLL_INTERVAL_MS);
    expect(s().canAct()).toBe(true);
    await tick(poll.POLL_INTERVAL_MS * 3);
    expect(stateCalls()).toHaveLength(7);
  });

  it("空的 store、空的設定、sidecar 還有活著的工作 → 開始輪詢，資料可用", async () => {
    onState = () => reply(200, live());
    await startPoller();
    expect(s().isRunOperable("r1")).toBe(true);
    await tick(poll.POLL_INTERVAL_MS * 2);
    expect(stateCalls()).toHaveLength(3);
  });

  it("詢問時帶目前介面的語言；zh-TW 以外一律帶 en", async () => {
    const { default: current } = await import("../i18n");   // 輪詢用的那一份（模組每條測試重載）
    const original = current.language;
    try {
      onState = () => reply(200, live());
      await current.changeLanguage("zh-TW");
      await startPoller();
      for (const [language, lang] of [["zh-TW", "zh-TW"], ["en", "en"], ["ja", "en"]]) {
        await act(async () => { await current.changeLanguage(language); });
        await tick(poll.POLL_INTERVAL_MS);
        expect(current.language).toBe(language);
        expect(stateCalls()[stateCalls().length - 1].url).toMatch(new RegExp(`lang=${lang}$`));
      }
    } finally {
      await current.changeLanguage(original);
    }
  });

  it("舊請求在重設後才回來，不會解除新請求的「進行中」", async () => {
    const first = deferred();
    onState = () => first.promise;
    await startPoller({ config: config("/p/demo") });
    onState = () => new Promise<Response>(() => {});
    act(() => s().resetForSidecar());
    await tick();
    expect(stateCalls()).toHaveLength(2);
    first.resolve(reply(200, live()));
    await tick(poll.POLL_INTERVAL_MS * 3);
    expect(stateCalls()).toHaveLength(2);
  });

  it("port 換掉後，舊 port 的回應一瞬間都不套用", async () => {
    const first = deferred();
    onState = () => first.promise;
    await startPoller();
    onState = () => new Promise<Response>(() => {});
    act(() => useAppStore.setState({ port: 4321 }));
    await tick();
    expect(stateCalls()).toHaveLength(2);
    const seen: (string | undefined)[] = [];
    const off = useDispatchStore.subscribe((next) => seen.push(next.data?.boot_id));
    first.resolve(reply(200, live({ boot_id: "old" })));
    await tick();
    off();
    expect(seen).not.toContain("old");
    expect(s().data).toBeNull();
  });

  it("重設之後、下一次回應之前關掉的那一輪，照樣排入並送出 /end", async () => {
    onState = () => reply(200, live());
    await startPoller();
    onState = () => new Promise<Response>(() => {});
    act(() => s().resetForSidecar());
    await tick();
    expect(s().data).toBeNull();
    act(() => s().endRunLocally("r1"));
    expect(stored()).toEqual([{ run_id: "r1", boot_id: "b1" }]);
    await tick(poll.POLL_INTERVAL_MS);
    expect(endCalls()).toHaveLength(1);
    expect(endCalls()[0].url).toBe("http://127.0.0.1:1234/api/dispatch/runs/r1/end");
    expect(JSON.parse(endCalls()[0].init!.body as string)).toEqual({ boot_id: "b1" });
  });

  it.each([["畫面沒有重新載入", false], ["重新載入過畫面", true]])(
    "讀到狀態之前就關掉總調度（%s）：繼續問，讀到後送一次 /end，從頭到尾不可操作", async (_name, isReloaded) => {
      onState = () => { throw new TypeError("Load failed"); };
      let hook = await startPoller();
      act(() => poll.notifyDispatcherClosed("r1"));
      if (isReloaded) {
        hook.unmount();
        await loadModules();
        hook = await startPoller();
      }
      const seen: boolean[] = [];
      useDispatchStore.subscribe(() => seen.push(s().isRunOperable("r1")));
      await tick(poll.POLL_INTERVAL_MS * 2);
      expect(endCalls()).toHaveLength(0);                 // 不知道是哪一次啟動，不能送
      const asked = stateCalls().length;
      await tick(poll.POLL_INTERVAL_MS);
      expect(stateCalls()).toHaveLength(asked + 1);       // 沒設定調度專案也要問到讀到為止
      onState = () => reply(200, live());
      await tick(poll.POLL_INTERVAL_MS * 4);
      expect(endCalls().map((c) => [c.url, c.init!.body])).toEqual([
        ["http://127.0.0.1:1234/api/dispatch/runs/r1/end", JSON.stringify({ boot_id: "b1" })]]);
      expect(stored()).toEqual([]);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen).not.toContain(true);
      expect(s().canAct()).toBe(true);                    // 其他的可以操作，不是整個停住
      hook.unmount();
    });

  it("讀到狀態之前就關掉、狀態裡沒有那一輪：清掉，不送 /end", async () => {
    onState = () => { throw new TypeError("Load failed"); };
    await startPoller();
    act(() => poll.notifyDispatcherClosed("gone"));
    onState = () => reply(200, live());
    await tick(poll.POLL_INTERVAL_MS * 3);
    expect(s().canAct()).toBe(true);
    expect(stored()).toEqual([]);
    expect(endCalls()).toHaveLength(0);
  });

  // 從掛上分頁、使用者關掉分頁到輪詢，整條接起來
  const openAndClose = async () => {
    const app = useAppStore.getState();
    const id = app.attachSession({ sessionId: "s", projectPath: "/p/demo", account: "work", title: "總調度",
      role: "dispatcher", runId: "r1", ws: null, reattach: false, activate: true });
    await act(async () => { await app.closeTab(id); });
  };
  const watch = () => {
    const seen: boolean[] = [];
    useDispatchStore.subscribe(() => seen.push(s().isRunOperable("r1")));
    return seen;
  };

  it.each([["畫面沒有重新載入", false], ["舊回應之後重新載入畫面", true]])(
    "開工之前送出的讀取，關掉之後才回來：待送的還在，下一次讀到就送一次 /end（%s）", async (_name, isReloaded) => {
      const first = deferred();
      onState = () => first.promise;
      onEnd = () => {
        onState = () => reply(200, live({ runs: [run("r1", false)] }));
        return reply(200, { boot_id: "b1", run_id: "r1", ended: true });
      };
      let hook = await startPoller();
      let seen = watch();
      await openAndClose();
      onState = () => reply(200, live());
      first.resolve(reply(200, state({ enabled: true })));     // 那時還沒有這一輪
      await tick();
      expect(s().data?.runs).toEqual([]);
      expect(stored()).toEqual([{ run_id: "r1", boot_id: null }]);
      expect(endCalls()).toHaveLength(0);
      if (isReloaded) {
        expect(seen).not.toContain(true);
        hook.unmount();
        await loadModules();
        seen = watch();
        hook = await startPoller();
      }
      await tick(poll.POLL_INTERVAL_MS * 4);
      expect(endCalls().map((c) => [c.url, c.init!.body])).toEqual([
        ["http://127.0.0.1:1234/api/dispatch/runs/r1/end", JSON.stringify({ boot_id: "b1" })]]);
      expect(stored()).toEqual([]);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen).not.toContain(true);

      hook.unmount();                                          // 結束之後再重新載入
      await loadModules();
      hook = await startPoller();
      expect(s().canAct()).toBe(true);
      expect(s().isRunOperable("r1")).toBe(false);
      hook.unmount();
    });

  it("重新載入後 /end 先確認、送出較早的讀取才回來說還在進行：不可操作，/end 不重送", async () => {
    onState = () => { throw new TypeError("Load failed"); };
    const before = await startPoller();
    await openAndClose();
    onState = () => reply(200, live());
    await tick(poll.POLL_INTERVAL_MS);
    expect(stored()).toEqual([{ run_id: "r1", boot_id: "b1" }]);   // 補好編號，還沒送
    expect(endCalls()).toHaveLength(0);
    before.unmount();

    await loadModules();
    const slow = deferred();
    onState = () => slow.promise;
    await startPoller();
    expect(endCalls()).toHaveLength(1);
    expect(stored()).toEqual([]);                                  // 已經確認
    expect(s().data).toBeNull();
    const seen = watch();
    slow.resolve(reply(200, live()));
    await tick();
    expect(s().data?.runs[0].active).toBe(true);
    expect(s().canAct()).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).not.toContain(true);
    await tick(poll.POLL_INTERVAL_MS * 3);
    expect(endCalls()).toHaveLength(1);
    expect(s().isRunOperable("r1")).toBe(false);
  });

  it("送出請求時就在、sidecar 沒有那一輪：清掉之後就不再問", async () => {
    onState = () => { throw new TypeError("Load failed"); };
    await startPoller();
    await openAndClose();
    onState = () => reply(200, state());
    await tick(poll.POLL_INTERVAL_MS);
    expect(stored()).toEqual([]);
    const asked = stateCalls().length;
    await tick(10_000);
    expect(stateCalls()).toHaveLength(asked);
    expect(endCalls()).toHaveLength(0);
  });

  it("前一次請求沒回來時不送下一次", async () => {
    const first = deferred();
    onState = () => first.promise;
    await startPoller({ config: config("/p/demo") });
    await tick(poll.POLL_INTERVAL_MS * 4);
    expect(stateCalls()).toHaveLength(1);
    onState = () => reply(200, live());
    first.resolve(reply(200, live()));
    await tick(poll.POLL_INTERVAL_MS);
    expect(stateCalls()).toHaveLength(2);
  });

  it("逾時算一次失敗、之後照常輪詢；逾時後才回來的舊回應不套用", async () => {
    const { REQUEST_TIMEOUT_MS } = await import("../lib/dispatchApi");
    const first = deferred();
    onState = () => first.promise;
    await startPoller({ config: config("/p/demo") });
    onState = () => new Promise<Response>(() => {});
    await tick(REQUEST_TIMEOUT_MS);
    expect(s().failures).toBe(1);
    expect(stateCalls()[0].init?.signal?.aborted).toBe(true);
    await tick(poll.POLL_INTERVAL_MS);
    expect(stateCalls()).toHaveLength(2);
    first.resolve(reply(200, live({ boot_id: "old" })));
    await tick();
    expect(s().data).toBeNull();
    expect(s().failures).toBe(1);
  });

  it("503 busy 算一次失敗：保留內容、不立刻重試、不重設；連續兩次才標示", async () => {
    onState = () => reply(200, live());
    await startPoller();
    const before = { epoch: s().epoch, sent: s().sent };
    onState = () => reply(503, { boot_id: "b9", error: "busy" });
    await tick(poll.POLL_INTERVAL_MS);
    expect(stateCalls()).toHaveLength(2);
    expect(s().failures).toBe(1);
    expect(s().canAct()).toBe(false);
    await tick(poll.POLL_INTERVAL_MS - 1);
    expect(stateCalls()).toHaveLength(2);               // 不立刻重試
    await tick(1);
    expect(s().failures).toBe(2);
    expect({ epoch: s().epoch, sent: s().sent }).toEqual(before);
    expect(s().data?.boot_id).toBe("b1");
    onState = () => reply(200, live());
    await tick(poll.POLL_INTERVAL_MS);
    expect(s().canAct()).toBe(true);
  });

  it("backendStatus 不是 up 時暫停，恢復後繼續", async () => {
    onState = () => reply(200, live());
    await startPoller();
    act(() => useAppStore.setState({ backendStatus: "down" }));
    await tick(10_000);
    expect(stateCalls()).toHaveLength(1);
    act(() => useAppStore.setState({ backendStatus: "up" }));
    await tick();
    expect(stateCalls()).toHaveLength(2);
  });

  it("還沒連上 sidecar 不送；換了 port 就算不必輪詢也先問一次", async () => {
    await startPoller({ port: null });
    await tick(10_000);
    expect(stateCalls()).toHaveLength(0);
    act(() => useAppStore.setState({ port: 1234 }));
    await tick(10_000);
    expect(stateCalls()).toHaveLength(1);
    act(() => useAppStore.setState({ port: 4321 }));
    await tick(10_000);
    expect(stateCalls()).toHaveLength(2);
    expect(stateCalls()[1].url).toContain(":4321/");
  });

  it("重設後立刻重問，舊請求不擋新的、回來也不套用", async () => {
    const first = deferred();
    onState = () => first.promise;
    await startPoller();
    onState = () => reply(200, live({ boot_id: "b2" }));
    act(() => s().resetForSidecar());
    await tick();
    expect(s().data?.boot_id).toBe("b2");
    first.resolve(reply(200, live({ boot_id: "b1" })));
    await tick();
    expect(s().data?.boot_id).toBe("b2");
    expect(s().epoch).toBe(1);
  });

  it("關閉請求失敗會重送，期間 state 回 active: true 也不恢復", async () => {
    onState = () => reply(200, live());
    onEnd = () => { throw new TypeError("Load failed"); };
    await startPoller();
    act(() => s().endRunLocally("r1"));
    expect(s().isRunOperable("r1")).toBe(false);        // 立刻生效
    await tick(poll.POLL_INTERVAL_MS * 2);
    expect(endCalls()).toHaveLength(2);
    expect(endCalls()[0].url).toBe("http://127.0.0.1:1234/api/dispatch/runs/r1/end");
    expect(JSON.parse(endCalls()[0].init!.body as string)).toEqual({ boot_id: "b1" });
    expect(s().data?.runs[0].active).toBe(true);
    expect(s().isRunOperable("r1")).toBe(false);
    onEnd = () => reply(200, { boot_id: "b1", run_id: "r1", ended: true });
    await tick(poll.POLL_INTERVAL_MS);
    expect(endCalls()).toHaveLength(3);
    expect(stored()).toEqual([]);
    await tick(poll.POLL_INTERVAL_MS * 3);
    expect(endCalls()).toHaveLength(3);
    expect(s().isRunOperable("r1")).toBe(false);        // 確認後收到較舊的內容也不恢復
  });

  it.each([
    ["別的一輪", { boot_id: "b1", run_id: "r2", ended: true }],
    ["別次啟動", { boot_id: "b2", run_id: "r1", ended: true }],
    ["沒說是哪一輪", { ended: true }],
    ["空的", null],
  ])("關閉請求的成功回應說的是%s：不算確認，繼續送", async (_name, body) => {
    onState = () => reply(200, live());
    onEnd = () => reply(200, body);
    await startPoller();
    act(() => s().endRunLocally("r1"));
    await tick(poll.POLL_INTERVAL_MS * 2);
    expect(endCalls()).toHaveLength(2);
    expect(stored()).toEqual([{ run_id: "r1", boot_id: "b1" }]);
    onEnd = () => reply(200, { boot_id: "b1", run_id: "r1", ended: true });
    await tick(poll.POLL_INTERVAL_MS);
    expect(stored()).toEqual([]);
  });

  it("關閉請求回 404 就不再重送；前一次沒回來時不重疊送出", async () => {
    onState = () => reply(200, live());
    const first = deferred();
    onEnd = () => first.promise;
    await startPoller();
    act(() => s().endRunLocally("r1"));
    await tick(poll.POLL_INTERVAL_MS * 3);
    expect(endCalls()).toHaveLength(1);
    first.resolve(reply(404, { boot_id: "b1", error: "not_found" }));
    await tick(poll.POLL_INTERVAL_MS * 2);
    expect(endCalls()).toHaveLength(1);
    expect(stored()).toEqual([]);
  });

  it("重新載入後，待送的關閉先於登記表資料生效", async () => {
    localStorage.setItem(KEY, JSON.stringify([{ run_id: "r1", boot_id: "b1" }]));
    await loadModules();
    onState = () => reply(200, live());
    onEnd = () => reply(503, {});
    const seen: boolean[] = [];
    useAppStore.setState({ port: 1234, backendStatus: "up", config: config() });
    useDispatchStore.subscribe(() => { if (s().data) seen.push(s().isRunOperable("r1")); });
    await startPoller();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).not.toContain(true);
  });

  it("boot_id 不同時清掉待送的關閉", async () => {
    localStorage.setItem(KEY, JSON.stringify([{ run_id: "r1", boot_id: "old" }]));
    await loadModules();
    onState = () => reply(200, live());
    onEnd = () => reply(409, { boot_id: "b1", error: "boot_changed" });
    await startPoller();
    expect(stored()).toEqual([]);
    expect(s().isRunOperable("r1")).toBe(true);
    const sentSoFar = endCalls().length;
    await tick(poll.POLL_INTERVAL_MS * 3);
    expect(endCalls()).toHaveLength(sentSoFar);
  });

  it("沒設定但有待送的關閉 → 會重送到確認為止", async () => {
    onState = () => reply(200, live());
    await startPoller();
    act(() => s().endRunLocally("r1"));
    onState = () => reply(200, state());                // 功能關閉、沒有活著的工作
    onEnd = () => reply(500, {});
    await tick(poll.POLL_INTERVAL_MS * 4);
    expect(endCalls()).toHaveLength(4);
    expect(stateCalls().length).toBeGreaterThanOrEqual(4);
    onEnd = () => reply(200, { boot_id: "b1", run_id: "r1", ended: true });
    await tick(poll.POLL_INTERVAL_MS);
    const done = { ends: endCalls().length, states: stateCalls().length };
    await tick(10_000);
    expect({ ends: endCalls().length, states: stateCalls().length }).toEqual(done);
  });

  it("onPoll 每一輪呼叫一次，取消後不再呼叫；一個出錯不影響其他", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fn = vi.fn();
    await startPoller({ config: config("/p/demo") });
    const offBroken = poll.onPoll(() => { throw new Error("x"); });
    const off = poll.onPoll(fn);
    // act 回的不是真的 Promise，用 try 接，才能讓「錯誤冒出來」紅在斷言
    let error: unknown = null;
    try {
      await tick(poll.POLL_INTERVAL_MS * 3);
    } catch (e) {
      error = e;
    }
    expect(error).toBeNull();
    expect(fn).toHaveBeenCalledTimes(3);
    off();
    offBroken();
    await tick(poll.POLL_INTERVAL_MS);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("卸載後不再送請求", async () => {
    const hook = await startPoller({ config: config("/p/demo") });
    hook.unmount();
    await tick(10_000);
    expect(stateCalls()).toHaveLength(1);
  });

  it("掛上輪詢後，notifyDispatcherClosed 會讓那一輪立刻本地結束並排入重送", async () => {
    onState = () => reply(200, live());
    onEnd = () => reply(500, {});
    await startPoller();
    act(() => poll.notifyDispatcherClosed("r1"));
    expect(s().isRunOperable("r1")).toBe(false);
    expect(stored()).toEqual([{ run_id: "r1", boot_id: "b1" }]);
  });

  it("notifyDispatcherClosed 交給登記的處理函式；沒登記時不出錯", () => {
    expect(() => poll.notifyDispatcherClosed("r1")).not.toThrow();
    const handler = vi.fn();
    poll.setDispatcherClosedHandler(handler);
    poll.notifyDispatcherClosed("r1");
    expect(handler).toHaveBeenCalledWith("r1");
  });
});

// 使用者按到的就是這棵樹：計時器與請求的數量一律掛整個 App 量，啟動流程也用真的
describe("掛整個 App：沒啟用的人", () => {
  let port: number;
  let onConfig: () => Response;
  let running: Map<unknown, number>;                    // 還活著的 setInterval → 間隔
  let app: ReturnType<typeof render>;
  const intervals = () => [...running.values()].sort((a, b) => a - b);
  const HEALTH_MS = 5000;
  const askedPorts = () => stateCalls().map((c) => Number(new URL(c.url).port));

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    port = 1234;
    onConfig = () => reply(200, config());
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "sidecar_port") return port;
      if (command === "sidecar_token") return "tok";
      if (command === "restart_sidecar") return (port = 4321);
      return null;
    });
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) =>
      (url.endsWith("/api/config") ? onConfig() : base(url, init)));
    running = new Map();
    const { setInterval: start, clearInterval: stop } = window;
    window.setInterval = ((fn: () => void, ms: number) => {
      const id = start(fn, ms);
      running.set(id, ms);
      return id;
    }) as typeof window.setInterval;
    window.clearInterval = ((id: number) => {
      running.delete(id);
      stop(id);
    }) as typeof window.clearInterval;
    // 在外層還原真的計時器之前先放回去，不然包過的這一層會留給下一條測試
    restore = () => { window.setInterval = start; window.clearInterval = stop; };
  });
  let restore = () => {};
  afterEach(() => {
    cleanup();
    restore();
  });

  /** 開 App，等到啟動畫面收掉。 */
  const openApp = async () => {
    const { default: App } = await import("../App");
    app = render(createElement(App));
    await tick(2500);
  };

  it("成功回過一次之後，只剩健康檢查那個計時器，也不再問", async () => {
    await openApp();
    expect(useAppStore.getState().startup).toBe("ready");
    expect(s().data?.enabled).toBe(false);
    expect(intervals()).toEqual([HEALTH_MS]);
    await tick(60_000);
    expect(askedPorts()).toEqual([1234]);
    expect(intervals()).toEqual([HEALTH_MS]);
  });

  it("還沒成功之前一直問；成功之後計時器就收掉", async () => {
    onState = () => reply(503, {});
    await openApp();
    expect(intervals()).toEqual([poll.POLL_INTERVAL_MS, HEALTH_MS]);
    onState = () => reply(200, state());
    await tick(poll.POLL_INTERVAL_MS);
    expect(intervals()).toEqual([HEALTH_MS]);
  });

  it("存了總調度專案：立刻開始問；清掉之後計時器跟著收掉", async () => {
    await openApp();
    act(() => useAppStore.setState({ config: config("/p/demo") }));
    await tick();
    expect(askedPorts()).toHaveLength(2);
    expect(intervals()).toEqual([poll.POLL_INTERVAL_MS, HEALTH_MS]);
    act(() => useAppStore.setState({ config: config() }));
    expect(intervals()).toEqual([HEALTH_MS]);
  });

  it("存了總調度專案、同一刻又清掉：排好的第一問跟著取消，一次都不問", async () => {
    await openApp();
    act(() => {
      useAppStore.setState({ config: config("/p/demo") });
      useAppStore.setState({ config: config() });
    });
    await tick(10_000);
    expect(askedPorts()).toHaveLength(1);                // 只有啟動時那一次
    expect(intervals()).toEqual([HEALTH_MS]);
  });

  it("關掉總調度：立刻送出結束並開始問，確認之後計時器收掉", async () => {
    await openApp();
    act(() => poll.notifyDispatcherClosed("r1"));
    await tick();
    expect(endCalls()).toHaveLength(1);
    expect(askedPorts()).toHaveLength(2);
    await tick(poll.POLL_INTERVAL_MS);
    expect(stored()).toEqual([]);
    expect(intervals()).toEqual([HEALTH_MS]);
  });

  it("換了 port，第一次沒問到：舊的內容不算數，會再問到新的成功", async () => {
    await openApp();
    onState = () => reply(503, {});
    act(() => useAppStore.setState({ port: 4321 }));
    await tick();
    expect(askedPorts()).toEqual([1234, 4321]);
    expect(s().data?.boot_id).toBe("b1");
    onState = () => reply(200, state({ boot_id: "b2" }));
    await tick(poll.POLL_INTERVAL_MS * 2);
    expect(s().data?.boot_id).toBe("b2");
    expect(intervals()).toEqual([HEALTH_MS]);
  });

  it("啟動畫面上重試：舊的 port 不問，新的只問一次", async () => {
    onConfig = () => reply(500, {});
    await openApp();
    expect(useAppStore.getState()).toMatchObject({ startup: "failed", port: 1234 });
    await tick(10_000);
    expect(askedPorts()).toEqual([]);
    onConfig = () => reply(200, config());
    onState = () => reply(200, state({ boot_id: "b2" }));
    // 不包在 act 裡：act 會把「啟動完成」與緊接著的重設併成一次重畫，正式環境是分開的兩次
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    env.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      app.getByText(i18n.t("splash:actions.retry")).click();
      await vi.advanceTimersByTimeAsync(10_000);
    } finally {
      env.IS_REACT_ACT_ENVIRONMENT = true;
    }
    expect(useAppStore.getState()).toMatchObject({ startup: "ready", port: 4321 });
    expect(s().data?.boot_id).toBe("b2");
    expect(askedPorts()).toEqual([4321]);
    expect(intervals()).toEqual([HEALTH_MS]);
  });

  it("待送的紀錄裡有一筆壞掉：App 照常打開，正常的那筆照送", async () => {
    localStorage.setItem(KEY, JSON.stringify([{ run_id: "r\ud800", boot_id: "b1" }, { run_id: "r1", boot_id: "b1" }]));
    await loadModules();
    let error: unknown = null;
    try {
      await openApp();
    } catch (e) {
      error = e;
    }
    expect(error).toBeNull();
    expect(app.container.querySelector(".app-root")).not.toBeNull();
    expect(endCalls().map((c) => c.url)).toEqual(["http://127.0.0.1:1234/api/dispatch/runs/r1/end"]);
    expect(s().data?.boot_id).toBe("b1");
  });

  it("送出時才發現放不進網址的那筆，不擋住其他筆與讀取狀態", async () => {
    // 讀取時已經丟掉了；這裡直接放進清單，看第二道防線
    useDispatchStore.setState({ pendingEnds: [{ run_id: "r\ud800", boot_id: "b1" }, { run_id: "r1", boot_id: "b1" }] });
    let error: unknown = null;
    try {
      await openApp();
    } catch (e) {
      error = e;
    }
    expect(error).toBeNull();
    expect(endCalls().map((c) => c.url)).toEqual(["http://127.0.0.1:1234/api/dispatch/runs/r1/end"]);
    expect(stateCalls().length).toBeGreaterThan(0);
  });
});

describe("App 接線", () => {
  async function mountApp(app: Record<string, unknown>) {
    const { default: App } = await import("../App");
    useAppStore.setState({ config: config(), tabs: [], ...app });
    const view = render(createElement(App));
    await tick(2500);                                   // Splash 的最短顯示時間
    return view;
  }

  it("App 掛著輪詢", async () => {
    onState = () => reply(200, live());
    await mountApp({ port: 1234, bootstrap: async () => {
      useAppStore.setState({ startup: "ready" });
      return { firstRun: false, projectsError: null };
    } });
    expect(stateCalls().length).toBeGreaterThan(0);
    expect(s().canAct()).toBe(true);
  });

  it("重啟一開始 canAct 就是 false；重啟失敗後仍是 false", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    onState = () => reply(200, live());
    const view = await mountApp({ port: 1234, bootstrap: async () => {
      useAppStore.setState({ startup: "ready" });
      return { firstRun: false, projectsError: null };
    } });
    let fail!: (e: Error) => void;
    let atRestart: unknown;
    vi.mocked(invoke).mockImplementation(() => {
      atRestart = { data: s().data, epoch: s().epoch, canAct: s().canAct() };
      return new Promise((_resolve, reject) => { fail = reject; });
    });
    act(() => useAppStore.setState({ backendStatus: "down" }));
    const epoch = s().epoch;
    await act(async () => { fireEvent.click(view.container.querySelector(".app-banner-btn--error")!); });
    expect(atRestart).toEqual({ data: null, epoch: epoch + 1, canAct: false });

    act(() => s().applyState(s().epoch, live(), s().pendingEnds, sent()));       // 重啟期間混進來的舊回應
    onState = () => { throw new TypeError("Load failed"); };   // 舊的已經被殺掉、新的沒起來
    await act(async () => { fail(new Error("spawn failed")); });
    await tick(10_000);
    expect(s().epoch).toBe(epoch + 2);
    expect(s().data).toBeNull();
    expect(s().canAct()).toBe(false);
  });

  it("程式內重啟成功後用新的 sidecar 重新讀取", async () => {
    onState = () => reply(200, live());
    const view = await mountApp({ port: 1234, bootstrap: async () => {
      useAppStore.setState({ startup: "ready" });
      return { firstRun: false, projectsError: null };
    } });
    vi.mocked(invoke).mockResolvedValue(4321);
    act(() => useAppStore.setState({ backendStatus: "down" }));
    onState = () => reply(200, live({ boot_id: "b2" }));
    const epoch = s().epoch;
    await act(async () => { fireEvent.click(view.container.querySelector(".app-banner-btn--error")!); });
    await tick(poll.POLL_INTERVAL_MS);
    expect(s().epoch).toBe(epoch + 2);
    expect(s().data?.boot_id).toBe("b2");
    expect(s().canAct()).toBe(true);
    expect(stateCalls()[stateCalls().length - 1].url).toContain(":4321/");
  });

  it.each([["成功", true], ["失敗", false]])("啟動畫面的重試（%s）在開始與結束各重設一次", async (_name, ok) => {
    let during: unknown;
    let finish!: () => void;
    const bootstrap = vi.fn(async (opts?: { restart?: boolean }) => {
      if (!opts?.restart) {
        useAppStore.setState({ startup: "failed", startupError: "boom" });
        return null;
      }
      during = { data: s().data, epoch: s().epoch };
      await new Promise<void>((resolve) => { finish = resolve; });
      useAppStore.setState(ok ? { startup: "ready" } : { startup: "failed", startupError: "boom" });
      return ok ? { firstRun: false, projectsError: null } : null;
    });
    onState = () => reply(503, {});
    const view = await mountApp({ port: null, bootstrap });
    act(() => s().applyState(s().epoch, live(), s().pendingEnds, sent()));
    const epoch = s().epoch;
    await act(async () => { fireEvent.click(view.getByText(i18n.t("splash:actions.retry"))); });
    expect(during).toEqual({ data: null, epoch: epoch + 1 });
    act(() => s().applyState(s().epoch, live(), s().pendingEnds, sent()));       // 重啟期間混進來的舊回應
    await act(async () => { finish(); });
    expect(s().epoch).toBe(epoch + 2);
    expect(s().data).toBeNull();
  });
});
