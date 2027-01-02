import { useCallback, useEffect, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { AlertTriangle } from "lucide-react";
import { DndContext, DragOverlay, PointerSensor, pointerWithin, useSensor, useSensors, type DragEndEvent, type DragStartEvent } from "@dnd-kit/core";
import { fetchHealth, rawHealth, restartSidecar, type Project } from "./lib/sidecar";
import { getTerminal } from "./lib/terminalRegistry";
import { formatPathsForPaste } from "./lib/dropPath";
import { applyTermFontAction, termFontActionForKey } from "./lib/termFontSize";
import { useAppStore } from "./store/useAppStore";
import { useDispatchStore } from "./store/useDispatchStore";
import { useDispatchLaunches } from "./lib/dispatchLaunch";
import { useDispatchPoller } from "./lib/dispatchPoll";
import { useCoverFlags } from "./lib/useCoverFlags";
import { useFloatNote } from "./lib/useFloatNote";
import { dispatcherRunId, isDispatcherGone, needsCloseConfirm } from "./lib/liveTab";
import { displayTabTitle } from "./lib/tabTitle";
import { DispatcherName } from "./components/DispatcherName";
import { Sidebar } from "./components/Sidebar";
import { Workspace } from "./components/Workspace";
import { Settings } from "./components/Settings";
import { VaultWorkspaceDialog } from "./components/VaultWorkspaceDialog";
import { ProjectPicker } from "./components/ProjectPicker";
import { Onboarding } from "./components/Onboarding";
import type { MigrationResume } from "./components/RestoreCard";
import { Splash } from "./components/Splash";
import { LaunchConfirm } from "./components/LaunchConfirm";
import "./App.css";

// sidecar 重啟時讓調度內容作廢。開始與結束都要呼叫：重啟期間舊 sidecar 的回應可能又把內容填回去
const resetDispatch = () => useDispatchStore.getState().resetForSidecar();

// 關閉存活 session 的確認框（app 內 modal——window.confirm 在 Tauri webview 不彈）。
// 只在 requestCloseTab 判定分頁有 live session 時掛載；Enter＝確認（autofocus 鈕原生觸發）、Esc／點背景＝取消。
// 總調度分頁用 dispatch 語系的同名 key：關掉它是結束一輪，不只是關一個 session。
function CloseConfirm({
  title,
  runId,
  onConfirm,
  onCancel,
}: {
  title: string;
  /** 總調度分頁屬於哪一輪；其他分頁是 null。 */
  runId: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation(runId === null ? "app" : "dispatch");
  const confirmRef = useRef<HTMLButtonElement>(null);
  // 一次性 autofocus（deps=[]）：與 Escape listener 分開，避免父層 re-render 重觸發、把焦點從「取消」拉回危險鈕（Codex Area 6）
  useEffect(() => {
    confirmRef.current?.focus();
  }, []);
  // Escape 取消：window listener（焦點離開鈕後仍能關，與既有 Settings/Picker modal 一致）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return (
    <div className="confirm-overlay" onClick={onCancel}>
      <div
        className="confirm-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="close-confirm-title"
        aria-describedby={runId === null ? "close-confirm-desc" : "close-confirm-name close-confirm-desc"}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="confirm-row">
          <span className="confirm-ico"><AlertTriangle size={18} /></span>
          <div className="confirm-content">
            <div className="confirm-title" id="close-confirm-title">{t("close_confirm.title")}</div>
            {runId !== null && <div className="confirm-name" id="close-confirm-name"><DispatcherName runId={runId} name={title} layout="stack" /></div>}
            <p className="confirm-desc" id="close-confirm-desc">
              {/* title 是使用者可控的分頁名稱，不能走 {{title}} 插值：<Trans> 會把插值後的整句當標籤解析
                  （名稱裡的 <code> 被吃成格式），解析完還會對文字節點再插值一次（`{{title}}` 被展開、
                  `{{defaultValue}}` 變成 key）。改由 <name/> 佔位、名稱當 React 子節點放進去，完全不經過翻譯字串。 */}
              <Trans t={t} i18nKey="close_confirm.desc" components={{ name: <>{title}</> }} />
            </p>
          </div>
        </div>
        <div className="confirm-foot">
          <button className="confirm-btn-ghost" onClick={onCancel}>{t("close_confirm.cancel")}</button>
          <button ref={confirmRef} className="confirm-btn-danger" onClick={onConfirm}>{t("close_confirm.confirm")}</button>
        </div>
      </div>
    </div>
  );
}

// 把拖曳路徑貼到 active 終端機（需求 4）；gate 對齊 design §8.4（與既有 OS drop 對稱）。
function dropPathsToActiveTerminal(paths: string[]): void {
  const st = useAppStore.getState();
  if (st.modalOpen) return;                                       // modal 未開
  const id = st.activeTabId;
  const tab = st.tabs.find((t) => t.id === id);
  if (!id || !tab) return;
  if (tab.kind !== "claude" && tab.kind !== "terminal") return;   // 分頁種類
  if (tab.status !== "ready") return;                             // ready
  if (paths.length === 0) return;                                 // 有路徑
  const handle = getTerminal(id);
  if (!handle || handle.isComposing()) return;                    // IME 未組字
  const text = formatPathsForPaste(paths);
  if (!text) return;                                              // 格式化非空
  handle.paste(text);
}

/** 放在橫幅裡面：跟著它出現、消失各記一次。`place` 是底部那一塊用的，少一條也會露出底下。 */
function FloatNote({ place }: { place: string }) {
  useFloatNote(place);
  return null;
}

function Toast({ text }: { text: string }) {
  useFloatNote(text);
  return <div className="app-toast">{text}</div>;
}

function App() {
  const { t } = useTranslation("app");
  const [splashDone, setSplashDone] = useState(false);
  // 專案掃描失敗（非致命）的呈現由 App 持有：它是「這一次啟動的結果」，不是要跨元件訂閱的狀態
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showPicker, setShowPicker] = useState(false);
  // 精靈開著沒有、從哪裡開的（null＝沒開）。「開著」與「從哪開」是同一個值，不會有兩個 state 對不上的組合：
  // 從設定頁開的（重跑引導、繼續移機）才有右上角 ×；首次啟動刻意要走完（票 01 的「引導強制完成」）
  const [onboardingFrom, setOnboardingFrom] = useState<"startup" | "settings" | null>(null);
  const showOnboarding = onboardingFrom !== null;
  const [vaultWorkspaceTarget, setVaultWorkspaceTarget] = useState<Project | null>(null);   // 右鍵「設定保險室工作區…」的對話框
  // 續作（票 07）：非 null＝這次開精靈是要接續上次沒完成的移機，直接落在安裝頁並預填
  const [resumeMigration, setResumeMigration] = useState<MigrationResume | null>(null);
  const closeOnboarding = () => {
    setOnboardingFrom(null);
    setResumeMigration(null);   // 續作是一次性的入口，關掉就不再套用
  };
  // 設定頁的兩個入口（重跑引導、繼續移機）：關掉設定頁再開精靈，兩個 modal 不疊在一起。以下兩種情況整個不動作：
  // - 精靈已經開著（票 42）：會把首次啟動的精靈改成「從設定頁開」而多出 ×，「繼續移機」還會把續作資料塞進正在跑的
  //   精靈。精靈開著時主畫面是 inert（票 43），鍵盤走不到這裡；這是第二道防線
  // - 關閉確認框顯示中（票 43）：精靈一開，主畫面連同確認框一起 inert，確認框（z-index 500）卻還疊在精靈上面——
  //   看得到、按不到。確認框不擋 Tab（票 45），在它底下開得出設定頁，所以走得到這裡
  const openOnboardingFromSettings = (resume: MigrationResume | null) => {
    if (showOnboarding || closeConfirmOpen) return;
    setShowSettings(false);
    setResumeMigration(resume);
    setOnboardingFrom("settings");
  };
  const [toast, setToast] = useState<string | null>(null);
  const [restarting, setRestarting] = useState(false);
  const backendStatus = useAppStore((s) => s.backendStatus);
  const recordHealth = useAppStore((s) => s.recordHealth);
  const setBackendStatus = useAppStore((s) => s.setBackendStatus);
  const markAllTabsEnded = useAppStore((s) => s.markAllTabsEnded);
  const port = useAppStore((s) => s.port);
  const setPort = useAppStore((s) => s.setPort);
  const bootstrap = useAppStore((s) => s.bootstrap);
  const setActive = useAppStore((s) => s.setActive);
  const closeTab = useAppStore((s) => s.closeTab);
  const requestCloseTab = useAppStore((s) => s.requestCloseTab);
  const pendingCloseTabId = useAppStore((s) => s.pendingCloseTabId);
  const setPendingCloseTab = useAppStore((s) => s.setPendingCloseTab);
  // 只取 pending tab 的標題（primitive string|null，避免訂閱整個 tabs 陣列、在 activity churn 時狂 re-render）。
  // 回 null＝框該收掉：驅動「框是否顯示」與下方懸空清理。判斷式與 store requestCloseTab 一致：
  // status==="ready" && sessionId（working/idle 等 ready 子狀態都續顯示）；tab 變 offline/ended/消失 → null
  // → 框自動收掉並清 pending（修 Codex 抓的懸空鎖死）。總調度分頁斷線時框留著，程序確定不在了才收。
  // 調度狀態在另一個 store、每 2 秒換一份，所以先各取一個 primitive，結果真的變了才重畫。
  const pendingRunId = useAppStore((s) => dispatcherRunId(s.tabs.find((x) => x.id === s.pendingCloseTabId)));
  const isPendingGone = useDispatchStore((s) => isDispatcherGone(s.data, pendingRunId));
  const pendingTitle = useAppStore((s) => {
    const id = s.pendingCloseTabId;
    if (!id) return null;
    const t = s.tabs.find((x) => x.id === id);
    return t && needsCloseConfirm(t, isPendingGone) ? displayTabTitle(s.tabs, t) : null;
  });
  // 確認框「實際顯示中」：用 pendingTitle 而非 raw id——id 懸空時框不顯示，下方懸空清理 effect 執行前的那一
  // render tick 也不能算開著，否則快捷鍵會被靜默鎖死。兩邊都寫 !== null：寫成 `pendingCloseTabId && …` 型別會是
  // string | boolean | null。不要加型別註記：畫確認框時 TypeScript 靠這個常數的推導把 pendingCloseTabId、
  // pendingTitle 收窄成 string，寫成 `: boolean` 就失去收窄、編譯失敗
  const closeConfirmOpen = pendingCloseTabId !== null && pendingTitle !== null;
  // 任一 modal 開啟 → 寫進 store 的旗標，供 Terminal 的拖檔 drop gate 判定（modal 期間 drop no-op，
  // design §5；drop 穿透背景 terminal 會破壞 modal 語義）。App 是所有 modal 的開關來源 → 唯一寫入者。
  // 關閉確認框的「開啟」＝ closeConfirmOpen（與 render 顯示條件一致）。
  const isAskingLaunch = useCoverFlags(
    !splashDone || showSettings || showPicker || vaultWorkspaceTarget !== null || showOnboarding || closeConfirmOpen);
  const claudeFound = useAppStore((s) => s.claudeFound);
  const permissionError = useAppStore((s) => s.permissionError);

  // 拖曳殘影用：記錄拖曳中的標的（tab 顯示用 title）。distance:5 隔離點擊/右鍵/xterm（design §4.2）。
  const [dragged, setDragged] = useState<{ title: string; runId: string | null } | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  const onDragStart = (e: DragStartEvent) => {
    const d = e.active.data.current;
    if (d?.type === "tab") {
      const tabs = useAppStore.getState().tabs;
      const t = tabs.find((x) => x.id === e.active.id);
      setDragged(t ? { title: displayTabTitle(tabs, t), runId: dispatcherRunId(t) } : null);
    } else if (d?.type === "path") {
      setDragged(typeof d.label === "string" ? { title: d.label, runId: null } : null);
    }
  };

  const onDragEnd = (e: DragEndEvent) => {
    setDragged(null);
    const { active, over } = e;
    if (!over) return;
    const type = active.data.current?.type;
    if (type === "tab") {
      if (active.id !== over.id) useAppStore.getState().reorderTabs(String(active.id), String(over.id));
    } else if (type === "path") {
      if (over.id === "terminal-drop") {
        dropPathsToActiveTerminal((active.data.current?.paths as string[]) ?? []);
      }
    }
  };

  // 啟動序列的唯一消費路徑（design §4.1.5）。
  //
  // ⚠ 不變式：bootstrap 的回傳值只有這裡會處理，所以**所有**觸發啟動的入口都必須經過它——
  // 初次掛載的 effect 如此，Splash 的重試也如此。曾經讓 Splash 直接呼叫 bootstrap，結果是
  // 重試成功時 firstRun 沒人接（淡出到一個還沒設定過的主畫面）、projectsError 也沒人接。
  const runStartup = useCallback(
    async (opts?: { restart?: boolean }) => {
      setProjectsError(null); // 每次開跑先清上一輪
      if (opts?.restart) resetDispatch();
      const r = await bootstrap(opts);
      if (opts?.restart) resetDispatch(); // 成功或失敗都要
      if (!r) return; // null＝失敗；狀態已在 store，由 Splash 呈現錯誤與重試
      setProjectsError(r.projectsError);
      if (r.firstRun) {
        setShowSettings(false); // 清掉 sidecar 啟動等待期間使用者可能開的 modal（Codex F-6）
        setShowPicker(false);
        setOnboardingFrom("startup");
      }
    },
    [bootstrap],
  );

  useEffect(() => {
    void runStartup();
  }, [runStartup]);

  // 快捷鍵：Cmd+W 關當前（執行中先確認）、Cmd+1~9 切 tab、Cmd+= / Cmd+- / Cmd+0 工作區終端機字級
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey) return;
      const fontAction = termFontActionForKey(e.key);
      const handled =
        e.key === "," ||
        e.key === "t" ||
        e.key === "r" ||
        e.key === "w" ||
        (e.key >= "1" && e.key <= "9") ||
        fontAction !== null;
      if (!handled) return;
      // 先擋掉 Tauri/webview 對這些 meta key 的預設（Cmd+W 關視窗、Cmd+R reload…），
      // 再決定是否執行 app 邏輯——否則 modal 開時 bail 會讓 Cmd+W 直接關掉整個程式。
      e.preventDefault();
      // ⚠ 這道 gate 必須在 preventDefault 之後：放在 handler 開頭直接 return 的話，事件會落回
      // Tauri 預設行為，Splash 期間按 Cmd+W 會直接關掉整個 app。
      if (!splashDone) return;
      if (showOnboarding) return; // 精靈開著時（不論首次啟動或從設定頁開）吃掉所有 meta 快捷鍵（Codex F-6）
      // 確認框顯示中吃掉 meta 快捷鍵（判斷見 closeConfirmOpen）；Enter/Esc 交給框自己處理
      if (closeConfirmOpen || isAskingLaunch) return;
      if (showSettings || showPicker || vaultWorkspaceTarget) {
        // modal 開啟時 Cmd+W 關掉 modal（符合「關當前東西」直覺）；其餘快捷鍵不作用
        if (e.key === "w") {
          setShowSettings(false);
          setShowPicker(false);
          setVaultWorkspaceTarget(null);
        }
        return;
      }
      if (fontAction) {
        // 只在作用中分頁真的掛著終端機時才改（票 50，spec §4.5）：畫面上沒有終端機時改了，看不到變化卻偷偷改了。
        // terminalRegistry 由 Terminal 掛載時登錄、卸載時移除，跟 Workspace 掛不掛終端機的條件自動一致
        const id = useAppStore.getState().activeTabId;
        if (id && getTerminal(id)) applyTermFontAction(fontAction);
      } else if (e.key === ",") {
        setShowSettings(true);
      } else if (e.key === "t") {
        setShowPicker(true);
      } else if (e.key === "r") {
        useAppStore.getState().loadProjects();
        setToast(t("toast.rescanned"));
        window.setTimeout(() => setToast(null), 1500);
      } else if (e.key === "w") {
        const id = useAppStore.getState().activeTabId;
        if (id) requestCloseTab(id); // 經守門：live session 跳確認框，其餘直接關
      } else if (e.key >= "1" && e.key <= "9") {
        const idx = Number(e.key) - 1;
        const t = useAppStore.getState().tabs[idx];
        if (t) setActive(t.id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [requestCloseTab, setActive, showSettings, showPicker, vaultWorkspaceTarget, showOnboarding, closeConfirmOpen, isAskingLaunch, splashDone, t]);

  // 懸空清理：pending 指向的 tab 若已消失或不再是 live session（pendingTitle 回 null，如 sidecar 重啟 markAllTabsEnded），
  // 清掉 pendingCloseTabId——否則框不顯示卻仍讓上面的守門吃掉 Cmd+W/R/1-9，造成快捷鍵被靜默鎖死（Codex Area 3）。
  useEffect(() => {
    if (pendingCloseTabId && pendingTitle === null) setPendingCloseTab(null);
  }, [pendingCloseTabId, pendingTitle, setPendingCloseTab]);

  // 調度面板的輪詢掛在這裡：面板開不開都要讀得到
  useDispatchPoller();
  useDispatchLaunches();

  // 每 5s raw health poll → 餵 backendStatus 狀態機（suspect/down + up-hysteresis）
  useEffect(() => {
    if (port == null) return;
    const id = window.setInterval(async () => {
      if (useAppStore.getState().backendStatus === "restarting") return; // restart 期間不 poll
      const h = await rawHealth(port);
      recordHealth(h !== null);
      if (h) useAppStore.getState().setClaudeFound(h.claude_found);
    }, 5000);
    return () => window.clearInterval(id);
  }, [port, recordHealth]);

  const onRestartSidecar = async () => {
    if (restarting) return;
    setRestarting(true);
    setBackendStatus("restarting"); // 停 poll/重連
    resetDispatch();
    try {
      const newPort = await restartSidecar(); // Rust kill+respawn+新 port
      // 原子轉移：markAllTabsEnded 與 setPort 是連續同步 set()、會 batch 在同一次 render——
      // Terminal 一次就看到「ended + 新 port」→ ended tab 不 mount Terminal，不會用舊 sessionId 連新 port。
      // ⚠ 勿在這兩行間插入 await（否則 React 會先 flush、破壞原子性）。
      markAllTabsEnded();
      setPort(newPort);
      await fetchHealth(newPort); // restart-owned gate（與背景 poll 不同路徑）
      await useAppStore.getState().loadConfig();
      await useAppStore.getState().loadProjects();
      resetDispatch();
      setBackendStatus("up"); // 恢復背景 poll
    } catch (e) {
      console.error("restart sidecar 失敗", e);
      // restartSidecar 失敗時 Rust 已先 kill 舊 sidecar（先 kill 再 spawn）→ 舊 session 必死。
      // 標 ended 避免 tab 卡在 ready/offline 指向死掉的 session（Codex 階段10 HIGH）。
      markAllTabsEnded();
      resetDispatch();
      setBackendStatus("down"); // 失敗留在 down、banner 續顯示可重試
    } finally {
      setRestarting(false);
    }
  };

  // Splash 期間與精靈開著時，整個主畫面 inert（票 12、票 43）：兩者都蓋住整個畫面、擋住滑鼠與 meta 快捷鍵，
  // 但鍵盤焦點還摸得到底下看不見的按鈕——Splash 期間 config 還沒載入就能開設定頁、再進精靈；精靈開著時能在
  // 它底下開出設定頁。Splash 與精靈因此都放在 app-root 之外：inert 會連帶所有子孫，放在裡面會連自己一起失效。
  return (
    <>
    <div className="app-root" inert={!splashDone || showOnboarding || isAskingLaunch}>
      {(backendStatus === "down" || backendStatus === "restarting") && (
        <div className="app-banner app-banner--error" role="alert">
          <FloatNote place="error" />
          <span className="app-banner-icon"><AlertTriangle size={15} /></span>
          <span className="app-banner-msg">{t(restarting ? "banners.backend_restarting" : "banners.backend_down")}</span>
          <button
            onClick={onRestartSidecar}
            disabled={restarting}
            className="app-banner-btn--error"
          >
            {t(restarting ? "banners.restarting" : "banners.restart")}
          </button>
        </div>
      )}
      {!claudeFound && (
        <div className="app-banner app-banner--warning app-banner--warning-top" role="status">
          <FloatNote place="claude" />
          <span className="app-banner-icon"><AlertTriangle size={15} /></span>
          <span className="app-banner-msg">{t("banners.claude_missing")}</span>
          <button onClick={() => { import("@tauri-apps/plugin-opener").then((m) => m.openUrl("https://docs.claude.com/en/docs/claude-code/setup")).catch(() => {}); }} className="app-banner-btn--warning">{t("banners.install_guide")}</button>
        </div>
      )}
      {/* 底部 banner 堆疊：兩條可能同時出現，交給容器排序而非各自 fixed 疊在一起 */}
      {(projectsError || permissionError) && (
        <div className="app-banner-stack--bottom">
          <FloatNote place={`${projectsError !== null},${permissionError}`} />
          {projectsError && (
            <div className="app-banner app-banner--warning app-banner--warning-bottom" role="status">
              <span className="app-banner-icon"><AlertTriangle size={15} /></span>
              <span className="app-banner-msg">{t("banners.projects_failed")}</span>
              <button
                onClick={() => {
                  setProjectsError(null);
                  void useAppStore.getState().loadProjects().catch((e) => setProjectsError(String(e)));
                }}
                className="app-banner-btn--warning"
              >
                {t("banners.rescan")}
              </button>
            </div>
          )}
          {permissionError && (
            <div className="app-banner app-banner--warning app-banner--warning-bottom" role="status">
              <span className="app-banner-icon"><AlertTriangle size={15} /></span>
              <span className="app-banner-msg">{t("banners.permission_denied")}</span>
            </div>
          )}
        </div>
      )}
      <DndContext sensors={sensors} collisionDetection={pointerWithin} onDragStart={onDragStart} onDragEnd={onDragEnd}>
        <Sidebar onOpenPicker={() => setShowPicker(true)} onOpenSettings={() => setShowSettings(true)}
                 onSetVaultWorkspace={setVaultWorkspaceTarget} />
        <Workspace />
        <DragOverlay>
          {dragged === null ? null : dragged.runId !== null ? (
            <div className="drag-overlay-chip is-dispatcher"><DispatcherName runId={dragged.runId} name={dragged.title} layout="line" /></div>
          ) : dragged.title && <div className="drag-overlay-chip">{dragged.title}</div>}
        </DragOverlay>
      </DndContext>
      {showSettings && (
        <Settings
          onClose={() => setShowSettings(false)}
          onRerunOnboarding={() => openOnboardingFromSettings(null)}   // 重跑引導是從頭走，不是續作
          onResumeMigration={openOnboardingFromSettings}               // 接續上次沒完成的移機（票 07）
        />
      )}
      {showPicker && <ProjectPicker onClose={() => setShowPicker(false)} />}
      {vaultWorkspaceTarget && (
        <VaultWorkspaceDialog project={vaultWorkspaceTarget} onClose={() => setVaultWorkspaceTarget(null)} />
      )}
      {closeConfirmOpen && (
        <CloseConfirm
          title={pendingTitle}
          runId={pendingRunId}
          onConfirm={() => {
            const id = pendingCloseTabId;
            setPendingCloseTab(null);
            closeTab(id);
          }}
          onCancel={() => setPendingCloseTab(null)}
        />
      )}
      {toast && (
        <Toast text={toast} />
      )}
    </div>
    <LaunchConfirm />
    {/* 首次啟動時精靈在 Splash 淡出前就掛上、被 Splash 蓋住：那段期間精靈也要 inert（票 43） */}
    {showOnboarding && (
      <div inert={!splashDone}>
        <Onboarding
          onClose={closeOnboarding}
          // 從設定頁開的才能中途離開：按 × 關掉精靈、回到設定頁（兩個 modal 不疊在一起）
          onDismiss={onboardingFrom === "settings" ? () => {
            closeOnboarding();
            setShowSettings(true);
          } : undefined}
          resume={resumeMigration ?? undefined}
        />
      </div>
    )}
    {!splashDone && (
      <Splash onDone={() => setSplashDone(true)} onRetry={() => void runStartup({ restart: true })} />
    )}
    </>
  );
}

export default App;
