import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as sidecar from "../lib/sidecar";
import { setDispatcherClosedHandler } from "../lib/dispatchPoll";
import type { DispatchState } from "../lib/dispatchApi";
import { isDispatchMounted, useAppStore, type Tab } from "./useAppStore";
import { useDispatchStore } from "./useDispatchStore";

vi.mock("../lib/sidecar");

const proj = (path: string): sidecar.Project => ({
  name: path.split("/").pop()!,
  path,
  account: "work",
  source: "root",
  root: "/Users/demo/work",
  recent: null,
});

describe("useAppStore", () => {
  beforeEach(() => {
    useAppStore.setState({ port: 1234, projects: [], tabs: [], activeTabId: null, config: null, pendingCloseTabId: null, piRouteChecking: [] });
    vi.clearAllMocks();
    vi.mocked(sidecar.fetchPiRoute).mockResolvedValue({ route: "normal" });
  });

  it("openTab 同一專案第二次改為切換、不重複開", async () => {
    vi.mocked(sidecar.createSession).mockResolvedValue("sess-1");
    await useAppStore.getState().openTab(proj("/p/a"));
    const firstId = useAppStore.getState().tabs[0].id;
    await useAppStore.getState().openTab(proj("/p/a"));
    expect(useAppStore.getState().tabs).toHaveLength(1);
    expect(useAppStore.getState().activeTabId).toBe(firstId);
    expect(sidecar.createSession).toHaveBeenCalledTimes(1);
  });

  it("close creating tab 後，session 建好仍會被補清（防 orphan）", async () => {
    let resolveCreate!: (s: string) => void;
    vi.mocked(sidecar.createSession).mockReturnValue(
      new Promise<string>((r) => {
        resolveCreate = r;
      }),
    );
    vi.mocked(sidecar.closeSession).mockResolvedValue();
    const opening = useAppStore.getState().openTab(proj("/p/b"));
    const id = useAppStore.getState().tabs[0].id;
    // 在 createSession resolve 前關 tab
    await useAppStore.getState().closeTab(id);
    resolveCreate("sess-orphan");
    await opening;
    expect(sidecar.closeSession).toHaveBeenCalledWith(1234, "sess-orphan");
    expect(useAppStore.getState().tabs).toHaveLength(0);
  });

  it("closeTab active 後 active 落到剩下的最後一個", async () => {
    vi.mocked(sidecar.createSession).mockResolvedValueOnce("s1").mockResolvedValueOnce("s2");
    vi.mocked(sidecar.closeSession).mockResolvedValue();
    await useAppStore.getState().openTab(proj("/p/1"));
    await useAppStore.getState().openTab(proj("/p/2"));
    const [t1, t2] = useAppStore.getState().tabs;
    useAppStore.getState().setActive(t2.id);
    await useAppStore.getState().closeTab(t2.id);
    expect(useAppStore.getState().activeTabId).toBe(t1.id);
  });

  it("requestCloseTab：ready+sessionId（處理中 working）攔下跳確認框、不關 tab", async () => {
    vi.mocked(sidecar.createSession).mockResolvedValue("s-busy");
    vi.mocked(sidecar.closeSession).mockResolvedValue();
    await useAppStore.getState().openTab(proj("/p/busy"));
    const id = useAppStore.getState().tabs[0].id;
    useAppStore.getState().setTabActivity(id, "working");
    useAppStore.getState().requestCloseTab(id);
    expect(useAppStore.getState().pendingCloseTabId).toBe(id);
    expect(useAppStore.getState().tabs).toHaveLength(1); // 沒被關
    expect(sidecar.closeSession).not.toHaveBeenCalled();
  });

  it("requestCloseTab：ready+sessionId（回覆完成／等待選擇／等待輸入＝idle）也攔下——ready 一律確認", async () => {
    vi.mocked(sidecar.createSession).mockResolvedValue("s-idle");
    vi.mocked(sidecar.closeSession).mockResolvedValue();
    await useAppStore.getState().openTab(proj("/p/idle"));
    const id = useAppStore.getState().tabs[0].id;
    useAppStore.getState().setTabActivity(id, "idle"); // idle 仍是 ready 子狀態 → 仍攔
    useAppStore.getState().requestCloseTab(id);
    expect(useAppStore.getState().pendingCloseTabId).toBe(id);
    expect(useAppStore.getState().tabs).toHaveLength(1);
    expect(sidecar.closeSession).not.toHaveBeenCalled();
  });

  it("requestCloseTab：offline（斷線重連中）直接關、不跳框（使用者裁示 offline 不需確認）", async () => {
    vi.mocked(sidecar.createSession).mockResolvedValue("s-off");
    vi.mocked(sidecar.closeSession).mockResolvedValue();
    await useAppStore.getState().openTab(proj("/p/off"));
    const id = useAppStore.getState().tabs[0].id;
    useAppStore.getState().setTabStatus(id, "offline"); // 非 ready → 直接關
    useAppStore.getState().requestCloseTab(id);
    expect(useAppStore.getState().pendingCloseTabId).toBeNull();
    expect(useAppStore.getState().tabs).toHaveLength(0);
  });

  it("requestCloseTab：非 live（ended／無 session）直接關、不跳框", async () => {
    vi.mocked(sidecar.createSession).mockResolvedValue("s-x");
    vi.mocked(sidecar.closeSession).mockResolvedValue();
    await useAppStore.getState().openTab(proj("/p/x"));
    const id = useAppStore.getState().tabs[0].id;
    useAppStore.getState().markAllTabsEnded(); // status=ended、sessionId=null → 非 ready
    useAppStore.getState().requestCloseTab(id);
    expect(useAppStore.getState().pendingCloseTabId).toBeNull();
    expect(useAppStore.getState().tabs).toHaveLength(0);
  });

  it("openTab 帶 accountOverride 用指定帳號（臨時、不寫 config）", async () => {
    vi.mocked(sidecar.createSession).mockResolvedValue("sess-ov");
    await useAppStore.getState().openTab(proj("/p/x"), "personal");
    expect(sidecar.createSession).toHaveBeenCalledWith(1234, { path: "/p/x", account: "personal", kind: "claude" });
    expect(useAppStore.getState().tabs[0].account).toBe("personal");
    expect(sidecar.setProjectOverride).not.toHaveBeenCalled();
  });

  it("同專案不同帳號開兩個 tab（(path,account) 比對）", async () => {
    vi.mocked(sidecar.createSession).mockResolvedValueOnce("s-work").mockResolvedValueOnce("s-personal");
    await useAppStore.getState().openTab(proj("/p/y")); // work（proj 預設）
    await useAppStore.getState().openTab(proj("/p/y"), "personal");
    expect(useAppStore.getState().tabs).toHaveLength(2);
    expect(sidecar.createSession).toHaveBeenCalledTimes(2);
  });

  // 票 13：精靈的根目錄頁與完成頁靠這個旗標分辨「沒有專案」與「從沒讀到專案清單」——
  // 啟動時專案掃描失敗、還沒重新掃描時，`projects` 就是初始的空陣列
  it("專案清單的初始狀態是「還沒讀到」", () => {
    expect(useAppStore.getInitialState().projectsLoaded).toBe(false);
  });

  it("loadProjects 成功才標記 projectsLoaded；之後的失敗不撤回", async () => {
    useAppStore.setState({ projectsLoaded: false });
    vi.mocked(sidecar.fetchProjects).mockRejectedValueOnce(new Error("fetchProjects failed: 500"));
    await expect(useAppStore.getState().loadProjects()).rejects.toThrow("500");
    expect(useAppStore.getState().projectsLoaded).toBe(false);

    vi.mocked(sidecar.fetchProjects).mockResolvedValueOnce({ projects: [], permissionError: false });
    await useAppStore.getState().loadProjects();
    expect(useAppStore.getState().projectsLoaded).toBe(true); // 讀到空清單也算讀到了

    // 之後的重新載入失敗時，`projects` 留著上一次讀到的真實清單：數字可能過時，但不是假的
    vi.mocked(sidecar.fetchProjects).mockRejectedValueOnce(new Error("fetchProjects failed: 500"));
    await expect(useAppStore.getState().loadProjects()).rejects.toThrow("500");
    expect(useAppStore.getState().projectsLoaded).toBe(true);
  });

  // 被 seq 丟棄的舊請求就算成功，旗標也不能跟著立起來：那一輪的清單沒有進 store，`projects`
  // 仍是空陣列，這時標成「讀到了」就又把「不知道」顯示成 0（Codex plan R1）
  it("被丟棄的舊請求就算成功，也不標記 projectsLoaded", async () => {
    useAppStore.setState({ projectsLoaded: false });
    let resolveOld!: (v: { projects: sidecar.Project[]; permissionError: boolean }) => void;
    vi.mocked(sidecar.fetchProjects)
      .mockReturnValueOnce(new Promise((r) => { resolveOld = r; }))
      .mockRejectedValueOnce(new Error("fetchProjects failed: 500"));
    const older = useAppStore.getState().loadProjects();
    await expect(useAppStore.getState().loadProjects()).rejects.toThrow("500");
    resolveOld({ projects: [proj("/p/old")], permissionError: false });
    await older;

    expect(useAppStore.getState().projects).toEqual([]); // 前置：舊結果確實被丟掉了
    expect(useAppStore.getState().projectsLoaded).toBe(false);
  });

  it("setProjectAccount 寫 override 後重新 loadProjects", async () => {
    const cfg = {
      version: 1, roots: [], accounts: {}, manual_projects: [],
      project_overrides: { "/p/z": { account: "personal" } }, ui: { theme: "dark" },
    };
    vi.mocked(sidecar.setProjectOverride).mockResolvedValue(cfg);
    vi.mocked(sidecar.fetchProjects).mockResolvedValue({ projects: [], permissionError: false });
    await useAppStore.getState().setProjectAccount("/p/z", "personal");
    expect(sidecar.setProjectOverride).toHaveBeenCalledWith(1234, "/p/z", "personal");
    expect(sidecar.fetchProjects).toHaveBeenCalled();
    expect(useAppStore.getState().config).toEqual(cfg);
  });

  it("completeOnboarding 寫入後 set config 並 loadProjects", async () => {
    const cfg = {
      version: 1,
      roots: [{ path: "/r1", default_account: "work" }],
      accounts: {},
      manual_projects: [],
      project_overrides: {},
      ui: { theme: "dark" },
      is_first_run: false,
    };
    vi.mocked(sidecar.onboard).mockResolvedValue(cfg);
    vi.mocked(sidecar.fetchProjects).mockResolvedValue({ projects: [], permissionError: false });
    await useAppStore.getState().completeOnboarding([{ path: "/r1", default_account: "work" }]);
    expect(sidecar.onboard).toHaveBeenCalledWith(1234, [{ path: "/r1", default_account: "work" }]);
    expect(sidecar.fetchProjects).toHaveBeenCalled();
    expect(useAppStore.getState().config).toEqual(cfg);
  });

  it("addAccount 寫入後 set config 並 loadProjects", async () => {
    const cfg = {
      version: 1, roots: [], accounts: { team: { config_dir: "~/.claude-team", label: "團隊" } },
      manual_projects: [], project_overrides: {}, ui: { theme: "dark" },
    };
    vi.mocked(sidecar.addAccount).mockResolvedValue(cfg);
    vi.mocked(sidecar.fetchProjects).mockResolvedValue({ projects: [], permissionError: false });
    await useAppStore.getState().addAccount("team", "~/.claude-team", "團隊");
    expect(sidecar.addAccount).toHaveBeenCalledWith(1234, "team", "~/.claude-team", "團隊");
    expect(useAppStore.getState().config).toEqual(cfg);
  });

  it("openTab kind=terminal 不去重：同專案開兩個 terminal 分頁", async () => {
    vi.mocked(sidecar.createSession).mockResolvedValueOnce("term1").mockResolvedValueOnce("term2");
    await useAppStore.getState().openTab(proj("/p/t"), undefined, "terminal");
    await useAppStore.getState().openTab(proj("/p/t"), undefined, "terminal");
    expect(useAppStore.getState().tabs).toHaveLength(2);
    expect(useAppStore.getState().tabs.every((t) => t.kind === "terminal")).toBe(true);
    expect(sidecar.createSession).toHaveBeenLastCalledWith(1234, { path: "/p/t", account: "work", kind: "terminal" });
  });

  it("requestCloseTab：terminal 分頁直接關、不跳確認框（即使 ready+sessionId）", async () => {
    vi.mocked(sidecar.createSession).mockResolvedValue("term-x");
    vi.mocked(sidecar.closeSession).mockResolvedValue();
    await useAppStore.getState().openTab(proj("/p/tt"), undefined, "terminal");
    const id = useAppStore.getState().tabs[0].id;
    expect(useAppStore.getState().tabs[0].status).toBe("ready");
    useAppStore.getState().requestCloseTab(id);
    expect(useAppStore.getState().pendingCloseTabId).toBeNull();
    expect(useAppStore.getState().tabs).toHaveLength(0);
  });

  it("terminal 與 claude 並存：claude 仍去重、terminal 不影響", async () => {
    vi.mocked(sidecar.createSession).mockResolvedValue("s");
    await useAppStore.getState().openTab(proj("/p/c"), undefined, "terminal"); // terminal
    await useAppStore.getState().openTab(proj("/p/c")); // claude
    await useAppStore.getState().openTab(proj("/p/c")); // claude 第二次→聚焦既有
    expect(useAppStore.getState().tabs.filter((t) => t.kind === "claude")).toHaveLength(1);
    expect(useAppStore.getState().tabs).toHaveLength(2);
  });

  it("openTab forceNew=true：同專案同帳號強制開第二個 claude 分頁、不聚焦既有", async () => {
    vi.mocked(sidecar.createSession).mockResolvedValueOnce("s1").mockResolvedValueOnce("s2");
    await useAppStore.getState().openTab(proj("/p/m"));
    await useAppStore.getState().openTab(proj("/p/m"), undefined, "claude", true);
    expect(useAppStore.getState().tabs.filter((t) => t.kind === "claude")).toHaveLength(2);
    expect(sidecar.createSession).toHaveBeenCalledTimes(2);
  });

  it("restartTab：存在同專案兄弟 claude 分頁時，重啟建新 session、不誤聚焦兄弟", async () => {
    vi.mocked(sidecar.createSession)
      .mockResolvedValueOnce("s1")
      .mockResolvedValueOnce("s2")
      .mockResolvedValueOnce("s3");
    vi.mocked(sidecar.closeSession).mockResolvedValue();
    await useAppStore.getState().openTab(proj("/p/r"));
    await useAppStore.getState().openTab(proj("/p/r"), undefined, "claude", true);
    const second = useAppStore.getState().tabs[1];
    // restartTab 需從 store.projects 找回 project
    useAppStore.setState({ projects: [proj("/p/r")] });
    await useAppStore.getState().restartTab(second.id);
    expect(useAppStore.getState().tabs.filter((t) => t.kind === "claude")).toHaveLength(2);
    expect(sidecar.createSession).toHaveBeenCalledTimes(3); // s1, s2, 重啟 s3
  });

  // ── agent=pi（Pi 作為第二種 agent，spec 2026-10-29 §5.1／§5.8／§6.2 #13-#15）──
  it("openTab agent=pi：同專案同帳號 claude 與 pi 各一個分頁，去重 key 含 agent", async () => {
    vi.mocked(sidecar.createSession).mockResolvedValueOnce("c1").mockResolvedValueOnce("p1");
    await useAppStore.getState().openTab(proj("/p/pi"));
    await useAppStore.getState().openTab(proj("/p/pi"), undefined, "claude", false, "pi");
    expect(useAppStore.getState().tabs).toHaveLength(2);  // 去重 key 不含 agent 時，pi 會聚焦既有 claude、只剩一個
    const [claudeTab, piTab] = useAppStore.getState().tabs;
    expect(claudeTab.agent).toBeUndefined();            // 不填＝claude，舊分頁相容
    expect(piTab.agent).toBe("pi");
    expect(piTab.account).toBe("work");                 // §5.8：wire 與 store 都照帶專案的帳號
    expect(sidecar.createSession).toHaveBeenLastCalledWith(1234, { path: "/p/pi", account: "work", kind: "claude", agent: "pi", piRoute: { route: "normal" } });
    // 再開 pi → 聚焦既有 pi；再開 claude → 聚焦既有 claude（兩個方向都不互搶）
    await useAppStore.getState().openTab(proj("/p/pi"), undefined, "claude", false, "pi");
    expect(useAppStore.getState().activeTabId).toBe(piTab.id);
    await useAppStore.getState().openTab(proj("/p/pi"));
    expect(useAppStore.getState().activeTabId).toBe(claudeTab.id);
    expect(useAppStore.getState().tabs).toHaveLength(2);
    expect(sidecar.createSession).toHaveBeenCalledTimes(2);
  });

  it("restartTab 保留 agent=pi", async () => {
    vi.mocked(sidecar.createSession).mockResolvedValueOnce("p1").mockResolvedValueOnce("p2");
    vi.mocked(sidecar.closeSession).mockResolvedValue();
    await useAppStore.getState().openTab(proj("/p/pr"), undefined, "claude", false, "pi");
    useAppStore.setState({ projects: [proj("/p/pr")] });
    await useAppStore.getState().restartTab(useAppStore.getState().tabs[0].id);
    expect(useAppStore.getState().tabs).toHaveLength(1);
    expect(useAppStore.getState().tabs[0].agent).toBe("pi");
    expect(sidecar.createSession).toHaveBeenLastCalledWith(1234, { path: "/p/pr", account: "work", kind: "claude", agent: "pi", piRoute: { route: "normal" } });
  });

  it("createSession 失敗帶判別碼 → tab.errorCode；沒有判別碼 → undefined", async () => {
    vi.mocked(sidecar.createSession)
      .mockRejectedValueOnce(Object.assign(new Error("createSession failed: 400"), { code: "agent_not_found" }))
      .mockRejectedValueOnce(new Error("createSession failed: 500"));
    await useAppStore.getState().openTab(proj("/p/e1"), undefined, "claude", false, "pi");
    await useAppStore.getState().openTab(proj("/p/e2"));
    const [withCode, without] = useAppStore.getState().tabs;
    expect(withCode.status).toBe("error");
    expect(withCode.errorCode).toBe("agent_not_found");
    expect(withCode.error).toContain("400");             // 原文仍留著（Workspace 沒有對應文案時退回它）
    expect(without.status).toBe("error");
    expect(without.errorCode).toBeUndefined();
  });

  it("去重不認 error 分頁：重試時換掉舊的錯誤分頁，不被帶回舊分頁（票 49）", async () => {
    vi.mocked(sidecar.createSession)
      .mockRejectedValueOnce(Object.assign(new Error("createSession failed: 400"), { code: "agent_not_found" }))
      .mockResolvedValueOnce("p-ok");
    await useAppStore.getState().openTab(proj("/p/retry"), undefined, "claude", false, "pi");
    const oldId = useAppStore.getState().tabs[0].id;
    expect(useAppStore.getState().tabs[0].status).toBe("error");
    // 使用者照文案裝好 pi 後再點一次
    await useAppStore.getState().openTab(proj("/p/retry"), undefined, "claude", false, "pi");
    const { tabs, activeTabId } = useAppStore.getState();
    expect(sidecar.createSession).toHaveBeenCalledTimes(2);
    expect(tabs).toHaveLength(1);
    expect(tabs[0].id).not.toBe(oldId);
    expect(tabs[0].status).toBe("ready");
    expect(tabs[0].sessionId).toBe("p-ok");
    expect(activeTabId).toBe(tabs[0].id);
  });

  it("去重仍照舊：非 error 的同專案分頁（含 creating／ready）照樣聚焦既有", async () => {
    vi.mocked(sidecar.createSession).mockResolvedValue("s-keep");
    await useAppStore.getState().openTab(proj("/p/keep"));
    await useAppStore.getState().openTab(proj("/p/keep"));
    expect(useAppStore.getState().tabs).toHaveLength(1);
    expect(sidecar.createSession).toHaveBeenCalledTimes(1);
  });

  it("openDashboard 單例：第二次只 focus 不重開", () => {
    useAppStore.getState().openDashboard();
    useAppStore.getState().openDashboard();
    const tabs = useAppStore.getState().tabs.filter((t) => t.kind === "dashboard");
    expect(tabs).toHaveLength(1);
    expect(useAppStore.getState().activeTabId).toBe(tabs[0].id);
  });

  it("closeTab 對 dashboard tab 不打 closeSession", async () => {
    useAppStore.getState().openDashboard();
    const id = useAppStore.getState().tabs[0].id;
    await useAppStore.getState().closeTab(id);
    expect(sidecar.closeSession).not.toHaveBeenCalled();
    expect(useAppStore.getState().tabs).toHaveLength(0);
  });

  it("openMemory 單例：重複呼叫只一個 memory tab", () => {
    const s = useAppStore.getState();
    s.openMemory(); s.openMemory();
    const mem = useAppStore.getState().tabs.filter((t) => t.kind === "memory");
    expect(mem.length).toBe(1);
  });

  // 接線測試（design §9.1）：openTasks 也要是單例，鏡像 openMemory
  it("openTasks 單例：重複呼叫只一個 tasks tab", () => {
    const s = useAppStore.getState();
    s.openTasks(); s.openTasks();
    const tasks = useAppStore.getState().tabs.filter((t) => t.kind === "tasks");
    expect(tasks.length).toBe(1);
  });

  describe("調度面板分頁", () => {
    const panels = () => useAppStore.getState().tabs.filter((t) => t.kind === "dispatch");
    // 純前端分頁本來就沒有 sessionId；硬塞一個，才分得出「照種類跳過」與「剛好沒有 session」
    const openWithSession = () => {
      useAppStore.getState().openDispatch();
      useAppStore.setState((s) => ({ tabs: s.tabs.map((t) => ({ ...t, sessionId: "s-x" })) }));
    };

    it("openDispatch 重複呼叫只有一個分頁；sidecar 重啟不會把它標成 ended；closeTab 不呼叫 closeSession", async () => {
      useAppStore.getState().openDispatch();
      useAppStore.getState().openTasks();
      useAppStore.getState().openDispatch();
      expect(panels()).toHaveLength(1);
      expect(useAppStore.getState().activeTabId).toBe(panels()[0]?.id);

      useAppStore.setState({ tabs: [] });
      openWithSession();
      useAppStore.getState().markAllTabsEnded();
      expect(panels().map((t) => [t.status, t.sessionId])).toEqual([["ready", "s-x"]]);

      await useAppStore.getState().closeTab(panels()[0].id);
      expect(sidecar.closeSession).not.toHaveBeenCalled();
      expect(useAppStore.getState().tabs).toEqual([]);
    });

    it("關閉不用確認；restartTab 不動它", async () => {
      openWithSession();
      useAppStore.setState({ projects: [proj("/p/a")] });
      useAppStore.setState((s) => ({ tabs: s.tabs.map((t) => ({ ...t, projectPath: "/p/a" })) }));
      const before = useAppStore.getState().tabs;
      expect(before).toHaveLength(1);
      await useAppStore.getState().restartTab(before[0].id);
      expect(useAppStore.getState().tabs).toEqual(before);
      expect(sidecar.closeSession).not.toHaveBeenCalled();
      useAppStore.getState().requestCloseTab(before[0].id);
      expect(useAppStore.getState().pendingCloseTabId).toBeNull();
      expect(useAppStore.getState().tabs).toEqual([]);
    });
  });

  it("removeAccount 帶 reassignTo 呼叫後重掃", async () => {
    const cfg = {
      version: 1, roots: [], accounts: { work: { config_dir: "~/.claude", label: "工作" } },
      manual_projects: [], project_overrides: {}, ui: { theme: "dark" },
    };
    vi.mocked(sidecar.removeAccount).mockResolvedValue(cfg);
    vi.mocked(sidecar.fetchProjects).mockResolvedValue({ projects: [], permissionError: false });
    await useAppStore.getState().removeAccount("personal", "work");
    expect(sidecar.removeAccount).toHaveBeenCalledWith(1234, "personal", "work");
    expect(sidecar.fetchProjects).toHaveBeenCalled();
  });

  it("recordHealth：fail→suspect→down、連 2 次成功回 up；setBackendStatus 直接設", () => {
    useAppStore.setState({ backendStatus: "up", backendOkStreak: 0 });
    useAppStore.getState().recordHealth(false);
    expect(useAppStore.getState().backendStatus).toBe("suspect");
    useAppStore.getState().recordHealth(false);
    expect(useAppStore.getState().backendStatus).toBe("down");
    useAppStore.getState().recordHealth(true);
    expect(useAppStore.getState().backendStatus).toBe("down"); // 第 1 次成功還不回
    expect(useAppStore.getState().backendOkStreak).toBe(1); // 成功計數累積
    useAppStore.getState().recordHealth(true);
    expect(useAppStore.getState().backendStatus).toBe("up"); // 第 2 次成功回 up
    useAppStore.getState().setBackendStatus("restarting");
    expect(useAppStore.getState().backendStatus).toBe("restarting");
    expect(useAppStore.getState().backendOkStreak).toBe(0); // setBackendStatus 歸零 streak
  });

  it("setTabActivity 更新指定 tab 的 activity（working/idle/undefined 重置）", () => {
    useAppStore.setState({
      tabs: [{ id: "t1", projectPath: "/p", account: "work", title: "p", sessionId: "s1", status: "ready", kind: "claude" }],
    });
    useAppStore.getState().setTabActivity("t1", "working");
    expect(useAppStore.getState().tabs[0].activity).toBe("working");
    useAppStore.getState().setTabActivity("t1", "idle");
    expect(useAppStore.getState().tabs[0].activity).toBe("idle");
    useAppStore.getState().setTabActivity("t1", undefined);
    expect(useAppStore.getState().tabs[0].activity).toBeUndefined();
  });

  it("setTabStatus 改某 tab 狀態；markAllTabsEnded 把所有 tab 標 ended、清 sessionId", () => {
    useAppStore.setState({
      tabs: [
        { id: "t1", projectPath: "/a", account: "work", title: "a", sessionId: "s1", status: "ready", kind: "claude" },
        { id: "t2", projectPath: "/b", account: "work", title: "b", sessionId: "s2", status: "ready", kind: "claude" },
      ],
    });
    useAppStore.getState().setTabStatus("t1", "offline");
    expect(useAppStore.getState().tabs.find((t) => t.id === "t1")!.status).toBe("offline");

    useAppStore.getState().markAllTabsEnded();
    for (const t of useAppStore.getState().tabs) {
      expect(t.status).toBe("ended");
      expect(t.sessionId).toBeNull();
    }
  });

  // 精靈的安裝終端機用合成 tabId（store 內沒有對應 tab），Terminal 仍會照常回報狀態與活動。
  // 若照樣 set 出一支新 tabs 陣列，select s.tabs 的 TabBar／Workspace 會被無意義地重繪一輪。
  it("setTabStatus／setTabActivity 打到不存在的 tabId：tabs 引用不變（不觸發訂閱者）", () => {
    const tabs = [
      { id: "t1", projectPath: "/a", account: "work", title: "a", sessionId: "s1", status: "ready" as const, kind: "claude" as const },
    ];
    useAppStore.setState({ tabs });

    useAppStore.getState().setTabStatus("ob-install-sess-9", "ended");
    useAppStore.getState().setTabActivity("ob-install-sess-9", "working");

    expect(useAppStore.getState().tabs).toBe(tabs);
  });
  describe("Pi 先問路", () => {
    const VAULT: sidecar.PiRoute = { route: "vault", session_id: "s-1", workspace: "pa" };
    const openPi = (path = "/p/pa") => useAppStore.getState().openTab(proj(path), undefined, "claude", false, "pi");

    it("claude 分頁不問路", async () => {
      vi.mocked(sidecar.createSession).mockResolvedValue("c");
      await useAppStore.getState().openTab(proj("/p/c"));
      expect(sidecar.fetchPiRoute).not.toHaveBeenCalled();
    });

    it("normal：帶 piRoute 建 session；同專案再按聚焦；不聚焦保險室分頁", async () => {
      vi.mocked(sidecar.createSession).mockResolvedValue("n1");
      useAppStore.setState({ tabs: [{ id: "v", projectPath: "/p/pa", account: "work", title: "pa", sessionId: "sv",
        status: "ended", kind: "claude", agent: "pi", vault: { sessionId: "s-0", workspace: "pa" } }] });
      await openPi();
      await openPi();
      const tabs = useAppStore.getState().tabs;
      expect(tabs).toHaveLength(2);
      expect(tabs[1].vault).toBeUndefined();
      expect(useAppStore.getState().activeTabId).toBe(tabs[1].id);
      expect(sidecar.createSession).toHaveBeenCalledTimes(1);
      expect(sidecar.createSession).toHaveBeenCalledWith(1234,
        { path: "/p/pa", account: "work", kind: "claude", agent: "pi", piRoute: { route: "normal" } });
    });

    it("vault：分頁帶 vault；同 session 還活著就聚焦，已結束或換了 session 就開新的", async () => {
      vi.mocked(sidecar.fetchPiRoute).mockResolvedValue(VAULT);
      vi.mocked(sidecar.createSession).mockResolvedValueOnce("v1").mockResolvedValueOnce("v2").mockResolvedValueOnce("v3");
      await openPi();
      const first = useAppStore.getState().tabs[0];
      expect(first.vault).toEqual({ sessionId: "s-1", workspace: "pa" });
      expect(sidecar.createSession).toHaveBeenLastCalledWith(1234,
        { path: "/p/pa", account: "work", kind: "claude", agent: "pi", piRoute: VAULT });
      await openPi();
      expect(useAppStore.getState().tabs).toHaveLength(1);
      useAppStore.getState().setTabStatus(first.id, "ended");
      await openPi();
      expect(useAppStore.getState().tabs).toHaveLength(2);
      vi.mocked(sidecar.fetchPiRoute).mockResolvedValue({ ...VAULT, session_id: "s-2" });
      await openPi();
      expect(useAppStore.getState().tabs).toHaveLength(3);
    });

    it("vault 的 session_id 是 null：每次都開新分頁", async () => {
      vi.mocked(sidecar.fetchPiRoute).mockResolvedValue({ route: "vault", session_id: null, workspace: "pa" });
      vi.mocked(sidecar.createSession).mockResolvedValue("x");
      await openPi();
      await openPi();
      expect(useAppStore.getState().tabs).toHaveLength(2);
    });

    it("問路失敗：開錯誤分頁、不建 session；再按一次換掉舊的錯誤分頁", async () => {
      vi.mocked(sidecar.fetchPiRoute).mockRejectedValue(Object.assign(new Error("createSession failed: 400"), { code: "workspace_unset" }));
      await openPi();
      await openPi();
      const tabs = useAppStore.getState().tabs;
      expect(tabs).toHaveLength(1);
      expect([tabs[0].status, tabs[0].agent, tabs[0].errorCode]).toEqual(["error", "pi", "workspace_unset"]);
      expect(sidecar.createSession).not.toHaveBeenCalled();
      expect(sidecar.fetchPiRoute).toHaveBeenCalledTimes(2);   // 失敗後放掉了進行中的記號，第二次真的有問路
    });

    // 票 64：問路期間還沒有分頁，側欄靠 piRouteChecking 轉圈；問路一結束就拿掉，不等 session 建好
    it("問路期間 piRouteChecking 有這個專案；問路回來、session 還在建時已經拿掉", async () => {
      let resolveRoute!: (r: sidecar.PiRoute) => void;
      let resolveSession!: (id: string) => void;
      vi.mocked(sidecar.fetchPiRoute).mockReturnValue(new Promise((r) => { resolveRoute = r; }));
      vi.mocked(sidecar.createSession).mockReturnValue(new Promise((r) => { resolveSession = r; }));
      const p = openPi();
      // 斷言失敗也要讓這次開分頁走完：否則模組裡「正在開」的記號留著，後面同專案的測試都會被擋下
      try {
        expect(useAppStore.getState().piRouteChecking).toEqual(["/p/pa"]);
        resolveRoute({ route: "normal" });
        await vi.waitFor(() => expect(sidecar.createSession).toHaveBeenCalled());
        expect(useAppStore.getState().piRouteChecking).toEqual([]);
      } finally {
        resolveRoute({ route: "normal" });
        resolveSession("n");
        await p;
      }
    });

    it("問路失敗：piRouteChecking 也拿掉", async () => {
      vi.mocked(sidecar.fetchPiRoute).mockRejectedValue(Object.assign(new Error("fetchPiRoute failed: 500"), { code: "mode_unknown" }));
      await openPi();
      expect(useAppStore.getState().piRouteChecking).toEqual([]);
    });

    // 舊帳號的分頁在重啟、同時又從側欄按 Pi：兩筆的進行中記號不同（帳號不同），兩筆問路都會送出
    it("同一個專案有兩筆問路在途（兩個帳號）：先回來一筆轉圈還在，兩筆都回來才拿掉", async () => {
      const routes: Array<(r: sidecar.PiRoute) => void> = [];
      vi.mocked(sidecar.fetchPiRoute).mockImplementation(() => new Promise((r) => { routes.push(r); }));
      vi.mocked(sidecar.createSession).mockResolvedValue("n");
      const open = (account: string) => useAppStore.getState().openTab(proj("/p/pa"), account, "claude", false, "pi");
      const a = open("work");
      const b = open("other");
      // 斷言失敗也要讓兩次開分頁走完（理由同上一條）
      try {
        expect(useAppStore.getState().piRouteChecking).toEqual(["/p/pa", "/p/pa"]);
        routes[0]({ route: "normal" });
        await a;
        expect(useAppStore.getState().piRouteChecking).toEqual(["/p/pa"]);
      } finally {
        routes.forEach((r) => r({ route: "normal" }));
        await Promise.all([a, b]);
      }
      expect(useAppStore.getState().piRouteChecking).toEqual([]);
    });

    it("建 session 回 409 pi_route_changed：分頁轉 error、帶判別碼", async () => {
      vi.mocked(sidecar.createSession).mockRejectedValue(Object.assign(new Error("createSession failed: 409"), { code: "pi_route_changed" }));
      await openPi();
      expect(useAppStore.getState().tabs[0].errorCode).toBe("pi_route_changed");
    });

    it("問路還沒回來時連按兩次：一個分頁、一次問路、一個 session", async () => {
      let resolveRoute!: (r: sidecar.PiRoute) => void;
      vi.mocked(sidecar.fetchPiRoute).mockReturnValue(new Promise((r) => { resolveRoute = r; }));
      vi.mocked(sidecar.createSession).mockResolvedValue("v");
      const a = openPi();
      const b = openPi();
      resolveRoute(VAULT);
      await Promise.all([a, b]);
      expect(useAppStore.getState().tabs).toHaveLength(1);
      expect(sidecar.fetchPiRoute).toHaveBeenCalledTimes(1);
      expect(sidecar.createSession).toHaveBeenCalledTimes(1);
    });

    it("重啟保險室分頁：重新問路，回 normal 就開成普通 Pi", async () => {
      useAppStore.setState({ projects: [proj("/p/pa")], tabs: [{ id: "v", projectPath: "/p/pa", account: "work", title: "pa",
        sessionId: "sv", status: "ended", kind: "claude", agent: "pi", vault: { sessionId: "s-1", workspace: "pa" } }] });
      vi.mocked(sidecar.createSession).mockResolvedValue("n");
      vi.mocked(sidecar.closeSession).mockResolvedValue();
      await useAppStore.getState().restartTab("v");
      const tabs = useAppStore.getState().tabs;
      expect(tabs).toHaveLength(1);
      expect([tabs[0].agent, tabs[0].vault]).toEqual(["pi", undefined]);
      expect(sidecar.fetchPiRoute).toHaveBeenCalledWith(1234, "/p/pa");
    });

    // 重啟走 forceNew，但同一個保險室對話已經有活著的分頁時，再開一個就是第二個 agent 接同一個對話：聚焦那一頁
    it("重啟保險室分頁：同一個 session_id 已有活著的保險室分頁就聚焦它，不建 session", async () => {
      useAppStore.setState({ projects: [proj("/p/pa")], activeTabId: "old", tabs: [
        { id: "old", projectPath: "/p/pa", account: "work", title: "pa", sessionId: "so", status: "ended",
          kind: "claude", agent: "pi", vault: { sessionId: "s-1", workspace: "pa" } },
        { id: "live", projectPath: "/p/pa", account: "work", title: "pa", sessionId: "sl", status: "ready",
          kind: "claude", agent: "pi", vault: { sessionId: "s-1", workspace: "pa" } },
      ] });
      vi.mocked(sidecar.fetchPiRoute).mockResolvedValue(VAULT);
      vi.mocked(sidecar.createSession).mockResolvedValue("dup");
      vi.mocked(sidecar.closeSession).mockResolvedValue();
      await useAppStore.getState().restartTab("old");
      expect(sidecar.createSession).not.toHaveBeenCalled();
      expect(useAppStore.getState().activeTabId).toBe("live");
      expect(useAppStore.getState().tabs.map((t) => t.id)).toEqual(["live"]);
    });

    // 普通 Pi 的重啟照舊：forceNew 不去重，就算同專案還有一個活著的普通 Pi 分頁也建新的
    it("重啟普通 Pi 分頁：問路回 normal 時照舊建新 session，不聚焦兄弟分頁", async () => {
      useAppStore.setState({ projects: [proj("/p/pa")], activeTabId: "old", tabs: [
        { id: "old", projectPath: "/p/pa", account: "work", title: "pa", sessionId: "so", status: "ended", kind: "claude", agent: "pi" },
        { id: "sib", projectPath: "/p/pa", account: "work", title: "pa", sessionId: "ss", status: "ready", kind: "claude", agent: "pi" },
      ] });
      vi.mocked(sidecar.createSession).mockResolvedValue("n");
      vi.mocked(sidecar.closeSession).mockResolvedValue();
      await useAppStore.getState().restartTab("old");
      expect(sidecar.createSession).toHaveBeenCalledTimes(1);
      const tabs = useAppStore.getState().tabs;
      expect(tabs).toHaveLength(2);
      expect(useAppStore.getState().activeTabId).not.toBe("sib");
    });

    it("有同專案同帳號的 Pi 正在開時，重啟已結束的 Pi 分頁：分頁留著、不關 session", async () => {
      useAppStore.setState({ projects: [proj("/p/pa")], tabs: [{ id: "old", projectPath: "/p/pa", account: "work", title: "pa",
        sessionId: "so", status: "ended", kind: "claude", agent: "pi", vault: { sessionId: "s-1", workspace: "pa" } }] });
      let resolveRoute!: (r: sidecar.PiRoute) => void;
      vi.mocked(sidecar.fetchPiRoute).mockReturnValue(new Promise((r) => { resolveRoute = r; }));
      vi.mocked(sidecar.createSession).mockResolvedValue("v");
      vi.mocked(sidecar.closeSession).mockResolvedValue();
      const opening = openPi();
      await useAppStore.getState().restartTab("old");
      resolveRoute({ route: "normal" });
      await opening;
      expect(useAppStore.getState().tabs.some((t) => t.id === "old")).toBe(true);
      expect(sidecar.closeSession).not.toHaveBeenCalled();
    });

    it("session_id 為 null 的保險室：問路回來後 createSession 還沒完成時再按，不會多開一個", async () => {
      vi.mocked(sidecar.fetchPiRoute).mockResolvedValue({ route: "vault", session_id: null, workspace: "pa" });
      let resolveCreate!: (s: string) => void;
      vi.mocked(sidecar.createSession).mockReturnValue(new Promise<string>((r) => { resolveCreate = r; }));
      const a = openPi();
      await vi.waitFor(() => expect(sidecar.createSession).toHaveBeenCalledTimes(1));
      await openPi();
      resolveCreate("v");
      await a;
      expect(sidecar.createSession).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().tabs).toHaveLength(1);
    });

    it("saveVaultConfig／setVaultWorkspace 成功就換掉 config", async () => {
      const cfg = { version: 1, roots: [], accounts: {}, manual_projects: [], project_overrides: {}, ui: { theme: "dark" } };
      vi.mocked(sidecar.putVaultConfig).mockResolvedValue({ ...cfg, vault: { enabled: true } });
      await useAppStore.getState().saveVaultConfig({ enabled: true, repo: "/r", python: "/p", localai_home: "" });
      expect(sidecar.putVaultConfig).toHaveBeenCalledWith(1234, { enabled: true, repo: "/r", python: "/p", localai_home: "" });
      expect(useAppStore.getState().config?.vault).toEqual({ enabled: true });
      vi.mocked(sidecar.putVaultWorkspace).mockResolvedValue({ ...cfg, project_overrides: { "/p/pa": { vault_workspace: "x" } } });
      await useAppStore.getState().setVaultWorkspace("/p/pa", "x");
      expect(useAppStore.getState().config?.project_overrides["/p/pa"]).toEqual({ vault_workspace: "x" });
    });
  });
});

