// 開工：送出使用者同意的卡片、沒收到回應時一直問到有答案、開好之後第一次掛上分頁。
//
// 狀態放在調度的 store，輪詢才知道還有事要問；這裡掛在 App，跟面板開不開無關。
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { isDispatchMounted, useAppStore } from "../store/useAppStore";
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

function statusOf(item: LaunchItem): AttemptStatus {
  const { attempts, results } = useDispatchStore.getState();
  const key = cardKey(item);
  return attempts[key]?.phase ?? results[key] ?? item.result ?? "none";
}

/** 這一張的狀態：正在送、結果不明、最近一次的結果。 */
export function useAttemptStatus(item: LaunchItem): AttemptStatus {
  // 三個都訂閱，任何一個變了就重算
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

/** 現在按下去能不能送。`lang` 是這張卡片用哪個語言組的：換了語言，前言就和使用者看到的不同。
 *  每次都用當下的時間與連線判斷，按下的那一刻一定要再問一次。 */
export function canLaunch(item: LaunchItem, lang = useDispatchStore.getState().sent?.lang): boolean {
  const store = useDispatchStore.getState();
  return isOffered(item) && lang === currentLang()
    && (item.kind === "proposal" ? store.isRunOperable(item.run_id) : store.canAct());
}

/** 送出同意的卡片，順序就是開的順序。回傳真的送出的有幾筆：不能送的整筆略過，不排隊等。 */
export function launchItems(items: LaunchItem[], lang = useDispatchStore.getState().sent?.lang): number {
  const { port } = useAppStore.getState();
  const { data, link } = useDispatchStore.getState();
  const ready = items.filter((item) => canLaunch(item, lang)).slice(0, LAUNCH_BATCH_MAX);
  if (port === null || data === null || lang === undefined || ready.length === 0) return 0;

  const attempts = ready.map(({ kind, run_id, id }): Attempt => ({
    attemptId: crypto.randomUUID(), item: { kind, run_id, id }, port, bootId: data.boot_id, link, phase: "sending", ...now(),
  }));
  // 同一刻就記下：連按兩下時，第二下看得到第一下
  useDispatchStore.setState((s) => {
    const results = { ...s.results };
    attempts.forEach((a) => delete results[cardKey(a.item)]);
    return { results, attempts: { ...s.attempts, ...Object.fromEntries(attempts.map((a) => [cardKey(a.item), a])) } };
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
  const ids = new Set(attempts.map((a) => a.attemptId));
  useDispatchStore.setState((s) => ({
    attempts: Object.fromEntries(Object.entries(s.attempts).filter(([, a]) => !ids.has(a.attemptId))),
  }));
  useDispatchStore.getState().bootIsGone(attempts[0].port, attempts[0].bootId);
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
    return { attempts, results: { ...s.results, [key]: result }, arrivals: [...s.arrivals, ...arrival] };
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

function removeArrival(sessionId: string): void {
  useDispatchStore.setState((s) => (s.arrivals.some((a) => a.sessionId === sessionId)
    ? { arrivals: s.arrivals.filter((a) => a.sessionId !== sessionId) } : s));
}

/** 讀到新狀態時，決定剛開好的要不要自動掛上。只有這一次機會：之後一律由使用者按。 */
function welcomeArrivals(dispatcherTitle: (runId: string) => string): void {
  const store = useDispatchStore.getState();
  const { data, sent } = store;
  if (data === null || sent === null) return;
  for (const arrival of store.arrivals) {
    if (arrival.bootId !== data.boot_id || sent.seq <= arrival.afterSeq) continue;      // 這份內容可能比它還舊
    const run = data.runs.find((r) => r.run_id === arrival.runId);
    const worker = run?.workers.find((w) => w.session_id === arrival.sessionId);
    const isDispatcherAlive = run?.dispatcher.session_id === arrival.sessionId && run.dispatcher.alive;
    const isMounted = isDispatchMounted(useAppStore.getState().tabs, arrival.sessionId);
    const isAlive = arrival.role === "worker" ? worker !== undefined
      : isDispatcherAlive && run.active && !store.localEnded.includes(arrival.runId);
    // 已經掛上、已經結束、使用者要關它，或送出之後斷過線：都不自動開。斷過線的由工作清單的「掛上」接手
    if (isMounted || !isAlive || store.closings[arrival.sessionId] || arrival.link !== store.link) {
      removeArrival(arrival.sessionId);
      continue;
    }
    if (!store.canAct()) continue;                    // 內容太舊：等下一份
    removeArrival(arrival.sessionId);                 // 先移除：開分頁會同步通知訂閱者
    const from = arrival.role === "worker" ? worker! : run!.dispatcher;
    useAppStore.getState().attachSession({
      sessionId: arrival.sessionId, projectPath: from.project_path, account: from.account,
      title: worker?.title || dispatcherTitle(arrival.runId),
      role: arrival.role, runId: arrival.runId, ws: worker?.ws ?? null,
      reattach: false, launchedAt: arrival.launchedAt,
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
