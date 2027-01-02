// @vitest-environment jsdom
// 開工的兩步：什麼時候開得了確認框、什麼時候作廢、什麼時候送得出去。真的 store、面板與確認框，假的版面與 sidecar。
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./dispatchApi", async (original) => ({
  ...(await original<typeof import("./dispatchApi")>()),
  postLaunch: vi.fn(), fetchManualDraft: vi.fn(), readDispatcherProject: vi.fn(() => "/p/hub"),
}));

import i18n from "../i18n";
import { Dispatch } from "../components/Dispatch";
import { LaunchConfirm } from "../components/LaunchConfirm";
import zh from "../locales/zh-TW/dispatch.json";
import { useAppStore } from "../store/useAppStore";
import { now, useDispatchStore, type Asking, type Attempt } from "../store/useDispatchStore";
import { AGREE_Y, fakeLaunchLayout, fakeLayout, GO_Y, type LaunchLayout } from "../testing/fakeLayout";
import { fetchManualDraft, postLaunch, readDispatcherProject, type DispatchState, type LaunchItem } from "./dispatchApi";
import { askLaunch, confirmAsk, endAsk, endAskAbout, useDispatchLaunches } from "./dispatchLaunch";
import { requestManualDraft } from "./manualDraft";
import { manualItem } from "../testing/dispatchFixtures";

const item = (id: string, over: Partial<LaunchItem> = {}): LaunchItem => ({
  kind: "proposal", run_id: "r1", id, title: `標題 ${id}`, mtime: null, state: "pending", blocked: null, maybe_processed: false, fingerprint: `f-${id}`, result: null,
  snapshot: { project_path: "/p/app", account: "work", config_dir: "/c", ws: "w1", session_name: id, preamble: "前言", brief: "內容" }, ...over,
});
const letter = (id: string, over: Partial<LaunchItem> = {}) =>
  item(id, { kind: "inbox", run_id: "n1", snapshot: { ...item(id).snapshot!, ws: null }, ...over });
const draft = (id = "m") => item(id, { kind: "manual", run_id: `new-${id}`, title: "", snapshot: { ...item(id).snapshot!, ws: null, brief: "" } });
const folder = (items: LaunchItem[]) => ({ status: "ok" as const, truncated: false, skipped: 0, items });
const state = (items: LaunchItem[], letters: LaunchItem[] = [], over: Partial<DispatchState> = {}): DispatchState => ({
  enabled: true, boot_id: "b1", config_readable: true, limits: { per_run: 3, total: 6 }, total_active: 0, inbox: folder(letters),
  runs: [{ run_id: "r1", active: true, ended_reason: null, proposals: folder(items), workers: [],
    dispatcher: { session_id: "d", alive: true, title: "", project_path: "/p/hub", account: "work" } }], ...over,
});

let layout: LaunchLayout;
let seq: number;
const store = () => useDispatchStore.getState();
const stamp = () => ({ port: 1, link: store().link, seq: (seq += 1), lang: "zh-TW" as const, ...now() });
const put = (s: DispatchState, sent = stamp()) => { store().applyState(store().epoch, s, store().pendingEnds, sent); };
const arrive = (s: DispatchState, sent = stamp()) => act(() => put(s, sent));
const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
/** 讀到內容，等 1 秒停用過去。 */
const start = (...args: Parameters<typeof state>) => { arrive(state(...args)); pass(1100); };

/** 讓版面變動的通知先跑完（它晚一個微任務才到），再等 1 秒停用過去。 */
const settle = async () => { await act(async () => {}); pass(1100); };

const at = (clientY: number) => ({ detail: 1, clientX: 700, clientY });
const KEYBOARD = { detail: 0 };
const press = (el: Element | null, where: object) => act(() => { fireEvent.click(el!, where); });
const $ = <T extends HTMLElement = HTMLButtonElement>(selector: string) => document.querySelector<T>(selector);
const card = (id: string) => document.querySelector<HTMLElement>(`article[aria-label="標題 ${id}"]`)!;
const agree = (id: string) => card(id).querySelector<HTMLButtonElement>(".dispatch-actions .dispatch-btn-primary")!;
const checkbox = (id: string) => card(id).querySelector<HTMLInputElement>("input")!;
const ask = (id = "a", where: object = at(AGREE_Y)) => press(agree(id), where);
const confirm = (where: object = at(GO_Y)) => press($(".launch-go"), where);
const isOpen = () => $(".launch-overlay") !== null && store().isAskReady;
const said = () => $("[data-testid=dispatch-panel]")!.textContent!;
const sent = () => vi.mocked(postLaunch).mock.calls.map((c) => c[3].map((i) => i.id));
/** 直接呼叫元件的處理函式，繞過瀏覽器對停用按鈕的保護。 */
const handler = (el: Element, name: "onClick" | "onChange") => {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"))!;
  return (el as unknown as Record<string, Record<string, (e: unknown) => void>>)[key][name];
};
const openDraft = async (one = draft()) => {
  vi.mocked(fetchManualDraft).mockResolvedValue({ boot_id: "b1", item: one });
  await act(async () => { $(".dispatch-new")!.click(); });
  pass(1100);
};
const expandEarlier = () => { act(() => { $(".dispatch-earlier")!.click(); }); pass(1100); };