describe("調度分頁", () => {
  const justNow = () => (
    { port: 1234, link: useDispatchStore.getState().link, seq: 1, lang: "en" as const, wall: Date.now(), mono: performance.now() });
  const app = () => useAppStore.getState();
  const attach = (over: Partial<Parameters<ReturnType<typeof app>["attachSession"]>[0]> = {}) =>
    app().attachSession({
      sessionId: "s-w", projectPath: "/p/a", account: "work", title: "改登入頁",
      role: "worker", runId: "r1", ws: "w1", reattach: false, activate: false, ...over,
    });
  const dispatcher = { sessionId: "s-d", title: "總調度", role: "dispatcher", ws: null } as const;
  const isOperable = () => useDispatchStore.getState().isRunOperable("r1");

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.mocked(sidecar.createSession).mockResolvedValue("s-new");
    vi.mocked(sidecar.closeSession).mockResolvedValue();
    useAppStore.setState({
      port: 1234, projects: [proj("/p/a")], tabs: [], activeTabId: null, backendStatus: "up", pendingCloseTabId: null,
    });
    useDispatchStore.setState({
      failures: 0, sent: justNow(), localEnded: [], pendingEnds: [],
      data: { enabled: true, boot_id: "b1", runs: [{ run_id: "r1", active: true }] } as unknown as DispatchState,
    });
    setDispatcherClosedHandler((runId) => useDispatchStore.getState().endRunLocally(runId));   // 平常由輪詢掛載時登記
  });

  it("attachSession 不建立也不關閉 session，重複呼叫只有一個分頁", () => {
    const id = attach();
    expect(app().tabs).toEqual([{
      id, projectPath: "/p/a", account: "work", title: "改登入頁", sessionId: "s-w", status: "ready", kind: "claude",
      dispatch: { role: "worker", runId: "r1", ws: "w1", reattached: false },
    }]);
    expect(attach({ reattach: true })).toBe(id);
    app().setTabStatus(id, "offline");                       // 正在重連也算掛著
    expect(attach({ reattach: true })).toBe(id);
    expect(app().tabs).toHaveLength(1);
    expect(app().tabs[0].status).toBe("offline");            // 沒有動到還掛著的那個
    expect(app().tabs[0].dispatch?.reattached).toBe(false);
    expect(sidecar.createSession).not.toHaveBeenCalled();
    expect(sidecar.closeSession).not.toHaveBeenCalled();
  });

  it("attachSession：reattach 記在分頁上；activate 決定要不要切過去", () => {
    const first = attach({ ...dispatcher, activate: true });
    expect(app().activeTabId).toBe(first);
    const second = attach({ reattach: true });
    expect(app().activeTabId).toBe(first);
    expect(app().tabs.map((t) => t.dispatch?.reattached)).toEqual([false, true]);
    attach({ activate: true });                              // 已經掛著的也切得過去
    expect(app().activeTabId).toBe(second);
  });

  it("ended 的分頁：attachSession 改回 ready 並標成重新掛上，其他分頁不動", () => {
    const other = attach({ ...dispatcher });
    const id = attach();
    app().setTabStatus(id, "ended");
    app().setTabStatus(other, "ended");
    expect(attach()).toBe(id);
    expect(app().tabs.map((t) => [t.id, t.status, t.dispatch?.reattached])).toEqual([
      [other, "ended", false], [id, "ready", true]]);
    expect(sidecar.createSession).not.toHaveBeenCalled();
    expect(sidecar.closeSession).not.toHaveBeenCalled();
  });

  it("isDispatchMounted：有分頁而且是 ready 或 offline 才算掛著", () => {
    expect(isDispatchMounted(app().tabs, "s-w")).toBe(false);
    const id = attach();
    const seen = (["ready", "offline", "ended", "error"] as Tab["status"][]).map((status) => {
      app().setTabStatus(id, status);
      return isDispatchMounted(app().tabs, "s-w");
    });
    expect(seen).toEqual([true, true, false, false]);
    expect(isDispatchMounted(app().tabs, "s-other")).toBe(false);
  });

  it("從專案開一般分頁：不會被帶到調度分頁，之後的去重照舊", async () => {
    attach({ activate: true });
    await app().openTab(proj("/p/a"));
    expect(app().tabs).toHaveLength(2);
    const ordinary = app().tabs[1];
    expect([ordinary.sessionId, ordinary.dispatch]).toEqual(["s-new", undefined]);
    await app().openTab(proj("/p/a"));
    expect(app().tabs).toHaveLength(2);
    expect(app().activeTabId).toBe(ordinary.id);
  });

  it("restartTab 對調度分頁：分頁還在、沒有呼叫 closeSession、沒有呼叫 createSession", async () => {
    const id = attach();
    app().setTabStatus(id, "ended");
    await app().restartTab(id);
    expect(app().tabs.map((t) => t.id)).toEqual([id]);
    expect(sidecar.closeSession).not.toHaveBeenCalled();
    expect(sidecar.createSession).not.toHaveBeenCalled();
  });

  it("關閉工作分頁：關它的程式一次，run 不受影響", async () => {
    const fetched = vi.fn(async (..._args: [string, RequestInit]) => (
      { ok: true, status: 200, json: async () => ({ closed: "s-w" }) }) as unknown as Response);
    vi.stubGlobal("fetch", fetched);
    attach({ ...dispatcher });
    const id = attach();
    expect(isOperable()).toBe(true);
    await app().closeTab(id);
    vi.unstubAllGlobals();
    expect(fetched.mock.calls.map(([url, init]) => [init.method, new URL(url).pathname])).toEqual([["DELETE", "/api/sessions/s-w"]]);
    expect(sidecar.closeSession).not.toHaveBeenCalled();
    expect(isOperable()).toBe(true);
    expect(app().tabs).toHaveLength(1);
  });

  it("關閉總調度分頁：分頁消失之前就先結束這一輪，不呼叫 closeSession；已經斷線的也一樣", async () => {
    for (const status of ["ready", "ended"] as const) {
      useDispatchStore.setState({ localEnded: [], pendingEnds: [] });
      const id = attach({ ...dispatcher });
      app().setTabStatus(id, status);
      expect(isOperable()).toBe(true);
      const seen: boolean[] = [];
      const stop = useAppStore.subscribe(() => seen.push(isOperable()));
      await app().closeTab(id);
      stop();
      expect(seen).toEqual([false]);
      expect(app().tabs).toHaveLength(0);
    }
    expect(sidecar.closeSession).not.toHaveBeenCalled();
  });

  describe("按下關閉要不要先確認", () => {
    /** 按關閉；回有沒有跳確認。跳了就不能動到分頁與這一輪 */
    const asks = (over: Partial<Tab>, args: Parameters<typeof attach>[0]) => {
      useAppStore.setState({ tabs: [], pendingCloseTabId: null });
      const id = attach(args);
      useAppStore.setState({ tabs: app().tabs.map((t) => ({ ...t, ...over })) });
      app().requestCloseTab(id);
      const isAsking = app().pendingCloseTabId === id;
      expect(app().tabs).toHaveLength(isAsking ? 1 : 0);
      return isAsking;
    };
    const setRuns = (runs: { run_id: string; alive: boolean }[] | null) => useDispatchStore.setState({
      sent: justNow(), data: runs && { enabled: true, boot_id: "b1", runs: runs.map((r) => ({
        run_id: r.run_id, active: r.alive, dispatcher: { alive: r.alive } })) } as unknown as DispatchState,
    });

    it("總調度：程序還在，不管連線狀態都先確認，這一輪沒有被結束", () => {
      setRuns([{ run_id: "r1", alive: true }]);
      for (const status of ["ready", "offline", "ended"] as const) {
        expect(asks({ status }, dispatcher), status).toBe(true);
        expect(isOperable(), status).toBe(true);
      }
    });

    it("總調度：狀態還沒讀到、或找不到這一輪，當成還在，先確認", () => {
      for (const runs of [null, [], [{ run_id: "r2", alive: false }]]) {
        setRuns(runs);
        expect(asks({ status: "ended" }, dispatcher), JSON.stringify(runs)).toBe(true);
      }
    });

    it("總調度：狀態說程序結束了，或 sidecar 重啟過（sessionId 清掉），直接關", () => {
      setRuns([{ run_id: "r1", alive: false }]);
      expect(asks({ status: "ready" }, dispatcher)).toBe(false);
      expect(asks({ status: "ended" }, dispatcher)).toBe(false);
      setRuns(null);
      expect(asks({ status: "ended", sessionId: null }, dispatcher)).toBe(false);
    });

    it("工作分頁：跟一般 claude 分頁一樣，只有 ready 確認", () => {
      setRuns([{ run_id: "r1", alive: true }]);
      expect((["ready", "offline", "ended"] as const).map((status) => asks({ status }, {}))).toEqual([true, false, false]);
      setRuns([{ run_id: "r1", alive: false }]);           // 總調度結束了也不影響
      expect(asks({ status: "ready" }, {})).toBe(true);
    });
  });
});

