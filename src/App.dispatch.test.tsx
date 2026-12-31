// @vitest-environment jsdom
// 真的 App、真的調度面板、真的專案搜尋與關閉確認框：框開著的時候，用鍵盤走得到的地方不能開工。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import i18n from "./i18n";
import type { DispatchState } from "./lib/dispatchApi";
import { askLaunch } from "./lib/dispatchLaunch";
import { NAMES, nameParts } from "./testing/dispatcherNames";
import { fakeLaunchLayout } from "./testing/fakeLayout";
import en from "./locales/en/dispatch.json";
import { useAppStore } from "./store/useAppStore";
import { useDispatchStore } from "./store/useDispatchStore";

vi.mock("./components/Sidebar", () => ({ Sidebar: () => null }));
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
  runs: [{ run_id: "r1", active: true, ended_reason: null, workers: [], proposals: folder([proposal("第一張"), proposal("第二張")]),
    dispatcher: { session_id: "d1", alive: true, title: "", project_path: "/p/hub", account: "work" } }],
} as unknown as DispatchState;

let launched: string[][];
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const guards = () => [...document.querySelectorAll<HTMLInputElement>("[data-guard]")];
/** 從現在的焦點一直往前或往後走，會停在哪些按鈕上。停用的走不到。 */
const reachable = () => [...document.querySelectorAll<HTMLElement>("button:enabled, input:enabled")];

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
    bootstrap: vi.fn(async () => { useAppStore.setState({ startup: "ready" }); return { firstRun: false, projectsError: null } as never; }) }, true);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it.each<[string, () => void, () => void]>([
  ["專案搜尋", () => fireEvent.keyDown(window, { key: "t", metaKey: true }), () => fireEvent.keyDown(window, { key: "Escape" })],
  ["關閉確認框", () => useAppStore.setState({ pendingCloseTabId: "tab-1" }), () => fireEvent.keyDown(window, { key: "Escape" })],
])("%s開著超過 1 秒：走不到會開工的按鈕，硬按也不送出；關掉後走完兩步才送出", async (_name, show, hide) => {
  render(<App />);
  await wait(3000);
  await act(async () => { useAppStore.setState({ tabs: [{ id: "tab-1", projectPath: "/p/demo", account: "work", title: "demo", sessionId: "s1", status: "ready", kind: "claude" }] }); useAppStore.getState().openDispatch(); });
  await wait(4000);
  const agree = () => guards().filter((el) => el.textContent === en.card.agree);
  await act(async () => { fireEvent.click(guards().find((el) => el.type === "checkbox")!); });
  await wait(1100);
  expect(reachable().filter((el) => el.dataset.guard).length).toBe(5);      // 兩張各有勾選與同意，加上「同意勾選的」

  await act(async () => show());
  await wait(4000);
  expect(useAppStore.getState().modalOpen).toBe(true);
  expect(reachable().filter((el) => el.dataset.guard)).toEqual([]);
  for (const el of guards()) await act(async () => { el.click(); });
  const onRefused = vi.fn();
  askLaunch(useDispatchStore.getState().data!.runs[0].proposals.items, { opener: agree()[0], press: null }, { onSent: () => {}, onRefused });
  expect(onRefused).toHaveBeenCalled();
  expect(useDispatchStore.getState().asking).toBeNull();
  expect(launched).toEqual([]);

  await act(async () => hide());
  expect(useAppStore.getState().modalOpen).toBe(false);
  await act(async () => { agree()[0].click(); });
  expect(launched).toEqual([]);
  await wait(1100);
  await act(async () => { agree()[0].click(); });
  expect(launched).toEqual([]);
  await act(async () => { document.querySelector<HTMLElement>(".launch-go")!.click(); });
  expect(launched).toEqual([["第一張"]]);
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

it("關閉總調度的確認框：報讀的說明裡有代號與名字，同名的也分得出來；一般分頁照舊", async () => {
  render(<App />);
  await wait(3000);
  const open = (sessionId: string, runId: string) => useAppStore.getState().attachSession({ sessionId, projectPath: "/p/hub", account: "work", title: "地端AI", role: "dispatcher", runId, ws: null, reattach: false, activate: true });
  await act(async () => { open("d1", "1234abcd"); open("d2", "5678abcd"); });
  await act(async () => { useAppStore.setState((s) => ({ tabs: [...s.tabs, { id: "plain", projectPath: "/p/demo", account: "work", title: "demo", sessionId: "s1", status: "ready", kind: "claude" }] })); });
  const describe = async (tabId: string) => {
    await act(async () => { useAppStore.setState({ pendingCloseTabId: tabId }); });
    const box = screen.getByRole("alertdialog");
    const ids = box.getAttribute("aria-describedby")!.split(" ");
    const texts = ids.map((id) => [...document.querySelectorAll(`#${id}`)].map((el) => el.textContent));      // 每個都要剛好指到一個
    await act(async () => { fireEvent.keyDown(window, { key: "Escape" }); });
    return texts;
  };
  const tabs = useAppStore.getState().tabs.filter((t) => t.kind !== "dispatch");
  const [first, second, plain] = [await describe(tabs[0].id), await describe(tabs[1].id), await describe("plain")];
  expect(first).toEqual([[expect.stringMatching(/1234.*地端AI/)], [en.close_confirm.desc]]);
  expect(second).toEqual([[expect.stringMatching(/5678.*地端AI/)], [en.close_confirm.desc]]);
  expect(plain).toEqual([[expect.stringContaining("demo")]]);
});

it.each([...NAMES, ["沒有名字", ""] as const])("拖著總調度的分頁：標籤和分頁列相同，不是空的（%s）", async (_what, name) => {
  render(<App />);
  await wait(3000);
  await act(async () => { useAppStore.getState().attachSession({ sessionId: "d1", projectPath: "/p/hub", account: "work", title: name, role: "dispatcher", runId: "1234abcd", ws: null, reattach: false, activate: true }); });
  const tab = document.querySelector(".tabbar-tab")!;
  const pointer = (type: string, clientX: number) => Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX }), { isPrimary: true, pointerId: 1 });
  await act(async () => { tab.dispatchEvent(pointer("pointerdown", 0)); });
  await act(async () => { document.dispatchEvent(pointer("pointermove", 30)); });
  await wait(50);
  expect(document.querySelectorAll(".drag-overlay-chip.is-dispatcher")).toHaveLength(1);
  const chip = document.querySelector(".drag-overlay-chip")!;
  expect(nameParts(chip)).toEqual(name === "" ? ["Dispatcher 1234"] : ["Dispatcher: ", name]);
  expect(nameParts(chip)).toEqual(nameParts(tab.querySelector(".tabbar-tab-title")!));
  await act(async () => { document.dispatchEvent(pointer("pointerup", 30)); });
  await wait(500);
  expect(document.querySelector(".drag-overlay-chip")).toBeNull();
});
