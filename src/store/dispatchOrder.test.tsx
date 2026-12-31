// @vitest-environment jsdom
// 隨機先後：假的背景服務隨機重啟、換 port、斷線、撥時鐘、打亂回應順序。每一步都核對能不能操作，
// 最後安定下來要恢復，而且不再重送。人想得到的順序在 dispatchFreshness.test.tsx，這裡找想不到的。
//
// 種子固定，失敗會印出種子與步驟。環境變數 VITE_FUZZ＝幾輪、VITE_SEED＝從哪個種子開始。
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const ROUNDS = Number(import.meta.env.VITE_FUZZ ?? 300);
const FIRST_SEED = Number(import.meta.env.VITE_SEED ?? 1);
const STEPS = 45;
const TOO_OLD_MS = 6000;

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

/** 每個種子都產生同一串 0～1 的數字。 */
function randomFrom(seed: number): () => number {
  let a = seed * 2654435761;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface End { run_id: string; boot_id: string }
interface Ask {
  kind: "state" | "end";
  id: number;
  port: number;
  end?: End;
  signal?: AbortSignal | null;
  reply?: Response;
  resolve: (r: Response) => void;
  reject: (e: Error) => void;
}
/** 一次讀取送出的當下，和它拿到的是哪一次啟動。 */
interface Read { port: number; link: number; wall: number; mono: number; boot?: string; isOldWhenDelivered?: boolean }

const seen = { operable: 0, refused: 0, gone: 0, ended: 0, tooLate: 0 };

const json = (status: number, body: unknown) =>
  ({ ok: status === 200, status, json: async () => body }) as unknown as Response;
const stateOf = (boot: string, askId: number) => ({
  enabled: true, boot_id: boot, config_readable: true, limits: { per_run: 3, total: 6 },
  total_active: askId,                       // 借這一欄認出是哪一次讀取
  inbox: { status: "absent", truncated: false, skipped: 0, items: [] },
  runs: [{
    run_id: `r-${boot}`, active: true, ended_reason: null,
    dispatcher: { session_id: "s", alive: true, title: "", project_path: "/p", account: "w" },
    proposals: { status: "ok", truncated: false, skipped: 0, items: [] }, workers: [],
  }],
});
const isOld = (read: Read) => {
  const wall = Date.now() - read.wall;
  return wall < 0 || wall > TOO_OLD_MS || performance.now() - read.mono > TOO_OLD_MS;
};
const endKey = (end: End) => `${end.boot_id}:${end.run_id}`;

async function playRound(seed: number): Promise<void> {
  const random = randomFrom(seed);
  const pick = <T,>(from: T[]): T => from[Math.floor(random() * from.length)];
  const log: string[] = [];
  const fail = (why: string): never => { throw new Error(`種子 ${seed}：${why}\n${log.join("\n")}`); };

  vi.useFakeTimers();
  localStorage.clear();
  vi.resetModules();

  // ── 假的背景服務，與「應該成立什麼」的帳 ──
  let boots = 0;
  const newBoot = () => `b${boots++}`;
  const server: Record<number, string> = { 1: newBoot(), 2: newBoot() };
  let asks: Ask[] = [];
  let nextId = 0;
  let link = 0;
  let endsSent = 0;
  let isCalm = false;
  const reads = new Map<number, Read>();
  const gone = new Set<string>();            // 「port:啟動」：前端收到過「不在了」
  const done = new Set<string>();            // 前端收到過「已結束」
  const owed = new Map<string, End>();       // 還沒確認、不能不見的待送
  const wrong: string[] = [];

  const stored = Array.from({ length: Math.floor(random() * 4) }, (_, i) => (
    { run_id: `p${i}`, boot_id: pick(["old1", "old2", server[1], server[2]]) }));
  stored.forEach((end) => owed.set(endKey(end), end));
  localStorage.setItem("fledge.dispatch.pendingEnds", JSON.stringify(stored));

  const { useAppStore: app } = await import("./useAppStore");
  const { useDispatchStore: dispatch } = await import("./useDispatchStore");
  const poll = await import("../lib/dispatchPoll");

  const recordEndSent = (port: number, end: End) => {
    endsSent += 1;
    if (gone.has(`${port}:${end.boot_id}`)) wrong.push(`port ${port} 說過不在了，又對它送 ${endKey(end)}`);
    if (done.has(endKey(end))) wrong.push(`已經結束的又送一次 ${endKey(end)}`);
    const isWaiting = asks.some((a) => a.end && a.port === port && endKey(a.end) === endKey(end) && !a.signal?.aborted);
    if (isWaiting) wrong.push(`前一次還沒回來就疊著送 ${endKey(end)}`);
  };
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    const port = Number(/:(\d+)\//.exec(url)![1]);
    const id = nextId++;
    if (url.endsWith("/end")) {
      const end = { run_id: /runs\/([^/]+)\//.exec(url)![1], boot_id: JSON.parse(String(init!.body)).boot_id as string };
      recordEndSent(port, end);
      asks.push({ kind: "end", id, port, end, signal: init!.signal, resolve, reject });
    } else {
      reads.set(id, { port, link, wall: Date.now(), mono: performance.now() });
      asks.push({ kind: "state", id, port, resolve, reject });
    }
  })));

  /** 背景服務處理的當下內容就固定了：之後可以再重啟，回應可以更晚才到。 */
  const process = (ask: Ask): Response => {
    if (ask.reply) return ask.reply;
    const boot = server[ask.port];
    if (!isCalm && random() < 0.1) ask.reply = json(503, { boot_id: boot, error: "busy" });
    else if (ask.end) {
      ask.reply = ask.end.boot_id === boot
        ? json(200, { boot_id: boot, run_id: ask.end.run_id, ended: true })
        : json(409, { boot_id: boot, error: "boot_changed" });
    } else {
      reads.get(ask.id)!.boot = boot;
      ask.reply = json(200, stateOf(boot, ask.id));
    }
    return ask.reply;
  };
  const deliver = (ask: Ask) => {
    const response = process(ask);
    asks = asks.filter((other) => other !== ask);
    const read = reads.get(ask.id);
    if (read && isOld(read)) read.isOldWhenDelivered = true;
    ask.resolve(response);
    if (!ask.end) return;
    if (ask.signal?.aborted) {
      seen.tooLate += 1;                     // 前端已經放棄，等於沒收到
    } else if (response.status === 409) {
      gone.add(`${ask.port}:${ask.end.boot_id}`);
      seen.gone += 1;
    } else if (response.status === 200) {
      done.add(endKey(ask.end));
      owed.delete(endKey(ask.end));
      seen.ended += 1;
    }
  };

  const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const change = (to: { port?: number; backendStatus?: "up" | "suspect" | "down" }) => {
    const now = app.getState();
    const next = { port: now.port, backendStatus: now.backendStatus, ...to };
    if (next.port !== now.port || next.backendStatus !== now.backendStatus) link += 1;
    app.setState(to);
  };

  // 平常也不問能不能操作：問了會順便記下「太舊」，蓋掉沒有人問的時候才有的錯
  const isQuiet = seed % 3 === 0;
  const check = (isForced = false) => {
    const now = dispatch.getState();
    for (const end of owed.values()) {
      if (!now.pendingEnds.some((e) => e.run_id === end.run_id && e.boot_id === end.boot_id)) {
        wrong.push(`還欠著的不見了 ${endKey(end)}`);
      }
    }
    if (wrong.length) fail(wrong.join("、"));
    if (isQuiet && !isForced && random() < 0.85) return;
    if (!now.canAct()) {
      seen.refused += 1;
      return;
    }
    seen.operable += 1;
    const read = reads.get(now.data!.total_active)!;
    if (gone.has(`${read.port}:${now.data!.boot_id}`)) wrong.push("這次啟動已確認不在");
    if (read.link !== link) wrong.push("不是這段連線送出的");
    if (read.port !== app.getState().port) wrong.push("是別的 port 的內容");
    if (app.getState().backendStatus !== "up") wrong.push("沒連上");
    if (isOld(read)) wrong.push("太舊");
    if (read.isOldWhenDelivered) wrong.push("採用時就太舊了");
    if (wrong.length) fail(`不該能操作：${wrong.join("、")}`);
  };

  // 讀到另一次啟動的內容時，舊的待送照規則清掉
  dispatch.subscribe(({ data }) => {
    if (data === null) return;
    for (const [key, end] of owed) if (end.boot_id !== data.boot_id) owed.delete(key);
  });
  let isJumpy = false;
  const offPoll = poll.onPoll(() => {
    if (!isJumpy || random() < 0.5) return;
    isJumpy = false;
    log.push("  訂閱者換 port");
    change({ port: 3 - app.getState().port! });
  });

  // ── 隨機的一步 ──
  const steps: [weight: number, step: () => Promise<void> | void][] = [
    [22, () => {
      if (!asks.length) return;
      const ask = pick(asks);
      log.push(`處理 ${ask.kind}#${ask.id}@${ask.port}`);
      process(ask);
    }],
    [28, async () => {
      if (!asks.length) return;
      const ask = pick(asks);
      deliver(ask);
      log.push(`送達 ${ask.kind}#${ask.id}@${ask.port} ${ask.reply!.status} ${ask.end?.boot_id ?? reads.get(ask.id)?.boot ?? ""}`);
      await flush();
    }],
    [4, async () => {
      if (!asks.length) return;
      const ask = pick(asks);
      asks = asks.filter((other) => other !== ask);
      log.push(`連不上 ${ask.kind}#${ask.id}`);
      ask.reject(new TypeError("Failed to fetch"));
      await flush();
    }],
    [8, () => {
      const port = pick([1, 2]);
      server[port] = newBoot();
      log.push(`port ${port} 重啟成 ${server[port]}`);
    }],
    [6, async () => {
      const backendStatus = pick(["up", "up", "suspect", "down"] as const);
      log.push(`狀態 ${backendStatus}`);
      await act(async () => change({ backendStatus }));
      await flush();
    }],
    [4, async () => {
      const port = pick([1, 2]);
      log.push(`換 port ${port}`);
      await act(async () => change({ port }));
      await flush();
    }],
    [4, async () => {
      log.push("同一次更新內換走又換回");
      await act(async () => {
        const port = app.getState().port!;
        if (random() < 0.5) {
          change({ port: 3 - port });
          change({ port });
        } else {
          change({ backendStatus: "down" });
          change({ backendStatus: "up" });
        }
      });
      await flush();
    }],
    [4, async () => {
      const { data } = dispatch.getState();
      if (!data) return;
      const end = { run_id: data.runs[0].run_id, boot_id: data.boot_id };
      log.push(`使用者結束 ${endKey(end)}`);
      done.delete(endKey(end));              // 同一輪再結束一次，本來就會再送
      owed.set(endKey(end), end);
      await act(async () => dispatch.getState().endRunLocally(end.run_id));
    }],
    [3, () => {
      const ms = pick([-7_200_000, -3000, 3000, 7_200_000]);
      log.push(`時鐘 ${ms}`);
      vi.setSystemTime(Date.now() + ms);
    }],
    [2, async () => {
      log.push("重設");
      await act(async () => { dispatch.getState().resetForSidecar(); });
      link += 1;
      await flush();
    }],
    [2, () => { isJumpy = true; }],
    [13, async () => {
      const ms = pick([50, 500, 2000, 2000, 4000]);
      log.push(`過 ${ms}`);
      await flush(ms);
    }],
  ];
  const pickStep = () => {
    let at = random() * 100;
    return steps.find(([weight]) => (at -= weight) < 0)![1];
  };

  app.setState({ startup: "ready", port: 1, backendStatus: "up", config: null });
  renderHook(() => poll.useDispatchPoller());
  await flush();
  for (let i = 0; i < STEPS; i++) {
    await pickStep()();
    check();
  }

  // ── 安定下來：背景服務不再變、回應都很快 ──
  isJumpy = false;
  isCalm = true;
  log.push("安定下來");
  const deliverAll = async (times: number, ms: number) => {
    for (let i = 0; i < times; i++) {
      [...asks].forEach(deliver);
      await flush(ms);
    }
  };
  await act(async () => change({ backendStatus: "up" }));
  await deliverAll(40, 500);
  check(true);
  const { data, pendingEnds, canAct } = dispatch.getState();
  if (data?.boot_id !== server[app.getState().port!] || !canAct()) fail("沒有恢復");
  if (pendingEnds.length) fail(`還有沒清掉的 ${JSON.stringify(pendingEnds)}`);
  const before = endsSent;
  await deliverAll(6, 1000);
  if (endsSent !== before) fail("清完了還在送");

  offPoll();
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
}

it("隨機先後：不該能操作時從來不能操作、待送的不會不見也不會多送，安定之後會恢復", async () => {
  for (let i = 0; i < ROUNDS; i++) await playRound(FIRST_SEED + i);
  if (import.meta.env.VITE_FUZZ) console.log(`${ROUNDS} 輪，每輪 ${STEPS} 步：${JSON.stringify(seen)}`);
  // 每一種情況都真的遇到過，不是一直停在不能操作而通過
  expect(Math.min(seen.operable, seen.refused, seen.gone, seen.ended)).toBeGreaterThan(ROUNDS / 5);
}, 600_000);
