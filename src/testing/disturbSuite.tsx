// 通知遍歷：把一次開工從頭到尾的每一次同步通知都找出來，在每一次通知裡搗亂一次，找沒想到的空檔。
// 每個關鍵時刻守的是什麼，寫在 lib/launchConfirm.test.tsx；這裡只看結果合不合理。
//
// 組合很多，所以分給 lib/launchDisturb.*.test.tsx 幾個檔同時跑。它們要自己換掉 `dispatchApi` 的四個函式：
// `vi.mock` 只有寫在測試檔裡才會提到最前面。
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import i18n from "../i18n";
import { Dispatch } from "../components/Dispatch";
import { LaunchConfirm } from "../components/LaunchConfirm";
import { useAppStore } from "../store/useAppStore";
import { now, useDispatchStore, type Asking } from "../store/useDispatchStore";
import { dispatchState, manualItem, proposalItem } from "./dispatchFixtures";
import { AGREE_Y, fakeLaunchLayout, GO_Y, type LaunchLayout } from "./fakeLayout";
import { countListeners, listenToNotices, type Notice } from "./launchDisturb";
import { DispatchError, fetchManualDraft, postLaunch, settleAttempt, type LaunchItem } from "../lib/dispatchApi";
import { askLaunch, confirmAsk, endAsk, useDispatchLaunches } from "../lib/dispatchLaunch";
import { useCoverFlags } from "../lib/useCoverFlags";

const store = () => useDispatchStore.getState();
const at = (clientY: number) => ({ detail: 1, clientX: 700, clientY });
const $ = (selector: string) => document.querySelector<HTMLButtonElement>(selector);
const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const flush = () => act(async () => {});
let seq = 0;
const put = () => { store().applyState(store().epoch, dispatchState([proposalItem("a"), proposalItem("b")]), store().pendingEnds,
  { port: 1, link: store().link, seq: (seq += 1), lang: "zh-TW", ...now() }); };

/** 正式畫面裡會寫這兩個 store 的部分都掛上。 */
function Stage() {
  useCoverFlags(false);
  useDispatchLaunches();
  return <><Dispatch isActive /><LaunchConfirm /></>;
}

const PORT = 1;
const OTHER_PORT = 2;
const BRIEF = "內容 @A";
const NAME = "地端AI";
let layout: LaunchLayout;
let listener: ReturnType<typeof listenToNotices>;
let listeners: ReturnType<typeof countListeners>;

/** 背景服務最後給的那張預覽，複本。確認的、送出的都應該是它，不從正式程式手上的那一份推。 */
let given: LaunchItem | null = null;
/** 每次送出：整份參數，以及那一刻登記的內容。 */
let posts: { args: unknown[]; attempts: unknown[] }[] = [];
const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
/** 甲應該送出的樣子。`attempt_id` 每次不同，只核對和登記的相同。 */
const requestOf = (item: LaunchItem, attemptId: unknown) => (
  { kind: "manual", run_id: item.run_id, id: item.id, fingerprint: item.fingerprint, attempt_id: attemptId, name: NAME, brief: "內容 ＠A" });

/** 開工區打開、名字與第一句話都寫好、預覽已經回來。 */
async function arrange(hasHeadNote: boolean) {
  localStorage.clear();
  await i18n.changeLanguage("zh-TW");
  layout = fakeLaunchLayout();
  useDispatchStore.setState(useDispatchStore.getInitialState(), true);
  useAppStore.setState({ port: PORT, backendStatus: "up", isCovered: false, modalOpen: false,
    tabs: [{ id: "t", kind: "dispatch" }] as never, activeTabId: "t" });
  let count = 0;
  given = null;
  posts = [];
  vi.mocked(fetchManualDraft).mockReset().mockImplementation(async (_port, _lang, raw, id) => {
    const item = manualItem(id ?? `m${(count += 1)}`, raw);
    given = copy(item);
    return { boot_id: store().data!.boot_id, item };
  });
  vi.mocked(settleAttempt).mockReset().mockRejectedValue(new DispatchError("busy", 503));
  answerLaunch(null);
  render(<Stage />);
  act(put);
  store().editManual({ name: NAME, brief: BRIEF });
  useDispatchStore.setState((s) => ({ manual: { ...s.manual, nameCheck: { raw: NAME, name: NAME, problem: null, max: 12 } } }));
  await act(async () => { $(".dispatch-new")!.click(); });
  pass(1100);
  act(put);
  if (hasHeadNote) act(() => { useDispatchStore.setState({ headNote: { text: "changed", at: now() } }); });
}

