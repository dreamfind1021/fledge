// 新的總調度：使用者自己寫的兩格。字在調度的 store，這裡只負責畫，收掉再畫出來都還在。
import { useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { scheduleNameCheck } from "../lib/manualDraft";
import { useAppStore } from "../store/useAppStore";
import { isManualPending, useDispatchStore } from "../store/useDispatchStore";

const NAME_PROBLEMS: readonly string[] = ["too_long", "multiline", "control", "special", "too_big"];

/** 名字為什麼不能用。檢查的不是現在這幾個字就先不說。 */
function NameProblem() {
  const { t } = useTranslation("dispatch");
  const { text, nameCheck } = useDispatchStore((s) => s.manual);
  if (text.name === "" || nameCheck === null || nameCheck.raw !== text.name || nameCheck.problem === null) return null;
  const { problem, max } = nameCheck;
  return <p className="dispatch-warn" role="status">{t(`new.name_${NAME_PROBLEMS.includes(problem) ? problem : "unknown"}`, { max })}</p>;
}

/** `open`＝開工區裡；`kept`＝現在開不了總調度，只讓使用者拿得回寫過的字。
 *  送出之後還不知道結果時唯讀，不停用：停用的格子選不了字，也就複製不了。 */
export function ManualInput({ mode }: { mode: "open" | "kept" }) {
  const { t } = useTranslation("dispatch");
  const id = useId();
  const { text, launchedBrief } = useDispatchStore((s) => s.manual);
  const isLocked = useDispatchStore((s) => isManualPending(s.attempts));
  const isMoving = useDispatchStore((s) => s.isMoving);
  const isCovered = useAppStore((s) => s.isCovered);
  const { editManual, clearUsedBrief } = useDispatchStore.getState();
  // 清掉就拿不回來：面板被蓋住（鍵盤仍走得到這裡）、位置剛變過時按下的都不算。畫面還沒跟上時按到也一樣，所以按下去再看一次
  const onClear = () => {
    if (useAppStore.getState().isCovered || useDispatchStore.getState().isMoving) return;
    clearUsedBrief();
  };
  return (
    // 不用表單：在格子裡按 Enter 不能送出任何東西
    <div className="dispatch-write">
      {mode === "kept" && <p className="dispatch-write-title">{t("new.kept")}</p>}
      <label className="dispatch-write-label" htmlFor={`${id}-name`}>{t("new.name")}</label>
      <input id={`${id}-name`} className="dispatch-field" type="text" autoComplete="off" spellCheck={false} readOnly={isLocked} value={text.name}
        onChange={(e) => { if (editManual({ name: e.target.value })) scheduleNameCheck(); }} />
      <NameProblem />
      <label className="dispatch-write-label" htmlFor={`${id}-first`}>{t("new.first")}</label>
      <textarea id={`${id}-first`} className="dispatch-field dispatch-field-long" rows={4} spellCheck={false} readOnly={isLocked} value={text.brief}
        onChange={(e) => editManual({ brief: e.target.value })} />
      {launchedBrief !== null && text.brief === launchedBrief && (
        <div className="dispatch-renewed">
          <p className="dispatch-warn" role="status">{t("new.used")}</p>
          {!isLocked && (
            <button type="button" className="dispatch-btn" data-guard="clear-first" disabled={isMoving || isCovered} onClick={onClear}>{t("new.clear_first")}</button>
          )}
        </div>
      )}
    </div>
  );
}

/** 開不了總調度的時候，第一句話有字就直接列出來。出現之後刪光字也不收：正在打字的那一格不能不見，離開這個狀態才收。 */
export function KeptInput() {
  const hasText = useDispatchStore((s) => s.manual.text.brief !== "");
  const wasShown = useRef(false);
  if (hasText) wasShown.current = true;
  return wasShown.current ? <ManualInput mode="kept" /> : null;
}
