// @vitest-environment jsdom
// 新的總調度的兩格：每一種狀態下看不看得到、改不改得動、選不選得到，以及和預覽、確認框怎麼配合。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, within } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../lib/dispatchApi", async (original) => ({
  ...(await original<typeof import("../lib/dispatchApi")>()),
  fetchDispatchState: vi.fn(), postLaunch: vi.fn(), settleAttempt: vi.fn(), fetchManualDraft: vi.fn(), checkName: vi.fn(),
}));

import i18n from "../i18n";
import { checkName, DispatchError, fetchManualDraft, postLaunch } from "../lib/dispatchApi";
import en from "../locales/en/dispatch.json";
import zh from "../locales/zh-TW/dispatch.json";
import { useAppStore } from "../store/useAppStore";
import { useDispatchStore } from "../store/useDispatchStore";
import { manualWorldHooks } from "../testing/manualTextSuite";
import { fields, openWorld, START, wait, type World } from "../testing/manualWorld";
import { Sidebar } from "./Sidebar";

manualWorldHooks();
let w: World;
beforeEach(async () => { w = await openWorld(); });
afterEach(() => w.close());

const store = () => useDispatchStore.getState();
const $ = <T extends HTMLElement = HTMLButtonElement>(selector: string) => document.querySelector<T>(selector);
const panel = () => $<HTMLElement>("[data-testid=dispatch-panel]")!;
const button = (name: string) => within(panel()).queryByRole<HTMLButtonElement>("button", { name });
const click = async (el: HTMLElement | null) => { await act(async () => { fireEvent.click(el!, { detail: 1, clientX: 700, clientY: 130 }); }); };
const said = () => panel().textContent!;
/** 真的在格子裡改字。 */
const typeFirst = (value: string) => { act(() => { fireEvent.change(fields().first!, { target: { value } }); }); w.book.text.brief = value; };
const typeName = (value: string) => { act(() => { fireEvent.change(fields().name!, { target: { value } }); }); w.book.text.name = value; };
const start = () => $(START);
const update = () => button(zh.new.update);
const clear = () => button(zh.new.clear_first);
const drafts = () => vi.mocked(fetchManualDraft).mock.calls.map((c) => c.slice(2));
const shownBrief = () => $<HTMLElement>(".dispatch-draft article pre")?.textContent;
/** 選得到全文，也就複製得走。 */
const expectSelectable = (text: string, isReadOnly = false) => {
  const { first } = fields();
  expect([first!.disabled, first!.readOnly]).toEqual([false, isReadOnly]);
  first!.focus();
  expect(document.activeElement).toBe(first);
  first!.setSelectionRange(0, text.length);
  expect(first!.value.slice(first!.selectionStart, first!.selectionEnd)).toBe(text);
};