/** 開工的回應：都開成，或都失敗。送出的那一刻登記了什麼一起記下來。 */
function answerLaunch(error: DispatchError | null) {
  vi.mocked(postLaunch).mockReset().mockImplementation(async (...args) => {
    posts.push(copy({ args, attempts: Object.values(store().attempts) }));
    if (error !== null) throw error;
    return { boot_id: "b1", results: args[3].map((i) => (
      { attempt_id: i.attempt_id, outcome: "created", code: null, role: "dispatcher", run_id: "r9", ws: null, session_id: "s9", title: "", project_path: "", account: "" })) };
  });
}

/** 甲＝使用者按「開始」的那一次，乙＝搗亂時才要開的另一次。`isPressing`＝正在按「確認開工」。 */
interface Trace {
  mine: Asking | null;
  other: { onSent: Mock<() => void>; onRefused: Mock<(reason: string) => void>; asked: Asking | null } | null;
  isPressing: boolean;
}
const newTrace = (): Trace => ({ mine: null, other: null, isPressing: false });

const pressStart = async (trace: Trace) => {
  await act(async () => { fireEvent.click($('.dispatch-draft [data-guard^="start:"]')!, at(AGREE_Y)); });
  trace.mine ??= seenManual;
};
/** 按框上的確認；框已經不在、或現在是別人的框，就直接拿甲去確認：舊的那一次不能復活。 */
const pressGo = async (trace: Trace) => {
  const { mine } = trace;
  if (mine === null) return;
  trace.isPressing = true;
  await act(async () => { if (store().asking === mine) fireEvent.click($(".launch-go")!, at(GO_Y)); else confirmAsk(mine, null); });
  trace.isPressing = false;
  await flush();
};
let seenManual: Asking | null = null;

/** 每一條路：怎麼走，沒人搗亂時送出幾次。`passesFirst`＝按下「確認開工」時條件都還在，框收掉之後還要再判斷一次。 */
const BRANCHES: Record<string, { run: (trace: Trace) => Promise<void>; sends: number; passesFirst?: boolean }> = {
  開成: { run: async (t) => { await pressStart(t); await pressGo(t); }, sends: 1, passesFirst: true },
  開框被拒: { run: async (t) => { layout.head.width = 300; await pressStart(t); await pressGo(t); }, sends: 0 },
  尺寸不符: { run: async (t) => { layout.go.left = 40; await pressStart(t); await pressGo(t); }, sends: 0 },
  取消: { run: async (t) => { await pressStart(t); await act(async () => { $(".launch-cancel")?.click(); }); await pressGo(t); }, sends: 0 },
  作廢: { run: async (t) => { await pressStart(t); window.screenX = 50; pass(20); window.screenX = 0; await pressGo(t); }, sends: 0 },
  最後判斷不通過: {
    run: async (t) => {
      await pressStart(t);
      const off = useDispatchStore.subscribe((s, before) => { if (!s.asking && before.asking) window.screenX = 50; });
      await pressGo(t);
      off();
      window.screenX = 0;
    }, sends: 0, passesFirst: true,
  },
  送出失敗: { run: async (t) => { answerLaunch(new DispatchError(null, 0)); await pressStart(t); await pressGo(t); }, sends: 1, passesFirst: true },
};

/** 搗亂的動作。`spoils`＝發生在甲正在確認的時候，甲就不能送出。 */
const edit = (brief: string) => store().editManual({ brief });
const ACTIONS: Record<string, { act: (trace: Trace) => void; spoils: boolean }> = {
  改字: { act: () => { edit("B"); }, spoils: true },
  改了又改回: { act: () => { listener.onNext(() => edit(BRIEF)); edit("B"); }, spoils: true },      // 監看漏看中間那一次
  清空: { act: () => { edit(""); }, spoils: true },
  只改名字: { act: () => { store().editManual({ name: "別的" }); }, spoils: false },
  開另一個確認: {
    act: (t) => {
      t.other = { onSent: vi.fn(), onRefused: vi.fn(), asked: null };
      askLaunch([proposalItem("b")], { opener: document.body, press: null }, t.other);
      if (t.other.onRefused.mock.calls.length === 0) t.other.asked = store().asking;
    }, spoils: false,
  },
  換預覽: { act: () => { const { draft } = store().manual; store().setManualDraft(draft && { ...draft, item: { ...draft.item } }, false); }, spoils: true },
  換掉預覽又換回: {
    act: () => { const { draft } = store().manual; listener.onNext(() => store().setManualDraft(draft, false)); store().setManualDraft(null, true); }, spoils: true,
  },
  開始更新: { act: () => { store().setManualDraft(store().manual.draft, true); }, spoils: true },
  重設連線: { act: () => { store().resetForSidecar(); }, spoils: true },
  換連線埠: { act: () => { useAppStore.setState({ port: OTHER_PORT }); }, spoils: true },      // 手上的內容是舊連線的；成立之後才換的，照原本的埠送
  換語言: { act: () => { void i18n.changeLanguage(i18n.language === "en" ? "zh-TW" : "en"); }, spoils: true },
};

