import { create } from "zustand";
import { nextBackendState, type BackendStatus } from "../lib/backendStatus";
import { dispatcherRunId, isDispatcherGone, needsCloseConfirm } from "../lib/liveTab";
import { reorderTabs, insertTabAdjacent } from "../lib/tabOrder";
import { findReusablePiTab, isPiErrorTab } from "../lib/piTabs";
// 這三個是循環匯入：模組頂層都不能用到對方
import { notifyConnectionChanged, notifyDispatcherClosed } from "../lib/dispatchPoll";
import { closeWorker } from "../lib/dispatchWork";
import { useDispatchStore, type Moment } from "./useDispatchStore";
import {
  Project,
  AppConfigData,
  SubscriptionItem,
  createSession,
  closeSession,
  fetchProjects,
  fetchConfig,
  addRoot,
  removeRoot,
  setRootAccount,
  addManualProject,
  removeManualProject,
  setProjectOverride,
  clearProjectOverride,
  onboard,
  addAccount,
  setAccountConfigDir,
  setAccountLabel,
  removeAccount,
  putSubscriptions,
  fetchPiRoute,
  putVaultConfig,
  putVaultWorkspace,
  type VaultConfig,
  type PiRoute,
  waitForSidecarPort,
  waitForSidecarToken,
  setAuthToken,
  fetchHealth,
  restartSidecar,
  type AgentKind,
} from "../lib/sidecar";

// loadProjects 的 request-id：只套用最新一次 loadProjects 的結果，
// 防並發 config 寫入各自觸發的 loadProjects 互相蓋成 stale（Codex review）。
let loadProjectsSeq = 0;

// 啟動序列的去重閘（design §4.1.2）。module scope 而非 store 欄位——它是「有沒有一次執行
// 正在進行」的執行期事實，不是 UI 要訂閱的狀態。
//
// StrictMode 下 effect 會跑兩次，沒有它第二次呼叫會把已 ready 的狀態打回 running、splash 閃
// 第二次。回傳「同一個 promise 物件」而非 null，兩個呼叫端才會拿到相同答案、firstRun 不會漏。
let bootstrapInFlight: Promise<BootstrapResult | null> | null = null;

// Pi 開分頁前的問路正在進行的 key（專案＋帳號）。問路要約一秒，期間分頁還沒建出來、去重看不到，
// 連按兩下就會各自問路、各自起一個保險室 agent；已在裡面就直接放掉第二次點擊。
const piRouteInFlight = new Set<string>();
const piInFlightKey = (projectPath: string, account: string) => `${projectPath}\u0000${account}`;

export interface BootstrapResult {
  firstRun: boolean;
  /** loadProjects 的非致命失敗原文；由 App 承接顯示，不進 store（design §4.1.4）。 */
  projectsError: string | null;
}

export type StartupPhase = "running" | "ready" | "failed";

export interface Tab {
  id: string; // 前端產生的 tab id（非 sessionId）
  projectPath: string;
  account: string;
  title: string;
  sessionId: string | null; // null = 建立中
  status: "creating" | "ready" | "error" | "offline" | "ended";
  kind: "claude" | "terminal" | "dashboard" | "memory" | "tasks" | "dispatch"; // 分頁種類：claude session、純終端機 shell、觀測儀表板、記憶面板、待辦面板或調度面板
  /** kind=claude 跑哪個 agent（spec 2026-10-29 §5.1）。不填＝claude：舊分頁與既有測試不必改 */
  agent?: AgentKind;
  error?: string;
  /** 建立 session 失敗時後端的判別碼（`SessionError.code`）；Workspace 據此映射 i18n 文案，沒有對應文案才退回 `error` 原文 */
  errorCode?: string;
  /** 經地端 AI 工作站開的保險室 Pi 分頁（沒有＝普通分頁）。`sessionId` 是問路時對得上的對話，null＝全新 */
  vault?: { sessionId: string | null; workspace: string };
  /** 調度建立的分頁（沒有＝一般分頁）。session 由 sidecar 開好才掛上來，這裡不建立也不重啟。
   *  `reattached`＝掛到已經跑了一陣子的程序上：新的終端機沒看過它先前的輸出，要重畫一次。
   *  `launchedAt`＝第一次掛上的，開工是什麼時候送出的：太久才連上，開頭的輸出可能已經丟了，一樣要重畫 */
  dispatch?: { role: "dispatcher" | "worker"; runId: string; ws: string | null; reattached: boolean; launchedAt?: Moment };
  activity?: "working" | "idle"; // 就緒後忙碌態（best-effort，只在 status==="ready" 有意義）
}