describe("第一句話在哪裡都拿得到", () => {
  it("正常：打開就有兩格，名稱說得出可以不填；沒有動過就直接可以開始", async () => {
    await w.openDraft();
    await wait(1100);
    expect(within(panel()).getByLabelText(zh.new.name)).toBe(fields().name);
    expect(within(panel()).getByLabelText(zh.new.first)).toBe(fields().first);
    expect([start()!.disabled, update(), clear()]).toEqual([false, null, null]);
    expectSelectable("");
  });

  it.each<[string, () => Promise<void>]>([
    ["開成之後", () => w.launch("created")], ["沒開成", () => w.launch("failed")], ["失聯", () => w.launch("start_lost")],
  ])("%s：字還在，改得動", async (_name, launch) => {
    w.type({ name: "地端AI", brief: "第一行\n第二行" });
    await launch();
    if (fields().first === null) await w.toggleDraft();
    expectSelectable("第一行\n第二行");
    expect(fields().name!.value).toBe("地端AI");
  });

  it.each<[string, string, () => void, string]>([
    ["讀取中", "x", () => { vi.mocked(fetchManualDraft).mockReturnValue(new Promise(() => {})); }, zh.loading],
    ["連不上", "x", () => { vi.mocked(fetchManualDraft).mockRejectedValue(new DispatchError(null, 0)); }, zh.new.failed],
    ["忙", "x", () => { vi.mocked(fetchManualDraft).mockRejectedValue(new DispatchError("busy", 503)); }, zh.new.busy],
    ["8,001 字", "字".repeat(8001), () => {}, zh.code.brief_too_long_manual],
    ["131,073 字", "字".repeat(131_073), () => {}, zh.new.too_big],
  ])("拿不到預覽（%s）：說得出原因，字還能改、能選；關面板再打開也一樣", async (_name, brief, arrange, says) => {
    w.type({ brief });
    arrange();
    await w.openDraft();
    expect(said()).toContain(says);
    expect(start()).toBeNull();
    expectSelectable(brief);
    w.closePanel();
    await w.openPanel();
    await w.openDraft();
    expectSelectable(brief);
    typeFirst("改短");
    expect(store().manual.text.brief).toBe("改短");
  });

  it("結果不明：打得開，兩格唯讀但選得到；沒有開始、更新、清空，用過了的提醒可以留著", async () => {
    w.type({ name: "地端AI", brief: "X" });
    await w.launch("created");
    await w.launch("timeout");
    for (let again = 0; again < 2; again++) {
      expectSelectable("X", true);
      expect(fields().name!.readOnly).toBe(true);
      expect([start(), update(), clear()]).toEqual([null, null, null]);
      expect(said()).toContain(zh.new.used);
      expect(said()).toContain(zh.status.unknown);
      expect($(".dispatch-new")!.disabled).toBe(false);
      if (again === 0) { w.closePanel(); await w.openPanel(); await w.openDraft(); }
    }
    expect(drafts()).toHaveLength(2);
  });

  it("結果不明、又斷線、又沒有專案：仍是唯讀優先，選得到", async () => {
    w.type({ brief: "X" });
    await w.launch("timeout");
    await w.disconnect();
    expectSelectable("X", true);
    await w.setProject(false);
    expect(said()).toContain(zh.new.kept);
    expectSelectable("X", true);
  });

  it("太舊、斷線：可以改字，不能更新也不能開始", async () => {
    w.type({ brief: "X" });
    await w.openDraft();
    await wait(1100);
    await w.disconnect();
    expect($(".dispatch-new")!.disabled).toBe(false);
    expect(start()!.disabled).toBe(true);
    typeFirst("Y");
    expect([store().manual.text.brief, start(), update()!.disabled]).toEqual(["Y", null, true]);
    expectSelectable("Y");
  });

  const stuck: Record<string, () => Promise<void>> = {
    背景服務正在重啟: async () => { w.sidecar.isUp = false; act(() => { useAppStore.setState({ backendStatus: "restarting" }); store().resetForSidecar(); }); await wait(); },
    沒設定總調度專案: () => w.setProject(false),
    功能沒啟用: () => w.setEnabled(false),
  };
  it.each(Object.keys(stuck))("%s：直接列出「保留的內容」，沒有更新與開始；沒有字就不列", async (what) => {
    await stuck[what]();
    expect([fields().first, said().includes(zh.new.kept)]).toEqual([null, false]);
    act(() => { w.type({ brief: "X" }); });
    expect(said()).toContain(zh.new.kept);
    expect([start(), update()]).toEqual([null, null]);
    expectSelectable("X");
  });

  it("第一次讀取就失敗：寫過的字也看得到", async () => {
    w.close();
    w = await openWorld({ isUp: false });
    act(() => { w.type({ brief: "X" }); });
    expect(store().data).toBeNull();
    expect(said()).toContain(zh.new.kept);
    expectSelectable("X");
  });

  it("「保留的內容」刪到空，繼續打字：同一格，不會打到一半不見；離開這個狀態才收", async () => {
    act(() => { w.type({ brief: "X" }); });
    await w.setProject(false);
    const { first } = fields();
    first!.focus();
    typeFirst("");
    expect(fields().first).toBe(first);
    await w.setEnabled(false);                       // 原因換了一個，還是同一格
    expect(fields().first).toBe(first);
    typeFirst("新的");
    expect([fields().first, document.activeElement, store().manual.text.brief]).toEqual([first, first, "新的"]);
    typeFirst("");
    await w.setEnabled(true);
    await w.setProject(true);
    expect(fields().first).toBeNull();
    await w.setProject(false);
    expect(fields().first).toBeNull();
  });

  it("側欄的入口：本來會消失的時候，還有字就留著", async () => {
    await w.setProject(false);
    await w.setEnabled(false);
    const ui = render(<Sidebar onOpenPicker={() => {}} onOpenSettings={() => {}} onSetVaultWorkspace={() => {}} />);
    const entry = () => ui.container.querySelector(".dispatch-entry");
    expect(entry()).toBeNull();
    act(() => { w.type({ brief: " " }); });           // 只看是不是空字串
    expect(entry()).not.toBeNull();
    act(() => { w.type({ brief: "" }); });
    expect(entry()).toBeNull();
    ui.unmount();
  });
});