type Phase = "開框前" | "確認中" | "成立後" | "結束後";
const visited: Record<string, number> = {};

/** 走一次，回傳哪裡不對。預期由這裡自己的紀錄算，不問正式程式的判斷。`usual`＝沒人搗亂時，這一次通知是什麼。 */
async function check(branch: string, action: string, index: number, hasHeadNote: boolean, usual: Notice): Promise<string[]> {
  const { run, sends, passesFirst } = BRANCHES[branch];
  const { act: disturb, spoils } = ACTIONS[action];
  const unused = listeners.now();
  await arrange(hasHeadNote);
  pass(1100);
  act(put);
  const timers = vi.getTimerCount();
  const mounted = listeners.now();
  const trace = newTrace();
  let expected = { ...store().manual.text };
  let phase = "開框前" as Phase;
  const wrong: string[] = [];
  const say = (isOk: boolean, what: string) => { if (!isOk) wrong.push(what); };
  let confirmed: LaunchItem | null = null;      // 開框那一刻，背景服務給過的那一份
  let closes = 0;                                // 框收掉之後的第幾次通知

  const hit = await listener.disturbAt(index, () => {
    const { attempts } = store();
    const isLocked = Object.keys(attempts).length > 0;
    const before = store().manual.text;
    disturb(trace);
    if (action in TYPED) {
      const next = { ...expected, ...TYPED[action] };
      if (!isLocked) expected = next;
      else say(store().manual.text === before, "鎖住時改到了原文");
    }
  }, () => run(trace), () => {
    const { asking, attempts, results } = store();
    if (asking?.items[0].kind === "manual" && trace.mine === null) {      // 比畫面早知道
      trace.mine = seenManual = asking;
      confirmed = copy(given);
    }
    // 走到哪裡看畫面上的框、登記與結果，不看 `confirming`：錯的可能正是它
    if (trace.mine !== null && asking !== trace.mine) closes += 1;
    phase = Object.keys(attempts).length > 0 ? "成立後" : Object.keys(results).length > 0 ? "結束後" : trace.mine === null ? "開框前"
      : asking === trace.mine || (trace.isPressing && passesFirst && closes === 1) ? "確認中" : "結束後";
  });
  say(JSON.stringify(hit) === JSON.stringify(usual), `走到的不是同一次通知：${JSON.stringify(hit)}`);
  visited[phase] = (visited[phase] ?? 0) + 1;
  if (trace.mine === null && seenManual !== null) confirmed = given;      // 開框之前搗亂的，框在那之後才開

  const requests = posts;
  const isBlocked = phase === "確認中" && spoils;
  // 開框之前搗亂的，甲開不開得成看當時的狀態，兩種都合理；開成了就要照規矩來
  if (phase !== "開框前") say(requests.length === (isBlocked ? 0 : sends), `送出 ${requests.length} 次`);
  say(requests.length <= sends, `多送了，共 ${requests.length} 次`);
  for (const { args, attempts } of requests) {
    const [attempt] = attempts as { attemptId: string }[];
    say(confirmed !== null && seenManual?.items.length === 1 && JSON.stringify(seenManual.items[0]) === JSON.stringify(confirmed), "確認的不是背景服務給的那一份");
    say(confirmed !== null && JSON.stringify(args) === JSON.stringify([PORT, "b1", "zh-TW", [requestOf(confirmed, attempt?.attemptId)]]), `送出的不是確認的那一份：${JSON.stringify(args)}`);
    const { kind, run_id, id, title, fingerprint } = confirmed ?? manualItem("沒有");
    expect.soft(attempts, `${branch}｜第 ${index} 次通知｜${action}：登記的和送出的對不上`).toEqual([{ attemptId: expect.any(String), item: { kind, run_id, id }, title, fingerprint,
      port: PORT, bootId: "b1", link: expect.any(Number), phase: "sending", wall: expect.any(Number), mono: expect.any(Number), hasBrief: true }]);
  }
  if (trace.other !== null) {
    say(trace.other.onSent.mock.calls.length === 0, "乙被說成送出了");
    if (phase === "確認中") say(trace.other.onRefused.mock.calls.length === 1, "甲還在確認，乙卻開得起來");
    // 乙開起來之後，甲的收尾不能動到它。尺寸不符那條路是版面本來就放不下，乙自己也會因此收掉
    if (trace.other.asked !== null) {
      const refused = trace.other.onRefused.mock.calls;
      const isKept = store().asking === trace.other.asked && refused.length === 0;
      say(branch === "尺寸不符" ? JSON.stringify(refused) === '[["narrow"]]' : isKept, `乙被甲的收尾收掉了：${JSON.stringify(refused)}`);
    }
  }
  say(JSON.stringify(store().manual.text) === JSON.stringify(expected), `原文是 ${JSON.stringify(store().manual.text)}`);

  // 收拾乾淨：沒有留下監看，恢復之後開得起來，而且有人看著
  const { asking } = store();
  say(asking === null || trace.other !== null, "甲的框還留著");
  say(store().confirming === asking, "確認中的那一次沒有收掉");
  if (asking !== null) act(() => { endAsk(asking); });
  const { dispatch, app } = listeners.now();
  say(dispatch === mounted.dispatch && app === mounted.app, `還有人在聽 store：調度多 ${dispatch - mounted.dispatch}、全域多 ${app - mounted.app}`);
  await act(async () => { await i18n.changeLanguage("zh-TW"); });
  act(() => { useAppStore.setState({ port: PORT }); });
  act(put);
  pass(1100);
  act(() => { useDispatchStore.setState({ headNote: null }); });
  layout.head.width = 551;
  layout.go.left = 0;
  const extra = vi.getTimerCount() - timers;
  say(extra <= 0, `多了 ${extra} 個計時器`);
  const again = { onSent: vi.fn(), onRefused: vi.fn() };
  act(() => askLaunch([proposalItem("b")], { opener: document.body, press: null }, again));
  say(store().asking?.items[0].id === "b", "之後打不開確認框");
  act(() => { useAppStore.setState({ isCovered: true }); useAppStore.setState({ isCovered: false }); });
  say(store().asking === null && again.onRefused.mock.calls.length === 1, "之後的確認沒有人看著");
  cleanup();
  // 畫面都收掉了，還在聽的就是沒有停掉的監看
  say(JSON.stringify(listeners.now()) === JSON.stringify(unused), `畫面收掉之後還有人在聽：${JSON.stringify(listeners.now())}，原本 ${JSON.stringify(unused)}`);
  return wrong.map((w) => `${branch}｜標題列${hasHeadNote ? "有" : "沒有"}提示｜第 ${index} 次通知（${hit?.store}：${hit?.changed.join("、")}，${phase}）｜${action}：${w}`);
}
/** 會改原文的動作，改完應該是什麼。 */
const TYPED: Record<string, { name?: string; brief?: string }> = { 改字: { brief: "B" }, 改了又改回: { brief: BRIEF }, 清空: { brief: "" }, 只改名字: { name: "別的" } };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance", "requestAnimationFrame", "cancelAnimationFrame"] });
  listener = listenToNotices();
  listeners = countListeners();
  seenManual = null;
  // 甲一出現就記下。登記在監聽之後，但仍比元件早
  offs.push(useDispatchStore.subscribe((s) => { if (s.asking?.items[0].kind === "manual") seenManual = s.asking; }));
});
const offs: (() => void)[] = [];
afterEach(() => { offs.splice(0).forEach((off) => off()); listener.stop(); cleanup(); listeners.restore(); vi.useRealTimers(); vi.restoreAllMocks(); });

