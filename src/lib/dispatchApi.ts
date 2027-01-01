// 調度面板的型別與全部 HTTP 呼叫。型別的欄位名稱與 sidecar 回的 JSON 相同。
//
// 跟一般分頁用的呼叫不同，這裡失敗一律拋 DispatchError：面板要靠結果決定能不能重送、要顯示哪句話。
import { authHeaders } from "./sidecar";

export { readDispatcherProject } from "./appConfigGuard";

/** 每個請求的時限。沒有它的話，一個沒回應的請求會讓輪詢一直停在「進行中」。 */
export const REQUEST_TIMEOUT_MS = 10_000;

export type DispatchLang = "zh-TW" | "en";
export type ReadStatus = "ok" | "absent" | "unreadable";

export interface DispatchState {
  enabled: boolean;
  boot_id: string;
  /** false＝設定檔在但讀不出來，畫面要說明。它只代表「檔案讀得出來」：
   *  true 時卡片仍可能是 `config_unreadable`（內容讓專案掃不出來）。 */
  config_readable: boolean;
  limits: { per_run: number; total: number };
  total_active: number;
  /** `skipped`＝檔名不合格的檔案數。 */
  inbox: { status: ReadStatus; truncated: boolean; skipped: number; items: LaunchItem[] };
  /** 這次啟動建立的，含已結束。 */
  runs: RunView[];
}

export interface RunView {
  run_id: string;
  active: boolean;
  ended_reason: null | "closed" | "exited";
  dispatcher: DispatcherView;
  proposals: { status: ReadStatus; truncated: boolean; skipped: number; items: LaunchItem[] };
  /** 程序還沒確認結束的。 */
  workers: WorkerView[];
}

/** 最近一次問到的「是不是停著等使用者」。只是提示：沒有說在等，不代表沒有停住。 */
export interface AttentionView {
  value: "waiting" | "not_listed" | "unknown" | "none";
  /** 問的時候到組回應時過了多久；null＝還沒有任何一次有結果。 */
  age_ms: number | null;
}

export interface DispatcherView {
  session_id: string;
  alive: boolean;
  /** 使用者取的名字，或收件匣請求的標題；沒有就是空字串。 */
  title: string;
  project_path: string;
  account: string;
  /** 不列入必要欄位：少了就當成不知道，不能因此整個面板讀不到。 */
  attention?: AttentionView;
}

export interface WorkerView {
  ws: string;
  session_id: string;
  title: string;
  project_path: string;
  account: string;
  attention?: AttentionView;
}

export interface LaunchItem {
  kind: "proposal" | "inbox" | "manual";
  run_id: string;
  id: string;
  title: string;
  mtime: number | null;
  state: "pending" | "created";
  /** 非 null 時不得提供同意按鈕。 */
  blocked: string | null;
  maybe_processed: boolean;
  fingerprint: string;
  snapshot: null | {
    project_path: string;
    account: string;
    config_dir: string;
    ws: string | null;
    session_name: string;
    preamble: string;
    brief: string;
  };
  /** 最近一次的結果，含被拒絕的。 */
  result: LaunchResult | null;
}

export interface LaunchResult {
  attempt_id: string;
  outcome: "created" | "rejected" | "failed" | "never_ran";
  code: string | null;
  role: "dispatcher" | "worker" | null;
  run_id: string | null;
  ws: string | null;
  session_id: string | null;
  title: string;
  project_path: string;
  account: string;
}

export interface LaunchRequestItem {
  kind: LaunchItem["kind"];
  run_id: string;
  id: string;
  fingerprint: string;
  attempt_id: string;
  /** 使用者自己寫的兩格。只有 `manual` 能帶，其他種類帶了會整批被拒絕。 */
  name?: string;
  brief?: string;
}

export class DispatchError extends Error {
  /** `code`＝sidecar 的判別碼，沒有就是 null；`status`＝HTTP 狀態，沒拿到回應是 0。 */
  constructor(readonly code: string | null, readonly status: number) {
    super(code ?? `HTTP ${status}`);
    this.name = "DispatchError";
  }
}