describe("改第一句話", () => {
  const ready = async (brief = "舊的") => { w.type({ brief }); await w.openDraft(); await wait(1100); };

  it("改了：開始換成更新內容，說明下面是更新前的；更新帶原本的編號，看到新的全文後開始才回來", async () => {
    await ready();
    typeFirst("新的 @x\n第二行");
    expect(start()).toBeNull();
    expect(said()).toContain(zh.new.edited);
    expect(shownBrief()).toBe("舊的");
    await click(update());
    expect(drafts()).toEqual([["舊的", undefined], ["新的 @x\n第二行", "m1"]]);
    expect(shownBrief()).toBe("新的 ＠x\n第二行");
    expect([start()!.disabled, update(), said().includes(zh.new.edited)]).toEqual([false, null, false]);
  });

  it("卡片上叫「第一句話」，不叫交接內容；沒寫的時候也是", async () => {
    await ready("一\n二");
    const card = () => $<HTMLElement>(".dispatch-draft article")!;
    expect(card().textContent).toContain("第一句話：3 字、2 行");
    expect(within(card()).getByLabelText(zh.card.brief_label_manual)).not.toBeNull();
    expect(card().textContent).not.toContain(zh.card.brief_label);
    typeFirst("");
    await click(update());
    expect(card().textContent).toContain(zh.card.no_brief_manual);
  });

  it("改了又改回來：開始直接回來，沒有多要一份", async () => {
    await ready();
    typeFirst("別的");
    typeFirst("舊的");
    expect(start()!.disabled).toBe(false);
    expect(drafts()).toHaveLength(1);
  });

  it("更新失敗後改回舊字：沒有開始，要再更新", async () => {
    await ready();
    typeFirst("新的");
    w.sidecar.isUp = false;
    await click(update());
    typeFirst("舊的");
    expect([start(), shownBrief(), said().includes(zh.new.failed)]).toEqual([null, undefined, true]);
    w.sidecar.isUp = true;
    await click(update());
    expect([start()!.disabled, shownBrief()]).toEqual([false, "舊的"]);
  });

  it.each([["", "只有空白", " \n "], ["＠x", "小老鼠", "@x"]])("更新後可以開始，那一格的原文不變（整理成「%s」）：%s", async (kept, _name, raw) => {
    await ready();
    typeFirst(raw);
    await click(update());
    expect(start()!.disabled).toBe(false);
    expect([fields().first!.value, shownBrief()]).toEqual([raw, kept === "" ? "前言" : kept]);      // 沒有第一句話時，第一個方塊是前言
  });

  it("換版：預覽整張重來，捲回最上面、前言收起；輸入框是同一格，焦點還在", async () => {
    await ready("第一版");
    const { first } = fields();
    const text = $<HTMLElement>(".dispatch-draft article pre")!;
    $<HTMLDetailsElement>(".dispatch-draft details")!.open = true;
    first!.focus();
    typeFirst("第二版");
    await click(update());
    expect($(".dispatch-draft article pre")).not.toBe(text);
    expect($<HTMLDetailsElement>(".dispatch-draft details")!.open).toBe(false);
    expect([fields().first, document.activeElement]).toEqual([first, first]);
  });

  it("得到同一份快照的不重來：@ 換成 ＠", async () => {
    await ready("看 @x");
    const details = $<HTMLDetailsElement>(".dispatch-draft details")!;
    details.open = true;
    typeFirst("看 ＠x");
    await click(update());
    expect([$(".dispatch-draft details"), details.open, start()!.disabled]).toEqual([details, true, false]);
  });

  it("連按更新內容：第二下最多打開確認框，不會開工", async () => {
    await ready();
    typeFirst("新的");
    await click(update());
    await click(start());
    expect($(".launch-overlay")).not.toBeNull();
    expect(postLaunch).not.toHaveBeenCalled();
  });

  it("按 Enter、組字中按 Enter 都不送出任何東西；組字一結束就按更新，送出的是組好的字", async () => {
    await ready();
    const asked = drafts().length;
    for (const el of [fields().name!, fields().first!]) {
      expect(el.closest("form")).toBeNull();
      for (const init of [{ key: "Enter" }, { key: "Enter", isComposing: true, keyCode: 229 }, { key: "Enter", metaKey: true }]) act(() => { fireEvent.keyDown(el, init); });
    }
    expect([drafts().length, store().asking]).toEqual([asked, null]);
    const { first } = fields();
    act(() => { fireEvent.compositionStart(first!); });
    typeFirst("ㄓㄨㄥ");
    typeFirst("中");
    act(() => { fireEvent.compositionEnd(first!); });
    await click(update());
    expect([fields().first, drafts()[asked][0], shownBrief()]).toEqual([first, "中", "中"]);
  });
});

