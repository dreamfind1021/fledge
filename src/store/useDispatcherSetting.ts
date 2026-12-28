// 設定頁「總調度專案」卡的狀態。放在元件外：設定頁隨時會被關掉，送出去的那一次還是會有結果。
//
// 規則只有一條：只有「目前這段連線裡最後送出的那一次」能決定存好的值是什麼，而且只動 `dispatcher_project` 這一欄。
// 其他任何情況（逾時、斷線、5xx、回應缺欄位、中途換過連線）都算不知道，重新讀到為止；讀到之前，選的那個留在畫面上。
import { create } from "zustand";
import { DispatchError, fetchDispatcherProject, putDispatcherProject, readDispatcherProject } from "../lib/dispatchApi";
import { useAppStore } from "./useAppStore";
import { useDispatchStore } from "./useDispatchStore";

/** 不知道有沒有存好時，隔多久再讀一次。 */
const REREAD_INTERVAL_MS = 2000;

/** 判別碼 → 說明。表外的一律說沒有存成，不把代碼直接顯示出來。 */
const REFUSED_KEY: Record<string, string> = {
  dispatch_in_use: "dispatch:setting.errors.dispatch_in_use",
  unknown_project: "dispatch:setting.errors.unknown_project",
};
const UNSURE_KEY = "dispatch:setting.errors.unsure";
export const SAVED_KEY = "dispatch:setting.saved";

/** `link`＝得到這個結果的那一段連線、`path`＝那時存好的值：任何一個變了，就不再是現在的結果。 */
interface Note { key: string; link: number; path: string }

interface DispatcherSetting {
  choice: string | null;      // null＝沒有改過，跟著存好的值
  isSaving: boolean;
  isUnsure: boolean;          // 上一次有沒有存進去還不知道，正在重讀
  note: Note | null;
  choose: (path: string) => void;
  save: () => Promise<void>;
  /** 設定頁關掉：還沒送出的選擇與看過的說明不留；還在等結果的留著，再打開時看得到。 */
  leave: () => void;
}

const storedNow = () => readDispatcherProject(useAppStore.getState().config);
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
          set(({ choice, note }) => {
            if (note === null) return { isUnsure: false };      // 等的時候又改選了：留著新選的
            const key = note.key !== UNSURE_KEY ? note.key : stored === choice ? SAVED_KEY : "dispatch:setting.errors.unchanged";
            return { isUnsure: false, choice: null, note: { key, link, path: stored } };
          });
          return;
        }
      }
      await new Promise((r) => setTimeout(r, REREAD_INTERVAL_MS));
    }
  };

  return {
    choice: null,
    isSaving: false,
    isUnsure: false,
    note: null,

    choose: (path) => set({ choice: path, note: null }),

    save: async () => {
      const { port } = useAppStore.getState();
      if (get().isSaving || port === null) return;
      const path = get().choice ?? storedNow();
      const link = currentLink();
      const mine = ++latest;
      set({ isSaving: true, choice: path, note: null });
      let stored: string | null = null;
      let refusedKey: string | null = null;
      try {
        stored = await putDispatcherProject(port, path);
      } catch (e) {
        console.error("[DispatcherSetting] 儲存失敗", e);
        // 4xx 都在寫入之前就回；其他的不知道寫了沒有
        if (e instanceof DispatchError && e.status >= 400 && e.status < 500) {
          refusedKey = REFUSED_KEY[e.code ?? ""] ?? "dispatch:setting.errors.save_failed";
        }
      }
      const isCurrent = link === currentLink();
      if (isCurrent && stored !== null) {
        adopt(stored);
        set({ isSaving: false, isUnsure: false, choice: null, note: { key: SAVED_KEY, link, path: stored } });
      } else if (isCurrent && refusedKey !== null && !get().isUnsure) {
        set({ isSaving: false, choice: null, note: { key: refusedKey, link, path: storedNow() } });
      } else {
        // 前一次的結果還不知道時，這一次被拒絕也不代表快取是對的
        set({ isSaving: false, isUnsure: true, note: { key: (isCurrent ? refusedKey : null) ?? UNSURE_KEY, link, path: storedNow() } });
        void reread(mine);
      }
    },

    leave: () => {
      const { isSaving, isUnsure, note } = get();
      if (!isSaving && !(isUnsure && note !== null)) set({ choice: null, note: null });
    },
  };
});
