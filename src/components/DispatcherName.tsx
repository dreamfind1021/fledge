// 總調度在畫面上叫什麼：有名字就用名字，沒有就用代號。
import { useTranslation } from "react-i18next";
import "./Dispatch.css";

type Layout = "line" | "stack";

/** 給只收純文字的屬性用。名字用接的，不放進翻譯字串：裡面的 `{{id}}` 會被換掉。 */
export function dispatcherNameText(
  t: (key: string, vars?: Record<string, string>) => string, runId: string, name: string, layout: Layout,
): string {
  const code = t("run.name", { id: runId.slice(0, 4) });
  if (name === "") return code;
  return layout === "line" ? `${t("run.prefix")}${name}` : `${code} ${name}`;
}

/** `line`＝「總調度：名字」，不顯示代號；`stack`＝代號一行、名字一行。沒有名字時兩種都只有代號。
 *  名字單獨放在 `<bdi>`：由右到左的文字不會動到前面那一段。 */
export function DispatcherName({ runId, name, layout }: { runId: string; name: string; layout: Layout }) {
  const { t } = useTranslation("dispatch");
  const hasPrefix = layout === "line" && name !== "";
  return (
    <span className={`dispatch-name is-${layout}`}>
      <span className="dispatch-name-fixed" dir="ltr">{hasPrefix ? t("run.prefix") : dispatcherNameText(t, runId, "", layout)}</span>
      {name !== "" && <bdi className="dispatch-name-own">{name}</bdi>}
    </span>
  );
}
