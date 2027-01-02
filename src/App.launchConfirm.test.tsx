// @vitest-environment jsdom
// 開工確認框掛在真的 App 上：1 秒規則、別的框、快捷鍵、`inert` 與焦點一起看。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLayoutEffect, useRef } from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import i18n from "./i18n";
import type { DispatchState } from "./lib/dispatchApi";
import type { Project } from "./lib/sidecar";
import { useFloatNote } from "./lib/useFloatNote";
import { useSteadyButtons } from "./lib/useSteadyButtons";
import en from "./locales/en/dispatch.json";
import { useAppStore } from "./store/useAppStore";
import { useDispatchStore } from "./store/useDispatchStore";
import { fakeLaunchLayout } from "./testing/fakeLayout";

vi.mock("./components/Sidebar", () => ({
  Sidebar: ({ onOpenSettings, onOpenPicker, onSetVaultWorkspace }: { onOpenSettings: () => void; onOpenPicker: () => void; onSetVaultWorkspace?: (p: Project) => void }) => (
    <>
      <button data-testid="settings" onClick={onOpenSettings} />
      <button data-testid="picker" onClick={onOpenPicker} />
      <button data-testid="vault" onClick={() => onSetVaultWorkspace?.({ name: "demo", path: "/p/demo", account: "work", source: "root", root: "/p", recent: null })} />
    </>
  ),
}));
vi.mock("./components/Settings", () => ({
  Settings: ({ onClose, onRerunOnboarding }: { onClose: () => void; onRerunOnboarding: () => void }) => (
    <div className="stub-box"><button data-testid="close-box" onClick={onClose} /><button data-testid="onboarding" onClick={onRerunOnboarding} /></div>),
}));
vi.mock("./components/VaultWorkspaceDialog", () => ({
  VaultWorkspaceDialog: ({ onClose }: { onClose: () => void }) => <div className="stub-box"><button data-testid="close-box" onClick={onClose} /></div>,
}));
vi.mock("./components/Onboarding", () => ({
  Onboarding: ({ onClose }: { onClose: () => void }) => <div className="stub-box"><button data-testid="close-box" onClick={onClose} /></div>,
}));
vi.mock("./components/Terminal", () => ({ Terminal: () => null }));
vi.mock("./components/RelatedFloat", () => ({ RelatedFloat: () => null }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: () => Promise.reject(new Error("no tauri")) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import App from "./App";

const folder = (items: object[]) => ({ status: "ok", truncated: false, skipped: 0, items });
const proposal = (id: string) => ({
  kind: "proposal", run_id: "r1", id, title: id, mtime: 1, state: "pending", blocked: null, maybe_processed: false, fingerprint: id, result: null,
  snapshot: { project_path: "/p/app", account: "work", config_dir: "/c", ws: "w1", session_name: id, preamble: "前言", brief: "內容" },
});
const state = {
  enabled: true, boot_id: "b1", config_readable: true, limits: { per_run: 3, total: 6 }, total_active: 0, inbox: folder([]),
  runs: [{ run_id: "r1", active: true, ended_reason: null, workers: [], proposals: folder([proposal("甲"), proposal("乙")]),
    dispatcher: { session_id: "d1", alive: true, title: "", project_path: "/p/hub", account: "work" } }],
} as unknown as DispatchState;

let launched: string[][];
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const click = (selector: string) => act(async () => { fireEvent.click($(selector)!); });
const agree = () => [...document.querySelectorAll<HTMLButtonElement>(".dispatch-card .dispatch-btn-primary")][0];
const ask = () => act(async () => { fireEvent.click(agree()); });
const box = () => $(".launch-overlay");
const isInert = () => $(".app-root")!.hasAttribute("inert");
const press = (key: string) => {
  const e = new KeyboardEvent("keydown", { key, metaKey: true, cancelable: true, bubbles: true });
  act(() => { window.dispatchEvent(e); });
  return e;
};
const tabs = () => useAppStore.getState().tabs.map((t) => t.kind);

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
  fakeLaunchLayout();
  await i18n.changeLanguage("en");
  launched = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (url.includes("/api/dispatch/state")) return reply(state);
    if (url.endsWith("/api/dispatch/launch")) {
      launched.push((JSON.parse(String(init!.body)) as { items: { id: string }[] }).items.map((i) => i.id));
      return new Promise<Response>(() => {});
    }
    return reply({ claude_found: true });
  }));
  useDispatchStore.setState(useDispatchStore.getInitialState(), true);
  useAppStore.setState({ ...useAppStore.getInitialState(), port: 1, backendStatus: "up",
    config: { version: 1, roots: [], accounts: {}, manual_projects: [], project_overrides: {}, ui: { theme: "nightfall" }, dispatcher_project: "/p/hub" },
    loadProjects: vi.fn(async () => {}) as never,
    bootstrap: vi.fn(async () => { useAppStore.setState({ startup: "ready" }); return { firstRun: false, projectsError: null } as never; }) }, true);
  render(<App />);
  await wait(3000);
  await act(async () => {
    useAppStore.setState({ tabs: [{ id: "one", projectPath: "/p/demo", account: "work", title: "demo", sessionId: "s1", status: "ready", kind: "claude" }] });
    useAppStore.getState().openDispatch();
  });
  await wait(4000);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("框一成立就能確認：自己打開的框不會擋掉自己，1 秒規則還在算也一樣", async () => {
  await ask();
  expect(useAppStore.getState().modalOpen).toBe(true);
  expect(useDispatchStore.getState().isMoving).toBe(true);
  expect(useAppStore.getState().isCovered).toBe(false);
  await click(".launch-go");
  expect(launched).toEqual([["甲"]]);
});

