// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, act, waitFor } from "@testing-library/react";
import { Profiler } from "react";
import i18n from "./i18n";
import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "./store/useAppStore";
import type { BootstrapResult, Tab } from "./store/useAppStore";
import type { Project } from "./lib/sidecar";
import appEn from "./locales/en/app.json";
import dispatchEn from "./locales/en/dispatch.json";
import type { DispatchState } from "./lib/dispatchApi";
import { useDispatchStore } from "./store/useDispatchStore";
import { NAMES, nameParts } from "./testing/dispatcherNames";
import { registerTerminal, unregisterTerminal } from "./lib/terminalRegistry";
import { applyTermFontAction, getTermFontSize } from "./lib/termFontSize";

// App 掛了一整棵樹（xterm、dnd-kit、Tauri plugin…）——這裡只驗啟動接線，
// 把重量級子樹換成空殼，讓測試聚焦在 App 自己的邏輯。
vi.mock("./components/Sidebar", () => ({
  Sidebar: ({ onOpenSettings, onSetVaultWorkspace }: {
    onOpenSettings: () => void; onSetVaultWorkspace?: (p: Project) => void;
  }) => (
    <>
      <button data-testid="sidebar-settings" onClick={onOpenSettings} />
      {/* 右鍵「設定保險室工作區…」：真的側欄要開關打開才有這一項，這裡直接露出來 */}
      <button data-testid="sidebar-vault-ws" onClick={() => onSetVaultWorkspace?.(
        { name: "demo", path: "/p/demo", account: "work", source: "root", root: "/p", recent: null })} />
    </>
  ),
}));
vi.mock("./components/Workspace", () => ({ Workspace: () => <div /> }));
vi.mock("./components/Settings", () => ({
  // 精靈從設定頁開的兩個入口（重跑引導、繼續移機）各露出一顆按鈕
  Settings: ({ onRerunOnboarding, onResumeMigration }: {
    onRerunOnboarding: () => void;
    onResumeMigration: (resume: { sourceRoot: string; mapping: { old: string; new: string }[] }) => void;
  }) => (
    <div data-testid="settings">
      <button data-testid="settings-rerun" onClick={onRerunOnboarding} />
      <button data-testid="settings-resume" onClick={() => onResumeMigration({ sourceRoot: "/d", mapping: [] })} />
    </div>
  ),
}));
vi.mock("./components/ProjectPicker", () => ({ ProjectPicker: () => <div /> }));
vi.mock("./components/VaultWorkspaceDialog", () => ({
  VaultWorkspaceDialog: ({ project, onClose }: { project: Project; onClose: () => void }) => (
    <div data-testid="vault-ws-dialog" data-project={project.name}>
      <button data-testid="vault-ws-dialog-close" onClick={onClose} />
    </div>
  ),
}));
vi.mock("./components/Onboarding", () => ({
  // 有沒有收到 onDismiss＝畫不畫 ×（× 本身的行為在 Onboarding.test.tsx）；
  // onboarding-done 代表完成頁的「進入 Fledge」；data-resume 露出收到的續作來源（沒收到＝空字串）
  Onboarding: ({ onClose, onDismiss, resume }: {
    onClose: () => void; onDismiss?: () => void; resume?: { sourceRoot: string };
  }) => (
    <div data-testid="onboarding" data-resume={resume?.sourceRoot ?? ""}>
      <button data-testid="onboarding-done" onClick={onClose} />
      {onDismiss && <button data-testid="onboarding-dismiss" onClick={onDismiss} />}
    </div>
  ),
}));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: () => Promise.reject(new Error("no tauri")) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import App from "./App";

/** 讓 bootstrap 由測試控制：回傳指定結果並把 startup 推到對應狀態。 */
function stubBootstrap(result: BootstrapResult | null) {
  return vi.fn(async () => {
    useAppStore.setState(
      result ? { startup: "ready" } : { startup: "failed", startupError: "boom" },
    );
    return result;
  });
}

/** 有 live session 的 claude 分頁：關掉它要先確認（isLiveClaudeTab 成立），可以讓關閉確認框畫出來。 */
const liveTab = (title: string): Tab => ({
  id: "tab-1", projectPath: "/p/demo", account: "work", title,
  sessionId: "s-1", status: "ready", kind: "claude",
});

/** 等 Splash 走完最短顯示 + 淡出後卸載。 */
async function settleSplash() {
  await act(async () => {
    vi.advanceTimersByTime(2000 + 320 + 50);
  });
}

// 掛上整個 App 就會跟著輪詢調度狀態。這個檔不碰網路：調度的請求給假回應，其他網址記下來讓測試失敗
// （只丟例外不夠，呼叫端會接住、測試照過）
let unstubbedUrls: string[] = [];

async function fakeFetch(url: string): Promise<Response> {
  if (url.startsWith("http://127.0.0.1:1234/api/dispatch/state?")) {
    return { ok: true, status: 200, json: async () => ({
      enabled: false, boot_id: "test", config_readable: true, limits: { per_run: 3, total: 6 }, total_active: 0,
      inbox: { status: "absent", truncated: false, skipped: 0, items: [] }, runs: [],
    }) } as Response;
  }
  unstubbedUrls.push(url);
  throw new TypeError(`測試沒有換掉這個請求：${url}`);
}

// 掛在檔案層級、整檔不拆掉：每個 describe 都會掛 App，卸載後才冒出來的請求也不能連出去。
// 這裡的 afterEach 排在各 describe 的 cleanup 之後
vi.stubGlobal("fetch", fakeFetch);

beforeEach(() => {
  unstubbedUrls = [];
});

afterEach(() => {
  expect(unstubbedUrls, "有沒被換掉的 fetch").toEqual([]);
});

