// @vitest-environment jsdom
// 開工的卡片：使用者看到什麼、什麼時候能按、按下去送出什麼。假的 sidecar，真的輪詢、store 與面板。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import i18n from "../i18n";
import type { DispatchState, LaunchItem, LaunchRequestItem, LaunchResult, RunView } from "../lib/dispatchApi";
import { useDispatchLaunches } from "../lib/dispatchLaunch";
import { useDispatchPoller } from "../lib/dispatchPoll";
import en from "../locales/en/dispatch.json";
import zh from "../locales/zh-TW/dispatch.json";
import { useAppStore } from "../store/useAppStore";
import { useDispatchStore } from "../store/useDispatchStore";
import { Dispatch } from "./Dispatch";

const fill = (s: string, vars: Record<string, string | number>) =>
  s.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars[k]));

const snapshot = (over: Partial<NonNullable<LaunchItem["snapshot"]>> = {}) => ({
  project_path: "/很長/的 路徑/app", account: "work", config_dir: "/Users/me/.claude-work", ws: "w1a2b3c4",
  session_name: "調度 w1a2｜標題", preamble: "這是前言", brief: "第一行\n第二行", ...over,
});
const item = (over: Partial<LaunchItem> = {}): LaunchItem => ({
  kind: "proposal", run_id: "r1", id: "p1", title: "標題 p1", mtime: null, state: "pending", blocked: null,
  maybe_processed: false, fingerprint: `f-${over.id ?? "p1"}`, result: null, snapshot: snapshot(), ...over,
});
const inboxItem = (over: Partial<LaunchItem> = {}) =>
  item({ kind: "inbox", run_id: "new1", id: "i1", title: "請求 i1", snapshot: snapshot({ ws: null }), ...over });
const draftItem = (over: Partial<LaunchItem> = {}) =>
  item({ kind: "manual", run_id: "new2", id: "m1", title: "", snapshot: snapshot({ ws: null, brief: "" }), ...over });
const folder = (items: LaunchItem[]) => ({ status: "ok" as const, truncated: false, skipped: 0, items });
const run = (items: LaunchItem[], over: Partial<RunView> = {}): RunView => ({
  run_id: "r1", active: true, ended_reason: null,
  dispatcher: { session_id: "d-r1", alive: true, project_path: "/p/hub", account: "work" },
  proposals: folder(items), workers: [], ...over,
});
const state = (over: Partial<DispatchState> = {}): DispatchState => ({
  enabled: true, boot_id: "b1", config_readable: true, limits: { per_run: 3, total: 6 }, total_active: 0,
  inbox: folder([]), runs: [run([item()])], ...over,
});
const result = (attemptId: string, over: Partial<LaunchResult> = {}): LaunchResult => ({
  attempt_id: attemptId, outcome: "created", code: null, role: "worker", run_id: "r1", ws: "w1", session_id: "s1",
  title: "標題 p1", project_path: "/p", account: "work", ...over,
});
const failed = (code: string, outcome: LaunchResult["outcome"] = "rejected"): Partial<LaunchResult> =>
  ({ outcome, code, session_id: null, ws: null });

const reply = (status: number, body: unknown) =>
  ({ ok: status === 200, status, json: async () => body }) as unknown as Response;

let current: DispatchState;
let onState: (() => Response | Promise<Response>) | null;
let answers: (id: string) => Partial<LaunchResult>;
let onDraft: () => Response | Promise<Response>;
let onLaunch: (() => Response | Promise<Response>) | null;
let launched: LaunchRequestItem[][];
let drafts: string[];

const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const show = async (next: DispatchState) => { current = next; await wait(2000); };
const Panel = () => { useDispatchPoller(); useDispatchLaunches(); return <Dispatch isActive />; };
const open = async (first: DispatchState) => { current = first; const ui = render(<Panel />); await wait(); return ui; };

