// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { DndContext } from "@dnd-kit/core";
import i18n from "../i18n";
import enApp from "../locales/en/app.json";
import enDispatch from "../locales/en/dispatch.json";
import zhDispatch from "../locales/zh-TW/dispatch.json";
import enVault from "../locales/en/vault.json";
import { useDispatchPoller } from "../lib/dispatchPoll";
import { useAppStore, type Tab } from "../store/useAppStore";
import { useDispatchStore } from "../store/useDispatchStore";
import { Workspace } from "./Workspace";

// xterm 進 jsdom 會炸（canvas/WebGL）；本檔只驗 kind 分派與傳給終端機的 props，終端機換成可辨識的替身
const mounts = vi.hoisted(() => ({ n: 0, props: null as { dispatch?: { reattached: boolean } } | null }));
vi.mock("./Terminal", async () => {
  const { useEffect } = await vi.importActual<typeof import("react")>("react");
  return {
    Terminal: (props: { zoomable?: boolean; isVault?: boolean; isEnded?: boolean; dispatch?: { reattached: boolean } }) => {
      const { zoomable, isVault, isEnded } = props;
      mounts.props = props;
      useEffect(() => { mounts.n += 1; }, []);   // 掛載次數：Task 8 驗「狀態變了不重掛」
      return <div data-testid="terminal" data-zoomable={String(zoomable === true)}
        data-vault={String(!!isVault)} data-ended={String(!!isEnded)} />;
    },
  };
});
vi.mock("../lib/sidecar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/sidecar")>()),
  fetchTasksOverview: () => Promise.resolve({ projects: [], permission_error: false }),
}));

// 接線測試（design §9.1）：Tasks.tsx 的 render 測試直接 render 元件、不經過 Workspace 的
// 分派點——漏掉 kind === "tasks" 那個分支時，tab 會掉進終端機的失敗分支而測試仍全綠。
describe("Workspace 的 kind 分派", () => {
  beforeEach(() => {
    useAppStore.setState({ port: 1234, projects: [], tabs: [], activeTabId: null, config: null });
  });
  afterEach(cleanup); // vitest 未開 globals → testing-library 不會自動 cleanup

  it("kind: tasks 的 tab 渲染待辦面板，不是掉進終端機分支", () => {
    useAppStore.getState().openTasks();
    render(
      <DndContext>
        <Workspace />
      </DndContext>,
    );
    expect(screen.getByTestId("tasks-panel")).toBeTruthy();
    expect(screen.queryByTestId("terminal")).toBeNull();
  });

  // spec S4：面板外圍的 4px 只拿掉左邊（側欄卡片到面板之間只留 .ws-main 的 5px 縫）。
  // 待辦、記憶、觀測共用這同一個分頁容器（Workspace.tsx 同一段 JSX），驗待辦分頁就涵蓋三種；
  // 終端機的外層是 left: 12 的絕對定位，不吃這層 padding
  it("面板分頁的容器左邊留白 0、其他三邊 4px", () => {
    useAppStore.getState().openTasks();
    render(
      <DndContext>
        <Workspace />
      </DndContext>,
    );
    const wrap = screen.getByTestId("tasks-panel").parentElement as HTMLElement;
    expect(wrap.style.paddingLeft).toBe("0px");
    expect([wrap.style.paddingTop, wrap.style.paddingRight, wrap.style.paddingBottom]).toEqual(["4px", "4px", "4px"]);
  });
});

// 找不到 agent 的 binary（後端 400 agent_not_found）要顯示可讀文案，不是「開啟失敗：SessionError: createSession failed: 400」
// （Pi spec §5.7／§6.2 #21）；沒有對應判別碼的錯誤維持原文
describe("Workspace 的 session 建立失敗", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    useAppStore.setState({
      port: 1234, projects: [], activeTabId: "e1", config: null,
      tabs: [
        { id: "e1", projectPath: "/p", account: "work", title: "fledge", sessionId: null, status: "error", kind: "claude",
          agent: "pi", error: "SessionError: createSession failed: 400", errorCode: "agent_not_found" },
        { id: "e2", projectPath: "/p", account: "work", title: "fledge", sessionId: null, status: "error", kind: "claude",
          error: "SessionError: createSession failed: 500" },
      ],
    });
  });
  afterEach(cleanup);

  it("agent_not_found → 帶 agent 名的 i18n 文案；其他錯誤 → 原文", () => {
    render(
      <DndContext>
        <Workspace />
      </DndContext>,
    );
    // 用 queryByText＋expect：getByText 找不到時丟的是 TestingLibraryElementError，驗紅工具只認斷言失敗
    expect(screen.queryByText(enApp.errors.agent_not_found.replace("{{agent}}", "pi"))).not.toBeNull();
    expect(screen.queryByText("開啟失敗：SessionError: createSession failed: 500")).not.toBeNull();
    expect(screen.queryByText(/failed: 400/)).toBeNull();
  });
});