describe("App 啟動接線", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await i18n.changeLanguage("zh-TW");
    useAppStore.setState({ startup: "running", startupError: null, port: 1234, tabs: [], config: null });
  });
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.restoreAllMocks();
  });

  it("啟動成功且非首次時，Splash 淡出後不開 onboarding", async () => {
    const bootstrap = stubBootstrap({ firstRun: false, projectsError: null });
    useAppStore.setState({ bootstrap });
    const { queryByTestId } = render(<App />);
    await settleSplash();
    expect(queryByTestId("splash")).toBeNull();
    expect(queryByTestId("onboarding")).toBeNull();
  });

  it("firstRun 時開啟 onboarding", async () => {
    useAppStore.setState({ bootstrap: stubBootstrap({ firstRun: true, projectsError: null }) });
    const { queryByTestId } = render(<App />);
    await settleSplash();
    await waitFor(() => expect(queryByTestId("onboarding")).not.toBeNull());
  });

  it("projectsError 有值時顯示 banner，沒值時不顯示", async () => {
    useAppStore.setState({
      bootstrap: stubBootstrap({ firstRun: false, projectsError: "scan boom" }),
    });
    const { queryByText } = render(<App />);
    await settleSplash();
    expect(queryByText(i18n.t("app:banners.projects_failed"))).not.toBeNull();
  });

  // R3：重試若直接呼叫 bootstrap 就會繞過 runStartup，firstRun 與 projectsError 都沒人承接
  it("Splash 重試走 runStartup：重試成功且 firstRun 時仍會開 onboarding", async () => {
    const bootstrap = vi
      .fn<(opts?: { restart?: boolean }) => Promise<BootstrapResult | null>>()
      .mockImplementationOnce(async () => {
        useAppStore.setState({ startup: "failed", startupError: "spawn boom" });
        return null;
      })
      .mockImplementationOnce(async () => {
        useAppStore.setState({ startup: "ready" });
        return { firstRun: true, projectsError: null };
      });
    useAppStore.setState({ bootstrap });

    const { getByRole, queryByTestId } = render(<App />);
    await waitFor(() => getByRole("button", { name: i18n.t("splash:actions.retry") }));

    await act(async () => {
      getByRole("button", { name: i18n.t("splash:actions.retry") }).click();
    });
    await settleSplash();

    expect(bootstrap).toHaveBeenLastCalledWith({ restart: true });
    await waitFor(() => expect(queryByTestId("onboarding")).not.toBeNull());
  });

  it("Splash 重試走 runStartup：重試時 loadProjects 失敗仍顯示 banner", async () => {
    const bootstrap = vi
      .fn<(opts?: { restart?: boolean }) => Promise<BootstrapResult | null>>()
      .mockImplementationOnce(async () => {
        useAppStore.setState({ startup: "failed", startupError: "boom" });
        return null;
      })
      .mockImplementationOnce(async () => {
        useAppStore.setState({ startup: "ready" });
        return { firstRun: false, projectsError: "scan boom" };
      });
    useAppStore.setState({ bootstrap });

    const { getByRole, queryByText } = render(<App />);
    await waitFor(() => getByRole("button", { name: i18n.t("splash:actions.retry") }));
    await act(async () => {
      getByRole("button", { name: i18n.t("splash:actions.retry") }).click();
    });
    await settleSplash();

    expect(queryByText(i18n.t("app:banners.projects_failed"))).not.toBeNull();
  });

  // Codex 實作審查：.app-banner 只給 left/right，anchor 由 variant 提供；
  // 兩條底部 warning 若各自 fixed 會疊在同一位置互相遮蔽，蓋掉「重新掃描」按鈕
  it("專案失敗與權限兩條 banner 同時出現時，都在底部堆疊容器內", async () => {
    useAppStore.setState({
      bootstrap: stubBootstrap({ firstRun: false, projectsError: "scan boom" }),
      permissionError: true,
    });
    const { container } = render(<App />);
    await settleSplash();

    const stack = container.querySelector(".app-banner-stack--bottom");
    expect(stack).not.toBeNull();
    expect(stack!.querySelectorAll(".app-banner").length).toBe(2);
  });

  // R1：gate 放在 preventDefault 之前的話，Splash 期間 Cmd+W 會落回 Tauri 預設直接關掉 app
  it("Splash 期間 Cmd+W／Cmd+R 被 preventDefault 且不觸發 action", async () => {
    const loadProjects = vi.fn();
    useAppStore.setState({
      bootstrap: vi.fn(async () => new Promise<BootstrapResult | null>(() => {})), // 永遠 running
      loadProjects,
      requestCloseTab: vi.fn(),
    });
    render(<App />);

    for (const key of ["w", "r"]) {
      const e = new KeyboardEvent("keydown", { key, metaKey: true, cancelable: true, bubbles: true });
      act(() => { window.dispatchEvent(e); });
      expect(e.defaultPrevented).toBe(true);
    }
    expect(loadProjects).not.toHaveBeenCalled();
    expect(useAppStore.getState().requestCloseTab).not.toHaveBeenCalled();
  });

  // 票 12（Codex 查證）：Splash 擋住了滑鼠與 meta 快捷鍵，卻沒擋鍵盤焦點——用 Tab 摸到底下
  // 看不見的齒輪，就能在 config 還沒載入時開設定頁、再從「重跑引導」進精靈
  it("Splash 期間底下的主畫面是 inert，Splash 自己的重試鈕不是", async () => {
    useAppStore.setState({ bootstrap: stubBootstrap(null) }); // 啟動失敗，停在 Splash 的錯誤頁
    const { getByRole, getByTestId } = render(<App />);
    const retry = await waitFor(() => getByRole("button", { name: i18n.t("splash:actions.retry") }));

    expect(getByTestId("sidebar-settings").closest("[inert]")).not.toBeNull();
    expect(retry.closest("[inert]")).toBeNull();
  });

  it("Splash 結束後主畫面解除 inert", async () => {
    useAppStore.setState({ bootstrap: stubBootstrap({ firstRun: false, projectsError: null }) });
    const { getByTestId, queryByTestId } = render(<App />);
    await settleSplash();

    expect(queryByTestId("splash")).toBeNull();
    expect(getByTestId("sidebar-settings").closest("[inert]")).toBeNull();
  });
});