const card = (title: string) => screen.getByRole("article", { name: title });
const button = (name: string, of: HTMLElement = document.body) => within(of).queryByRole<HTMLButtonElement>("button", { name });
const agree = (title = "標題 p1") => button(en.card.agree, card(title));
const pick = (title: string) => within(card(title)).getByRole<HTMLInputElement>("checkbox");
const click = async (el: HTMLElement | null) => { await act(async () => { fireEvent.click(el!); }); };
const text = () => screen.getByTestId("dispatch-panel").textContent ?? "";
const ids = () => launched.map((items) => items.map((i) => i.id));

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
  localStorage.clear();
  await i18n.changeLanguage("en");
  onState = null;
  onLaunch = null;
  answers = () => ({});
  onDraft = () => reply(200, { boot_id: "b1", item: draftItem() });
  launched = [];
  drafts = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes("/api/dispatch/state")) return onState ? onState() : reply(200, current);
    if (url.includes("/manual-draft")) { drafts.push(url); return onDraft(); }
    if (url.endsWith("/api/dispatch/launch")) {
      const { items } = JSON.parse(String(init!.body)) as { items: LaunchRequestItem[] };
      launched.push(items);
      return onLaunch ? onLaunch() : reply(200, { boot_id: "b1", results: items.map((i) => result(i.attempt_id, answers(i.id))) });
    }
    return reply(503, { boot_id: "b1", error: "busy" });
  }));
  useDispatchStore.setState(useDispatchStore.getInitialState(), true);
  useAppStore.setState({ startup: "ready", port: 1, backendStatus: "up", tabs: [], activeTabId: null,
    config: { version: 1, roots: [], accounts: {}, manual_projects: [], project_overrides: {}, ui: { theme: "nightfall" }, dispatcher_project: "/p/hub" } });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("看到的就是會送出的", () => {
  it.each(["提案", "收件匣", "手動"])("%s：完整路徑、帳號、設定目錄、前言與交接全文都等於快照", async (which) => {
    const snap = snapshot({ brief: "交接 <b>粗體</b>\n# 標題\n<script>x</script>" });
    onDraft = () => reply(200, { boot_id: "b1", item: draftItem({ snapshot: { ...snap, ws: null } }) });
    await open(state({ inbox: folder(which === "收件匣" ? [inboxItem({ snapshot: { ...snap, ws: null } })] : []),
      runs: [run(which === "提案" ? [item({ snapshot: snap })] : [])] }));
    if (which === "手動") await click(button(en.new.button));
    const [shown] = screen.getAllByRole("article");
    const facts = [...shown.querySelectorAll("dd")].map((d) => d.textContent);
    expect(facts).toEqual([snap.project_path, snap.account, snap.config_dir, ...(which === "提案" ? [snap.ws] : [])]);
    expect([...shown.querySelectorAll("pre")].map((p) => p.textContent)).toEqual([snap.brief, snap.preamble]);
    expect(shown.querySelector("pre")!.children).toHaveLength(0);         // 純文字，不解析
    expect(shown.querySelector("details")!.open).toBe(false);
  });

  it("寫出字數與行數；下面還有內容時說一聲，捲到底就收掉；按鈕在捲動區外", async () => {
    const brief = `開頭${"\n".repeat(7000)}藏在最後面`;
    const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(9000);
    const view = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
    try {
      await open(state({ runs: [run([item({ snapshot: snapshot({ brief }) })])] }));
      expect(text()).toContain(fill(en.card.brief, { chars: 7007, lines: 7001 }));
      expect(text()).toContain(en.card.more_below);
      const box = within(card("標題 p1")).getByLabelText(en.card.brief_label);
      expect(box.textContent).toBe(brief);
      expect(box.contains(agree())).toBe(false);
      box.scrollTop = 8700;
      fireEvent.scroll(box);
      expect(text()).not.toContain(en.card.more_below);
    } finally { height.mockRestore(); view.mockRestore(); }
  });

  it("8000 字、其中一行 5000 字：全文都在，按鈕在捲動區外；那一格會折行、有高度上限", async () => {
    const brief = `${"長".repeat(5000)}\n${"字".repeat(2999)}`;
    await open(state({ runs: [run([item({ snapshot: snapshot({ brief }) })])] }));
    const box = within(card("標題 p1")).getByLabelText(en.card.brief_label);
    expect(box.textContent).toBe(brief);
    expect(box.contains(agree())).toBe(false);
    expect(text()).toContain(fill(en.card.brief, { chars: 8000, lines: 2 }));
    expect(box.className).toBe("dispatch-text");
  });

  it("字數以看得到的字算，表情符號不算兩個", async () => {
    await open(state({ runs: [run([item({ snapshot: snapshot({ brief: "👍好" }) })])] }));
    expect(text()).toContain(fill(en.card.brief, { chars: 2, lines: 1 }));
  });

  it("提醒新分頁可能先問要不要信任；沒有可以開的就不提", async () => {
    await open(state());
    expect(text()).toContain(en.card.trust);
    await show(state({ runs: [run([item({ blocked: "project_unknown", snapshot: null })])] }));
    expect(text()).not.toContain(en.card.trust);
  });
});

