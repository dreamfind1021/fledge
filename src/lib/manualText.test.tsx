// @vitest-environment jsdom
// 新的總調度的兩格原文：一定要測到的交錯順序。隨機排列的在 manualText.random*.test.tsx。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./dispatchApi", async (original) => ({
  ...(await original<typeof import("./dispatchApi")>()),
  fetchDispatchState: vi.fn(), postLaunch: vi.fn(), settleAttempt: vi.fn(), fetchManualDraft: vi.fn(), checkName: vi.fn(),
}));

import i18n from "../i18n";
import { useDispatchStore } from "../store/useDispatchStore";
import { manualWorldHooks } from "../testing/manualTextSuite";
import { openWorld, wait, type World } from "../testing/manualWorld";
import { checkName, fetchManualDraft, postLaunch } from "./dispatchApi";
import { askLaunch, confirmAsk, effectiveName, isManualCurrent, isNameReady } from "./dispatchLaunch";
import { NAME_CHECK_DELAY_MS, scheduleNameCheck } from "./manualDraft";

manualWorldHooks();
let w: World;
beforeEach(async () => { w = await openWorld(); });
afterEach(() => w.close());
const manual = () => useDispatchStore.getState().manual;
const isLocked = () => { let isTaken = true; act(() => { isTaken = useDispatchStore.getState().editManual({}); }); return !isTaken; };
const isUsedShown = () => manual().text.brief === manual().launchedBrief;

describe("固定要有的交錯", () => {
  it("送出 → 結果不明 → 關面板 → 換語言 → 晚到的開成：重開後原文相同，舊預覽不在", async () => {
    w.type({ name: "地端AI", brief: "看 @x" });
    await w.launch("timeout");
    expect(isLocked()).toBe(true);
    w.closePanel();
    await w.switchLanguage();
    await w.late("created");
    expect([w.book.created, w.check()]).toEqual([1, []]);
    expect(manual().draft).toBeNull();
    await w.openPanel();
    expect([manual().text, manual().draft, isUsedShown()]).toEqual([{ name: "地端AI", brief: "看 @x" }, null, true]);
    await w.openDraft();
    expect(manual().draft!.item.id).toBe("m2");
  });

  it("送出 → 斷線 → 拿掉專案 → 停用功能：原文還在，仍然鎖住", async () => {
    w.type({ brief: "第一句" });
    await w.launch("timeout");
    await w.disconnect();
    await w.setProject(false);
    await w.reconnect();
    await w.setEnabled(false);
    expect([manual().text.brief, isLocked(), w.book.pending === null, w.check()]).toEqual(["第一句", true, false, []]);
  });

  it.each(["開工的回應", "問結果的回應"])("舊開工 → 換背景服務 → 改新字、要新預覽 → 舊的%s這時才到：什麼都不變", async (what) => {
    w.type({ brief: "舊的" });
    w.sidecar.isSettleHeld = what === "問結果的回應";
    await w.launch(what === "開工的回應" ? "held" : "timeout");
    await wait(2000);                                 // 問結果的那一次已經送出去，還沒有回應
    expect(isLocked()).toBe(true);
    await w.restart();
    w.type({ brief: "新的" });
    await w.openDraft();
    await wait(300);
    const all = () => {
      const { attempts, results, arrivals } = useDispatchStore.getState();
      return structuredClone({ manual: manual(), attempts, results, arrivals });
    };
    const before = all();
    expect([before.manual.text.brief, before.manual.launchedBrief, before.manual.draft?.sentBrief, before.attempts, before.results, before.arrivals])
      .toEqual(["新的", null, "新的", {}, {}, []]);
    expect(await w.release()).toBe(1);                // 舊的「開成」真的送到了
    expect(all()).toEqual(before);
    await wait(6000);
    expect([manual().text.brief, manual().launchedBrief, isLocked(), w.check(), w.look()]).toEqual(["新的", null, false, [], []]);
  });

  it("手動原文在 → 收件匣開成 → 提案開成：兩格與提醒都不變", async () => {
    w.type({ name: "地端AI", brief: "用過的" });
    await w.launch("created");
    expect(isUsedShown()).toBe(true);
    await w.launchCard("inbox");
    await w.launchCard("proposal");
    // 兩張背景服務真的都收到了，畫面也真的收到「開成」
    expect(w.book.cards).toEqual(["inbox:i1", "proposal:p2"]);
    const { results } = useDispatchStore.getState();
    expect(["inbox::i1", "proposal:r1:p2"].map((key) => results[key]?.result.outcome)).toEqual(["created", "created"]);
    expect([manual().text, manual().launchedBrief, w.check()]).toEqual([{ name: "地端AI", brief: "用過的" }, "用過的", []]);
  });

  it("開成 → 只改名字 → 清空第一句話：新名字還在", async () => {
    w.type({ name: "整理舊案", brief: "X" });
    await w.launch("created");
    w.type({ name: "十二月交接" });
    w.clear();
    expect([manual().text, w.check()]).toEqual([{ name: "十二月交接", brief: "" }, []]);
  });

  it("開成 → 換成純空白再開成 → 關面板再打開：不說用過了", async () => {
    w.type({ brief: "X" });
    await w.launch("created");
    expect(isUsedShown()).toBe(true);
    w.type({ brief: "   " });
    await w.launch("created");
    w.closePanel();
    await w.openPanel();
    expect([w.book.created, manual().text.brief, manual().launchedBrief, isUsedShown(), w.check()]).toEqual([2, "   ", null, false, []]);
  });
});

