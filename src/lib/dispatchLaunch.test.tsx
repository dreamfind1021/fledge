// @vitest-environment jsdom
// 開工的流程：送出、沒收到回應時問結果、開好之後第一次掛上分頁。假的 sidecar，真的輪詢與 store。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import i18n from "../i18n";
import { fakeLaunchLayout } from "../testing/fakeLayout";
import { launchDirectly } from "../testing/launchDirectly";
import type { DispatchState, LaunchItem, LaunchRequestItem, LaunchResult, RunView } from "./dispatchApi";

let app: typeof import("../store/useAppStore").useAppStore;
let dispatch: typeof import("../store/useDispatchStore").useDispatchStore;
let launch: typeof import("./dispatchLaunch");
let closeFromList: typeof import("./dispatchWork").closeFromList;

const item = (over: Partial<LaunchItem> = {}): LaunchItem => ({
  kind: "proposal", run_id: "r1", id: "p1", title: "標題 p1", mtime: 1, state: "pending", blocked: null,
  maybe_processed: false, fingerprint: "f1", result: null,
  snapshot: { project_path: "/p/app", account: "work", config_dir: "/c", ws: "w1", session_name: "n", preamble: "前言", brief: "內容" },
  ...over,
});
const run = (runId: string, over: Partial<RunView> = {}): RunView => ({
  run_id: runId, active: true, ended_reason: null,
  dispatcher: { session_id: `d-${runId}`, alive: true, title: "", project_path: "/p/hub", account: "work" },
  proposals: { status: "ok", truncated: false, skipped: 0, items: [item({ run_id: runId })] }, workers: [], ...over,
});
const worker = (sessionId: string) => ({ ws: "w1", session_id: sessionId, title: "標題 p1", project_path: "/p/app", account: "work" });
const state = (over: Partial<DispatchState> = {}): DispatchState => ({
  enabled: true, boot_id: "b1", config_readable: true, limits: { per_run: 3, total: 6 }, total_active: 0,
  inbox: { status: "absent", truncated: false, skipped: 0, items: [] }, runs: [run("r1")], ...over,
});
/** 開好的那個工作已經出現在狀態裡。 */
const withWorker = (sessionId = "s1", over: Partial<RunView> = {}) => state({ runs: [run("r1", { workers: [worker(sessionId)], ...over })] });

const reply = (status: number, body: unknown) =>
  ({ ok: status === 200, status, json: async () => body }) as unknown as Response;
const busy = () => reply(503, { boot_id: "b1", error: "busy" });
const bootChanged = () => reply(409, { boot_id: "b2", error: "boot_changed" });
const lost = () => Promise.reject(new TypeError("Failed to fetch"));

const result = (attemptId: string, over: Partial<LaunchResult> = {}): LaunchResult => ({
  attempt_id: attemptId, outcome: "created", code: null, role: "worker", run_id: "r1", ws: "w1", session_id: "s1",
  title: "標題 p1", project_path: "/p/app", account: "work", ...over,
});
const refused = (attemptId: string, code: string, outcome: LaunchResult["outcome"] = "rejected") =>
  result(attemptId, { outcome, code, session_id: null, ws: null });

type Answer = Response | Promise<Response>;
interface LaunchCall { boot_id: string; lang: string; items: LaunchRequestItem[] }
interface SettleCall { attemptId: string; body: Record<string, string> }
let onState: () => Answer;
let onLaunch: (body: LaunchCall) => Answer;
let onSettle: (call: SettleCall) => Answer;
let onDelete: () => Answer;
let launches: LaunchCall[];
let settles: SettleCall[];
let stateCount: number;

const created = (sessionId = "s1") => (body: LaunchCall) =>
  reply(200, { boot_id: "b1", results: body.items.map((i) => result(i.attempt_id, { session_id: sessionId })) });
