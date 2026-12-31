// 開工：按「同意」只打開確認框，按了框上的「確認開工」才送出；沒收到回應時一直問到有答案、開好之後第一次掛上分頁。
//
// 狀態放在調度的 store，輪詢才知道還有事要問；這裡掛在 App，跟面板開不開無關。
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import i18n from "../i18n";
import { useAppStore } from "../store/useAppStore";
import {
  elapsed, isBootGone, isManualPending, MAX_OPERABLE_AGE_MS, now, useDispatchStore, type Arrival, type Asking, type AskRefusal, type Attempt, type HeadNote, type Place,
} from "../store/useDispatchStore";
import { DispatchError, postLaunch, settleAttempt, type DispatchLang, type DispatchState, type LaunchItem, type LaunchRequestItem, type LaunchResult } from "./dispatchApi";
import { countReads, currentLang, onPoll, readAgain } from "./dispatchPoll";
import { settleClosings } from "./dispatchWork";
import { forgetDraftRequests, retryNameCheck } from "./manualDraft";

/** 一次最多同意幾筆，和 sidecar 相同。 */
export const LAUNCH_BATCH_MAX = 6;

type CardRef = Pick<LaunchItem, "kind" | "run_id" | "id">;

/** 收件匣與手動的 `run_id` 是預先配的，會換，不能用來認卡片。 */
export const cardKey = (item: CardRef) => `${item.kind}:${item.kind === "proposal" ? item.run_id : ""}:${item.id}`;

/** 開好了或可能開過：這一張永遠不能再按。 */
export const isFinal = (result: LaunchResult | null | undefined) =>
  result?.outcome === "created" || result?.code === "start_lost";

export type AttemptStatus = "none" | "sending" | "unknown" | LaunchResult;

/** 這個畫面最近一次按下的結果。`isPast`＝說的已經不是眼前這份：內容換了一版，或說它不見了、之後又讀得到。
 *  永久的（開過、可能開過）跟著編號走，不會過去。 */
function ownResult(item: LaunchItem): { result: LaunchResult; isPast: boolean } | null {
  const { results, sent } = useDispatchStore.getState();
  const mine = results[cardKey(item)];
  if (!mine) return null;
  const isBack = mine.result.code === "gone" && item.snapshot !== null && (sent?.seq ?? 0) > mine.afterSeq;
  return { result: mine.result, isPast: !isFinal(mine.result) && (mine.fingerprint !== item.fingerprint || isBack) };
}

function statusOf(item: LaunchItem): AttemptStatus {
  const { attempts } = useDispatchStore.getState();
  const attempt = attempts[cardKey(item)];
  if (attempt) return attempt.phase;
  const mine = ownResult(item);
  if (mine) return mine.isPast ? "none" : mine.result;
  // 重新載入之後只剩伺服器記得的。檔案明明在、內容也是現在這份，就不能說它不見了或變了
  const theirs = item.result;
  return theirs === null || (item.snapshot !== null && (theirs.code === "gone" || theirs.code === "stale")) ? "none" : theirs;
}

/** 上一次按下為什麼沒開成。卡片換了一版也要說：收件匣沒開成就會重配編號，沒有人改也會換。
 *  「內容變了」不用，換版的提示已經說了。 */
export function lastFailure(item: LaunchItem): LaunchResult | null {
  const mine = ownResult(item);
  return mine?.isPast && mine.result.code !== "stale" ? mine.result : null;
}

/** 這一張的狀態：正在送、結果不明、最近一次的結果。 */
export function useAttemptStatus(item: LaunchItem): AttemptStatus {
  // 任何一個變了就重算
  useAppStore((s) => s.isCovered);
  useDispatchStore((s) => s.attempts);
  useDispatchStore((s) => s.results);
  return statusOf(item);
}

/** 這張卡片本身能不能開，不看現在的內容新不新：給畫面決定要不要給按鈕、能不能勾。 */
export function isOffered(item: LaunchItem): boolean {
  const status = statusOf(item);
  return item.state === "pending" && item.blocked === null && item.snapshot !== null
    && status !== "sending" && status !== "unknown" && !(typeof status === "object" && isFinal(status));
}