/** 純前端分頁：沒有 session，關閉、重啟與 sidecar 重啟都不處理它。 */
function isPanelKind(kind: Tab["kind"]): kind is "dashboard" | "memory" | "tasks" | "dispatch" {
  return kind === "dashboard" || kind === "memory" || kind === "tasks" || kind === "dispatch";
}

/** `ended` 不算掛著：可能只是連線斷了，程序還在，要能重新掛上。 */
export function isDispatchMounted(tabs: Tab[], sessionId: string): boolean {
  return tabs.some((t) => t.sessionId === sessionId && (t.status === "ready" || t.status === "offline"));
}

interface AttachSessionArgs {
  sessionId: string;
  projectPath: string;
  account: string;
  title: string;
  role: "dispatcher" | "worker";
  runId: string;
  ws: string | null;
  reattach: boolean;
  /** 第一次掛上才給。 */
  launchedAt?: Moment;
  activate: boolean;
}

interface AppState {
  port: number | null;
  projects: Project[];
  /** 專案清單至少成功載入過一次（票 13）。`projects` 是空陣列時分不出「沒有專案」與「從沒讀到」
   *  ——啟動時專案掃描失敗、還沒重新掃描時，它就是初始的 `[]`。之後的重新載入失敗不撤回：
   *  那時 `projects` 留著的是上一次讀到的真實清單。 */
  projectsLoaded: boolean;
  tabs: Tab[];
  activeTabId: string | null;
  config: AppConfigData | null;
  backendStatus: BackendStatus;
  backendOkStreak: number;
  startup: StartupPhase;
  /** 啟動失敗的技術原文（英文）；只餵 Splash 的「詳細資訊」與 console，不進文案插值。 */
  startupError: string | null;
  bootstrap: (opts?: { restart?: boolean }) => Promise<BootstrapResult | null>;
  permissionError: boolean;
  claudeFound: boolean;
  pendingCloseTabId: string | null;
  isCovered: boolean; // 開工確認框以外的框開著：調度面板的操作都不算
  modalOpen: boolean; // 任一 modal（isCovered 的那些，加上開工確認框）開啟＝true；拖檔 drop gate 用
  floatChanges: number; // 小提示、橫幅、右鍵選單出現、消失、換了狀態的次數（useFloatNote）：調度面板用來判斷底下的按鈕剛露出來
  piRouteChecking: string[]; // Pi 正在問路的專案路徑：這段時間還沒有分頁，側欄專案列靠它轉圈
  setModalOpen: (open: boolean) => void;
  setClaudeFound: (found: boolean) => void;
  setPort: (port: number) => void;
  loadProjects: () => Promise<void>;
  openTab: (project: Project, accountOverride?: string, kind?: "claude" | "terminal", forceNew?: boolean, agent?: AgentKind) => Promise<void>;
  /** 替調度已經開好的 session 掛一個分頁，回 tabId；同一個 session 只會有一個分頁。 */
  attachSession: (args: AttachSessionArgs) => string;
  openDashboard: () => void;
  openMemory: () => void;
  openTasks: () => void;
  openDispatch: () => void;
  closeTab: (tabId: string) => Promise<void>;
  requestCloseTab: (tabId: string) => void;
  setPendingCloseTab: (tabId: string | null) => void;
  recordHealth: (ok: boolean) => void;
  setBackendStatus: (status: BackendStatus) => void;
  setActive: (tabId: string) => void;
  reorderTabs: (activeId: string, overId: string) => void;
  setTabStatus: (tabId: string, status: Tab["status"]) => void;
  setTabActivity: (tabId: string, activity: "working" | "idle" | undefined) => void;
  restartTab: (tabId: string) => Promise<void>;
  markAllTabsEnded: () => void;
  loadConfig: () => Promise<void>;
  addRoot: (path: string, account: string) => Promise<void>;
  removeRoot: (path: string) => Promise<void>;
  setRootAccount: (path: string, account: string) => Promise<void>;
  addManual: (path: string, account: string) => Promise<void>;
  removeManual: (path: string) => Promise<void>;
  setProjectAccount: (path: string, account: string) => Promise<void>;
  clearProjectAccount: (path: string) => Promise<void>;
  completeOnboarding: (roots: { path: string; default_account: string }[]) => Promise<void>;
  addAccount: (key: string, configDir: string, label: string) => Promise<void>;
  setAccountConfigDir: (key: string, configDir: string) => Promise<void>;
  setAccountLabel: (key: string, label: string) => Promise<void>;
  removeAccount: (key: string, reassignTo?: string) => Promise<void>;
  saveSubscriptions: (subs: SubscriptionItem[]) => Promise<void>;
  saveVaultConfig: (cfg: VaultConfig) => Promise<void>;
  setVaultWorkspace: (path: string, workspace: string) => Promise<void>;
}

