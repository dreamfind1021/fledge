import type { Tab } from "../store/useAppStore";
import type { DispatchState } from "./dispatchApi";

/**
 * live Claude session：只有 claude 分頁、已就緒、且有 session 才算。
 * terminal 分頁永遠回 false（拋棄式 shell，關閉不需確認）。
 */
export function isLiveClaudeTab(tab: Tab): boolean {
  return tab.kind === "claude" && tab.status === "ready" && tab.sessionId != null;
}

/** 確定知道這一輪的總調度程序已經不在。還沒讀到狀態、狀態裡找不到這一輪都回 false：不知道就當成還在。 */
export function isDispatcherGone(state: DispatchState | null, runId: string | null): boolean {
  return state?.runs.find((r) => r.run_id === runId)?.dispatcher.alive === false;
}

/**
 * 關閉前要不要先確認。store.requestCloseTab 與 App 的 CloseConfirm/modalOpen 閘門共用此單一判定，
 * 避免兩處邏輯漂移（Codex Med①）。
 * 總調度分頁不看連線狀態：斷線時程序可能還在跑，關掉就結束整輪，不能不問。
 * `isGone`＝`isDispatcherGone` 的結果，其他分頁用不到。
 */
export function needsCloseConfirm(tab: Tab, isGone: boolean): boolean {
  if (tab.dispatch?.role === "dispatcher") return tab.sessionId != null && !isGone;
  return isLiveClaudeTab(tab);
}