/** 這張預覽是不是用眼前那一格的字要來的。比的是兩份原文，不拿 sidecar 整理過的字來比：
 *  改了又改回來就還是同一份，不用再要一次。 */
export function isManualCurrent(item: LaunchItem): boolean {
  const { draft, text, isUpdating } = useDispatchStore.getState().manual;
  return draft?.item === item && draft.sentBrief === text.brief && !isUpdating;
}

/** 名字可以用：沒填，或檢查過的就是現在這幾個字而且沒有問題。 */
export function isNameReady(): boolean {
  const { text: { name }, nameCheck } = useDispatchStore.getState().manual;
  return name === "" || (nameCheck?.raw === name && nameCheck.problem === null);
}

/** 會用的名字。沒填就是空字串，不沿用上一次檢查的結果。 */
export function effectiveName(): string {
  const { text, nameCheck } = useDispatchStore.getState().manual;
  return text.name === "" ? "" : nameCheck?.name ?? "";
}

/** 開好了，卡片只剩一條。 */
export const isDone = (item: LaunchItem) => {
  const status = statusOf(item);
  return item.state === "created" || (typeof status === "object" && status.outcome === "created");
};

/** 現在按「同意」有沒有用。給畫面決定按鈕要不要停用。
 *  不看 `isMoving`：按到別張最多打開確認框，框上認得出是哪一張。會改寫紀錄的（看過了、勾選）由它們自己看。 */
export function canLaunch(item: LaunchItem, lang = useDispatchStore.getState().sent?.lang): boolean {
  return !useAppStore.getState().isCovered && isLaunchable(item, lang) && (item.kind !== "manual" || isNameReady());
}

/** 這一張現在能不能開。`lang` 是這張卡片用哪個語言組的：換了語言，前言就和使用者看到的不同。
 *  每次都用當下的時間與連線判斷，送出的那一刻一定要再問一次。
 *  不看 `isMoving`：確認框開著時它一直是真，看了的話確認會被自己的框擋掉。 */
function isLaunchable(item: LaunchItem, lang: DispatchLang | undefined): boolean {
  const store = useDispatchStore.getState();
  return isOffered(item) && lang === currentLang()
    && (item.kind !== "manual" || (isManualCurrent(item) && !isManualPending(store.attempts)))
    && (item.kind === "proposal" ? store.isRunOperable(item.run_id) : store.canAct());
}

/** 送出確認過的卡片，順序就是開的順序。回傳送出幾筆：有一筆不能送就整批不送，不然少了哪幾張沒有人會說。
 *  不匯出：只有 `confirmAsk` 可以呼叫。
 *
 *  寫入 `attempts` 那一刻，這次開工就成立了：手動的兩格原文從那時起鎖住。寫入會同步通知別人，
 *  所以請求要先組好，之後不再讀 store，也不再問能不能開（會看到自己剛寫的那一筆）。 */
