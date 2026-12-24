import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
import {
  DispatchError, REQUEST_TIMEOUT_MS, closeDispatchWorker, endDispatchRun, fetchDispatchState, fetchManualDraft,
  postLaunch, redrawSession, resizeDispatchSession, settleAttempt,
} from "./dispatchApi";
import { closeSession, resizeSession, setAuthToken } from "./sidecar";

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

const state = { boot_id: "b1", enabled: false, runs: [] };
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
    ["manual", () => fetchManualDraft(1234, "en"), { boot_id: "b1", item: {} },
      "GET", "/api/dispatch/manual-draft?lang=en", undefined],
    ["launch", () => postLaunch(1234, "b1", "en", [{ kind: "inbox", run_id: "r1", id: "p1", fingerprint: "f", attempt_id: "a" }]),
      { boot_id: "b1", results: [] }, "POST", "/api/dispatch/launch",
      { boot_id: "b1", lang: "en", items: [{ kind: "inbox", run_id: "r1", id: "p1", fingerprint: "f", attempt_id: "a" }] }],
    ["settle", () => settleAttempt(1234, "a1", "b1"), { boot_id: "b1", result: {} },
      "POST", "/api/dispatch/attempts/a1/settle", { boot_id: "b1" }],
    ["redraw", () => redrawSession(1234, "s1", "b1", 24, 80), { boot_id: "b1" },
      "POST", "/api/dispatch/sessions/s1/redraw", { boot_id: "b1", rows: 24, cols: 80 }],
    ["resize", () => resizeDispatchSession(1234, "s1", 24, 80), { resized: "s1" },
      "POST", "/api/sessions/s1/resize", { rows: 24, cols: 80 }],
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
    stubFetch(200, { runs: [] });   // 沒有 boot_id：分不出是哪一次啟動，不能當成狀態套用
    expect(await caught(fetchDispatchState(1234, "en"))).toBeInstanceOf(DispatchError);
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