async function send(url: string, init: RequestInit): Promise<unknown> {
  const resp = await fetch(url, init);
  if (!resp.ok) {
    let code: string | null = null;
    try {
      const body = await resp.json();
      if (typeof body?.error === "string") code = body.error;
    } catch {
      /* 非 JSON → 只有狀態碼 */
    }
    throw new DispatchError(code, resp.status);
  }
  try {
    return await resp.json();
  } catch {
    throw new DispatchError(null, resp.status);
  }
}

async function request<T>(port: number, method: string, path: string, body?: object): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // 自己比時間，不只靠中止：中止之後才回來的內容也不會被呼叫端拿到
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new DispatchError(null, 0));
    }, REQUEST_TIMEOUT_MS);
  });
  const init: RequestInit = {
    method,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...authHeaders() },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: controller.signal,
  };
  try {
    return (await Promise.race([send(`http://127.0.0.1:${port}${path}`, init), deadline])) as T;
  } catch (e) {
    throw e instanceof DispatchError ? e : new DispatchError(null, 0);
  } finally {
    clearTimeout(timer);
  }
}

// 用到它的函式都要是 async：編號含孤立的 surrogate 時會拋錯，要變成被拒絕的 Promise，呼叫端才接得到
function seg(id: string): string {
  try {
    return encodeURIComponent(id);
  } catch {
    throw new DispatchError(null, 0);
  }
}

/** 終端機的編號：掛上、關閉都靠它，少了就不知道是哪一個。 */
const isSessionId = (value: unknown): value is string => typeof value === "string" && value !== "";

const READ_STATUSES: readonly unknown[] = ["ok", "absent", "unreadable"] satisfies ReadStatus[];

const KINDS: readonly unknown[] = ["proposal", "inbox", "manual"] satisfies LaunchItem["kind"][];
const isText = (value: unknown): value is string => typeof value === "string";
const isTextOrNull = (value: unknown) => value === null || isText(value);

/** 卡片上會用到的每一欄。少了的不能猜：`snapshot` 沒給和 null 是兩回事，照著畫會整個面板出錯。 */
function isUsableItem(item: LaunchItem | null | undefined): item is LaunchItem {
  const { snapshot, result } = item ?? {};
  return KINDS.includes(item?.kind)
    && [item?.run_id, item?.id, item?.title, item?.fingerprint, item?.state].every(isText)
    && (item?.mtime === null || Number.isFinite(item?.mtime))
    && isTextOrNull(item?.blocked)
    && typeof item?.maybe_processed === "boolean"
    && (snapshot === null || (isTextOrNull(snapshot?.ws)
      && [snapshot?.project_path, snapshot?.account, snapshot?.config_dir, snapshot?.preamble, snapshot?.brief].every(isText)))
    && (result === null || (isText(result?.outcome) && isTextOrNull(result?.code)));
}

function isUsableFolder(folder: RunView["proposals"] | undefined): boolean {
  return READ_STATUSES.includes(folder?.status)
    && Array.isArray(folder?.items)
    && folder.items.every(isUsableItem);
}

/** 只檢查面板與側欄直接會讀、少了會出錯或算錯的欄位。不合的當成讀取失敗，上一次的內容照樣留著。
 *  要跟 sidecar 真的會回的內容一致：太嚴的話，沒啟用的人會一直重問。 */
function isUsableState(state: DispatchState | null): state is DispatchState {
  return typeof state?.boot_id === "string"      // 沒有它就分不出是哪一次啟動的內容
    && typeof state.enabled === "boolean"
    && typeof state.config_readable === "boolean"
    && Number.isFinite(state.limits?.per_run)
    && isUsableFolder(state.inbox)
    && Array.isArray(state.runs)
    && state.runs.every((r: RunView | null) =>
      typeof r?.run_id === "string"
      && typeof r.active === "boolean"
      && typeof r.dispatcher?.alive === "boolean"
      && isSessionId(r.dispatcher.session_id)
      && isText(r.dispatcher.title)
      && Array.isArray(r.workers)
      && r.workers.every((w: WorkerView | null) => isSessionId(w?.session_id))
      && isUsableFolder(r.proposals));
}

