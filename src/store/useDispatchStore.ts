// 調度面板的狀態：最近一次讀到的內容、本地先結束的那幾輪、還沒被 sidecar 確認的關閉。
import { create } from "zustand";
import type { DispatchState } from "../lib/dispatchApi";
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

function savePendingEnds(entries: PendingEnd[]): PendingEnd[] {
  try {
    localStorage.setItem(PENDING_ENDS_KEY, JSON.stringify(entries));
  } catch (e) {
    console.error("寫不進待送的關閉（重新載入後會遺失）", e);
  }
  return entries;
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
  return isSame ? entries : savePendingEnds(settled);
}

const union = (a: string[], b: string[]) => [...new Set([...a, ...b])];

interface DispatchStore {
  data: DispatchState | null;       // null＝這次連上的 sidecar 還沒成功回過
  receivedAt: number | null;
  failures: number;                 // 連續失敗次數
  localEnded: string[];
  pendingEnds: PendingEnd[];
  lastBootId: string | null;        // 重設後仍記得，用來判斷本地結束的紀錄還算不算數
  epoch: number;
  resetForSidecar: () => void;
  /** `asked`＝送出這次讀取的當下的 `pendingEnds`（同一個陣列）：回來的內容可能比之後發生的事還舊。 */
  applyState: (epoch: number, s: DispatchState, asked: PendingEnd[]) => void;
  recordFailure: (epoch: number) => void;
  endRunLocally: (runId: string) => void;
  confirmEnd: (entry: PendingEnd) => void;
  canAct: () => boolean;
  isRunOperable: (runId: string) => boolean;
  isCurrent: (epoch: number, bootId: string) => boolean;
}

export const useDispatchStore = create<DispatchStore>((set, get) => ({
  data: null,
  receivedAt: null,
  failures: 0,
  localEnded: [],
  pendingEnds: loadPendingEnds(),
  lastBootId: null,
  epoch: 0,

  // 本地結束與待送的關閉不在這裡清：重啟不一定真的換了 sidecar，要等下一次回應的 boot_id 才知道
  resetForSidecar: () => set((s) => ({ epoch: s.epoch + 1, data: null, receivedAt: null, failures: 0 })),

  applyState: (epoch, next, asked) => {
    const s = get();
    if (epoch !== s.epoch) return;
    if (s.data && s.data.boot_id !== next.boot_id) {
      s.resetForSidecar();          // sidecar 在不知情的時候重啟過
      return;
    }
    const pendingEnds = settlePending(s.pendingEnds, next, asked);
    // 送出讀取時還在等的，中間可能已經確認、移出清單了，這份內容卻還說它在進行
    const ended = [...pendingEnds, ...asked.filter((e) => e.boot_id === next.boot_id)];
    const isNewBoot = s.lastBootId !== null && s.lastBootId !== next.boot_id;
    // 本地結束與內容在同一次 set：畫面不會有一刻看到「還能操作」
    set({
      data: next,
      receivedAt: Date.now(),
      failures: 0,
      lastBootId: next.boot_id,
      pendingEnds,
      localEnded: union(isNewBoot ? [] : s.localEnded, ended.map((e) => e.run_id)),
    });
  },

  recordFailure: (epoch) => set((s) => (epoch === s.epoch ? { failures: s.failures + 1 } : s)),

  endRunLocally: (runId) =>
    set((s) => {
      const bootId = s.data?.boot_id ?? s.lastBootId;
      const isQueued = s.pendingEnds.some((e) => e.run_id === runId && e.boot_id === bootId);
      return {
        localEnded: union(s.localEnded, [runId]),
        pendingEnds: isQueued
          ? s.pendingEnds
          : savePendingEnds([...s.pendingEnds, { run_id: runId, boot_id: bootId }]),
      };
    }),

  // 只移出重送清單；本地結束留著，確認之前送出的讀取仍可能回 active: true
  confirmEnd: (entry) =>
    set((s) => ({
      pendingEnds: savePendingEnds(
        s.pendingEnds.filter((e) => e.run_id !== entry.run_id || e.boot_id !== entry.boot_id)),
    })),

  canAct: () => {
    const s = get();
    return s.data !== null && s.failures === 0 && useAppStore.getState().backendStatus === "up";
  },

  isRunOperable: (runId) => {
    const s = get();
    return s.canAct() && !s.localEnded.includes(runId)
      && s.data!.runs.some((r) => r.run_id === runId && r.active);
  },

  isCurrent: (epoch, bootId) => get().epoch === epoch && get().data?.boot_id === bootId,
}));