function launchItems(ask: Asking): number {
  const { port } = useAppStore.getState();
  const { data, link } = useDispatchStore.getState();
  const { items, lang } = ask;
  if (port === null || data === null || items.length === 0 || ask.isSpoiled || !items.every((item) => isLaunchable(item, lang))) return 0;

  const attempts = items.map(({ kind, run_id, id, title, fingerprint, snapshot }): Attempt => ({
    attemptId: crypto.randomUUID(), item: { kind, run_id, id }, title, fingerprint, port, bootId: data.boot_id, link, phase: "sending", ...now(),
    ...(kind === "manual" ? { hasBrief: snapshot!.brief !== "" } : {}),
  }));
  // 名字與第一句話用確認框綁定的那一份。其他種類不能帶這兩欄，帶了會被拒絕
  const requests = items.map(({ kind, run_id, id, fingerprint, snapshot }, i): LaunchRequestItem => ({
    kind, run_id, id, fingerprint, attempt_id: attempts[i].attemptId, ...(kind === "manual" ? { name: ask.name, brief: snapshot!.brief } : {}),
  }));
  // 同一刻就記下：連按兩下時，第二下看得到第一下
  const manual = attempts.find((a) => a.item.kind === "manual");
  const send = () => void postLaunch(port, data.boot_id, lang, requests)
    .then(({ results }) => {
      attempts.forEach((a) => conclude(a, results.find((r) => r.attempt_id === a.attemptId)));
    })
    .catch((e) => {
      if (isBootChanged(e)) forget(attempts);
      else attempts.forEach(markUnknown);      // 逾時、忙、連不上：可能開了也可能沒開，只有 sidecar 知道
    });
  let isCommitted = false;
  try {
    useDispatchStore.setState((s) => {
      const results = { ...s.results };
      attempts.forEach((a) => delete results[cardKey(a.item)]);
      // 手動的每次都是新編號：又試一次，前一次「可以再試」的說明就過時了。可能開過的那種留著
      const isRetried = (key: string) => key.startsWith("manual:") && !isFinal(results[key].result);
      if (manual) Object.keys(results).filter(isRetried).forEach((key) => delete results[key]);
      isCommitted = true;
      return { confirming: null, results, lastManualKey: manual ? cardKey(manual.item) : s.lastManualKey, attempts: { ...s.attempts, ...Object.fromEntries(attempts.map((a) => [cardKey(a.item), a])) } };
    });
  } finally {
    // 有訂閱者出錯也要送：已經鎖住了，不送就沒有人會去問結果，兩格會一直鎖到背景服務重啟。還沒寫進去的不送
    if (isCommitted) send();
  }
  return items.length;
}

// ---- 看過哪一版 ----

const seenKey = (item: LaunchItem) => `${useDispatchStore.getState().data?.boot_id}:${cardKey(item)}`;

/** 使用者看過的是不是眼前這一版。沒有紀錄＝第一次出現，還沒記下來。 */
export function isSeenVersion(item: LaunchItem): boolean {
  const seen = useDispatchStore.getState().seen[seenKey(item)];
  return seen === undefined || seen === item.fingerprint;
}

/** 使用者說看過了。這會改寫紀錄，按錯不會只是開框，所以位置剛變過、別的框開著時都不算。 */
export function markSeen(item: LaunchItem): void {
  if (useAppStore.getState().isCovered || useDispatchStore.getState().isMoving) return;
  useDispatchStore.setState((s) => ({ seen: { ...s.seen, [seenKey(item)]: item.fingerprint } }));
}

// ---- 確認框 ----

/** 滑鼠按在視窗的哪個高度。 */
export interface Press { clientY: number }
/** 用鍵盤觸發的 click 沒有位置（`detail` 是 0）。 */
export const pressOf = (e: Press & { detail: number }): Press | null => (e.detail === 0 ? null : { clientY: e.clientY });

/** 按住不放造成的重複按鍵不算。框裡的按鈕要用：在「同意」上按住 Enter，不能一路按到「取消」或「確認開工」。
 *  會打開框的按鈕也要用：在「取消」上按住 Enter，框關掉、焦點回到「同意」，不能又把框打開。 */
export const ignoreRepeat = (e: Pick<KeyboardEvent, "repeat" | "key" | "preventDefault">): void => {
  if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault();
};

/** 框的上緣釘在視窗的固定高度，不跟著標題列。會開框的按鈕都在面板的捲動區裡，捲動區的上緣最少是
 *  分頁列 40＋標題列 52＝92；「確認開工」的下緣是 50＋4＋30＝84。上面的東西變高，只會離得更遠，
 *  所以在「同意」上不管連按幾下，都碰不到「確認開工」。 */
export const PIN = { top: 50, barHeight: 52, buttonTop: 4 };
/** 尺寸由這裡給樣式檔：開框之前就要算得出放不放得下、「確認開工」落在哪裡。 */
export const BAR = { padding: 18, gap: 8, buttonHeight: 30, cancelWidth: 84, goWidth: 128 };
/** 「確認開工」下面至少要空這麼多，才輪到會開框的按鈕。 */
export const CLEAR_PX = 8;
const MIN_WIDTH = 360;
const MIN_LIST_ROOM = 140;
/** 視窗在螢幕上的位置，差這麼多以內當成沒動。 */
const WINDOW_SLACK_PX = 2;