// 字級（票 50，spec §4.3）：工作區的終端機跟著 Cmd+= / Cmd+- / Cmd+0 變；設置卡不跟（CardTerminal.test.tsx）
describe("Workspace 的終端機", () => {
  beforeEach(() => {
    // projectPath 留空：不畫右下的「相關」浮窗（它一掛上就打 sidecar），本檔不驗它
    useAppStore.setState({
      port: 1234, projects: [], activeTabId: "t1", config: null,
      tabs: [{ id: "t1", projectPath: "", account: "work", title: "fledge", sessionId: "s1", status: "ready", kind: "terminal" }],
    });
  });
  afterEach(cleanup);

  it("傳 zoomable 給 Terminal", () => {
    render(
      <DndContext>
        <Workspace />
      </DndContext>,
    );
    expect(screen.getByTestId("terminal").dataset.zoomable).toBe("true");
  });
});

describe("保險室分頁把 isVault 傳給終端機（計劃審查第 4 條）", () => {
  const piTab = (vault: boolean): Tab => ({ id: "v", projectPath: "", account: "work", title: "fledge", sessionId: "s1",
    status: "ready", kind: "claude", agent: "pi", ...(vault ? { vault: { sessionId: "s-1", workspace: "proj-a" } } : {}) });
  afterEach(cleanup);
  it("分頁活著（ready）時就傳：保險室是 true、普通 Pi 是 false", () => {
    useAppStore.setState({ port: 1234, projects: [], config: null, activeTabId: "v", tabs: [piTab(true)] });
    const ui = render(<DndContext><Workspace /></DndContext>);
    expect(screen.getByTestId("terminal").dataset.vault).toBe("true");
    ui.unmount();
    useAppStore.setState({ tabs: [piTab(false)] });
    render(<DndContext><Workspace /></DndContext>);
    expect(screen.getByTestId("terminal").dataset.vault).toBe("false");
  });
});

describe("保險室分頁的保留畫面與錯誤文案", () => {
  const vaultTab = (status: Tab["status"], sessionId: string | null = "s1"): Tab => ({ id: "v", projectPath: "", account: "work",
    title: "fledge", sessionId, status, kind: "claude", agent: "pi", vault: { sessionId: "s-1", workspace: "proj-a" } });
  beforeEach(async () => { await i18n.changeLanguage("en"); mounts.n = 0; });
  afterEach(cleanup);

  it("ready→ended：Terminal 不重掛、轉成停止輸入，下面出現結束列與重啟", () => {
    useAppStore.setState({ port: 1234, projects: [], config: null, activeTabId: "v", tabs: [vaultTab("ready")] });
    render(<DndContext><Workspace /></DndContext>);
    act(() => useAppStore.getState().setTabStatus("v", "ended"));
    expect(mounts.n).toBe(1);
    expect(screen.getByTestId("terminal").dataset.ended).toBe("true");
    expect(screen.getByTestId("terminal").dataset.vault).toBe("true");
    expect(screen.queryByText(enVault.ended.hint)).not.toBeNull();
    expect(screen.queryByText(enVault.ended.restart)).not.toBeNull();
  });

  // 結束列不能蓋住留著的最後畫面：它和終端機那一格是同一層的前後兄弟，不在終端機那格裡面。
  // jsdom 不算版面，這裡驗結構；格子與結束列的 CSS 由 shell.style.test.ts 驗
  it("結束列排在終端機那一格的後面（同一層），終端機那一格從 ready 起就在", () => {
    useAppStore.setState({ port: 1234, projects: [], config: null, activeTabId: "v", tabs: [vaultTab("ready")] });
    render(<DndContext><Workspace /></DndContext>);
    const slot = screen.getByTestId("terminal").parentElement as HTMLElement;
    expect(slot.className).toBe("ws-term-slot");
    expect(screen.queryByText(enVault.ended.hint)).toBeNull();
    const column = slot.parentElement as HTMLElement;
    expect([column.style.display, column.style.flexDirection]).toEqual(["flex", "column"]);
    act(() => useAppStore.getState().setTabStatus("v", "ended"));
    expect(screen.getByTestId("terminal").parentElement).toBe(slot);
    const bar = screen.queryByText(enVault.ended.hint)?.parentElement as HTMLElement;
    expect(slot.contains(bar)).toBe(false);
    expect(slot.nextElementSibling).toBe(bar);
  });

  it("普通 Pi 分頁結束、或保險室分頁沒有 sessionId（sidecar 重啟）：照舊的結束畫面", () => {
    useAppStore.setState({ port: 1234, projects: [], config: null, activeTabId: "v", tabs: [vaultTab("ended", null)] });
    const ui = render(<DndContext><Workspace /></DndContext>);
    expect(screen.queryByTestId("terminal")).toBeNull();
    expect(screen.queryByText("Session 已結束")).not.toBeNull();
    // 普通 Pi 分頁（沒有 vault）即使還有 sessionId，結束後也走照舊的結束畫面
    ui.unmount();
    const { vault: _vault, ...plain } = vaultTab("ended", "s1");
    useAppStore.setState({ tabs: [plain] });
    render(<DndContext><Workspace /></DndContext>);
    expect(screen.queryByTestId("terminal")).toBeNull();
    expect(screen.queryByText("Session 已結束")).not.toBeNull();
  });

  it("五個判別碼各自映射成文案", () => {
    const codes = ["config_unreadable", "vault_config_invalid", "mode_unknown", "workspace_unset", "pi_route_changed"] as const;
    useAppStore.setState({ port: 1234, projects: [], config: null, activeTabId: null, tabs: codes.map((c, i) => ({
      id: `e${i}`, projectPath: "/p", account: "work", title: "f", sessionId: null, status: "error" as const,
      kind: "claude" as const, agent: "pi" as const, error: "SessionError: createSession failed: 400", errorCode: c })) });
    render(<DndContext><Workspace /></DndContext>);
    for (const c of codes) expect(screen.queryByText(enVault.errors[c])).not.toBeNull();
  });
});

