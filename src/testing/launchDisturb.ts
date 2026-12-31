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
    /** 同一條路再走一次，在第 `at` 次通知時做一次 `disturb`。回傳那一次通知；沒走到就是 null。
     *  `each`＝到那一次為止，每一次通知都先叫它。 */
    async disturbAt(at: number, disturb: () => void, run: () => Promise<void>, each: () => void): Promise<Notice | null> {
      let count = 0;
      let hit: Notice | null = null;
      await during((n) => {
        if (hit === null) each();
        if (hit !== null || (count += 1) <= at) return;
        hit = n;
        disturb();
      }, run);
      return hit;
    },
    stop: () => offs.forEach((off) => off()),
  };
}

/** 現在還有幾個人在聽。不含 React 元件用 hook 訂閱的 store：那些不經過這裡。 */
export interface Listening { dispatch: number; app: number; language: number; resize: number }

/** 數兩個 store、語言與視窗大小的監聽。只數建立之後才登記的；用完要 `restore`。 */
export function countListeners() {
  const live = { dispatch: new Set<object>(), app: new Set<object>(), language: new Set<unknown>(), resize: new Set<unknown>() };
  const undo: (() => void)[] = [];
  for (const [name, store] of [["dispatch", useDispatchStore], ["app", useAppStore]] as const) {
    const api = store as { subscribe: (fn: never) => () => void };
    const real = api.subscribe;
    api.subscribe = (fn) => {
      const off = real(fn);
      const mark = {};
      live[name].add(mark);
      return () => { live[name].delete(mark); off(); };
    };
    undo.push(() => { api.subscribe = real; });
  }
  // 視窗的監聽看函式加 capture：取消時 capture 不同，瀏覽器不會取消，那個人還在聽
  const marks = new Map<unknown, [object, object]>();
  const markOf = (fn: unknown, options?: unknown): object => {
    if (!marks.has(fn)) marks.set(fn, [{}, {}]);
    const isCapture = typeof options === "object" && options !== null ? !!(options as { capture?: boolean }).capture : !!options;
    return marks.get(fn)![isCapture ? 1 : 0];
  };
  /** 換掉一對登記／取消的函式，只數 `event` 這一種。 */
  const count = (target: object, [on, off]: [string, string], event: string, seen: Set<unknown>, keyOf: (fn: unknown, options?: unknown) => unknown) => {
    const own = target as Record<string, (name: string, fn: unknown, ...rest: unknown[]) => unknown>;
    const [realOn, realOff] = [own[on], own[off]];
    own[on] = function (name, fn, ...rest) { if (name === event) seen.add(keyOf(fn, rest[0])); return realOn.call(target, name, fn, ...rest); };
    own[off] = function (name, fn, ...rest) { if (name === event) seen.delete(keyOf(fn, rest[0])); return realOff.call(target, name, fn, ...rest); };
    undo.push(() => { own[on] = realOn; own[off] = realOff; });
  };
  count(i18n, ["on", "off"], "languageChanged", live.language, (fn) => fn);
  count(window, ["addEventListener", "removeEventListener"], "resize", live.resize, markOf);
  return {
    now: (): Listening => ({ dispatch: live.dispatch.size, app: live.app.size, language: live.language.size, resize: live.resize.size }),
    restore: () => undo.forEach((fn) => fn()),
  };
}