const GO_TOP = PIN.top + PIN.buttonTop;
const GO_BOTTOM = GO_TOP + BAR.buttonHeight;

const shown = (selector: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].filter((el) => el.getClientRects().length > 0);

function readPlace(): Place | null {
  const [head] = shown(".dispatch-head");
  if (!head) return null;
  const { left, width } = head.getBoundingClientRect();
  return { left, width, windowWidth: window.innerWidth, windowHeight: window.innerHeight, screenX: window.screenX, screenY: window.screenY };
}

/** 放得下兩顆按鈕、件數與清單。 */
const isRoomy = ({ left, width, windowWidth, windowHeight }: Place) =>
  width >= MIN_WIDTH && left >= 0 && left + width <= windowWidth + 0.5 && windowHeight - PIN.top - PIN.barHeight >= MIN_LIST_ROOM;

/** 會開框的按鈕按得到的地方，是不是都離 `bottom` 夠遠。 */
const isAllBelow = (bottom: number) => shown(".dispatch-root").every((el) => el.getBoundingClientRect().top >= bottom + CLEAR_PX);

/** 「確認開工」現在實際畫在哪裡；不在預定的位置就回 null。樣式之後才變的也看得到。 */
function goBox({ left, width }: Place): DOMRect | null {
  const box = document.querySelector(".launch-go")?.getBoundingClientRect();
  if (!box) return null;
  const right = left + width - BAR.padding;
  const off = [box.left - (right - BAR.goWidth), box.right - right, box.top - GO_TOP, box.bottom - GO_BOTTOM];
  return off.every((px) => Math.abs(px) <= 1) ? box : null;
}

const hasWindowChanged = ({ windowWidth, windowHeight, screenX, screenY }: Place) =>
  window.innerWidth !== windowWidth || window.innerHeight !== windowHeight
  || Math.abs(window.screenX - screenX) > WINDOW_SLACK_PX || Math.abs(window.screenY - screenY) > WINDOW_SLACK_PX;

const listedItems = (data: DispatchState) => [...data.inbox.items, ...data.runs.flatMap((r) => r.proposals.items)];

/** 這一次現在還算不算數；不算的話回原因。 */
function whyInvalid({ items, lang, bootId, place, wasUnseen, hasSettled, isSpoiled }: Asking): AskRefusal | null {
  if (isSpoiled) return "outdated";      // 可能已經改回原樣，只看現在的內容看不出來
  const { data } = useDispatchStore.getState();
  const { tabs, activeTabId, isCovered } = useAppStore.getState();
  if (hasWindowChanged(place)) return "moved";
  if (!data?.enabled || data.boot_id !== bootId || isCovered) return "outdated";
  if (tabs.find((t) => t.id === activeTabId)?.kind !== "dispatch" || shown(".dispatch-root").length === 0) return "outdated";
  // 只有準備中的較早請求還沒記成看過
  if (!(wasUnseen && !hasSettled) && !items.every(isSeenVersion)) return "outdated";
  const listed = listedItems(data);
  const isSame = (item: LaunchItem) => (i: LaunchItem) =>
    cardKey(i) === cardKey(item) && i.fingerprint === item.fingerprint && i.maybe_processed === item.maybe_processed && isLaunchable(i, lang);
  // 手動的草稿不在清單上：從畫面收掉時由 `endAskAbout` 通知
  return items.every((item) => isLaunchable(item, lang) && (item.kind === "manual" ? data.config_readable : listed.some(isSame(item))))
    ? null : "outdated";
}

/** 按下「同意」：只打開確認框，不送任何請求。這裡只是開始準備，畫出來量過才由 `settleAsk` 正式成立。
 *  開不成的什麼紀錄都不改，原因由 `onRefused` 說。 */