const settled = (over: Partial<LaunchResult> = {}) => ({ attemptId }: SettleCall) =>
  reply(200, { boot_id: "b1", result: result(attemptId, over) });

function held<T extends unknown[]>() {
  let release!: (r: Response) => void;
  let args: T | null = null;
  const promise = new Promise<Response>((resolve) => { release = resolve; });
  return { reply: (...given: T) => { args = given; return promise; }, release, args: () => args! };
}

const store = () => dispatch.getState();
const tabs = () => app.getState().tabs;
const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const change = (over: object) => act(async () => { app.setState(over); });
const agree = async (...items: LaunchItem[]) => {
  let count = 0;
  await act(async () => { count = launchDirectly({ launch, dispatch, app }, items); });
  return count;
};
const status = (of = item()) => renderHook(() => launch.useAttemptStatus(of)).result.current;

beforeEach(async () => {
  vi.useFakeTimers();
  fakeLaunchLayout();
  localStorage.clear();
  await i18n.changeLanguage("en");
  launches = [];
  settles = [];
  stateCount = 0;
  onState = () => reply(200, state());
  onLaunch = created();
  onSettle = busy;
  onDelete = busy;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.includes("/api/dispatch/state")) { stateCount += 1; return onState(); }
    if (url.endsWith("/api/dispatch/launch")) { launches.push(body); return onLaunch(body); }
    if (url.endsWith("/settle")) {
      const call = { attemptId: /attempts\/([^/]+)\//.exec(url)![1], body };
      settles.push(call);
      return onSettle(call);
    }
    if (init?.method === "DELETE") return onDelete();
    return reply(200, {});
  }));
  vi.resetModules();
  ({ useAppStore: app } = await import("../store/useAppStore"));
  ({ useDispatchStore: dispatch } = await import("../store/useDispatchStore"));
  launch = await import("./dispatchLaunch");
  ({ closeFromList } = await import("./dispatchWork"));
  const poll = await import("./dispatchPoll");
  app.setState({ startup: "ready", port: 1, backendStatus: "up", config: null, tabs: [], activeTabId: null });
  renderHook(() => { poll.useDispatchPoller(); launch.useDispatchLaunches(); });
  await wait();
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("送出", () => {
  it("手動的帶確認過的那份第一句話；提案與收件匣沒有這兩欄：帶了會整批被拒絕", async () => {
    const snapshot = { ...item().snapshot!, ws: null, brief: "看 ＠README.md\n第二行" };
    expect(await agree(item({ kind: "manual", run_id: "r9", id: "m1", snapshot }))).toBe(1);
    expect(launches[0].items[0]).toMatchObject({ kind: "manual", name: "", brief: snapshot.brief });
    for (const other of [item(), item({ kind: "inbox", run_id: "r8", id: "i1" })]) {
      expect(await agree(other)).toBe(1);
      expect(Object.keys(launches[launches.length - 1].items[0]).sort()).toEqual(["attempt_id", "fingerprint", "id", "kind", "run_id"]);
    }
  });

  it("帶使用者看到的那一張：指紋、語言、啟動編號；每筆各有自己的嘗試編號，順序照勾選", async () => {
    const both = [item({ id: "p2", fingerprint: "f2" }), item()];
    expect(await agree(...both)).toBe(2);
    expect(launches).toEqual([{ boot_id: "b1", lang: "en", items: [
      { kind: "proposal", run_id: "r1", id: "p2", fingerprint: "f2", attempt_id: expect.any(String) },
      { kind: "proposal", run_id: "r1", id: "p1", fingerprint: "f1", attempt_id: expect.any(String) }] }]);
    const ids = launches[0].items.map((i) => i.attempt_id);
    expect(new Set(ids).size).toBe(2);
    ids.forEach((id) => expect(id).toMatch(/^[a-z0-9-]{1,64}$/));
  });

  it("連按兩下只送出一次；等待中不能再按", async () => {
    onLaunch = held<[LaunchCall]>().reply;
    let counts: number[] = [];
    await act(async () => { counts = [1, 2].map(() => launchDirectly({ launch, dispatch, app }, [item()])); });
    expect(counts).toEqual([1, 0]);
    expect(launches).toHaveLength(1);
    expect(status()).toBe("sending");
  });

  it("批次裡有一張不能送：整批都不送，不會少送幾張", async () => {
    dispatch.setState((s) => ({ data: { ...s.data!, runs: [run("r1"), run("r2")] }, isRunOperable: (id) => id === "r1" }));
    expect(await agree(item(), item({ id: "p2", run_id: "r2" }))).toBe(0);
    expect(launches).toEqual([]);
    expect(dispatch.getState().attempts).toEqual({});      // 沒有留下「正在開工」
    dispatch.setState({ isRunOperable: () => true });
    expect(await agree(item(), item({ id: "p2" }))).toBe(2);
  });

  it("一次最多送 6 筆", async () => {
    const many = Array.from({ length: 8 }, (_, i) => item({ id: `p${i}` }));
    expect(await agree(...many)).toBe(6);
    expect(launches[0].items).toHaveLength(6);
  });

  it.each([
    ["提案", item()],
    ["收件匣", item({ kind: "inbox", run_id: "r9" })],
    ["手動", item({ kind: "manual", run_id: "r9" })],
  ])("內容太舊、斷線、恢復後還沒重讀：按了都不送（%s）", async (_name, card) => {
    onState = () => new Promise(() => {});
    await wait(6100);
    expect(await agree(card)).toBe(0);
    onState = () => reply(200, state());
    await change({ backendStatus: "down" });
    expect(await agree(card)).toBe(0);
    onState = () => new Promise(() => {});
    await change({ backendStatus: "up" });
    await wait(100);
    expect(await agree(card)).toBe(0);
    expect(launches).toEqual([]);
  });

  it("已結束的一輪、被擋下的、沒有快照的、已建立的：按了都不送", async () => {
    await act(async () => { store().endRunLocally("r1"); });
    expect(await agree(item())).toBe(0);
    const inbox = { kind: "inbox" as const, run_id: "r9" };
    for (const one of [item({ ...inbox, blocked: "title_invalid" }), item({ ...inbox, snapshot: null }),
      item({ ...inbox, state: "created" })]) expect(await agree(one)).toBe(0);
    expect(launches).toEqual([]);
  });

  it("切換語言後，用舊語言組的卡片不送；讀到新語言的才可以", async () => {
    await act(async () => { await i18n.changeLanguage("zh-TW"); });
    expect(await agree(item())).toBe(0);
    await wait(2000);
    expect(await agree(item())).toBe(1);
    expect(launches[0].lang).toBe("zh-TW");
  });
});

