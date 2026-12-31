// 調度面板的狀態：最近一次讀到的內容、本地先結束的那幾輪、還沒被 sidecar 確認的關閉。
import { create } from "zustand";
import type { DispatchLang, DispatchState, LaunchItem, LaunchResult } from "../lib/dispatchApi";
import { useAppStore } from "./useAppStore";

export const PENDING_ENDS_KEY = "fledge.dispatch.pendingEnds";
/** 連續失敗幾次才告訴使用者讀取失敗、內容是什麼時候的。 */
export const READ_FAILED_AFTER = 2;

/** `boot_id` 是結束當下的 sidecar：換了一次啟動，那一輪就不存在了。
 *  null＝結束時還沒讀到過狀態，不知道是哪一次啟動；讀到之後才補上，在那之前不能送。 */
export interface PendingEnd {
  run_id: string;
  boot_id: string | null;
}

const RUN_ID = /^[a-z0-9-]{1,32}$/;   // sidecar 只會產生這種編號

// 重新載入畫面後分頁都不見了，沒確認的關閉要留得住，否則那一輪的角色永遠不會撤銷
function loadPendingEnds(): PendingEnd[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(PENDING_ENDS_KEY) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter((e): e is PendingEnd =>
      typeof e?.run_id === "string" && RUN_ID.test(e.run_id) && (e.boot_id === null || typeof e.boot_id === "string"));
  } catch {
    return [];
  }
}

/** 換掉待送清單要改的欄位。存不進去也照樣放在記憶體裡繼續送，只是重新載入就會遺失，畫面要說明。 */
function withPendingEnds(entries: PendingEnd[]): Pick<DispatchStore, "pendingEnds" | "isEndUnsaved"> {
  let isSaved = true;
  try {
    localStorage.setItem(PENDING_ENDS_KEY, JSON.stringify(entries));
  } catch (e) {
    console.error("寫不進待送的關閉（重新載入後會遺失）", e);
    isSaved = false;
  }
  return { pendingEnds: entries, isEndUnsaved: !isSaved && entries.length > 0 };
}

/** 讀到狀態之後還要送的：啟動編號不同的不用送；還不知道編號的，狀態裡有那一輪就補上。`run_id` 是隨機的，不會認錯。
 *  狀態裡沒有的要看 `asked`（送出這次讀取時的清單）：那時就在的，是屬於已經不在的 sidecar；
 *  之後才排進來的，可能是這份內容比那一輪還舊，留著等下一次。 */
function settlePending(entries: PendingEnd[], state: DispatchState, asked: PendingEnd[]): PendingEnd[] {
  const settled = entries.flatMap((e) => {
    if (e.boot_id !== null) return e.boot_id === state.boot_id ? [e] : [];
    if (state.runs.some((r) => r.run_id === e.run_id)) return [{ ...e, boot_id: state.boot_id }];
    return asked.includes(e) ? [] : [e];
  });
  const isSame = settled.length === entries.length && settled.every((e, i) => e === entries[i]);
  return isSame ? entries : settled;
}

/** 某個當下。兩種時鐘都記：`wall` 在電腦睡眠時照走，但會被校時改動；`mono` 不受校時影響，但睡眠時可能停住。 */
export interface Moment { wall: number; mono: number }
export const now = (): Moment => ({ wall: Date.now(), mono: performance.now() });

/** 一次讀取送出的當下：問的是哪個 port、屬於哪一段連線、用哪個語言問的。`seq` 是第幾次讀取。 */
export interface Sent extends Moment { port: number; link: number; seq: number; lang: DispatchLang }

/** 送出去、還不知道結果的一次開工。記的都是**送出當下**的：之後卡片可能換了編號、背景服務可能換了。 */
export interface Attempt extends Moment {
  attemptId: string;
  item: Pick<LaunchItem, "kind" | "run_id" | "id">;
  title: string;         // 卡片可能從清單上消失，那時還說得出是哪一張
  fingerprint: string;
  port: number;
  bootId: string;
  link: number;
  /** sending＝還在等回應；unknown＝沒收到回應，要去問結果。 */
  phase: "sending" | "unknown";
  /** 只有手動的有：確認的那份裡有沒有第一句話。空白由 sidecar 判斷，這裡不自己看。 */
  hasBrief?: boolean;
}