// 票 33：殼層的橫幅、Cmd+R 提示與關閉 session 確認框原本寫死中文，英文介面也顯示中文。
describe("App 殼層文字走 i18n", () => {
  const CJK = /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/;
  const cmdR = () => new KeyboardEvent("keydown", { key: "r", metaKey: true, cancelable: true, bubbles: true });

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // 本檔各案例之間 store 不會自動歸零（上一組會把 permissionError、loadProjects 留下來），這裡全部重設
    useAppStore.setState({
      startup: "running", startupError: null, port: 1234, config: null, tabs: [],
      backendStatus: "up", claudeFound: true, permissionError: false, pendingCloseTabId: null,
      bootstrap: stubBootstrap({ firstRun: false, projectsError: null }),
      loadProjects: vi.fn(async () => {}),
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.mocked(invoke).mockReset();
  });

  it("英文介面：三條橫幅與關閉確認框都是英文，畫面上沒有任何中文", async () => {
    await i18n.changeLanguage("en");
    useAppStore.setState({
      backendStatus: "down", claudeFound: false, permissionError: true,
      tabs: [liveTab("demo")], pendingCloseTabId: "tab-1",
    });
    const ui = render(<App />);
    await settleSplash();

    for (const text of [
      appEn.banners.backend_down, appEn.banners.restart, appEn.banners.claude_missing,
      appEn.banners.install_guide, appEn.banners.permission_denied,
      appEn.close_confirm.title, appEn.close_confirm.cancel, appEn.close_confirm.confirm,
    ]) {
      expect(ui.getByText(text)).toBeTruthy();
    }
    expect(ui.container.querySelector("#close-confirm-desc code")?.textContent).toBe("/resume");
    expect(ui.container.textContent).not.toMatch(CJK);
  });

  it("英文介面：按下重啟後，橫幅與按鈕都顯示英文的重啟中", async () => {
    await i18n.changeLanguage("en");
    vi.mocked(invoke).mockReturnValue(new Promise(() => {})); // restart_sidecar 一直沒回來，停在重啟中
    useAppStore.setState({ backendStatus: "down" });
    const ui = render(<App />);
    await settleSplash();

    await act(async () => { ui.getByText(appEn.banners.restart).click(); });

    expect(ui.getByText(appEn.banners.backend_restarting)).toBeTruthy();
    expect(ui.getByText(appEn.banners.restarting)).toBeTruthy();
    expect(ui.container.textContent).not.toMatch(CJK);
  });

  it("英文介面：Cmd+R 重新掃描的提示是英文", async () => {
    await i18n.changeLanguage("en");
    const ui = render(<App />);
    await settleSplash();

    act(() => { window.dispatchEvent(cmdR()); });

    expect(ui.getByText(appEn.toast.rescanned)).toBeTruthy();
  });

  // 中文是從程式碼原封不動搬進 catalog 的——這裡釘住原文，搬移時改到任何一個字都會紅
  it("中文介面：所有文字與搬進 catalog 前一字不差", async () => {
    await i18n.changeLanguage("zh-TW");
    useAppStore.setState({
      backendStatus: "down", claudeFound: false, permissionError: true,
      tabs: [liveTab("demo")], pendingCloseTabId: "tab-1",
    });
    const ui = render(<App />);
    await settleSplash();

    for (const text of [
      "後端斷線（sidecar 無回應）", "重啟 sidecar", "找不到 Claude Code（claude）。請先安裝。", "安裝說明",
      "無法讀取部分資料夾。請到「系統設定 → 隱私權與安全性 → 檔案與資料夾／App 管理」允許 Fledge。",
      "關閉這個 session？", "取消", "關閉 session",
    ]) {
      expect(ui.getByText(text)).toBeTruthy();
    }
    expect(ui.container.querySelector("#close-confirm-desc")?.textContent).toBe(
      "「demo」的 session 尚未結束。若 AI 仍在處理或等待回覆，關閉會中斷正在執行的程序、目前進度不會保留；" +
      "若只是階段性停止（回覆結束／等待輸入），關閉後仍可用 /resume 恢復對話。確定要關閉嗎？",
    );
    expect(ui.container.querySelector("#close-confirm-desc code")?.textContent).toBe("/resume");
  });

  it("中文介面：重啟中與 Cmd+R 提示的文字與原本相同", async () => {
    await i18n.changeLanguage("zh-TW");
    vi.mocked(invoke).mockReturnValue(new Promise(() => {}));
    useAppStore.setState({ backendStatus: "down" });
    const ui = render(<App />);
    await settleSplash();

    await act(async () => { ui.getByText("重啟 sidecar").click(); });
    expect(ui.getByText("正在重啟 sidecar…")).toBeTruthy();
    expect(ui.getByText("重啟中…")).toBeTruthy();

    act(() => { window.dispatchEvent(cmdR()); });
    expect(ui.getByText("已重新掃描專案")).toBeTruthy();
  });

  // session 名稱是使用者可控的字串，插進帶 <code> 標籤的句子裡時不能被當成標籤解析，也不能被再插值一次
  // （Codex 審查：<Trans> 解析後會對文字節點再跑一次插值，`{{title}}` 會被展開成名稱本身）
  it.each([
    ["標籤字元", "a <code>b</code> & <b>c</b>"],
    ["字面的 entity（抓多還原一次）", "a &amp; &lt;b&gt; &amp;amp;"],
    ["插值語法", "demo {{title}}"],
    ["i18next 的保留參數名", "{{defaultValue}}"],
  ])("session 名稱含%s時照原樣顯示", async (_case, title) => {
    await i18n.changeLanguage("zh-TW");
    useAppStore.setState({ tabs: [liveTab(title)], pendingCloseTabId: "tab-1" });
    const ui = render(<App />);
    await settleSplash();

    const desc = ui.container.querySelector("#close-confirm-desc")!;
    expect(desc.textContent).toContain(`「${title}」`);
    expect(desc.querySelectorAll("code")).toHaveLength(1); // 只有 /resume 那一個
    expect(desc.querySelector("b")).toBeNull();
  });
});