beforeEach(async () => {
  localStorage.clear();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance", "requestAnimationFrame", "cancelAnimationFrame"] });
  vi.mocked(postLaunch).mockReset().mockReturnValue(new Promise(() => {}));
  await i18n.changeLanguage("zh-TW");
  layout = fakeLaunchLayout();
  seq = 0;
  useDispatchStore.setState(useDispatchStore.getInitialState(), true);
  useAppStore.setState({ port: 1, backendStatus: "up", isCovered: false, modalOpen: false,
    tabs: [{ id: "t", kind: "dispatch" }, { id: "u", kind: "tasks" }] as never, activeTabId: "t" });
  render(<><Dispatch isActive /><LaunchConfirm /></>);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

/** 五條開工路徑：怎麼擺出來、哪一顆按鈕、送出哪些。 */
const PATHS: Record<string, { show: () => void | Promise<void>; button: () => HTMLButtonElement; ids: string[]; says: string[] }> = {
  提案: { show: () => start([item("a"), item("b")]), button: () => agree("a"), ids: ["a"], says: ["標題 a", "/p/app", "work", "w1"] },
  批次: {
    show: () => { start([item("a"), item("b"), item("c")]); for (const id of ["c", "a"]) { act(() => checkbox(id).click()); pass(1100); } },
    button: () => $(".dispatch-batch .dispatch-btn-primary")!, ids: ["c", "a"], says: ["標題 c", "標題 a", "2"],
  },
  收件匣: { show: () => start([], [letter("i")]), button: () => agree("i"), ids: ["i"], says: ["標題 i", "/p/app", "work"] },
  較早的請求: {
    show: () => { start([], [letter("i", { maybe_processed: true })]); expandEarlier(); },
    button: () => agree("i"), ids: ["i"], says: ["標題 i", zh.earlier.ask],
  },
  開始: { show: async () => { start([]); await openDraft(); }, button: () => $(".dispatch-draft .dispatch-btn-primary")!, ids: ["m"], says: [zh.kind.manual, "/p/app", "work"] },
};
const EACH_PATH = Object.keys(PATHS);

describe("兩步", () => {
  it.each(EACH_PATH)("%s：按第一下只打開確認框、寫出是哪一張；確認之後才送，送出的編號與順序相同", async (name) => {
    const { show, button, ids, says } = PATHS[name];
    await show();
    await settle();
    press(button(), at(AGREE_Y));
    expect(isOpen()).toBe(true);
    expect(sent()).toEqual([]);
    const text = $(".launch-overlay")!.textContent!;
    for (const word of says) expect(text).toContain(word);
    expect([...document.querySelectorAll(".launch-list li")].length).toBe(ids.length);
    expect(document.activeElement).toBe($(".launch-cancel"));
    confirm();
    expect(sent()).toEqual([ids]);
    expect($(".launch-overlay")).toBeNull();
  });

  it("連按「確認開工」只送一次", () => {
    start([item("a")]);
    ask();
    const go = $(".launch-go")!;
    act(() => { fireEvent.click(go, at(GO_Y)); fireEvent.click(go, at(GO_Y)); });
    expect(sent()).toEqual([["a"]]);
  });

  it("取消：不送，再按一次同意又打得開", () => {
    start([item("a")]);
    ask();
    press($(".launch-cancel"), at(GO_Y));
    expect([$(".launch-overlay"), sent()]).toEqual([null, []]);
    pass(1100);
    ask();
    expect(isOpen()).toBe(true);
  });

  /** 每 2 秒讀到的內容都相同，差別在是不是同一個物件。兩種都要各等一分鐘：只給新物件，看不出「資料還沒換過就自己送出」；
   *  只給同一個，看不出「讀到新的才自己送出」。 */
  const READS: Record<string, (same: DispatchState) => DispatchState> = { 每次都是新物件: (same) => structuredClone(same), 一直是同一個物件: (same) => same };
  const EACH_WAIT = EACH_PATH.flatMap((name) => Object.keys(READS).map((read) => [name, read] as const));

  /** 過一分鐘，照樣每 2 秒讀到一份內容（沒有新內容的話，框 6 秒就會自己關掉）。
   *  一定要等：同步推進時間的話，排在 Promise 後面的動作要到測試按完確認才會跑。 */
  const passOneMinute = async (read: string, isAlways: () => boolean) => {
    const same = store().data!;
    for (let n = 0; n < 30; n++) {
      arrive(READS[read](same));
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect([n, isAlways(), sent()]).toEqual([n, true, []]);
    }
  };

  // 開工只能由「確認開工」那一下送出，不能是「同意」時排定、過一會兒自己送出
  it.each(EACH_WAIT)("%s：打開之後一直不按確認，過了一分鐘都沒有送；之後按了才送（%s）", async (name, read) => {
    const { show, button, ids } = PATHS[name];
    await show();
    await settle();
    press(button(), at(AGREE_Y));
    await passOneMinute(read, isOpen);
    confirm();
    expect(sent()).toEqual([ids]);
  });

  it.each(EACH_WAIT)("%s：打開之後取消，過了一分鐘都沒有送（%s）", async (name, read) => {
    const { show, button } = PATHS[name];
    await show();
    await settle();
    press(button(), at(AGREE_Y));
    expect(isOpen()).toBe(true);
    press($(".launch-cancel"), at(GO_Y));
    await passOneMinute(read, () => $(".launch-overlay") === null);
  });

  it("還在準備的框不能確認", () => {
    start([item("a")]);
    let caught: Asking | null = null;
    const off = useDispatchStore.subscribe((s) => {
      if (caught !== null || s.asking === null || s.isAskReady) return;
      caught = s.asking;
      confirmAsk(s.asking, null);
    });
    ask();
    off();
    expect(caught).not.toBeNull();
    expect(sent()).toEqual([]);
    expect(isOpen()).toBe(true);
  });
});

describe("位置", () => {
  it.each(EACH_PATH)("%s：第一下的高度有傳到，離確認鈕不到 8px 就不開框，剛好 8px 可以", async (name) => {
    await PATHS[name].show();
    await settle();
    press(PATHS[name].button(), at(91));
    expect(store().asking).toBeNull();
    expect(said()).toContain(zh.status.moved);
    press(PATHS[name].button(), at(92));
    expect(isOpen()).toBe(true);
  });

  it("捲動區的上緣離確認鈕不到 8px 就不開框，剛好 8px 可以；用鍵盤也一樣", () => {
    start([item("a")]);
    layout.scrollTop = 91;
    ask("a", KEYBOARD);
    expect(store().asking).toBeNull();
    expect(said()).toContain(zh.status.moved);
    layout.scrollTop = 92;
    ask("a", KEYBOARD);
    expect(isOpen()).toBe(true);
  });

  it("畫出來的確認鈕低了 1px：照實際的位置算 8px", () => {
    start([item("a")]);
    layout.go.top = 1;
    layout.scrollTop = 92;
    ask();
    expect(store().asking).toBeNull();
    layout.scrollTop = 93;
    ask();
    expect(isOpen()).toBe(true);
  });

  it("確認鈕高了 1px、捲動區上緣 91：照預定的位置算就不到 8px，不開框", () => {
    start([item("a")]);
    layout.go.top = -1;
    layout.scrollTop = 91;
    ask("a", KEYBOARD);
    expect(store().asking).toBeNull();
    expect(said()).toContain(zh.status.moved);
  });

  it.each<[string, () => void]>([
    ["往下移", () => { layout.go.top = 2; }], ["往左移", () => { layout.go.left = -2; }], ["變高", () => { layout.go.height = 2; }],
  ])("成立之前，確認鈕%s：不開框", (_name, shift) => {
    start([item("a")]);
    shift();
    ask();
    expect(store().asking).toBeNull();
    expect(said()).toContain(zh.status.narrow);
  });

  it.each<[string, () => void]>([
    ["往下移", () => { layout.go.top = 50; }], ["往左移", () => { layout.go.left = -2; }], ["變高", () => { layout.go.height = 50; }],
  ])("成立之後，確認鈕才%s：不送，框關掉、說得出原因；用鍵盤確認也一樣", (_name, shift) => {
    for (const where of [at(GO_Y), KEYBOARD]) {
      layout.go = { left: 0, top: 0, height: 0 };
      start([item("a")]);
      ask();
      shift();
      confirm(where);
      expect([store().asking, sent()]).toEqual([null, []]);
      expect(said()).toContain(zh.status.moved);
    }
  });

  it.each([[53, false], [54, true], [84, true], [85, false]])("確認的那一下在高度 %i：送出 %s", (y, isSent) => {
    start([item("a")]);
    ask();
    confirm(at(y));
    expect(sent()).toEqual(isSent ? [["a"]] : []);
    expect(store().asking).toBeNull();
  });

  it("用鍵盤開框、用滑鼠確認：算數", () => {
    start([item("a")]);
    ask("a", KEYBOARD);
    confirm();
    expect(sent()).toEqual([["a"]]);
  });

  it("開框之前標題列就比較低（分頁列有捲軸）：框還是釘在原本的高度", () => {
    start([item("a")]);
    layout.head.top = 67;
    layout.scrollTop = 119;
    ask("a", at(140));
    expect(isOpen()).toBe(true);
    expect($<HTMLElement>(".launch-box")!.style.top).toBe("50px");
  });

  it("開框之後標題列上下左右移動：框不動、不關，仍可確認", () => {
    start([item("a")]);
    ask();
    const spot = () => $<HTMLElement>(".launch-box")!.style.cssText;
    const before = spot();
    const moves = [() => { layout.head.top += 17; }, () => { layout.head.top -= 20; }, () => { layout.head.left += 180; layout.head.width -= 180; }];
    for (const move of moves) {
      move();
      pass(1200);
      expect(isOpen()).toBe(true);
      expect(spot()).toBe(before);
    }
    confirm();
    expect(sent()).toEqual([["a"]]);
  });

  it("太窄、太矮、件數被切掉：不開框，說視窗太小", () => {
    const cases: [() => void, () => void][] = [
      [() => { layout.head.width = 359; }, () => { layout.head.width = 360; }],
      [() => { window.innerHeight = 241; }, () => { window.innerHeight = 242; }],
      [() => { layout.isTitleCut = true; }, () => { layout.isTitleCut = false; }],
    ];
    for (const [shrink, restore] of cases) {
      start([item("a")]);
      shrink();
      ask();
      expect(store().asking).toBeNull();
      expect(said()).toContain(zh.status.narrow);
      restore();
      ask();
      expect(isOpen()).toBe(true);
      act(() => { endAsk(store().asking!); });
    }
  });
});

describe("清單看得到多少", () => {
  it.each([[59, 150, false], [60, 150, true], [40, 40, true]])("看得到 %i px、內容 %i px：開框 %s", (seen, full, isFit) => {
    layout.list = { seen, full };
    start([item("a")]);
    ask();
    expect(isOpen()).toBe(isFit);
    if (!isFit) expect(said()).toContain(zh.status.narrow);
  });
});

describe("框開著時視窗移動過", () => {
  const FRAME = 20;
  it.each([[3, 0], [-3, 0], [0, 3], [0, -3]])("移動 (%i, %i)：下一個畫面就關框，說得出原因", (x, y) => {
    start([item("a")]);
    ask();
    window.screenX = x;
    window.screenY = y;
    pass(FRAME);
    expect(store().asking).toBeNull();
    expect(said()).toContain(zh.status.moved);
  });

  it.each([[2, 0], [-2, 0], [0, 2], [0, -2]])("只差 (%i, %i)：當成沒動，仍可確認", (x, y) => {
    start([item("a")]);
    ask();
    window.screenX = x;
    window.screenY = y;
    pass(1000);
    expect(isOpen()).toBe(true);
    confirm();
    expect(sent()).toEqual([["a"]]);
  });

  it.each([["滑鼠", at(AGREE_Y)], ["鍵盤", KEYBOARD]])("用%s開的框，移出去又移回來：不算數", (_name, where) => {
    start([item("a")]);
    ask("a", where);
    const old = store().asking!;
    window.screenX = 110;
    pass(FRAME);
    window.screenX = 0;
    pass(FRAME);
    act(() => confirmAsk(old, { clientY: GO_Y }));
    expect([store().asking, sent()]).toEqual([null, []]);
  });

  it("還沒等到下一個畫面就按確認：確認時自己再比一次", () => {
    start([item("a")]);
    ask();
    window.screenY = 30;
    confirm();
    expect([store().asking, sent()]).toEqual([null, []]);
  });

  it("準備的時候移動：不開框", () => {
    start([item("a")]);
    const off = useDispatchStore.subscribe((s, before) => { if (s.asking && !before.asking) window.screenX = 50; });
    ask();
    off();
    expect(store().asking).toBeNull();
    expect(said()).toContain(zh.status.moved);
  });

  it("寬高變了但沒有通知：確認時自己再比一次", () => {
    start([item("a")]);
    ask();
    window.innerWidth = 790;
    confirm();
    expect(sent()).toEqual([]);
  });
});

describe("變過就作廢，變回來也不算", () => {
  const a = item("a");
  const i = letter("i");
  const again = (s: DispatchState) => { put(s); put(state([a], [i])); };
  const cases: Record<string, () => void | Promise<void>> = {
    換版: () => again(state([item("a", { fingerprint: "x" })], [i])),
    從清單消失: () => again(state([], [i])),
    被擋下: () => again(state([item("a", { blocked: "title_invalid" })], [i])),
    已經處理過: () => again(state([item("a", { state: "created" })], [i])),
    那一輪在本地結束: () => { store().endRunLocally("r1"); useDispatchStore.setState({ localEnded: [] }); },
    那一輪在伺服器結束: () => { const s = state([a], [i]); s.runs[0].active = false; again(s); },
    讀取失敗一次: () => { store().recordFailure(store().epoch, store().link); put(state([a], [i])); },
    正在送出: () => { useDispatchStore.setState({ attempts: { "proposal:r1:a": { phase: "sending" } as Attempt } }); useDispatchStore.setState({ attempts: {} }); },
    啟動編號不同: () => { const { data } = store(); useDispatchStore.setState({ data: { ...data!, boot_id: "b2" } }); useDispatchStore.setState({ data }); },
    連線世代變了: () => { useDispatchStore.setState((s) => ({ link: s.link + 1 })); useDispatchStore.setState((s) => ({ link: s.link - 1 })); },
    功能停用: () => again(state([a], [i], { enabled: false })),
    看過的不是這一版: () => { const { seen } = store(); useDispatchStore.setState({ seen: { ...seen, "b1:proposal:r1:a": "別版" } }); useDispatchStore.setState({ seen }); },
    背景服務斷線: () => { const { link } = store(); useAppStore.setState({ backendStatus: "suspect" }); useAppStore.setState({ backendStatus: "up" }); useDispatchStore.setState({ link }); },
    切走分頁: () => { useAppStore.setState({ activeTabId: "u" }); useAppStore.setState({ activeTabId: "t" }); },
    別的框開了: () => { useAppStore.setState({ isCovered: true }); useAppStore.setState({ isCovered: false }); },
    切換語言: async () => { await i18n.changeLanguage("en"); await i18n.changeLanguage("zh-TW"); },
    視窗大小變了: () => { window.innerWidth = 700; window.dispatchEvent(new Event("resize")); window.innerWidth = 800; },
  };
  it.each(Object.keys(cases))("%s", async (name) => {
    start([a], [i]);
    ask();
    const old = store().asking!;
    expect(isOpen()).toBe(true);
    await act(async () => { await cases[name](); });
    expect(store().asking).toBeNull();
    act(() => confirmAsk(old, { clientY: GO_Y }));
    expect(sent()).toEqual([]);
    pass(3000);
    expect(store().asking).toBeNull();
  });

  it("語言一有變更的通知就作廢，不靠別的東西剛好也在變", () => {
    start([a]);
    ask();
    act(() => { i18n.emit("languageChanged", "zh-TW"); });
    expect(store().asking).toBeNull();
  });

  it.each([false, true])("「可能處理過」從 %s 變成另一個", (was) => {
    start([], [letter("i", { maybe_processed: was })]);
    if (was) expandEarlier();
    ask("i");
    expect(isOpen()).toBe(true);
    arrive(state([], [letter("i", { maybe_processed: !was })]));
    expect(store().asking).toBeNull();
  });

  it("一直沒有新內容，超過 6 秒：自己關掉", () => {
    start([a]);
    ask();
    pass(4500);
    expect(isOpen()).toBe(true);
    pass(1000);
    expect(store().asking).toBeNull();
  });

  it("上一份過期過、新的一份仍新鮮：作廢，雖然現在又能操作了", () => {
    arrive(state([a]));
    pass(4000);
    const second = stamp();
    pass(1900);
    ask();
    expect(isOpen()).toBe(true);
    vi.setSystemTime(Date.now() + 200);      // 只動時鐘，不讓計時器先關框
    expect(isOpen()).toBe(true);
    arrive(state([a]), second);
    expect(store().canAct()).toBe(true);
    expect(store().asking).toBeNull();
  });

  it.each(["寫入「準備」", "清掉這一次"])("%s的那一刻，內容失效又恢復：不送", (when) => {
    start([a]);
    let count = 0;
    const off = useDispatchStore.subscribe((s, before) => {
      const isNow = when === "清掉這一次" ? !s.asking && before.asking : s.asking && !before.asking;
      if (!isNow || (count += 1) > 1) return;
      useAppStore.setState({ isCovered: true });
      useAppStore.setState({ isCovered: false });
    });
    ask();
    if (when === "清掉這一次") confirm();
    off();
    expect(count).toBe(1);
    expect([store().asking, sent()]).toEqual([null, []]);
    expect(said()).toContain(zh.status.outdated);      // 準備中失效也說得出原因
  });

  it("清掉的那一刻視窗才移動：不送", () => {
    start([a]);
    ask();
    let count = 0;
    const off = useDispatchStore.subscribe((s, before) => {
      if (s.asking || !before.asking) return;
      count += 1;
      window.screenX = 10;
    });
    confirm();
    off();
    expect(count).toBe(1);
    expect([store().asking, sent()]).toEqual([null, []]);
  });

  it("按確認之前視窗已經移動過：第一次判斷就拒絕，說畫面剛變動", () => {
    start([a]);
    ask();
    const old = store().asking!;
    window.screenX = 10;
    act(() => confirmAsk(old, null));      // 不經過按鈕：按鈕的事件會先觸發別的檢查
    expect(sent()).toEqual([]);
    expect(said()).toContain(zh.status.moved);
  });

  it("清掉的那一刻，看過的版本短暫變成別版又變回來：不送", () => {
    start([a]);
    ask();
    let count = 0;
    const off = useDispatchStore.subscribe((s, before) => {
      if (s.asking || !before.asking || (count += 1) > 1) return;
      const { seen } = store();
      useDispatchStore.setState({ seen: { ...seen, "b1:proposal:r1:a": "別版" } });
      useDispatchStore.setState({ seen });
    });
    confirm();
    off();
    expect(count).toBe(1);
    expect(sent()).toEqual([]);
  });
});

describe("只認這一次", () => {
  it("舊的框確認不了，也收不掉新的框", () => {
    start([item("a"), item("b")]);
    ask("a");
    const old = store().asking!;
    act(() => { useAppStore.setState({ isCovered: true }); });
    act(() => { useAppStore.setState({ isCovered: false }); });
    pass(1100);
    ask("b");
    expect(isOpen()).toBe(true);
    act(() => { confirmAsk(old, null); endAskAbout(old.items[0]); });
    expect(endAsk(old)).toBe(false);
    pass(1000);
    expect(isOpen()).toBe(true);
    confirm();
    expect(sent()).toEqual([["b"]]);
  });

  it("清掉甲的那一刻同步要開乙：甲還沒送出去，當下拒絕；之後再按才開得起來，乙有自己的監看", () => {
    start([item("a"), item("b")]);
    ask("a");
    const onRefused = vi.fn();
    const askB = () => askLaunch([item("b")], { opener: agree("b"), press: null }, { onSent: () => {}, onRefused });
    let hasAsked = false;
    const off = useDispatchStore.subscribe((s, before) => {
      if (s.asking || !before.asking || hasAsked) return;
      hasAsked = true;
      useDispatchStore.setState({ isMoving: false });
      askB();
    });
    confirm();
    off();
    expect(hasAsked).toBe(true);
    expect([sent(), onRefused.mock.calls, store().asking]).toEqual([[["a"]], [["outdated"]], null]);
    onRefused.mockClear();
    act(askB);
    expect(store().asking?.items[0].id).toBe("b");
    act(() => { useAppStore.setState({ isCovered: true }); useAppStore.setState({ isCovered: false }); });
    expect(store().asking).toBeNull();
    expect(onRefused.mock.calls).toEqual([["outdated"]]);
  });

  it("框結束之後不再排檢查", () => {
    start([item("a")]);
    pass(3000);
    const before = vi.getTimerCount();
    ask();
    act(() => { endAsk(store().asking!); });
    pass(1100);
    expect(vi.getTimerCount()).toBe(before);
  });
});

describe("手動草稿", () => {
  const openBox = async () => {
    start([item("a")], [letter("i")]);
    await openDraft();
    press($(".dispatch-draft .dispatch-btn-primary"), at(AGREE_Y));
    expect(isOpen()).toBe(true);
    expect(store().asking!.items[0].kind).toBe("manual");
  };
  it.each<[string, () => void | Promise<void>]>([
    ["設定讀不出來", () => arrive(state([item("a")], [letter("i")], { config_readable: false }))],
    ["功能停用", () => arrive(state([item("a")], [letter("i")], { enabled: false }))],
    ["草稿收掉", () => act(() => { $(".dispatch-new")!.click(); })],
    // 預覽還在 store 裡，只有卡片從畫面上收掉：靠卡片自己通知
    ["總調度專案的設定拿掉", () => {
      vi.mocked(readDispatcherProject).mockReturnValue("");
      onTestFinished(() => { vi.mocked(readDispatcherProject).mockReturnValue("/p/hub"); useAppStore.setState({ config: null }); });
      act(() => { useAppStore.setState({ config: {} as never }); });
      expect([$(".dispatch-draft"), store().manual.draft === null]).toEqual([null, false]);
    }],
    ["換成內容相同的另一份", async () => {
      vi.mocked(fetchManualDraft).mockResolvedValue({ boot_id: "b1", item: draft() });
      await act(async () => { $(".dispatch-new")!.click(); });
      await act(async () => { $(".dispatch-new")!.click(); });
      expect($(".dispatch-draft")).not.toBeNull();
    }],
    ["另一個手動的正在開", () => act(() => { useDispatchStore.setState({ attempts: { "manual::z": { item: { kind: "manual", run_id: "z", id: "z" }, phase: "sending" } as Attempt } }); })],
  ])("%s：框關掉", async (_name, change) => {
    await openBox();
    await change();
    expect([store().asking, sent()]).toEqual([null, []]);
  });

  it("提案與收件匣不受「設定讀不出來」與「另一個手動的正在開」影響", () => {
    for (const id of ["a", "i"]) {
      start([item("a")], [letter("i")]);
      ask(id);
      arrive(state([item("a")], [letter("i")], { config_readable: false }));
      act(() => { useDispatchStore.setState({ attempts: { "manual::z": { item: { kind: "manual", run_id: "z", id: "z" }, phase: "sending" } as Attempt } }); });
      expect(isOpen()).toBe(true);
      act(() => { endAsk(store().asking!); useDispatchStore.setState({ attempts: {} }); });
    }
  });
});

describe("手動：確認的那一份與兩格原文", () => {
  const edit = (brief: string) => store().editManual({ brief });
  const text = () => store().manual.text.brief;
  const startButton = () => $('.dispatch-draft [data-guard^="start:"]');
  const manualSent = () => vi.mocked(postLaunch).mock.calls.flatMap((c) => c[3]).filter((i) => i.kind === "manual");
  const askB = () => {
    const on = { onSent: vi.fn(), onRefused: vi.fn() };
    askLaunch([item("b")], { opener: document.body, press: null }, on);
    return on;
  };
  /** 開工區打開、第一句話是 A、預覽已經回來。 */
  const ready = async (brief = "A") => {
    let count = 0;
    vi.mocked(fetchManualDraft).mockClear().mockImplementation(async (_port, _lang, raw, id) => (
      { boot_id: "b1", item: manualItem(id ?? `m${(count += 1) === 1 ? "" : count}`, raw) }));
    start([item("a"), item("b")]);
    edit(brief);
    await act(async () => { $(".dispatch-new")!.click(); });
    pass(1100);
    expect(startButton()!.disabled).toBe(false);
  };
  const pressStart = () => press(startButton(), at(AGREE_Y));
  /** 現在能再開一次確認，而且那一次有人看著。 */
  const expectAskable = () => {
    let on!: ReturnType<typeof askB>;
    act(() => { on = askB(); });
    expect(store().asking?.items[0].id).toBe("b");
    act(() => { useAppStore.setState({ isCovered: true }); useAppStore.setState({ isCovered: false }); });
    expect([store().asking, store().confirming, on.onRefused.mock.calls]).toEqual([null, null, [["outdated"]]]);
  };
  const once = (isNow: (s: ReturnType<typeof store>, before: ReturnType<typeof store>) => boolean, act: () => void) => {
    const seen = { count: 0, off: () => {} };
    seen.off = useDispatchStore.subscribe((s, before) => { if (seen.count === 0 && isNow(s, before)) { seen.count += 1; act(); } });
    return seen;
  };

  describe("開框之前", () => {
    it("開得成時，標題列的提示和開框同一次寫入：中間沒有別人插得進來的空檔", async () => {
      await ready();
      act(() => { useDispatchStore.setState({ headNote: { text: "changed", at: now() } }); });
      const seen: boolean[] = [];
      const off = useDispatchStore.subscribe((s, before) => { if (!s.headNote && before.headNote) seen.push(s.asking !== null && s.confirming === s.asking); });
      pressStart();
      off();
      expect(seen).toEqual([true]);
    });

    it.each(["清掉提示時", "說沒開成時"])("開不成，%s有人開了乙：甲到此為止，只有乙一個", async (when) => {
      await ready();
      act(() => { useDispatchStore.setState({ headNote: { text: "changed", at: now() } }); });
      act(() => { useDispatchStore.setState({ isMoving: false }); });
      const watcher = once((s, before) => when === "清掉提示時" && !s.headNote && before.headNote !== null, askB);
      const onRefused = vi.fn(() => { if (when === "說沒開成時") askB(); });
      act(() => askLaunch([manualItem("m", "A")], { opener: document.body, press: null }, { onSent: () => {}, onRefused }));      // 不是眼前那一份
      watcher.off();
      expect(onRefused.mock.calls).toEqual([["outdated"]]);
      expect([store().asking?.items[0].id, store().confirming === store().asking]).toEqual(["b", true]);
      confirm();
      expect(sent()).toEqual([["b"]]);
    });

    it("改了又改回來：直接可以開始，不必再要一份", async () => {
      await ready();
      act(() => { edit("B"); });
      expect(startButton()).toBeNull();                          // 換成「更新內容」
      expect($(".dispatch-draft")!.textContent).toContain(zh.new.edited);
      act(() => { edit("A"); });
      expect(startButton()!.disabled).toBe(false);
      pressStart();
      confirm();
      expect(manualSent().map((i) => i.brief)).toEqual(["A"]);
      expect(fetchManualDraft).toHaveBeenCalledTimes(1);
    });
  });

  describe("從開框到送出之間", () => {
    type Moment = "開框寫入" | "準備完成" | "確認時收框";
    const isAt: Record<Moment, Parameters<typeof once>[0]> = {
      開框寫入: (s, before) => s.asking !== null && before.asking === null,
      準備完成: (s, before) => s.isAskReady && !before.isAskReady,
      確認時收框: (s, before) => s.asking === null && before.asking !== null,
    };
    const changes: Record<string, () => void> = {
      改字: () => { edit("B"); },
      改了又改回: () => { edit("B"); edit("A"); },
      清空: () => { edit(""); },
      換成內容相同的另一份: () => { const { draft: d } = store().manual; store().setManualDraft({ ...d!, item: { ...d!.item } }, false); },
      預覽收掉又放回來: () => { const { draft: d } = store().manual; store().setManualDraft(null, false); store().setManualDraft(d, false); },
      開始更新又停: () => { const { draft: d } = store().manual; store().setManualDraft(d, true); store().setManualDraft(d, false); },
    };
    const cases = (Object.keys(isAt) as Moment[]).flatMap((when) => Object.keys(changes).map((what) => [when, what] as const));

    it.each(cases)("%s的那一刻%s：這一次送不出去，之後還能再開", async (when, what) => {
      await ready();
      const watcher = once(isAt[when], changes[what]);
      pressStart();
      const old = store().asking;
      if (old) confirm();
      watcher.off();
      expect(watcher.count).toBe(1);
      if (old) act(() => confirmAsk(old, null));
      expect([sent(), store().asking, store().confirming, store().attempts]).toEqual([[], null, null, {}]);
      expectAskable();
    });

    it.each(Object.keys(changes))("框開著時%s：框收掉，舊的確認按了也沒用", async (what) => {
      await ready();
      pressStart();
      const old = store().asking!;
      act(changes[what]);
      expect([store().asking, store().confirming]).toEqual([null, null]);
      act(() => confirmAsk(old, null));
      expect(sent()).toEqual([]);
      expectAskable();
    });

    it.each(Object.keys(isAt) as Moment[])("%s的那一刻要開乙：乙被拒絕，甲照常送出自己那一份", async (when) => {
      await ready();
      let on: ReturnType<typeof askB> | null = null;
      const watcher = once(isAt[when], () => { on = askB(); });
      pressStart();
      confirm();
      watcher.off();
      expect(on!.onRefused.mock.calls).toEqual([["outdated"]]);
      expect(on!.onSent).not.toHaveBeenCalled();
      expect(manualSent().map((i) => [i.id, i.brief])).toEqual([["m", "A"]]);
    });

    it("監看漏看 B：更早的訂閱者收到 B 就改回 A，舊確認仍然作廢", async () => {
      let isArmed = false;
      const offEarly = useDispatchStore.subscribe((s) => { if (isArmed && s.manual.text.brief === "B") { isArmed = false; edit("A"); } });      // 比監看早登記
      await ready();
      pressStart();
      const old = store().asking!;
      expect(old).not.toBeNull();
      const seenByLater: string[] = [];
      const offLate = useDispatchStore.subscribe((s) => { seenByLater.push(s.manual.text.brief); });      // 比監看晚登記，看到的和它一樣
      isArmed = true;
      act(() => { edit("B"); });
      offEarly();
      offLate();
      expect(seenByLater.length).toBeGreaterThan(0);
      expect(seenByLater).not.toContain("B");                    // 前提：監看真的漏看了
      expect(text()).toBe("A");
      expect([store().asking, store().confirming]).toEqual([null, null]);
      act(() => confirmAsk(old, null));
      expect(sent()).toEqual([]);
    });

    it.each([["換掉", false], ["開始更新", true]])("監看漏看預覽%s過：更早的訂閱者馬上放回原本那一份，舊確認仍然作廢", async (_name, isUpdating) => {
      let original: ReturnType<typeof store>["manual"]["draft"] = null;
      const offEarly = useDispatchStore.subscribe((s) => {
        if (original === null || (s.manual.draft === original && !s.manual.isUpdating)) return;
        const back = original;
        original = null;
        store().setManualDraft(back, false);
      });
      await ready();
      pressStart();
      const old = store().asking!;
      const { draft: shown } = store().manual;
      original = shown;
      const seenByLater: boolean[] = [];
      const offLate = useDispatchStore.subscribe((s) => { seenByLater.push(s.manual.draft === shown && !s.manual.isUpdating); });
      act(() => { store().setManualDraft(isUpdating ? shown : null, isUpdating); });
      offEarly();
      offLate();
      expect([seenByLater.length > 0, seenByLater.every(Boolean)]).toEqual([true, true]);      // 前提：監看真的漏看了
      expect([store().asking, store().confirming]).toEqual([null, null]);
      act(() => confirmAsk(old, null));
      expect(sent()).toEqual([]);
    });

    it("收框的那一刻，監看漏看 B：最後一次判斷也擋得下來", async () => {
      let isArmed = false;
      const offEarly = useDispatchStore.subscribe((s, before) => {
        if (s.manual.text.brief === "B") edit("A");
        else if (isArmed && s.asking === null && before.asking !== null) { isArmed = false; edit("B"); }
      });
      await ready();
      pressStart();
      isArmed = true;
      confirm();
      offEarly();
      expect([isArmed, text(), sent(), store().confirming]).toEqual([false, "A", [], null]);
    });

    it("提案與收件匣的確認：改第一句話、換預覽都不影響", async () => {
      for (const id of ["a", "i"]) {
        cleanup();
        useDispatchStore.setState(useDispatchStore.getInitialState(), true);
        vi.mocked(postLaunch).mockClear();
        render(<><Dispatch isActive /><LaunchConfirm /></>);
        start([item("a")], [letter("i")]);
        ask(id);
        act(() => { for (const change of Object.values({ ...changes, 換成內容相同的另一份: () => store().setManualDraft(null, true) })) change(); });
        expect(isOpen()).toBe(true);
        confirm();
        expect(sent()).toEqual([[id]]);
      }
    });
  });

  describe("成立的那一刻", () => {
    const isCommitted: Parameters<typeof once>[0] = (s, before) => Object.keys(s.attempts).length > 0 && Object.keys(before.attempts).length === 0;

    it("寫入時已經鎖住：原文改不動，預覽與連線怎麼換都改不了送出的那一份；收框與成立同一次寫入", async () => {
      await ready("看 @x");
      pressStart();
      const { items: [asked] } = store().asking!;
      const answers: unknown[] = [];
      const watcher = once(isCommitted, () => {
        answers.push(store().confirming, edit("B"), store().editManual({ name: "新名字" }), store().clearUsedBrief());
        store().setManualDraft({ item: manualItem("other", "C"), lang: "zh-TW", bootId: "b1", sentBrief: "C" }, false);
        useAppStore.setState({ port: 2 });
        store().resetForSidecar();
      });
      confirm();
      watcher.off();
      expect(answers).toEqual([null, false, false, false]);
      expect(store().manual.text).toEqual({ name: "", brief: "看 @x" });
      expect(vi.mocked(postLaunch).mock.calls).toEqual([[1, "b1", "zh-TW", [{
        kind: "manual", run_id: asked.run_id, id: asked.id, fingerprint: asked.fingerprint, attempt_id: expect.any(String), name: "", brief: "看 ＠x" }]]]);
      useAppStore.setState({ port: 1 });
    });

    it("鎖住期間：不去要新的預覽，也開不了另一個手動的", async () => {
      await ready();
      pressStart();
      confirm();
      vi.mocked(fetchManualDraft).mockClear();
      await act(async () => { await requestManualDraft(); });
      expect(fetchManualDraft).not.toHaveBeenCalled();
      const onRefused = vi.fn();
      act(() => askLaunch([store().manual.draft!.item], { opener: document.body, press: null }, { onSent: () => {}, onRefused }));
      expect(onRefused.mock.calls).toEqual([["outdated"]]);
      expect(manualSent()).toHaveLength(1);
      expectAskable();
    });
  });

  describe("沒有送出去的那一次要收乾淨", () => {
    const ends: Record<string, () => void> = {
      取消: () => press($(".launch-cancel"), at(GO_Y)),
      作廢: () => act(() => { edit("B"); }),
      最後一次判斷不通過: () => {
        const watcher = once((s, before) => !s.asking && before.asking !== null, () => { window.screenX = 50; });
        confirm();
        watcher.off();
        window.screenX = 0;
      },
      組請求時出錯: () => {
        const spy = vi.spyOn(crypto, "randomUUID").mockImplementation(() => { throw new Error("壞了"); });
        expect(() => act(() => confirmAsk(store().asking!, null))).toThrow("壞了");
        spy.mockRestore();
      },
      收框時有訂閱者出錯: () => {
        const watcher = once((s, before) => !s.asking && before.asking !== null, () => { throw new Error("壞了"); });
        expect(() => act(() => confirmAsk(store().asking!, null))).toThrow("壞了");
        watcher.off();
      },
    };
    it.each(Object.keys(ends).flatMap((how) => ["手動", "提案"].map((kind) => [kind, how])))("%s，%s：監看停掉，之後的確認照常", async (kind, how) => {
      if (kind === "提案" && how === "作廢") return;      // 改第一句話不影響提案，上面有自己的一條
      await ready();
      pass(3000);
      const before = vi.getTimerCount();
      if (kind === "手動") pressStart();
      else ask("a");
      const old = store().asking!;
      expect(vi.getTimerCount()).toBeGreaterThan(before);
      ends[how]();
      pass(1100);
      expect([store().asking, store().confirming, sent(), vi.getTimerCount()]).toEqual([null, null, [], before]);
      act(() => confirmAsk(old, null));
      expect(sent()).toEqual([]);
      arrive(state([item("a"), item("b")]));      // 上面等太久，內容太舊了
      expectAskable();
    });

    it("舊的那一次晚到的動作，收不掉新的", async () => {
      await ready();
      pressStart();
      const old = store().asking!;
      press($(".launch-cancel"), at(GO_Y));
      act(() => { askB(); });
      act(() => { confirmAsk(old, null); expect(endAsk(old)).toBe(false); endAskAbout(old.items[0]); });
      expect([store().asking?.items[0].id, store().confirming === store().asking]).toEqual(["b", true]);
    });
  });

  describe("有結果的那一刻", () => {
    const answer = (over: object) => vi.mocked(postLaunch).mockImplementation(async (_p, _b, _l, items) => ({ boot_id: "b1", results: items.map((i) => (
      { attempt_id: i.attempt_id, outcome: "created", code: null, role: "dispatcher", run_id: "r9", ws: null, session_id: "s9", title: "", project_path: "", account: "", ...over })) }) as never);
    const isDone: Parameters<typeof once>[0] = (s, before) => Object.keys(s.attempts).length === 0 && Object.keys(before.attempts).length > 0;
    const launch = async () => { pressStart(); await act(async () => { fireEvent.click($(".launch-go")!, at(GO_Y)); }); };

    it("開成：解鎖、記下用過的、拿掉預覽是同一次寫入；通知途中改的新字不受影響", async () => {
      await ready();
      answer({});
      const seen: unknown[] = [];
      const watcher = once(isDone, () => { seen.push(store().manual.launchedBrief, store().manual.draft, edit("新的")); });
      await launch();
      watcher.off();
      expect(seen).toEqual(["A", null, true]);
      expect([text(), store().manual.launchedBrief]).toEqual(["新的", "A"]);
    });

    it("沒開成：用過的那一段不變，原文還在", async () => {
      await ready();
      answer({ outcome: "failed", code: "start_lost", session_id: null });
      await launch();
      expect([text(), store().manual.launchedBrief, store().manual.draft]).toEqual(["A", null, null]);
    });

    it("只有空白的第一句話不算用過：整理過是空的，就不記", async () => {
      await ready("用過的");
      answer({});
      await launch();
      expect(store().manual.launchedBrief).toBe("用過的");
      act(() => { edit(" \n "); });
      await act(async () => { $(".dispatch-new")!.click(); });
      pass(1100);
      await launch();
      expect(manualSent().map((i) => i.brief)).toEqual(["用過的", ""]);
      expect([text(), store().manual.launchedBrief]).toEqual([" \n ", null]);
    });
  });
});

describe("看過哪一版", () => {
  const old = (fingerprint: string) => letter("i", { maybe_processed: true, fingerprint });
  const seen = () => store().seen["b1:inbox::i"];
  /** 較早的請求，看過 A 版、現在是 B 版。 */
  const renew = () => {
    start([], [old("A")]);
    expandEarlier();
    arrive(state([], [old("B")]));
    pass(1100);
    expect(seen()).toBe("A");
  };

  it("較早的請求：框成立才記，框上提醒內容更新過；取消之後仍算看過", () => {
    renew();
    ask("i");
    expect(isOpen()).toBe(true);
    expect($(".launch-overlay")!.textContent).toContain(zh.confirm.renewed);
    expect(seen()).toBe("B");
    press($(".launch-cancel"), at(GO_Y));
    expect(seen()).toBe("B");
    pass(1100);
    ask("i");
    expect($(".launch-overlay")!.textContent).not.toContain(zh.confirm.renewed);
  });

  it.each<[string, () => void]>([
    ["視窗太小", () => { layout.head.width = 300; }],
    ["畫出來按鈕不在那裡", () => { layout.go.left = 40; }],
    ["件數被切掉", () => { layout.isTitleCut = true; }],
    ["捲動區太高", () => { layout.scrollTop = 80; }],
    ["別的框開著", () => { useAppStore.setState({ isCovered: true }); }],
    ["位置剛變過", () => { useDispatchStore.setState({ isMoving: true }); }],
    ["準備時失效", () => { const off = useDispatchStore.subscribe((s) => { if (s.asking) { off(); store().endRunLocally("x"); useAppStore.setState({ isCovered: true }); } }); }],
  ])("較早的請求，%s：不開框，也不記成看過", (_name, spoil) => {
    renew();
    act(spoil);
    act(() => handler(agree("i"), "onClick")({ currentTarget: agree("i"), ...at(AGREE_Y) }));
    expect(store().asking).toBeNull();
    expect(seen()).toBe("A");
  });

  it("提案、收件匣目前的請求換了版還沒看過：直接呼叫也開不了", () => {
    start([item("a")], [letter("i")]);
    const next = [item("a", { fingerprint: "x" }), letter("i", { fingerprint: "x" })];
    arrive(state([next[0]], [next[1]]));
    pass(1100);
    for (const one of next) {
      expect(agree(one.id).disabled).toBe(true);
      const onRefused = vi.fn();
      act(() => askLaunch([one], { opener: agree(one.id), press: null }, { onSent: () => {}, onRefused }));
      expect(onRefused.mock.calls).toEqual([["outdated"]]);
      expect(store().asking).toBeNull();
    }
  });
});

describe("畫面剛動過的 1 秒內", () => {
  const move = () => act(() => { useDispatchStore.setState({ isMoving: true }); });

  it.each(["提案", "批次", "收件匣", "較早的請求", "開始"])("%s：不停用，打開的框寫的是按下去的那一張", async (name) => {
    const { show, button, ids, says } = PATHS[name];
    await show();
    await settle();
    move();
    expect(button().disabled).toBe(false);
    press(button(), at(AGREE_Y));
    expect(isOpen()).toBe(true);
    for (const word of says) expect($(".launch-overlay")!.textContent).toContain(word);
    confirm();
    expect(sent()).toEqual([ids]);
  });

  it("會改寫紀錄的照舊停用：勾選、「看過了」、換過版的較早請求；後兩種旁邊有說明", () => {
    start([item("a"), item("b")], [letter("i", { maybe_processed: true })]);
    expandEarlier();
    arrive(state([item("a", { fingerprint: "x" }), item("b")], [letter("i", { maybe_processed: true, fingerprint: "x" })]));
    pass(1100);
    const seen = () => card("a").querySelector<HTMLButtonElement>(".dispatch-renewed button")!;
    const writers = () => [checkbox("b").disabled, seen().disabled, agree("i").disabled];
    expect(writers()).toEqual([false, false, false]);
    move();
    expect(writers()).toEqual([true, true, true]);
    const notes = [...document.querySelectorAll(".dispatch-moved.is-on")];
    expect(notes.map((el) => el.closest("article")!.getAttribute("aria-label"))).toEqual(["標題 i", "標題 a"]);
    act(() => handler(seen(), "onClick")({}));
    expect(store().seen["b1:proposal:r1:a"]).toBe("f-a");
  });
});

describe("批次與勾選", () => {
  const three = [item("a"), item("b"), item("c")];
  const batch = () => $(".dispatch-batch .dispatch-btn-primary");
  const pickAll = () => { start(three); for (const { id } of three) { act(() => checkbox(id).click()); pass(1100); } };
  const checked = () => three.map(({ id }) => checkbox(id).checked);

  it("勾第一張後 1 秒內再按同一顆：不會取消；接著勾第二張、取消後再勾都可以", async () => {
    vi.restoreAllMocks();
    fakeLayout();
    start(three);
    await settle();
    await act(async () => checkbox("a").click());      // 「同意勾選的」這時才出現
    expect(checkbox("a").disabled).toBe(true);
    act(() => checkbox("a").click());
    act(() => handler(checkbox("a"), "onChange")({}));      // 停用擋不住的，處理函式自己擋
    expect(checked()).toEqual([true, false, false]);
    pass(1100);
    await act(async () => checkbox("b").click());
    expect(checkbox("b").disabled).toBe(false);
    await act(async () => checkbox("b").click());
    await act(async () => checkbox("b").click());
    expect(checked()).toEqual([true, true, false]);
  });

  it.each(["a", "b", "c"])("%s 換了版：整批作廢，還有效的勾選留著", (bad) => {
    pickAll();
    press(batch(), at(AGREE_Y));
    expect(isOpen()).toBe(true);
    arrive(state(three.map((one) => (one.id === bad ? { ...one, fingerprint: "x" } : one))));
    expect([store().asking, sent()]).toEqual([null, []]);
    expect(checked()).toEqual(three.map(({ id }) => id !== bad));
  });

  it("送出前逐張檢查，到第二張才不能開：整批不送，也沒有留下「正在開工」", () => {
    pickAll();
    press(batch(), at(AGREE_Y));
    const current = store().asking!;
    const { stop } = current;
    let checked = 0;
    current.stop = () => {                 // 最後一次判斷之後才停止監看，從這裡開始變就只剩送出前的逐張檢查
      stop();
      useDispatchStore.setState({ isRunOperable: () => (checked += 1) === 1 });
    };
    confirm();
    expect(checked).toBeGreaterThan(1);      // 真的走到第二張
    expect(sent()).toEqual([]);
    expect(store().attempts).toEqual({});
  });

  it("送出後同一刻就有答案：勾選也清空", () => {
    pickAll();
    press(batch(), at(AGREE_Y));
    const off = useDispatchStore.subscribe((s, before) => {
      if (Object.keys(before.attempts).length > 0 || Object.keys(s.attempts).length === 0) return;
      off();
      useDispatchStore.setState({ attempts: {} });      // 畫面還沒重畫，看不到「正在送」
    });
    confirm();
    expect(sent()).toEqual([["a", "b", "c"]]);
    expect(checked()).toEqual([false, false, false]);
  });

  it("取消：勾選留著；送出：全部清空，被拒也一樣", async () => {
    pickAll();
    press(batch(), at(AGREE_Y));
    press($(".launch-cancel"), at(GO_Y));
    expect(checked()).toEqual([true, true, true]);
    pass(1100);
    vi.mocked(postLaunch).mockImplementation(async (_port, _boot, _lang, items) => ({ boot_id: "b1", results: items.map((i) => (
      { attempt_id: i.attempt_id, outcome: "rejected", code: "run_quota", role: "worker", run_id: null, ws: null, session_id: null, title: "", project_path: "", account: "" })) }) as never);
    press(batch(), at(AGREE_Y));
    confirm();
    await act(async () => {});
    expect(sent()).toEqual([["a", "b", "c"]]);
    expect(checked()).toEqual([false, false, false]);
  });
});

describe("正常情況不會自己關", () => {
  it("輪詢十次共 20 秒、沒選的卡片增減換版換順序、無關的工作更新：框還在，仍可確認", () => {
    start([item("a"), item("b")]);
    ask();
    for (let n = 0; n < 10; n++) {
      pass(2000);
      const s = state(n % 2 ? [item("c"), item("a")] : [item("b", { fingerprint: `b${n}` }), item("a")], n % 3 ? [letter("i")] : []);
      s.runs[0].workers = n % 2 ? [{ session_id: "w", title: "別的", ws: "w9", project_path: "/p", account: "work" }] : [];
      arrive(s);
      expect(isOpen()).toBe(true);
    }
    confirm();
    expect(sent()).toEqual([["a"]]);
  });
});

describe("別的框開著", () => {
  it("五種控制項都停用；繞過停用直接呼叫，也不開框、不改任何紀錄", async () => {
    start([item("a"), item("b")]);
    act(() => checkbox("b").click());
    pass(1100);
    await openDraft();
    arrive(state([item("a", { fingerprint: "x" }), item("b"), item("c")]));
    pass(1100);
    const controls = {
      同意: agree("c"), 同意勾選的: $(".dispatch-batch .dispatch-btn-primary")!, 開始: $(".dispatch-draft .dispatch-btn-primary")!,
      看過了: card("a").querySelector<HTMLButtonElement>(".dispatch-renewed button")!, 勾選: checkbox("c"),
    };
    expect(Object.values(controls).map((el) => el.disabled)).toEqual([false, false, false, false, false]);
    act(() => { useAppStore.setState({ isCovered: true }); });
    expect(Object.entries(controls).filter(([, el]) => !el.disabled)).toEqual([]);
    const { seen } = store();
    for (const el of Object.values(controls)) {
      act(() => handler(el, el instanceof HTMLInputElement ? "onChange" : "onClick")({ currentTarget: el, ...at(AGREE_Y) }));
    }
    expect(store().asking).toBeNull();
    expect(store().seen).toEqual(seen);
    expect(checkbox("c").checked).toBe(false);
  });
});

describe("認得出是哪一張", () => {
  const texts = (ids: string[]) => ids.map((_, n) => {
    press(document.querySelectorAll("article .dispatch-actions .dispatch-btn-primary")[n], at(AGREE_Y));
    const text = $(".launch-list")!.textContent!;
    act(() => { endAsk(store().asking!); });
    pass(1100);
    return text;
  });
  it("標題、工作編號都相同的提案：請求編號不同，框上與卡片上都看得到", () => {
    start([item("x1", { title: "同名" }), item("x2", { title: "同名" })]);
    const [one, two] = texts(["x1", "x2"]);
    expect(one).toContain("x1");
    expect(two).toContain("x2");
    expect([...document.querySelectorAll(".dispatch-card")].map((el) => /x\d/.exec(el.querySelector("dl")!.textContent!)?.[0])).toEqual(["x1", "x2"]);
  });

  it("標題相同的收件匣請求；路徑只差連續空白的提案", () => {
    start([], [letter("y1", { title: "同名" }), letter("y2", { title: "同名" })]);
    expect(new Set(texts(["y1", "y2"])).size).toBe(2);
    const path = (p: string) => ({ title: "同名", snapshot: { ...item("z").snapshot!, project_path: p } });
    start([item("z1", path("/p/a b")), item("z2", path("/p/a  b"))]);
    const [one, two] = texts(["z1", "z2"]);
    expect([one.includes("/p/a b"), two.includes("/p/a  b")]).toEqual([true, true]);
  });
});

describe("鍵盤", () => {
  const key = (el: EventTarget, init: KeyboardEventInit, type = "keydown") => {
    const e = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
    act(() => { el.dispatchEvent(e); });
    return e;
  };
  beforeEach(() => { start([item("a")]); ask(); });

  it.each(["Enter", " "])("按住「%s」不放造成的重複，在兩顆按鈕上都不算；單按照舊", (k) => {
    for (const button of [".launch-cancel", ".launch-go"]) {
      expect(key($(button)!, { key: k, repeat: true }).defaultPrevented).toBe(true);
      expect(key($(button)!, { key: k }).defaultPrevented).toBe(false);
    }
  });

  it("Esc 關框，按住不放的也算；輸入法的 Esc 不算", () => {
    key(window, { key: "Escape", isComposing: true });
    expect(isOpen()).toBe(true);
    key(window, { key: "Escape", keyCode: 229 } as KeyboardEventInit);
    expect(isOpen()).toBe(true);
    act(() => { window.dispatchEvent(new CompositionEvent("compositionend")); });
    key(window, { key: "Escape" });                 // 結束組字的那一下
    expect(isOpen()).toBe(true);
    key(window, { key: "Escape", repeat: true });
    expect(store().asking).toBeNull();
    expect(sent()).toEqual([]);
  });

  it("清單可以取得焦點", () => {
    expect($<HTMLElement>(".launch-list")!.tabIndex).toBe(0);
  });

  it("關掉後焦點回到按下去的那一顆；停用了就不回", () => {
    act(() => { endAsk(store().asking!); });
    pass(1100);
    ask();
    useDispatchStore.setState({ isMoving: false });
    key(window, { key: "Escape" });
    expect(document.activeElement).toBe(agree("a"));
    pass(1100);
    ask();
    act(() => { useAppStore.setState({ isCovered: true }); });
    expect(store().asking).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });
});

describe("會打開框的按鈕也不吃重複按鍵", () => {
  it.each(EACH_PATH)("%s：按住 Enter 或空白鍵的重複不算，單按照舊", async (name) => {
    await PATHS[name].show();
    await settle();
    for (const key of ["Enter", " "]) {
      const [held, single] = [true, false].map((repeat) => {
        const e = new KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true });
        act(() => { PATHS[name].button().dispatchEvent(e); });
        return e.defaultPrevented;
      });
      expect([held, single]).toEqual([true, false]);
    }
  });
});