it("框開著很久、輪詢好幾次：不會自己關，仍可確認", async () => {
  await ask();
  await wait(20_000);
  expect([box() !== null, launched]).toEqual([true, []]);
  await click(".launch-go");
  expect(launched).toEqual([["甲"]]);
});

describe("別的框經過 App 真的開關（框的內容多半是替身）：確認框作廢，關掉之後也不會回來", () => {
  it.each<[string, () => Promise<unknown>]>([
    ["設定頁", () => click("[data-testid=settings]")],
    ["專案搜尋", () => click("[data-testid=picker]")],
    ["保險室對話框", () => click("[data-testid=vault]")],
    ["關分頁確認框", () => act(async () => { useAppStore.setState({ pendingCloseTabId: "one" }); })],
    ["設定頁再到精靈", async () => { await click("[data-testid=settings]"); await click("[data-testid=onboarding]"); }],
  ])("%s", async (name, show) => {
    await ask();
    expect(box()).not.toBeNull();
    await show();
    expect(useAppStore.getState().isCovered).toBe(true);
    expect(box()).toBeNull();
    await ask();                                            // 蓋著的時候也打不開
    expect(box()).toBeNull();
    if ($("[data-testid=close-box]")) await click("[data-testid=close-box]");
    else await act(async () => { fireEvent.keyDown(window, { key: "Escape" }); });
    await wait(2000);
    expect([name, useAppStore.getState().isCovered, box()]).toEqual([name, false, null]);
    expect(launched).toEqual([]);
  });
});

describe("背景", () => {
  it.each<[string, () => Promise<unknown>]>([
    ["取消", () => click(".launch-cancel")],
    ["Esc", () => act(async () => { fireEvent.keyDown(window, { key: "Escape" }); })],
    ["確認", () => click(".launch-go")],
  ])("框開著時主畫面是 inert、modalOpen 是真；用%s關掉後都恢復", async (_name, close) => {
    expect([isInert(), useAppStore.getState().modalOpen]).toEqual([false, false]);
    await ask();
    expect([isInert(), useAppStore.getState().modalOpen]).toEqual([true, true]);
    expect($(".app-root")!.contains(box())).toBe(false);
    await close();
    expect([box(), isInert(), useAppStore.getState().modalOpen]).toEqual([null, false, false]);
  });

  it("關框之後焦點馬上回到按下去的那一顆，不必等 1 秒", async () => {
    await ask();
    await act(async () => { fireEvent.keyDown(window, { key: "Escape" }); });
    expect(useDispatchStore.getState().isMoving).toBe(true);
    expect(document.activeElement).toBe(agree());
  });

  it("點框外面的暗色區域：不關", async () => {
    await ask();
    await click(".launch-overlay");
    expect(box()).not.toBeNull();
  });
});

describe("快捷鍵：沒有框時會作用，框開著時吃掉但不做事，關掉後又會", () => {
  const isPicker = () => useAppStore.getState().isCovered;
  it.each<[string, () => unknown, () => void]>([
    ["1", () => useAppStore.getState().activeTabId === "one", () => useAppStore.getState().openDispatch()],
    ["w", () => !tabs().includes("dispatch"), () => useAppStore.getState().openDispatch()],
    ["t", isPicker, () => { fireEvent.keyDown(window, { key: "Escape" }); }],
    [",", isPicker, () => { fireEvent.click($("[data-testid=close-box]")!); }],
    ["r", () => $(".app-toast") !== null, () => {}],
  ])("Cmd+%s", async (key, hasActed, undo) => {
    const works = async () => {
      expect(press(key).defaultPrevented).toBe(true);
      const did = hasActed();
      if (did) await act(async () => undo());
      await wait(4000);
      return did;
    };
    expect(await works()).toBe(true);
    await ask();
    expect(box()).not.toBeNull();
    expect(press(key).defaultPrevented).toBe(true);
    expect([hasActed(), box() !== null]).toEqual([false, true]);
    await click(".launch-cancel");
    await wait(2000);
    expect(await works()).toBe(true);
  });
});

