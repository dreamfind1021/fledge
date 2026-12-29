// 設定頁「總調度專案」卡的狀態。放在元件外：設定頁隨時會被關掉，送出去的那一次還是會有結果。
//
// 規則：
// 1. 只有「目前這段連線裡最後送出的那一次」能決定存好的值，而且只動 `dispatcher_project` 這一欄。
// 2. 其他情況（逾時、斷線、5xx、回應缺欄位、中途換過連線）都算不知道：重讀到為止，這段期間一定說不確定，
//    顯示的是送出去的那一次，不是快取。
// 3. 有一次沒等到回應就放棄，它之後仍可能寫進去，所以在那之後只說「目前的設定和選的一樣」，不說已儲存。
// 4. 結果與拒絕的原因只屬於得到它的那一段連線。
import { create } from "zustand";
import { DispatchError, fetchDispatcherProject, putDispatcherProject, readDispatcherProject } from "../lib/dispatchApi";
import { useAppStore } from "./useAppStore";
import { useDispatchStore } from "./useDispatchStore";

/** 不知道有沒有存好時，重讀失敗後隔多久再讀一次。 */
const REREAD_INTERVAL_MS = 2000;

/** 判別碼 → 說明。表外的一律說沒有存成，不把代碼直接顯示出來。 */
const REFUSED_KEY: Record<string, string> = {
  dispatch_in_use: "dispatch:setting.errors.dispatch_in_use",
  unknown_project: "dispatch:setting.errors.unknown_project",
};
const SAVED_KEY = "dispatch:setting.saved";
const SAME_KEY = "dispatch:setting.same";
export const isGoodNews = (key: string) => key === SAVED_KEY || key === SAME_KEY;

/** `link`＝得到這個結果的那一段連線、`path`＝那時存好的值：任何一個變了，就不再是現在的結果。 */
interface Note { key: string; link: number; path: string }

interface DispatcherSetting {
  draft: string | null;       // 選了、還沒按儲存的
  saving: string | null;      // 正在等回應的那一次送的是什麼
  unsure: string | null;      // 不知道有沒有存進去的那一次送的是什麼；非 null 時正在重讀
  hasLooseWrite: boolean;     // 有一次沒等到回應就放棄了，之後仍可能寫進去
  note: Note | null;          // 最近一次的結果，或拒絕的原因
  choose: (path: string) => void;
  save: () => Promise<void>;
  /** 設定頁關掉：還沒送出的選擇與看過的結果不留。送出去的那一次照樣等結果。 */
  leave: () => void;
}

const cached = () => readDispatcherProject(useAppStore.getState().config);
const currentLink = () => useDispatchStore.getState().link;

function adopt(path: string): void {
  useAppStore.setState((s) => (s.config === null ? s : { config: { ...s.config, dispatcher_project: path } }));
}

let latest = 0;      // 第幾次儲存；較早那一次的重讀看到它變了就停

export const useDispatcherSetting = create<DispatcherSetting>((set, get) => {
  const reread = async (mine: number) => {
    while (mine === latest) {
      const { port, backendStatus } = useAppStore.getState();
      const link = currentLink();
      if (port !== null && backendStatus === "up") {
        const stored = await fetchDispatcherProject(port).catch(() => null);
        if (mine !== latest) return;
        if (stored !== null && link === currentLink()) {
          adopt(stored);
          set(({ draft, unsure, note }) => {
            const refused = note !== null && note.link === link ? note.key : null;
            const key = refused ?? (stored === unsure ? SAME_KEY : "dispatch:setting.errors.unchanged");
            // 等的時候又選了別的：結果說的不是畫面上選的那一個
            return { unsure: null, note: draft === null ? { key, link, path: stored } : null };
          });
          return;
        }
      }
      await new Promise((r) => setTimeout(r, REREAD_INTERVAL_MS));
    }
  };

  return {
    draft: null,
    saving: null,
    unsure: null,
    hasLooseWrite: false,
    note: null,

    choose: (path) => set({ draft: path, note: null }),

    save: async () => {
      const { port } = useAppStore.getState();
      const { draft, saving, unsure } = get();
      if (saving !== null || port === null) return;
      const path = draft ?? unsure ?? cached();
      const link = currentLink();
      const mine = ++latest;
      set({ draft: null, saving: path, note: null });
      let stored: string | null = null;
      let refusedKey: string | null = null;
      try {
        stored = await putDispatcherProject(port, path);
      } catch (e) {
        console.error("[DispatcherSetting] 儲存失敗", e);
        const status = e instanceof DispatchError ? e.status : 0;
        // 4xx 都在寫入之前就回；其他的不知道寫了沒有
        if (status >= 400 && status < 500) refusedKey = REFUSED_KEY[(e as DispatchError).code ?? ""] ?? "dispatch:setting.errors.save_failed";
        if (status === 0) set({ hasLooseWrite: true });
      }
      const isCurrent = link === currentLink();
      if (isCurrent && stored !== null) {
        adopt(stored);
        set((s) => ({ saving: null, unsure: null, note: { key: s.hasLooseWrite ? SAME_KEY : SAVED_KEY, link, path: stored } }));
        return;
      }
      const note = isCurrent && refusedKey !== null ? { key: refusedKey, link, path: cached() } : null;
      // 被拒絕的這一次沒有存；但前一次還不知道的話，仍要等那一次的結果
      const pending = note !== null ? unsure : path;
      set({ saving: null, unsure: pending, note });
      if (pending !== null) void reread(mine);
    },

    leave: () => set({ draft: null, note: null }),
  };
});
