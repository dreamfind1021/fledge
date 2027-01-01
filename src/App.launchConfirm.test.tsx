// @vitest-environment jsdom
// 開工確認框掛在真的 App 上：1 秒規則、別的框、快捷鍵、`inert` 與焦點一起看。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import i18n from "./i18n";
import type { DispatchState } from "./lib/dispatchApi";
import type { Project } from "./lib/sidecar";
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
  expect(box()).not.toBeNull();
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