export const useAppStore = create<AppState>((set, get) => ({
  port: null,
  projects: [],
  projectsLoaded: false,
  tabs: [],
  activeTabId: null,
  config: null,
  backendStatus: "up",
  backendOkStreak: 0,
  permissionError: false,
  claudeFound: true,
  pendingCloseTabId: null,
  modalOpen: false,
  isCovered: false,
  floatChanges: 0,
  piRouteChecking: [],
  // 初始即 running（不設 idle）：app 一掛載就在跑序列，多一個 idle 只會讓 Splash 有一幀
  // 渲染在「什麼都還沒開始」的狀態。
  startup: "running",
  startupError: null,

  // 啟動序列：取 port → token → health → config →（首次跳過／否則載專案）。design §4.1。
  //
  // ⚠ 刻意不是 async 函式：async 的 `return bootstrapInFlight` 會產生一個「採納」該結果的新
  // promise，identity 不再相等，去重就失效了。
  bootstrap: (opts) => {
    if (bootstrapInFlight) return bootstrapInFlight;

    const run = async (): Promise<BootstrapResult | null> => {
      try {
        // ⚠ 狀態必須在 restart 之前就切走：restartSidecar 在 Rust 端同步等新 port、最長 30s，
        // 若等它回來才設 running，這段期間 startup 仍是 failed，Splash 會一直顯示「可按的重試」
        // 而不是 disabled 的「重試中…」——使用者無從判斷操作有沒有被受理，還會連點。
        // ⚠ 狀態必須在 restart 之前就切走：restartSidecar 在 Rust 端同步等新 port、最長 30s，
        // 若等它回來才設 running，這段期間 startup 仍是 failed，Splash 會一直顯示「可按的重試」
        // 而不是 disabled 的「重試中…」——使用者無從判斷操作有沒有被受理，還會連點。
        set({ startup: "running", startupError: null });
        // 重試才 restart：先 kill 殘屍再重 spawn，失敗會立即回 Err（不空等 30s）
        if (opts?.restart) await restartSidecar();

        const port = await waitForSidecarPort();
        const token = await waitForSidecarToken();
        setAuthToken(token);
        const health = await fetchHealth(port);
        set({ claudeFound: health.claude_found });
        // 最後才設 port → 觸發 5s health poll 的 effect 時 token 必已 set
        set({ port });
        await get().loadConfig();

        const firstRun = get().config?.is_first_run === true;
        let projectsError: string | null = null;
        if (!firstRun) {
          // 專案掃描失敗不致命：config 已載入，設定頁與加根目錄都還走得通。
          // 升級成滿版阻斷會比現況更糟，所以在這裡局部攔下、由回傳值帶給 App 顯示 banner。
          try {
            await get().loadProjects();
          } catch (e) {
            console.error("loadProjects 失敗（不阻斷啟動）", e);
            projectsError = String(e);
          }
        }
        set({ startup: "ready" });
        return { firstRun, projectsError };
      } catch (e) {
        console.error("啟動序列失敗", e);
        set({ startup: "failed", startupError: String(e) });
        return null;
      }
    };

    // 存的是 .finally() 之後的 promise，identity 才與呼叫端拿到的一致；
    // 且只在 identity 相符時清除——否則會清掉別人的那一輪，或讓下一次重試撿到舊結果。
    let p: Promise<BootstrapResult | null>;
    p = run().finally(() => {
      if (bootstrapInFlight === p) bootstrapInFlight = null;
    });
    bootstrapInFlight = p;
    return p;
  },

  setPort: (port) => set({ port }),

  loadProjects: async () => {
    const port = get().port;
    if (port == null) return;
    const seq = ++loadProjectsSeq;
    const { projects, permissionError } = await fetchProjects(port);
    if (seq === loadProjectsSeq) set({ projects, permissionError, projectsLoaded: true }); // 只套用最新一次（防並發 stale）
  },

  openTab: async (project, accountOverride, kind = "claude", forceNew = false, agent = "claude") => {
    const { port } = get();
    if (port == null) return;
    const account = accountOverride ?? project.account;
    const isPiOpen = kind === "claude" && agent === "pi";
    // Pi 開分頁先問路（保險室開關開著時可能走地端工作站）。從問路到 session 建好都算進行中：
    // 問路要約一秒、分頁還沒建出來，去重看不到它，連按兩下會各自問路、各自起一個保險室 agent。
    const inFlightKey = piInFlightKey(project.path, account);
    if (isPiOpen) {
      if (piRouteInFlight.has(inFlightKey)) return;
      piRouteInFlight.add(inFlightKey);
    }
    try {
      let route: PiRoute | undefined;
      if (isPiOpen) {
        // 只包住問路：問路一結束（成功或失敗）就拿掉，之後有分頁或錯誤分頁可看
        set((s) => ({ piRouteChecking: [...s.piRouteChecking, project.path] }));
        try {
          route = await fetchPiRoute(port, project.path);
        } catch (e) {
          // 問路失敗：不建 session，開一個帶判別碼的錯誤分頁（文案由 Workspace 依 errorCode 映射）
          const code = (e as { code?: unknown } | null)?.code;
          const errId = crypto.randomUUID();
          set((s) => ({
            tabs: [
              ...s.tabs.filter((t) => !isPiErrorTab(t, project.path, account)),
              { id: errId, projectPath: project.path, account, title: project.name, sessionId: null,
                status: "error", kind: "claude", agent: "pi",
                error: String(e), errorCode: typeof code === "string" ? code : undefined },
            ],
            activeTabId: errId,
          }));
          return;
        } finally {
          // 只拿掉自己這一筆：同一個專案可能還有另一筆問路在途（例如另一個帳號的分頁正在重啟）
          set((s) => {
            const i = s.piRouteChecking.indexOf(project.path);
            return { piRouteChecking: s.piRouteChecking.filter((_, j) => j !== i) };
          });
        }
        // 保險室有對得上的 session_id 時，forceNew（重啟）也要先找：同一個對話已有活著的分頁，
        // 再開就是第二個 agent 接同一個保險室對話。普通 Pi 的 forceNew 照舊不去重
        if (!forceNew || (route.route === "vault" && route.session_id !== null)) {
          const existing = findReusablePiTab(get().tabs, project.path, account, route);
          if (existing) {
            set((s) => ({
              // 同時換掉舊的錯誤分頁（票 49）
              tabs: s.tabs.filter((t) => !isPiErrorTab(t, project.path, account)),
              activeTabId: existing.id,
            }));
            return;
          }
        }
        // 沒有可聚焦的分頁：同專案同帳號的舊錯誤分頁沒有 session，由下面新開的分頁取代
        set((s) => ({ tabs: s.tabs.filter((t) => !isPiErrorTab(t, project.path, account)) }));
      } else if (kind === "claude" && !forceNew) {
        // claude 去重（同專案同帳號同 agent 聚焦既有）；terminal 不去重、每次都開新分頁（spec §1.3/1.4）。
        // 去重 key 含 agent：否則同專案開 Pi 會搶走既有的 Claude 分頁（Pi spec §6.2 #14）。
        // forceNew（右鍵「開新 claude 視窗」/重啟）跳過去重，強制建新分頁與新 session。
        // 調度分頁不算：使用者要的是這個專案的一般分頁
        const sameKey = (t: Tab) => t.kind === "claude" && !t.dispatch && t.projectPath === project.path
          && t.account === account && (t.agent ?? "claude") === agent;
        // error 分頁不算「既有」：帶回去只會看到同一句舊錯誤，使用者裝好 pi 重試卻像沒效（票 49）
        const existing = get().tabs.find((t) => sameKey(t) && t.status !== "error");
        if (existing) {
          set({ activeTabId: existing.id });
          return;
        }
        // 同 key 的 error 分頁沒有 session，直接拿掉，由下面新開的分頁取代
        if (get().tabs.some((t) => sameKey(t) && t.status === "error")) {
          set((s) => ({ tabs: s.tabs.filter((t) => !(sameKey(t) && t.status === "error")) }));
        }
      }
      const id = crypto.randomUUID();
      const tab: Tab = {
        id,
        projectPath: project.path,
        account,
        title: project.name,
        sessionId: null,
        status: "creating",
        kind,
        // 只有 Pi 分頁帶 agent；claude 不填（與舊分頁同形），wire 上也只在 pi 時送 agent
        ...(kind === "claude" && agent === "pi" ? { agent } : {}),
        ...(route?.route === "vault" ? { vault: { sessionId: route.session_id, workspace: route.workspace } } : {}),
      };
      // terminal 分頁插到同專案分頁群尾端（需求 2）；其餘（claude）維持末端
      set((s) => ({
        tabs: kind === "terminal" ? insertTabAdjacent(s.tabs, tab) : [...s.tabs, tab],
        activeTabId: id,
      }));
      try {
        const sessionId = await createSession(port, {
          path: project.path, account, kind,
          ...(tab.agent ? { agent: tab.agent } : {}),
          ...(route ? { piRoute: route } : {}),
        });
        // 若 tab 在建立期間已被關閉，補清這個剛建好的 session（防 orphan，審查 round 1 HIGH）
        if (!get().tabs.some((t) => t.id === id)) {
          await closeSession(port, sessionId);
          return;
        }
        set((s) => ({
          tabs: s.tabs.map((t) =>
            t.id === id ? { ...t, sessionId, status: "ready" } : t,
          ),
        }));
      } catch (e) {
        // tab 還在才標 error（已關閉就無需處理）
        if (get().tabs.some((t) => t.id === id)) {
          // 判別碼用鴨子型別取（不用 instanceof SessionError：測試會把 ../lib/sidecar 整個 mock 掉）
          const code = (e as { code?: unknown } | null)?.code;
          set((s) => ({
            tabs: s.tabs.map((t) =>
              t.id === id ? { ...t, status: "error", error: String(e), errorCode: typeof code === "string" ? code : undefined } : t,
            ),
          }));
        }
      }
    } finally {
      if (isPiOpen) piRouteInFlight.delete(inFlightKey);
    }
  },

  attachSession: ({ sessionId, projectPath, account, title, role, runId, ws, reattach, launchedAt, activate }) => {
    const { tabs } = get();
    const existing = tabs.find((t) => t.sessionId === sessionId);
    const id = existing?.id ?? crypto.randomUUID();
    let next = tabs;
    if (!existing) {
      next = [...tabs, { id, projectPath, account, title, sessionId, status: "ready", kind: "claude",
                         dispatch: { role, runId, ws, reattached: reattach, launchedAt } }];
    } else if (!isDispatchMounted(tabs, sessionId)) {
      // Terminal 在 ended 時已經卸載；改回 ready，Workspace 就會重新掛上、重新連線
      next = tabs.map((t) => (t.id === id
        ? { ...t, status: "ready", dispatch: { role, runId, ws, reattached: true } } : t));
    }
    set({ tabs: next, ...(activate ? { activeTabId: id } : {}) });
    return id;
  },

  openDashboard: () => {
    // 單例：已開啟則 focus（與 claude tab 同專案去重同精神）
    const existing = get().tabs.find((t) => t.kind === "dashboard");
    if (existing) { set({ activeTabId: existing.id }); return; }
    const id = `dash-${Date.now()}`;
    set((s) => ({
      tabs: [...s.tabs, { id, projectPath: "", account: "", title: "", sessionId: null,
                          status: "ready", kind: "dashboard" } as Tab],
      activeTabId: id,
    }));
  },

  openMemory: () => {
    // 單例：已開啟則 focus（鏡像 openDashboard，純前端 tab、無 session）
    const existing = get().tabs.find((t) => t.kind === "memory");
    if (existing) { set({ activeTabId: existing.id }); return; }
    const id = `mem-${Date.now()}`;
    set((s) => ({
      tabs: [...s.tabs, { id, projectPath: "", account: "", title: "", sessionId: null,
                          status: "ready", kind: "memory" } as Tab],
      activeTabId: id,
    }));
  },

  openTasks: () => {
    // 單例：已開啟則 focus（鏡像 openMemory，純前端 tab、無 session）
    const existing = get().tabs.find((t) => t.kind === "tasks");
    if (existing) { set({ activeTabId: existing.id }); return; }
    const id = `tasks-${Date.now()}`;
    set((s) => ({
      tabs: [...s.tabs, { id, projectPath: "", account: "", title: "", sessionId: null,
                          status: "ready", kind: "tasks" } as Tab],
      activeTabId: id,
    }));
  },

  openDispatch: () => {
    // 單例、純前端分頁。跟調度的終端機分頁（tab.dispatch）是兩回事
    const existing = get().tabs.find((t) => t.kind === "dispatch");
    if (existing) { set({ activeTabId: existing.id }); return; }
    const id = `dispatch-${Date.now()}`;
    set((s) => ({
      tabs: [...s.tabs, { id, projectPath: "", account: "", title: "", sessionId: null,
                          status: "ready", kind: "dispatch" } as Tab],
      activeTabId: id,
    }));
  },

  loadConfig: async () => {
    const port = get().port;
    if (port == null) return;
    set({ config: await fetchConfig(port) });
  },
  addRoot: async (path, account) => {
    const port = get().port;
    if (port == null) return;
    set({ config: await addRoot(port, path, account) });
    await get().loadProjects();
  },
  removeRoot: async (path) => {
    const port = get().port;
    if (port == null) return;
    set({ config: await removeRoot(port, path) });
    await get().loadProjects();
  },
  setRootAccount: async (path, account) => {
    const port = get().port;
    if (port == null) return;
    set({ config: await setRootAccount(port, path, account) });
    await get().loadProjects();
  },
  addManual: async (path, account) => {
    const port = get().port;
    if (port == null) return;
    set({ config: await addManualProject(port, path, account) });
    await get().loadProjects();
  },
  removeManual: async (path) => {
    const port = get().port;
    if (port == null) return;
    set({ config: await removeManualProject(port, path) });
    await get().loadProjects();
  },
  setProjectAccount: async (path, account) => {
    const port = get().port;
    if (port == null) return;
    set({ config: await setProjectOverride(port, path, account) });
    await get().loadProjects();
  },
  clearProjectAccount: async (path) => {
    const port = get().port;
    if (port == null) return;
    set({ config: await clearProjectOverride(port, path) });
    await get().loadProjects();
  },
  completeOnboarding: async (roots) => {
    const port = get().port;
    if (port == null) return;
    set({ config: await onboard(port, roots) });
    await get().loadProjects();
  },
  addAccount: async (key, configDir, label) => {
    const port = get().port;
    if (port == null) return;
    set({ config: await addAccount(port, key, configDir, label) });
    await get().loadProjects();
  },
  setAccountConfigDir: async (key, configDir) => {
    const port = get().port;
    if (port == null) return;
    set({ config: await setAccountConfigDir(port, key, configDir) });
    await get().loadProjects(); // config_dir 影響 recent 掃描
  },
  setAccountLabel: async (key, label) => {
    const port = get().port;
    if (port == null) return;
    set({ config: await setAccountLabel(port, key, label) });
    // label 純顯示、不影響掃描，不需 loadProjects
  },
  removeAccount: async (key, reassignTo) => {
    const port = get().port;
    if (port == null) return;
    set({ config: await removeAccount(port, key, reassignTo) });
    await get().loadProjects(); // 級聯 reassign 改了 account 分組
  },
  saveSubscriptions: async (subs) => {
    const port = get().port;
    if (port == null) return;
    set({ config: await putSubscriptions(port, subs) });
  },
  // 失敗往上拋，由設定頁元件映射成畫面文字（判別碼在 VaultError.code）
  saveVaultConfig: async (cfg) => {
    const port = get().port;
    if (port == null) return;
    set({ config: await putVaultConfig(port, cfg) });
  },
  setVaultWorkspace: async (path, workspace) => {
    const port = get().port;
    if (port == null) return;
    set({ config: await putVaultWorkspace(port, path, workspace) });
  },

  closeTab: async (tabId) => {
    const { port, tabs, activeTabId } = get();
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) return;
    const closingRun = dispatcherRunId(tab);
    // 要在分頁消失之前：關掉的那一刻起，這一輪就不能再開工。連線斷掉（ended）不走這裡，那不是使用者要結束
    if (closingRun !== null) notifyDispatcherClosed(closingRun);
    // 先移 tab（UI 即時）；active 落到最後一個剩下的 tab
    const remaining = tabs.filter((t) => t.id !== tabId);
    const newActive =
      activeTabId === tabId
        ? (remaining[remaining.length - 1]?.id ?? null)
        : activeTabId;
    // 先移 tab（UI 即時）；兩類 tab 均需此 set，故提前執行後再依種類決定後續
    set({ tabs: remaining, activeTabId: newActive });
    if (isPanelKind(tab.kind)) {
      // 純前端 tab：不打 closeSession，移除後直接結束
      return;
    }
    if (closingRun !== null) return;   // sidecar 結束這一輪時會先撤銷角色、再關 session；這裡先關就顛倒了
    // async 關 session（claude 子進程）；creating 中的 tab 由 openTab resolve 後補清
    if (port != null && tab.sessionId) {
      // 工作清單也要知道正在關：關的途中不能讓人又掛上去
      await (tab.dispatch ? closeWorker : closeSession)(port, tab.sessionId);
    }
  },

  // 關閉守門：只要分頁是「作用中的 session」(status==="ready" && sessionId) 就攔下、跳確認框。這涵蓋
  // AI 處理中 / 回覆完成 / 等待選擇(權限提示) / 等待輸入——這些都是 ready 子狀態，誤關任一都會殺掉 claude
  // 子進程、丟掉當前進度，故一律先確認。offline(ws 斷線重連中) / ended / 無 session → 直接關，不確認
  // （使用者裁示 offline 不需擋；誤關仍可 /resume 救對話）。
  // 為何不只擋「AI 處理中」：activity 只有 working/idle（餵自 PTY 輸出量），回覆完成/等待選擇/等待輸入
  // 在它眼中都是 idle、分不出來；要分得解析 claude TUI 畫面＝脆弱且違背套殼架構，故改成「ready 一律確認」。
  // 總調度分頁例外：程序還在就先確認，不看連線（needsCloseConfirm）。
  requestCloseTab: (tabId) => {
    const tab = get().tabs.find((t) => t.id === tabId);
    if (tab && needsCloseConfirm(tab, isDispatcherGone(useDispatchStore.getState().data, dispatcherRunId(tab)))) {
      set({ pendingCloseTabId: tabId });
    } else {
      get().closeTab(tabId);
    }
  },
  setPendingCloseTab: (tabId) => set({ pendingCloseTabId: tabId }),
  setModalOpen: (open) => set({ modalOpen: open }),

  recordHealth: (ok) =>
    set((s) => {
      const next = nextBackendState({ status: s.backendStatus, okStreak: s.backendOkStreak }, ok);
      return { backendStatus: next.status, backendOkStreak: next.okStreak };
    }),
  setBackendStatus: (status) => set({ backendStatus: status, backendOkStreak: 0 }),

  setClaudeFound: (found) => set({ claudeFound: found }),
  setActive: (tabId) => set({ activeTabId: tabId }),
  reorderTabs: (activeId, overId) =>
    set((s) => ({ tabs: reorderTabs(s.tabs, activeId, overId) })),

  // 找不到 tab 就原樣回傳（不是 `tabs` 沒變、而是連新陣列都不建）：精靈的安裝終端機走合成
  // tabId、store 內沒有對應 tab，仍會照常回報狀態與活動——照樣 set 會讓 select `s.tabs` 的
  // TabBar／Workspace 每次都白重繪一輪。
  setTabStatus: (tabId, status) =>
    set((s) => (s.tabs.some((t) => t.id === tabId)
      ? { tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, status } : t)) }
      : s)),

  setTabActivity: (tabId, activity) =>
    set((s) => (s.tabs.some((t) => t.id === tabId)
      ? { tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, activity } : t)) }
      : s)),

  // ended 的 tab 按「重啟」：關舊 tab + 用同專案同帳號開新 session
  restartTab: async (tabId) => {
    const tab = get().tabs.find((t) => t.id === tabId);
    if (!tab) return;
    if (isPanelKind(tab.kind)) return; // 純前端 tab，無 session 無法重啟
    if (tab.dispatch) return; // 重啟會開出一個沒有交接內容、也不在登記表裡的分頁；程序可能還活著
    const project = get().projects.find((p) => p.path === tab.projectPath);
    if (!project) return; // 專案已不在清單（root/manual 被移除）→ 不動，避免無聲銷毀 ended tab
    // Pi 同專案同帳號已有一個正在開：後面的 openTab 會被擋下，若先關了這個分頁就沒有替代品
    // （保險室分頁還會丟掉留著的最後畫面）。分頁原樣留著，使用者稍後可再按重啟。
    if (tab.kind === "claude" && tab.agent === "pi" && piRouteInFlight.has(piInFlightKey(tab.projectPath, tab.account))) return;
    await get().closeTab(tabId);
    // forceNew=true：允許同專案多 claude 視窗後，重啟須建自己的新 session，
    // 否則去重會誤聚焦到同專案兄弟分頁而非重開本分頁。
    await get().openTab(project, tab.account, tab.kind, true, tab.agent ?? "claude");
  },

  // sidecar 重啟：舊 session 全沒了，所有 tab 標 ended、清 sessionId（前端原子轉移用）。
  // dashboard／memory／tasks／dispatch tab 純前端、無 session，不標 ended（否則會出現重啟按鈕、但純前端 tab 無法重啟）。
  markAllTabsEnded: () =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        isPanelKind(t.kind) ? t : { ...t, status: "ended" as const, sessionId: null },
      ),
    })),
}));

useAppStore.subscribe((now, before) => {
  if (now.port !== before.port || now.backendStatus !== before.backendStatus) notifyConnectionChanged(now.port !== before.port);
});