/** 這個畫面得到的結果、它是哪一版內容的、比哪一次讀取晚。 */
export interface OwnResult { result: LaunchResult; title: string; fingerprint: string; afterSeq: number }

/** 開好了、還沒第一次掛上分頁的程序。 */
export interface Arrival {
  bootId: string;
  runId: string;
  sessionId: string;
  role: "dispatcher" | "worker";
  ws: string | null;
  launchedAt: Moment;
  link: number;          // 送出開工時的那一段連線
  afterSeq: number;      // 比這一次晚的讀取才算數：更早送出的，內容可能還沒有它
}

/** 正在關、或關了還沒確認的工作。
 *  sending＝等回應；closed＝說關掉了，等它從狀態裡消失；unknown＝沒收到回應，等下一份狀態；
 *  unsure＝等了一段時間，狀態仍說它還在；failed＝sidecar 說沒關掉。後兩種可以再試。 */
export interface Closing {
  bootId: string | null;
  phase: "sending" | "closed" | "unknown" | "unsure" | "failed";
  afterSeq: number;      // 比這一次晚的讀取才算數
  sentAt: Moment;        // 關閉是什麼時候送出的
}

/** 回應超過這麼久才回來就不採用（和請求的時限相同）。 */
export const MAX_FLIGHT_MS = 10_000;
/** 內容超過這麼舊就不能操作。 */
export const MAX_OPERABLE_AGE_MS = 6_000;

/** 到現在多久，取兩種時鐘裡比較久的。牆上時間倒退就當成無限久。 */
export function elapsed(since: Moment): number {
  const wall = Date.now() - since.wall;
  return wall < 0 ? Infinity : Math.max(wall, performance.now() - since.mono);
}

// 確認已經不在的啟動，記成「port:啟動編號」。編號是隨機的，同一個 port 上不在了就不會再回來，所以只加不減、
// 不必管是哪一段連線、哪一個先到。只有重新載入才清掉
const goneBoots = new Set<string>();
const bootKey = (port: number, bootId: string) => `${port}:${bootId}`;
export const isBootGone = (port: number, bootId: string) => goneBoots.has(bootKey(port, bootId));

// 判定過太舊的那一次讀取：之後時鐘又調回來，也不會變新
let expired: Sent | null = null;

/** 別次啟動的開工都不算數了：新的背景服務管不到舊的程式，也答不出那些結果。 */
function withoutOtherBoots(s: DispatchStore, bootId: string): Pick<DispatchStore, "attempts" | "results" | "arrivals" | "closings"> {
  const isOurs = s.lastBootId === null || s.lastBootId === bootId;
  return {
    attempts: Object.fromEntries(Object.entries(s.attempts).filter(([, a]) => a.bootId === bootId)),
    results: isOurs ? s.results : {},
    arrivals: s.arrivals.filter((a) => a.bootId === bootId),
    closings: Object.fromEntries(Object.entries(s.closings).filter(([, c]) => c.bootId === null || c.bootId === bootId)),
  };
}

const union = (a: string[], b: string[]) => [...new Set([...a, ...b])];

/** 沒開成確認框、或確認了卻沒送出的原因：內容不能用、視窗放不下、畫面剛變動。 */
export type AskRefusal = "outdated" | "narrow" | "moved";

/** 開框那一刻，框畫在哪裡、視窗多大、在螢幕上的哪裡。之後不跟著動。 */
export interface Place {
  left: number; width: number;
  windowWidth: number; windowHeight: number;
  screenX: number; screenY: number;
}

