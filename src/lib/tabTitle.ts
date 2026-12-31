import type { Tab } from "../store/useAppStore";

// claude 分頁同 (projectPath, account, agent) 可開多個；標題加序號區分（第一個不加、第二個起 #2、#3）。
// 序號為「顯示用當前序」（render 時算、非固定 ID）：依當前 tabs 陣列順序的 1-based 位置；
// 關掉中間分頁後重算遞補。非 claude 分頁一律回 raw title（dashboard/memory 的顯示文案由呼叫端另接 i18n）。
// agent 納入分組（Pi spec §6.2 #16）：同專案的 Claude 與 Pi 分頁各自從第一個起算，Pi chip 已經分得出兩者。
// 調度分頁（tab.dispatch）的標題是那份工作的名稱：自己不編號，也不佔一般分頁的序號。
// 總調度分頁回的是名字本身，沒取名就是空字串；畫面上要用 DispatcherName 畫，不能直接顯示。
// 保險室分頁（tab.vault）另成一組、底稿改用 vaultTitle(工作區)；呼叫端不傳 vaultTitle（如關閉確認）就照舊用專案名。
export function displayTabTitle(tabs: Tab[], tab: Tab, vaultTitle?: (workspace: string) => string): string {
  if (tab.kind !== "claude" || tab.dispatch) return tab.title;
  const agent = tab.agent ?? "claude";
  const base = tab.vault && vaultTitle ? vaultTitle(tab.vault.workspace) : tab.title;
  let ordinal = 0;
  for (const t of tabs) {
    if (t.kind === "claude" && !t.dispatch && t.projectPath === tab.projectPath && t.account === tab.account
        && (t.agent ?? "claude") === agent && !!t.vault === !!tab.vault) {
      ordinal += 1;
      if (t.id === tab.id) break;
    }
  }
  return ordinal >= 2 ? `${base} #${ordinal}` : base;
}