// 精靈從哪裡開，決定有沒有右上角 ×（spec 2026-10-06-onboarding-rerun-exit-design §4.1）：
// 首次啟動刻意要走完；從設定頁開的（重跑引導、繼續移機）可以按 × 回到設定頁。
describe("App：精靈的開啟來源與 ×", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await i18n.changeLanguage("zh-TW");
    // 前面幾組會把 store 留在別的狀態（banner、確認框、bootstrap），這裡全部重設
    useAppStore.setState({
      startup: "running", startupError: null, port: 1234, config: null, tabs: [],
      backendStatus: "up", claudeFound: true, permissionError: false, pendingCloseTabId: null,
      bootstrap: stubBootstrap({ firstRun: false, projectsError: null }),
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  /** 開機畫面走完 → 從側欄開設定頁 */
  async function openSettings(ui: ReturnType<typeof render>) {
    await settleSplash();
    ui.getByTestId("sidebar-settings").click();
    await waitFor(() => expect(ui.queryByTestId("settings")).not.toBeNull());
  }

  it("首次啟動開的精靈沒有 ×", async () => {
    useAppStore.setState({ bootstrap: stubBootstrap({ firstRun: true, projectsError: null }) });
    const ui = render(<App />);
    await settleSplash();
    await waitFor(() => expect(ui.queryByTestId("onboarding")).not.toBeNull());
    expect(ui.queryByTestId("onboarding-dismiss")).toBeNull();
  });

  it("設定頁「重跑引導」開的精靈有 ×；按下去精靈收掉、回到設定頁", async () => {
    const ui = render(<App />);
    await openSettings(ui);

    ui.getByTestId("settings-rerun").click();
    await waitFor(() => expect(ui.queryByTestId("onboarding")).not.toBeNull());
    expect(ui.queryByTestId("settings")).toBeNull();   // 兩個 modal 不疊在一起
    expect(ui.queryByTestId("onboarding-dismiss")).not.toBeNull();

    ui.getByTestId("onboarding-dismiss").click();
    await waitFor(() => expect(ui.queryByTestId("onboarding")).toBeNull());
    expect(ui.queryByTestId("settings")).not.toBeNull();
  });

  // 完成頁的「進入 Fledge」不分來源，一律回主畫面（spec §4.3）——只有 × 才回設定頁
  it("設定頁開的精靈走到完成頁按「進入 Fledge」：回主畫面，不回設定頁", async () => {
    const ui = render(<App />);
    await openSettings(ui);
    ui.getByTestId("settings-rerun").click();
    await waitFor(() => expect(ui.queryByTestId("onboarding")).not.toBeNull());

    ui.getByTestId("onboarding-done").click();
    await waitFor(() => expect(ui.queryByTestId("onboarding")).toBeNull());
    expect(ui.queryByTestId("settings")).toBeNull();
  });

  it("設定頁「繼續移機」開的精靈也有 ×", async () => {
    const ui = render(<App />);
    await openSettings(ui);

    ui.getByTestId("settings-resume").click();
    await waitFor(() => expect(ui.queryByTestId("onboarding")).not.toBeNull());
    expect(ui.queryByTestId("onboarding-dismiss")).not.toBeNull();
  });

  // 票 42：在首次啟動的精靈底下開出設定頁，這時設定頁的兩個入口整個不動作：不關設定頁，首次啟動的精靈不能因此
  // 多出 ×，也不能被塞進續作資料。真機上精靈開著時主畫面是 inert（票 43），鍵盤走不到設定頁，守衛是第二道防線；
  // jsdom 不實作 inert，click() 照樣按得到 inert 底下的按鈕，所以這裡仍能直接驗守衛
  /** 首次啟動開出精靈 → 在精靈底下從側欄開設定頁 */
  async function openSettingsUnderStartupWizard(ui: ReturnType<typeof render>) {
    await settleSplash();
    await waitFor(() => expect(ui.queryByTestId("onboarding")).not.toBeNull());
    ui.getByTestId("sidebar-settings").click();
    await waitFor(() => expect(ui.queryByTestId("settings")).not.toBeNull());
  }

  it("首次啟動的精靈開著時按設定頁「重跑引導」：精靈還在，仍然沒有 ×", async () => {
    useAppStore.setState({ bootstrap: stubBootstrap({ firstRun: true, projectsError: null }) });
    const ui = render(<App />);
    await openSettingsUnderStartupWizard(ui);

    await act(async () => { ui.getByTestId("settings-rerun").click(); });
    expect(ui.queryByTestId("onboarding")).not.toBeNull();
    expect(ui.queryByTestId("onboarding-dismiss")).toBeNull();
    expect(ui.queryByTestId("settings")).not.toBeNull();
  });

  it("首次啟動的精靈開著時按設定頁「繼續移機」：精靈還在，沒有 ×，也沒收到續作資料", async () => {
    useAppStore.setState({ bootstrap: stubBootstrap({ firstRun: true, projectsError: null }) });
    const ui = render(<App />);
    await openSettingsUnderStartupWizard(ui);

    await act(async () => { ui.getByTestId("settings-resume").click(); });
    expect(ui.queryByTestId("onboarding")).not.toBeNull();
    expect(ui.queryByTestId("onboarding-dismiss")).toBeNull();
    expect(ui.getByTestId("onboarding").getAttribute("data-resume")).toBe("");
    expect(ui.queryByTestId("settings")).not.toBeNull();
  });

  // 票 43：精靈蓋住整個畫面、擋得住滑鼠，擋不住鍵盤焦點——Tab 會走到背後看不見的側欄。精靈開著時主畫面 inert，
  // 精靈自己放在 app-root 之外才不會一起被鎖。jsdom 不實作 inert 的行為，這裡驗結構：按鈕有沒有 inert 祖先。
  // 先斷言 Splash 已卸載：Splash 期間主畫面本來就 inert，斷言落在那段期間的話，拿掉精靈的條件也照樣綠
  it("首次啟動的精靈開著時，背後的主畫面是 inert，精靈自己不是", async () => {
    useAppStore.setState({ bootstrap: stubBootstrap({ firstRun: true, projectsError: null }) });
    const ui = render(<App />);
    await settleSplash();
    await waitFor(() => expect(ui.queryByTestId("onboarding")).not.toBeNull());

    expect(ui.queryByTestId("splash")).toBeNull();
    expect(ui.getByTestId("sidebar-settings").closest("[inert]")).not.toBeNull();
    expect(ui.getByTestId("onboarding-done").closest("[inert]")).toBeNull();
  });

  it("設定頁「重跑引導」開的精靈開著時，背後的主畫面是 inert，精靈自己（含 ×）不是", async () => {
    const ui = render(<App />);
    await openSettings(ui);
    ui.getByTestId("settings-rerun").click();
    await waitFor(() => expect(ui.queryByTestId("onboarding")).not.toBeNull());

    expect(ui.queryByTestId("splash")).toBeNull();
    expect(ui.getByTestId("sidebar-settings").closest("[inert]")).not.toBeNull();
    expect(ui.getByTestId("onboarding-dismiss").closest("[inert]")).toBeNull();
  });

  // 精靈收掉之後主畫面要解除 inert：× 回到的設定頁就在主畫面裡
  it("設定頁開的精靈按 × 回到設定頁：設定頁不是 inert", async () => {
    const ui = render(<App />);
    await openSettings(ui);
    ui.getByTestId("settings-rerun").click();
    await waitFor(() => expect(ui.queryByTestId("onboarding")).not.toBeNull());

    ui.getByTestId("onboarding-dismiss").click();
    await waitFor(() => expect(ui.queryByTestId("onboarding")).toBeNull());
    expect(ui.getByTestId("settings-rerun").closest("[inert]")).toBeNull();
  });

  // 首次啟動時精靈在 Splash 卸載前就掛上了：bootstrap 一回傳 firstRun 就開精靈，Splash 還要補滿 2 秒再淡出。
  // 精靈在 app-root 之外，這段期間要靠自己外層的 inert。時鐘固定不走，Splash 的計時器不會觸發，斷言一定落在這段期間
  it("首次啟動、Splash 還在畫面上時，精靈已掛上，也是 inert", async () => {
    vi.useRealTimers();
    vi.useFakeTimers();   // 不用 shouldAdvanceTime
    useAppStore.setState({ bootstrap: stubBootstrap({ firstRun: true, projectsError: null }) });
    const ui = render(<App />);
    await act(async () => {});   // 讓 bootstrap 的 Promise 跑完、精靈掛上

    expect(ui.queryByTestId("splash")).not.toBeNull();
    expect(ui.getByTestId("onboarding-done").closest("[inert]")).not.toBeNull();
  });

  // 票 43：關閉確認框不擋 Tab（票 45），可以在它底下開出設定頁。這時開精靈，主畫面連同確認框一起 inert，
  // 確認框卻疊在精靈上面——看得到、按不到。所以兩個入口整個不動作：精靈不開、設定頁不關、確認框留著
  it.each([
    ["重跑引導", "settings-rerun"],
    ["繼續移機", "settings-resume"],
  ])("關閉確認框顯示中按設定頁「%s」：精靈不開，設定頁與確認框都還在", async (_entry, button) => {
    useAppStore.setState({ tabs: [liveTab("demo")], pendingCloseTabId: "tab-1" });
    const ui = render(<App />);
    await openSettings(ui);
    expect(ui.queryByRole("alertdialog")).not.toBeNull();

    await act(async () => { ui.getByTestId(button).click(); });
    expect(ui.queryByTestId("onboarding")).toBeNull();
    expect(ui.queryByTestId("settings")).not.toBeNull();
    expect(ui.queryByRole("alertdialog")).not.toBeNull();
  });

  // 「確認框顯示中」抽成 closeConfirmOpen 時改到三處既有判斷：快捷鍵 handler、modalOpen 旗標、畫確認框的條件。
  // 畫確認框有 i18n 那組守，前兩處之前沒有測試守。
  // 確認框都在開機後才出現，effect 的依賴陣列漏掉它就會一直讀到開機時的 false
  it("關閉確認框顯示中按 Cmd+,：不開設定頁", async () => {
    const ui = render(<App />);
    await settleSplash();
    act(() => { useAppStore.setState({ tabs: [liveTab("demo")], pendingCloseTabId: "tab-1" }); });
    expect(ui.queryByRole("alertdialog")).not.toBeNull();

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, cancelable: true, bubbles: true }));
    });
    expect(ui.queryByTestId("settings")).toBeNull();
  });

  it("關閉確認框顯示中 modalOpen 為 true", async () => {
    render(<App />);
    await settleSplash();
    expect(useAppStore.getState().modalOpen).toBe(false);

    act(() => { useAppStore.setState({ tabs: [liveTab("demo")], pendingCloseTabId: "tab-1" }); });
    expect(useAppStore.getState().modalOpen).toBe(true);
  });
});

