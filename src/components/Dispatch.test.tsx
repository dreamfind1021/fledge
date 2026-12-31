// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { DndContext } from "@dnd-kit/core";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  Brain, ChartColumn, ChevronRight, ChevronsLeft, ChevronsRight, Folder, FolderPlus, ListTodo, Pin, Search,
  Settings, SquareTerminal, X, type LucideIcon,
} from "lucide-react";
import i18n from "../i18n";
import en from "../locales/en/dispatch.json";
import zh from "../locales/zh-TW/dispatch.json";
import type { DispatchState, LaunchItem, RunView } from "../lib/dispatchApi";
import { nameParts } from "../testing/dispatcherNames";
import { useAppStore } from "../store/useAppStore";
import { useDispatchStore } from "../store/useDispatchStore";
import { Dispatch, dispatchPendingTotal } from "./Dispatch";
import { Sidebar } from "./Sidebar";
import { TabBar } from "./TabBar";
import { Workspace } from "./Workspace";

vi.mock("./Terminal", () => ({ Terminal: () => <div data-testid="terminal" /> }));
vi.mock("./RelatedFloat", () => ({ RelatedFloat: () => null }));

// ── 假的狀態：一律是完整形狀 ──
const item = (id: string, over: Partial<LaunchItem> = {}): LaunchItem => ({
  kind: "proposal", run_id: "r", id, title: id, mtime: null, state: "pending", blocked: null,
  maybe_processed: false, fingerprint: "f", snapshot: null, result: null, ...over,
});
const folder = (items: LaunchItem[] = [], over: Partial<RunView["proposals"]> = {}): RunView["proposals"] => ({
  status: items.length ? "ok" : "absent", truncated: false, skipped: 0, items, ...over,
});
const worker = (ws: string) => ({ ws, session_id: `s-${ws}`, title: ws, project_path: "/p/demo", account: "work" });
const run = (runId: string, over: Partial<RunView> = {}): RunView => ({
  run_id: runId, active: true, ended_reason: null,
  dispatcher: { session_id: `d-${runId}`, alive: true, title: "", project_path: "/p/demo", account: "work" },
  proposals: folder(), workers: [], ...over,
});
const state = (over: Partial<DispatchState> = {}): DispatchState => ({
  enabled: true, boot_id: "b1", config_readable: true, limits: { per_run: 3, total: 6 }, total_active: 0,
  inbox: folder(), runs: [], ...over,
});

const configWith = (dispatcher: string) => ({
  version: 1, roots: [], accounts: {}, manual_projects: [], project_overrides: {}, ui: { theme: "dark" },
  dispatcher_project: dispatcher,
});

const NOW = new Date("2026-01-01T00:00:00Z").getTime();
/** 這麼久以前送出的讀取。 */
const sentAgo = (ms = 0) => (
  { port: 1234, link: useDispatchStore.getState().link, seq: 1, lang: "en" as const, wall: Date.now() - ms, mono: performance.now() - ms });
const show = (data: DispatchState | null, over: Partial<ReturnType<typeof useDispatchStore.getState>> = {}) =>
  act(() => { useDispatchStore.setState({ data, sent: data ? sentAgo() : null, failures: 0, ...over }); });
const text = () => screen.getByTestId("dispatch-panel").textContent ?? "";
const section = (name: string) => screen.queryByRole("region", { name });
const sectionText = (name: string) => section(name)?.textContent ?? null;
const runButtons = () => [...document.querySelectorAll<HTMLButtonElement>(".dispatch-run")];
const selectedRun = () => runButtons().filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.textContent);
const fill = (s: string, vars: Record<string, string | number>) =>
  s.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars[k]));

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.useFakeTimers({ now: NOW });
  useAppStore.setState({ backendStatus: "up", tabs: [], activeTabId: null, config: configWith("/p/dispatch"), projects: [], port: 1234 });
  useDispatchStore.setState({ data: null, sent: null, failures: 0, localEnded: [], isEndUnsaved: false });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const panel = (isActive = true): ReactElement => <Dispatch isActive={isActive} />;