export function askLaunch(
  items: LaunchItem[], from: { opener: HTMLElement; press: Press | null }, on: Pick<Asking, "onSent" | "onRefused">,
  lang = useDispatchStore.getState().sent?.lang,
): void {
  const { data, confirming, isMoving, headNote, manual } = useDispatchStore.getState();
  // 標題列的提示過時了。清掉會通知別人，所以沒開成時才單獨清，清完就結束；開成的和開框同一次寫入
  const refuse = (reason: AskRefusal) => {
    if (headNote !== null) forgetHeadNote();
    on.onRefused(reason);
  };
  const ready = items.slice(0, LAUNCH_BATCH_MAX);
  const isManual = ready[0]?.kind === "manual";
  // `confirming` 比 `asking` 晚清：上一次按了確認、還沒送出去的時候，不能插進另一次
  if (data === null || lang === undefined || confirming !== null || useAppStore.getState().isCovered
    || ready.length === 0 || !ready.every((item) => isLaunchable(item, lang)) || (isManual && !isNameReady())) return refuse("outdated");
  // 較早的請求：這一下同時算看過新的內容，會改寫紀錄，所以位置剛變過時不算。其他的沒看過就不能問
  const wasUnseen = !ready.every(isSeenVersion);
  if (wasUnseen && (ready.length !== 1 || !ready[0].maybe_processed)) return refuse("outdated");
  if (wasUnseen && isMoving) return refuse("moved");
  const place = readPlace();
  if (place === null || !isRoomy(place)) return refuse("narrow");
  if (!isAllBelow(GO_BOTTOM) || (from.press !== null && from.press.clientY < GO_BOTTOM + CLEAR_PX)) return refuse("moved");

  const ask: Asking = { ...on, items: ready, lang, bootId: data.boot_id, place, opener: from.opener, wasUnseen,
    name: isManual ? effectiveName() : "", isReused: isManual && manual.text.brief === manual.launchedBrief, hasSettled: false, isSpoiled: false, stop: () => {} };
  const why = whyInvalid(ask);
  if (why !== null) return refuse(why);
  ask.stop = watch(ask);      // 先看著再寫入：寫入時會同步通知別的訂閱者，內容可能就在那時變掉
  useDispatchStore.setState({ asking: ask, confirming: ask, isAskReady: false, headNote: null });
}

/** 框畫好了、還沒看得見。`isFit`＝件數沒有被切掉、清單看得到。位置都對、條件都還在，才一次寫入「成立」與「看過」。 */
export function settleAsk(ask: Asking, isFit: boolean): void {
  if (useDispatchStore.getState().asking !== ask || ask.hasSettled) return;
  const go = goBox(ask.place);
  if (!isFit || go === null) return spoil(ask, "narrow");
  if (!isAllBelow(go.bottom)) return spoil(ask, "moved");
  const why = whyInvalid(ask);
  if (why !== null) return spoil(ask, why);
  ask.hasSettled = true;
  const [first] = ask.items;
  useDispatchStore.setState((s) => ({ isAskReady: true, seen: ask.wasUnseen ? { ...s.seen, [seenKey(first)]: first.fingerprint } : s.seen }));
}

/** 從寫入之前一直看到送出前最後一次判斷：失效過就結束，變回來也不算。
 *  不靠畫面重畫：兩次重畫之間可能變了又變回來。回傳停止的函式，只停得掉這一次的。 */
function watch(ask: Asking): () => void {
  const check = () => {
    const why = whyInvalid(ask);
    if (why !== null) spoil(ask, why);
  };
  const onLanguage = () => spoil(ask, "outdated");
  const onResize = () => spoil(ask, "moved");
  const every = window.setInterval(check, 500);      // 內容放久了變太舊，store 不會變
  // 視窗的位置沒有事件可聽
  let frame = requestAnimationFrame(function look() {
    if (hasWindowChanged(ask.place)) return spoil(ask, "moved");
    frame = requestAnimationFrame(look);
  });
  i18n.on("languageChanged", onLanguage);
  window.addEventListener("resize", onResize);
  const offs = [
    useDispatchStore.subscribe((s, before) => {
      // 新內容到的時候，上一份已經過期：中間有一段不能操作
      if (s.sent !== before.sent && before.sent !== null && elapsed(before.sent) > MAX_OPERABLE_AGE_MS) spoil(ask, "outdated");
      else check();
    }),
    useAppStore.subscribe(check),
  ];
  return () => {
    window.clearInterval(every);
    cancelAnimationFrame(frame);
    i18n.off("languageChanged", onLanguage);
    window.removeEventListener("resize", onResize);
    offs.forEach((off) => off());
  };
}

