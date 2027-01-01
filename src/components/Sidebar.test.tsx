// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DndContext } from "@dnd-kit/core";
import i18n from "../i18n";
import enTasks from "../locales/en/tasks.json";
import enSidebar from "../locales/en/sidebar.json";
import enVault from "../locales/en/vault.json";
import enDispatch from "../locales/en/dispatch.json";
import type { DispatchState, LaunchItem } from "../lib/dispatchApi";
import { useDispatchStore } from "../store/useDispatchStore";
import * as sidecar from "../lib/sidecar";
import type { Project } from "../lib/sidecar";
import { useAppStore } from "../store/useAppStore";
import { Sidebar } from "./Sidebar";
import { Workspace } from "./Workspace";

vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));
vi.mock("../lib/dialog", () => ({ pickDirectory: vi.fn() }));
vi.mock("./Terminal", () => ({ Terminal: () => <div data-testid="terminal" /> }));
vi.mock("../lib/sidecar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/sidecar")>()),
  fetchTasksOverview: () => Promise.resolve({ projects: [], permission_error: false }),
  createSession: vi.fn(),   // 右鍵「用 Pi 開啟」的測試會真的 openTab：不能打到真 fetch
  fetchPiRoute: vi.fn(() => Promise.resolve({ route: "normal" })),   // Pi 開分頁先問路：同樣不能打到真 fetch
}));

// 收合狀態由 localStorage 決定（Sidebar.tsx 的 collapsed 初值），故用它挑要 render 哪一套按鈕區
function renderSidebar(collapsed: boolean, onSetVaultWorkspace?: (p: Project) => void) {
  localStorage.setItem("fledge.sidebarCollapsed", collapsed ? "1" : "0");
  return render(
    <DndContext>
      <Sidebar onOpenPicker={() => {}} onOpenSettings={() => {}} onSetVaultWorkspace={onSetVaultWorkspace} />
      <Workspace />
    </DndContext>,
  );
}

// 接線測試（design §9.1）：Sidebar 有兩套獨立按鈕區——收合時的 rail（:239 附近）與展開時
// （:308 附近）。只接其中一套，另一套的使用者就沒有入口，而所有測試仍會全綠。
// 必須是「點按鈕」而非呼叫 store method——後者只證明 store 會去重，不證明按鈕存在。
describe("Sidebar 的待辦入口", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    useAppStore.setState({ port: 1234, projects: [], tabs: [], activeTabId: null, config: null });
  });
  afterEach(cleanup);

  it("收合時的 rail 按鈕：點下去開出待辦面板", () => {
    renderSidebar(true);
    fireEvent.click(screen.getByLabelText(enTasks.entry));
    expect(useAppStore.getState().tabs.filter((t) => t.kind === "tasks")).toHaveLength(1);
    expect(screen.getByTestId("tasks-panel")).toBeTruthy();
  });

  it("展開時的按鈕：點下去開出待辦面板", () => {
    renderSidebar(false);
    fireEvent.click(screen.getByLabelText(enTasks.entry));
    expect(useAppStore.getState().tabs.filter((t) => t.kind === "tasks")).toHaveLength(1);
    expect(screen.getByTestId("tasks-panel")).toBeTruthy();
  });
});