export async function fetchDispatchState(port: number, lang: DispatchLang): Promise<DispatchState> {
  const state = await request<DispatchState | null>(port, "GET", `/api/dispatch/state?lang=${lang}`);
  if (!isUsableState(state)) throw new DispatchError(null, 200);
  return state;
}

export async function endDispatchRun(
  port: number, runId: string, bootId: string,
): Promise<{ boot_id: string; run_id: string; ended: true }> {
  return request(port, "POST", `/api/dispatch/runs/${seg(runId)}/end`, { boot_id: bootId });
}

/** 新的總調度的卡片內容。`id`＝同一張換了第一句話；沒給就是新的一張。 */
export async function fetchManualDraft(
  port: number, lang: DispatchLang, brief: string, id?: string,
): Promise<{ boot_id: string; item: LaunchItem }> {
  const draft = await request<{ boot_id: string; item: LaunchItem } | null>(
    port, "POST", "/api/dispatch/manual-draft", { lang, brief, ...(id === undefined ? {} : { id }) });
  if (!isText(draft?.boot_id) || !isUsableItem(draft?.item) || draft?.item.kind !== "manual") throw new DispatchError(null, 200);
  return draft;
}

/** 名字能不能用。規則只在 sidecar，開工時用的是同一份。 */
export async function checkName(port: number, name: string): Promise<{ name: string; problem: string | null; max: number }> {
  const answer = await request<{ name: string; problem: string | null; max: number } | null>(port, "POST", "/api/dispatch/name-check", { name });
  if (!isText(answer?.name) || !isTextOrNull(answer?.problem) || !Number.isFinite(answer?.max)) throw new DispatchError(null, 200);
  return answer!;
}

export async function postLaunch(
  port: number, bootId: string, lang: DispatchLang, items: LaunchRequestItem[],
): Promise<{ boot_id: string; results: LaunchResult[] }> {
  return request(port, "POST", "/api/dispatch/launch", { boot_id: bootId, lang, items });
}

/** 要帶是哪一張卡片的：編號被用在別張卡片上時，不能拿到那一張的結果。 */
export async function settleAttempt(
  port: number, bootId: string, { attempt_id, kind, run_id, id }: Omit<LaunchRequestItem, "fingerprint" | "name" | "brief">,
): Promise<{ boot_id: string; result: LaunchResult }> {
  return request(port, "POST", `/api/dispatch/attempts/${seg(attempt_id)}/settle`, { boot_id: bootId, kind, run_id, id });
}

/** 回應是整份設定，只取這一欄：其他欄位可能比畫面上的舊，拿去用會蓋掉別張卡剛存好的。 */
function dispatcherProjectOf(config: unknown): string {
  const path = (config as { dispatcher_project?: unknown } | null)?.dispatcher_project;
  if (typeof path !== "string") throw new DispatchError(null, 200);
  return path;
}

/** 設總調度專案；空字串＝清除，等於關閉調度。回存好的值。 */
export async function putDispatcherProject(port: number, path: string): Promise<string> {
  return dispatcherProjectOf(await request(port, "PUT", "/api/config/dispatcher-project", { path }));
}

/** 重新讀存好的總調度專案。 */
export async function fetchDispatcherProject(port: number): Promise<string> {
  return dispatcherProjectOf(await request(port, "GET", "/api/config"));
}

export async function redrawSession(
  port: number, sessionId: string, bootId: string, rows: number, cols: number,
): Promise<{ boot_id: string }> {
  return request(port, "POST", `/api/dispatch/sessions/${seg(sessionId)}/redraw`, { boot_id: bootId, rows, cols });
}

export async function resizeDispatchSession(
  port: number, sessionId: string, rows: number, cols: number,
): Promise<void> {
  await request(port, "POST", `/api/sessions/${seg(sessionId)}/resize`, { rows, cols });
}

/** 關不掉時拋 `code: "still_running"`，可以再試。回應沒說關的是這一個，也當成失敗：不能說成關掉了。 */
export async function closeDispatchWorker(port: number, sessionId: string): Promise<void> {
  const body = await request<{ closed?: unknown } | null>(port, "DELETE", `/api/sessions/${seg(sessionId)}`);
  if (body?.closed !== sessionId) throw new DispatchError(null, 200);
}
