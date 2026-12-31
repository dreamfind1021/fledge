import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
import {
  DispatchError, REQUEST_TIMEOUT_MS, closeDispatchWorker, endDispatchRun, fetchDispatchState, fetchManualDraft,
  checkName, postLaunch, putDispatcherProject, redrawSession, resizeDispatchSession, settleAttempt,
} from "./dispatchApi";
import { closeSession, resizeSession, setAuthToken } from "./sidecar";
import realStates from "./__fixtures__/dispatch-states.json";   // sidecar 的測試產生的，不是手寫的

const reply = (status: number, body: unknown) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;

function stubFetch(status: number, body: unknown) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => reply(status, body));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const sent = (mock: ReturnType<typeof stubFetch>) => {
  const [url, init] = mock.mock.calls[0];
  return { url, method: init?.method, body: init?.body ? JSON.parse(init.body as string) : undefined,
    headers: init?.headers as Record<string, string> };
};

const snapshot = { project_path: "/p", account: "a", config_dir: "/c", ws: null, session_name: "n", preamble: "前言", brief: "" };
const item = { kind: "proposal", run_id: "r1", id: "p1", title: "t", mtime: null, state: "pending", blocked: null,
  maybe_processed: false, fingerprint: "f", snapshot, result: null };
const draft = { boot_id: "b1", item: { ...item, kind: "manual" } };
const folder = { status: "ok", items: [item] };
const run = { run_id: "r1", active: true, dispatcher: { session_id: "s1", alive: true, title: "" }, workers: [], proposals: folder };
const state = { boot_id: "b1", enabled: false, config_readable: true, limits: { per_run: 3 }, runs: [run],
  inbox: { status: "absent", items: [] } };
/** 同一個壞掉的資料夾，放在收件匣與提案各一次。 */
const inBoth = (name: string, broken: unknown): [string, unknown][] => [
  [`inbox：${name}`, { ...state, inbox: broken }],
  [`proposals：${name}`, { ...state, runs: [run, { ...run, proposals: broken }] }],
];
const withItem = (over: object) => ({ ...folder, items: [item, { ...item, ...over }] });
const base = "http://127.0.0.1:1234";

