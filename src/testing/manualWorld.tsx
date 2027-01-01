// 新的總調度的兩格原文：把使用者、背景服務與畫面能做的事都做成一個一個動作，隨便怎麼排都行。
// 該看到什麼由 `book` 自己記，不問正式程式；測試檔要換掉 `dispatchApi` 的那幾個函式（見 lib/manualText.*.test.tsx）。
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { vi } from "vitest";
import i18n from "../i18n";
import { Dispatch } from "../components/Dispatch";
import { LaunchConfirm } from "../components/LaunchConfirm";
import { checkName, DispatchError, fetchDispatchState, fetchManualDraft, postLaunch, settleAttempt, type LaunchResult } from "../lib/dispatchApi";
import { useDispatchLaunches } from "../lib/dispatchLaunch";
import { useDispatchPoller } from "../lib/dispatchPoll";
import { requestManualDraft, scheduleNameCheck } from "../lib/manualDraft";
import { useCoverFlags } from "../lib/useCoverFlags";
import { useAppStore } from "../store/useAppStore";
import { useDispatchStore, type ManualText } from "../store/useDispatchStore";
import { dispatchState, inboxItem, manualItem, proposalItem } from "./dispatchFixtures";
import { AGREE_Y, fakeLaunchLayout, GO_Y } from "./fakeLayout";

const store = () => useDispatchStore.getState();
const at = (clientY: number) => ({ detail: 1, clientX: 700, clientY });
const $ = (selector: string) => document.querySelector<HTMLButtonElement>(selector);
export const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const press = (el: Element | null, y: number) => act(async () => { if (el) fireEvent.click(el, at(y)); });

export const START = '.dispatch-draft [data-guard^="start:"]';
/** 開工區與「保留的內容」用的是同一份輸入區，畫面上最多一份。 */
export const fields = () => ({ name: document.querySelector<HTMLInputElement>(".dispatch-write input"), first: document.querySelector<HTMLTextAreaElement>(".dispatch-write textarea") });

/** 掛在 App 的那幾個，和面板開不開無關。 */
function Hooks() { useCoverFlags(false); useDispatchPoller(); useDispatchLaunches(); return <LaunchConfirm />; }

/** `held`＝背景服務收到了，回應卡在路上，等 `release` 才到。 */
type Answer = "created" | "failed" | "start_lost" | "timeout" | "held";
/** 哪幾張、哪一版，連順序。 */
const keysOf = (items: { kind: string; run_id: string; id: string; fingerprint: string }[]) => JSON.stringify(items.map((i) => [i.kind, i.run_id, i.id, i.fingerprint]));
interface Pending { id: string; attemptId: string; boot: string; hasBrief: boolean }

let worlds = 0;