describe("結果", () => {
  it.each([["spawn_failed", "failed"], ["stale", "rejected"], ["total_quota", "rejected"], ["attempt_cancelled", "rejected"]] as const)(
    "%s 之後可以再按，而且用新的嘗試編號", async (code, outcome) => {
      onLaunch = (body) => reply(200, { boot_id: "b1", results: body.items.map((i) => refused(i.attempt_id, code, outcome)) });
      await agree(item());
      expect(status()).toMatchObject({ code });
      expect(await agree(item())).toBe(1);
      expect(launches[0].items[0].attempt_id).not.toBe(launches[1].items[0].attempt_id);
    });

  it("啟動後失聯、已建立：不能再按，即使狀態還說它沒處理過", async () => {
    onLaunch = (body) => reply(200, { boot_id: "b1", results: [
      refused(body.items[0].attempt_id, "start_lost", "failed"), result(body.items[1].attempt_id)] });
    const cards = [item(), item({ id: "p2" })];
    await agree(...cards);
    for (const one of cards) expect(await agree(one)).toBe(0);      // 一張一張試：一起送的話，一張不行就整批不送
    expect(launches).toHaveLength(1);
  });

  it("部分成功：每一張各是自己的結果；少回一筆的當成結果不明", async () => {
    onLaunch = (body) => reply(200, { boot_id: "b1", results: [
      refused(body.items[1].attempt_id, "run_quota"), result(body.items[0].attempt_id)] });
    const cards = [item(), item({ id: "p2" }), item({ id: "p3" })];
    await agree(...cards);
    expect(status(cards[0])).toMatchObject({ outcome: "created" });
    expect(status(cards[1])).toMatchObject({ code: "run_quota" });
    expect(status(cards[2])).toBe("unknown");
  });

  it("內容換了一版：上一版的結果不再算數；失聯的仍然不能按", async () => {
    onLaunch = (body) => reply(200, { boot_id: "b1", results: [
      refused(body.items[0].attempt_id, "run_quota"), refused(body.items[1].attempt_id, "start_lost", "failed")] });
    await agree(item(), item({ id: "p2" }));
    expect(status()).toMatchObject({ code: "run_quota" });
    expect(launch.lastFailure(item())).toBeNull();
    expect(status(item({ fingerprint: "new" }))).toBe("none");
    expect(launch.lastFailure(item({ fingerprint: "new" }))).toMatchObject({ code: "run_quota" });      // 原因還是要說
    expect(launch.lastFailure(item({ id: "p2", fingerprint: "new" }))).toBeNull();
    expect(launch.isOffered(item({ id: "p2", fingerprint: "new" }))).toBe(false);
  });

  it("說檔案不見了，之後讀到的內容又看得到：不再說現在不見，只說上一次", async () => {
    onState = () => new Promise(() => {});
    onLaunch = (body) => reply(200, { boot_id: "b1", results: [refused(body.items[0].attempt_id, "gone")] });
    await agree(item());
    expect(status()).toMatchObject({ code: "gone" });            // 收到的當下，畫面上還是舊的內容
    expect(launch.lastFailure(item())).toBeNull();
    onState = () => reply(200, state());
    await wait(14_000);
    expect(status()).toBe("none");
    expect(launch.lastFailure(item())).toMatchObject({ code: "gone" });
  });

  it("「內容變了」不必再說上一次", async () => {
    onLaunch = (body) => reply(200, { boot_id: "b1", results: [refused(body.items[0].attempt_id, "stale")] });
    await agree(item());
    expect(launch.lastFailure(item({ fingerprint: "new" }))).toBeNull();
  });

  it("伺服器記得的「檔案不見了」「內容變了」：檔案現在明明在，就不說", () => {
    for (const code of ["gone", "stale"]) expect(status(item({ result: refused("old", code) }))).toBe("none");
    expect(status(item({ result: refused("old", "gone"), snapshot: null }))).toMatchObject({ code: "gone" });
  });

  it("重新載入之後看伺服器記得的結果", () => {
    expect(status(item({ result: refused("old", "run_quota") }))).toMatchObject({ code: "run_quota" });
    expect(launch.isOffered(item({ result: refused("old", "start_lost", "failed") }))).toBe(false);
  });
});

