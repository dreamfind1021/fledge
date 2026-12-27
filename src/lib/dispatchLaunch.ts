// 開工：送出使用者同意的卡片、沒收到回應時一直問到有答案、開好之後第一次掛上分頁。
//
// 狀態放在調度的 store，輪詢才知道還有事要問；這裡掛在 App，跟面板開不開無關。
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useAppStore } from "../store/useAppStore";
import { isBootGone, now, useDispatchStore, type Arrival, type Attempt } from "../store/useDispatchStore";
import { DispatchError, postLaunch, settleAttempt, type LaunchItem, type LaunchResult } from "./dispatchApi";
import { countReads, currentLang, onPoll, readAgain } from "./dispatchPoll";
import { settleClosings } from "./dispatchWork";

/** 一次最多同意幾筆，和 sidecar 相同。 */
export const LAUNCH_BATCH_MAX = 6;

type CardRef = Pick<LaunchItem, "kind" | "run_id" | "id">;

/** 收件匣與手動的 `run_id` 是預先配的，會換，不能用來認卡片。 */
export const cardKey = (item: CardRef) => `${item.kind}:${item.kind === "proposal" ? item.run_id : ""}:${item.id}`;

/** 開好了或可能開過：這一張永遠不能再按。 */
const isFinal = (result: LaunchResult | null | undefined) =>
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
  useDispatchStore((s) => s.isMoving);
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

/** 有一個新的總調度還不知道開成了沒。這時再拿一份新的去開，可能開出兩個。 */
export const isManualPending = (attempts: Record<string, Attempt>) => Object.values(attempts).some((a) => a.item.kind === "manual");

/** 開好了，卡片只剩一條。 */
export const isDone = (item: LaunchItem) => {
  const status = statusOf(item);
  return item.state === "created" || (typeof status === "object" && status.outcome === "created");
};

/** 現在按下去能不能送。`lang` 是這張卡片用哪個語言組的：換了語言，前言就和使用者看到的不同。
 *  每次都用當下的時間與連線判斷，按下的那一刻一定要再問一次。 */
export function canLaunch(item: LaunchItem, lang = useDispatchStore.getState().sent?.lang): boolean {
  const store = useDispatchStore.getState();
  return isOffered(item) && !store.isMoving && lang === currentLang() && !(item.kind === "manual" && isManualPending(store.attempts))
    && (item.kind === "proposal" ? store.isRunOperable(item.run_id) : store.canAct());
}

/** 送出同意的卡片，順序就是開的順序。回傳送出幾筆：有一筆不能送就整批不送，不然少了哪幾張沒有人會說。 */
export function launchItems(items: LaunchItem[], lang = useDispatchStore.getState().sent?.lang): number {
  const { port } = useAppStore.getState();
  const { data, link } = useDispatchStore.getState();
  const ready = items.slice(0, LAUNCH_BATCH_MAX);
  if (port === null || data === null || lang === undefined || ready.length === 0 || !ready.every((item) => canLaunch(item, lang))) return 0;

  const attempts = ready.map(({ kind, run_id, id, title, fingerprint }): Attempt => ({
    attemptId: crypto.randomUUID(), item: { kind, run_id, id }, title, fingerprint, port, bootId: data.boot_id, link, phase: "sending", ...now(),
  }));
  // 同一刻就記下：連按兩下時，第二下看得到第一下
  const manual = attempts.find((a) => a.item.kind === "manual");
  useDispatchStore.setState((s) => {
    const results = { ...s.results };
    attempts.forEach((a) => delete results[cardKey(a.item)]);
    // 手動的每次都是新編號：又試一次，前一次「可以再試」的說明就過時了。可能開過的那種留著
    const isRetried = (key: string) => key.startsWith("manual:") && !isFinal(results[key].result);
    if (manual) Object.keys(results).filter(isRetried).forEach((key) => delete results[key]);
    return { results, lastManualKey: manual ? cardKey(manual.item) : s.lastManualKey, attempts: { ...s.attempts, ...Object.fromEntries(attempts.map((a) => [cardKey(a.item), a])) } };
  });

  void postLaunch(port, data.boot_id, lang, ready.map(({ kind, run_id, id, fingerprint }, i) => (
    { kind, run_id, id, fingerprint, attempt_id: attempts[i].attemptId })))
    .then(({ results }) => {
      attempts.forEach((a) => conclude(a, results.find((r) => r.attempt_id === a.attemptId)));
    })
    .catch((e) => {
      if (isBootChanged(e)) forget(attempts);
      else attempts.forEach(markUnknown);      // 逾時、忙、連不上：可能開了也可能沒開，只有 sidecar 知道
    });
  return ready.length;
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
  const arrival: Arrival[] = result.outcome !== "created" ? [] : [{
    bootId: attempt.bootId, runId: result.run_id!, sessionId: result.session_id!, ws: result.ws,
    role: attempt.item.kind === "proposal" ? "worker" : "dispatcher",
    launchedAt: { wall: attempt.wall, mono: attempt.mono }, link: attempt.link, afterSeq: countReads(),
  }];
  useDispatchStore.setState((s) => {
    const { [key]: _done, ...attempts } = s.attempts;
    return { attempts, results: { ...s.results, [key]: { result, title: attempt.title, fingerprint: attempt.fingerprint, afterSeq: countReads() } }, arrivals: [...s.arrivals, ...arrival] };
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

/** 讀到新狀態時，決定剛開好的要不要自動掛上。只有這一次機會：之後一律由使用者按。 */
function welcomeArrivals(dispatcherTitle: (runId: string) => string): void {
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
      activate: arrival.role === "dispatcher",        // 工作分頁不搶焦點
    });
  }
}

/** 開好了、還在等第一份看得到它的狀態。 */
export const isArriving = (sessionId: string) =>
  useDispatchStore.getState().arrivals.some((a) => a.sessionId === sessionId);

/** 掛在 App：面板沒開也要問到結果、把開好的分頁掛上、確認要關的關掉了沒。 */
export function useDispatchLaunches(): void {
  const { t } = useTranslation("dispatch");
  useEffect(() => {
    const read = () => {
      settleClosings();
      welcomeArrivals((runId) => t("run.name", { id: runId.slice(0, 4) }));
    };
    const offs = [
      onPoll(settleUnknown),
      useDispatchStore.subscribe((s, before) => { if (s.sent !== before.sent) read(); }),
    ];
    return () => offs.forEach((off) => off());
  }, [t]);
}
