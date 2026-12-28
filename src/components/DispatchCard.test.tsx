// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DndContext } from "@dnd-kit/core";
import i18n from "../i18n";
import en from "../locales/en/dispatch.json";
import zh from "../locales/zh-TW/dispatch.json";
import type { AppConfigData, Project } from "../lib/sidecar";
import { useDispatchPoller } from "../lib/dispatchPoll";
import { useAppStore } from "../store/useAppStore";
import { useDispatchStore } from "../store/useDispatchStore";
import { DispatchCard } from "./DispatchCard";
import { Sidebar } from "./Sidebar";
import { Workspace } from "./Workspace";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));
vi.mock("../lib/dialog", () => ({ pickDirectory: vi.fn() }));
vi.mock("./Terminal", () => ({ Terminal: () => null }));

const project = (name: string, path = `/p/${name}`): Project => ({ name, path, account: "work", source: "manual", root: null, recent: null });
const config = (dispatcher?: string): AppConfigData => ({
  version: 1, roots: [], accounts: { work: { config_dir: "~/.claude", label: "Work" } }, manual_projects: [], project_overrides: {},
  ui: { theme: "nightfall" }, ...(dispatcher === undefined ? {} : { dispatcher_project: dispatcher }) });
const folder = { status: "absent", truncated: false, skipped: 0, items: [] };
const reply = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body }) as unknown as Response;

// 假的背景服務：設定的端點與狀態共用 `saved`，和真的一樣由存好的值決定有沒有啟用
let saved: string;
let onPut: (path: string) => Response | Promise<Response>;
let calls: { url: string; init?: RequestInit }[];
const puts = () => calls.filter((c) => c.init?.method === "PUT")
  .map((c) => [c.url.replace("http://127.0.0.1:1234", ""), JSON.parse(c.init!.body as string)]);
const asked = () => calls.filter((c) => c.url.includes("/api/dispatch/state")).length;