/** 這一次失效了。原因只說一次。 */
function spoil(ask: Asking, reason: AskRefusal): void {
  ask.isSpoiled = true;
  if (endAsk(ask)) tellRefused(ask, reason);
}

/** 說明原本由卡片（批次是勾選那一列）自己說。那張卡片不見了、或勾選的內容因此換了，就沒有地方說，改由面板說。
 *  不管原因是哪一種：視窗剛好也在這時移動過，查到的原因會是「畫面剛變動」，但一樣沒有卡片可以說。 */
function tellRefused(ask: Asking, reason: AskRefusal): void {
  if (hasLostPlace(ask)) tellInHead({ text: "changed", at: now() });
  ask.onRefused(reason);
}

/** 內容整份清掉時（斷線、背景服務換過）不算：面板自己會說。手動的草稿不在清單上，也不算。 */
function hasLostPlace({ items }: Asking): boolean {
  const { data } = useDispatchStore.getState();
  if (data === null || items[0].kind === "manual") return false;
  const listed = listedItems(data);
  return items.some((item) => {
    const current = listed.find((i) => cardKey(i) === cardKey(item));
    return current === undefined || current.maybe_processed !== item.maybe_processed      // 移到「較早的請求」，可能收合著
      || (items.length > 1 && (current.fingerprint !== item.fingerprint || !isOffered(current)));
  });
}

const tellInHead = (headNote: HeadNote) => useDispatchStore.setState({ headNote });
export const forgetHeadNote = () => useDispatchStore.setState({ headNote: null });

/** 收掉這一次確認。只收得掉指定的那一次，舊框晚到的動作碰不到新的框。 */
export function endAsk(ask: Asking): boolean {
  if (useDispatchStore.getState().asking !== ask) return false;
  ask.stop();
  useDispatchStore.setState({ asking: null, confirming: null, isAskReady: false });
  return true;
}

/** 這張卡片從畫面上收掉了。 */
export function endAskAbout(item: LaunchItem): void {
  const { asking } = useDispatchStore.getState();
  if (asking?.items.includes(item)) spoil(asking, "outdated");
}

/** 框上的「確認開工」。開工只有這一條路。`press`＝按在哪裡，用鍵盤按的是 null。
 *  這裡的任何一步都不能看 `isMoving`：框開著時它一直是真。 */
export function confirmAsk(ask: Asking, press: Press | null): void {
  if (useDispatchStore.getState().asking !== ask || !ask.hasSettled) return;
  if (goBox(ask.place) === null || (press !== null && (press.clientY < GO_TOP || press.clientY > GO_BOTTOM))) return spoil(ask, "moved");
  const why = whyInvalid(ask);
  if (why !== null) return spoil(ask, why);
  let count = 0;
  try {
    // 清掉的時候會同步通知訂閱者，內容可能就在那時變掉：繼續看到最後一次判斷完才停
    useDispatchStore.setState({ asking: null, isAskReady: false });
    const isGood = whyInvalid(ask) === null;
    ask.stop();
    if (isGood) count = launchItems(ask);
  } finally {
    release(ask);
  }
  if (count > 0) ask.onSent();
  else tellRefused(ask, "outdated");
}

/** 沒有送出去的這一次也要結束，途中出錯也一樣：留著的話之後都打不開確認框。只清自己的。 */
function release(ask: Asking): void {
  if (useDispatchStore.getState().confirming !== ask) return;
  ask.stop();
  useDispatchStore.setState({ confirming: null });
}

const isBootChanged = (e: unknown) => e instanceof DispatchError && e.code === "boot_changed";

const isPending = (a: Attempt) => useDispatchStore.getState().attempts[cardKey(a.item)]?.attemptId === a.attemptId;

