import type { Tab } from "../store/useAppStore";
import type { PiRoute } from "./sidecar";

// Pi 分頁的去重規則（設計 §6.5）。集中在這裡，store 與測試共用同一份判斷。

const isPi = (t: Tab, projectPath: string) =>
  t.kind === "claude" && t.agent === "pi" && t.projectPath === projectPath;

/** 問路結果對應的「可直接聚焦的既有分頁」。
 *  normal：同專案同帳號、不是保險室分頁、不是 error（ended 也算，使用者看得到重啟鈕）。
 *  vault：只認同一個 session_id 而且還活著的保險室分頁；不看帳號（保險室不分 Claude 帳號）；
 *  session_id 是 null＝沒有可對上的對話，每次都開新分頁。 */
export function findReusablePiTab(tabs: Tab[], projectPath: string, account: string, route: PiRoute): Tab | undefined {
  if (route.route === "normal") {
    return tabs.find((t) => isPi(t, projectPath) && t.account === account && !t.vault && t.status !== "error");
  }
  const sid = route.session_id;
  if (sid === null) return undefined;
  return tabs.find((t) => isPi(t, projectPath) && t.vault?.sessionId === sid
    && (t.status === "creating" || t.status === "ready" || t.status === "offline"));
}

/** 同專案同帳號的 Pi 錯誤分頁：沒有 session，重試時直接換掉（票 49） */
export function isPiErrorTab(t: Tab, projectPath: string, account: string): boolean {
  return isPi(t, projectPath) && t.account === account && t.status === "error";
}