describe("同意", () => {
  it("連按兩下只送出一次；送出期間說正在開工", async () => {
    onLaunch = () => new Promise(() => {});
    await open(state());
    const yes = agree()!;
    await act(async () => { fireEvent.click(yes); fireEvent.click(yes); });
    expect(ids()).toEqual([["p1"]]);
    expect(agree()).toBeNull();
    expect(text()).toContain(en.status.sending);
  });

  it("沒收到回應：說還不知道，按鈕收掉", async () => {
    onLaunch = () => Promise.reject(new TypeError("Failed to fetch"));
    await open(state());
    await click(agree());
    expect(text()).toContain(en.status.unknown);
    expect(agree()).toBeNull();
  });

  it("畫面沒有重畫、內容已經太舊：按了不送，說等更新；讀到新的就收掉", async () => {
    await open(state());
    vi.setSystemTime(Date.now() + 7000);          // 計時器沒有走，按鈕看起來還能按
    expect(agree()!.disabled).toBe(false);
    onState = () => new Promise(() => {});
    await click(agree());
    expect(launched).toEqual([]);
    expect(card("標題 p1").textContent).toContain(en.status.outdated);
    onState = null;
    await wait(2000);
    expect(text()).not.toContain(en.status.outdated);
    await click(agree());
    expect(ids()).toEqual([["p1"]]);
  });

  it("讀不到新內容、或那一輪結束：按鈕停用，內容仍在", async () => {
    await open(state());
    onState = () => reply(503, { boot_id: "b1", error: "busy" });
    await wait(2000);
    expect(agree()!.disabled).toBe(true);
    expect(card("標題 p1").textContent).toContain("第二行");
    onState = null;
    await show(state());
    expect(agree()!.disabled).toBe(false);
    await act(async () => { useDispatchStore.getState().endRunLocally("r1"); });
    expect(agree()!.disabled).toBe(true);
    expect(card("標題 p1").textContent).toContain("第二行");
  });

  it("切換介面語言：舊語言的卡片不能按，讀到新的才可以", async () => {
    await open(state());
    onState = () => new Promise(() => {});
    await act(async () => { await i18n.changeLanguage("zh-TW"); });
    expect(button(zh.card.agree)!.disabled).toBe(true);
    await wait(12_000);
    onState = null;
    await wait(4000);
    expect(button(zh.card.agree)!.disabled).toBe(false);
  });

  it("spawn_failed、stale、名額不足之後可以再按，並說明原因；失聯的不行，請換編號", async () => {
    await open(state());
    for (const [code, outcome] of [["spawn_failed", "failed"], ["stale", "rejected"], ["total_quota", "rejected"]] as const) {
      answers = () => failed(code, outcome);
      await click(agree());
      expect(text()).toContain(en.code[code]);
      expect(agree()!.disabled).toBe(false);
    }
    answers = () => failed("start_lost", "failed");
    await click(agree());
    expect(text()).toContain(en.code.start_lost);
    expect(agree()).toBeNull();
  });

  it("開好的：等更新 → 已開工 → 分頁沒掛上 → 程式結束，各說各的", async () => {
    onLaunch = null;
    await open(state());
    onState = () => new Promise(() => {});
    await click(agree());
    await wait();
    expect(text()).toContain(en.status.arriving);
    expect(agree()).toBeNull();
    onState = null;
    const worker = { ws: "w1", session_id: "s1", title: "標題 p1", project_path: "/p", account: "work" };
    const made = item({ state: "created", snapshot: null, result: result("a") });
    current = state({ runs: [run([made], { workers: [worker] })] });
    await wait(14_000);
    expect(text()).toContain(en.status.open);
    await act(async () => { useAppStore.setState({ tabs: [] }); });
    expect(text()).toContain(en.status.unattached);
    expect(text()).not.toContain(en.status.open);
    await show(state({ runs: [run([made])] }));
    expect(text()).toContain(en.status.exited);
  });

  it("等了多久從檔案時間算；時間在未來的不說", async () => {
    const nowSeconds = Date.now() / 1000;
    await open(state({ runs: [run([item({ mtime: nowSeconds - 300 }), item({ id: "p2", title: "p2", mtime: nowSeconds + 9999 }),
      item({ id: "p3", title: "p3", mtime: nowSeconds - 59 }), item({ id: "p4", title: "p4", mtime: nowSeconds - 7300 })])] }));
    expect(card("p3").textContent).toContain(en.card.waited_now);
    expect(card("p4").textContent).toContain(fill(en.card.waited_hours, { n: 2 }));
    expect(card("標題 p1").textContent).toContain(fill(en.card.waited_minutes, { n: 5 }));
    expect(card("p2").querySelector(".dispatch-waited")).toBeNull();
  });
});