// 票 50：Cmd+= / Cmd+- / Cmd+0 改工作區終端機的字級（spec docs/superpowers/specs/2026-11-02-terminal-font-zoom-design.md §4.5）。
// Workspace 在這裡是空殼、不會掛 Terminal：「作用中分頁掛著終端機」由測試直接登錄 terminalRegistry 模擬——Terminal 掛載時做的就是這件事。
// 寫進 localStorage 由 termFontSize.test.ts 守（App 只呼叫 applyTermFontAction）
describe("終端機字級快捷鍵", () => {
  const press = (key: string) => {
    const e = new KeyboardEvent("keydown", { key, metaKey: true, cancelable: true, bubbles: true });
    act(() => { window.dispatchEvent(e); });
    return e;
  };
  const termTab = (status: Tab["status"] = "ready"): Tab => ({
    id: "t1", projectPath: "/p/demo", account: "work", title: "demo", sessionId: "s-1", status, kind: "terminal",
  });
  const dashTab: Tab = { id: "t1", projectPath: "", account: "", title: "dashboard", sessionId: null, status: "ready", kind: "dashboard" };

  beforeEach(async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await i18n.changeLanguage("zh-TW");
    useAppStore.setState({
      startup: "running", startupError: null, port: 1234, config: null, tabs: [], activeTabId: null,
      backendStatus: "up", claudeFound: true, permissionError: false, pendingCloseTabId: null,
      bootstrap: stubBootstrap({ firstRun: false, projectsError: null }),
    });
    applyTermFontAction("reset");   // 字級是模組層狀態、跨測試留著：每條從 13 開始
  });
  afterEach(() => {
    unregisterTerminal("t1");
    vi.useRealTimers();
    cleanup();
  });

  /** 開機畫面走完；分頁 t1 作用中，hasTerminal＝它是否掛著終端機 */
  async function mount(tab: Tab, hasTerminal: boolean) {
    const ui = render(<App />);
    await settleSplash();
    act(() => { useAppStore.setState({ tabs: [tab], activeTabId: tab.id }); });
    if (hasTerminal) registerTerminal(tab.id, { paste: () => {}, isComposing: () => false });
    return ui;
  }

  it.each([
    ["=", 14],
    ["+", 14],
    ["-", 12],
  ])("作用中分頁掛著終端機：Cmd+%s → 字級 %i", async (key, size) => {
    await mount(termTab(), true);
    press(key);
    expect(getTermFontSize()).toBe(size);
  });

  it("作用中分頁掛著終端機：Cmd+0 → 回到 13", async () => {
    await mount(termTab(), true);
    press("=");
    press("=");
    press("0");
    expect(getTermFontSize()).toBe(13);
  });

  // 畫面上沒有終端機時改了，看不到變化卻偷偷改了（spec A3）；按鍵照樣吃掉，跟其他快捷鍵一樣不落回 webview
  it.each([
    ["作用中分頁是儀表板", dashTab],
    ["終端機分頁已結束", termTab("ended")],
    ["終端機分頁建立中", termTab("creating")],
    ["終端機分頁出錯", termTab("error")],
  ])("%s（沒掛終端機）：Cmd+= 不改字級、照樣吃掉按鍵", async (_label, tab) => {
    await mount(tab, false);
    const e = press("=");
    expect(getTermFontSize()).toBe(13);
    expect(e.defaultPrevented).toBe(true);
  });

  it("設定頁開著：Cmd+= 不改字級", async () => {
    const ui = await mount(termTab(), true);
    ui.getByTestId("sidebar-settings").click();
    await waitFor(() => expect(ui.queryByTestId("settings")).not.toBeNull());
    press("=");
    expect(getTermFontSize()).toBe(13);
  });

  // 專案選擇器是空殼、看不出開了沒有；沒開的話這裡的 Cmd+= 會改到字級（終端機掛著），所以斷言本身就證明它開著
  it("專案選擇器開著：Cmd+= 不改字級", async () => {
    await mount(termTab(), true);
    press("t");
    press("=");
    expect(getTermFontSize()).toBe(13);
  });
});