describe("名字", () => {
  const ready = async () => { await w.openDraft(); await wait(1100); };

  it("只改名字：不用更新；檢查完才能開始", async () => {
    await ready();
    typeName("地端AI");
    expect([update(), start()!.disabled]).toEqual([null, true]);
    await wait(300);
    expect([start()!.disabled, drafts().length]).toEqual([false, 1]);
    typeName("地端AI2");                                  // 上一個名字的結果不能拿來用
    expect(start()!.disabled).toBe(true);
  });

  it.each(["too_long", "multiline", "control", "special"] as const)("不能用（%s）：說得出原因，不能開始；改好就可以", async (problem) => {
    await ready();
    vi.mocked(checkName).mockResolvedValueOnce({ name: "", problem, max: 12 });
    typeName("不好的名字");
    await wait(300);
    expect(said()).toContain(zh.new[`name_${problem}`].replace("{{max}}", "12"));
    expect(start()!.disabled).toBe(true);
    typeName("好名字");
    expect(said()).not.toContain(zh.new[`name_${problem}`].replace("{{max}}", "12"));      // 說的是上一個名字，先收掉
    await wait(300);
    expect(start()!.disabled).toBe(false);
  });

  it("問不到：說現在沒辦法檢查；讀到新的狀態就自動再問。長到不收的說太長", async () => {
    await ready();
    vi.mocked(checkName).mockRejectedValueOnce(new DispatchError(null, 0));
    typeName("地端AI");
    await wait(300);
    expect([said().includes(zh.new.name_unknown), start()!.disabled]).toEqual([true, true]);
    await wait(2000);
    expect([said().includes(zh.new.name_unknown), start()!.disabled]).toEqual([false, false]);
    vi.mocked(checkName).mockRejectedValueOnce(new DispatchError("invalid_request", 422));
    typeName("x".repeat(200));
    await wait(300);
    expect([said().includes(zh.new.name_too_big), start()!.disabled]).toEqual([true, true]);
  });

  it("清空名字：立刻可以開始，送出的是空的", async () => {
    await ready();
    typeName("這個名字超過十二個字一定不能用");
    await wait(300);
    typeName("");
    expect(start()!.disabled).toBe(false);
    await w.start();
    await w.go();
    expect(vi.mocked(postLaunch).mock.calls[0][3][0]).toMatchObject({ kind: "manual", name: "", brief: "" });
  });
});

