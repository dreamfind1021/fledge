import type { Tab } from "../store/useAppStore";
import type { DispatchState } from "./dispatchApi";

/**
 * live Claude session：只有 claude 分頁、已就緒、且有 session 才算。
 * terminal 分頁永遠回 false（拋棄式 shell，關閉不需確認）。
 */
export function isLiveClaudeTab(tab: Tab): boolean {
  return tab.kind === "claude" && tab.status === "ready" && tab.sessionId != null;
}

/** 總調度分頁屬於哪一輪；其他分頁是 null。 */
export function dispatcherRunId(tab: Tab | undefined): string | null {
  return tab?.dispatch?.role === "dispatcher" ? tab.dispatch.runId : null;
}

/** 確定知道這一輪的總調度程序已經不在。還沒讀到狀態、狀態裡找不到這一輪都回 false：不知道就當成還在。
 *  `runId` 是 null（不是總調度分頁）就不碰調度狀態：一般分頁不能因為它的內容有問題而出錯。 */
export function isDispatcherGone(state: DispatchState | null, runId: string | null): boolean {
  if (runId === null) return false;
  return state?.runs.find((r) => r.run_id === runId)?.dispatcher.alive === false;
}

/**
 * 關閉前要不要先確認。store.requestCloseTab 與 App 的 CloseConfirm/modalOpen 閘門共用此單一判定，
 * 避免兩處邏輯漂移（Codex Med①）。
 * 總調度分頁不看連線狀態：斷線時程序可能還在跑，關掉就結束整輪，不能不問。
 * `isGone`＝`isDispatcherGone` 的結果，其他分頁用不到。
 */
export function needsCloseConfirm(tab: Tab, isGone: boolean): boolean {
  if (dispatcherRunId(tab) !== null) return tab.sessionId != null && !isGone;
  return isLiveClaudeTab(tab);
}