// 入口接線（Pi spec §6.2 #18）：store 會去重不代表選單上有那一項——必須真的右鍵、真的點
describe("Sidebar 的「用 Pi 開啟」", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    vi.mocked(sidecar.createSession).mockResolvedValue("pi-sess");
    vi.mocked(sidecar.fetchPiRoute).mockResolvedValue({ route: "normal" });
    useAppStore.setState({
      port: 1234, tabs: [], activeTabId: null, piRouteChecking: [],
      // recent 非 null：root 掃到且沒用過的專案會收進「自動發現」摺疊區、畫面上沒有這一列
      projects: [{ name: "fledge", path: "/w/fledge", account: "work", source: "root", root: "/w", recent: 1_700_000_000 }],
      config: { version: 1, roots: [{ path: "/w", default_account: "work" }],
                accounts: { work: { config_dir: "~/.claude", label: "工作" } },
                manual_projects: [], project_overrides: {}, ui: { theme: "dark" } },
    });
  });
  afterEach(cleanup);

  it("右鍵專案 → 用 Pi 開啟 → 開出 agent=pi、帶專案帳號的 AI 分頁", async () => {
    renderSidebar(false);
    fireEvent.contextMenu(screen.getByText("fledge"));
    const item = screen.queryByText(enSidebar.menu.openPiWindow);
    expect(item).not.toBeNull();                        // 選單上真的有這一項（不是只有 store 支援）
    fireEvent.click(item!);
    await waitFor(() => expect(useAppStore.getState().tabs).toHaveLength(1));
    const tab = useAppStore.getState().tabs[0];
    expect([tab.kind, tab.agent, tab.account, tab.projectPath]).toEqual(["claude", "pi", "work", "/w/fledge"]);
    expect(sidecar.createSession).toHaveBeenCalledWith(1234, { path: "/w/fledge", account: "work", kind: "claude", agent: "pi", piRoute: { route: "normal" } });
  });

  it("保險室開關打開時，右鍵多出「設定保險室工作區…」，點下去收到該專案", () => {
    const cur = useAppStore.getState().config!;
    useAppStore.setState({ config: { ...cur, vault: { enabled: true } } });
    const onSet = vi.fn();
    renderSidebar(false, onSet);
    fireEvent.contextMenu(screen.getByText("fledge"));
    fireEvent.click(screen.getByText(enVault.menu.setWorkspace));
    expect(onSet).toHaveBeenCalledTimes(1);
    expect(onSet.mock.calls[0][0].path).toBe("/w/fledge");
  });

  it("沒設保險室（或開關關著）時不出現這一項", () => {
    renderSidebar(false, vi.fn());
    fireEvent.contextMenu(screen.getByText("fledge"));
    expect(screen.queryByText(enSidebar.menu.openPiWindow)).not.toBeNull();   // 選單確實開了
    expect(screen.queryByText(enVault.menu.setWorkspace)).toBeNull();
  });

  // 票 64：保險室開關開著時問路要等工作站回話（最長 15 秒），這段時間還沒有分頁可看。
  // 問路超過 0.5 秒才轉圈：開關關著時問路幾毫秒就回來，原本的綠點或 Pin 不該閃一下
  describe("問路中的轉圈", () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
    afterEach(() => { vi.useRealTimers(); });
    const row = () => screen.getAllByText("fledge").map((el) => el.closest(".sidebar-item")).find(Boolean)!;
    const withOpenTab = () => useAppStore.setState({
      tabs: [{ id: "t", projectPath: "/w/fledge", account: "work", title: "fledge", sessionId: "s", status: "ready", kind: "claude" }],
      activeTabId: "t",
    });
    const checking = (paths: string[]) => act(() => { useAppStore.setState({ piRouteChecking: paths }); });
    const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

    it("用 Pi 開啟：問路超過 0.5 秒時專案列轉圈，問路回來就消失", async () => {
      let resolveRoute!: (r: sidecar.PiRoute) => void;
      vi.mocked(sidecar.fetchPiRoute).mockReturnValueOnce(new Promise((r) => { resolveRoute = r; }));
      const { container } = renderSidebar(false);
      fireEvent.contextMenu(screen.getByText("fledge"));
      fireEvent.click(screen.getByText(enSidebar.menu.openPiWindow));
      wait(500);
      expect(row().querySelector(".sidebar-pi-checking")).not.toBeNull();
      await act(async () => { resolveRoute({ route: "normal" }); });
      wait(500);   // 分頁建好後專案搬到「開啟中」、列重新掛載、計時歸零：再等一次，問路中的記號沒拿掉就會在這裡轉起來
      expect(container.querySelector(".sidebar-pi-checking")).toBeNull();
    });

    it("開著分頁的專案問路不到 0.5 秒：綠點不動、沒有轉圈", () => {
      withOpenTab();
      renderSidebar(false);
      checking(["/w/fledge"]);
      wait(499);
      expect(row().querySelector(".sidebar-pi-checking")).toBeNull();
      expect(row().querySelector(".sidebar-live")).not.toBeNull();
    });

    it("開著分頁的專案問路滿 0.5 秒：轉圈取代綠點；問路結束就收掉轉圈", () => {
      withOpenTab();
      renderSidebar(false);
      checking(["/w/fledge"]);
      wait(500);
      expect(row().querySelector(".sidebar-pi-checking")).not.toBeNull();
      expect(row().querySelector(".sidebar-live")).toBeNull();
      checking([]);
      expect(row().querySelector(".sidebar-pi-checking")).toBeNull();
    });

    it("問路結束後再問一次：重新等 0.5 秒才轉圈", () => {
      withOpenTab();
      renderSidebar(false);
      checking(["/w/fledge"]);
      wait(500);
      checking([]);
      checking(["/w/fledge"]);
      wait(100);
      expect(row().querySelector(".sidebar-pi-checking")).toBeNull();
    });
  });
});

