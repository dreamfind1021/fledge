import { useDroppable } from "@dnd-kit/core";
import { useTranslation } from "react-i18next";
import { TabBar } from "./TabBar";
import { Terminal } from "./Terminal";
import Dashboard from "./Dashboard";
import { Memory } from "./Memory";
import { Tasks } from "./Tasks";
import { Dispatch } from "./Dispatch";
import { RelatedFloat } from "./RelatedFloat";
import { useAppStore } from "../store/useAppStore";
import "./Workspace.css";

// 開 Pi 前的檢查失敗的判別碼 → vault 語系的文案 key（走 tApp 的 "vault:" 前綴，不另開 namespace）
const PI_ERROR_KEYS: Record<string, string> = {
  config_unreadable: "vault:errors.config_unreadable",
  vault_config_invalid: "vault:errors.vault_config_invalid",
  mode_unknown: "vault:errors.mode_unknown",
  workspace_unset: "vault:errors.workspace_unset",
  pi_route_changed: "vault:errors.pi_route_changed",
};

// TabBar + 終端機合成一體的工作區面板（merged-panel）。
// ⚠ 終端機區塊保留「全 tab 同時 mount + display 切換」——這是 xterm scrollback
// 跨 tab 切換不被銷毀的唯一原因；勿改成「只 render active tab 的 Terminal」。
export function Workspace() {
  const { t: tApp } = useTranslation("app");
  const tabs = useAppStore((s) => s.tabs);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const port = useAppStore((s) => s.port);

  // 終端機區 drop target（需求 4）；useDroppable 只標記區域、不綁 pointer listener，不影響 xterm
  const { setNodeRef: setDropRef } = useDroppable({ id: "terminal-drop" });

  return (
    <div className="ws-main">
      <div className="workspace">
        <TabBar />
        <div className="ws-term-area" ref={setDropRef}>
          {port == null ? (
            /* 尚未拿到 port。啟動期間 Splash 蓋在上面，所以這只會出現在
               「sidecar 中途掛掉」的空窗——致命的啟動失敗已由 Splash 的錯誤態承擔。 */
            <div className="ws-status">
              <span className="ws-connecting-text">連線中…</span>
            </div>
          ) : (
            // 用穩定順序（by id）渲染、與 TabBar 顯示順序解耦：分頁拖曳排序（reorderTabs）只改
            // tabs 陣列順序，不該重排這裡的 DOM——否則 React 會 move 含 xterm 的 subtree、破壞
            // 終端機渲染（內容遺失）。display 控制 active 顯示，故 DOM 順序不影響視覺。
            [...tabs].sort((a, b) => a.id.localeCompare(b.id)).map((t) => (
              <div
                key={t.id}
                style={{
                  position: "absolute",
                  inset: 0,
                  display: t.id === activeTabId ? "block" : "none",
                  // 左邊 0：浮起側欄與面板之間只留 .ws-main 的 5px 縫，不再疊這層 4px（票 28，spec S4）。
                  // 終端機不受影響——它的外層是下面 left: 12 的絕對定位，本來就不吃這層 padding
                  padding: "4px 4px 4px 0",
                }}
              >
                {t.kind === "memory" ? (
                  <Memory port={port} isActive={t.id === activeTabId} />
                ) : t.kind === "tasks" ? (
                  <Tasks port={port} isActive={t.id === activeTabId} />
                ) : t.kind === "dispatch" ? (
                  <Dispatch isActive={t.id === activeTabId} />
                ) : t.kind === "dashboard" ? (
                  <Dashboard port={port} isActive={t.id === activeTabId} />
                ) : ((t.status === "ready" || t.status === "offline") && t.sessionId)
                    || (t.vault != null && t.status === "ended" && t.sessionId != null) ? (
                  // 保險室分頁結束後（sessionId 還在）留在這個位置：Terminal 不卸載、畫面留著。
                  // markAllTabsEnded（sidecar 重啟）會清 sessionId，那時照舊走下面的「Session 已結束」
                  // 左側 inset 12px 讓終端機文字不貼著 sidebar——縫隙露出 ws-term-area 的 --term-bg。
                  // 不用外層 padding：本 div 是 absolute、會以外層 padding box 為基準填滿而蓋掉 padding，
                  // 故間距要寫在這層的 inset 上。FitAddon 依縮小後寬度自動重算欄數。
                  // 直向 flex：終端機那一格（.ws-term-slot）在上、保險室的結束列在下，結束列不蓋住留著的最後畫面。
                  // 那一格不論狀態都在（不能只在 ended 時才包），否則 ready→ended 會重掛 Terminal、畫面就沒了
                  <div style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 12, display: "flex", flexDirection: "column" }}>
                    <div className="ws-term-slot">
                      <Terminal
                        port={port}
                        sessionId={t.sessionId!}
                        tabId={t.id}
                        isActive={t.id === activeTabId}
                        projectPath={t.projectPath}
                        zoomable // 工作區終端機共用一個可調字級（票 50）；設置卡的 CardTerminal 不傳
                        isVault={t.vault != null}
                        isEnded={t.status === "ended"}
                        dispatch={t.dispatch}
                      />
                    </div>
                    {/* 右下懸浮「相關」：只給有 projectPath 的 session 分頁（claude／terminal）；
                        此 div 已是 position:absolute（即定位包覆塊），float 以它為錨點、不改終端機尺寸 */}
                    {(t.kind === "claude" || t.kind === "terminal") && t.projectPath && (
                      <RelatedFloat port={port} projectPath={t.projectPath} />
                    )}
                    {t.vault != null && t.status === "ended" && (
                      <div className="ws-ended-bar">
                        <span>{tApp("vault:ended.hint")}</span>
                        <button
                          className="ws-restart-btn"
                          onClick={() => useAppStore.getState().restartTab(t.id)}
                        >
                          {tApp("vault:ended.restart")}
                        </button>
                      </div>
                    )}
                    {t.status === "offline" && (
                      /* offline badge：連線中斷 warning pill（§5 offline — --dim + 標記）*/
                      <div className="ws-offline-badge">
                        連線中斷，重連中…
                      </div>
                    )}
                  </div>
                ) : t.dispatch && t.status === "ended" ? (
                  /* 調度分頁：可能只是連線斷了，所以不說「已結束」，也不提供重啟（會變成同一份工作開兩次） */
                  <div className="ws-status">
                    <div className="ws-ended-text">{tApp("dispatch:ended.hint")}</div>
                  </div>
                ) : t.status === "ended" ? (
                  /* ended：faint text（§5）+ primary 重啟入口（§5 重啟入口）*/
                  <div className="ws-status">
                    <div className="ws-ended-text">Session 已結束</div>
                    <button
                      className="ws-restart-btn"
                      onClick={() => useAppStore.getState().restartTab(t.id)}
                    >
                      重啟
                    </button>
                  </div>
                ) : (
                  /* creating / error */
                  <div className="ws-status">
                    {t.status === "creating" ? (
                      <span className="ws-creating-text">正在開啟 session…</span>
                    ) : (
                      /* 後端判別碼有對應文案就映射（找不到 agent 的 binary，Pi spec §6.2 #21）；其餘維持原文 */
                      <span className="ws-error-text">
                        {t.errorCode === "agent_not_found"
                          ? tApp("errors.agent_not_found", { agent: t.agent ?? "claude" })
                          : t.errorCode && PI_ERROR_KEYS[t.errorCode]
                            ? tApp(PI_ERROR_KEYS[t.errorCode])
                            : `開啟失敗：${t.error ?? ""}`}
                      </span>
                    )}
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