describe("沒收到回應", () => {
  it.each([["連不上", lost], ["忙", busy], ["伺服器出錯", () => reply(500, {})], ["回應讀不懂", () => reply(200, { boot_id: "b1" })]])(
    "%s：結果不明、不能再按、不再送開工；一直問到有答案", async (_name, answer) => {
      onLaunch = answer;
      await agree(item());
      expect(status()).toBe("unknown");
      expect(await agree(item())).toBe(0);
      await wait(4000);                                // 查結果也一直忙：仍是不明
      expect(settles.length).toBeGreaterThanOrEqual(2);
      expect(status()).toBe("unknown");
      onSettle = settled();
      onState = () => reply(200, withWorker());
      await wait(2000);
      expect(status()).toMatchObject({ outcome: "created" });
      expect(tabs().map((t) => t.sessionId)).toEqual(["s1"]);
      const before = settles.length;
      await wait(6000);
      expect([settles.length, launches.length]).toEqual([before, 1]);
    });

  it("問結果時帶送出當下的卡片，不是現在的：預先配的編號已經換了也一樣", async () => {
    onLaunch = lost;
    const card = item({ kind: "inbox", run_id: "r9", id: "i1" });
    const inbox = (over: Partial<LaunchItem>) => state({ inbox: { status: "ok", truncated: false, skipped: 0, items: [{ ...card, ...over }] } });
    onState = () => reply(200, inbox({}));
    await wait(2000);
    await agree(card);
    onState = () => reply(200, inbox({ run_id: "changed" }));
    await wait(2000);
    expect(store().data!.inbox.items[0].run_id).toBe("changed");
    settles.length = 0;                                // 只看換了編號之後才問的
    await wait(2000);
    expect(settles[0]).toEqual({ attemptId: launches[0].items[0].attempt_id,
      body: { boot_id: "b1", kind: "inbox", run_id: "r9", id: "i1" } });
    expect(status({ ...card, run_id: "changed" })).toBe("unknown");      // 換了預先配的編號，還是同一張
  });

  it("前一次還沒回來不疊著問", async () => {
    onLaunch = lost;
    onSettle = () => new Promise(() => {});
    await agree(item());
    await wait(8000);
    expect(settles).toHaveLength(1);
  });

  it("沒有執行過：可以再按，用新的嘗試編號", async () => {
    onLaunch = lost;
    onSettle = settled({ outcome: "never_ran", code: null, session_id: null, run_id: null });
    await agree(item());
    await wait(2000);
    expect(status()).toMatchObject({ outcome: "never_ran" });
    onLaunch = created();
    expect(await agree(item())).toBe(1);
    expect(launches[0].items[0].attempt_id).not.toBe(launches[1].items[0].attempt_id);
  });

  it("沒設定、沒啟用、沒有待送的結束，只有一筆結果不明：仍然問到有答案為止，之後就停", async () => {
    onLaunch = lost;
    await agree(item());
    onState = () => reply(200, state({ enabled: false, runs: [] }));
    await wait(20_000);
    expect(settles.length).toBeGreaterThan(5);
    onSettle = settled({ outcome: "never_ran", session_id: null, run_id: null });
    await wait(4000);
    const before = [settles.length, stateCount];
    await wait(20_000);
    expect([settles.length, stateCount]).toEqual(before);
  });
});