describe("調度分頁不算專案開著", () => {
  const project: Project = { name: "fledge", path: "/w/fledge", account: "work", source: "root", root: "/w", recent: 1_700_000_000 };
  const row = () => screen.getAllByText("fledge").map((el) => el.closest(".sidebar-item")).find(Boolean)!;
  const marks = () => [row().querySelector(".sidebar-live") !== null, row().classList.contains("is-active")];
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("這條測試不連網路"); }));
    vi.mocked(sidecar.createSession).mockReset().mockResolvedValue("s-new");
    useAppStore.setState({
      port: 1234, tabs: [], activeTabId: null, projects: [project],
      config: { version: 1, roots: [], accounts: { work: { config_dir: "~/.claude", label: "工作" } },
                manual_projects: [], project_overrides: {}, ui: { theme: "dark" } },
    });
    useAppStore.getState().attachSession({
      sessionId: "s-w", projectPath: "/w/fledge", account: "work", title: "改登入頁",
      role: "worker", runId: "r1", ws: "w1", reattach: false, activate: true,
    });
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it("有調度分頁時，從側欄開同專案會另開一般分頁；側欄綠點不亮", async () => {
    renderSidebar(false);
    expect(marks()).toEqual([false, false]);
    fireEvent.click(row());
    await waitFor(() => expect(useAppStore.getState().tabs.map((t) => t.sessionId)).toEqual(["s-w", "s-new"]));
    expect(marks()).toEqual([true, true]);                     // 一般分頁照舊亮
    act(() => useAppStore.getState().setActive(useAppStore.getState().tabs[0].id));
    expect(marks()).toEqual([true, false]);                    // 切到調度分頁：專案那一列不算選取
  });
});

describe("Sidebar 的調度入口", () => {
  const item = (id: string, over: Partial<LaunchItem> = {}): LaunchItem => ({
    kind: "proposal", run_id: "r", id, title: id, mtime: null, state: "pending", blocked: null,
    maybe_processed: false, fingerprint: "f", snapshot: null, result: null, ...over,
  });
  const folder = (items: LaunchItem[]) => ({ status: "ok" as const, truncated: false, skipped: 0, items });
  const data = (enabled: boolean, inbox: LaunchItem[] = [], proposals: LaunchItem[] = []): DispatchState => ({
    enabled, boot_id: "b1", config_readable: true, limits: { per_run: 3, total: 6 }, total_active: 0,
    inbox: folder(inbox),
    runs: proposals.length === 0 ? [] : [{
      run_id: "r1", active: true, ended_reason: null,
      dispatcher: { session_id: "s", alive: true, title: "", project_path: "/p/demo", account: "work" },
      proposals: folder(proposals), workers: [],
    }],
  });
  const config = (dispatcher?: string) => ({
    version: 1, roots: [], accounts: { work: { config_dir: "~/.claude", label: "Work" } },
    manual_projects: [], project_overrides: {}, ui: { theme: "dark" },
    ...(dispatcher === undefined ? {} : { dispatcher_project: dispatcher }),
  });
  const entry = () => screen.queryByRole("button", { name: new RegExp(`^${enDispatch.entry}`) });
  const badge = () => document.querySelector(".dispatch-badge")?.textContent ?? null;

  beforeEach(async () => {
    await i18n.changeLanguage("en");
    useAppStore.setState({ port: 1234, projects: [], tabs: [], activeTabId: null, config: config() });
    useDispatchStore.setState({ data: null, sent: null, failures: 0, localEnded: [] });
  });
  afterEach(() => { cleanup(); useDispatchStore.setState({ data: null }); });

  describe.each([["展開", false], ["收合", true]])("%s", (_name, collapsed) => {
    it("沒設定時兩種側欄版面都沒有調度按鈕；已設定、或 data.enabled 為 true 時都有，並顯示待同意的合計（含 inbox，不含較早的請求）", () => {
      renderSidebar(collapsed);
      expect(entry()).toBeNull();
      act(() => { useDispatchStore.setState({ data: data(false) }); });
      expect(entry()).toBeNull();
      act(() => { useAppStore.setState({ config: config("") }); });
      expect(entry()).toBeNull();

      act(() => { useAppStore.setState({ config: config("/p/dispatch") }); });
      expect(entry()).not.toBeNull();
      expect(badge()).toBeNull();                      // 0 件不畫數字

      act(() => {
        useAppStore.setState({ config: config() });
        useDispatchStore.setState({ data: data(true,
          [item("i1", { kind: "inbox" }), item("i2", { kind: "inbox", maybe_processed: true })],
          [item("p1"), item("p2")]) });
      });
      expect(entry()).not.toBeNull();
      expect(badge()).toBe("3");
      act(() => { useDispatchStore.setState({ localEnded: ["r1"] }); });
      expect(badge()).toBe("1");
    });

    it("點下去開出調度面板", () => {
      useAppStore.setState({ config: config("/p/dispatch") });
      renderSidebar(collapsed);
      const button = entry();
      expect(button).not.toBeNull();
      expect(button!.querySelector(".lucide-workflow")).not.toBeNull();
      fireEvent.click(button!);
      expect(useAppStore.getState().tabs.filter((t) => t.kind === "dispatch")).toHaveLength(1);
      expect(screen.queryByTestId("dispatch-panel")).not.toBeNull();
    });
  });
});