describe("用過了的提醒", () => {
  it("開成後出現，改字消失、改回又出現，只改名字仍出現；清空只清第一句話", async () => {
    w.type({ name: "地端AI", brief: "X" });
    await w.openDraft();
    expect(said()).not.toContain(zh.new.used);
    await w.launch("created");
    expect(fields().first).toBeNull();                   // 開成就收起來
    await w.openDraft();
    expect(said()).toContain(zh.new.used);
    typeFirst("XY");
    expect([said().includes(zh.new.used), clear()]).toEqual([false, null]);
    typeFirst("X");
    typeName("新名字");
    expect(said()).toContain(zh.new.used);
    await wait(1100);                                    // 剛出現的按鈕要停一下才能按
    await click(clear());
    expect(store().manual.text).toEqual({ name: "新名字", brief: "" });
    expect([said().includes(zh.new.used), clear()]).toEqual([false, null]);
  });

  it("過時的按鈕：畫面還沒重畫就鎖住、或已經改了字，按下去都不做", async () => {
    w.type({ brief: "X" });
    await w.launch("created");
    await w.openDraft();
    await wait(1100);                                    // 等按鈕能按：這裡看的是原文與鎖定，不是「剛移動過」
    const stale = clear()!;
    act(() => {
      expect([stale.disabled, store().isMoving]).toEqual([false, false]);
      store().editManual({ brief: "還沒用過" });
      stale.click();
    });
    expect(store().manual.text.brief).toBe("還沒用過");
    act(() => { store().editManual({ brief: "X" }); });
    await wait(1100);
    const again = clear()!;
    act(() => {
      expect([again.disabled, store().isMoving]).toEqual([false, false]);
      useDispatchStore.setState({ attempts: { "manual::z": { item: { kind: "manual", run_id: "z", id: "z" }, phase: "sending" } as never } });
      again.click();
    });
    expect(store().manual.text.brief).toBe("X");
    act(() => { useDispatchStore.setState({ attempts: {} }); });
  });
});

describe("清空第一句話：不是刻意按的不算", () => {
  const used = async () => { w.type({ brief: "X" }); await w.launch("created"); await w.openDraft(); await wait(1100); };
  const flags: Record<string, (isOn: boolean) => void> = {
    面板被蓋住: (isCovered) => useAppStore.setState({ isCovered }),
    按鈕剛移動過: (isMoving) => useDispatchStore.setState({ isMoving }),
  };

  it.each(Object.keys(flags))("%s：停用，按了字還在；過了就能清", async (what) => {
    await used();
    act(() => flags[what](true));
    expect(clear()!.disabled).toBe(true);
    await click(clear());
    expect(store().manual.text.brief).toBe("X");
    act(() => flags[what](false));
    expect(clear()!.disabled).toBe(false);
    await click(clear());
    expect(store().manual.text.brief).toBe("");
  });

  it.each(Object.keys(flags))("%s，畫面還沒跟上：按下去時重新看，字還在", async (what) => {
    await used();
    const stale = clear()!;
    act(() => {
      flags[what](true);
      expect(stale.disabled).toBe(false);                // 還是上一個畫面的按鈕
      stale.click();
    });
    expect(store().manual.text.brief).toBe("X");
    act(() => flags[what](false));
  });

  it("剛出現的那一秒按不了：手可能是照上一個畫面按的", async () => {
    await used();
    await w.setProject(false);                           // 「保留的內容」沒有開始與更新：冒出來的只有這一顆
    typeFirst("XY");
    await wait(1100);
    typeFirst("X");
    await wait();
    expect([store().isMoving, clear()!.disabled]).toEqual([true, true]);
    await wait(1100);
    expect(clear()!.disabled).toBe(false);
  });
});