/** 使用者按下「同意」之後，正在確認的這一次。內容、語言、啟動編號都是按下那一刻的，不會換成別份。 */
export interface Asking {
  items: LaunchItem[];
  lang: DispatchLang;
  bootId: string;
  place: Place;
  opener: HTMLElement;       // 按下去的那一顆，關框後焦點回去
  wasUnseen: boolean;        // 較早的請求換過版：框一成立就算看過新的內容
  onSent: () => void;
  onRefused: (reason: AskRefusal) => void;
  name: string;              // 使用者取的名字，開框那一刻就固定。手動以外是空字串
  isReused: boolean;         // 第一句話和上次開成的那段相同，要提醒。同樣在開框時固定
  hasSettled: boolean;       // 畫出來、量過、正式成立了；清掉之後仍是真
  isSpoiled: boolean;        // 中間失效過，變回來也不算
  stop: () => void;          // 停掉這一次自己的監看
}

/** 標題列說的事，一次一句。changed＝請求變了而沒開工，卡片自己說不出來；opened＝新的總調度開好了，畫面沒有切過去。
 *  記發生的時刻：面板關掉再開，只說剩下的時間。opened 記是哪一個程序：它的分頁收掉了就不能再叫人去找。 */
export type HeadNote = { at: Moment } & ({ text: "changed" } | { text: "opened"; sessionId: string });

/** 使用者寫的兩格，原文。 */
export interface ManualText { name: string; brief: string }
/** 名字檢查的結果。`raw`＝問的是哪一份原文；`problem` 除了 sidecar 的代碼，還有 unknown（問不到）與 too_big（長到不收）。 */
export interface NameCheck { raw: string; name: string; problem: string | null; max: number }
/** 新的總調度的預覽。`sentBrief`＝要這一份時送出的原文，和現在那一格相同才算是眼前的內容。 */
export interface ManualDraft { item: LaunchItem; lang: DispatchLang; bootId: string; sentBrief: string }
export type DraftProblem = "busy" | "too_big" | "failed";

/** 新的總調度。只在記憶體：背景服務重啟、換語言、關面板都不動使用者寫的字。 */
export interface Manual {
  text: ManualText;                 // 只有 `editManual` 可以寫
  launchedBrief: string | null;     // 最近一次開成的第一句話，只用來提醒「用過了」；那次沒寫就是 null
  nameCheck: NameCheck | null;
  draft: ManualDraft | null;
  isUpdating: boolean;              // 正在等預覽回來
  draftProblem: DraftProblem | null;      // 為什麼拿不到預覽
}

/** 有一個新的總調度還不知道開成了沒。這時再拿一份新的去開，可能開出兩個；兩格原文也鎖住，直到有結果。 */
export const isManualPending = (attempts: Record<string, Attempt>) => Object.values(attempts).some((a) => a.item.kind === "manual");

/** 正在確認的是手動的那一次就作廢，之後改回來也不算。直接記在那一次上面：監看可能漏看中間變過的那一下。 */
function spoilManual(confirming: Asking | null): void {
  if (confirming?.items[0].kind === "manual") confirming.isSpoiled = true;
}