describe("一次同意多張", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => item({ id: `p${i}`, title: `t${i}` }));
  const batch = (n: number) => button(fill(en.card.agree_picked, { n }));

  it("照勾選的順序一次送出；各卡顯示自己的結果", async () => {
    answers = (id) => (id === "p0" ? failed("run_quota") : failed("spawn_failed", "failed"));
    await open(state({ runs: [run(many(3))] }));
    await click(pick("t2"));
    await click(pick("t0"));
    await click(batch(2));
    expect(ids()).toEqual([["p2", "p0"]]);
    expect(card("t0").textContent).toContain(en.code.run_quota);
    expect(card("t2").textContent).toContain(en.code.spawn_failed);
    expect(card("t1").textContent).not.toContain(en.code.spawn_failed);
    expect(pick("t0").checked).toBe(false);
  });

  it("最多勾 6 張，滿了其他的不能勾；取消一張就可以", async () => {
    await open(state({ runs: [run(many(7))] }));
    for (let i = 0; i < 6; i++) await click(pick(`t${i}`));
    expect(pick("t6").disabled).toBe(true);
    expect(batch(6)).not.toBeNull();
    await click(pick("t0"));
    expect(pick("t6").disabled).toBe(false);
  });

  it("勾選後內容改變：自動取消，按同意不會送出它；變回原樣也不會自己勾回來", async () => {
    await open(state({ runs: [run(many(2))] }));
    await click(pick("t0"));
    await click(pick("t1"));
    const [a, b] = many(2);
    await show(state({ runs: [run([{ ...a, fingerprint: "changed" }, b])] }));
    expect([pick("t0").checked, pick("t1").checked]).toEqual([false, true]);
    await show(state({ runs: [run([a, b])] }));
    expect(pick("t0").checked).toBe(false);
    await click(batch(1));
    expect(ids()).toEqual([["p1"]]);
  });

  it("換到另一輪，勾選不會帶過去", async () => {
    const other = run([item({ run_id: "r2", id: "p0", title: "另一輪", fingerprint: "f-p0" })], { run_id: "r2" });
    await open(state({ runs: [run(many(1)), other] }));
    await click(pick("t0"));
    await click(document.querySelectorAll<HTMLElement>(".dispatch-run")[1]);
    expect(pick("另一輪").checked).toBe(false);
    expect(batch(1)).toBeNull();
  });
});

describe("收件匣與較早的請求", () => {
  it("較早的預設收合、不計入件數；要按兩次才送出，也可以反悔", async () => {
    await open(state({ inbox: folder([inboxItem(), inboxItem({ id: "i2", title: "舊的", maybe_processed: true })]), runs: [] }));
    expect(screen.getByRole("region", { name: en.inbox.title }).querySelector(".dispatch-n")!.textContent).toBe("1");
    expect(screen.queryByRole("article", { name: "舊的" })).toBeNull();
    await click(button(fill(en.earlier.title, { n: 1 })));
    expect(text()).toContain(en.earlier.desc);
    await click(button(en.card.agree, card("舊的")));
    expect(launched).toEqual([]);
    await click(button(en.card.cancel, card("舊的")));
    await click(button(en.card.agree, card("舊的")));
    await click(button(en.earlier.confirm, card("舊的")));
    expect(ids()).toEqual([["i2"]]);
  });

  it("等確認的時候內容變了、或換了語言：要重新按起", async () => {
    const old = (over: Partial<LaunchItem> = {}) => state({ inbox: folder([inboxItem({ maybe_processed: true, ...over })]), runs: [] });
    await open(old());
    await click(button(fill(en.earlier.title, { n: 1 })));
    await click(button(en.card.agree, card("請求 i1")));
    await show(old({ fingerprint: "changed" }));
    expect(button(en.earlier.confirm)).toBeNull();
    await click(button(en.card.agree, card("請求 i1")));
    await act(async () => { await i18n.changeLanguage("zh-TW"); });
    await wait(2000);
    expect(button(zh.earlier.confirm)).toBeNull();
    expect(launched).toEqual([]);
  });

  it("新的請求按一次就送出", async () => {
    await open(state({ inbox: folder([inboxItem()]), runs: [] }));
    await click(agree("請求 i1"));
    expect(launched[0][0]).toMatchObject({ kind: "inbox", run_id: "new1", id: "i1", fingerprint: "f-i1" });
  });
});