/** 那次啟動已經不在，問不到答案了。用送出當下的 port 與啟動編號，不是現在的。 */
function forget(attempts: Attempt[]): void {
  // 先作廢內容再移除：反過來的話，中間那一次通知會看到「沒有在開、內容又能操作」
  useDispatchStore.getState().bootIsGone(attempts[0].port, attempts[0].bootId);
  const ids = new Set(attempts.map((a) => a.attemptId));
  useDispatchStore.setState((s) => ({
    attempts: Object.fromEntries(Object.entries(s.attempts).filter(([, a]) => !ids.has(a.attemptId))),
  }));
}

function markUnknown(attempt: Attempt): void {
  if (!isPending(attempt)) return;
  useDispatchStore.setState((s) => (
    { attempts: { ...s.attempts, [cardKey(attempt.item)]: { ...attempt, phase: "unknown" } } }));
}

const OUTCOMES: readonly unknown[] = ["created", "rejected", "failed", "never_ran"] satisfies LaunchResult["outcome"][];

/** 開好的一定要說得出是哪一個程序，否則掛不上也關不掉。 */
const isUsable = (r: LaunchResult | undefined): r is LaunchResult =>
  OUTCOMES.includes(r?.outcome) && (r!.outcome !== "created" || (!!r!.session_id && !!r!.run_id));

/** 有確定的答案了。看不懂的答案不算，繼續問。 */
function conclude(attempt: Attempt, result: LaunchResult | undefined): void {
  if (!isPending(attempt)) return;                    // 背景服務換過了，或已經有答案
  if (!isUsable(result)) {
    markUnknown(attempt);
    return;
  }
  const key = cardKey(attempt.item);
  const isManual = attempt.item.kind === "manual";
  if (isManual) forgetDraftRequests();
  const arrival: Arrival[] = result.outcome !== "created" ? [] : [{
    bootId: attempt.bootId, runId: result.run_id!, sessionId: result.session_id!, ws: result.ws,
    role: attempt.item.kind === "proposal" ? "worker" : "dispatcher",
    launchedAt: { wall: attempt.wall, mono: attempt.mono }, link: attempt.link, afterSeq: countReads(),
  }];
  useDispatchStore.setState((s) => {
    const { [key]: _done, ...attempts } = s.attempts;
    // 同一次寫入：移除 `attempts` 就解除鎖定，在那之前那一格還是送出的那份。舊編號的預覽不能再用，面板關著也要拿掉
    const launchedBrief = result.outcome !== "created" ? s.manual.launchedBrief : attempt.hasBrief ? s.manual.text.brief : null;
    const manual = isManual ? { ...s.manual, launchedBrief, draft: null, isUpdating: false, draftProblem: null } : s.manual;
    return { attempts, manual, results: { ...s.results, [key]: { result, title: attempt.title, fingerprint: attempt.fingerprint, afterSeq: countReads() } }, arrivals: [...s.arrivals, ...arrival] };
  });
  readAgain();          // 不論開成沒有，卡片與名額都變了
}

const settling = new Set<string>();

/** 結果不明的每一輪都再問一次。還在路上的不疊；`busy` 代表沒有執行，下一輪再問。 */
function settleUnknown(): void {
  const { port } = useAppStore.getState();
  for (const attempt of Object.values(useDispatchStore.getState().attempts)) {
    if (attempt.phase !== "unknown" || attempt.port !== port || settling.has(attempt.attemptId)) continue;
    if (isBootGone(attempt.port, attempt.bootId)) {
      forget([attempt]);
      continue;
    }
    settling.add(attempt.attemptId);
    settleAttempt(attempt.port, attempt.bootId, { attempt_id: attempt.attemptId, ...attempt.item })
      .then(({ result }) => { if (result?.attempt_id === attempt.attemptId) conclude(attempt, result); })
      .catch((e) => { if (isBootChanged(e)) forget([attempt]); })
      .finally(() => settling.delete(attempt.attemptId));
  }
}

/** 使用者看過這個結果了，不用再提醒。 */
export function dismissResult(key: string): void {
  useDispatchStore.setState((s) => {
    const { [key]: _seen, ...results } = s.results;
    return { results };
  });
}

