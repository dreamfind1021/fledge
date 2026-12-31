// 開工的確認框。「確認開工」釘在視窗的固定高度，平常就蓋在面板標題列那一格：會打開這個框的按鈕都在下面的捲動區，
// 到不了那裡；那一列沒有可以按的東西，連按「確認開工」的第二下也碰不到別的。
// 什麼時候作廢由 dispatchLaunch 的 `watch` 決定，這裡只負責畫。
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { LaunchItem } from "../lib/dispatchApi";
import { BAR, confirmAsk, endAsk, ignoreRepeat, PIN, pressOf, settleAsk } from "../lib/dispatchLaunch";
import { useDispatchStore, type Asking } from "../store/useDispatchStore";
import "./LaunchConfirm.css";

/** 每一次確認都是新的框，不沿用上一次的焦點與捲動位置。 */
let lastId = 0;
const idsByAsk = new WeakMap<Asking, number>();
function idOf(ask: Asking): number {
  const id = idsByAsk.get(ask) ?? (lastId += 1);
  idsByAsk.set(ask, id);
  return id;
}

/** 組字剛結束後這段時間內的 Esc 是給輸入法的。理由見 VaultWorkspaceDialog.tsx。 */
const IME_END_WINDOW_MS = 500;
/** 警告占掉高度之後，清單至少還要看得到這麼高。 */
const MIN_LIST_SEEN_PX = 60;

export function LaunchConfirm() {
  const asking = useDispatchStore((s) => s.asking);
  return asking === null ? null : <ConfirmBox key={idOf(asking)} ask={asking} />;
}

/** `name`＝使用者替新的總調度取的名字，來自這一次確認，不是卡片。 */
function Entry({ item, name }: { item: LaunchItem; name: string }) {
  const { t } = useTranslation("dispatch");
  const facts = [
    ...(name === "" ? [] : [[t("confirm.name"), name]]),
    [t("card.project"), item.snapshot!.project_path],
    [t("card.account"), item.snapshot!.account],
    ...(item.snapshot!.ws === null ? [] : [[t("card.ws"), item.snapshot!.ws]]),
    ...(item.kind === "manual" ? [] : [[t("card.request_id"), item.id]]),
  ];
  return (
    <li>
      <strong><bdi>{item.kind === "manual" ? t("kind.manual") : item.title || t("card.untitled")}</bdi></strong>
      <dl>{facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd><bdi>{value}</bdi></dd></div>)}</dl>
    </li>
  );
}

function useEscape(onEscape: () => void): void {
  const latest = useRef(onEscape);
  latest.current = onEscape;
  useEffect(() => {
    let endedAt = -Infinity;
    const onCompositionEnd = (e: CompositionEvent) => { endedAt = e.timeStamp; };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || e.keyCode === 229) return;
      const isForIme = e.timeStamp - endedAt < IME_END_WINDOW_MS;
      endedAt = -Infinity;                    // 只吃掉一次
      if (isForIme) return;
      e.preventDefault();
      latest.current();
    };
    window.addEventListener("compositionend", onCompositionEnd, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("compositionend", onCompositionEnd, true);
      window.removeEventListener("keydown", onKey);
    };
  }, []);
}

function ConfirmBox({ ask }: { ask: Asking }) {
  const { t } = useTranslation("dispatch");
  const isReady = useDispatchStore((s) => s.isAskReady);
  const title = useRef<HTMLElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [hasMore, setHasMore] = useState(false);

  // 在瀏覽器畫出來之前量。件數沒有被切掉、清單看得到，才能成立；按鈕的位置由 `settleAsk` 自己量
  useLayoutEffect(() => {
    const [head, body] = [title.current!, list.current!];
    settleAsk(ask, head.scrollWidth <= head.clientWidth && body.clientHeight >= Math.min(body.scrollHeight, MIN_LIST_SEEN_PX));
  }, [ask]);
  useLayoutEffect(() => { if (isReady) cancel.current!.focus(); }, [isReady]);
  const measure = () => {
    const el = list.current;
    if (el) setHasMore(el.scrollHeight - el.scrollTop - el.clientHeight > 1);
  };
  useLayoutEffect(measure);

  // 關掉後焦點回到按下去的那一顆。可能已經捲出去了，照樣回，但不捲動畫面
  useEffect(() => () => {
    const { opener } = ask;
    if (opener.isConnected && opener.getClientRects().length > 0 && !opener.matches(":disabled")) opener.focus({ preventScroll: true });
  }, [ask]);
  useEscape(() => endAsk(ask));

  const { left, width, windowHeight } = ask.place;
  const buttonHeight = BAR.buttonHeight;
  return (
    // 點外面的暗色區域不關框：不然在「同意」上連按兩下，會變成打開又關掉
    <div className={`launch-overlay${isReady ? "" : " is-preparing"}`} role="alertdialog" aria-modal="true" aria-label={t("confirm.label")} onKeyDown={ignoreRepeat}>
      <div className="launch-box" style={{ left, width, top: PIN.top, maxHeight: windowHeight - PIN.top }}>
        <div className="launch-bar" style={{ height: PIN.barHeight, padding: `${PIN.buttonTop}px ${BAR.padding}px 0`, gap: BAR.gap }}>
          <strong ref={title} style={{ lineHeight: `${buttonHeight}px` }}>{ask.items.length > 1 ? t("confirm.title_many", { n: ask.items.length }) : t("confirm.title")}</strong>
          <button ref={cancel} type="button" className="dispatch-btn launch-cancel" style={{ width: BAR.cancelWidth, height: buttonHeight }}
            onClick={() => endAsk(ask)}>{t("card.cancel")}</button>
          <button type="button" className="dispatch-btn dispatch-btn-primary launch-go" style={{ width: BAR.goWidth, height: buttonHeight }}
            onClick={(e) => confirmAsk(ask, pressOf(e))}>{t("confirm.go")}</button>
        </div>
        {/* 警告不跟著清單捲：開框當下一定看得到 */}
        {ask.items.some((i) => i.maybe_processed) && <p className="dispatch-warn launch-warn">{t("earlier.ask")}</p>}
        {ask.wasUnseen && <p className="dispatch-warn launch-warn">{t("confirm.renewed")}</p>}
        {ask.isReused && <p className="dispatch-warn launch-warn">{t("new.used")}</p>}
        <ul className="launch-list" ref={list} onScroll={measure} tabIndex={0}>
          {ask.items.map((item) => <Entry key={item.id} item={item} name={ask.name} />)}
        </ul>
        {/* 一直占著位置：量完才冒出來的話，清單會被擠到比量的時候小 */}
        <p className={`dispatch-brief-more launch-more${hasMore ? " is-on" : ""}`} aria-hidden={!hasMore}>{t("card.more_below")}</p>
      </div>
    </div>
  );
}
