import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Workflow } from "lucide-react";
import { DispatchError, putDispatcherProject, readDispatcherProject } from "../lib/dispatchApi";
import { useAppStore } from "../store/useAppStore";

/** 判別碼 → 說明。表外的一律說沒有存成，不把代碼直接顯示出來。 */
const CODE_KEY: Record<string, string> = {
  dispatch_in_use: "setting.errors.dispatch_in_use",
  unknown_project: "setting.errors.unknown_project",
};

/** 設定頁的「總調度專案」卡：調度功能的開關。只能從側欄上已有的專案選，按「儲存」才生效。 */
export function DispatchCard() {
  const { t } = useTranslation("dispatch");
  const saved = useAppStore((s) => readDispatcherProject(s.config));
  const projects = useAppStore((s) => s.projects);
  const isListKnown = useAppStore((s) => s.projectsLoaded);
  const [draft, setDraft] = useState<string | null>(null);      // null＝沒有改過，跟著存好的值
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isSaved, setIsSaved] = useState(false);

  const value = draft ?? saved;
  const isListed = (path: string) => projects.some((p) => p.path === path);
  // 同名的專案只看名稱分不出來，才補上路徑
  const label = (name: string, path: string) =>
    projects.filter((p) => p.name === name).length > 1 ? `${name} (${path})` : name;

  const choose = (path: string) => {
    setDraft(path);
    setError(null);
    setIsSaved(false);
  };

  const save = async () => {
    const { port } = useAppStore.getState();
    if (isBusy || port === null) return;
    setIsBusy(true);
    setError(null);
    setIsSaved(false);
    try {
      const config = await putDispatcherProject(port, value);
      if (useAppStore.getState().port !== port) return;      // 換過背景服務，這份設定不是現在這一個的
      useAppStore.setState({ config });
      setDraft(null);
      setIsSaved(true);
    } catch (e) {
      console.error("[DispatchCard] 儲存失敗", e);
      const isAnswered = e instanceof DispatchError && e.status >= 400;
      // 有回應的失敗一定沒有存，畫面回到真正的值；沒回應的可能已經存了，選的留著讓使用者再按一次
      if (isAnswered) setDraft(null);
      setError(isAnswered ? CODE_KEY[e.code ?? ""] ?? "setting.errors.save_failed" : "setting.errors.no_reply");
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <>
      <div className="settings-sec-title">
        <Workflow size={14} strokeWidth={2} />
        <span>{t("setting.title")}</span>
        <span className="dispatch-tag">{t("experimental")}</span>
      </div>
      <p className="st-note">{t("setting.hint")}</p>
      {error !== null && <div className="settings-error">{t(error)}</div>}
      {isListKnown && value !== "" && !isListed(value) && <div className="settings-error">{t("setting.missing")}</div>}
      <div className="settings-add-row">
        <select className="settings-add-select is-wide" aria-label={t("setting.title")} value={value} disabled={isBusy}
          onChange={(e) => choose(e.target.value)}>
          <option value="">{t("setting.none")}</option>
          {value !== "" && !isListed(value) && <option value={value}>{value}</option>}
          {projects.map((p) => <option key={p.path} value={p.path}>{label(p.name, p.path)}</option>)}
        </select>
        {/* 不用 disabled：停用的按鈕會丟掉鍵盤焦點。儲存中再按由 `save` 擋下 */}
        <button type="button" className="settings-btn-primary" aria-disabled={isBusy} onClick={() => void save()}>{t("setting.save")}</button>
      </div>
      {isListed(value) && <p className="st-note is-path">{value}</p>}
      {isSaved && <p className="st-note is-result">{t("setting.saved")}</p>}
    </>
  );
}