// 調度分頁共用 closeTab／restartTab：這一組釘住一般分頁真的送出哪些請求、什麼時候送。
// 用真的 sidecar 函式走到假的 fetch，網址與內容才驗得到
describe("一般分頁關閉與重啟送出的請求", () => {
  const app = () => useAppStore.getState();
  const mocked = [sidecar.closeSession, sidecar.createSession, sidecar.fetchPiRoute] as const;
  const vaultRoute = { route: "vault", session_id: "v-1", workspace: "proj-a" };
  let requests: string[][];                            // [方法, 網址, 內容]；沒有內容的只有前兩個
  let tabsAtRequest: string[][];                       // 送出每個請求的當下，還有哪些分頁
  let closing: Promise<void>;                          // 關閉的請求等它才回應
  let piRoute: object;
  const notified = vi.fn();

  beforeEach(async () => {
    vi.clearAllMocks();
    const actual = await vi.importActual<typeof import("../lib/sidecar")>("../lib/sidecar");
    vi.mocked(sidecar.closeSession).mockImplementation(actual.closeSession);
    vi.mocked(sidecar.createSession).mockImplementation(actual.createSession);
    vi.mocked(sidecar.fetchPiRoute).mockImplementation(actual.fetchPiRoute);
    requests = [];
    tabsAtRequest = [];
    closing = Promise.resolve();
    piRoute = { route: "normal" };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      requests.push([method, url, ...(init?.body ? [JSON.parse(init.body as string)] : [])]);
      tabsAtRequest.push(app().tabs.map((t) => t.id));
      if (method === "DELETE") await closing;
      const body = url.includes("/api/pi/") ? piRoute : { session_id: "s-new" };
      return { ok: true, status: 200, json: async () => body } as Response;
    }));
    setDispatcherClosedHandler(notified);
  });
  afterEach(() => {
    mocked.forEach((fn) => vi.mocked(fn as () => unknown).mockReset());
    vi.unstubAllGlobals();
  });

  const BASE = "http://127.0.0.1:4321/api";
  const CLOSE = ["DELETE", `${BASE}/sessions/s-old`];
  const ASK = ["POST", `${BASE}/pi/route`, { path: "/p/a" }];   // Pi 開分頁前先問路
  const create = (body: object) => ["POST", `${BASE}/sessions`, { path: "/p/a", account: "work", ...body }];
  // 名稱、分頁、重啟時關掉舊的之後要送出的請求
  const KINDS: [string, Partial<Tab>, unknown[][]][] = [
    ["claude", { kind: "claude" }, [create({ kind: "claude" })]],
    ["終端機", { kind: "terminal" }, [create({ kind: "terminal" })]],
    ["Pi", { kind: "claude", agent: "pi" }, [ASK, create({ kind: "claude", agent: "pi", pi_route: "normal" })]],
    ["保險室 Pi", { kind: "claude", agent: "pi", vault: { sessionId: "v-1", workspace: "proj-a" } }, [ASK, create({
      kind: "claude", agent: "pi", pi_route: "vault", pi_session_id: "v-1", pi_workspace: "proj-a" })]],
  ];
  const put = (over: Partial<Tab>) => useAppStore.setState({
    port: 4321, projects: [proj("/p/a")], activeTabId: "old", piRouteChecking: [],
    tabs: [
      { id: "other", projectPath: "/p/b", account: "work", title: "b", sessionId: "s-other", status: "ready", kind: "claude" },
      { id: "old", projectPath: "/p/a", account: "work", title: "a", sessionId: "s-old", status: "ready", kind: "claude", ...over },
    ],
  });

  it.each(KINDS)("關閉%s分頁：先移除分頁，再送一次關閉；沒有通知調度", async (_name, over) => {
    for (const status of ["ready", "offline", "ended"] as const) {
      requests = [];
      tabsAtRequest = [];
      put({ ...over, status });
      await app().closeTab("old");
      expect(requests, status).toEqual([CLOSE]);
      expect(tabsAtRequest, status).toEqual([["other"]]);
    }
    expect(notified).not.toHaveBeenCalled();
  });

  it("上面用來看有沒有通知的那條線，關總調度分頁時是通的", async () => {
    put({ dispatch: { role: "dispatcher", runId: "r1", ws: null, reattached: false } });
    await app().closeTab("old");
    expect(notified.mock.calls).toEqual([["r1"]]);
    expect(requests).toEqual([]);
  });

  it.each(KINDS)("重啟%s分頁：先關舊的 session，關完才建新的，各一次", async (_name, over, afterClose) => {
    put({ ...over, status: "ended" });
    if (over.vault) piRoute = vaultRoute;
    let finishClosing!: () => void;
    closing = new Promise((r) => { finishClosing = r; });
    const restarting = app().restartTab("old");
    await new Promise((r) => setTimeout(r));
    expect(requests).toEqual([CLOSE]);                   // 舊的還沒關完，什麼都還沒開
    finishClosing();
    await restarting;
    expect(requests).toEqual([CLOSE, ...afterClose]);
    expect(app().tabs.map((t) => t.sessionId)).toEqual(["s-other", "s-new"]);
    expect(notified).not.toHaveBeenCalled();
  });
});