describe("調度分頁", () => {
  const app = () => useAppStore.getState();
  const attach = (role: "dispatcher" | "worker" = "worker") => app().attachSession({
    sessionId: "s1", projectPath: "", account: "work", title: "改登入頁",
    role, runId: "r1", ws: role === "worker" ? "w1" : null, reattach: false, activate: true,
  });
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    mounts.n = 0;
    mounts.props = null;
    useAppStore.setState({ port: 1234, projects: [], config: null, activeTabId: null, tabs: [], backendStatus: "up" });
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it("同一個 session 的分頁是 ended 時，attachSession 讓 Terminal 重新掛上，分頁數不變", () => {
    const id = attach();
    render(<DndContext><Workspace /></DndContext>);
    expect([mounts.n, mounts.props?.dispatch?.reattached]).toEqual([1, false]);
    act(() => app().setTabStatus(id, "ended"));
    expect(screen.queryByTestId("terminal")).toBeNull();
    act(() => { attach(); });
    expect(screen.queryByTestId("terminal")).not.toBeNull();
    expect([mounts.n, mounts.props?.dispatch?.reattached]).toEqual([2, true]);
    expect(app().tabs.map((t) => t.id)).toEqual([id]);
  });

  it("調度分頁結束時沒有重啟按鈕，有說明；dispatch 命名空間取得到翻譯", async () => {
    const id = attach();
    app().setTabStatus(id, "ended");
    render(<DndContext><Workspace /></DndContext>);
    expect(screen.queryByText("重啟")).toBeNull();
    expect(screen.queryByRole("button", { name: "重啟" })).toBeNull();
    expect(screen.queryByText("Session 已結束")).toBeNull();
    expect(screen.queryByText(enDispatch.ended.hint)).not.toBeNull();
    await act(async () => { await i18n.changeLanguage("zh-TW"); });
    expect(screen.queryByText(zhDispatch.ended.hint)).not.toBeNull();
  });

  it("一般分頁不帶 dispatch；結束畫面照舊有重啟", () => {
    const plain: Tab = { id: "a", projectPath: "", account: "work", title: "fledge", sessionId: "s1", status: "ready", kind: "claude" };
    useAppStore.setState({ tabs: [plain], activeTabId: "a" });
    render(<DndContext><Workspace /></DndContext>);
    expect(mounts.props).not.toBeNull();
    expect(mounts.props?.dispatch).toBeUndefined();
    act(() => app().setTabStatus("a", "ended"));
    expect(screen.queryByText("Session 已結束")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "重啟" })).not.toBeNull();
    expect(screen.queryByText(enDispatch.ended.hint)).toBeNull();
  });

  // 從分頁關閉到 sidecar 收到結束，整條接起來：輪詢掛載時登記，關分頁時同步轉告
  it("關閉總調度分頁：fetch 還沒回來時 isRunOperable 已經是 false，而且沒有呼叫 closeSession", async () => {
    vi.useFakeTimers();
    try {
      const sent: string[] = [];
      vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
        sent.push(`${init?.method} ${url.replace("http://127.0.0.1:1234", "")}`);
        if (!url.includes("/api/dispatch/state")) return new Promise(() => {});       // 結束的請求一直沒回來
        return Promise.resolve({ ok: true, status: 200, json: async () => ({
          enabled: true, boot_id: "b1", config_readable: true, limits: { per_run: 3, total: 6 },
          runs: [{ run_id: "r1", active: true, dispatcher: { session_id: "s1", alive: true, title: "" }, workers: [], proposals: { status: "ok", items: [] } }],
          inbox: { status: "ok", items: [] } }) });
      }));
      const isOperable = () => useDispatchStore.getState().isRunOperable("r1");
      const App = () => { useDispatchPoller(); return <DndContext><Workspace /></DndContext>; };
      const id = attach("dispatcher");
      act(() => useAppStore.setState({ startup: "ready" }));                          // 啟動完成才開始輪詢
      render(<App />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(isOperable()).toBe(true);
      act(() => { void app().closeTab(id); });
      expect(isOperable()).toBe(false);
      expect(app().tabs).toEqual([]);
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(sent.filter((r) => !r.includes("/state"))).toEqual(["POST /api/dispatch/runs/r1/end"]);
      expect(isOperable()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
