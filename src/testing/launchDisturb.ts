import i18n from "../i18n";
import { useAppStore } from "../store/useAppStore";
import { useDispatchStore } from "../store/useDispatchStore";

/** 一次同步通知：誰發的、改了哪些欄位。 */
export interface Notice { store: "dispatch" | "app" | "language"; changed: string[] }

const diff = (now: object, before: object) =>
  Object.keys(now).filter((k) => (now as Record<string, unknown>)[k] !== (before as Record<string, unknown>)[k]);

/** 聽兩個 store 與語言切換的每一次通知。要在任何元件掛上之前建立，才會比確認框的監看早收到：
 *  早收到的人改了又改回來，後面的就看不到中間那一次。 */
export function listenToNotices() {
  let onNotice: ((n: Notice) => void) | null = null;
  let nested: (() => void) | null = null;
  const tell = (store: Notice["store"], changed: string[]) => {
    const now = nested;
    nested = null;
    now?.();
    onNotice?.({ store, changed });
  };
  const onLanguage = () => tell("language", []);
  i18n.on("languageChanged", onLanguage);
  const offs = [
    useDispatchStore.subscribe((s, before) => tell("dispatch", diff(s, before))),
    useAppStore.subscribe((s, before) => tell("app", diff(s, before))),
    () => i18n.off("languageChanged", onLanguage),
  ];
  const during = async (fn: (n: Notice) => void, run: () => Promise<void>) => {
    onNotice = fn;
    try { await run(); } finally { onNotice = null; }
  };
  return {
    /** 下一次通知一來就先做 `fn`，趕在別人收到之前：在裡面改回去的話，後面的人看不到中間那一次。 */
    onNext(fn: () => void): void { nested = fn; },
    /** 走一次，記下每一次通知。 */
    async record(run: () => Promise<void>): Promise<Notice[]> {
      const notices: Notice[] = [];
      await during((n) => { notices.push(n); }, run);
      return notices;
    },
    /** 同一條路再走一次，在第 `at` 次通知時做一次 `disturb`。回傳那一次通知；沒走到就是 null。 */
    async disturbAt(at: number, disturb: () => void, run: () => Promise<void>): Promise<Notice | null> {
      let count = 0;
      let hit: Notice | null = null;
      await during((n) => {
        if (hit !== null || (count += 1) <= at) return;
        hit = n;
        disturb();
      }, run);
      return hit;
    },
    stop: () => offs.forEach((off) => off()),
  };
}