it("記帳自己的檢查：按了確認卻沒送成的那一次，不能拿去抵之後沒按就送的", async () => {
  w.type({ brief: "X" });
  await wait(300);
  await w.openDraft();
  await wait(1100);
  await w.start();
  const off = useDispatchStore.subscribe((s, before) => { if (!s.asking && before.asking) window.screenX = 50; });
  await w.go();                      // 最後一次判斷不通過
  off();
  window.screenX = 0;
  expect([vi.mocked(postLaunch).mock.calls.length, w.check()]).toEqual([0, []]);
  const { item } = manual().draft!;
  void postLaunch(1, "b1", "zh-TW", [{ kind: "manual", run_id: item.run_id, id: item.id, fingerprint: item.fingerprint, attempt_id: "x", name: "", brief: "X" }]);
  expect(w.check()).toContain("沒有按「確認開工」就送出了，或送出的不是框上那幾張");
});

it.each([["輪次", { run_id: "r2" }], ["指紋", { fingerprint: "別的" }], ["編號", { id: "p9" }]])("記帳自己的檢查：確認的和送出的%s不同，要說得出來", async (_what, over) => {
  await act(async () => { askLaunch([useDispatchStore.getState().data!.runs[0].proposals.items[0]], { opener: document.body, press: null }, { onSent: vi.fn(), onRefused: vi.fn() }); });
  const { kind, run_id, id, fingerprint } = useDispatchStore.getState().asking!.items[0];
  const send = (change: object) => void postLaunch(1, "b1", "zh-TW", [{ kind, run_id, id, fingerprint, attempt_id: "x", ...change }]);
  w.allow();
  send({});
  expect(w.check()).toEqual([]);
  w.allow();
  send(over);
  expect(w.check()).toEqual(["沒有按「確認開工」就送出了，或送出的不是框上那幾張"]);
});