describe("背景服務重啟", () => {
  const restarted = () => reply(200, state({ boot_id: "b2", runs: [] }));

  it("送出後重啟、port 相同：晚到的「已建立」不掛分頁，也不留下結果", async () => {
    const late = held<[LaunchCall]>();
    onLaunch = late.reply;
    await agree(item());
    onState = restarted;
    await wait(4000);
    expect(store().data?.boot_id).toBe("b2");
    late.release(await created()(late.args()[0]));
    await wait(4000);
    expect(tabs()).toEqual([]);
    expect(status()).toBe("none");
  });

  it.each(["launch", "settle"])("%s 收到 boot_changed：舊內容立刻不能操作、不再問，不說成開好或沒開成", async (where) => {
    const seen: { isTrying: boolean; canAct: boolean }[] = [];
    let hasTried = false;
    dispatch.subscribe((s) => {
      const isTrying = Object.keys(s.attempts).length > 0;
      hasTried ||= isTrying;
      if (hasTried) seen.push({ isTrying, canAct: s.canAct() });
    });
    onState = where === "launch" ? busy : () => new Promise(() => {});
    onLaunch = where === "launch" ? bootChanged : lost;
    onSettle = bootChanged;
    await agree(item());
    if (where === "settle") await wait(2000);
    expect(store().data).toBeNull();
    expect(store().canAct()).toBe(false);
    // 從頭到尾的每一次通知：嘗試一移除，內容就已經不能操作了
    expect(seen.filter((s) => !s.isTrying && s.canAct)).toEqual([]);
    const before = settles.length;
    await wait(6000);
    expect(settles.length).toBe(before);
    expect(status()).toBe("none");
  });

  it("晚到的 boot_changed 用送出當下的啟動編號：不會弄掉已經讀到的新內容", async () => {
    const late = held<[LaunchCall]>();
    onLaunch = late.reply;
    await agree(item());
    onState = restarted;
    await wait(4000);
    late.release(bootChanged());
    await wait();
    expect(store().data?.boot_id).toBe("b2");
    expect(store().canAct()).toBe(true);
  });
});