function removeArrival(sessionId: string): void {
  useDispatchStore.setState((s) => (s.arrivals.some((a) => a.sessionId === sessionId)
    ? { arrivals: s.arrivals.filter((a) => a.sessionId !== sessionId) } : s));
}

/** 照現在的狀態，剛開好的這一個該不該自動掛上：該的話回要用的資料，內容太舊時先等。
 *  有分頁就代表已經掛過一次，不管還掛不掛著；送出之後斷過線的，由工作清單的「掛上」接手。 */
function judge({ sessionId, runId, role, link }: Arrival) {
  const store = useDispatchStore.getState();
  const wasMounted = useAppStore.getState().tabs.some((t) => t.sessionId === sessionId);
  if (wasMounted || store.closings[sessionId] || store.link !== link) return "never";
  const run = store.data?.runs.find((r) => r.run_id === runId);
  const worker = run?.workers.find((w) => w.session_id === sessionId);
  const isDispatcherAlive = run?.dispatcher.session_id === sessionId && run.dispatcher.alive
    && run.active && !store.localEnded.includes(runId);
  const from = role === "worker" ? worker : isDispatcherAlive ? run.dispatcher : undefined;
  if (from === undefined) return "never";
  return store.canAct() ? { projectPath: from.project_path, account: from.account, title: worker?.title, ws: worker?.ws ?? null } : "wait";
}

/** 讀到新狀態時，決定剛開好的要不要自動掛上。只有這一次機會：之後一律由使用者按。
 *  `noteBefore` 是這份狀態進來之前標題列說的：確認框可能在輪到這裡之前就因為同一份狀態作廢了。 */
function welcomeArrivals(noteBefore: HeadNote | null, dispatcherTitle: (runId: string) => string): void {
  const { data, sent, arrivals } = useDispatchStore.getState();
  if (data === null || sent === null) return;
  for (const arrival of arrivals) {
    if (arrival.bootId !== data.boot_id || sent.seq <= arrival.afterSeq) continue;      // 這份內容可能比它還舊
    if (judge(arrival) === "wait") continue;
    removeArrival(arrival.sessionId);                 // 先移除：開分頁會同步通知訂閱者
    const answer = judge(arrival);                    // 再問一次：移除也會通知訂閱者，任何一項都可能就在那時變掉
    if (typeof answer === "string") continue;
    useAppStore.getState().attachSession({
      ...answer, sessionId: arrival.sessionId, title: answer.title || dispatcherTitle(arrival.runId),
      role: arrival.role, runId: arrival.runId, reattach: false, launchedAt: arrival.launchedAt,
      activate: false,        // 畫面留在原處，不搶焦點：手還按著的鍵、連按的下一下，都不會落進剛開好的程式
    });
    // 草稿那張卡片開成就收掉了，沒有別的地方說。同一份狀態也讓開著的確認框作廢的話，那一句先說：
    // 眼前的框突然不見，只說「開好了」會讓人以為開的是那一張
    const latest = useDispatchStore.getState().headNote;
    const isJustRefused = latest !== noteBefore && latest?.text === "changed";
    if (arrival.role === "dispatcher" && !isJustRefused) tellInHead({ text: "opened", at: now(), sessionId: arrival.sessionId });
  }
}

/** 開好了、還在等第一份看得到它的狀態。 */
export const isArriving = (sessionId: string) =>
  useDispatchStore.getState().arrivals.some((a) => a.sessionId === sessionId);

/** 掛在 App：面板沒開也要問到結果、把開好的分頁掛上、確認要關的關掉了沒。 */
export function useDispatchLaunches(): void {
  const { t } = useTranslation("dispatch");
  useEffect(() => {
    const read = (noteBefore: HeadNote | null) => {
      settleClosings();
      welcomeArrivals(noteBefore, (runId) => t("run.name", { id: runId.slice(0, 4) }));
    };
    const offs = [
      onPoll(settleUnknown),
      useDispatchStore.subscribe((s, before) => {
        if (s.sent === before.sent) return;
        read(before.headNote);
        if (s.sent !== null) retryNameCheck();
      }),
    ];
    return () => offs.forEach((off) => off());
  }, [t]);
}