interface DispatchStore {
  asking: Asking | null;            // 只有 dispatchLaunch.ts 可以寫
  /** 正在確認的這一次，和 `asking` 一起開始，但留到真的送出或作廢為止：`asking` 收框時就清掉了，
   *  到送出之前還有一段會通知別人。只有 dispatchLaunch.ts 可以寫。 */
  confirming: Asking | null;
  manual: Manual;
  isAskReady: boolean;              // 正在確認的這一次已經成立：框看得見、可以按
  headNote: HeadNote | null;        // 標題列上的一句話
  data: DispatchState | null;       // null＝這次連上的 sidecar 還沒成功回過
  sent: Sent | null;                // 目前這份內容是哪一次讀取拿到的
  portChanges: number;              // port 變過幾次：同一次畫面更新內換走又換回來，也算變過
  link: number;                     // 連線世代：連線狀態或 port 一變、或重設，就加一
  failures: number;                 // 連續失敗次數
  localEnded: string[];
  pendingEnds: PendingEnd[];
  isEndUnsaved: boolean;            // 有待送的關閉存不進去：重新載入就會遺失
  lastBootId: string | null;        // 重設後仍記得，用來判斷本地結束的紀錄還算不算數
  epoch: number;
  /** 以 `cardKey` 為鍵。結果是這個畫面最近一次按下得到的；重新載入後看伺服器給的 `item.result`。 */
  attempts: Record<string, Attempt>;
  results: Record<string, OwnResult>;
  lastManualKey: string | null;           // 最近一次手動開工是哪一筆：它的結果按掉之後，才知道剩下的都是較早的
  arrivals: Arrival[];
  closings: Record<string, Closing>;      // 以 session_id 為鍵
  /** 使用者看過每張卡片的哪一版（指紋），鍵帶著啟動編號。放在這裡而不是卡片裡：卡片從清單消失一輪再回來也要記得。 */
  seen: Record<string, string>;
  isMoving: boolean;                      // 按鈕的位置剛變過：這時按下的不算
  /** 改使用者寫的字，只有這一條路。正在送出、還不知道結果時不能改，回 false。 */
  editManual: (change: Partial<ManualText>) => boolean;
  /** 清空用過的第一句話，不動名字。那一格已經不是用過的那段就不做。 */
  clearUsedBrief: () => boolean;
  /** 換掉預覽、或開始要新的。只有 manualDraft.ts 呼叫。 */
  setManualDraft: (draft: ManualDraft | null, isUpdating: boolean, problem?: DraftProblem | null) => void;
  resetForSidecar: () => void;
  /** `asked`＝送出這次讀取的當下的 `pendingEnds`（同一個陣列）：回來的內容可能比之後發生的事還舊。
   *  回傳有沒有採用。 */
  applyState: (epoch: number, s: DispatchState, asked: PendingEnd[], sent: Sent) => boolean;
  recordFailure: (epoch: number, link: number) => void;
  /** 目前的內容是多久以前（毫秒），從送出讀取算起。null＝說不準：時鐘倒退過，或判定太舊之後時鐘又調回來。 */
  contentAge: () => number | null;
  /** 有請求確認了：`port` 上 `bootId` 那次啟動已經不在。什麼時候收到都算數。 */
  bootIsGone: (port: number, bootId: string) => void;
  endRunLocally: (runId: string) => void;
  confirmEnd: (entry: PendingEnd) => void;
  canAct: () => boolean;
  isRunOperable: (runId: string) => boolean;
}