it("框上的字用目前的語言", async () => {
  await ask();
  expect(box()!.textContent).toContain(en.confirm.go);
  expect(box()!.textContent).toContain(en.card.request_id);
});

// 票 90：按鈕沒有移動，是蓋在上面的東西自己出現或消失。都用假時鐘，差 1 毫秒也分得出來
describe("浮在面板上的東西自己出現、消失：會改寫紀錄的操作停 1 秒", () => {
  const isPaused = () => useDispatchStore.getState().isMoving;
  const permission = (permissionError: boolean) => act(async () => { useAppStore.setState({ permissionError }); });
  const box1 = () => $(".dispatch-pick input") as HTMLInputElement;
  const toast = () => $(".app-toast");
  /** 剛好停 1000 毫秒：999 還停著，勾了也不算；1000 就恢復。 */
  const pausedForOneSecond = async () => {
    expect([isPaused(), box1().disabled]).toEqual([true, true]);
    await wait(999);
    expect([isPaused(), box1().disabled]).toEqual([true, true]);
    await act(async () => { box1().click(); });
    expect(box1().checked).toBe(false);
    await wait(1);
    expect([isPaused(), box1().disabled]).toEqual([false, false]);
  };

  it("小提示：出現停一次，1.5 秒後自己消失再停一次", async () => {
    press("r");
    expect(toast()).not.toBeNull();
    await pausedForOneSecond();
    await wait(499);
    expect([toast() !== null, isPaused()]).toEqual([true, false]);
    await wait(1);
    expect(toast()).toBeNull();
    await pausedForOneSecond();
  });

  it("連按兩次 Cmd+R：照小提示真的消失的那一刻起算，晚到的計時不會再停一次、也不會提早恢復", async () => {
    press("r");
    await wait(1200);
    press("r");
    await wait(300);
    expect(toast()).toBeNull();
    await pausedForOneSecond();
    await wait(300);
    expect(isPaused()).toBe(false);
  });

  it.each<[string, Partial<ReturnType<typeof useAppStore.getState>>, Partial<ReturnType<typeof useAppStore.getState>>]>([
    ["沒有權限", { permissionError: true }, { permissionError: false }],
    ["找不到 Claude", { claudeFound: false }, { claudeFound: true }],
  ])("橫幅「%s」：沒有小提示，自己出現、消失各停 1 秒", async (_name, on, off) => {
    for (const next of [on, off]) {
      await act(async () => { useAppStore.setState(next); });
      expect(toast()).toBeNull();
      await pausedForOneSecond();
    }
  });

  it("橫幅「背景服務斷線」：出現、恢復之後收掉，各停 1 秒", async () => {
    for (const backendStatus of ["down", "up"] as const) {      // 斷線時勾選框另外有別的原因停用，所以只看這個旗標
      await act(async () => { useAppStore.setState({ backendStatus }); });
      expect([$(".app-banner--error") !== null, isPaused()]).toEqual([backendStatus === "down", true]);
      await wait(999);
      expect(isPaused()).toBe(true);
      await wait(1);
      expect(isPaused()).toBe(false);
    }
  });

  it("底部橫幅一條變兩條、兩條變一條，各停 1 秒", async () => {
    cleanup();
    useAppStore.setState({ bootstrap: vi.fn(async () => { useAppStore.setState({ startup: "ready" }); return { firstRun: false, projectsError: "壞了" } as never; }) });
    render(<App />);
    await wait(6000);                                      // 啟動畫面收掉、面板剛出現的那 1 秒都過了
    const bars = () => document.querySelectorAll(".app-banner--warning-bottom").length;
    expect([bars(), isPaused()]).toEqual([1, false]);
    await permission(true);
    expect(bars()).toBe(2);
    await pausedForOneSecond();
    await permission(false);
    expect(bars()).toBe(1);
    await pausedForOneSecond();
  });

  it("停到一半又有一個消失：從最後一次重新算", async () => {
    await permission(true);
    await wait(1100);
    press("r");
    await wait(1400);
    await permission(false);
    await wait(100);
    expect([toast(), isPaused()]).toEqual([null, true]);
    await pausedForOneSecond();
  });

  it("四種會改寫紀錄的都擋得住，恢復之後都正常：勾選、看過了、沒看過新版的較早請求、清空第一句話", async () => {
    const renewed = { ...proposal("乙"), fingerprint: "乙2" };
    const old = { ...proposal("舊"), kind: "inbox", run_id: "new", maybe_processed: true, fingerprint: "舊1" };
    let shown: object = state;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(url.includes("/api/dispatch/state") ? shown : { claude_found: true }))));
    const showing = async (proposals: object[], inbox: object[]) => {
      shown = { ...state, inbox: folder(inbox), runs: [{ ...state.runs[0], proposals: folder(proposals) }] };
      await wait(2000);
    };
    await showing([proposal("甲"), proposal("乙")], [old]);
    await click(".dispatch-earlier");
    await showing([proposal("甲"), renewed], [{ ...old, fingerprint: "舊2" }]);
    await act(async () => {
      useAppStore.setState((s) => ({ config: { ...s.config!, dispatcher_project: "" } }));
      useDispatchStore.setState((s) => ({ manual: { ...s.manual, text: { name: "", brief: "用過的" }, launchedBrief: "用過的" } }));
    });
    await permission(true);
    await wait(1100);
    const seen = () => useDispatchStore.getState().seen;
    const buttons = () => ["pick:", "seen:", "ask:", "clear-first"].map((name) => $(`[data-guard^="${name}"]`) as HTMLButtonElement);
    const before = [...buttons()];
    expect(before.map((b) => b.disabled)).toEqual([false, false, false, false]);
    const was = JSON.stringify(seen());
    await permission(false);
    expect(buttons().map((b) => b.disabled)).toEqual([true, true, true, true]);
    for (const b of buttons()) await act(async () => { b.click(); });
    expect([box1().checked, JSON.stringify(seen()) === was, box(), useDispatchStore.getState().manual.text.brief]).toEqual([false, true, null, "用過的"]);
    await wait(1000);
    const [pick, read, , clear] = buttons();
    await act(async () => { pick.click(); });
    expect(box1().checked).toBe(true);
    await wait(1000);
    await act(async () => { read.click(); });
    expect(seen()["b1:proposal:r1:乙"]).toBe("乙2");
    await wait(1000);
    await act(async () => { clear.click(); });
    expect(useDispatchStore.getState().manual.text.brief).toBe("");
    await wait(1000);
    await act(async () => { buttons()[2].click(); });
    expect([box() !== null, seen()["b1:inbox::舊"]]).toEqual([true, "舊2"]);
  });

  it("確認框開著時小提示消失：框不關，照樣確認得了", async () => {
    press("r");
    await ask();
    await wait(2000);
    expect([toast(), box() !== null]).toEqual([null, true]);
    await click(".launch-go");
    expect(launched).toEqual([["甲"]]);
  });

  it("移除的同一次更新裡就停用：先通知、再移除、接著停用，這一段同步工作一結束就看得到已經停著", async () => {
    press("r");
    await wait(1490);
    const order: string[] = [];
    const remove = Node.prototype.removeChild;
    vi.spyOn(Node.prototype, "removeChild").mockImplementation(function <T extends Node>(this: Node, child: T): T {
      if ((child as Node) === toast()) {
        order.push("移除");
        queueMicrotask(() => order.push(isPaused() ? "看：停著" : "看：還沒停"));      // 排在任何「晚一點才停」的前面
      }
      return remove.call(this, child) as T;
    });
    const offs = [
      useAppStore.subscribe((s, before) => { if (s.floatChanges !== before.floatChanges) order.push("通知"); }),
      useDispatchStore.subscribe((s, before) => { if (s.isMoving && !before.isMoving) order.push("停用"); }),
    ];
    await wait(10);
    offs.forEach((off) => off());
    expect(order).toEqual(["通知", "移除", "停用", "看：停著"]);
  });

  // 上面那條等整段同步工作結束才看，那時晚一個階段才停的也已經停了。這裡在同一次更新的 layout effect 裡看
  it("在畫出來之前就已經停用：排在面板後面的 layout effect 看得到", async () => {
    cleanup();
    const seen: boolean[] = [];
    function Panel() {
      const page = useRef<HTMLDivElement>(null);
      useSteadyButtons(page, true);
      const changes = useAppStore((s) => s.floatChanges);
      useLayoutEffect(() => { seen.push(isPaused()); }, [changes]);
      return <div ref={page}><button data-guard="pick:x" /></div>;
    }
    function Float() {
      useFloatNote("x");
      return null;
    }
    const page = (isShown: boolean) => <><Panel />{isShown && <Float />}</>;
    const { rerender } = render(page(true));
    await wait(1100);
    expect(isPaused()).toBe(false);
    seen.length = 0;
    rerender(page(false));
    expect(seen).toEqual([true]);
  });
});