describe("成立的那一刻，別的程式自己出錯", () => {
  const launched = () => vi.mocked(postLaunch).mock.calls;
  const prepare = async () => {
    w.type({ name: "地端AI", brief: "看 @x" });
    await wait(300);
    await w.openDraft();
    await wait(1100);
    await w.start();
    w.allow();                       // 下面直接呼叫 confirmAsk，不經過框上的按鈕
    return useDispatchStore.getState().asking!;
  };

  it("寫入時有訂閱者出錯：錯誤照樣往外傳，確認過的那一份送出剛好一次，之後正常得到結果並解鎖", async () => {
    const ask = await prepare();
    const [asked] = ask.items;
    let locked: boolean | null = null;
    const off = useDispatchStore.subscribe((s, before) => {
      if (Object.keys(s.attempts).length === 0 || Object.keys(before.attempts).length > 0) return;
      off();
      locked = !s.editManual({ brief: "偷改" });
      throw new Error("訂閱者壞了");
    });
    expect(() => act(() => confirmAsk(ask, null))).toThrow("訂閱者壞了");
    expect(locked).toBe(true);
    expect(launched()).toEqual([[1, ask.bootId, "zh-TW", [{ kind: "manual", run_id: asked.run_id, id: asked.id, fingerprint: asked.fingerprint,
      attempt_id: expect.any(String), name: "地端AI", brief: "看 ＠x" }]]]);
    act(() => confirmAsk(ask, null));
    await wait(6000);
    expect([launched().length, w.book.created, isLocked(), useDispatchStore.getState().confirming, w.check()]).toEqual([1, 1, false, null, []]);
    expect(manual().text).toEqual({ name: "地端AI", brief: "看 @x" });
  });

  it("還沒寫進去就出錯：不送，沒有鎖住，之後還開得成", async () => {
    const ask = await prepare();
    const { results } = useDispatchStore.getState();
    let error: unknown;
    act(() => {      // 組新狀態時會讀到壞掉的結果。放在同一次更新裡，畫面看不到它
      useDispatchStore.setState({ results: { "manual::壞的": null as never } });
      try { confirmAsk(ask, null); } catch (e) { error = e; }
      useDispatchStore.setState({ results });
    });
    expect(error).toBeInstanceOf(TypeError);
    expect([launched().length, isLocked(), useDispatchStore.getState().confirming]).toEqual([0, false, null]);
    await w.launch("created");
    expect([launched().length, w.book.created, w.check()]).toEqual([1, 1, []]);
  });

  /** 這次開工要寫進 store 的那一筆。 */
  const isOurs = (value: unknown) => typeof value === "object" && value !== null && "attemptId" in value;
  const breaks: Record<string, (seen: () => void) => { mockRestore: () => void }> = {
    組新的清單: (seen) => {
      const real = Object.fromEntries;
      return vi.spyOn(Object, "fromEntries").mockImplementation((entries) => {
        const made = real(entries as Iterable<[string, unknown]>);
        if (!Object.values(made).some(isOurs)) return made;
        seen();
        throw new Error("壞了");
      });
    },
    併進目前的狀態: (seen) => {
      const real = Object.assign;
      return vi.spyOn(Object, "assign").mockImplementation((target: object, ...sources: unknown[]) => {
        const next = sources[1] as { attempts?: object } | undefined;
        if (sources.length !== 2 || !Object.values(next?.attempts ?? {}).some(isOurs)) return real(target, ...sources);
        seen();
        throw new Error("壞了");
      });
    },
  };
  it.each(Object.keys(breaks))("寫入之前的最後一步出錯（%s）：不送，沒有鎖住，之後還開得成", async (what) => {
    const ask = await prepare();
    const confirming: boolean[] = [];
    const spy = breaks[what](() => confirming.push(useDispatchStore.getState().confirming === ask));
    try {
      expect(() => act(() => confirmAsk(ask, null))).toThrow("壞了");
    } finally { spy.mockRestore(); }
    // 判斷有沒有寫進去，靠的是這個前提：動手寫的時候，正在確認的一定還是這一次
    expect(confirming).toEqual([true]);
    expect([launched().length, isLocked(), useDispatchStore.getState().confirming, useDispatchStore.getState().attempts]).toEqual([0, false, null, {}]);
    await w.launch("created");
    expect([launched().length, w.book.created, w.check()]).toEqual([1, 1, []]);
  });

  it("寫入時有訂閱者先開了別的確認、再出錯：這一次照樣送出剛好一次，別的那次不受影響", async () => {
    const ask = await prepare();
    const other = { onSent: vi.fn(), onRefused: vi.fn() };
    const { data } = useDispatchStore.getState();
    const off = useDispatchStore.subscribe((s, before) => {
      if (Object.keys(s.attempts).length === 0 || Object.keys(before.attempts).length > 0) return;
      off();
      askLaunch([data!.runs[0].proposals.items[0]], { opener: document.body, press: null }, other);
      throw new Error("訂閱者壞了");
    });
    expect(() => act(() => confirmAsk(ask, null))).toThrow("訂閱者壞了");
    const { asking, confirming } = useDispatchStore.getState();
    expect([launched().length, asking?.items[0].kind, confirming === asking, other.onRefused.mock.calls]).toEqual([1, "proposal", true, []]);
  });
});

describe("清空第一句話：按下去時重新檢查", () => {
  it("還沒用過的字、已經改過的字、鎖住的時候：都不做", async () => {
    w.type({ brief: "X" });
    w.clear();
    expect(manual().text.brief).toBe("X");
    await w.launch("created");
    w.type({ brief: "Y" });
    w.clear();
    expect(manual().text.brief).toBe("Y");
    w.type({ brief: "X" });
    await w.launch("timeout");
    w.clear();
    expect([manual().text.brief, w.check()]).toEqual(["X", []]);
  });
});

