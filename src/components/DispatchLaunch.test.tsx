// @vitest-environment jsdom
// 開工的卡片：使用者看到什麼、什麼時候能按、按下去送出什麼。假的 sidecar，真的輪詢、store 與面板。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import i18n from "../i18n";
import type { DispatchState, LaunchItem, LaunchRequestItem, LaunchResult, RunView } from "../lib/dispatchApi";
import { askLaunch, useDispatchLaunches } from "../lib/dispatchLaunch";
import { fakeLaunchLayout, fakeLayout } from "../testing/fakeLayout";
import { useDispatchPoller } from "../lib/dispatchPoll";
import en from "../locales/en/dispatch.json";
import zh from "../locales/zh-TW/dispatch.json";
import { useAppStore } from "../store/useAppStore";
import { useDispatchStore } from "../store/useDispatchStore";
import { ContextMenu } from "./ContextMenu";
import { Dispatch } from "./Dispatch";
import { useOutdatedNotice } from "./DispatchLaunch";
import { LaunchConfirm } from "./LaunchConfirm";

const fill = (s: string, vars: Record<string, string | number>) =>
  s.replace(/\{\{(\w+)\}\}|<(\w+)\/>/g, (_, k?: string, tag?: string) => String(vars[(k ?? tag)!]));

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
  dispatcher: { session_id: "d-r1", alive: true, title: "", project_path: "/p/hub", account: "work" },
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
let onSettle: () => Response;
let launched: LaunchRequestItem[][];
let drafts: { method?: string; body: unknown }[];

const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const show = async (next: DispatchState) => { current = next; await wait(2000); };
const Panel = () => { useDispatchPoller(); useDispatchLaunches(); return <><Dispatch isActive /><LaunchConfirm /></>; };
/** 面板剛出現時按鈕先停 1 秒；等滿 2 秒，之後和輪詢對齊。 */
const open = async (first: DispatchState) => { current = first; const ui = render(<Panel />); await wait(2000); return ui; };