export async function openWorld({ isUp = true } = {}) {
  localStorage.clear();
  fakeLaunchLayout();
  await i18n.changeLanguage("zh-TW");
  useDispatchStore.setState(useDispatchStore.getInitialState(), true);

  /** 背景服務現在的樣子。 */
  const sidecar = { boot: 1, isUp, hasProject: true, isEnabled: true, cards: 1, drafts: 0, answer: "created" as Answer, late: null as LaunchResult | null,
    /** 下一次去問結果時，回應也卡在路上。 */
    isSettleHeld: false };
  // 正式程式會一直記得哪一次啟動已經不在，所以每個世界的編號都要不同
  const mine = (worlds += 1);
  const bootId = () => `w${mine}-b${sidecar.boot}`;
  /** 自己記的帳：兩格現在應該是什麼、上次開成的是什麼、有沒有正在等結果的。 */
  const book = { text: { name: "", brief: "" } as ManualText, launched: null as string | null, pending: null as Pending | null, sent: 0, created: 0, wrong: [] as string[],
    /** 正在按「確認開工」：框上那幾張。只能抵一次送出，按完就作廢，不能留給之後沒按就送的。 */
    allowed: null as string | null,
    /** 真的收到開工、也回了「開成」的收件匣與提案。 */
    cards: [] as string[] };
  /** 卡在路上的回應。 */
  const held: ((arrive: boolean) => void)[] = [];
  let delivered = 0;
  const hold = () => new Promise<boolean>((resolve) => { held.push(resolve); });
  let panel: ReturnType<typeof render> | null = null;

  const resultOf = (attemptId: string, over: Partial<LaunchResult>): LaunchResult => ({
    attempt_id: attemptId, outcome: "created", code: null, role: "dispatcher", run_id: `r-${attemptId}`, ws: null, session_id: `s-${attemptId}`, title: "", project_path: "", account: "", ...over });
  const FAILED: Partial<LaunchResult> = { outcome: "failed", code: "spawn_failed", session_id: null };
  const LOST: Partial<LaunchResult> = { outcome: "failed", code: "start_lost", session_id: null };
  /** 有確定結果了：帳上解除鎖定。 */
  const close = (result: LaunchResult) => {
    const { pending } = book;
    if (pending?.attemptId !== result.attempt_id) return;
    if (result.outcome === "created") {
      book.created += 1;
      book.launched = pending.hasBrief ? book.text.brief : null;
    }
    book.pending = null;
  };

  vi.mocked(fetchDispatchState).mockReset().mockImplementation(async () => {
    if (!sidecar.isUp) throw new DispatchError(null, 0);
    // 沒有設定專案、也沒有活著的工作，就是沒啟用
    const isOn = sidecar.hasProject && sidecar.isEnabled;
    return dispatchState([proposalItem(`p${sidecar.cards}`)], isOn ? [inboxItem(`i${sidecar.cards}`)] : [], { boot_id: bootId(), enabled: sidecar.isEnabled });
  });
  vi.mocked(fetchManualDraft).mockReset().mockImplementation(async (_port, _lang, raw, id) => {
    if (!sidecar.isUp) throw new DispatchError(null, 0);
    if (!sidecar.isEnabled) throw new DispatchError("disabled", 400);
    if (raw.length > 131_072) throw new DispatchError("invalid_request", 422);
    const item = manualItem(id ?? `m${(sidecar.drafts += 1)}`, raw);
    return { boot_id: bootId(), item: raw.length > 8000 ? { ...item, blocked: "brief_too_long", snapshot: null } : item };
  });
  vi.mocked(checkName).mockReset().mockImplementation(async (_port, name) => {
    if (!sidecar.isUp) throw new DispatchError(null, 0);
    return name.trim() === "" ? { name: "", problem: null, max: 12 } : name.length > 12 ? { name: "", problem: "too_long", max: 12 } : { name, problem: null, max: 12 };
  });
  vi.mocked(postLaunch).mockReset().mockImplementation(async (_port, boot, _lang, items) => {
    const [{ kind, id, attempt_id, brief, name }] = items;
    if (book.allowed !== keysOf(items)) book.wrong.push("沒有按「確認開工」就送出了，或送出的不是框上那幾張");
    book.allowed = null;
    if (kind !== "manual") {
      book.cards.push(...items.map((i) => `${i.kind}:${i.id}`));
      return { boot_id: boot, results: items.map((i) => resultOf(i.attempt_id, {})) };
    }
    book.sent += 1;
    if (book.pending !== null) book.wrong.push("還在等結果就又開了一個");
    const want = { brief: manualItem("x", book.text.brief).snapshot!.brief, name: book.text.name.trim() === "" ? "" : book.text.name };
    if (brief !== want.brief || name !== want.name) book.wrong.push(`送出 ${JSON.stringify({ name, brief })}，那兩格是 ${JSON.stringify(book.text)}`);
    book.pending = { id, attemptId: attempt_id, boot, hasBrief: want.brief !== "" };
    if (sidecar.answer === "timeout") throw new DispatchError(null, 0);
    if (sidecar.answer === "held") {
      const late = resultOf(attempt_id, {});
      await hold();
      close(late);
      delivered += 1;
      return { boot_id: boot, results: [late] };
    }
    const result = resultOf(attempt_id, sidecar.answer === "failed" ? FAILED : sidecar.answer === "start_lost" ? LOST : {});
    close(result);
    return { boot_id: boot, results: [result] };
  });
  vi.mocked(settleAttempt).mockReset().mockImplementation(async (_port, boot, { attempt_id }) => {
    if (!sidecar.isUp) throw new DispatchError(null, 0);
    if (boot !== bootId()) throw new DispatchError("boot_changed", 409);
    if (sidecar.isSettleHeld) {
      sidecar.isSettleHeld = false;
      const late = resultOf(attempt_id, {});
      await hold();
      close(late);
      delivered += 1;
      return { boot_id: boot, result: late };
    }
    if (sidecar.late === null || sidecar.late.attempt_id !== attempt_id) throw new DispatchError("busy", 503);
    close(sidecar.late);
    return { boot_id: boot, result: sidecar.late };
  });

  const setProject = (path: string) => useAppStore.setState({
    config: { version: 1, roots: [], accounts: {}, manual_projects: [], project_overrides: {}, ui: { theme: "nightfall" }, dispatcher_project: path } });
  useAppStore.setState({ ...useAppStore.getInitialState(), startup: "ready", port: 1, backendStatus: "up", tabs: [{ id: "t", kind: "dispatch" }] as never, activeTabId: "t" });
  setProject("/p/hub");
  const app = render(<Hooks />);

  /** 改字：鎖住時要改不動。 */
  const type = (change: Partial<ManualText>) => {
    const isLocked = book.pending !== null;
    act(() => {
      const isTaken = store().editManual(change);
      if ("name" in change && isTaken) scheduleNameCheck();
      if (isTaken === isLocked) book.wrong.push(isLocked ? "等結果時改得動" : "沒有在等結果卻改不動");
    });
    if (!isLocked) book.text = { ...book.text, ...change };
  };
  /** 接下來這一下是使用者按「確認開工」。 */
  const allow = () => { book.allowed = keysOf(store().asking!.items); };
  const go = async () => {
    if ($(".launch-go") !== null) allow();
    await press($(".launch-go"), GO_Y);
    book.allowed = null;
  };

  const world = {
    book, sidecar, type, allow,
    async openPanel() {
      if (panel !== null) return;
      panel = render(<Dispatch isActive />);
      await wait(1100);
    },
    closePanel() { panel?.unmount(); panel = null; },
    isPanelOpen: () => panel !== null,
    /** 開工區打開、而且有預覽可以看。 */
    async openDraft() {
      await world.openPanel();
      if ($(".dispatch-new")?.getAttribute("aria-expanded") === "false") await press($(".dispatch-new"), AGREE_Y);
      await wait();
    },
    async toggleDraft() { await press($(".dispatch-new"), AGREE_Y); await wait(); },
    async update() { await act(async () => { await requestManualDraft(store().manual.draft?.item.id); }); },
    async start() { await press($(START), AGREE_Y); },
    async cancel() { await press($(".launch-cancel"), GO_Y); },
    async go() { await go(); await wait(); },
    /** 收件匣或提案的第一張。開過的換一張新的。 */
    async launchCard(kind: "inbox" | "proposal") {
      const id = `${kind === "inbox" ? "i" : "p"}${sidecar.cards}`;
      const button = document.querySelector(`article[aria-label="標題 ${id}"] .dispatch-actions .dispatch-btn-primary`);
      if (button === null || $(".launch-overlay")) return;
      await press(button, AGREE_Y);
      if (!$(".launch-overlay")) return;
      const { length } = book.cards;
      await go();
      await wait();
      sidecar.cards += book.cards.length - length;      // 真的開了才換下一張
      await wait(2000);
    },
    /** 卡在路上的回應現在全部送到。回真的送到幾個。 */
    async release(): Promise<number> {
      const before = delivered;
      held.splice(0).forEach((arrive) => arrive(true));
      await wait();
      return delivered - before;
    },
    /** 真的在格子裡打第一句話：看不到那一格、或它是唯讀，就打不了。 */
    typeInPlace(value: string) {
      const { first } = fields();
      const want = value.replace(/\r\n?/g, "\n");                // 多行輸入框一律用 \n
      if (first === null || first.readOnly || $(".launch-overlay") || first.value === want) return;      // 和畫面上相同：瀏覽器不會說有改
      act(() => { fireEvent.change(first, { target: { value } }); });
      book.text = { ...book.text, brief: want };                 // 照打進去的記，不讀回畫面：被弄丟的字畫面上也沒有
    },
    /** 真的按「清空第一句話」。按鈕只在用過的那段字旁邊；停用時按下去不能有事，等一下一定要能按。 */
    async clearInPlace() {
      const find = () => $(".dispatch-write button");
      if (fields().first === null || $(".launch-overlay")) return;
      if (find()?.disabled) {
        await press(find(), AGREE_Y);
        if (store().manual.text.brief !== book.text.brief) book.wrong.push("停用時按了也清掉");
        await wait(1100);
      }
      const button = find();
      const isAllowed = book.pending === null && book.launched !== null && book.text.brief === book.launched;
      if ((button !== null) !== isAllowed) book.wrong.push(`${isAllowed ? "應該" : "不該"}有「清空第一句話」`);
      if (button === null) return;
      if (button.disabled) book.wrong.push("等過一秒，「清空第一句話」還是按不了");
      else book.text = { ...book.text, brief: "" };
      await press(button, AGREE_Y);
    },
    clear() {
      const isAllowed = book.pending === null && book.launched !== null && book.text.brief === book.launched;
      act(() => { if (store().clearUsedBrief() !== isAllowed) book.wrong.push(`清空應該${isAllowed ? "" : "不"}能做`); });
      if (isAllowed) book.text = { ...book.text, brief: "" };
    },
    async late(over: "created" | "failed") {
      if (book.pending === null) return;
      sidecar.late = resultOf(book.pending.attemptId, over === "failed" ? FAILED : {});
      await wait(4100);
    },
    async disconnect() { sidecar.isUp = false; act(() => { useAppStore.setState({ backendStatus: "down" }); }); await wait(2100); },
    async reconnect() { sidecar.isUp = true; act(() => { useAppStore.setState({ backendStatus: "up" }); }); await wait(4100); },
    /** 背景服務換了一個：舊的那次不會有答案了。 */
    async restart() {
      sidecar.boot += 1;
      act(() => { store().resetForSidecar(); });
      await world.reconnect();
      book.pending = null;
    },
    async switchLanguage() { await act(async () => { await i18n.changeLanguage(i18n.language === "en" ? "zh-TW" : "en"); }); await wait(2100); },
    async setProject(has: boolean) { sidecar.hasProject = has; act(() => setProject(has ? "/p/hub" : "")); await wait(2100); },
    async setEnabled(isOn: boolean) { sidecar.isEnabled = isOn; await wait(2100); },
    /** 從頭走到按下「確認開工」。中間缺什麼就補什麼，補不了就算了。 */
    async launch(answer: Answer) {
      sidecar.answer = answer;
      if (answer === "created" && book.pending === null) {      // 真的要開成的，先把擋路的都補好，不然整組可能一次都沒開成
        if (!sidecar.isUp) await world.reconnect();
        if (!sidecar.hasProject) await world.setProject(true);
        if (!sidecar.isEnabled) await world.setEnabled(true);
        if (book.text.name.length > 12) type({ name: "地端AI" });
        if (book.text.brief.length > 8000) type({ brief: "短一點" });
      }
      await wait(300);                                   // 名字檢查
      await world.openDraft();
      if (store().manual.draft?.sentBrief !== book.text.brief) await world.update();
      await wait(1100);
      await world.start();
      await world.go();
    },
    /** 面板開著、沒有被框蓋住時，看使用者拿不拿得到第一句話。面板關著就不看，也不為了看而去打開。 */
    look(): string[] {
      if (panel === null || $(".launch-overlay")) return [];
      const wrong: string[] = [];
      const { data } = store();
      const isStuck = data === null || !data.enabled || !sidecar.hasProject;      // 開不了總調度
      const { first } = fields();
      const isExpanded = $(".dispatch-new")?.getAttribute("aria-expanded") === "true";
      if (!isStuck && isExpanded !== (first !== null)) wrong.push(isExpanded ? "開工區打開了，卻沒有第一句話那一格" : "開工區收著，卻看得到第一句話那一格");
      if (first === null) {
        if (isStuck) { if (book.text.brief !== "") wrong.push("開不了總調度時看不到保留的內容"); }
        else if ($(".dispatch-new") === null) wrong.push("沒有入口可以打開開工區");
        else if ($(".dispatch-new")!.disabled) wrong.push("入口按不下去");
        return wrong;
      }
      const want = book.text.brief.replace(/\r\n/g, "\n");      // 多行輸入框一律用 \n
      if (first.value !== want) wrong.push(`那一格是 ${JSON.stringify(first.value.slice(0, 60))}（${first.value.length} 字），應該是 ${JSON.stringify(want.slice(0, 60))}（${want.length} 字）`);
      first.select();
      if (first.value.slice(first.selectionStart, first.selectionEnd) !== want) wrong.push(`選到的是 ${JSON.stringify(first.value.slice(0, 60))}`);
      const isLocked = book.pending !== null;
      if (first.disabled || first.readOnly !== isLocked) wrong.push(isLocked ? "等結果時應該唯讀、不能停用" : "應該可以改字");
      const buttons = [...document.querySelectorAll(".dispatch-write button, .dispatch-draft .dispatch-btn-primary")].map((b) => b.textContent);
      if (isLocked && buttons.length > 0) wrong.push(`等結果時還有按鈕：${buttons.join("、")}`);
      return wrong;
    },
    /** 帳和 store 對不對得上。 */
    check(): string[] {
      const { text, launchedBrief } = store().manual;
      const wrong = book.wrong.splice(0);
      if (JSON.stringify(text) !== JSON.stringify(book.text)) wrong.push(`原文是 ${JSON.stringify(text)}，應該是 ${JSON.stringify(book.text)}`);
      if (launchedBrief !== book.launched) wrong.push(`用過的是 ${JSON.stringify(launchedBrief)}，應該是 ${JSON.stringify(book.launched)}`);
      return wrong.map((w) => w.slice(0, 300));
    },
    close() { panel?.unmount(); app.unmount(); cleanup(); },
  };
  await wait(100);
  await world.openPanel();
  return world;
}
export type World = Awaited<ReturnType<typeof openWorld>>;

/** 固定種子的亂數，失敗時才能照樣重來。 */
export function seeded(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { pick: <T,>(from: readonly T[]): T => from[Math.floor(next() * from.length)] };
}