beforeEach(() => setAuthToken("tok"));
afterEach(() => {
  setAuthToken(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("端點的請求形狀", () => {
  it.each([
    ["state", () => fetchDispatchState(1234, "zh-TW"), state,
      "GET", "/api/dispatch/state?lang=zh-TW", undefined],
    ["end", () => endDispatchRun(1234, "r1", "b1"), { boot_id: "b1", run_id: "r1", ended: true },
      "POST", "/api/dispatch/runs/r1/end", { boot_id: "b1" }],
    ["manual", () => fetchManualDraft(1234, "en", "看 @x\n"), draft,
      "POST", "/api/dispatch/manual-draft", { lang: "en", brief: "看 @x\n" }],
    ["manual，換第一句話", () => fetchManualDraft(1234, "en", "", "m1"), draft,
      "POST", "/api/dispatch/manual-draft", { lang: "en", brief: "", id: "m1" }],
    ["name-check", () => checkName(1234, " 名字 "), { name: "", problem: "too_long", max: 12 },
      "POST", "/api/dispatch/name-check", { name: " 名字 " }],
    ["launch", () => postLaunch(1234, "b1", "en", [{ kind: "inbox", run_id: "r1", id: "p1", fingerprint: "f", attempt_id: "a" }]),
      { boot_id: "b1", results: [] }, "POST", "/api/dispatch/launch",
      { boot_id: "b1", lang: "en", items: [{ kind: "inbox", run_id: "r1", id: "p1", fingerprint: "f", attempt_id: "a" }] }],
    ["settle", () => settleAttempt(1234, "b1", { attempt_id: "a1", kind: "proposal", run_id: "r1", id: "p1" }),
      { boot_id: "b1", result: {} }, "POST", "/api/dispatch/attempts/a1/settle",
      { boot_id: "b1", kind: "proposal", run_id: "r1", id: "p1" }],
    ["redraw", () => redrawSession(1234, "s1", "b1", 24, 80), { boot_id: "b1" },
      "POST", "/api/dispatch/sessions/s1/redraw", { boot_id: "b1", rows: 24, cols: 80 }],
    ["resize", () => resizeDispatchSession(1234, "s1", 24, 80), { resized: "s1" },
      "POST", "/api/sessions/s1/resize", { rows: 24, cols: 80 }],
    ["dispatcher-project", () => putDispatcherProject(1234, "/p/hub"),
      { version: 1, roots: [], accounts: {}, manual_projects: [], project_overrides: {}, ui: { theme: "nightfall" }, dispatcher_project: "/p/hub" },
      "PUT", "/api/config/dispatcher-project", { path: "/p/hub" }],
    ["close", () => closeDispatchWorker(1234, "s1"), { closed: "s1" },
      "DELETE", "/api/sessions/s1", undefined],
  ] as const)("%s", async (_name, call, response, method, path, body) => {
    const mock = stubFetch(200, response);
    await call();
    const request = sent(mock);
    expect(request.url).toBe(base + path);
    expect(request.method ?? "GET").toBe(method);
    expect(request.body).toEqual(body);
    expect(request.headers["X-Fledge-Token"]).toBe("tok");
  });
});

describe("失敗一律拋 DispatchError", () => {
  it.each([["沒有", {}], ["是數字", { dispatcher_project: 5 }]])("設總調度專案的回應裡那一欄%s：不算成功", async (_name, over) => {
    stubFetch(200, { version: 1, roots: [], accounts: {}, manual_projects: [], project_overrides: {}, ...over });
    expect(await putDispatcherProject(1234, "/p/hub").then(() => null, (e: unknown) => e)).toBeInstanceOf(DispatchError);
  });

  it.each([
    [503, { boot_id: "b1", error: "busy" }, "busy"],
    [409, { error: "still_running" }, "still_running"],
    [404, { boot_id: "b1", error: "not_found" }, "not_found"],
    [422, { detail: [] }, null],
  ])("HTTP %i 帶出判別碼", async (status, body, code) => {
    stubFetch(status, body);
    const error = await closeDispatchWorker(1234, "s1").catch((e) => e);
    expect(error).toBeInstanceOf(DispatchError);
    expect({ code: error.code, status: error.status }).toEqual({ code, status });
  });

  it("連線錯誤與讀不懂的內容也是 DispatchError", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Load failed"); }));
    const caught = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e);
    const offline = await caught(resizeDispatchSession(1234, "s1", 24, 80));
    expect(offline).toBeInstanceOf(DispatchError);
    expect(offline).toMatchObject({ code: null, status: 0 });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("x"); } })));
    expect(await caught(endDispatchRun(1234, "r1", "b1"))).toBeInstanceOf(DispatchError);
  });

  // 少了這些欄位，讀它的畫面會直接出錯；當成讀取失敗，留著上一次的內容
  it.each([
    ["不是物件", null],
    ["沒有 boot_id（分不出是哪一次啟動）", { ...state, boot_id: undefined }],
    ["沒有 runs", { ...state, runs: undefined }],
    ["runs 不是陣列", { ...state, runs: {} }],
    ["run 是 null", { ...state, runs: [run, null] }],
    ["run 沒有 run_id", { ...state, runs: [{ ...run, run_id: undefined }] }],
    ["run 沒有 dispatcher", { ...state, runs: [run, { ...run, dispatcher: undefined }] }],
    ["dispatcher 沒有 alive", { ...state, runs: [{ ...run, dispatcher: { session_id: "s1", title: "" } }] }],
    ["dispatcher 沒有 session_id", { ...state, runs: [{ ...run, dispatcher: { alive: true, title: "" } }] }],
    ["dispatcher 的 session_id 是空的", { ...state, runs: [{ ...run, dispatcher: { alive: true, session_id: "", title: "" } }] }],
    ["dispatcher 沒有 title", { ...state, runs: [{ ...run, dispatcher: { alive: true, session_id: "s1" } }] }],
    ["有一個工作是 null", { ...state, runs: [{ ...run, workers: [null] }] }],
    ["有一個工作沒有 session_id", { ...state, runs: [{ ...run, workers: [{ session_id: "s2" }, { ws: "w1" }] }] }],
    ["run 沒有 workers", { ...state, runs: [{ ...run, workers: undefined }] }],
    ["沒有 enabled", { ...state, enabled: undefined }],
    ["enabled 不是布林", { ...state, enabled: "false" }],
    ["沒有 config_readable", { ...state, config_readable: undefined }],
    ["沒有 limits", { ...state, limits: undefined }],
    ["limits 沒有 per_run", { ...state, limits: {} }],
    ["per_run 不是數字", { ...state, limits: { per_run: "3" } }],
    ["run 沒有 active", { ...state, runs: [{ ...run, active: undefined }] }],
    ...inBoth("整個沒有", undefined),
    ...inBoth("沒有 items", { status: "ok" }),
    ...inBoth("沒有 status", { items: [] }),
    ...inBoth("status 不認得", { status: "gone", items: [] }),
    ...inBoth("有一筆是 null", { ...folder, items: [item, null] }),
    ...inBoth("有一筆不是物件", { ...folder, items: [item, "x"] }),
    ...inBoth("有一筆沒有 state", withItem({ state: undefined })),
    ...inBoth("有一筆沒有 blocked", withItem({ blocked: undefined })),
    ...inBoth("有一筆的 blocked 不是字串", withItem({ blocked: false })),
    ...inBoth("有一筆沒有 maybe_processed", withItem({ maybe_processed: undefined })),
  ])("狀態內容不完整算失敗：%s", async (_name, body) => {
    stubFetch(200, body);
    const error = await fetchDispatchState(1234, "en").catch((e) => e);
    expect(error).toBeInstanceOf(DispatchError);
    expect(error).toMatchObject({ code: null, status: 200 });
  });

  it("完整的狀態原樣交回，沒列在檢查裡的欄位不影響", async () => {
    for (const whole of [state, { ...state, runs: [] }]) {
      stubFetch(200, whole);
      expect(await fetchDispatchState(1234, "en").catch((e) => e)).toEqual(whole);
    }
  });

  // 照著畫會讓整個面板出錯，或顯示出和實際不同的東西
  const { snapshot: _snapshot, ...withoutSnapshot } = item;
  const brokenItems: [string, object][] = [
    ["沒有 snapshot", withoutSnapshot],
    ...["project_path", "account", "config_dir", "preamble", "brief"].map((key): [string, object] => (
      [`snapshot 少了 ${key}`, { ...item, snapshot: { ...snapshot, [key]: undefined } }])),
    ["ws 不是文字", { ...item, snapshot: { ...snapshot, ws: 5 } }],
    ...["kind", "run_id", "id", "title", "fingerprint", "mtime", "result"].map((key): [string, object] => (
      [`少了 ${key}`, { ...item, [key]: undefined }])),
    ["沒見過的 kind", { ...item, kind: "other" }],
    ["result 少了 outcome", { ...item, result: { code: null } }],
  ];
  it.each(brokenItems)("卡片%s：狀態與草稿都整份不採用", async (_name, broken) => {
    for (const whole of [{ ...state, inbox: { ...folder, items: [item, broken] } }, { ...state, runs: [{ ...run, proposals: { ...folder, items: [broken] } }] }]) {
      stubFetch(200, whole);
      expect(await fetchDispatchState(1234, "en").catch((e) => e)).toBeInstanceOf(DispatchError);
    }
    const { kind } = broken as { kind?: string };
    stubFetch(200, { boot_id: "b1", item: { ...broken, kind: kind === "proposal" ? "manual" : kind } });
    expect(await fetchManualDraft(1234, "en", "").catch((e) => e)).toBeInstanceOf(DispatchError);
  });

  it("草稿：不是手動的、沒有啟動編號的不採用；被擋下的（沒有快照）照收", async () => {
    for (const whole of [{ boot_id: "b1", item }, { item: draft.item }, null, { boot_id: "b1" }]) {
      stubFetch(200, whole);
      expect(await fetchManualDraft(1234, "en", "").catch((e) => e)).toBeInstanceOf(DispatchError);
    }
    const blocked = { boot_id: "b1", item: { ...draft.item, blocked: "config_unreadable", snapshot: null } };
    stubFetch(200, blocked);
    expect(await fetchManualDraft(1234, "en", "")).toEqual(blocked);
  });

  it.each([
    ["沒有 name", { problem: null, max: 12 }], ["沒有 problem", { name: "", max: 12 }], ["沒有 max", { name: "", problem: null }], ["不是物件", null],
  ])("名字檢查的回應%s：當成問不到，不能算合格", async (_name, body) => {
    stubFetch(200, body);
    expect(await checkName(1234, "x").catch((e) => e)).toBeInstanceOf(DispatchError);
  });

  it("sidecar 真的會回的每一種狀態都收得下", async () => {
    expect(Object.keys(realStates)).toEqual(
      ["empty", "disabled", "config_broken", "ended_run", "blocked_proposal", "created_proposal",
        "inbox_truncated", "inbox_unreadable"]);
    for (const [name, real] of Object.entries(realStates)) {
      stubFetch(200, real);
      expect(await fetchDispatchState(1234, "en").catch((e) => `${name}：${e}`)).toEqual(real);
    }
  });

  // 同步拋的話呼叫端的 catch 接不到，一筆壞資料會停掉整輪輪詢
  const broken = "r\ud800";
  it.each([
    ["end", () => endDispatchRun(1234, broken, "b1")],
    ["settle", () => settleAttempt(1234, "b1", { attempt_id: broken, kind: "inbox", run_id: "r1", id: "i1" })],
    ["redraw", () => redrawSession(1234, broken, "b1", 24, 80)],
    ["resize", () => resizeDispatchSession(1234, broken, 24, 80)],
    ["close", () => closeDispatchWorker(1234, broken)],
  ] as const)("編號放不進網址時是被拒絕的 Promise，不是同步拋錯：%s", async (_name, call) => {
    const mock = stubFetch(200, {});
    let result: unknown;
    try {
      result = await (call() as Promise<unknown>).catch((e: unknown) => ({ rejected: e }));
    } catch (e) {
      result = { threw: e };
    }
    expect(result).toEqual({ rejected: expect.any(DispatchError) });
    expect(mock).not.toHaveBeenCalled();
  });

  it("超過時限就中止請求並拋錯，即使 fetch 不理會中止", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => {
      signal = init.signal ?? undefined;
      return new Promise<Response>(() => {});
    }));
    let error: unknown;
    void fetchDispatchState(1234, "en").catch((e) => { error = e; });
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1);
    expect(error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(error).toMatchObject({ code: null, status: 0 });
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("一般分頁用的 resizeSession、closeSession 照舊只記 log、不拋", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    stubFetch(409, { error: "still_running" });
    await expect(closeSession(1234, "s1")).resolves.toBeUndefined();
    await expect(resizeSession(1234, "s1", 24, 80)).resolves.toBeUndefined();
  });
});