const card = (title: string) => screen.getByRole("article", { name: title });
const button = (name: string, of: HTMLElement = document.body) => within(of).queryByRole<HTMLButtonElement>("button", { name });
const agree = (title = "標題 p1") => button(en.card.agree, card(title));
const pick = (title: string) => within(card(title)).getByRole<HTMLInputElement>("checkbox");
const click = async (el: HTMLElement | null) => { await act(async () => { fireEvent.click(el!); }); };
const scroller = () => document.querySelector<HTMLElement>(".dispatch-root")!;
const box = () => document.querySelector<HTMLElement>(".launch-overlay");
const go = () => document.querySelector<HTMLElement>(".launch-go");
/** 同意 → 確認開工，兩步。第一步沒有打開確認框就停在那裡：要驗「不會開工」的，才不會只驗到第一步本來就不送。 */
const consent = async (el: HTMLElement | null) => { await click(el); if (box()) await click(go()); };
/** 直接呼叫，繞過按鈕的停用：打不開確認框。 */
const cannotAsk = (items: LaunchItem[]) => {
  const onRefused = vi.fn();
  askLaunch(items, { opener: document.body, press: null }, { onSent: () => {}, onRefused });
  expect(onRefused).toHaveBeenCalledTimes(1);
  expect(useDispatchStore.getState().asking).toBeNull();
};
/** 按鈕剛出現或移動過，要等 1 秒才能按。 */
const settle = () => wait(1100);
const expand = async () => { await click(button(fill(en.earlier.title, { n: 1 }))); await settle(); };
const text = () => screen.getByTestId("dispatch-panel").textContent ?? "";
const ids = () => launched.map((items) => items.map((i) => i.id));

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
  localStorage.clear();
  fakeLaunchLayout();
  await i18n.changeLanguage("en");
  onState = null;
  onLaunch = null;
  onSettle = () => reply(503, { boot_id: "b1", error: "busy" });
  answers = () => ({});
  onDraft = () => reply(200, { boot_id: "b1", item: draftItem() });
  launched = [];
  drafts = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes("/api/dispatch/state")) return onState ? onState() : reply(200, current);
    if (url.includes("/manual-draft")) { drafts.push({ method: init?.method, body: JSON.parse(String(init?.body)) }); return onDraft(); }
    if (url.endsWith("/api/dispatch/launch")) {
      const { items } = JSON.parse(String(init!.body)) as { items: LaunchRequestItem[] };
      launched.push(items);
      return onLaunch ? onLaunch() : reply(200, { boot_id: "b1", results: items.map((i) => result(i.attempt_id, answers(i.id))) });
    }
    return onSettle();
  }));
  useDispatchStore.setState(useDispatchStore.getInitialState(), true);
  useAppStore.setState({ startup: "ready", port: 1, backendStatus: "up", tabs: [{ id: "dispatch", kind: "dispatch" } as never], activeTabId: "dispatch",
    config: { version: 1, roots: [], accounts: {}, manual_projects: [], project_overrides: {}, ui: { theme: "nightfall" }, dispatcher_project: "/p/hub" } });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("看到的就是會送出的", () => {
  it.each(["提案", "收件匣", "手動"])("%s：完整路徑、帳號、設定目錄、前言與交接全文都等於快照", async (which) => {
    const snap = snapshot({ brief: "交接 <b>粗體</b>\n# 標題\n<script>x</script>" });
    onDraft = () => reply(200, { boot_id: "b1", item: draftItem({ snapshot: { ...snap, ws: null } }) });
    await open(state({ inbox: folder(which === "收件匣" ? [inboxItem({ snapshot: { ...snap, ws: null } })] : []),
      runs: [run(which === "提案" ? [item({ snapshot: snap })] : [])] }));
    if (which === "手動") await click(button(en.new.button));
    const [shown] = screen.getAllByRole("article");
    const facts = [...shown.querySelectorAll("dd")].map((d) => d.textContent);
    expect(facts).toEqual([snap.project_path, snap.account, snap.config_dir, ...(which === "提案" ? [snap.ws, "p1"] : []), ...(which === "收件匣" ? ["i1"] : [])]);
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
      const more = () => document.querySelector(".dispatch-brief-more");
      expect([more()?.textContent, more()?.className]).toEqual([en.card.more_below, "dispatch-brief-more is-on"]);
      const box = within(card("標題 p1")).getByLabelText(en.card.brief_label);
      expect(box.textContent).toBe(brief);
      expect(box.contains(agree())).toBe(false);
      box.scrollTop = 8700;
      fireEvent.scroll(box);
      expect(more()?.className).not.toContain("is-on");
      expect(more()?.textContent).toBe(en.card.more_below);         // 仍占著位置，按鈕才不會往上移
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

  it("說明那一段：寫明會一起送出，鍵盤走得到、捲得動", async () => {
    await open(state());
    const preamble = within(card("標題 p1")).getByLabelText(en.card.preamble);
    expect([preamble.textContent, preamble.tabIndex]).toEqual(["這是前言", 0]);
    expect(en.card.preamble).toContain("sent along");
    expect(zh.card.preamble).toContain("會一起送出");
  });

  it("提醒新分頁可能先問要不要信任；沒有可以開的就不提", async () => {
    await open(state());
    expect(text()).toContain(en.card.trust);
    await show(state({ runs: [run([item({ blocked: "project_unknown", snapshot: null })])] }));
    expect(text()).not.toContain(en.card.trust);
  });
});

describe("同意", () => {
  it("連按兩下「確認開工」只送出一次；送出期間說正在開工", async () => {
    onLaunch = () => new Promise(() => {});
    await open(state());
    await click(agree());
    expect(launched).toEqual([]);
    const yes = go()!;
    await act(async () => { fireEvent.click(yes); fireEvent.click(yes); });
    expect(ids()).toEqual([["p1"]]);
    expect(agree()).toBeNull();
    expect(text()).toContain(en.status.sending);
  });

  it("沒收到回應：說還不知道，按鈕收掉", async () => {
    onLaunch = () => Promise.reject(new TypeError("Failed to fetch"));
    await open(state());
    await consent(agree());
    expect(text()).toContain(en.status.unknown);
    expect(agree()).toBeNull();
  });

  it("畫面沒有重畫、內容已經太舊：按了不送，說等更新；讀到新的就收掉", async () => {
    await open(state());
    vi.setSystemTime(Date.now() + 7000);          // 計時器沒有走，按鈕看起來還能按
    expect(agree()!.disabled).toBe(false);
    onState = () => new Promise(() => {});
    await consent(agree());
    expect(launched).toEqual([]);
    expect(card("標題 p1").textContent).toContain(en.status.outdated);
    onState = null;
    await wait(2000);
    expect(text()).not.toContain(en.status.outdated);
    await consent(agree());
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

  it("切換介面語言：舊語言的卡片不能按，讀到新的、說過看過了才可以", async () => {
    await open(state());
    onState = () => new Promise(() => {});
    await act(async () => { await i18n.changeLanguage("zh-TW"); });
    expect(button(zh.card.agree)!.disabled).toBe(true);
    await wait(12_000);
    current = state({ runs: [run([item({ fingerprint: "zh", snapshot: snapshot({ preamble: "中文的前言" }) })])] });
    onState = null;
    await wait(4000);
    expect(text()).toContain(zh.card.renewed);                 // 前言跟著語言換，等於換了一版
    expect(button(zh.card.agree)!.disabled).toBe(true);
    await click(button(zh.card.seen));
    await consent(button(zh.card.agree));
    expect(launched.map((items) => items[0].fingerprint)).toEqual(["zh"]);
  });

  it("spawn_failed、stale、名額不足之後可以再按，並說明原因；失聯的不行，請換編號", async () => {
    await open(state());
    for (const [code, outcome] of [["spawn_failed", "failed"], ["stale", "rejected"], ["total_quota", "rejected"]] as const) {
      answers = () => failed(code, outcome);
      await consent(agree());
      expect(text()).toContain(en.code[code]);
      await wait(1100);
      expect(agree()!.disabled).toBe(false);
    }
    answers = () => failed("start_lost", "failed");
    await consent(agree());
    expect(text()).toContain(en.code.start_lost);
    expect(agree()).toBeNull();
  });

  it("失去聯絡的說明：背景服務重新啟動也會釋放名額，只有用請求檔提的要換編號", () => {
    expect(zh.code.start_lost).toContain("用請求檔提的要換新編號");
    expect(zh.code.start_lost).toContain("Fledge 或它的背景服務");
    expect(en.code.start_lost).toContain("a new ID if it came from a request file");
    expect(en.code.start_lost).toContain("Fledge or its background service");
  });

  it("開好的：等更新 → 分頁已掛上（不說已開工） → 分頁沒掛上 → 程式結束，各說各的", async () => {
    onLaunch = null;
    await open(state());
    onState = () => new Promise(() => {});
    await consent(agree());
    await wait();
    expect(text()).toContain(en.status.arriving);
    expect(agree()).toBeNull();
    onState = null;
    const worker = { ws: "w1", session_id: "s1", title: "標題 p1", project_path: "/p", account: "work" };
    const made = item({ state: "created", snapshot: null, result: result("a") });
    current = state({ runs: [run([made], { workers: [worker] })] });
    await wait(14_000);
    expect(text()).toContain(en.status.open);
    // 工作可能還停在信任詢問：只說知道的事
    expect([en.status.open, zh.status.open].filter((s) => /started|已開工/i.test(s))).toEqual([]);
    const { tabs } = useAppStore.getState();
    await act(async () => { useAppStore.setState({ tabs: [] }); });
    expect(text()).toContain(en.status.unattached);
    expect(text()).not.toContain(en.status.open);
    await act(async () => { useAppStore.setState({ tabs }); });       // 分頁還沒收掉，程式已經不在
    await show(state({ runs: [run([made])] }));
    expect(text()).toContain(en.status.exited);
  });

  it("等了多久從檔案時間算；時間在未來的不說", async () => {
    const nowSeconds = Date.now() / 1000;
    await open(state({ runs: [run([item({ mtime: nowSeconds - 300 }), item({ id: "p2", title: "p2", mtime: nowSeconds + 9999 }),
      item({ id: "p3", title: "p3", mtime: nowSeconds - 57 }), item({ id: "p4", title: "p4", mtime: nowSeconds - 7300 })])] }));
    expect(card("p3").textContent).toContain(en.card.waited_now);
    expect(card("p4").textContent).toContain(fill(en.card.waited_hours, { n: 2 }));
    expect(card("標題 p1").textContent).toContain(fill(en.card.waited_minutes, { n: 5 }));
    expect(card("p2").querySelector(".dispatch-waited")).toBeNull();
  });
});

describe("從回應一路到畫面", () => {
  const isStale = () => /can't be read|couldn't be read|latest status/i.test(text());

  it("每 2 秒正常讀到、每次花 300 毫秒：一分鐘內過期提示一次都沒出現，同意鈕一次都沒停用", async () => {
    await open(state());
    onState = () => new Promise((r) => { setTimeout(() => r(reply(200, current)), 300); });
    const wrong: number[] = [];
    for (let i = 0; i < 600; i++) {
      await wait(100);
      if (isStale() || agree()!.disabled) wrong.push(i);
    }
    expect(wrong).toEqual([]);
  });

  it("回應花了 8 秒才到：寫 8 秒前的內容，而且不能同意", async () => {
    await open(state());
    let slow!: (r: Response) => void;
    onState = () => new Promise((r) => { slow = r; });
    await wait(2000);
    const release = slow;
    onState = () => new Promise(() => {});
    await wait(8000);
    await act(async () => { release(reply(200, state({ runs: [run([item({ title: "晚到的" })])] }))); });
    expect(card("晚到的")).not.toBeNull();
    expect(text()).toContain(fill(en.stale, { age: fill(en.age.seconds, { n: 8 }) }));
    expect(agree("晚到的")!.disabled).toBe(true);
  });

  it.each(["launch", "settle"])("%s 說背景服務換過了：那次啟動的卡片全部收掉，回到讀取中", async (where) => {
    await open(state({ boot_id: `gone-${where}` }));     // 自己的編號：確認不在的會一直記著，不能影響別的測試
    onState = () => new Promise(() => {});
    onLaunch = where === "launch" ? () => reply(409, { boot_id: "b2", error: "boot_changed" }) : () => Promise.reject(new TypeError("x"));
    onSettle = () => reply(409, { boot_id: "b2", error: "boot_changed" });
    await consent(agree());
    await wait(2000);
    expect(screen.queryAllByRole("article")).toEqual([]);
    expect(text()).toContain(en.loading);
  });
});

describe("看的時候內容換掉了", () => {
  const before = { fingerprint: "A", snapshot: snapshot({ brief: "只查日誌\n其他都一樣" }) };
  const after = { fingerprint: "B", snapshot: snapshot({ brief: "重跑工作\n其他都一樣" }) };
  const cases: [string, string, (over: Partial<LaunchItem>) => DispatchState][] = [
    ["提案", "標題 p1", (over) => state({ runs: [run([item(over)])] })],
    ["新的收件匣請求", "請求 i1", (over) => state({ inbox: folder([inboxItem(over)]), runs: [] })],
  ];
  const seen = (title: string) => button(en.card.seen, card(title));

  it.each(cases)("%s：手已經在「同意」上，換版之後那一下不送出；說過看過了才能同意新的", async (_name, title, make) => {
    await open(make(before));
    const old = agree(title)!;
    const box = within(card(title)).getByLabelText(en.card.brief_label);
    old.focus();
    box.scrollTop = 4200;
    await show(make(after));
    await consent(old);                                  // 舊的那個按鈕
    await consent(agree(title));                         // 同一個位置上的新按鈕
    await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(launched).toEqual([]);
    expect(document.activeElement).toBe(document.body);
    expect(within(card(title)).getByLabelText(en.card.brief_label).scrollTop).toBe(0);
    expect(card(title).textContent).toContain(en.card.renewed);
    await wait(1100);                                  // 移動的暫停過了之後，仍然要說過看過了
    expect(agree(title)!.disabled).toBe(true);
    await consent(agree(title));
    expect(launched).toEqual([]);
    await click(seen(title));
    expect(card(title).textContent).not.toContain(en.card.renewed);
    await consent(agree(title));
    expect(launched.map((items) => items.map((i) => i.fingerprint))).toEqual([["B"]]);
  });

  it("「看過了」不在「同意」的位置：同意鈕一直都在，只是停用；不能趁機勾選", async () => {
    await open(cases[0][2](before));
    await show(cases[0][2](after));
    await wait(1100);
    expect(agree()!.closest(".dispatch-actions")!.contains(seen("標題 p1"))).toBe(false);
    expect(pick("標題 p1").disabled).toBe(true);
  });

  it("看過 B 之後又換成 C：還要再看一次", async () => {
    const make = cases[0][2];
    await open(make(before));
    await show(make(after));
    await wait(1100);
    await click(seen("標題 p1"));
    expect(agree()!.disabled).toBe(false);
    await show(make({ ...after, fingerprint: "C" }));
    expect(agree()!.disabled).toBe(true);
  });

  it.each(cases)("%s：從清單消失一輪，帶著新內容回來：也要說看過了", async (_name, title, make) => {
    await open(make(before));
    await show(state({ runs: [run([])] }));
    expect(screen.queryByRole("article", { name: title })).toBeNull();
    await show(make(after));
    expect(card(title).textContent).toContain(en.card.renewed);
    await consent(agree(title));
    expect(launched).toEqual([]);
  });

  it("從清單消失一輪，回來還是同一版：不用多按", async () => {
    const make = cases[0][2];
    await open(make(before));
    await show(state({ runs: [run([])] }));
    await show(make(before));
    await wait(1100);                                  // 卡片回來那一下，清單會暫停 1 秒
    expect(card("標題 p1").textContent).not.toContain(en.card.renewed);
    expect(agree()!.disabled).toBe(false);
  });

  it("寫到一半的檔案寫完：第一次看到內容，不用多按", async () => {
    const make = cases[0][2];
    await open(make({ fingerprint: "half", blocked: "unreadable", snapshot: null }));
    await show(make(before));
    await wait(1100);
    expect(card("標題 p1").textContent).not.toContain(en.card.renewed);
    expect(agree()!.disabled).toBe(false);
  });

  it("中間有一陣子讀不出來，回來已經是另一版：要說看過了", async () => {
    const make = cases[0][2];
    await open(make(before));
    await show(make({ fingerprint: "half", blocked: "unreadable", snapshot: null }));
    await show(make(after));
    expect(card("標題 p1").textContent).toContain(en.card.renewed);
    expect(agree()!.disabled).toBe(true);
  });
});

describe("按鈕的位置變了", () => {
  const long = (lines: number) => snapshot({ brief: "x\n".repeat(lines) });
  const two = [item({ id: "p1", title: "第一張", snapshot: long(9) }), item({ id: "p2", title: "第二張" })];
  const showing = (items: LaunchItem[], inbox: LaunchItem[] = [], over: Partial<DispatchState> = {}) =>
    state({ runs: [run(items)], inbox: folder(inbox), ...over });
  const isPaused = () => useDispatchStore.getState().isMoving;
  /** 停 1 秒的期間按「同意」：只打開確認框、寫的就是按下去的那一張，沒有開工；同一張不能勾。看完用 Esc 關掉。 */
  const onlyAsks = async (title: string) => {
    expect(isPaused()).toBe(true);
    const before = launched.length;
    const tick = within(card(title)).queryByRole<HTMLInputElement>("checkbox");
    if (tick) expect(tick.disabled).toBe(true);
    await click(agree(title));
    expect(box()!.querySelector("li strong")!.textContent).toBe(title);
    await act(async () => { fireEvent.keyDown(window, { key: "Escape" }); });
    expect([box(), launched.length]).toEqual([null, before]);
  };
  const other = { ...run([item({ id: "z", title: "另一輪的", run_id: "r2" })]), run_id: "r2" };
  const tabOf = (runId: string) => screen.getAllByRole("button").find((b) => b.className === "dispatch-run" && b.textContent!.includes(runId))!;
  let layout: ReturnType<typeof fakeLayout>;
  beforeEach(() => { layout = fakeLayout(); });
  afterEach(() => vi.restoreAllMocks());
  /** 這段時間裡有沒有停過。 */
  const everPaused = async (ms: number) => {
    let paused = isPaused();
    for (let t = 0; t < ms; t += 100) { await wait(100); paused ||= isPaused(); }
    return paused;
  };

  it.each<[string, DispatchState]>([
    ["上面插進一張新的", showing([item({ id: "p0", title: "剛寫的" }), ...two])],
    ["少了一張", showing([two[1]])],
    ["順序換了", showing([two[1], two[0]])],
    ["收件匣多一張", showing(two, [inboxItem()])],
    ["上面那張寫到一半", showing([item({ id: "p1", title: "第一張", fingerprint: "half", blocked: "unreadable", snapshot: null }), two[1]])],
    ["上面那張換版變短", showing([item({ id: "p1", title: "第一張", fingerprint: "new", snapshot: long(1) }), two[1]])],
    ["上面出現警告", showing(two, [], { config_readable: false })],
  ])("%s：1 秒內不能勾；按哪一張的同意都只打開那一張的確認框；之後恢復", async (_name, next) => {
    await open(showing(two));
    expect(isPaused()).toBe(false);
    await show(next);
    for (const el of document.querySelectorAll<HTMLElement>(".dispatch-card")) {
      const yes = button(en.card.agree, el);
      if (yes === null) continue;
      if (yes.disabled) expect(button(en.card.seen, el)!.disabled).toBe(true);      // 換過版、還沒說看過的那一張
      else await onlyAsks(el.getAttribute("aria-label")!);
    }
    expect(launched).toEqual([]);
    expect(screen.getAllByRole<HTMLInputElement>("checkbox").every((c) => c.disabled)).toBe(true);
    await wait(900);
    expect(isPaused()).toBe(true);
    await wait(200);
    expect(isPaused()).toBe(false);
    expect(launched).toEqual([]);
    await consent(agree("第二張"));
    expect(launched).toHaveLength(1);
  });

  it("第一次開總調度、答案還沒回來，收件匣少一張、第一輪同時出現：一樣暫停", async () => {
    onLaunch = () => new Promise(() => {});
    const three = ["甲", "乙", "丙"].map((title) => inboxItem({ id: title, title }));
    await open(state({ inbox: folder(three), runs: [] }));
    await consent(agree("甲"));
    await wait(2000);                                      // 和輪詢對齊，下面讀到新內容之後才還在那 1 秒裡
    await show(state({ inbox: folder(three.slice(1)), runs: [run([])] }));
    await onlyAsks("丙");
    expect(ids()).toEqual([["甲"]]);
  });

  it("背景服務重啟、內容清空再讀回來：不能當成第一次打開", async () => {
    await open(showing(two));
    await act(async () => { useDispatchStore.getState().resetForSidecar(); });
    await wait(100);
    expect(card("第一張")).not.toBeNull();
    expect(isPaused()).toBe(true);
  });

  it("同意一張、它收起來：連按的第二下不會落在下一張上", async () => {
    await open(showing(two));
    await consent(agree("第一張"));
    expect(card("第一張").textContent).toContain(en.status.exited);
    await onlyAsks("第二張");
    await consent(agree("第二張"));
    expect(launched).toHaveLength(2);
  });

  it("移動到一半又移動：從最後一次算起", async () => {
    await open(showing(two));
    await show(showing([two[1]]));
    await wait(800);
    await act(async () => { useDispatchStore.setState((s) => ({ data: { ...s.data!, runs: [run(two)] } })); });
    await wait(800);
    expect(isPaused()).toBe(true);
    await wait(300);
    expect(isPaused()).toBe(false);
  });

  it("停的只有「看過了」與勾選；「同意勾選的」「開始」最多打開確認框，不停", async () => {
    await open(showing(two));
    await click(pick("第二張"));
    await click(button(en.new.button));
    await wait(2000);
    const batch = () => button(fill(en.card.agree_picked, { n: 1 }))!;
    expect([batch().disabled, button(en.new.confirm)!.disabled]).toEqual([false, false]);
    await show(showing([item({ id: "p1", title: "第一張", fingerprint: "new", snapshot: long(1) }), two[1]]));
    expect([batch().disabled, button(en.new.confirm)!.disabled, button(en.card.seen)!.disabled]).toEqual([false, false, true]);
    expect(document.querySelector(".dispatch-renewed .dispatch-moved.is-on")?.textContent).toBe(en.card.moved);
    expect(document.querySelectorAll(".dispatch-moved")).toHaveLength(1);      // 不停的按鈕旁邊不說
    await wait(1100);
    expect([batch().disabled, button(en.new.confirm)!.disabled, button(en.card.seen)!.disabled]).toEqual([false, false, false]);
  });

  it("不停的：內容沒變的輪詢、下面多一張看不到按鈕的、收合起來的換順序", async () => {
    const old = ["a", "b"].map((id) => inboxItem({ id, title: id, maybe_processed: true }));
    await open(showing(two, old));
    expect(await everPaused(5000)).toBe(false);
    await show(showing(two, [...old].reverse()));
    expect(await everPaused(1000)).toBe(false);
    await show(showing([...two, item({ id: "p3", title: "寫到一半的", blocked: "unreadable", snapshot: null })], old));
    expect(await everPaused(1000)).toBe(false);
  });

  it("換成 B 還沒說看過，又換成 C，按鈕的位置都一樣：那一下「看過了」不能算在 C 上", async () => {
    const version = (fingerprint: string) => showing([item({ id: "p1", title: "第一張", fingerprint }), two[1]]);
    await open(version("A"));
    await show(version("B"));
    await wait(2000);
    expect(button(en.card.seen)!.disabled).toBe(false);
    await show(version("C"));
    await click(button(en.card.seen));
    expect(card("第一張").textContent).toContain(en.card.renewed);
    await wait(1100);
    await click(button(en.card.seen));
    expect(card("第一張").textContent).not.toContain(en.card.renewed);
  });

  it("較早的請求：在「同意」上連按只會打開確認框，按了確認才開工", async () => {
    await open(showing([], [inboxItem({ maybe_processed: true })]));
    await expand();
    const yes = button(en.card.agree)!;
    for (let i = 0; i < 3; i++) { await click(yes); await wait(1100); }
    expect(launched).toEqual([]);
    expect(box()!.textContent).toContain(en.earlier.ask);
    await click(go());
    expect(launched).toHaveLength(1);
  });

  it("上面多一張、其他都沒動：也停，它可能就出現在別的按鈕原本的位置", async () => {
    await open(showing([two[0]]));
    await show(showing(two));
    expect(isPaused()).toBe(true);
  });

  it("點在空白處不算自己的動作：同一刻讀到的新內容照樣要停", async () => {
    await open(showing(two));
    await act(async () => {
      fireEvent.click(card("第一張").querySelector("dd")!);
      useDispatchStore.setState((s) => ({ data: { ...s.data!, runs: [run([two[1], two[0]])] } }));
    });
    expect(isPaused()).toBe(true);
  });

  it("每次只動一點點：累積起來一樣看得出來", async () => {
    await open(showing(two));
    for (let i = 0; i < 4; i++) {
      layout.shift -= 0.6;
      await act(async () => { scroller().setAttribute("data-x", String(i)); });
    }
    expect(isPaused()).toBe(true);
  });

  it.each<[string, () => Promise<void>]>([
    ["切到另一輪", () => click(tabOf("r2"))],
    ["展開說明", () => act(async () => { card("第一張").querySelector("summary")!.click(); })],
    ["展開較早的請求", () => click(button(fill(en.earlier.title, { n: 1 })))],
    ["勾第一張", () => click(pick("第二張"))],
    ["按「看過了」", async () => {
      await show(showing([{ ...two[0], fingerprint: "new" }, two[1]], [inboxItem({ maybe_processed: true })]));
      await settle();
      await click(button(en.card.seen));
    }],
  ])("使用者自己造成的移動也停：%s", async (_name, move) => {
    await open(state({ runs: [run(two), other], inbox: folder([inboxItem({ maybe_processed: true })]) }));
    expect(isPaused()).toBe(false);
    await move();
    expect(isPaused()).toBe(true);
    await settle();
    expect(isPaused()).toBe(false);
  });

  it.each<[string, () => HTMLElement]>([["已經選著的那一輪", () => tabOf("r1")], ["另一張的勾選", () => pick("第三張")]])(
    "剛按下%s、同一刻讀到換過順序的內容：按到換過來的那張，只會打開它的確認框", async (_name, target) => {
      const three = [...two, item({ id: "p3", title: "第三張" })];
      await open(showing(three));
      await act(async () => {
        fireEvent.click(target());
        useDispatchStore.setState((s) => ({ data: { ...s.data!, runs: [run([three[1], three[0], three[2]])] } }));
      });
      await onlyAsks("第二張");
    });

  it("較早的請求變成目前的，按鈕沒有移動：第一下不能直接開工", async () => {
    await open(showing([], [inboxItem({ maybe_processed: true })]));
    await expand();
    await wait(900);                                       // 和輪詢對齊
    layout.isHidden = true;                                // 每個按鈕量到的位置都一樣
    await act(async () => { fireEvent.scroll(scroller()); });
    await show(showing([], [inboxItem()]));
    await onlyAsks("請求 i1");
    await consent(agree("請求 i1"));
    expect(launched).toHaveLength(1);
  });

  it("把交接內容捲到底、再捲回來：不停", async () => {
    const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(900);
    const view = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
    await open(showing(two));
    await settle();
    const box = within(card("第一張")).getByLabelText(en.card.brief_label);
    for (const top of [600, 0]) {
      box.scrollTop = top;
      await act(async () => { fireEvent.scroll(box); });
      expect(isPaused()).toBe(false);
    }
    height.mockRestore();
    view.mockRestore();
  });

  it("按鈕沒有移動就不停：按已經選著的那一輪、再勾一張、收起較早的、捲動", async () => {
    current = state({ runs: [run(two), other], inbox: folder([inboxItem({ maybe_processed: true })]) });
    const Shown = ({ isActive }: { isActive: boolean }) => { useDispatchPoller(); useDispatchLaunches(); return <><Dispatch isActive={isActive} /><LaunchConfirm /></>; };
    const ui = render(<Shown isActive />);
    await wait();
    await settle();
    await click(tabOf("r1"));
    expect(await everPaused(300)).toBe(false);
    await click(pick("第二張"));
    await settle();
    await click(pick("第一張"));
    expect(await everPaused(300)).toBe(false);
    layout.shift = 300;
    await act(async () => { fireEvent.scroll(scroller()); });
    expect(await everPaused(2500)).toBe(false);
    ui.rerender(<Shown isActive={false} />);
    layout.isHidden = true;
    await show(state({ runs: [run([item({ id: "p0", title: "剛寫的" }), ...two])] }));
    layout.isHidden = false;
    ui.rerender(<Shown isActive />);
    expect(isPaused()).toBe(true);                         // 回來時先停，見下一條；停完不會再停一次
    await settle();
    expect(await everPaused(500)).toBe(false);
  });

  it("面板剛出現：1 秒內不能勾、同意只打開確認框，第一次打開和切回來都一樣；藏著時才來的卡片也是", async () => {
    current = showing(two);
    const Shown = ({ isActive }: { isActive: boolean }) => { useDispatchPoller(); useDispatchLaunches(); return <><Dispatch isActive={isActive} /><LaunchConfirm /></>; };
    const ui = render(<Shown isActive />);
    await wait();
    await onlyAsks("第一張");
    await settle();
    ui.rerender(<Shown isActive={false} />);
    await show(showing([item({ id: "p0", title: "沒看過的" }), ...two]));
    ui.rerender(<Shown isActive />);
    await onlyAsks("沒看過的");
    await settle();
    await consent(agree("沒看過的"));
    expect(ids()).toEqual([["p0"]]);
  });

  describe("面板的寬高變了，內容沒有變", () => {
    let observers: { check: () => void; targets: Element[] }[];
    /** 真的瀏覽器在排版之後通知有在看的；一開始看的時候也會通知一次。 */
    const resized = () => act(async () => { observers.forEach((o) => { if (o.targets.length > 0) o.check(); }); });
    beforeEach(() => {
      observers = [];
      vi.stubGlobal("ResizeObserver", class {
        me: { check: () => void; targets: Element[] };
        constructor(check: () => void) { observers.push(this.me = { check, targets: [] }); }
        observe(el: Element) { this.me.targets.push(el); }
        disconnect() { this.me.targets = []; }
      });
    });

    it("例如收合側欄後重新折行，按鈕移動了：停 1 秒", async () => {
      await open(showing(two));
      expect(observers.flatMap((o) => o.targets)).toEqual([scroller()]);
      await resized();
      expect(isPaused()).toBe(false);                      // 按鈕沒有移動就不停
      layout.shift = 40;
      await resized();
      await onlyAsks("第二張");
      await settle();
      await consent(agree("第二張"));
      expect(ids()).toEqual([["p2"]]);
    });

    it("使用者改視窗大小：不停", async () => {
      await open(showing(two));
      layout.shift = 40;
      await act(async () => { fireEvent(window, new Event("resize")); });      // 瀏覽器先送這個，再通知寬高變了
      await resized();
      expect(isPaused()).toBe(false);
    });

    it("面板關掉之後不再看", async () => {
      const ui = await open(showing(two));
      ui.unmount();
      expect(observers.flatMap((o) => o.targets)).toEqual([]);
    });
  });

  it("蓋在面板上的框一消失：1 秒內不能勾，連按兩下的第二下最多打開底下那張的確認框", async () => {
    await open(showing(two));
    await act(async () => { useAppStore.setState({ modalOpen: true }); });
    await wait(4000);
    await act(async () => { useAppStore.setState({ modalOpen: false }); });
    expect(isPaused()).toBe(true);
    await onlyAsks("第一張");
    await settle();
    await consent(agree("第一張"));
    expect(ids()).toEqual([["p1"]]);
  });

  it("側欄的選單一開、一關、換位置：都停，用按鍵關的也是；停到一半又關掉，重新算 1 秒", async () => {
    const Side = ({ x }: { x: number | null }) => <><Panel />{x !== null && <ContextMenu x={x} y={0} items={[{ label: "項目", onClick: () => {} }]} onClose={() => {}} />}</>;
    current = showing(two);
    const ui = render(<Side x={null} />);
    await wait(2000);
    for (const x of [10, 20]) {
      ui.rerender(<Side x={x} />);
      expect(isPaused()).toBe(true);
      await settle();
      expect(isPaused()).toBe(false);                      // 選單開著、過了 1 秒：旁邊沒被蓋住的可以按
    }
    ui.rerender(<Side x={30} />);
    await wait(600);
    ui.rerender(<Side x={null} />);
    await wait(600);
    await onlyAsks("第一張");
    await wait(500);
    await consent(agree("第一張"));
    expect(ids()).toEqual([["p1"]]);
  });

  it("停到一半，蓋在上面的框又開又關：從最後一次重新算 1 秒，不會提早恢復", async () => {
    await open(showing(two));
    await show(showing([two[1], two[0]]));
    for (const modalOpen of [true, false]) {
      await wait(600);
      expect(isPaused()).toBe(true);                       // 第二圈是框開著的時候：開之前排的恢復也不算數
      await act(async () => { useAppStore.setState({ modalOpen }); });
      expect(isPaused()).toBe(true);
    }
    await wait(900);
    await onlyAsks("第一張");
    await wait(200);
    expect(isPaused()).toBe(false);
  });

  it("在面板外面按一下：1 秒內不能勾、同意只打開確認框，按掉的東西底下可能就是別張卡片；在面板裡面按不算", async () => {
    await open(showing(two));
    const banner = document.body.appendChild(document.createElement("button"));
    banner.addEventListener("click", (e) => { e.stopPropagation(); banner.remove(); });
    await click(banner);
    expect(isPaused()).toBe(true);
    await onlyAsks("第一張");
    await settle();
    await click(card("第一張").querySelector("dd"));
    expect(isPaused()).toBe(false);
    await consent(agree("第一張"));
    expect(ids()).toEqual([["p1"]]);
  });

  it("框開著的時候，別的事情再讓它停一次，也不會因此提早恢復", async () => {
    await open(showing(two));
    await act(async () => { useAppStore.setState({ modalOpen: true }); });
    const events: (() => Promise<unknown>)[] = [
      () => show(showing([two[1], two[0]])),                                                  // 內容變動
      () => click(document.body),                                                             // 面板外按一下
      () => act(async () => { useAppStore.setState((s) => ({ floatChanges: s.floatChanges + 1 })); }),      // 選單開或關
      () => act(async () => { fireEvent.scroll(scroller()); fireEvent(window, new Event("resize")); }),
    ];
    for (const event of events) {
      await event();
      await wait(3000);
      expect(isPaused()).toBe(true);
    }
    await act(async () => { useAppStore.setState({ modalOpen: false }); });
    await settle();
    expect(isPaused()).toBe(false);
  });

  it("按鈕剛移動過而沒送：不說是內容太舊", () => {
    const { result: hook } = renderHook(() => useOutdatedNotice());
    useDispatchStore.setState({ isMoving: true });
    act(() => hook.current[1](0));
    expect(hook.current[0]).toBe(false);
    useDispatchStore.setState({ isMoving: false });
    act(() => hook.current[1](0));
    expect(hook.current[0]).toBe(true);
  });
});

describe("按了同意之後，那張卡片從清單上消失", () => {
  const two = [item({ id: "p1", title: "第一張" }), item({ id: "p2", title: "第二張" })];
  const without = (over: Partial<DispatchState> = {}) => state({ runs: [run([two[1]])], ...over });
  const lines = () => [...document.querySelectorAll("[role=status]")].map((el) => el.textContent);
  afterEach(() => vi.restoreAllMocks());

  it("還沒有答案：說還在確認；確定沒開成：說原因，按了知道了才收掉", async () => {
    let answer!: (r: Response) => void;
    onLaunch = () => new Promise((r) => { answer = r; });
    await open(state({ runs: [run(two)] }));
    await consent(agree("第一張"));
    await show(without());
    expect(lines()).toEqual([fill(en.vanished.waiting, { name: "第一張" })]);
    expect(button(en.new.dismiss)).toBeNull();
    const [[sent]] = launched;
    await act(async () => { answer(reply(200, { boot_id: "b1", results: [result(sent.attempt_id, failed("gone"))] })); });
    await wait(4000);
    expect(lines()).toEqual([fill(en.vanished.failed, { name: "第一張", reason: en.code.gone })]);
    await click(button(en.new.dismiss));
    expect(lines()).toEqual([]);
  });

  it.each<["提案" | "收件匣", "正在送" | "沒收到回應、正在重問"]>([["提案", "正在送"], ["提案", "沒收到回應、正在重問"], ["收件匣", "正在送"], ["收件匣", "沒收到回應、正在重問"]])(
    "%s，%s：都說還在確認，也不能按掉", async (kind, phase) => {
      onLaunch = () => (phase === "正在送" ? new Promise(() => {}) : Promise.reject(new TypeError("斷了")));
      await open(kind === "提案" ? state({ runs: [run([two[0]])] }) : state({ inbox: folder([inboxItem({ title: "第一張" })]), runs: [run([])] }));
      await consent(agree("第一張"));
      await show(state({ runs: [run([])] }));
      expect(Object.values(useDispatchStore.getState().attempts).map((a) => a.phase)).toEqual([phase === "正在送" ? "sending" : "unknown"]);
      expect(lines()).toEqual([fill(en.vanished.waiting, { name: "第一張" })]);
      expect(button(en.new.dismiss)).toBeNull();
    });

  it("這一行出現、按掉，都會推動下面的按鈕：都停 1 秒", async () => {
    fakeLayout();
    let answer!: (r: Response) => void;
    onLaunch = () => new Promise((r) => { answer = r; });
    const paused = () => useDispatchStore.getState().isMoving;
    await open(state({ runs: [run(two)] }));
    await consent(agree("第一張"));
    await wait(2000);                                      // 停完，也和輪詢對齊
    const steps: (() => Promise<unknown>)[] = [
      () => show(without()),
      () => act(async () => { answer(reply(200, { boot_id: "b1", results: [result(launched[0][0].attempt_id, failed("gone"))] })); }),
      () => click(button(en.new.dismiss)),
    ];
    for (const step of steps) {
      await step();
      if (step === steps[1]) continue;                     // 只是換字、多一顆在同一列的按鈕，下面的沒有移動
      expect(paused()).toBe(true);
      expect(pick("第二張").disabled).toBe(true);
      await settle();
      expect(paused()).toBe(false);
      expect(pick("第二張").disabled).toBe(false);
    }
  });

  it("根本沒有執行：不說可以再按，卡片已經不在了", async () => {
    answers = () => failed("", "never_ran");
    await open(state({ runs: [run(two)] }));
    await consent(agree("第一張"));
    await show(without());
    expect(lines()).toEqual([fill(en.vanished.never_ran, { name: "第一張" })]);
  });

  it("卡片又回來：交回卡片自己說，不說兩次", async () => {
    answers = () => failed("run_quota");
    await open(state({ runs: [run(two)] }));
    await consent(agree("第一張"));
    await show(without());
    expect(lines()).toHaveLength(1);
    await show(state({ runs: [run(two)] }));
    expect(text()).not.toContain(fill(en.vanished.failed, { name: "第一張", reason: en.code.run_quota }));
    expect(card("第一張").textContent).toContain(en.code.run_quota);
  });

  it("批次裡一張開成、一張不見：只說不見的那張", async () => {
    answers = (id) => (id === "p1" ? failed("gone") : {});
    await open(state({ runs: [run(two)] }));
    for (const title of ["第一張", "第二張"]) { await click(pick(title)); await settle(); }
    await consent(button(fill(en.card.agree_picked, { n: 2 })));
    await show(state({ runs: [run([])] }));
    expect(lines()).toEqual([fill(en.vanished.failed, { name: "第一張", reason: en.code.gone })]);
  });

  it.each(["{{reason}}", "{{title}}", "<reason/>", "<name>甲</name>", "&lt;b&gt;", "$t(card.agree)"])("標題裡有 %s：照原樣顯示，原因接在後面", async (word) => {
    const title = `修好 ${word} 尾`;
    answers = () => failed("gone");
    await open(state({ runs: [run([item({ id: "p1", title }), two[1]])] }));
    await consent(agree(title));
    await show(without());
    expect(lines()).toEqual([fill(en.vanished.failed, { name: "@", reason: en.code.gone }).replace("@", () => title)]);
  });

  it("只在那一輪說：切到別輪看不到，切回來還在", async () => {
    answers = () => failed("gone");
    const other = (items: LaunchItem[]) => ({ ...run(items), run_id: "r2" });
    const z = item({ id: "z", title: "另一輪的", run_id: "r2" });
    const pickRun = async (id: string) => { await click(screen.getAllByRole("button").find((b) => b.textContent?.includes(id)) ?? null); await settle(); };
    await open(state({ runs: [run([]), other([z])] }));
    await pickRun("r2");
    await consent(agree("另一輪的"));
    await show(state({ runs: [run([]), other([])] }));
    const said = [fill(en.vanished.failed, { name: "另一輪的", reason: en.code.gone })];
    expect(lines()).toEqual(said);
    await pickRun("r1");
    expect(lines()).toEqual([]);
    await pickRun("r2");
    expect(lines()).toEqual(said);
  });

  it("收件匣的、沒有標題的也說；不會出現在提案那一區", async () => {
    answers = () => failed("gone");
    const other = { ...run([item({ id: "z", title: "另一輪的", run_id: "r2" })]), run_id: "r2" };
    await open(state({ inbox: folder([inboxItem({ title: "" })]), runs: [run([]), other] }));
    await consent(button(en.card.agree));
    await show(state({ runs: [run([]), other] }));
    expect(lines()).toEqual([fill(en.vanished.failed, { name: en.card.untitled, reason: en.code.gone })]);
  });
});

describe("編號開過之後，檔案又被換掉", () => {
  it.each([["剛按的", true], ["重新載入之後", false]])("說編號用過了，不說這份新內容已經開過（%s）", async (_name, isMine) => {
    const reused = state({ runs: [run([item({ title: "新版標題", fingerprint: "new", state: "created", blocked: "id_reused", snapshot: null, result: result("a") })])] });
    if (isMine) {
      await open(state());
      await consent(agree());
      await show(reused);
    } else await open(reused);
    expect(card("新版標題").textContent).toContain(en.code.id_reused);
    for (const said of [en.status.open, en.status.exited, en.status.unattached]) expect(card("新版標題").textContent).not.toContain(said);
  });
});

describe("一次同意多張", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => item({ id: `p${i}`, title: `t${i}` }));
  const batch = (n: number) => button(fill(en.card.agree_picked, { n }));

  it("照勾選的順序一次送出；各卡顯示自己的結果", async () => {
    answers = (id) => (id === "p0" ? failed("run_quota") : failed("spawn_failed", "failed"));
    await open(state({ runs: [run(many(3))] }));
    await click(pick("t2"));
    await settle();
    await click(pick("t0"));
    await settle();
    await consent(batch(2));
    expect(ids()).toEqual([["p2", "p0"]]);
    expect(card("t0").textContent).toContain(en.code.run_quota);
    expect(card("t2").textContent).toContain(en.code.spawn_failed);
    expect(card("t1").textContent).not.toContain(en.code.spawn_failed);
    expect(pick("t0").checked).toBe(false);
  });

  it("最多勾 6 張，滿了其他的不能勾；取消一張就可以", async () => {
    await open(state({ runs: [run(many(7))] }));
    for (let i = 0; i < 6; i++) { await click(pick(`t${i}`)); await settle(); }
    expect(pick("t6").disabled).toBe(true);
    expect(batch(6)).not.toBeNull();
    await click(pick("t0"));
    await settle();
    expect(pick("t6").disabled).toBe(false);
  });

  it("勾選後內容改變：自動取消，按同意不會送出它；變回原樣也不會自己勾回來", async () => {
    await open(state({ runs: [run(many(2))] }));
    await click(pick("t0"));
    await settle();
    await click(pick("t1"));
    const [a, b] = many(2);
    await show(state({ runs: [run([{ ...a, fingerprint: "changed" }, b])] }));
    expect([pick("t0").checked, pick("t1").checked]).toEqual([false, true]);
    await show(state({ runs: [run([a, b])] }));
    expect(pick("t0").checked).toBe(false);
    await wait(1100);
    await consent(batch(1));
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
  it("較早的預設收合、不計入件數；框上再問一次，也可以反悔", async () => {
    await open(state({ inbox: folder([inboxItem(), inboxItem({ id: "i2", title: "舊的", maybe_processed: true })]), runs: [] }));
    expect(screen.getByRole("region", { name: en.inbox.title }).querySelector(".dispatch-n")!.textContent).toBe("1");
    expect(screen.queryByRole("article", { name: "舊的" })).toBeNull();
    await expand();
    expect(text()).toContain(en.earlier.desc);
    await click(button(en.card.agree, card("舊的")));
    expect(box()!.textContent).toContain(en.earlier.ask);
    await click(button(en.card.cancel, box()!));
    expect([box(), launched]).toEqual([null, []]);
    await settle();
    await consent(button(en.card.agree, card("舊的")));
    expect(ids()).toEqual([["i2"]]);
  });

  it("等確認的時候內容變了、或換了語言：要重新按起", async () => {
    const old = (over: Partial<LaunchItem> = {}) => state({ inbox: folder([inboxItem({ maybe_processed: true, ...over })]), runs: [] });
    await open(old());
    await expand();
    await click(button(en.card.agree, card("請求 i1")));
    expect(box()).not.toBeNull();
    await show(old({ fingerprint: "changed" }));
    expect(box()).toBeNull();
    await wait(1100);
    await click(button(en.card.agree, card("請求 i1")));
    expect(box()).not.toBeNull();
    await act(async () => { await i18n.changeLanguage("zh-TW"); });
    expect(box()).toBeNull();
    await wait(2000);
    expect(box()).toBeNull();
    expect(launched).toEqual([]);
  });

  it.each(["內容", "語言"])("問到一半，%s變過又變回來：問過的不算數", async (what) => {
    const old = (over: Partial<LaunchItem> = {}) => state({ inbox: folder([inboxItem({ maybe_processed: true, ...over })]), runs: [] });
    await open(old());
    await expand();
    await click(button(en.card.agree, card("請求 i1")));
    expect(box()).not.toBeNull();
    if (what === "內容") { await show(old({ fingerprint: "changed" })); await show(old()); } else {
      for (const lang of ["zh-TW", "en"]) { await act(async () => { await i18n.changeLanguage(lang); }); await wait(2000); }
    }
    expect(box()).toBeNull();
    expect(launched).toEqual([]);
  });

  it("較早的換了一版：有提示，不用另外說看過了；框一打開就算看過，框上也提醒", async () => {
    const old = (over: Partial<LaunchItem> = {}) => state({ inbox: folder([inboxItem({ maybe_processed: true, ...over })]), runs: [] });
    await open(old());
    await expand();
    await show(old({ fingerprint: "changed" }));
    await wait(1100);
    expect(text()).toContain(en.card.renewed);
    expect(button(en.card.seen)).toBeNull();
    await click(button(en.card.agree, card("請求 i1")));
    expect(launched).toEqual([]);
    expect(text()).not.toContain(en.card.renewed);
    expect(box()!.textContent).toContain(en.confirm.renewed);
    await click(go());
    expect(launched.map((items) => items[0].fingerprint)).toEqual(["changed"]);
  });

  it("沒開成之後編號重配、卡片換了一版：上一次的原因還在，開下一次就收掉", async () => {
    answers = () => failed("spawn_failed", "failed");
    await open(state({ inbox: folder([inboxItem()]), runs: [] }));
    await consent(agree("請求 i1"));
    await show(state({ inbox: folder([inboxItem({ run_id: "new5", fingerprint: "f2" })]), runs: [] }));
    const last = fill(en.status.last_time, { reason: en.code.spawn_failed });
    expect(card("請求 i1").textContent).toContain(last);
    expect(card("請求 i1").textContent).toContain(en.card.renewed);
    await wait(1100);
    await click(button(en.card.seen));
    onLaunch = () => new Promise(() => {});
    await consent(agree("請求 i1"));
    expect(ids()).toEqual([["i1"], ["i1"]]);
    expect(card("請求 i1").textContent).not.toContain(last);
  });

  it("只有較早的請求：展開之後也提醒信任", async () => {
    await open(state({ inbox: folder([inboxItem({ maybe_processed: true })]), runs: [] }));
    expect(text()).not.toContain(en.card.trust);
    await expand();
    expect(text()).toContain(en.card.trust);
  });

  it("新的請求：同意、確認，就送出", async () => {
    await open(state({ inbox: folder([inboxItem()]), runs: [] }));
    await consent(agree("請求 i1"));
    expect(launched[0][0]).toMatchObject({ kind: "inbox", run_id: "new1", id: "i1", fingerprint: "f-i1" });
  });
});

describe("新的總調度", () => {
  const start = () => button(en.new.confirm);
  const earlier = (code: "start_lost" | "spawn_failed") => fill(en.status.earlier_time, { reason: en.code[code] });
  const openDraft = async () => { await click(button(en.new.button)); await settle(); };

  it("一輪都沒有的時候也按得到；先看過內容，確認後才送出", async () => {
    await open(state({ runs: [] }));
    expect(text()).toContain(en.run.none);
    expect(button(en.new.button)).not.toBeNull();
    await openDraft();
    expect(launched).toEqual([]);
    expect(text()).toContain("/Users/me/.claude-work");
    expect(text()).toContain(en.card.no_brief_manual);
    answers = () => ({ role: "dispatcher", run_id: "new2", session_id: "d2", ws: null });
    await consent(start());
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
    await consent(start());
    await wait();
    expect(ids()).toEqual([["m1"]]);
    expect(text()).toContain(en.code.stale);
    expect(text()).toContain("home");
    answers = () => ({});
    await settle();
    await consent(start());
    expect(ids()).toEqual([["m1"], ["m2"]]);
  });

  it("啟動途中失聯：說明會占住名額，不能再按；留在畫面上直到使用者關掉", async () => {
    await open(state({ runs: [] }));
    await openDraft();
    answers = () => failed("start_lost", "failed");
    await consent(start());
    await wait(4000);
    expect(text()).toContain(en.code.start_lost);
    expect(start()).toBeNull();
    expect(drafts).toHaveLength(1);
  });

  it("還不知道開成了沒：可以打開來看，不能再開一個；換語言、離開面板再回來，提醒都還在", async () => {
    onLaunch = () => Promise.reject(new TypeError("Failed to fetch"));
    const ui = await open(state({ runs: [] }));
    await openDraft();
    await consent(start());
    expect(text()).toContain(en.status.unknown);
    expect(button(en.new.button)!.disabled).toBe(false);
    expect(start()).toBeNull();
    await openDraft();                                     // 收起來
    await openDraft();                                     // 再打開
    expect(start()).toBeNull();
    expect(drafts).toHaveLength(1);
    cannotAsk([draftItem({ id: "m2", run_id: "new9" })]);
    await act(async () => { await i18n.changeLanguage("zh-TW"); });
    await wait(4000);
    expect(screen.queryByRole("article")).toBeNull();
    expect(text()).toContain(zh.status.unknown);
    await act(async () => { await i18n.changeLanguage("en"); });
    await wait(4000);
    ui.unmount();
    render(<Panel />);
    await wait(2000);
    expect(text()).toContain(en.status.unknown);
    await openDraft();
    expect(start()).toBeNull();
    expect(drafts).toHaveLength(1);
    expect(ids()).toEqual([["m1"]]);
  });

  it("畫面收掉之後才知道失聯：說明留著，按了知道了才收掉", async () => {
    let answer!: (r: Response) => void;
    onLaunch = () => new Promise((r) => { answer = r; });
    const ui = await open(state({ runs: [] }));
    await openDraft();
    await consent(start());
    ui.unmount();
    render(<Panel />);
    await wait(2000);
    const [[sent]] = launched;
    await act(async () => { answer(reply(200, { boot_id: "b1", results: [result(sent.attempt_id, failed("start_lost", "failed"))] })); });
    await wait(6000);
    expect(text()).toContain(en.code.start_lost);
    expect(button(en.new.button)!.disabled).toBe(false);
    await click(button(en.new.dismiss));
    expect(text()).not.toContain(en.code.start_lost);
  });

  it.each(["換語言", "離開面板", "拿草稿時背景服務忙"])("沒開成、正在拿新的一份時%s：原因還在，按了知道了才收掉", async (what) => {
    answers = () => failed("spawn_failed", "failed");
    const ui = await open(state({ runs: [] }));
    await openDraft();
    let release!: (r: Response) => void;
    onDraft = () => (what === "拿草稿時背景服務忙" ? reply(503, { boot_id: "b1", error: "busy" }) : new Promise((r) => { release = r; }));
    await consent(start());
    expect(text()).toContain(en.code.spawn_failed);
    if (what === "換語言") {
      await act(async () => { await i18n.changeLanguage("zh-TW"); });
      await act(async () => { release(reply(200, { boot_id: "b1", item: draftItem({ id: "m2" }) })); });
    }
    if (what === "離開面板") { ui.unmount(); render(<Panel />); }
    await wait(4000);
    const words = what === "換語言" ? zh : en;
    expect(screen.queryByRole("article")).toBeNull();
    expect(text()).toContain(words.code.spawn_failed);
    await click(button(words.new.dismiss));
    expect(text()).not.toContain(words.code.spawn_failed);
  });

  it("第一次沒開成、第二次失聯：不會同時說可以再試", async () => {
    answers = (id) => (id === "m1" ? failed("spawn_failed", "failed") : failed("start_lost", "failed"));
    await open(state({ runs: [] }));
    await openDraft();
    onDraft = () => reply(200, { boot_id: "b1", item: draftItem({ id: "m2", run_id: "new3" }) });
    await consent(start());
    await wait(1100);
    expect(text()).toContain(en.code.spawn_failed);
    await consent(start());
    expect(ids()).toEqual([["m1"], ["m2"]]);
    expect(text()).toContain(en.code.start_lost);
    expect(text()).not.toContain(en.code.spawn_failed);
  });

  it("先失聯、收起來，再試又沒開成：分得出哪一句是較早的", async () => {
    answers = (id) => (id === "m1" ? failed("start_lost", "failed") : failed("spawn_failed", "failed"));
    await open(state({ runs: [] }));
    await openDraft();
    await consent(start());
    await openDraft();                                     // 收起來，沒有按「知道了」
    expect(text()).toContain(en.code.start_lost);
    expect(text()).not.toContain(earlier("start_lost"));   // 這時它就是最近的一次
    onDraft = () => reply(200, { boot_id: "b1", item: draftItem({ id: "m2", run_id: "new3" }) });
    await openDraft();
    onDraft = () => reply(200, { boot_id: "b1", item: draftItem({ id: "m3", run_id: "new4" }) });
    await consent(start());
    await settle();
    expect(text()).toContain(earlier("start_lost"));
    expect(text()).toContain(en.code.spawn_failed);
    expect(text()).not.toContain(earlier("spawn_failed"));
    await click(button(en.new.button));                    // 收起新的草稿，兩句都還在
    expect(text()).toContain(earlier("start_lost"));
    expect(text()).toContain(en.code.spawn_failed);
    const newest = screen.getAllByRole("button", { name: en.new.dismiss })[1];
    expect(newest.parentElement!.textContent).toContain(en.code.spawn_failed);
    await click(newest);                                   // 按掉較新的：剩下那句仍然是較早的一次，不能變成最近一次
    expect(text()).not.toContain(en.code.spawn_failed);
    expect(text()).toContain(earlier("start_lost"));
  });

  it("失聯的說明在草稿裡看過、按了知道了：不會又冒出來", async () => {
    await open(state({ runs: [] }));
    await openDraft();
    answers = () => failed("start_lost", "failed");
    await consent(start());
    await click(button(en.new.dismiss));
    expect(text()).not.toContain(en.code.start_lost);
    expect(screen.queryByRole("article")).toBeNull();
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
    await consent(start());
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
      // `_manual`＝同一個代碼在「新的總調度」那張卡片上的說法
      const own = Object.keys(catalog).filter((key) => !key.endsWith("_manual"));
      const manual = Object.keys(catalog).filter((key) => key.endsWith("_manual"));
      expect(own.sort()).toEqual([...BLOCKED, ...RESULTS].sort());
      expect(manual.sort()).toEqual(["brief_has_control_manual", "brief_too_long_manual"]);
      expect(new Set(Object.values(catalog)).size).toBe(own.length + manual.length);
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
    await wait(1100);                                  // 重新打開面板，上次的清單換成這次的
    await consent(agree());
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
    expect(zh.truncated).toContain("較舊的請求可能沒有列出");
    expect(en.truncated).toContain("Older requests may not be listed");
    for (const key of ["inbox", "waiting"] as const) {
      expect(zh[key].unreadable).toContain("權限");
      expect(en[key].unreadable).toContain("permissions");
    }
  });
});

// 票 102：後端因為提醒變了而拒絕。卡片這時移到別的地方，不說的話看起來像開成了
describe("收件匣的請求被拒絕：內容或提醒變了", () => {
  const plain = inboxItem({ id: "i1", title: "甲", fingerprint: "沒有提醒" });
  const reminded = { ...plain, maybe_processed: true, fingerprint: "有提醒" };
  const showing = (inbox: LaunchItem[], over: object = {}, proposals: LaunchItem[] = []) => state({ inbox: { ...folder(inbox), ...over }, runs: [run(proposals)] });
  const head = () => document.querySelector(".dispatch-head-note")?.textContent ?? null;
  const inbox = () => screen.getByRole("region", { name: en.inbox.title });
  /** 收件匣最上面那幾則，各兩行：哪一張（標題與請求編號）、沒有開工。 */
  const refusals = () => [...inbox().querySelectorAll(".dispatch-refused p")].map((el) => [...el.children].map((line) => line.textContent));
  const said = (title: string, id: string) => [`${title} ${en.card.request_id} ${id}`, en.status.changed];
  const SAID = said("甲", "i1");
  const earlier = (n = 1) => button(fill(en.earlier.title, { n }));
  const sent = () => launched.map(([i]) => i.fingerprint);
  let answer!: (over?: Partial<LaunchResult>) => Promise<unknown>;
  beforeEach(() => {
    onLaunch = () => new Promise((resolve) => {
      const [[first]] = launched;
      answer = (over = failed("stale")) => act(async () => { resolve(reply(200, { boot_id: "b1", results: [result(first.attempt_id, over)] })); });
    });
  });
  const start = async (first = plain) => { await open(showing([first])); await consent(agree("甲")); onLaunch = null; };

  it("送出前就讀到提醒變了：確認框作廢、沒有送出，標題列說（現有行為）", async () => {
    await open(showing([plain]));
    await click(agree("甲"));
    await show(showing([reminded]));
    expect([box(), head(), refusals(), launched]).toEqual([null, en.status.changed, [], []]);
    expect(earlier()).not.toBeNull();
  });

  it("先收到拒絕，再讀到有提醒的新卡片：那一行一直在；重新確認看得到兩句提醒，送的是新的那一版", async () => {
    await start();
    await answer();
    expect(refusals()).toEqual([SAID]);
    expect(card("甲").textContent).toContain(en.code.stale);
    await show(showing([reminded]));
    expect([refusals(), head()]).toEqual([[SAID], null]);
    await settle();
    await expand();
    await click(agree("甲"));
    expect(box()!.textContent).toContain(en.earlier.ask);
    expect(box()!.textContent).toContain(en.confirm.renewed);
    await click(go());
    expect(sent()).toEqual(["沒有提醒", "有提醒"]);
    expect(refusals()).toEqual([]);                        // 同一張重新送出就收掉
  });

  it("重新確認時打開框不按、再取消：過了一分鐘都沒有再送；之後按確認才送", async () => {
    await start();
    await answer();
    await show(showing([reminded]));
    await settle();
    await expand();
    await click(agree("甲"));
    await wait(60_000);
    expect([box() !== null, sent()]).toEqual([true, ["沒有提醒"]]);
    await click(box()!.querySelector<HTMLElement>(".launch-cancel"));
    await wait(60_000);
    expect([box(), sent()]).toEqual([null, ["沒有提醒"]]);
    await click(agree("甲"));                              // 分兩下按：框沒開就送出去的話，這裡看得出來
    expect([box() !== null, sent()]).toEqual([true, ["沒有提醒"]]);
    await click(go());
    expect(sent()).toEqual(["沒有提醒", "有提醒"]);
  });

  it("先讀到新卡片、結果還沒回來：不說沒有開工；收到拒絕才說", async () => {
    await start();
    await show(showing([reminded]));
    expect([refusals(), head(), earlier() !== null]).toEqual([[], null, true]);
    await settle();
    await expand();
    expect(card("甲").textContent).toContain(en.status.sending);
    await answer();
    expect([refusals(), head()]).toEqual([[SAID], null]);
  });

  it.each(["先收到拒絕", "先讀到新的"])("從有提醒變成沒有，%s：回到一般的收件匣，先按「看過了」才能同意；確認框沒有提醒", async (order) => {
    await open(showing([reminded]));
    await expand();
    await consent(agree("甲"));
    onLaunch = null;
    if (order === "先收到拒絕") await answer();
    await show(showing([plain]));
    if (order === "先讀到新的") await answer();
    expect([refusals(), head(), earlier()]).toEqual([[SAID], null, null]);
    expect(card("甲").textContent).toContain(en.card.renewed);
    await settle();
    expect(agree("甲")!.disabled).toBe(true);
    await click(button(en.card.seen, card("甲")));
    await click(agree("甲"));
    expect(box()!.textContent).not.toContain(en.earlier.ask);
    await click(go());
    expect(sent()).toEqual(["有提醒", "沒有提醒"]);
  });

  it.each(["先掉出清單", "先收到拒絕"])("掉出最多列 20 筆的清單，%s：說沒有開工，不說兩次；重新列出之後還在，按「知道了」才收掉", async (order) => {
    await start();
    if (order === "先收到拒絕") await answer();
    await show(showing([], { truncated: true }));
    if (order === "先掉出清單") {
      expect(text()).toContain(fill(en.vanished.waiting, { name: "甲" }));
      await answer();
    }
    expect([refusals(), head()]).toEqual([[SAID], null]);
    expect(text()).toContain(en.truncated);
    expect(text()).not.toContain(en.code.stale);
    await show(showing([reminded]));
    expect([refusals(), earlier() !== null]).toEqual([[SAID], true]);
    await click(button(en.new.dismiss));
    expect(refusals()).toEqual([]);
    await show(showing([reminded]));
    expect(refusals()).toEqual([]);
  });

  it("標題當成純文字：裡面的標記與翻譯寫法都照原樣", async () => {
    const title = "<b>x</b> {{reason}} $t(a)";
    await open(showing([{ ...plain, title }]));
    await consent(agree(title));
    await answer();
    expect(refusals()).toEqual([said(title, "i1")]);
    expect(inbox().querySelector(".dispatch-refused bdi")!.children).toHaveLength(0);
  });

  it("送出前就讀到提醒沒有了：確認框作廢，卡片回到一般的收件匣（現有行為）", async () => {
    await open(showing([reminded]));
    await expand();
    await click(agree("甲"));
    await show(showing([plain]));
    expect([box(), head(), refusals(), launched, earlier()]).toEqual([null, en.status.changed, [], [], null]);
    expect(button(en.card.seen, card("甲"))).not.toBeNull();
  });

  it("收到拒絕、舊卡片還在：可以馬上再送，送的還是舊的那一版；說明先收掉，再被拒絕又出現", async () => {
    await start();
    await answer();
    answers = () => failed("stale");
    await click(agree("甲"));
    onLaunch = () => new Promise((resolve) => { const [, [again]] = launched; answer = () => act(async () => { resolve(reply(200, { boot_id: "b1", results: [result(again.attempt_id, failed("stale"))] })); }); });
    await click(go());
    expect([sent(), refusals()]).toEqual([["沒有提醒", "沒有提醒"], []]);
    await answer();
    expect(refusals()).toEqual([SAID]);
  });

  it("送出後斷線、正在重問：寫還不知道有沒有開成，不說沒有開工；問到了才說", async () => {
    let isStale = false;
    onLaunch = () => Promise.reject(new TypeError("斷了"));
    onSettle = () => (isStale ? reply(200, { boot_id: "b1", result: result(launched[0][0].attempt_id, failed("stale")) }) : reply(503, { boot_id: "b1", error: "busy" }));
    await open(showing([plain]));
    await consent(agree("甲"));
    await show(showing([reminded]));
    await settle();
    await expand();
    expect(card("甲").textContent).toContain(en.status.unknown);
    expect([refusals(), head()]).toEqual([[], null]);
    isStale = true;
    await wait(2000);
    expect(refusals()).toEqual([SAID]);
  });

  it("收件匣那一區暫時不在：跟著看不到，回來之後還在", async () => {
    await start();
    await answer();
    const config = useAppStore.getState().config!;
    await act(async () => { useAppStore.setState({ config: { ...config, dispatcher_project: "" } }); });
    await show(showing([], { status: "absent" }));
    expect(screen.queryByRole("region", { name: en.inbox.title })).toBeNull();
    await act(async () => { useAppStore.setState({ config }); });
    await show(showing([reminded]));
    expect(refusals()).toEqual([SAID]);
  });

  describe("同名的請求：靠請求編號分得出來", () => {
    const first = inboxItem({ id: "x1", title: "週報", fingerprint: "一" });
    const second = inboxItem({ id: "x2", title: "週報", fingerprint: "二" });
    const nth = (i: number) => button(en.card.agree, screen.getAllByRole("article", { name: "週報" })[i]);

    it("一張被拒絕、另一張開成：說的是被拒絕的那一張", async () => {
      answers = (id) => (id === "x1" ? failed("stale") : { role: "dispatcher", run_id: "new2" });
      onLaunch = null;
      await open(showing([first, second]));
      await consent(nth(0));
      await settle();
      await consent(nth(1));
      expect(ids()).toEqual([["x1"], ["x2"]]);
      expect(refusals()).toEqual([said("週報", "x1")]);
    });

    it("兩張都被拒絕：按掉一張，留下的是另一張", async () => {
      answers = () => failed("stale");
      onLaunch = null;
      await open(showing([first, second]));
      for (const i of [0, 1]) { await consent(nth(i)); await settle(); }
      expect(refusals()).toEqual([said("週報", "x1"), said("週報", "x2")]);
      await click(within(document.querySelector<HTMLElement>(".dispatch-refused")!).getByRole("button", { name: en.new.dismiss }));
      expect(refusals()).toEqual([said("週報", "x2")]);
    });

    it("被拒絕的同時換了標題：寫的是送出時的標題，編號和現在的卡片對得上", async () => {
      await start();
      await answer();
      await show(showing([{ ...reminded, title: "新的標題" }]));
      await expand();
      expect(refusals()).toEqual([SAID]);
      expect([...card("新的標題").querySelectorAll("dd")].map((d) => d.textContent)).toContain("i1");
    });
  });

  it("別的原因、別種請求不出現這一行", async () => {
    await start();
    await answer(failed("run_quota"));
    expect(refusals()).toEqual([]);
    cleanup();
    launched = [];
    answers = () => failed("stale");
    await open(showing([], {}, [item({ id: "p1", title: "提案" })]));
    await consent(agree("提案"));
    expect([launched.length, refusals()]).toEqual([1, []]);
  });

  it("這一行出現、按掉，都會推動下面的按鈕：照現有的位置規則停 1 秒", async () => {
    fakeLayout();
    await open(showing([plain, inboxItem({ id: "i2", title: "乙", fingerprint: "乙" })], {}, [item({ id: "p1", title: "提案" })]));
    await consent(agree("甲"));
    await wait(2000);
    const paused = () => [useDispatchStore.getState().isMoving, pick("提案").disabled];
    expect(paused()).toEqual([false, false]);
    for (const step of [() => answer(), () => click(button(en.new.dismiss))]) {
      await step();
      expect(paused()).toEqual([true, true]);
      await settle();
      expect(paused()).toEqual([false, false]);
    }
  });

  // 甲的拒絕晚到，使用者已經在看乙
  const KINDS = ["收件匣", "提案", "手動"] as const;
  it.each((["乙開框後", "乙送出後"] as const).flatMap((when) => KINDS.flatMap((kind) => (["回應", "重問"] as const).map((via) => [when, kind, via] as const))))(
    "甲的拒絕在%s才到，乙是%s，甲透過%s收到：甲的失敗有地方看，乙開成了不會被看成沒開工", async (when, kind, via) => {
      const second = kind === "收件匣" ? inboxItem({ id: "i2", title: "乙", fingerprint: "乙" }) : item({ id: "p2", title: "乙", fingerprint: "乙" });
      const list = (first: LaunchItem) => showing(kind === "收件匣" ? [first, second] : [first], {}, kind === "提案" ? [second] : []);
      await open(list(plain));
      let isStale = false;
      if (via === "重問") {
        onLaunch = () => Promise.reject(new TypeError("斷了"));
        onSettle = () => (isStale ? reply(200, { boot_id: "b1", result: result(launched[0][0].attempt_id, failed("stale")) }) : reply(503, { boot_id: "b1", error: "busy" }));
      }
      await consent(agree("甲"));
      onLaunch = null;
      const refuse = async () => { if (via === "回應") await answer(); else { isStale = true; await wait(2000); } };
      if (kind === "手動") { await click(button(en.new.button)); await settle(); }
      await click(kind === "手動" ? button(en.new.confirm) : agree("乙"));
      expect(box()).not.toBeNull();
      if (when === "乙開框後") { await refuse(); expect([box() !== null, refusals()]).toEqual([true, [SAID]]); }
      await click(go());
      expect(launched).toHaveLength(2);
      if (when === "乙送出後") await refuse();
      expect(Object.values(useDispatchStore.getState().results).map((r) => r.result.outcome).sort()).toEqual(["created", "rejected"]);
      expect([refusals(), head()]).toEqual([[SAID], null]);
      await show(list(reminded));
      expect(refusals()).toEqual([SAID]);
      expect(head()).not.toBe(en.status.changed);
    });
});