describe("預覽是不是眼前的內容", () => {
  const isCurrent = () => manual().draft !== null && isManualCurrent(manual().draft!.item);
  const hold = () => {
    const releases: (() => void)[] = [];
    const real = vi.mocked(fetchManualDraft).getMockImplementation()!;
    vi.mocked(fetchManualDraft).mockImplementation(async (...args) => { const answer = await real(...args); await new Promise<void>((r) => { releases.push(r); }); return answer; });
    return releases;
  };
  const release = (r: () => void) => act(async () => { r(); });

  it("更新帶原本的編號；失敗就拿掉舊的，改回舊字也不能開始", async () => {
    w.type({ brief: "舊" });
    await w.openDraft();
    expect(isCurrent()).toBe(true);
    w.type({ brief: "新" });
    expect(isCurrent()).toBe(false);
    await w.update();
    expect([vi.mocked(fetchManualDraft).mock.lastCall!.slice(2), isCurrent()]).toEqual([["新", "m1"], true]);
    w.sidecar.isUp = false;
    await w.update();
    w.type({ brief: "舊" });
    expect([manual().draft, manual().draftProblem, isCurrent()]).toEqual([null, "failed", false]);
  });

  it("等回應時又改字：回來的那份照樣顯示，不能開始；改回送出時的字就可以", async () => {
    w.type({ brief: "一" });
    await w.openDraft();
    const releases = hold();
    w.type({ brief: "二" });
    const updating = w.update();
    await wait();
    expect([manual().isUpdating, manual().draft?.sentBrief, isCurrent()]).toEqual([true, "一", false]);
    w.type({ brief: "一" });
    expect(isCurrent()).toBe(false);                 // 更新中，改回舊卡片的字也不行
    w.type({ brief: "三" });
    await release(releases[0]);
    await updating;
    expect([manual().draft?.sentBrief, isCurrent()]).toEqual(["二", false]);
    w.type({ brief: "二" });
    expect(isCurrent()).toBe(true);
  });

  it.each(["再更新一次", "關面板", "換語言", "背景服務換過"])("晚到的回應不算數：%s", async (what) => {
    w.type({ brief: "一" });
    await w.openDraft();
    const releases = hold();
    w.type({ brief: "二" });
    void w.update();
    await wait();
    if (what === "再更新一次") {
      w.type({ brief: "三" });
      void w.update();
      await wait();
      await release(releases[1]);
      expect(manual().draft?.sentBrief).toBe("三");
      await release(releases[0]);
      expect([manual().draft?.sentBrief, isCurrent()]).toEqual(["三", true]);
      return;
    }
    if (what === "關面板") w.closePanel();
    if (what === "換語言") await act(async () => { await i18n.changeLanguage("en"); });
    if (what === "背景服務換過") await w.restart();
    await release(releases[0]);
    expect([manual().draft, manual().isUpdating]).toEqual([null, false]);
  });

  it("太長、忙、連不上：各記各的原因，原文都還在", async () => {
    for (const [brief, isUp, problem] of [["字".repeat(131_073), true, "too_big"], ["x", false, "failed"]] as const) {
      w.type({ brief });
      w.sidecar.isUp = isUp;
      await w.update();
      expect([manual().draftProblem, manual().draft, manual().text.brief === brief]).toEqual([problem, null, true]);
    }
  });
});