export const useDispatchStore = create<DispatchStore>((set, get) => ({
  data: null,
  failures: 0,
  localEnded: [],
  pendingEnds: loadPendingEnds(),
  isEndUnsaved: false,
  lastBootId: null,
  epoch: 0,
  sent: null,
  link: 0,
  portChanges: 0,
  attempts: {},
  results: {},
  lastManualKey: null,
  arrivals: [],
  closings: {},
  seen: {},
  isMoving: false,
  asking: null,
  confirming: null,
  isAskReady: false,
  headNote: null,
  manual: { text: { name: "", brief: "" }, launchedBrief: null, nameCheck: null, draft: null, isUpdating: false, draftProblem: null },

  editManual: (change) => {
    const { attempts, confirming, manual: { text } } = get();
    if (isManualPending(attempts)) return false;
    const next = { ...text, ...change };
    // 作廢與寫入緊接著，中間不通知任何人。名字在開框時就固定了，改它不影響這一次
    if (next.brief !== text.brief) spoilManual(confirming);
    set((s) => ({ manual: { ...s.manual, text: next } }));
    return true;
  },

  clearUsedBrief: () => {
    const { text, launchedBrief } = get().manual;
    return text.brief === launchedBrief && get().editManual({ brief: "" });
  },

  setManualDraft: (draft, isUpdating, draftProblem = null) => {
    spoilManual(get().confirming);
    set((s) => ({ manual: { ...s.manual, draft, isUpdating, draftProblem } }));
  },

  bootIsGone: (port, bootId) => {
    goneBoots.add(bootKey(port, bootId));
    const { data, sent } = get();
    if (data?.boot_id === bootId && sent?.port === port) get().resetForSidecar();
  },

  // 本地結束與待送的關閉不在這裡清：重啟不一定真的換了 sidecar，要等下一次回應的 boot_id 才知道
  resetForSidecar: () => set((s) => ({
    epoch: s.epoch + 1, link: s.link + 1, data: null, sent: null, failures: 0, headNote: null,
  })),

  applyState: (epoch, next, asked, sent) => {
    const s = get();
    if (epoch !== s.epoch || sent.link !== s.link || isBootGone(sent.port, next.boot_id)) return false;
    const age = elapsed(sent);
    if (age > MAX_FLIGHT_MS) {      // 睡了一覺才回來的：不是「剛剛」的內容
      s.recordFailure(epoch, sent.link);
      return false;
    }
    if (s.data && s.data.boot_id !== next.boot_id) {
      s.resetForSidecar();          // sidecar 在不知情的時候重啟過
      return false;
    }
    if (age > MAX_OPERABLE_AGE_MS) expired = sent;      // 現在就記：等到有人問的時候，時鐘可能已經調回來
    const pendingEnds = settlePending(s.pendingEnds, next, asked);
    // 送出讀取時還在等的，中間可能已經確認、移出清單了，這份內容卻還說它在進行
    const ended = [...pendingEnds, ...asked.filter((e) => e.boot_id === next.boot_id)];
    const isNewBoot = s.lastBootId !== null && s.lastBootId !== next.boot_id;
    // 本地結束與內容在同一次 set：畫面不會有一刻看到「還能操作」
    set({
      data: next,
      sent,
      ...withoutOtherBoots(s, next.boot_id),
      failures: 0,
      lastBootId: next.boot_id,
      ...(pendingEnds === s.pendingEnds ? {} : withPendingEnds(pendingEnds)),
      localEnded: union(isNewBoot ? [] : s.localEnded, ended.map((e) => e.run_id)),
    });
    return true;
  },

  recordFailure: (epoch, link) =>
    set((s) => (epoch === s.epoch && link === s.link ? { failures: s.failures + 1 } : s)),

  endRunLocally: (runId) =>
    set((s) => {
      const bootId = s.data?.boot_id ?? s.lastBootId;
      const isQueued = s.pendingEnds.some((e) => e.run_id === runId && e.boot_id === bootId);
      return {
        localEnded: union(s.localEnded, [runId]),
        ...(isQueued ? {} : withPendingEnds([...s.pendingEnds, { run_id: runId, boot_id: bootId }])),
      };
    }),

  // 只移出重送清單；本地結束留著，確認之前送出的讀取仍可能回 active: true
  confirmEnd: (entry) =>
    set((s) => withPendingEnds(
      s.pendingEnds.filter((e) => e.run_id !== entry.run_id || e.boot_id !== entry.boot_id))),

  contentAge: () => {
    const { sent } = get();
    if (sent === null) return null;
    const age = elapsed(sent);
    return age === Infinity || (sent === expired && age <= MAX_OPERABLE_AGE_MS) ? null : age;
  },

  canAct: () => {
    const s = get();
    if (s.data === null || s.sent === null) return false;
    if (elapsed(s.sent) > MAX_OPERABLE_AGE_MS) expired = s.sent;
    return s.sent !== expired && s.sent.link === s.link      // 換了一段連線，就要讀到新的才行
      && s.failures === 0 && useAppStore.getState().backendStatus === "up";
  },

  isRunOperable: (runId) => {
    const s = get();
    return s.canAct() && !s.localEnded.includes(runId)
      && s.data!.runs.some((r) => r.run_id === runId && r.active);
  },
}));
