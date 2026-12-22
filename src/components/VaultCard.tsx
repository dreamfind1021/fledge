import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchPanelPaths, VaultError } from "../lib/sidecar";
import { readVaultConfig } from "../lib/appConfigGuard";
import { useAppStore } from "../store/useAppStore";

/** 存設定與帶入的判別碼 → catalog key。顯式表：動態組 key 會讓沒見過的碼變成畫面上的 key 原文
 *  （CLAUDE.md §4.6.13）；表外的一律走 save_failed。 */
const CODE_KEY: Record<string, string> = {
  vault_repo_invalid: "card.errors.vault_repo_invalid",
  vault_python_invalid: "card.errors.vault_python_invalid",
  vault_localai_home_invalid: "card.errors.vault_localai_home_invalid",
  panel_not_found: "card.errors.panel_not_found",
};

/** 設定頁的「地端 AI 工作站」卡：控制 Pi 鈕要不要先問工作站是否在保險室。
 *  掛載時不發任何請求；「帶入」只填欄位、不存檔，要按「儲存」才生效。 */
export function VaultCard() {
  const { t } = useTranslation("vault");
  const config = useAppStore((s) => s.config);
  const port = useAppStore((s) => s.port);
  const saveVaultConfig = useAppStore((s) => s.saveVaultConfig);

  const [enabled, setEnabled] = useState(false);
  const [repo, setRepo] = useState("");
  const [python, setPython] = useState("");
  const [localaiHome, setLocalaiHome] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  // 儲存與帶入進行中，整張卡的輸入與按鈕一起鎖住：否則請求回來時畫面上的草稿已經不是送出的那份，「已儲存」會說謊
  const [busy, setBusy] = useState<null | "save" | "import">(null);
  // 鎖住時按鈕 disabled，WebKit 會把鍵盤焦點丟到頁面最外層；解鎖後還給按下的那顆鈕。
  // 只記「按下時焦點就在它上面」的（鍵盤操作）：WebKit 用滑鼠點按鈕不會給它焦點，硬給會多出焦點框
  const saveBtn = useRef<HTMLButtonElement>(null);
  const importBtn = useRef<HTMLButtonElement>(null);
  const refocus = useRef<HTMLButtonElement | null>(null);
  const rememberFocus = (btn: HTMLButtonElement | null) => {
    refocus.current = btn !== null && document.activeElement === btn ? btn : null;
  };
  useEffect(() => {
    const btn = refocus.current;
    if (busy !== null || btn === null) return;
    refocus.current = null;
    // 等待中使用者把焦點移到別處就不搶回來
    if (document.activeElement === null || document.activeElement === document.body) btn.focus();
  }, [busy]);
  // 等待中用滑鼠點了任何地方也取消：WebKit 點按鈕或空白不移動焦點，焦點還在 body，上面的判斷分不出來
  useEffect(() => {
    if (busy === null) return;
    const cancel = () => { refocus.current = null; };
    document.addEventListener("pointerdown", cancel, true);
    return () => document.removeEventListener("pointerdown", cancel, true);
  }, [busy]);

  // config 第一次就緒才灌進本地 state（同 Settings 訂閱費的寫法）：之後使用者輸入中的值不會被覆蓋
  const [initialized, setInitialized] = useState(false);
  useEffect(() => {
    if (!initialized && config != null) {
      const v = readVaultConfig(config);
      setEnabled(v.enabled);
      setRepo(v.repo);
      setPython(v.python);
      setLocalaiHome(v.localai_home);
      setInitialized(true);
    }
  }, [config, initialized]);

  const showError = (e: unknown) => {
    console.error("[VaultCard] 失敗", e);
    const code = e instanceof VaultError ? e.code : null;
    const key = code !== null ? CODE_KEY[code] : undefined;
    setError(key ? t(key) : t("card.errors.save_failed", { msg: e instanceof Error ? e.message : String(e) }));
  };

  // 改任何欄位（含開關）：上一次的「已儲存」與錯誤訊息都不再對應畫面上的值
  const onEdited = () => { setSaved(false); setError(null); };

  const onSave = async () => {
    if (busy !== null || port == null) return;
    rememberFocus(saveBtn.current);
    setError(null);
    setSaved(false);
    setBusy("save");
    try {
      await saveVaultConfig({ enabled, repo: repo.trim(), python: python.trim(), localai_home: localaiHome.trim() });
      // 欄位改成後端回的設定（＝存檔的值），畫面才不會留著沒修剪的草稿卻寫「已儲存」
      const v = readVaultConfig(useAppStore.getState().config);
      setEnabled(v.enabled);
      setRepo(v.repo);
      setPython(v.python);
      setLocalaiHome(v.localai_home);
      setSaved(true);
    } catch (e) {
      showError(e);
    } finally {
      setBusy(null);
    }
  };

  const onImport = async () => {
    if (busy !== null || port == null) return;
    rememberFocus(importBtn.current);
    setError(null);
    setSaved(false);
    setBusy("import");
    try {
      const p = await fetchPanelPaths(port);
      setRepo(p.repo);
      setPython(p.python);
      setLocalaiHome(p.localai_home);
    } catch (e) {
      showError(e);
    } finally {
      setBusy(null);
    }
  };

  const field = (label: string, value: string, set: (v: string) => void) => (
    <label className="settings-rrow">
      <span>{label}</span>
      <input className="settings-input" value={value} spellCheck={false} disabled={busy !== null}
             onChange={(e) => { set(e.target.value); onEdited(); }} />
    </label>
  );

  return (
    <>
      <div className="settings-sec-title">{t("card.title")}</div>
      <div className="settings-subs-hint">{t("card.hint")}</div>
      {error && <div className="settings-error">{error}</div>}
      <label className="settings-rrow">
        <input type="checkbox" checked={enabled} disabled={busy !== null}
               onChange={(e) => { setEnabled(e.target.checked); onEdited(); }} />
        <span>{t("card.enabled")}</span>
      </label>
      {enabled && (
        <>
          {field(t("card.repo"), repo, setRepo)}
          {field(t("card.python"), python, setPython)}
          {field(t("card.localaiHome"), localaiHome, setLocalaiHome)}
          <div className="settings-rrow">
            <button ref={importBtn} type="button" className="settings-btn-ghost" disabled={busy !== null} onClick={() => void onImport()}>{t("card.importPanel")}</button>
          </div>
        </>
      )}
      <div className="settings-rrow">
        <button ref={saveBtn} type="button" className="settings-btn-primary" disabled={busy !== null} onClick={() => void onSave()}>{t("card.save")}</button>
        {saved && <span className="settings-subs-hint">{t("card.saved")}</span>}
      </div>
    </>
  );
}