describe("名字", () => {
  const typeName = (name: string) => w.type({ name });

  it("停下來一會兒才問，只認最後一次；檢查的不是現在這幾個字就不能用", async () => {
    typeName("地");
    await wait(NAME_CHECK_DELAY_MS - 1);
    typeName("地端AI");
    await wait(NAME_CHECK_DELAY_MS - 1);
    expect([vi.mocked(checkName).mock.calls.length, isNameReady()]).toEqual([0, false]);
    await wait(1);
    expect([vi.mocked(checkName).mock.calls.map((c) => c[1]), isNameReady(), effectiveName()]).toEqual([["地端AI"], true, "地端AI"]);
    typeName("地端AIx");
    expect(isNameReady()).toBe(false);                // 還是上一個名字的結果
  });

  it("先問的晚回來：不蓋掉後問的", async () => {
    const releases: (() => void)[] = [];
    const real = vi.mocked(checkName).getMockImplementation()!;
    vi.mocked(checkName).mockImplementation(async (port, name) => { await new Promise<void>((r) => { releases.push(r); }); return real(port, name); });
    typeName("一");
    await wait(300);
    typeName("二");
    await wait(300);
    await act(async () => { releases[1](); });
    expect(effectiveName()).toBe("二");
    await act(async () => { releases[0](); });
    expect([manual().nameCheck?.raw, isNameReady()]).toEqual(["二", true]);
  });

  it("清空就是沒填：不用問，也不沿用上一次的結果；只有空白的有效名字是空的", async () => {
    typeName("地端AI");
    await wait(300);
    typeName("");
    expect([isNameReady(), effectiveName()]).toEqual([true, ""]);
    await wait(300);
    expect(checkName).toHaveBeenCalledTimes(1);
    typeName("  ");
    expect(isNameReady()).toBe(false);
    await wait(300);
    expect([isNameReady(), effectiveName()]).toEqual([true, ""]);
  });

  it("不合格不能用；問不到也不能用，讀到新的狀態就自動再問一次", async () => {
    typeName("這個名字超過十二個字一定不能用");
    await wait(300);
    expect([isNameReady(), manual().nameCheck]).toEqual([false, { raw: "這個名字超過十二個字一定不能用", name: "", problem: "too_long", max: 12 }]);
    await wait(2000);
    expect(checkName).toHaveBeenCalledTimes(1);        // 不合格的不再問
    w.sidecar.isUp = false;
    typeName("地端AI");
    await wait(300);
    expect([isNameReady(), manual().nameCheck?.problem]).toEqual([false, "unknown"]);
    await wait(6000);
    expect(checkName).toHaveBeenCalledTimes(2);        // 還沒讀到新的狀態
    w.sidecar.isUp = true;
    await wait(2100);
    expect([isNameReady(), effectiveName()]).toEqual([true, "地端AI"]);
  });

  it("回得比讀狀態慢：同一份原文不重疊地問，恢復之後用得上成功的答案", async () => {
    const real = vi.mocked(checkName).getMockImplementation()!;
    let [open, most] = [0, 0];
    vi.mocked(checkName).mockImplementation(async (port, name) => {
      if (vi.mocked(checkName).mock.calls.length === 1) return Promise.reject(new Error("第一次問不到"));
      most = Math.max(most, open += 1);
      await new Promise((r) => { setTimeout(r, 2500); });
      open -= 1;
      return real(port, name);
    });
    typeName("地端AI");
    await wait(300);
    expect([isNameReady(), manual().nameCheck?.problem]).toEqual([false, "unknown"]);
    await wait(6500);
    expect([isNameReady(), effectiveName(), most]).toEqual([true, "地端AI", 1]);
  });

  it("還在問的時候改了字：舊答案立刻不算，新的照常問；改回來也不拿舊的那次充數", async () => {
    const real = vi.mocked(checkName).getMockImplementation()!;
    const releases: (() => void)[] = [];
    vi.mocked(checkName).mockRejectedValueOnce(new Error("問不到"));
    typeName("地端AI");
    await wait(300);
    vi.mocked(checkName).mockImplementation(async (port, name) => { await new Promise<void>((r) => { releases.push(r); }); return real(port, name); });
    await wait(2100);                                  // 重試送出去了，還沒有回應
    expect(releases).toHaveLength(1);
    typeName("別的");
    typeName("地端AI");
    await wait(300);
    expect(releases).toHaveLength(2);
    await act(async () => { releases[0](); });
    expect(isNameReady()).toBe(false);
    await wait(4100);                                  // 舊的那次結束，不能讓人以為現在沒有在問
    expect(releases).toHaveLength(2);
    await act(async () => { releases[1](); });
    expect([isNameReady(), effectiveName()]).toEqual([true, "地端AI"]);
  });

  it("長到背景服務不收：算不合格，不一直重問", async () => {
    const { DispatchError } = await import("./dispatchApi");
    vi.mocked(checkName).mockRejectedValue(new DispatchError("invalid_request", 422));
    typeName("x".repeat(131_073));
    await wait(300);
    expect([isNameReady(), manual().nameCheck?.problem]).toEqual([false, "too_big"]);
    await wait(6000);
    expect(checkName).toHaveBeenCalledTimes(1);
  });

  it("檢查中按不了開始；框開著時改名字，框不作廢，送出的是框上那個", async () => {
    await w.openDraft();
    await wait(1100);
    act(() => { useDispatchStore.getState().editManual({ name: "地端AI" }); scheduleNameCheck(); });
    w.book.text.name = "地端AI";
    const start = () => document.querySelector<HTMLButtonElement>(".dispatch-draft .dispatch-btn-primary")!;
    expect(start().disabled).toBe(true);
    await wait(300);
    expect(start().disabled).toBe(false);
    await w.start();
    const { asking } = useDispatchStore.getState();
    expect(asking!.name).toBe("地端AI");
    act(() => { useDispatchStore.getState().editManual({ name: "後來的" }); });
    await w.go();                                     // 送出的內容由 book 比：帳上仍是開框時的名字
    expect([w.book.sent, w.book.wrong]).toEqual([1, []]);
    expect(manual().text.name).toBe("後來的");
    w.book.text.name = "後來的";
  });
});