describe("新的總調度", () => {
  const start = () => button(en.new.confirm);
  const openDraft = () => click(button(en.new.button));

  it("一輪都沒有的時候也按得到；先看過內容，確認後才送出", async () => {
    await open(state({ runs: [] }));
    expect(text()).toContain(en.run.none);
    expect(button(en.new.button)).not.toBeNull();
    await openDraft();
    expect(launched).toEqual([]);
    expect(text()).toContain("/Users/me/.claude-work");
    expect(text()).toContain(en.card.no_brief);
    answers = () => ({ role: "dispatcher", run_id: "new2", session_id: "d2", ws: null });
    await click(start());
    expect(launched[0][0]).toMatchObject({ kind: "manual", run_id: "new2", id: "m1", fingerprint: "f-m1" });
    await wait();
    expect(screen.queryByRole("article")).toBeNull();
  });

  it("取消不送出；沒有設定總調度專案就沒有按鈕", async () => {
    await open(state({ runs: [] }));
    await openDraft();
    await click(button(en.card.cancel));
    expect(start()).toBeNull();
    expect(launched).toEqual([]);
    await act(async () => { useAppStore.setState({ config: null }); });
    expect(button(en.new.button)).toBeNull();
  });

  it("送出時內容已經變了：拿新的一份、說明原因，要重新確認；不自己再送", async () => {
    await open(state({ runs: [] }));
    await openDraft();
    answers = () => failed("stale");
    onDraft = () => reply(200, { boot_id: "b1", item: draftItem({ id: "m2", run_id: "new3", snapshot: snapshot({ ws: null, brief: "", account: "home" }) }) });
    await click(start());
    await wait();
    expect(ids()).toEqual([["m1"]]);
    expect(text()).toContain(en.code.stale);
    expect(text()).toContain("home");
    answers = () => ({});
    await click(start());
    expect(ids()).toEqual([["m1"], ["m2"]]);
  });

  it("啟動途中失聯：說明會占住名額，不能再按；留在畫面上直到使用者關掉", async () => {
    await open(state({ runs: [] }));
    await openDraft();
    answers = () => failed("start_lost", "failed");
    await click(start());
    await wait(4000);
    expect(text()).toContain(en.code.start_lost);
    expect(start()).toBeNull();
    expect(drafts).toHaveLength(1);
  });

  it("開著的時候切換語言：關閉", async () => {
    await open(state({ runs: [] }));
    await openDraft();
    await act(async () => { await i18n.changeLanguage("zh-TW"); });
    expect(screen.queryByRole("article")).toBeNull();
    expect(button(zh.new.button)).not.toBeNull();
  });

  it("草稿是另一次啟動的、或背景服務之後換了：不能用", async () => {
    onDraft = () => reply(200, { boot_id: "b2", item: draftItem() });
    await open(state({ runs: [] }));
    await openDraft();
    expect(screen.queryByRole("article")).toBeNull();
    expect(text()).toContain(en.new.failed);
    onDraft = () => reply(200, { boot_id: "b1", item: draftItem() });
    await openDraft();
    expect(start()).not.toBeNull();
    current = state({ boot_id: "b2", runs: [] });
    await wait(4000);
    expect(screen.queryByRole("article")).toBeNull();
    expect(launched).toEqual([]);
  });

  it("內容太舊：畫面沒有重畫時直接按，不去拿草稿；草稿開著時過期，按開始也不送出", async () => {
    await open(state({ runs: [] }));
    await openDraft();
    onState = () => new Promise(() => {});
    vi.setSystemTime(Date.now() + 7000);
    await click(start());
    expect(launched).toEqual([]);
    expect(text()).toContain(en.status.outdated);
    await click(button(en.card.cancel));
    expect(drafts).toHaveLength(1);
    onState = null;
    await wait(12_000);
    vi.setSystemTime(Date.now() + 7000);
    onState = () => new Promise(() => {});
    expect(button(en.new.button)!.disabled).toBe(false);
    await openDraft();
    expect(drafts).toHaveLength(1);
    expect(text()).toContain(en.new.failed);
  });

  it("忙與拿不到各說各的，可以再按", async () => {
    onDraft = () => reply(503, { boot_id: "b1", error: "busy" });
    await open(state({ runs: [] }));
    await openDraft();
    expect(text()).toContain(en.new.busy);
    onDraft = () => Promise.reject(new TypeError("x"));
    await openDraft();
    expect(text()).toContain(en.new.failed);
    onDraft = () => reply(200, { boot_id: "b1", item: draftItem() });
    await openDraft();
    expect(start()).not.toBeNull();
  });

  it("草稿被擋下：說明原因，沒有開始鍵", async () => {
    onDraft = () => reply(200, { boot_id: "b1", item: draftItem({ blocked: "account_ambiguous", snapshot: null }) });
    await open(state({ runs: [] }));
    await openDraft();
    expect(text()).toContain(en.code.account_ambiguous);
    expect(start()).toBeNull();
  });
});