describe("確認框", () => {
  const box = () => $<HTMLElement>(".launch-overlay")!;
  const facts = () => [...box().querySelectorAll("dt")].map((dt) => [dt.textContent, dt.nextElementSibling!.textContent]);
  const open = async () => { await w.openDraft(); await wait(1100); await w.start(); };

  it("有名字才有「任務名稱」，和專案、帳號並列；名字裡的特殊寫法照原樣", async () => {
    await open();
    expect(facts().map(([name]) => name)).toEqual([zh.card.project, zh.card.account]);
    await w.cancel();
    typeName("{{id}} $t(x)");
    await wait(1100);
    await w.start();
    expect(facts()).toEqual([[zh.confirm.name, "{{id}} $t(x)"], [zh.card.project, "/p/app"], [zh.card.account, "work"]]);
  });

  it("名字與提醒都是開框那一刻的，之後不變", async () => {
    w.type({ name: "地端AI", brief: "X" });
    await w.launch("created");
    await open();
    expect(box().textContent).toContain(zh.new.used);
    act(() => { store().editManual({ name: "後來的" }); useDispatchStore.setState((s) => ({ manual: { ...s.manual, launchedBrief: "別的" } })); });
    expect([facts()[0][1], box().textContent!.includes(zh.new.used)]).toEqual(["地端AI", true]);
    await w.go();
    expect(vi.mocked(postLaunch).mock.calls[1][3][0].name).toBe("地端AI");
    act(() => { store().editManual({ name: "地端AI" }); });
    w.book.wrong.length = 0;
  });

  it("沒用過的不提醒；提醒不跟著清單捲", async () => {
    w.type({ brief: "X" });
    await open();
    expect(box().textContent).not.toContain(zh.new.used);
    await w.go();
    await open();
    const note = [...box().querySelectorAll(".launch-warn")].find((el) => el.textContent === zh.new.used)!;
    expect(note.closest(".launch-list")).toBeNull();
  });
});

describe("有結果之後", () => {
  it("沒開成、可以再來：用新的編號重新要一份，原因留著", async () => {
    w.type({ brief: "X" });
    await w.launch("failed");
    expect(drafts()).toEqual([["X", undefined], ["X", undefined]]);
    expect(store().manual.draft!.item.id).toBe("m2");
    expect(said()).toContain(zh.code.spawn_failed);
  });

  it("失聯：不自己重新要，警告留著；使用者可以自己再要", async () => {
    w.type({ brief: "X" });
    await w.launch("start_lost");
    expect(drafts()).toHaveLength(1);
    expect(said()).toContain(zh.code.start_lost);
    await click(update());
    expect(store().manual.draft!.item.id).toBe("m2");
    expect(said()).toContain(zh.code.start_lost);
  });

  it.each(["created", "failed"] as const)("面板關著時得到結果（%s）：不為它要新的；再打開拿到的是新編號", async (outcome) => {
    w.type({ brief: "X" });
    await w.launch("timeout");
    w.closePanel();
    await w.late(outcome);
    expect(drafts()).toHaveLength(1);
    await w.openPanel();
    expect([fields().first, drafts().length]).toEqual([null, 1]);
    await w.openDraft();
    expect(store().manual.draft!.item.id).toBe("m2");
  });
});

it("英文介面也一樣：每一句都換成英文", async () => {
  await act(async () => { await i18n.changeLanguage("en"); });
  await wait(2100);
  await w.openDraft();
  for (const key of ["name", "first"] as const) expect(within(panel()).getByLabelText(en.new[key])).not.toBeNull();
  typeFirst("changed");
  expect(said()).toContain(en.new.edited);
  expect(button(en.new.update)).not.toBeNull();
});
