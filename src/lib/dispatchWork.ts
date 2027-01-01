// 已經在跑的總調度與工作：掛上分頁、關閉、確認關掉了沒。
// 和分頁的 store 是循環匯入：模組頂層不能用到它。
import { isDispatchMounted, useAppStore } from "../store/useAppStore";
import { now, useDispatchStore, type Closing } from "../store/useDispatchStore";
import { closeDispatchWorker, DispatchError, type RunView, type WorkerView } from "./dispatchApi";
import { countReads, readAgain } from "./dispatchPoll";
import { getTerminal } from "./terminalRegistry";

/** 沒收到關閉的回應時，要等到這麼久之後才送出的狀態仍說它還在，才算沒關掉。更早的可能只是還在關：
 *  背景服務關一個程式最久約 3.5 秒，自己再試也是這麼久。等的時候不能掛上，免得掛到正要結束的程式。 */
const CLOSE_SETTLE_MS = 10_000;

const findWorker = (sessionId: string): [RunView, WorkerView] | null => {
  for (const run of useDispatchStore.getState().data?.runs ?? []) {
    const worker = run.workers.find((w) => w.session_id === sessionId);
    if (worker) return [run, worker];
  }
  return null;
};

/** 還沒有答案，這時不能掛上也不能再關。 */
export const isClosing = (closing: Closing | undefined) =>
  closing?.phase === "sending" || closing?.phase === "closed" || closing?.phase === "unknown";

function setClosing(sessionId: string, closing: Closing | null): void {
  useDispatchStore.setState((s) => {
    const { [sessionId]: _old, ...others } = s.closings;
    return { closings: closing === null ? others : { ...others, [sessionId]: closing } };
  });
}

/** 關閉途中改的大小與畫面輸出都丟了，程式還在就要重畫一次。 */
function redraw(sessionId: string): void {
  const tab = useAppStore.getState().tabs.find((t) => t.sessionId === sessionId);
  if (tab) getTerminal(tab.id)?.redraw?.();
}

/** 關掉一個工作的程式。從清單關、從分頁關都走這裡，清單才知道正在關。失敗不拋錯，記在 `closings`。 */
export async function closeWorker(port: number, sessionId: string): Promise<void> {
  const { closings, data, link } = useDispatchStore.getState();
  if (isClosing(closings[sessionId])) return;
  const mine: Closing = { bootId: data?.boot_id ?? null, phase: "sending", afterSeq: 0, sentAt: now() };
  setClosing(sessionId, mine);
  let phase: Closing["phase"] = "closed";
  try {
    await closeDispatchWorker(port, sessionId);
  } catch (e) {
    console.error(`關閉工作 ${sessionId} 失敗`, e);
    phase = e instanceof DispatchError && e.code === "still_running" ? "failed" : "unknown";
  }
  const latest = useDispatchStore.getState();
  if (latest.closings[sessionId] !== mine) return;   // 背景服務換過了
  if (latest.link !== link) phase = "unknown";          // 途中斷過線或換過 port：這個請求沒有帶啟動編號，不知道是誰答的
  setClosing(sessionId, { ...mine, phase, afterSeq: countReads() });
  if (phase === "failed") redraw(sessionId);
  readAgain();
}

/** 讀到新狀態時，看要關的關掉了沒。 */
export function settleClosings(): void {
  const { closings, sent, canAct } = useDispatchStore.getState();
  for (const [sessionId, closing] of Object.entries(closings)) {
    if (closing.phase === "sending" || sent === null || sent.seq <= closing.afterSeq) continue;
    if (findWorker(sessionId) === null || closing.phase === "closed") {
      setClosing(sessionId, null);
    } else if (closing.phase === "unknown" && canAct() && sent.mono - closing.sentAt.mono >= CLOSE_SETTLE_MS) {
      setClosing(sessionId, { ...closing, phase: "unsure" });
      redraw(sessionId);
    }
  }
}

// 下面三個給清單的按鈕用。按下的那一刻重新判斷，不能做就回 false，不排隊等。

export function closeFromList(sessionId: string): boolean {
  const { port } = useAppStore.getState();
  const { canAct, closings } = useDispatchStore.getState();
  if (port === null || !canAct() || findWorker(sessionId) === null || isClosing(closings[sessionId])) return false;
  void closeWorker(port, sessionId);
  return true;
}

/** 所屬的一輪結束了也可以掛：程式還在。 */
export function attachWorker(sessionId: string): boolean {
  const { canAct, closings } = useDispatchStore.getState();
  const found = findWorker(sessionId);
  if (!canAct() || found === null || isClosing(closings[sessionId])) return false;
  const [run, worker] = found;
  attach(worker, { title: worker.title, role: "worker", runId: run.run_id, ws: worker.ws });
  return true;
}

export function attachDispatcher(runId: string): boolean {
  const { data, isRunOperable } = useDispatchStore.getState();
  const run = data?.runs.find((r) => r.run_id === runId);
  if (!isRunOperable(runId) || !run?.dispatcher.alive) return false;
  attach(run.dispatcher, { title: run.dispatcher.title, role: "dispatcher", runId, ws: null });
  return true;
}

function attach(
  from: { session_id: string; project_path: string; account: string },
  as: { title: string; role: "dispatcher" | "worker"; runId: string; ws: string | null },
): void {
  useAppStore.getState().attachSession({
    ...as, sessionId: from.session_id, projectPath: from.project_path, account: from.account, reattach: true, activate: true,
  });
}

/** 切到已經掛著的分頁；沒有掛著就回 false。 */
export function goTo(sessionId: string): boolean {
  const { tabs, setActive } = useAppStore.getState();
  const tab = tabs.find((t) => t.sessionId === sessionId);
  if (!tab || !isDispatchMounted(tabs, sessionId)) return false;
  setActive(tab.id);
  return true;
}