const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const picker = () => screen.getByRole("combobox", { name: en.setting.title }) as HTMLSelectElement;
const save = () => screen.getByRole("button", { name: en.setting.save }) as HTMLButtonElement;
const choose = (value: string) => fireEvent.change(picker(), { target: { value } });
const pressSave = async () => { fireEvent.click(save()); await tick(); };
const shown = () => document.body.textContent ?? "";

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  await i18n.changeLanguage("en");
  saved = "";
  calls = [];
  onPut = (path) => { saved = path; return reply(200, config(path)); };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (init?.method === "PUT") return onPut(JSON.parse(init.body as string).path);
    if (url.includes("/api/dispatch/state")) {
      return reply(200, { enabled: saved !== "", boot_id: "b1", config_readable: true, limits: { per_run: 3, total: 6 }, total_active: 0, inbox: folder, runs: [] });
    }
    return reply(200, { projects: [], permissionError: false });
  }));
  useAppStore.setState({ startup: "ready", port: 1234, backendStatus: "up", tabs: [], activeTabId: null,
    projects: [project("hub"), project("app")], projectsLoaded: true, config: config("") });
  useDispatchStore.setState({ data: null, sent: null, failures: 0, localEnded: [], pendingEnds: [], attempts: {}, arrivals: [] });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("總調度專案的設定卡", () => {
  it("只能從已知專案選；標示實驗功能；沒設定時選的是「不使用」", () => {
    render(<DispatchCard />);
    expect(picker().tagName).toBe("SELECT");
    expect([...picker().options].map((o) => [o.value, o.text])).toEqual([["", en.setting.none], ["/p/hub", "hub"], ["/p/app", "app"]]);
    expect(picker().value).toBe("");
    expect(screen.getByText(en.experimental)).toBeTruthy();
    expect(document.querySelector("input, textarea")).toBeNull();      // 沒有可以自己打路徑的地方
  });

  it("同名的專案各自看得出是哪一個；選好後顯示完整路徑", () => {
    useAppStore.setState({ projects: [project("hub", "/a/hub"), project("hub", "/b/hub"), project("app")] });
    render(<DispatchCard />);
    expect([...picker().options].map((o) => o.text)).toEqual([en.setting.none, "hub (/a/hub)", "hub (/b/hub)", "app"]);
    choose("/p/app");
    expect(screen.getByText("/p/app")).toBeTruthy();
  });

  it("儲存後更新 app store：側欄出現調度按鈕、輪詢開始；清空後消失、輪詢停止、開著的面板顯示功能已關閉", async () => {
    function Whole() {
      useDispatchPoller();
      return <DndContext><Sidebar onOpenPicker={() => {}} onOpenSettings={() => {}} /><Workspace /><DispatchCard /></DndContext>;
    }
    render(<Whole />);
    await tick();
    const entry = () => document.querySelector<HTMLButtonElement>(".dispatch-entry");
    expect(entry()).toBeNull();
    const idle = asked();
    await tick(10_000);
    expect(asked()).toBe(idle);                                        // 對照：沒設定時不會一直問

    choose("/p/hub");
    await tick(10_000);
    expect([puts(), entry(), asked()]).toEqual([[], null, idle]);      // 只選不存，什麼都不變
    await pressSave();
    expect(puts()).toEqual([["/api/config/dispatcher-project", { path: "/p/hub" }]]);
    expect(useAppStore.getState().config?.dispatcher_project).toBe("/p/hub");
    expect(entry()).not.toBeNull();
    expect(screen.getByText(en.setting.saved)).toBeTruthy();
    const before = asked();
    await tick(10_000);
    expect(asked() - before).toBeGreaterThanOrEqual(4);

    fireEvent.click(entry()!);
    await tick();
    expect(screen.getByTestId("dispatch-panel").textContent).not.toContain(en.disabled);
    choose("");
    await pressSave();
    await tick(4000);
    expect(puts()[1]).toEqual(["/api/config/dispatcher-project", { path: "" }]);
    expect(entry()).toBeNull();
    expect(screen.getByTestId("dispatch-panel").textContent).toContain(en.disabled);
    const after = asked();
    await tick(10_000);
    expect(asked()).toBe(after);
  });

  it("dispatch_in_use 顯示還有調度分頁開著，設定值不變", async () => {
    useAppStore.setState({ config: config("/p/hub") });
    onPut = () => reply(409, { error: "dispatch_in_use" });
    render(<DispatchCard />);
    choose("/p/app");
    await pressSave();
    expect(screen.getByText(en.setting.errors.dispatch_in_use)).toBeTruthy();
    expect(useAppStore.getState().config?.dispatcher_project).toBe("/p/hub");
    expect(picker().value).toBe("/p/hub");                             // 畫面也回到真正的值
    expect(shown()).not.toContain(en.setting.saved);
    choose("/p/app");
    expect(shown()).not.toContain(en.setting.errors.dispatch_in_use);  // 改選之後，舊的說明不再對應
  });

  it("unknown_project 顯示專案已不在清單", async () => {
    onPut = () => reply(400, { error: "unknown_project" });
    render(<DispatchCard />);
    choose("/p/app");
    await pressSave();
    expect(screen.getByText(en.setting.errors.unknown_project)).toBeTruthy();
    expect(useAppStore.getState().config?.dispatcher_project).toBe("");
  });

  it("存好的專案後來不在清單：照樣顯示它的路徑並說明，不會變成「不使用」；清單還沒讀到時不說", () => {
    useAppStore.setState({ config: config("/p/gone"), projectsLoaded: false, projects: [] });
    render(<DispatchCard />);
    expect(picker().value).toBe("/p/gone");
    expect(shown()).not.toContain(en.setting.missing);
    act(() => { useAppStore.setState({ projectsLoaded: true, projects: [project("hub")] }); });
    expect(picker().value).toBe("/p/gone");
    expect(screen.getByText("/p/gone", { selector: "option" })).toBeTruthy();
    expect(screen.getByText(en.setting.missing)).toBeTruthy();
    choose("/p/hub");
    expect(shown()).not.toContain(en.setting.missing);
  });

  it("沒收到回應：說不知道有沒有存好，選的留著可以再按", async () => {
    onPut = () => { throw new TypeError("Load failed"); };
    render(<DispatchCard />);
    choose("/p/hub");
    await pressSave();
    expect(screen.getByText(en.setting.errors.no_reply)).toBeTruthy();
    expect(picker().value).toBe("/p/hub");
    onPut = (path) => reply(200, config(path));
    await pressSave();
    expect(screen.getByText(en.setting.saved)).toBeTruthy();
    expect(shown()).not.toContain(en.setting.errors.no_reply);
  });

  it.each([["沒見過的判別碼", () => reply(400, { error: "who_knows" })], ["沒有判別碼", () => reply(500, {})]])(
    "%s：說沒有存成，不把代碼當成說明", async (_name, answer) => {
      onPut = answer;
      render(<DispatchCard />);
      choose("/p/hub");
      await pressSave();
      expect(screen.getByText(en.setting.errors.save_failed)).toBeTruthy();
      expect(shown()).not.toContain("who_knows");
    });

  it("回來的不是一份能用的設定：不蓋掉原本的，也不說已儲存", async () => {
    onPut = () => reply(200, { ok: true });
    render(<DispatchCard />);
    choose("/p/hub");
    await pressSave();
    expect(useAppStore.getState().config).toEqual(config(""));
    expect(shown()).not.toContain(en.setting.saved);
  });

  it("儲存進行中：不能改選、連按只送一次，焦點留在按鈕上", async () => {
    let finish!: (r: Response) => void;
    onPut = () => new Promise((r) => { finish = r; });
    render(<DispatchCard />);
    choose("/p/hub");
    save().focus();
    await pressSave();
    await pressSave();
    expect(puts()).toHaveLength(1);
    expect(picker().disabled).toBe(true);
    expect(document.activeElement).toBe(save());
    finish(reply(200, config("/p/hub")));
    await tick();
    expect(picker().disabled).toBe(false);
    expect(screen.getByText(en.setting.saved)).toBeTruthy();
  });

  it("存到一半背景服務換了 port：舊的回應不寫進新的設定", async () => {
    let finish!: (r: Response) => void;
    onPut = () => new Promise((r) => { finish = r; });
    render(<DispatchCard />);
    choose("/p/hub");
    await pressSave();
    act(() => { useAppStore.setState({ port: 5678 }); });
    finish(reply(200, config("/p/hub")));
    await tick();
    expect(useAppStore.getState().config?.dispatcher_project).toBe("");
    expect(shown()).not.toContain(en.setting.saved);
  });

  it("中文介面整張卡是中文", async () => {
    await i18n.changeLanguage("zh-TW");
    render(<DispatchCard />);
    for (const text of [zh.setting.title, zh.setting.hint, zh.setting.none, zh.setting.save, zh.experimental]) expect(shown()).toContain(text);
  });
});