// 票 64：右鍵「設定保險室工作區…」的對話框由 App 持有開關（vaultWorkspaceTarget）。
// Esc 是對話框自己的事（VaultWorkspaceDialog.test.tsx）；Cmd+W 與 modalOpen 是 App 的
describe("App：保險室工作區對話框的開關", () => {
  // 「App 啟動接線」那組把 requestCloseTab 換成 vi.fn() 沒有換回來；describe 的本體在任何測試跑之前就執行，這裡抓到的是真的
  const realRequestCloseTab = useAppStore.getState().requestCloseTab;
  beforeEach(async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await i18n.changeLanguage("zh-TW");
    useAppStore.setState({
      startup: "running", startupError: null, port: 1234, config: null, tabs: [], activeTabId: null,
      backendStatus: "up", claudeFound: true, permissionError: false, pendingCloseTabId: null,
      bootstrap: stubBootstrap({ firstRun: false, projectsError: null }), requestCloseTab: realRequestCloseTab,
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  async function openDialog(ui: ReturnType<typeof render>) {
    await settleSplash();
    act(() => { ui.getByTestId("sidebar-vault-ws").click(); });
    expect(ui.getByTestId("vault-ws-dialog").dataset.project).toBe("demo");
  }

  it("從側欄打開時 modalOpen 為 true；對話框自己關掉後回到 false", async () => {
    const ui = render(<App />);
    await openDialog(ui);
    expect(useAppStore.getState().modalOpen).toBe(true);
    act(() => { ui.getByTestId("vault-ws-dialog-close").click(); });
    expect(ui.queryByTestId("vault-ws-dialog")).toBeNull();
    expect(useAppStore.getState().modalOpen).toBe(false);
  });

  it("對話框開著時 Cmd+W 只關對話框，不去關作用中的分頁", async () => {
    useAppStore.setState({ tabs: [liveTab("demo")], activeTabId: "tab-1" });
    const ui = render(<App />);
    await openDialog(ui);
    const e = new KeyboardEvent("keydown", { key: "w", metaKey: true, cancelable: true, bubbles: true });
    act(() => { window.dispatchEvent(e); });
    expect(useAppStore.getState().pendingCloseTabId).toBeNull();
    expect(ui.queryByTestId("vault-ws-dialog")).toBeNull();
    // 沒擋掉預設的話，Tauri 會把 Cmd+W 當成關掉整個視窗；jsdom 不會真的關，只能看 defaultPrevented
    expect(e.defaultPrevented).toBe(true);
  });
});

// 關總調度分頁＝結束一輪：斷線的也要先確認。框要不要顯示跟按關閉是同一個判斷，而且會跟著調度狀態更新
describe("App：關閉確認框與總調度分頁", () => {
  const { requestCloseTab, closeTab } = useAppStore.getState();   // 前面有一組換掉沒換回來（見上一個 describe）
  const app = () => useAppStore.getState();
  const dispatcherTab = (over: Partial<Tab> = {}): Tab => ({
    ...liveTab("總調度"), dispatch: { role: "dispatcher", runId: "r1", ws: null, reattached: false }, ...over });
  const run = (alive: boolean) => ({
    run_id: "r1", active: alive, dispatcher: { session_id: "s-1", alive, title: "" }, workers: [], proposals: { status: "ok", items: [] } });
  let body: Record<string, unknown>;                         // 讀狀態的回應，除了 boot_id
  let sent: string[];

  beforeEach(async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await i18n.changeLanguage("zh-TW");
    body = { enabled: true, config_readable: true, limits: { per_run: 3, total: 6 }, runs: [run(true)],
      inbox: { status: "ok", items: [] } };
    sent = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const path = url.replace("http://127.0.0.1:1234", "");
      if (path.startsWith("/api/dispatch/state?")) {
        return { ok: true, status: 200, json: async () => ({ boot_id: "b1", ...body }) };
      }
      // App 每 5 秒問一次健康狀態；答不出來的話調度輪詢會停下來
      if (path === "/api/health") return { ok: true, status: 200, json: async () => ({ ok: true, version: "t", claude_found: true }) };
      sent.push(`${init?.method} ${path}`);
      if (path === "/api/dispatch/runs/r1/end" || path === "/api/sessions/s-1") {
        return { ok: true, status: 200, json: async () => ({ boot_id: "b1", run_id: "r1", ended: true }) };
      }
      return fakeFetch(url);
    });
    useDispatchStore.setState({ data: null, failures: 0, localEnded: [], pendingEnds: [], lastBootId: null });
    useAppStore.setState({
      startup: "running", startupError: null, port: 1234, config: null, tabs: [], activeTabId: null,
      backendStatus: "up", claudeFound: true, permissionError: false, pendingCloseTabId: null,
      bootstrap: stubBootstrap({ firstRun: false, projectsError: null }), requestCloseTab, closeTab,
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    localStorage.removeItem("fledge.dispatch.pendingEnds");
    useDispatchStore.setState({ data: null, localEnded: [], pendingEnds: [], lastBootId: null });
    vi.stubGlobal("fetch", fakeFetch);
  });

  const start = async (tab: Tab) => {
    useAppStore.setState({ tabs: [tab], activeTabId: tab.id });
    const ui = render(<App />);
    await settleSplash();
    return ui;
  };
  const pressClose = () => act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "w", metaKey: true, cancelable: true, bubbles: true }));
  });
  const nextPoll = () => act(async () => { await vi.advanceTimersByTimeAsync(2100); });
  const setStatus = (status: Tab["status"]) => act(() => app().setTabStatus("tab-1", status));

  it.each(["ready", "offline", "ended"] as const)("總調度分頁 %s：先確認，按下確認才結束這一輪", async (status) => {
    const ui = await start(dispatcherTab({ status }));
    pressClose();
    expect(ui.queryByRole("alertdialog")).not.toBeNull();
    await nextPoll();
    expect(sent).toEqual([]);
    expect(app().tabs).toHaveLength(1);
    await act(async () => { ui.getByText("關閉總調度").click(); });
    expect(app().tabs).toEqual([]);
    expect(ui.queryByRole("alertdialog")).toBeNull();
    await nextPoll();
    expect(sent).toEqual(["POST /api/dispatch/runs/r1/end"]);
  });

  it("總調度分頁：按取消，分頁與這一輪都留著", async () => {
    const ui = await start(dispatcherTab({ status: "ended" }));
    pressClose();
    act(() => { ui.getByText("取消").click(); });
    await nextPoll();
    expect(ui.queryByRole("alertdialog")).toBeNull();
    expect(app().tabs).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it("總調度分頁：框開著時斷線，框還在；程序確定結束才收掉，不留下 pendingCloseTabId", async () => {
    const ui = await start(dispatcherTab());
    pressClose();
    for (const status of ["offline", "ended"] as const) {
      setStatus(status);
      await nextPoll();
      expect(ui.queryByRole("alertdialog"), status).not.toBeNull();
      expect(app().pendingCloseTabId).toBe("tab-1");
    }
    body = { ...body, runs: [run(false)] };
    await nextPoll();
    expect(ui.queryByRole("alertdialog")).toBeNull();
    expect(app().pendingCloseTabId).toBeNull();
    expect(app().tabs).toHaveLength(1);                    // 只是收掉框，分頁沒有被關
  });

  it("總調度分頁：框開著時 sidecar 重啟，框收掉；之後按關閉直接關", async () => {
    const ui = await start(dispatcherTab());
    pressClose();
    expect(ui.queryByRole("alertdialog")).not.toBeNull();
    act(() => app().markAllTabsEnded());
    expect(ui.queryByRole("alertdialog")).toBeNull();
    expect(app().pendingCloseTabId).toBeNull();
    pressClose();
    expect(app().tabs).toEqual([]);
  });

  it.each([
    ["一般 claude 分頁", undefined],
    ["工作分頁", { role: "worker", runId: "r1", ws: "w1", reattached: false }],
  ] as const)("%s：框開著時變成 offline，框自動收掉；offline 直接關", async (_name, dispatch) => {
    const ui = await start({ ...liveTab("demo"), ...(dispatch ? { dispatch } : {}) });
    pressClose();
    expect(ui.queryByRole("alertdialog")).not.toBeNull();
    expect(ui.queryByText(i18n.t("app:close_confirm.title"))).not.toBeNull();
    setStatus("offline");
    expect(ui.queryByRole("alertdialog")).toBeNull();
    expect(app().pendingCloseTabId).toBeNull();
    pressClose();
    await nextPoll();
    expect(app().tabs).toEqual([]);
    expect(sent).toEqual(["DELETE /api/sessions/s-1"]);
  });

  it("框開著時，內容沒變的輪詢不會讓整個 App 重畫", async () => {
    let commits = 0;
    useAppStore.setState({ tabs: [dispatcherTab()], activeTabId: "tab-1" });
    const ui = render(<Profiler id="app" onRender={() => { commits += 1; }}><App /></Profiler>);
    await settleSplash();
    pressClose();
    expect(commits).toBeGreaterThan(0);
    commits = 0;
    const before = useDispatchStore.getState().data;
    await nextPoll();
    expect(useDispatchStore.getState().data).not.toBe(before);   // 真的換了一份
    expect(ui.queryByRole("alertdialog")).not.toBeNull();
    expect(commits).toBe(0);
  });

  it.each([
    ["沒有 runs", { runs: undefined }],
    ["這一輪沒有 dispatcher", { runs: [{ ...run(true), dispatcher: undefined }] }],
  ])("總調度的框開著時讀到不完整的狀態（%s）：畫面照常，照上一次的內容判斷", async (_name, broken) => {
    const ui = await start(dispatcherTab({ status: "ended" }));
    pressClose();
    const before = useDispatchStore.getState().data;
    expect(before?.runs).toHaveLength(1);
    const whole = body;
    body = { ...body, ...broken };
    await nextPoll();
    expect(ui.queryByRole("alertdialog")).not.toBeNull();
    expect(useDispatchStore.getState().data).toBe(before);
    expect(useDispatchStore.getState().failures).toBeGreaterThan(0);
    act(() => { ui.getByText("取消").click(); });
    pressClose();
    expect(ui.queryByRole("alertdialog")).not.toBeNull();
    body = { ...whole, runs: [run(false)] };                 // 之後讀到完整的，照常更新
    await nextPoll();
    expect(ui.queryByRole("alertdialog")).toBeNull();
    expect(useDispatchStore.getState().failures).toBe(0);
  });

  // 讀取那一關已經擋下不完整的內容；這裡直接放進 store，守的是一般分頁本來就不看它
  it("調度狀態缺了欄位：一般分頁與工作分頁的畫面、關閉與確認框照常", async () => {
    body = {};
    const broken = { boot_id: "b1" } as unknown as DispatchState;
    const worker = { role: "worker" as const, runId: "r1", ws: "w1", reattached: false };
    for (const tab of [liveTab("一般"), { ...liveTab("工作"), dispatch: worker }]) {
      const ui = await start(tab);
      act(() => useDispatchStore.setState({ data: broken }));
      pressClose();
      expect(ui.queryByRole("alertdialog")).not.toBeNull();
      expect(useDispatchStore.getState().data).toBe(broken);
      act(() => app().setPendingCloseTab(null));
      cleanup();
    }
  });

  it("框裡的文字：總調度用自己的，中英都有；名稱照原樣顯示", async () => {
    const title = "a <b>x</b> {{title}}";
    const ui = await start(dispatcherTab({ title }));
    pressClose();
    const desc = () => ui.container.querySelector("#close-confirm-desc")!;
    expect(ui.queryByText("關閉總調度？")).not.toBeNull();
    const name = () => nameParts(ui.container.querySelector(".confirm-name")!);
    expect(name()).toEqual(["總調度 r1", title]);
    expect(desc().textContent).toBe(
      "關閉後會停止總調度正在做的事，並結束這一輪，不能再開新工作。已經開出去的工作分頁不受影響。確定要關閉嗎？");
    await act(async () => { await i18n.changeLanguage("en"); });
    expect(ui.queryByText(dispatchEn.close_confirm.title)).not.toBeNull();
    expect(ui.queryByText(dispatchEn.close_confirm.cancel)).not.toBeNull();
    expect(ui.queryByText(dispatchEn.close_confirm.confirm)).not.toBeNull();
    expect(desc().textContent).toBe(dispatchEn.close_confirm.desc);
    expect(name()).toEqual(["Dispatcher r1", title]);
    expect(ui.queryByText(appEn.close_confirm.title)).toBeNull();
  });

  it.each([...NAMES, ["沒有名字", ""] as const])("框裡的名字：代號一行、名字一行，全文（%s）", async (_what, title) => {
    const ui = await start(dispatcherTab({ title }));
    pressClose();
    expect(nameParts(ui.container.querySelector(".confirm-name")!)).toEqual(title === "" ? ["總調度 r1"] : ["總調度 r1", title]);
  });

  it("一般分頁與工作分頁的框照舊：名稱在說明那句裡，沒有另外一行", async () => {
    const ui = await start(liveTab("改登入頁"));
    pressClose();
    expect(ui.container.querySelector("#close-confirm-desc")!.textContent).toContain("改登入頁");
    expect(ui.container.querySelector(".confirm-name")).toBeNull();
  });
});