describe("第一次掛上分頁", () => {
  it("開好了，讀到含它的狀態才開；工作分頁不搶焦點", async () => {
    app.setState({ activeTabId: "here" });
    onState = () => reply(200, withWorker());
    await agree(item());
    await wait();
    expect(tabs()).toMatchObject([{ sessionId: "s1", projectPath: "/p/app", account: "work", title: "標題 p1", status: "ready",
      dispatch: { role: "worker", runId: "r1", ws: "w1", reattached: false, launchedAt: { wall: expect.any(Number), mono: expect.any(Number) } } }]);
    expect(app.getState().activeTabId).toBe("here");
    expect(store().headNote).toBeNull();
    await wait(6000);
    expect(tabs()).toHaveLength(1);
    expect(store().arrivals).toEqual([]);
  });

  it.each(["", "地端AI"])("總調度：分頁存的是名字本身（「%s」）；一樣不搶焦點，由面板說開好了", async (name) => {
    app.setState({ activeTabId: "here" });
    onLaunch = (body) => reply(200, { boot_id: "b1", results: [
      result(body.items[0].attempt_id, { role: "dispatcher", run_id: "r2abcd", ws: null, session_id: "d-r2abcd", title: "" })] });
    const opened = run("r2abcd");
    onState = () => reply(200, state({ runs: [{ ...opened, dispatcher: { ...opened.dispatcher, title: name } }] }));
    await agree(item({ kind: "manual", run_id: "r2abcd", id: "m1" }));
    await wait();
    expect(tabs()).toMatchObject([{ sessionId: "d-r2abcd", title: name, dispatch: { role: "dispatcher", runId: "r2abcd", ws: null } }]);
    expect(app.getState().activeTabId).toBe("here");
    expect(store().headNote?.text).toBe("opened");
  });

  it("送出時剛好有一次讀取在路上，那份裡沒有新工作：不當成已結束，做完立刻再問一次", async () => {
    const old = held();
    onState = old.reply;
    await wait(2000);
    await agree(item());
    onState = () => reply(200, withWorker());
    const before = stateCount;
    old.release(reply(200, state()));
    await wait();
    expect(stateCount).toBe(before + 1);
    expect(tabs().map((t) => t.sessionId)).toEqual(["s1"]);
  });

  it("這一輪在狀態裡、新工作不在：不開分頁", async () => {
    await agree(item());
    await wait(4000);
    expect(tabs()).toEqual([]);
    expect(store().arrivals).toEqual([]);              // 之後才讀到、裡面沒有它：已經結束了
  });

  it.each([["已建立回來之前", true], ["等待中", false]])("斷過線（%s）：不自動開", async (_name, isBefore) => {
    const late = held<[LaunchCall]>();
    onLaunch = late.reply;
    onState = busy;
    await agree(item());
    const blink = async () => { await change({ backendStatus: "suspect" }); await change({ backendStatus: "up" }); };
    if (isBefore) await blink();
    late.release(await created()(late.args()[0]));
    await wait();
    if (!isBefore) await blink();
    onState = () => reply(200, withWorker());
    await wait(6000);
    expect(store().canAct()).toBe(true);
    expect(tabs()).toEqual([]);
    expect(store().arrivals).toEqual([]);
    expect(status()).toMatchObject({ outcome: "created" });
  });

  it("已建立還沒回來，那一列就先出現、使用者按了關閉：之後不自動掛上", async () => {
    const late = held<[LaunchCall]>();
    onLaunch = late.reply;
    await agree(item());
    onState = () => reply(200, withWorker());
    await wait(2000);
    onDelete = () => new Promise(() => {});
    await act(async () => { expect(closeFromList("s1")).toBe(true); });
    late.release(await created()(late.args()[0]));
    await wait(4000);                               // 還在關，狀態裡也還有它
    expect(store().closings.s1.phase).toBe("sending");
    expect(tabs()).toEqual([]);
    expect(store().arrivals).toEqual([]);
  });

  it("一直讀不到狀態：不判定已結束，也不開；讀到就開", async () => {
    onState = busy;
    await agree(item());
    await wait(6000);
    expect(store().arrivals).toHaveLength(1);
    expect(tabs()).toEqual([]);
    onState = () => reply(200, withWorker());
    await wait(2000);
    expect(tabs()).toHaveLength(1);
  });

  it("沒設定、沒啟用，還在等第一份狀態：輪詢不停，讀到就掛上，之後才停", async () => {
    const early = held();
    onState = early.reply;
    await wait(2000);
    await agree(item());
    onState = busy;                                 // 緊接著的那一次重讀沒有讀到
    early.release(reply(200, state({ enabled: false, runs: [] })));      // 開好之前就送出的：裡面還沒有它
    await wait();
    expect(store().data?.enabled).toBe(false);
    expect(store().arrivals).toHaveLength(1);
    onState = () => reply(200, withWorker("s1"));
    await wait(4000);
    expect(tabs().map((t) => t.sessionId)).toEqual(["s1"]);
    onState = () => reply(200, state({ enabled: false, runs: [] }));
    await wait(4000);
    const before = stateCount;
    await wait(20_000);
    expect(stateCount).toBe(before);
  });

  it("等待中使用者自己掛上了：不再開，也不搶焦點", async () => {
    onState = busy;
    await agree(item());
    await act(async () => {
      app.getState().attachSession({ sessionId: "s1", projectPath: "/p", account: "work", title: "t", role: "worker",
        runId: "r1", ws: "w1", reattach: true, activate: false });
    });
    const attach = vi.fn(app.getState().attachSession);
    app.setState({ attachSession: attach });
    onState = () => reply(200, withWorker());
    await wait(4000);
    expect(attach).not.toHaveBeenCalled();
    expect(tabs()).toHaveLength(1);
    expect(tabs()[0].dispatch?.reattached).toBe(true);
    expect(app.getState().activeTabId).toBeNull();
    expect(store().arrivals).toEqual([]);
  });

  it.each(["worker", "dispatcher"] as const)("使用者掛過、那個分頁已經結束，之後才收到「已建立」：不自動恢復，也不切過去（%s）", async (role) => {
    const late = held<[LaunchCall]>();
    onLaunch = late.reply;
    const card = role === "worker" ? item() : item({ kind: "manual", run_id: "r1", id: "m1" });
    const sessionId = role === "worker" ? "s1" : "d-r1";
    await agree(card);
    onState = () => reply(200, withWorker());
    await wait(2000);
    await act(async () => {
      const id = app.getState().attachSession({ sessionId, projectPath: "/p", account: "work", title: "t", role, runId: "r1", ws: null, reattach: true, activate: true });
      app.getState().setTabStatus(id, "ended");
      app.setState({ activeTabId: "elsewhere" });
    });
    late.release(await created(sessionId)(late.args()[0]));
    await wait(4000);
    expect(tabs().map((t) => t.status)).toEqual(["ended"]);
    expect(app.getState().activeTabId).toBe("elsewhere");
    expect(store().arrivals).toEqual([]);
  });

  it.each<[string, () => void]>([
    ["連線斷了", () => app.setState({ backendStatus: "suspect" })],
    ["開始關它", () => dispatch.setState({ closings: { s1: { bootId: "b1", phase: "sending", afterSeq: 0, sentAt: { wall: 0, mono: 0 } } } })],
    ["使用者掛上了", () => { app.getState().attachSession({ sessionId: "s1", projectPath: "/p", account: "work", title: "t", role: "worker", runId: "r1", ws: null, reattach: true, activate: true }); }],
  ])("移除等待紀錄的那一刻%s：不自動掛上", async (_name, meanwhile) => {
    onState = busy;
    await agree(item());
    let count = -1;
    const stop = dispatch.subscribe((s, before) => {
      if (count >= 0 || before.arrivals.length === 0 || s.arrivals.length > 0) return;
      meanwhile();
      count = tabs().length;
    });
    const attach = vi.spyOn(app.getState(), "attachSession");
    onState = () => reply(200, withWorker());
    await wait(4000);
    expect(store().arrivals).toEqual([]);
    stop();
    expect(tabs()).toHaveLength(count);
    expect(attach).toHaveBeenCalledTimes(count);
  });

  it("移除等待紀錄的那一刻，使用者結束了這一輪：總調度不自動掛上", async () => {
    onLaunch = (body) => reply(200, { boot_id: "b1", results: [
      result(body.items[0].attempt_id, { role: "dispatcher", ws: null, session_id: "d-r1" })] });
    onState = busy;
    await agree(item({ kind: "manual", run_id: "r1", id: "m1" }));
    const stop = dispatch.subscribe((s, before) => {
      if (before.arrivals.length > 0 && s.arrivals.length === 0 && !s.localEnded.includes("r1")) dispatch.setState({ localEnded: ["r1"] });
    });
    onState = () => reply(200, state({ runs: [run("r1")] }));
    await wait(4000);
    stop();
    expect(store().localEnded).toEqual(["r1"]);
    expect(store().arrivals).toEqual([]);
    expect(tabs()).toEqual([]);
  });

  it("使用者已經自己掛上，之後讀到的都太舊：不再等", async () => {
    onState = busy;
    await agree(item());
    await act(async () => {
      app.getState().attachSession({ sessionId: "s1", projectPath: "/p", account: "work", title: "t", role: "worker",
        runId: "r1", ws: "w1", reattach: true, activate: false });
    });
    onState = () => new Promise((r) => { setTimeout(() => r(reply(200, withWorker())), 7000); });
    await wait(12_000);
    expect(store().sent).not.toBeNull();
    expect(store().canAct()).toBe(false);
    expect(store().arrivals).toEqual([]);
    expect(tabs()).toHaveLength(1);
  });

  it("所屬的一輪已經結束、工作還活著：照樣掛上，那一輪不恢復", async () => {
    onState = () => reply(200, withWorker("s1", { active: false, ended_reason: "closed" }));
    await agree(item());
    await wait();
    expect(tabs().map((t) => t.sessionId)).toEqual(["s1"]);
    expect(store().isRunOperable("r1")).toBe(false);
  });

  it.each([["角色已撤銷", { active: false }], ["程序已結束", { dispatcher: { session_id: "d-r1", alive: false, title: "", project_path: "/p", account: "w" } }]])(
    "總調度%s：不掛上", async (_name, over) => {
      onLaunch = (body) => reply(200, { boot_id: "b1", results: [
        result(body.items[0].attempt_id, { role: "dispatcher", ws: null, session_id: "d-r1" })] });
      onState = () => reply(200, state({ runs: [run("r1", over)] }));
      await agree(item({ kind: "manual", run_id: "r1", id: "m1" }));
      await wait(4000);
      expect(tabs()).toEqual([]);
      expect(store().arrivals).toEqual([]);
    });
});