/** 每條路真的要走到的階段。少了代表這條路沒有走到它該測的地方。 */
const PHASES: Record<string, Phase[]> = {
  開成: ["確認中", "成立後", "結束後"], 開框被拒: [], 尺寸不符: ["確認中", "結束後"], 取消: ["確認中", "結束後"],
  作廢: ["確認中", "結束後"], 最後判斷不通過: ["確認中", "結束後"], 送出失敗: ["確認中", "成立後"],
};

export function describeDisturbed(branches: string[]): void {
  describe.each(branches)("%s", (branch) => {
    it.each([false, true])("每一次通知都搗亂一輪（標題列有提示：%s）", async (hasHeadNote) => {
      Object.keys(visited).forEach((k) => delete visited[k]);
      await arrange(hasHeadNote);
      pass(1100);
      act(put);
      const notices = await listener.record(() => BRANCHES[branch].run(newTrace()));
      cleanup();
      // 不是空跑：真的有通知，沒人搗亂時送出的次數也對
      const isQuiet = branch === "開框被拒" && !hasHeadNote;      // 沒有提示要清，開不成就完全不通知，沒有空檔可以搗亂
      expect(notices.length > 0).toBe(!isQuiet);
      expect(posts).toHaveLength(BRANCHES[branch].sends);
      const wrong: string[] = [];
      for (let index = 0; index < notices.length; index++) {
        for (const action of Object.keys(ACTIONS)) {
          seenManual = null;
          wrong.push(...await check(branch, action, index, hasHeadNote, notices[index]));
        }
      }
      if (import.meta.env.VITE_DISTURB_LOG) console.info(branch, hasHeadNote, notices.map((n) => `${n.store}:${n.changed.join("+")}`), visited);
      expect(wrong.slice(0, 20)).toEqual([]);
      expect(Object.keys(visited)).toEqual(expect.arrayContaining(PHASES[branch]));
    }, 60_000);
  });
}