describe("文案", () => {
  // 計畫裡列的每一個代碼：卡片被擋下的理由，加上開工的結果
  const BLOCKED = ["unreadable", "id_mismatch", "id_reused", "start_lost", "title_invalid", "brief_empty", "brief_too_long",
    "brief_has_control", "project_unknown", "project_missing", "project_is_dispatcher", "account_unresolved",
    "account_ambiguous", "config_unreadable", "path_unsupported", "run_ended"];
  const RESULTS = ["stale", "already_handled", "run_quota", "total_quota", "attempt_cancelled", "shutting_down", "gone", "spawn_failed"];

  it("每個代碼中英都有自己的一句話，沒有多的", () => {
    for (const catalog of [en.code, zh.code] as Record<string, string>[]) {
      expect(Object.keys(catalog).sort()).toEqual([...BLOCKED, ...RESULTS].sort());
      expect(new Set(Object.values(catalog)).size).toBe(BLOCKED.length + RESULTS.length);
    }
  });

  it("畫面真的用它；沒見過的代碼顯示通用的一句", async () => {
    await open(state({ runs: [run([...BLOCKED, "brand_new"].map((code) => item({ id: code, title: code, blocked: code, snapshot: null })))] }));
    for (const code of BLOCKED) expect(card(code).textContent).toContain((en.code as Record<string, string>)[code]);
    expect(card("brand_new").textContent).toContain(fill(en.code_unknown.blocked, { code: "brand_new" }));
    expect(screen.queryAllByRole("button", { name: en.card.agree })).toEqual([]);
    cleanup();
    answers = () => failed("other_new");
    await open(state());
    await click(agree());
    expect(text()).toContain(fill(en.code_unknown.result, { code: "other_new" }));
  });

  it("看不見的字要說出來；名額額滿說明失聯的也占著；檔案太多說明刪掉之後看得到；讀不出來說明權限", () => {
    expect([zh.code.title_invalid, zh.code.brief_has_control].every((s) => s.includes("看不見的字"))).toBe(true);
    expect([en.code.title_invalid, en.code.brief_has_control].every((s) => s.includes("invisible characters"))).toBe(true);
    for (const key of ["run_quota", "total_quota"] as const) {
      expect(zh.code[key]).toContain("失去聯絡");
      expect(en.code[key]).toContain("lost contact");
    }
    expect(zh.truncated).toContain("刪掉一些檔案之後就看得到");
    expect(en.truncated).toContain("Delete some files to see the rest");
    for (const key of ["inbox", "waiting"] as const) {
      expect(zh[key].unreadable).toContain("權限");
      expect(en[key].unreadable).toContain("permissions");
    }
  });
});