describe("調度面板外殼", () => {
  it("第一次讀到前顯示讀取中，不說成沒有東西", () => {
    render(panel());
    expect(screen.queryByRole("heading", { level: 1, name: en.title })).not.toBeNull();
    expect(text()).toContain(en.experimental);
    expect(text()).toContain(en.loading);
    expect(text()).not.toContain(en.run.none);        // 還沒讀到不能說成沒有
    expect(text()).not.toContain(en.inbox.empty);
  });

  it("第一次就讀不到：說讀取失敗，不說讀取中、也不說沒有東西", () => {
    render(panel());
    show(null, { failures: 2 });
    expect(text()).toContain(en.read_failed);
    expect(text()).not.toContain(en.loading);
    expect(text()).not.toContain(en.run.none);
  });

  it("面板開著時功能被關閉：顯示功能已關閉，沒有留下可按的舊卡片", () => {
    render(panel());
    show(state({ inbox: folder([item("i1", { kind: "inbox" })]), runs: [run("aaaa1111")] }));
    expect(section(en.inbox.title)).not.toBeNull();
    show(state({ enabled: false }));
    expect(text()).toContain(en.disabled);
    expect(section(en.inbox.title)).toBeNull();
    expect(section(en.waiting.title)).toBeNull();
    expect(section(en.working.title)).toBeNull();
    expect(screen.queryAllByRole("button")).toEqual([]);
    expect(text()).not.toContain(en.run.none);
  });

  it("設定不見、只剩活著的工作：提案全被擋下不計件數，run 與工作件數照常顯示", () => {
    useAppStore.setState({ config: configWith("") });
    const blocked = [item("p1", { blocked: "project_unknown" }), item("p2", { blocked: "project_unknown" })];
    const data = state({ runs: [run("aaaa1111", { proposals: folder(blocked), workers: [worker("w1")] })] });
    expect(dispatchPendingTotal(data, [])).toBe(0);
    render(panel());
    show(data);
    expect(runButtons()).toHaveLength(1);
    expect(runButtons()[0].textContent).toContain(fill(en.run.working, { n: 1, max: 3 }));
    expect(runButtons()[0].querySelector(".dispatch-badge")).toBeNull();
    expect(section(en.waiting.title)?.querySelector(".dispatch-n")?.textContent).toBe("0");
    expect(section(en.working.title)?.querySelector(".dispatch-n")?.textContent).toBe("1/3");
  });

  it("沒設定總調度專案時 sidecar 沒讀收件匣：不畫收件匣，不說還沒有請求", () => {
    useAppStore.setState({ config: configWith("") });
    render(panel());
    show(state({ runs: [run("aaaa1111", { proposals: folder([], { status: "ok" }), workers: [worker("w1")] })] }));
    expect(runButtons()).toHaveLength(1);
    expect(section(en.inbox.title)).toBeNull();
    act(() => { useAppStore.setState({ config: configWith("/p/dispatch") }); });
    expect(sectionText(en.inbox.title)).toContain(en.inbox.empty);
    act(() => { useAppStore.setState({ config: configWith("") }); });
    show(state({ inbox: folder([item("i1", { kind: "inbox" })]) }));
    expect(section(en.inbox.title)?.querySelector(".dispatch-n")?.textContent).toBe("1");
  });

  it("skipped 大於 0 時顯示略過幾個檔案；truncated 時顯示還有更多", () => {
    render(panel());
    show(state({ runs: [run("aaaa1111")] }));
    expect(text()).not.toContain(en.truncated);
    expect(text()).not.toContain(fill(en.skipped, { n: 0 }));
    show(state({ inbox: folder([], { status: "ok", skipped: 2 }), runs: [run("aaaa1111", { proposals: folder([], { status: "ok", truncated: true }) })] }));
    expect(sectionText(en.inbox.title)).toContain(fill(en.skipped, { n: 2 }));
    expect(sectionText(en.inbox.title)).not.toContain(en.truncated);
    expect(sectionText(en.waiting.title)).toContain(en.truncated);
    expect(sectionText(en.waiting.title)).not.toContain(en.waiting.empty);     // 還有更多，就不能說沒有
    expect(sectionText(en.inbox.title)).toContain(en.inbox.empty);
    show(state({ inbox: folder([], { status: "ok", truncated: true }), runs: [run("aaaa1111")] }));
    expect(sectionText(en.inbox.title)).toContain(en.truncated);
    expect(sectionText(en.inbox.title)).not.toContain(en.inbox.empty);
    expect(sectionText(en.waiting.title)).not.toContain(fill(en.skipped, { n: 0 }));
  });

  it("被擋下或已處理的提案不計入待同意", () => {
    const items = [
      item("ok1"), item("ok2"),
      item("blocked", { blocked: "title_invalid" }),
      item("done", { state: "created" }),
      item("old", { maybe_processed: true }),
    ];
    const data = state({ runs: [run("aaaa1111", { proposals: folder(items) })] });
    expect(dispatchPendingTotal(data, [])).toBe(2);
    render(panel());
    show(data);
    expect(runButtons()[0].textContent).toContain(fill(en.run.pending, { n: 2 }));
    expect(section(en.waiting.title)?.querySelector(".dispatch-n")?.textContent).toBe("2");
  });

  it("合計含 inbox 與可操作的 run；已結束、本地結束、功能關閉、還沒讀到都不計", () => {
    const one = (id: string, over: Partial<RunView> = {}) => run(id, { proposals: folder([item(`${id}-p`)]), ...over });
    const data = state({
      inbox: folder([item("i1", { kind: "inbox" }), item("i2", { kind: "inbox", maybe_processed: true })]),
      runs: [one("live"), one("ended", { active: false }), one("local")],
    });
    expect(dispatchPendingTotal(data, ["local"])).toBe(2);   // i1 ＋ live
    expect(dispatchPendingTotal(data, [])).toBe(3);
    expect(dispatchPendingTotal({ ...data, enabled: false }, [])).toBe(0);
    expect(dispatchPendingTotal(null, [])).toBe(0);
  });

  it("進行中的分母用 limits.per_run；total_active 超過上限不當成錯誤", () => {
    render(panel());
    show(state({ limits: { per_run: 5, total: 6 }, total_active: 9,
      runs: [run("aaaa1111", { workers: [worker("w1"), worker("w2")] })] }));
    expect(runButtons()[0].textContent).toContain(fill(en.run.working, { n: 2, max: 5 }));
    expect(section(en.working.title)?.querySelector(".dispatch-n")?.textContent).toBe("2/5");
    expect(sectionText(en.working.title)).not.toContain(en.working.empty);
  });

  it("absent、unreadable、輪詢失敗三種畫面不同；輪詢失敗時顯示內容是多久以前的", () => {
    render(panel());
    show(state({ runs: [run("aaaa1111")] }));
    expect(sectionText(en.inbox.title)).toContain(en.inbox.empty);
    expect(sectionText(en.waiting.title)).toContain(en.waiting.empty);
    const absent = text();
    show(state({ inbox: folder([], { status: "unreadable" }), runs: [run("aaaa1111", { proposals: folder([], { status: "unreadable" }) })] }));
    expect(sectionText(en.inbox.title)).toContain(en.inbox.unreadable);
    expect(sectionText(en.inbox.title)).not.toContain(en.inbox.empty);
    expect(sectionText(en.waiting.title)).toContain(en.waiting.unreadable);
    expect(section(en.inbox.title)?.querySelector(".dispatch-n")).toBeNull();     // 讀不出來時不報件數
    expect(section(en.waiting.title)?.querySelector(".dispatch-n")).toBeNull();
    const unreadable = text();
    show(state({ runs: [run("aaaa1111")] }), { failures: 1 });
    expect(text()).toBe(absent);                                       // 失敗一次還不說
    show(state({ runs: [run("aaaa1111")] }), { failures: 2, sent: sentAgo(42_000) });
    expect(text()).toContain(fill(en.stale, { age: fill(en.age.seconds, { n: 42 }) }));
    expect(sectionText(en.inbox.title)).toContain(en.inbox.empty);      // 舊內容留著
    expect(new Set([absent, unreadable, text()]).size).toBe(3);
  });

  it("輪詢失敗時時間自己往前走", () => {
    render(panel());
    show(state(), { failures: 2 });
    expect(text()).toContain(fill(en.age.seconds, { n: 0 }));
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(text()).toContain(fill(en.age.seconds, { n: 30 }));
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(text()).toContain(fill(en.age.minutes, { n: 1 }));      // 90 秒：不滿的不進位
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(text()).toContain(fill(en.age.minutes, { n: 2 }));
    act(() => { vi.advanceTimersByTime(2 * 3600_000); });
    expect(text()).toContain(fill(en.age.hours, { n: 2 }));
  });

  it("面板沒在看時不計時；切回來看到的是現在的時間；卸載後沒有計時器", () => {
    const { rerender, unmount } = render(panel(false));
    show(state(), { failures: 2 });
    expect(vi.getTimerCount()).toBe(0);
    act(() => { vi.advanceTimersByTime(20_000); });
    rerender(panel(true));
    expect(text()).toContain(fill(en.age.seconds, { n: 20 }));
    expect(vi.getTimerCount()).toBe(1);
    rerender(panel(false));
    expect(vi.getTimerCount()).toBe(0);
    rerender(panel(true));
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("沒有新內容進來：超過 6 秒自己出現提示，讀到新的就消失", () => {
    render(panel());
    show(state({ runs: [run("aaaa1111")] }));
    const fresh = text();
    act(() => { vi.advanceTimersByTime(6_000); });
    expect(text()).toBe(fresh);
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(text()).toContain(fill(en.stale, { age: fill(en.age.seconds, { n: 7 }) }));
    show(state({ runs: [run("aaaa1111")] }));
    expect(text()).toBe(fresh);
  });

  it("功能沒啟用時問到一次就不再問：內容放久了不提示，也不計時", () => {
    render(panel());
    show(state({ enabled: false }));
    expect(vi.getTimerCount()).toBe(0);
    act(() => { vi.advanceTimersByTime(3600_000); });
    act(() => { useAppStore.setState({ backendStatus: "suspect" }); });
    act(() => { useAppStore.setState({ backendStatus: "up" }); });
    expect(document.querySelector(".dispatch-warn")).toBeNull();
  });

  it("時間從送出讀取算起，不是收到的時候", () => {
    render(panel());
    show(state(), { sent: sentAgo(8_000) });
    expect(text()).toContain(fill(en.stale, { age: fill(en.age.seconds, { n: 8 }) }));
  });

  it("時鐘被往回調：不能說成剛更新，改說是先前的內容", () => {
    render(panel());
    show(state());
    vi.setSystemTime(Date.now() - 60_000);
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(text()).toContain(en.stale_unknown);
    // 已經判定太舊，時鐘才調回來
    show(state());
    vi.setSystemTime(Date.now() + 30_000);
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(useDispatchStore.getState().canAct()).toBe(false);
    vi.setSystemTime(Date.now() - 30_000);
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(text()).toContain(en.stale_unknown);
  });

  it("有待送的結束存不進去時提醒先不要重新載入，確認之後消失", () => {
    render(panel());
    show(state());
    expect(text()).not.toContain(en.end_unsaved);
    act(() => { useDispatchStore.setState({ isEndUnsaved: true }); });
    expect(text()).toContain(en.end_unsaved);
    act(() => { useDispatchStore.setState({ isEndUnsaved: false }); });
    expect(text()).not.toContain(en.end_unsaved);
  });

  it("一次健康檢查失敗不提示，內容照舊", () => {
    render(panel());
    show(state({ runs: [run("aaaa1111")] }));
    const before = text();
    act(() => { useAppStore.setState({ backendStatus: "suspect" }); });
    expect(text()).toBe(before);
  });

  it("sidecar 連不上（輪詢暫停、failures 不增加）要標明內容是多久以前的，時間會走", () => {
    render(panel());
    show(state(), { sent: sentAgo(10_000) });
    const stale = (n: number) => fill(en.stale, { age: fill(en.age.seconds, { n }) });
    act(() => { useAppStore.setState({ backendStatus: "down" }); });
    expect(text()).toContain(stale(10));
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(text()).toContain(stale(15));
    act(() => { useAppStore.setState({ backendStatus: "up" }); });
    expect(text()).toContain(stale(15));          // 恢復了，但還沒讀到新的
    show(state());
    expect(text()).not.toContain(stale(15));
    act(() => { useAppStore.setState({ backendStatus: "down" }); });
    act(() => { useAppStore.setState({ backendStatus: "up" }); });
    expect(text()).toContain(stale(0));           // 內容再新，換了一段連線也要重讀
  });

  it("sidecar 重啟中（內容已清空）顯示讀取中，不說讀不到", () => {
    act(() => { useAppStore.setState({ backendStatus: "restarting" }); });
    render(panel());
    expect(text()).toContain(en.loading);
    expect(text()).not.toContain(en.read_failed);
  });

  it("設定檔讀不出來要寫明；讀得出來時不多話", () => {
    render(panel());
    show(state());
    expect(text()).not.toContain(en.config_unreadable);
    show(state({ config_readable: false }));
    expect(text()).toContain(en.config_unreadable);
  });

  it("每一輪的按鈕：代號一行、名字一行；沒有名字的只有代號", () => {
    render(panel());
    const named = run("1234abcd");
    named.dispatcher.title = "עברית";
    show(state({ runs: [named, run("abcd2222")] }));
    expect(runButtons().map((b) => nameParts(b.querySelector(".dispatch-name")!)))
      .toEqual([[fill(en.run.name, { id: "1234" }), "עברית"], [fill(en.run.name, { id: "abcd" })]]);
  });

  it("兩個 run 的內容不混在一起", () => {
    render(panel());
    show(state({ runs: [
      run("abcd1111", { proposals: folder([item("p1"), item("p2")]) }),
      run("abcd2222", { proposals: folder([], { status: "unreadable" }), workers: [worker("w1")] }),
    ] }));
    // 前 4 碼相同，仍然是兩顆、各選各的
    expect(runButtons()).toHaveLength(2);
    expect(runButtons()[0].textContent).toContain(fill(en.run.name, { id: "abcd" }));
    expect(selectedRun()).toHaveLength(1);
    expect(section(en.waiting.title)?.querySelector(".dispatch-n")?.textContent).toBe("2");
    expect(section(en.working.title)?.querySelector(".dispatch-n")?.textContent).toBe("0/3");
    expect(sectionText(en.waiting.title)).not.toContain(en.waiting.unreadable);
    fireEvent.click(runButtons()[1]);
    expect(runButtons().map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
    expect(sectionText(en.waiting.title)).toContain(en.waiting.unreadable);
    expect(section(en.working.title)?.querySelector(".dispatch-n")?.textContent).toBe("1/3");
  });

  it("內層分頁是真的按鈕，鍵盤走得到", () => {
    render(panel());
    show(state({ runs: [run("aaaa1111"), run("bbbb2222")] }));
    expect(runButtons().map((b) => [b.tagName, b.type, b.tabIndex])).toEqual([["BUTTON", "button", 0], ["BUTTON", "button", 0]]);
  });

  it("進行中的排前面，已結束的排後面並標示，待同意不計", () => {
    render(panel());
    const withPending = { proposals: folder([item("p")]) };
    show(state({ runs: [run("aaaa", { active: false, ended_reason: "closed", ...withPending }), run("bbbb", withPending), run("cccc", withPending)] }),
      { localEnded: ["cccc"] });
    const labels = runButtons().map((b) => b.textContent ?? "");
    expect(labels.map((l) => ["aaaa", "bbbb", "cccc"].find((id) => l.includes(id)))).toEqual(["bbbb", "aaaa", "cccc"]);
    expect(labels.map((l) => l.includes(en.run.ended))).toEqual([false, true, true]);
    expect(labels.map((l) => l.includes(fill(en.run.pending, { n: 1 })))).toEqual([true, false, false]);
  });

  it("本地結束的那一輪點開後，等你的件數是 0", () => {
    render(panel());
    const withPending = { proposals: folder([item("p")]) };
    show(state({ runs: [run("aaaa", withPending), run("bbbb", withPending)] }), { localEnded: ["bbbb"] });
    const ended = runButtons().find((b) => b.textContent?.includes("bbbb"))!;
    fireEvent.click(ended);
    expect(selectedRun()[0]).toContain("bbbb");
    expect(section(en.waiting.title)?.querySelector(".dispatch-n")?.textContent).toBe("0");
  });

  it("輪詢更新不改變選取；選中的那一輪結束了也留在原地", () => {
    render(panel());
    show(state({ runs: [run("aaaa"), run("bbbb")] }));
    // 沒點過的預設選取，之後排序變了也不跳走
    show(state({ runs: [run("aaaa", { active: false }), run("bbbb")] }));
    expect(selectedRun()[0]).toContain("aaaa");
    fireEvent.click(runButtons().find((b) => b.textContent?.includes("bbbb"))!);
    show(state({ runs: [run("cccc"), run("aaaa"), run("bbbb")] }));
    expect(selectedRun()).toHaveLength(1);
    expect(selectedRun()[0]).toContain("bbbb");
  });

  it("選中的 run 消失就選第一個；沒有 run 顯示空的說明", () => {
    render(panel());
    show(state({ runs: [run("aaaa"), run("bbbb")] }));
    fireEvent.click(runButtons()[1]);
    show(state({ boot_id: "b2", runs: [run("cccc"), run("dddd")] }));
    expect(selectedRun()).toHaveLength(1);
    expect(selectedRun()[0]).toContain("cccc");
    show(state({ boot_id: "b3" }));
    expect(runButtons()).toHaveLength(0);
    expect(text()).toContain(en.run.none);
    expect(section(en.waiting.title)).toBeNull();
  });

  it("中文介面用中文的文字", async () => {
    await i18n.changeLanguage("zh-TW");
    render(panel());
    show(state({ runs: [run("aaaa")] }));
    expect(text()).toContain(zh.title);
    expect(text()).toContain(zh.waiting.title);
    expect(text()).toContain(zh.inbox.empty);
  });
});

// ── 接線 ──
describe("調度分頁的接線", () => {
  it("分頁列有專屬圖示與標題，工作區畫出面板", () => {
    useAppStore.getState().openDispatch();
    const { container } = render(<DndContext><Workspace /></DndContext>);
    expect(screen.queryByTestId("dispatch-panel")).not.toBeNull();
    expect(screen.queryByTestId("terminal")).toBeNull();
    const tab = container.querySelector(".tabbar-tab");
    expect(tab).not.toBeNull();
    expect(within(tab as HTMLElement).queryByLabelText(en.tabTitle)).not.toBeNull();
    expect(within(tab as HTMLElement).queryByText(en.tabTitle)).not.toBeNull();
    expect(tab?.querySelector(".lucide-workflow")).not.toBeNull();
    expect(container.querySelector(".tab-dot")).toBeNull();
  });

  it("調度面板不是作用中的分頁時沒有計時器", () => {
    useAppStore.setState({ activeTabId: "c", tabs: [
      { id: "c", projectPath: "/w/demo", account: "work", title: "demo", sessionId: null, status: "creating", kind: "claude" },
      { id: "d", projectPath: "", account: "", title: "", sessionId: null, status: "ready", kind: "dispatch" },
    ] });
    useDispatchStore.setState({ data: state(), sent: sentAgo(), failures: 2 });
    render(<DndContext><Workspace /></DndContext>);
    expect(screen.queryByTestId("dispatch-panel")).not.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    act(() => { useAppStore.getState().setActive("d"); });
    expect(vi.getTimerCount()).toBe(1);
  });
});

// ── 功能沒啟用時，畫面與加入調度前相同 ──
// 下面的基準是在加入調度入口之前，用同一組情境抓下來的。
function outline(el: Element, depth = 0): string[] {
  const attrs = [...el.attributes]
    .map((a) => `${a.name}=${a.value.replace(/Dnd(\w+)-\d+/g, "Dnd$1-N")}`).join(" ");
  const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join("");
  const line = `${"  ".repeat(depth)}${el.tagName.toLowerCase()}${attrs ? ` [${attrs}]` : ""}${own ? ` "${own}"` : ""}`;
  return [line, ...[...el.children].flatMap((c) => outline(c, depth + 1))];
}

/** 基準裡的圖示：大小與線寬寫在基準裡，屬性與子節點由 lucide 自己畫出來再整份比對。 */
function icon(depth: number, Icon: LucideIcon, size: number, strokeWidth: number, color?: string): string {
  const box = document.createElement("div");
  box.innerHTML = renderToStaticMarkup(<Icon size={size} strokeWidth={strokeWidth} color={color} />);
  return outline(box.firstElementChild!, depth).join("\n");
}

const SIDEBAR_EXPANDED = `
div [class=sidebar]
  div [class=sidebar-brand]
    img [alt= aria-hidden=true width=23 height=24 style=display: block; src=/src/assets/fledge-feather.png]
    span [class=sidebar-brand-name] "Fledge"
    button [class=sidebar-gear aria-label=Settings title=Settings]
${icon(3, Settings, 16, 1.75)}
    button [class=sidebar-collapse-btn aria-label=Collapse sidebar title=Collapse sidebar]
${icon(3, ChevronsLeft, 18, 2)}
  div [class=sidebar-topbar]
    button [class=sidebar-search aria-label=Search projects]
${icon(3, Search, 14, 1.75)}
      span [class=sidebar-search-text] "Search projects…"
      kbd [class=kbd] "⌘T"
    button [class=sidebar-dash-btn aria-label=Tasks title=Tasks]
${icon(3, ListTodo, 16, 1.75)}
    button [class=sidebar-dash-btn aria-label=Data Usage title=Data Usage]
${icon(3, ChartColumn, 16, 1.75)}
    button [class=sidebar-dash-btn aria-label=Memory Layer title=Memory Layer]
${icon(3, Brain, 16, 1.75)}
  div [class=sidebar-scroll]
    div [class=sidebar-group]
      div [class=sidebar-acct]
        span [class=sidebar-acct-dot style=background: rgb(96, 165, 250);]
        span [class=sidebar-acct-label] "Work"
        span [class=sidebar-acct-dir] "~/.claude"
        span [class=sidebar-acct-count] "1"
      div [class=sidebar-row-wrap]
        button [role=button tabindex=0 aria-disabled=false aria-roledescription=draggable aria-describedby=DndDescribedBy-N class=sidebar-item]
          span [class=sidebar-tree-caret aria-label=Expand]
${icon(6, ChevronRight, 13, 2)}
          span [class=sidebar-item-ico]
${icon(6, Folder, 16, 1.75)}
          span [class=sidebar-item-name] "demo"
          span [class=sidebar-item-trail]
${icon(6, Pin, 12, 1.75, "var(--faint)")}
  div [class=sidebar-foot]
    button [class=sidebar-openbtn] "Open another folder"
${icon(3, FolderPlus, 15, 2)}`;

const SIDEBAR_COLLAPSED = `
div [class=sidebar is-collapsed]
  div [class=sidebar-rail-top]
    img [alt= aria-hidden=true width=23 height=24 style=display: block; src=/src/assets/fledge-feather.png]
    button [class=sidebar-rail-btn aria-label=Expand sidebar title=Expand sidebar]
${icon(3, ChevronsRight, 18, 2)}
    button [class=sidebar-rail-btn aria-label=Settings title=Settings]
${icon(3, Settings, 18, 1.75)}
    button [class=sidebar-rail-btn aria-label=Tasks title=Tasks]
${icon(3, ListTodo, 18, 1.75)}
    button [class=sidebar-rail-btn title=Data Usage]
${icon(3, ChartColumn, 18, 1.75)}
    button [class=sidebar-rail-btn aria-label=Memory Layer title=Memory Layer]
${icon(3, Brain, 18, 1.75)}
  div [class=sidebar-rail-spacer]
  div [class=sidebar-rail-foot]
    button [class=sidebar-rail-btn sidebar-rail-btn--accent aria-label=Open another folder title=Open another folder]
${icon(3, FolderPlus, 18, 2)}`;

const TABBAR = `
div [class=tabbar]
  div [style=opacity: 1; role=button tabindex=0 aria-disabled=false aria-roledescription=sortable aria-describedby=DndDescribedBy-N class=tabbar-tab is-active]
    span [class=tab-dot is-waiting]
    span [class=tabbar-tab-title] "demo"
    span [class=tabbar-chip style=background: rgb(96, 165, 250);] "work"
    button [class=tabbar-close aria-label=Close tab]
${icon(3, X, 14, 1.75)}
  div [style=opacity: 1; role=button tabindex=0 aria-disabled=false aria-roledescription=sortable aria-describedby=DndDescribedBy-N class=tabbar-tab]
    span [class=tabbar-term-ico aria-label=Terminal]
${icon(3, SquareTerminal, 13, 1.75)}
    span [class=tabbar-tab-title] "demo"
    span [class=tabbar-chip style=background: rgb(96, 165, 250);] "work"
    button [class=tabbar-close aria-label=Close tab]
${icon(3, X, 14, 1.75)}`;

const WORKSPACE = `
div [class=ws-main]
  div [class=workspace]
${TABBAR.slice(1).replace(/^/gm, "    ")}
    div [class=ws-term-area]
      div [style=position: absolute; inset: 0px; display: block; padding: 4px 4px 4px 0px;]
        div [style=position: absolute; top: 0px; right: 0px; bottom: 0px; left: 12px; display: flex; flex-direction: column;]
          div [class=ws-term-slot]
            div [data-testid=terminal]
      div [style=position: absolute; inset: 0px; display: none; padding: 4px 4px 4px 0px;]
        div [class=ws-status]
          span [class=ws-creating-text] "正在開啟 session…"`;

describe("功能沒啟用時，畫面與加入調度前相同", () => {
  beforeEach(() => {
    useAppStore.setState({
      port: 1234, tabs: [], activeTabId: null,
      projects: [{ name: "demo", path: "/w/demo", account: "work", source: "manual", root: null, recent: null }],
      config: { version: 1, roots: [], accounts: { work: { config_dir: "~/.claude", label: "Work" } },
                manual_projects: [], project_overrides: {}, ui: { theme: "dark" } },
    });
  });
  afterEach(() => localStorage.clear());

  // 只比元件本身；DndContext 另外附的兩個輔助節點算進個數裡，多出任何東西都會被發現
  const snapshot = (ui: ReactElement) => {
    const { container } = render(<DndContext>{ui}</DndContext>);
    expect(container.children).toHaveLength(3);
    return "\n" + outline(container.children[0]).join("\n");
  };
  const sidebar = <Sidebar onOpenPicker={() => {}} onOpenSettings={() => {}} />;
  const cases: [string, DispatchState | null][] = [
    ["還沒讀到", null],
    ["讀到功能關閉", state({ enabled: false })],
  ];

  it.each(cases)("%s：側欄兩種版面，不多請求、不多計時器", (_name, data) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    useDispatchStore.setState({ data });
    for (const [collapsed, expected] of [["0", SIDEBAR_EXPANDED], ["1", SIDEBAR_COLLAPSED]]) {
      localStorage.setItem("fledge.sidebarCollapsed", collapsed);
      const timers = vi.getTimerCount();
      expect(snapshot(sidebar)).toBe(expected);
      expect(vi.getTimerCount()).toBe(timers);
      cleanup();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe.each([["展開", "0", SIDEBAR_EXPANDED], ["收合", "1", SIDEBAR_COLLAPSED]])("入口條件：%s", (_name, collapsed, disabled) => {
    const unreadable = (over: Partial<DispatchState> = {}) => state({ config_readable: false, ...over });
    const render_ = (data: DispatchState, dispatcher?: string) => {
      cleanup();
      localStorage.setItem("fledge.sidebarCollapsed", collapsed);
      if (dispatcher !== undefined) {
        useAppStore.setState((s) => ({ config: { ...s.config!, dispatcher_project: dispatcher } }));
      }
      useDispatchStore.setState({ data });
      return snapshot(sidebar);
    };
    const entry = () => screen.queryByRole("button", { name: en.entry });

    it.each<[string, Partial<DispatchState>]>([
      ["有一輪", { runs: [run("aaaa1111")] }],
      ["只有已結束的一輪", { runs: [run("aaaa1111", { active: false, ended_reason: "closed" })] }],
      ["收件匣讀得到但是空的", { inbox: folder([], { status: "ok" }) }],
      ["收件匣讀不出來", { inbox: folder([], { status: "unreadable" }) }],
    ])("設定檔讀不出來、沒設總調度，%s：顯示", (_case, over) => {
      render_(unreadable(over));
      expect(entry()).not.toBeNull();
    });

    it("設定檔讀不出來、什麼用過的痕跡都沒有：側欄跟沒啟用時一樣", () => {
      expect(render_(unreadable())).toBe(disabled);
    });

    it("設定檔讀不出來、前端設定有總調度：顯示", () => {
      render_(unreadable(), "/p/dispatch");
      expect(entry()).not.toBeNull();
    });

    it.each<[boolean, string, boolean]>([
      [true, "/p/dispatch", true], [true, "", true], [false, "/p/dispatch", true], [false, "", false],
    ])("設定檔讀得出來：enabled=%s、總調度「%s」→ 顯示=%s", (enabled, dispatcher, shown) => {
      render_(state({ enabled }), dispatcher);
      expect(entry() !== null).toBe(shown);
    });
  });

  it.each(cases)("%s：分頁列與工作區", (_name, data) => {
    useDispatchStore.setState({ data });
    useAppStore.setState({ activeTabId: "a", tabs: [
      { id: "a", projectPath: "/w/demo", account: "work", title: "demo", sessionId: "s1", status: "ready", kind: "claude" },
      { id: "b", projectPath: "/w/demo", account: "work", title: "demo", sessionId: null, status: "creating", kind: "terminal" },
    ] });
    expect(snapshot(<TabBar />)).toBe(TABBAR);
    cleanup();
    expect(snapshot(<Workspace />)).toBe(WORKSPACE);
  });
});