describe("沒開成的說明", () => {
  it("視窗太小：讀到新內容還在；視窗大小變了、或卡片換版就收掉", () => {
    start([item("a")]);
    layout.head.width = 300;
    ask();
    expect(said()).toContain(zh.status.narrow);
    arrive(state([item("a")]));
    expect(said()).toContain(zh.status.narrow);
    act(() => { window.dispatchEvent(new Event("resize")); });
    expect(said()).not.toContain(zh.status.narrow);
    ask();
    expect(said()).toContain(zh.status.narrow);
    arrive(state([item("a", { fingerprint: "x" })]));
    expect(said()).not.toContain(zh.status.narrow);
    arrive(state([item("a")]));      // 換回原本那一版：舊的說明不能又冒出來
    expect(said()).not.toContain(zh.status.narrow);
  });

  it("批次的說明跟著勾選的內容：多勾一張就收掉，取消那一張也不會又冒出來", () => {
    start([item("a"), item("b")]);
    act(() => checkbox("a").click());
    pass(1100);
    layout.head.width = 300;
    press($(".dispatch-batch .dispatch-btn-primary"), at(AGREE_Y));
    expect(said()).toContain(zh.status.narrow);
    act(() => checkbox("b").click());
    expect(said()).not.toContain(zh.status.narrow);
    pass(1100);
    act(() => checkbox("b").click());
    expect(checkbox("b").checked).toBe(false);
    expect(said()).not.toContain(zh.status.narrow);
  });

  it("畫面剛變動：讀到新的就收掉", () => {
    start([item("a")]);
    ask("a", at(80));
    expect(said()).toContain(zh.status.moved);
    arrive(state([item("a")]));
    expect(said()).not.toContain(zh.status.moved);
  });
});

