import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchWorkspaceSuggestion, VaultError, type Project } from "../lib/sidecar";
import { useAppStore } from "../store/useAppStore";

/** 存工作區的判別碼 → catalog key（顯式表；表外走 save_failed，理由同 VaultCard） */
const CODE_KEY: Record<string, string> = {
  workspace_invalid: "dialog.errors.workspace_invalid",
  workspace_taken: "dialog.errors.workspace_taken",
};

/** 輸入法組字中的按鍵（Esc 取消組字、Enter 確認組字）是給輸入法的，對話框不接。
 *  WKWebView 裡確認組字的那一下 keydown 可能 isComposing=false、keyCode=229，兩個都要看 */
const isImeKey = (e: KeyboardEvent) => e.isComposing || e.keyCode === 229;

/** 真機（WKWebView＋注音）按 Esc 結束組字時，先送 compositionend，再送 keyCode 27、isComposing=false 的 keydown，
 *  isImeKey 分不出來。這個 keydown 的時間戳是按鍵當下，會比 compositionend 早幾毫秒；
 *  晚於組字結束不到這麼久的 Esc，當成是給輸入法的那一下 */
const IME_END_WINDOW_MS = 500;

/** 專案右鍵「設定保險室工作區…」的對話框。外觀沿用 App 的 confirm-* modal；
 *  開啟時預填建議值（取不到就空白），「改回自動」送空字串。 */
export function VaultWorkspaceDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const { t } = useTranslation("vault");
  const port = useAppStore((s) => s.port);
  const setVaultWorkspace = useAppStore((s) => s.setVaultWorkspace);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 使用者動過欄位就不再預填：建議值晚到時，不能填進使用者剛清空的欄位
  const touched = useRef(false);

  useEffect(() => {
    if (port == null) return;
    let alive = true;
    fetchWorkspaceSuggestion(port, project.path)
      .then((s) => { if (alive && s && !touched.current) setValue(s); })
      .catch(() => {});   // 建議只是預填，失敗就留空白
    return () => { alive = false; };
  }, [port, project.path]);

  const compositionEndedAt = useRef(-Infinity);
  useEffect(() => {
    const onCompositionEnd = (e: CompositionEvent) => { compositionEndedAt.current = e.timeStamp; };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isImeKey(e)) return;
      if (e.timeStamp - compositionEndedAt.current < IME_END_WINDOW_MS) {
        // 只吃一次：用滑鼠確認組字後很快按下的 Esc 會被吃掉一下，再按一次照常關
        compositionEndedAt.current = -Infinity;
        return;
      }
      e.preventDefault();
      onClose();
    };
    window.addEventListener("compositionend", onCompositionEnd, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("compositionend", onCompositionEnd, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const submit = async (workspace: string) => {
    setError(null);
    setBusy(true);
    try {
      await setVaultWorkspace(project.path, workspace);
      onClose();
    } catch (e) {
      console.error("[VaultWorkspaceDialog] 儲存失敗", e);
      const code = e instanceof VaultError ? e.code : null;
      const key = code !== null ? CODE_KEY[code] : undefined;
      setError(key ? t(key) : t("dialog.errors.save_failed", { msg: e instanceof Error ? e.message : String(e) }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="confirm-overlay" onClick={onClose}>
      <div className="confirm-modal" role="dialog" aria-modal="true" aria-labelledby="vault-ws-title"
           onClick={(e) => e.stopPropagation()}>
        <div className="confirm-row">
          <div className="confirm-content">
            <div className="confirm-title" id="vault-ws-title">{t("dialog.title", { project: project.name })}</div>
            <p className="confirm-desc">{t("dialog.hint")}</p>
            {error && <div className="settings-error">{error}</div>}
            <input className="settings-input" value={value} autoFocus spellCheck={false}
                   aria-labelledby="vault-ws-title"
                   onChange={(e) => { touched.current = true; setValue(e.target.value); }}
                   onKeyDown={(e) => { if (e.key === "Enter" && !busy && !isImeKey(e.nativeEvent)) void submit(value.trim()); }} />
          </div>
        </div>
        <div className="confirm-foot">
          <button className="confirm-btn-ghost" disabled={busy} onClick={() => void submit("")}>{t("dialog.clear")}</button>
          <button className="confirm-btn-ghost" onClick={onClose}>{t("dialog.cancel")}</button>
          <button className="settings-btn-primary" disabled={busy} onClick={() => void submit(value.trim())}>{t("dialog.save")}</button>
        </div>
      </div>
    </div>
  );
}
