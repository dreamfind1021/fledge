import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Workflow } from "lucide-react";
import { readDispatcherProject } from "../lib/dispatchApi";
import { useAppStore } from "../store/useAppStore";
import { useDispatchStore } from "../store/useDispatchStore";
import { isGoodNews, useDispatcherSetting } from "../store/useDispatcherSetting";

/** 設定頁的「總調度專案」卡：調度功能的開關。只能從側欄上已有的專案選，按「儲存」才生效。 */
export function DispatchCard() {
  const { t } = useTranslation("dispatch");
  const saved = useAppStore((s) => readDispatcherProject(s.config));
  const projects = useAppStore((s) => s.projects);
  const isListKnown = useAppStore((s) => s.projectsLoaded);
  const link = useDispatchStore((s) => s.link);
  const { draft, saving, unsure, note, choose, save, leave } = useDispatcherSetting();
  useEffect(() => leave, [leave]);

  const isSaving = saving !== null;
  const value = draft ?? saving ?? unsure ?? saved;
  const isListed = (path: string) => projects.some((p) => p.path === path);
  // 同名的專案只看名稱分不出來，才補上路徑
  const label = (name: string, path: string) =>
    projects.filter((p) => p.name === name).length > 1 ? `${name} (${path})` : name;
  // 換過一段連線、或存好的值又被別的回應換掉，先前的結果就不是現在的
  const noteKey = note !== null && note.link === link && note.path === saved ? note.key : null;

  return (
    <>
      <div className="settings-sec-title">
        <Workflow size={14} strokeWidth={2} />
        <span>{t("setting.title")}</span>
        <span className="dispatch-tag">{t("experimental")}</span>
      </div>
      <p className="st-note">{t("setting.hint")}</p>
      {unsure !== null && !isSaving && <div className="settings-error">{t("setting.errors.unsure")}</div>}
      {noteKey !== null && !isGoodNews(noteKey) && <div className="settings-error">{t(noteKey)}</div>}
      {isListKnown && value !== "" && !isListed(value) && <div className="settings-error">{t("setting.missing")}</div>}
      <div className="settings-add-row">
        <select className="settings-add-select is-wide" aria-label={t("setting.title")} value={value} disabled={isSaving}
          onChange={(e) => choose(e.target.value)}>
          <option value="">{t("setting.none")}</option>
          {value !== "" && !isListed(value) && <option value={value}>{value}</option>}
          {projects.map((p) => <option key={p.path} value={p.path}>{label(p.name, p.path)}</option>)}
        </select>
        {/* 不用 disabled：停用的按鈕會丟掉鍵盤焦點。儲存中再按由 `save` 擋下 */}
        <button type="button" className="settings-btn-primary" aria-disabled={isSaving} onClick={() => void save()}>{t("setting.save")}</button>
      </div>
      {isListed(value) && <p className="st-note is-path">{value}</p>}
      {noteKey !== null && isGoodNews(noteKey) && <p className="st-note is-result">{t(noteKey)}</p>}
    </>
  );
}