describe("框開著時請求變了、卡片自己說不出來：由面板的標題列說一次", () => {
  const LOST = zh.status.changed;
  const pair = [item("a"), item("b")];
  const times = () => said().split(LOST).length - 1;
  const pickBoth = () => {
    start(pair);
    for (const { id } of pair) { act(() => checkbox(id).click()); pass(1100); }
    press($(".dispatch-batch .dispatch-btn-primary"), at(AGREE_Y));
  };
  /** 甲的框開著時，甲消失了。 */
  const lose = () => { start(pair); ask(); arrive(state([pair[1]])); };

  it.each<[string, () => void, DispatchState]>([
    ["單張消失", () => { start(pair); ask(); }, state([pair[1]])],
    ["批次裡一張消失", pickBoth, state([pair[1]])],
    ["批次裡一張換版", pickBoth, state([{ ...pair[0], fingerprint: "x" }, pair[1]])],
    ["收件匣的請求移到「較早的」", () => { start([], [letter("a")]); ask(); }, state([], [letter("a", { maybe_processed: true })])],
  ])("%s", (_name, open, changed) => {
    open();
    expect(isOpen()).toBe(true);
    expect(times()).toBe(0);
    arrive(changed);
    expect([store().asking, sent()]).toEqual([null, []]);
    expect($(".dispatch-head")!.textContent).toContain(LOST);
    arrive(changed);                       // 讀到新內容還在：2 秒就收掉的話來不及看
    expect(times()).toBe(1);
  });

  it("留 10 秒：差 1 毫秒還在，到了就收掉", () => {
    lose();
    pass(9999);
    expect(times()).toBe(1);
    pass(1);
    expect(times()).toBe(0);
  });

  it("說明在的時候，標題列裡仍然沒有任何可以按或走得進去的東西", () => {
    lose();
    const inside = [...$<HTMLElement>(".dispatch-head")!.querySelectorAll<HTMLElement>("*")];
    expect(inside.length).toBeGreaterThan(2);
    expect(inside.filter((el) => el.tabIndex >= 0 || el.matches("button, a, input, summary, [role]"))).toEqual([]);
    for (const el of inside) expect(Object.keys(el).some((k) => k.startsWith("__reactProps$") && "onClick" in (el as unknown as Record<string, object>)[k])).toBe(false);
  });

  it("寫入「準備」的那一刻請求消失：也說", () => {
    start(pair);
    const off = useDispatchStore.subscribe((s, before) => {
      if (!s.asking || before.asking) return;
      off();
      put(state([pair[1]]));
    });
    ask();
    expect(store().asking).toBeNull();
    expect(times()).toBe(1);
  });

  it("視窗移動和請求消失同時被看見：原因是「畫面剛變動」，但卡片不見了，一樣由標題列說", () => {
    start(pair);
    ask();
    expect(isOpen()).toBe(true);
    window.screenX = 10;                   // 還沒輪到逐個畫面的檢查，內容先到
    arrive(state([pair[1]]));
    expect([store().asking, sent()]).toEqual([null, []]);
    expect(times()).toBe(1);
  });

  it("再按一次「同意」就收掉", () => {
    lose();
    expect(times()).toBe(1);
    pass(1100);
    ask("b");
    expect(isOpen()).toBe(true);
    expect(times()).toBe(0);
  });

  it("面板關掉再開：只說剩下的時間，過了就不再說", () => {
    const reopen = (closedFor: number) => {
      cleanup();
      pass(closedFor);
      render(<><Dispatch isActive /><LaunchConfirm /></>);
    };
    lose();
    pass(2000);
    reopen(3000);
    expect(times()).toBe(1);
    pass(4999);
    expect(times()).toBe(1);
    pass(1);
    expect(times()).toBe(0);
    pass(1100);
    lose();
    pass(2000);
    reopen(60_000);
    expect(times()).toBe(0);
  });

  it("背景服務換過：上一次啟動的說明不留著", () => {
    lose();
    act(() => { store().resetForSidecar(); });
    arrive(state([pair[1]], [], { boot_id: "b2" }));
    expect(times()).toBe(0);
  });

  it("卡片自己說得出來的不重複說：單張換版、別的框開過、視窗移動、讀取失敗、取消", () => {
    const cases: [() => void, string | null][] = [
      [() => arrive(state([item("a", { fingerprint: "x" }), pair[1]])), zh.card.renewed],
      [() => act(() => { useAppStore.setState({ isCovered: true }); useAppStore.setState({ isCovered: false }); }), zh.status.outdated],
      [() => { window.screenX += 10; pass(20); }, zh.status.moved],
      [() => act(() => { store().recordFailure(store().epoch, store().link); }), zh.status.outdated],
      [() => press($(".launch-cancel"), at(GO_Y)), null],
    ];
    for (const [end, says] of cases) {
      useDispatchStore.setState({ seen: {} });
      start(pair);
      ask();
      expect(isOpen()).toBe(true);
      end();
      expect(store().asking).toBeNull();
      expect(times()).toBe(0);
      if (says !== null) expect(said()).toContain(says);
      pass(1100);
    }
  });
});

describe("新的總調度開好了：分頁在背景開，畫面留在調度面板，由標題列說", () => {
  const OPENED = zh.status.opened;
  const head = () => $(".dispatch-head")!.textContent!;
  const newTabs = () => useAppStore.getState().tabs.filter((t) => t.dispatch).map((t) => t.sessionId);
  let others: DispatchState["runs"];
  /** 先前同意的那一個開好了，接著讀到含它的狀態。`n` 是第幾個，`items` 是那份狀態裡的提案。 */
  const open = (role: "dispatcher" | "worker" = "dispatcher", over: Partial<DispatchState["runs"][number]> = {}, { n = 2, items = [item("a"), item("b")] } = {}) => {
    const s = state(items);
    others.push({ ...s.runs[0], run_id: `r${n}`, proposals: folder([]), dispatcher: { ...s.runs[0].dispatcher, session_id: `d${n}` },
      workers: [{ ws: `w${n}`, session_id: `s${n}`, title: "工作", project_path: "/p/app", account: "work" }], ...over });
    act(() => { useDispatchStore.setState({ arrivals: [{ bootId: "b1", runId: `r${n}`, sessionId: `${role === "dispatcher" ? "d" : "s"}${n}`, role,
      ws: role === "dispatcher" ? null : `w${n}`, launchedAt: now(), link: store().link, afterSeq: seq }] }); });
    arrive({ ...s, runs: [s.runs[0], ...others] });
  };
  let hook: { unmount: () => void };
  beforeEach(() => { others = []; hook = renderHook(() => useDispatchLaunches()); start([item("a"), item("b")]); });

  it("多一個分頁，目前的分頁、焦點、看著的那一輪都不變；標題列說開好了，留 10 秒", () => {
    agree("b").focus();
    open();
    expect(newTabs()).toEqual(["d2"]);
    expect(useAppStore.getState().activeTabId).toBe("t");
    expect(document.activeElement).toBe(agree("b"));
    expect([...document.querySelectorAll(".dispatch-run")].map((b) => b.getAttribute("aria-pressed"))).toEqual(["true", "false"]);
    expect(head()).toContain(OPENED);
    pass(9999);
    expect(head()).toContain(OPENED);
    pass(1);
    expect(head()).not.toContain(OPENED);
  });

  it("另一張的確認框開著：不會關掉，照樣確認得了", () => {
    ask();
    open();
    expect([newTabs(), isOpen()]).toEqual([["d2"], true]);
    pass(1100);
    confirm();
    expect(sent()).toEqual([["a"]]);
  });

  it("不推動任何按鈕，也不是可以按的東西", () => {
    open();
    const note = $(".dispatch-head-note")!;
    expect([note.tagName, note.tabIndex, note.closest(".dispatch-root")]).toEqual(["P", -1, null]);
  });

  it("工作分頁不說：它開在哪裡，卡片與清單都寫著", () => {
    open("worker");
    expect(newTabs()).toEqual(["s2"]);
    expect(useAppStore.getState().activeTabId).toBe("t");
    expect(head()).not.toContain(OPENED);
  });

  it("工作分頁開好了，不蓋掉還在說的「這次沒有開工」", () => {
    ask();
    arrive(state([item("b")]));
    open("worker", {}, { items: [item("b")] });
    expect(newTabs()).toEqual(["s2"]);
    expect(head()).toContain(zh.status.changed);
  });

  it("沒有掛上分頁就不說：那一輪已經結束", () => {
    open("dispatcher", { active: false, ended_reason: "closed" });
    expect(newTabs()).toEqual([]);
    expect(head()).not.toContain(OPENED);
  });

  it("沒有掛上分頁，也不蓋掉還在說的「這次沒有開工」", () => {
    ask();
    arrive(state([item("b")]));
    open("dispatcher", { active: false, ended_reason: "closed" }, { items: [item("b")] });
    expect(newTabs()).toEqual([]);
    expect(head()).toContain(zh.status.changed);
  });

  it("一次只說一句，說最後發生的那一件", () => {
    open();
    pass(1100);
    ask();
    expect(head()).not.toContain(OPENED);      // 再按「同意」就收掉
    arrive(state([item("b")]));
    expect(head()).toContain(zh.status.changed);
    expect(head()).not.toContain(OPENED);
  });

  it("開好了之後，另一張才因為請求消失而作廢：改說這次沒有開工", () => {
    ask();
    open();
    expect(head()).toContain(OPENED);
    arrive({ ...state([item("b")]), runs: [state([item("b")]).runs[0], ...others] });
    expect([isOpen(), sent()]).toEqual([false, []]);
    expect(head()).toContain(zh.status.changed);
    expect(head()).not.toContain(OPENED);
  });

  it("請求消失之後，先前同意的總調度才開好：改說開好了", () => {
    ask();
    arrive(state([item("b")]));
    expect(head()).toContain(zh.status.changed);
    open("dispatcher", {}, { items: [item("b")] });
    expect(head()).toContain(OPENED);
    expect(head()).not.toContain(zh.status.changed);
  });

  it("同一份狀態裡總調度開好了、確認框那一張消失了：說這次沒有開工", () => {
    ask();
    open("dispatcher", {}, { items: [item("b")] });
    expect([newTabs(), isOpen(), sent()]).toEqual([["d2"], false, []]);
    expect(head()).toContain(zh.status.changed);
    expect(head()).not.toContain(OPENED);
  });

  it.each<[string, () => void]>([
    ["還要核對一個工作關掉了沒", () => act(() => { useDispatchStore.setState({ closings: { old: { bootId: "b1", phase: "closed", afterSeq: seq, sentAt: now() } } }); })],
    ["確認框比掛分頁的先收到通知", () => { hook.unmount(); hook = renderHook(() => useDispatchLaunches()); }],
  ])("同一份狀態裡，確認框在輪到掛分頁之前就作廢了，也是說這次沒有開工：%s", (_name, before) => {
    ask();
    before();
    open("dispatcher", {}, { items: [item("b")] });
    expect([store().closings, newTabs(), isOpen(), sent()]).toEqual([{}, ["d2"], false, []]);
    expect(head()).toContain(zh.status.changed);
    expect(head()).not.toContain(OPENED);
  });

  const close = (sessionId: string) => act(async () => {
    const { tabs, closeTab } = useAppStore.getState();
    await closeTab(tabs.find((t) => t.sessionId === sessionId)!.id);
  });

  it("剛開好的那一個關掉了：不再叫人去上方找它；關掉的是另一個就照說", async () => {
    open();
    open("dispatcher", {}, { n: 3 });
    await close("d2");
    expect(newTabs()).toEqual(["d3"]);
    expect(head()).toContain(OPENED);
    await close("d3");
    expect(newTabs()).toEqual([]);
    expect(head()).not.toContain(OPENED);
  });

  it("關掉的是剛開好的那一個，之前開的還掛著：也不再說", async () => {
    open();
    open("dispatcher", {}, { n: 3 });
    expect(head()).toContain(OPENED);
    await close("d3");
    expect(newTabs()).toEqual(["d2"]);
    expect(head()).not.toContain(OPENED);
  });

  it.each<[string, () => void]>([
    ["分頁已經結束", () => act(() => { useAppStore.setState((s) => ({ tabs: s.tabs.map((t) => (t.sessionId === "d2" ? { ...t, status: "ended" as const } : t)) })); })],
    ["狀態說程式已經結束", () => { const s = state([item("a"), item("b")]); arrive({ ...s, runs: [s.runs[0], { ...others[0], dispatcher: { ...others[0].dispatcher, alive: false } }] }); }],
  ])("剛開好的那一個自己結束了，不再說它開好了：%s", (_name, end) => {
    open();
    expect(head()).toContain(OPENED);
    end();
    expect(head()).not.toContain(OPENED);
  });

  it("連續開好兩個：從第二個開好時重新算 10 秒", () => {
    open();
    pass(8000);
    open("dispatcher", {}, { n: 3 });
    pass(9999);
    expect(newTabs()).toEqual(["d2", "d3"]);
    expect(head()).toContain(OPENED);
    pass(1);
    expect(head()).not.toContain(OPENED);
  });
});
