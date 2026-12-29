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
import { useDispatcherSetting } from "../store/useDispatcherSetting";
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
let onGet: () => Response | Promise<Response>;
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
  onGet = () => reply(200, config(saved));
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (init?.method === "PUT") return onPut(JSON.parse(init.body as string).path);
    if (url.includes("/api/dispatch/state")) {
      return reply(200, { enabled: saved !== "", boot_id: "b1", config_readable: true, limits: { per_run: 3, total: 6 }, total_active: 0, inbox: folder, runs: [] });
    }
    if (url.endsWith("/api/config")) return onGet();
    return reply(200, { projects: [], permissionError: false });
  }));
  useAppStore.setState({ startup: "ready", port: 1234, backendStatus: "up", tabs: [], activeTabId: null,
    projects: [project("hub"), project("app")], projectsLoaded: true, config: config("") });
  useDispatcherSetting.setState({ draft: null, saving: null, unsure: null, hasLooseWrite: false, note: null });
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
    await pressSave();
    await pressSave();      // 沒有重新選就再按，送的是原本的專案：所以說明要叫人重新選
    expect(puts().map(([, body]) => body.path)).toEqual(["/p/app", "/p/app", "/p/hub"]);
    expect(en.setting.errors.dispatch_in_use).toContain("select a project");
    expect(zh.setting.errors.dispatch_in_use).toContain("重新選擇");
  });

  it("unknown_project 顯示專案已不在清單", async () => {
    onPut = () => reply(400, { error: "unknown_project" });
    render(<DispatchCard />);
    choose("/p/app");
    await pressSave();
    expect(screen.getByText(en.setting.errors.unknown_project)).toBeTruthy();
    expect(useAppStore.getState().config?.dispatcher_project).toBe("");
    expect(picker().value).toBe("");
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

  // 每一種「不知道有沒有存」都一樣：先說不確定、選的留著；讀到之後顯示真正的值
  it.each([
    // 沒等到回應的那一次之後仍可能寫進去，所以再存成功也不說已儲存
    ["沒收到回應", () => { throw new TypeError("Load failed"); }, en.setting.reread],
    ["背景服務出錯", () => reply(500, {}), en.setting.saved],
    ["回來的設定缺這一欄", () => reply(200, config()), en.setting.saved],
  ])("%s：說不確定，選的留著可以再按；讀到沒有改，就顯示原本的值並請使用者重新選", async (_name, answer, result) => {
    onPut = answer;
    onGet = () => { throw new TypeError("Load failed"); };
    render(<DispatchCard />);
    choose("/p/hub");
    await pressSave();
    expect(screen.getByText(en.setting.errors.unsure)).toBeTruthy();
    expect([picker().value, picker().disabled]).toEqual(["/p/hub", false]);
    onGet = () => reply(200, config(saved));
    await tick(3000);
    expect(screen.getByText(en.setting.reread)).toBeTruthy();
    expect(picker().value).toBe("");
    const reads = calls.filter((c) => c.url.endsWith("/api/config")).length;
    await tick(10_000);
    expect(calls.filter((c) => c.url.endsWith("/api/config"))).toHaveLength(reads);      // 讀到就停
    onPut = (path) => reply(200, config(path));
    choose("/p/hub");
    await pressSave();
    expect(screen.getByText(result)).toBeTruthy();
    expect([en.setting.reread, en.setting.saved].filter((t) => shown().includes(t))).toEqual([result]);
  });

  it.each([["存成功之後", true], ["還在等回應時", false]])("還不確定時再存一次：較早那次的重讀在第二次%s才回來，也不算", async (_name, isAfter) => {
    onPut = () => { throw new TypeError("Load failed"); };
    let late!: (r: Response) => void;
    onGet = () => new Promise((r) => { late = r; });
    render(<DispatchCard />);
    choose("/p/hub");
    await pressSave();
    choose("/p/app");
    let finish!: () => void;
    onPut = (path) => new Promise((r) => { finish = () => r(reply(200, config(path))); });
    await pressSave();
    if (isAfter) { finish(); await tick(); }
    late(reply(200, config("/p/hub")));
    await tick();
    expect(useAppStore.getState().config?.dispatcher_project).toBe(isAfter ? "/p/app" : "");
    if (!isAfter) { finish(); await tick(); }
    expect([useAppStore.getState().config?.dispatcher_project, picker().value]).toEqual(["/p/app", "/p/app"]);
    expect(screen.getByText(en.setting.reread)).toBeTruthy();
  });

  // 畫面的測試拿語系檔當預期，只改文字時兩邊會一起變，所以另外看文字本身
  it("重新讀到之後的說明不拿來和選的比，請使用者自己確認", () => {
    for (const text of [zh.setting.reread, en.setting.reread]) expect(text).not.toMatch(/一樣|不同|match|same|differ/i);
    expect(zh.setting.reread).toContain("請確認");
    expect(en.setting.reread).toMatch(/check/i);
  });

  it("還不確定時改選別的：讀到之後，新選的留著、不顯示結果", async () => {
    onPut = (path) => { saved = path; throw new TypeError("Load failed"); };
    onGet = () => { throw new TypeError("Load failed"); };
    render(<DispatchCard />);
    choose("/p/hub");
    await pressSave();
    choose("/p/app");
    expect(screen.getByText(en.setting.errors.unsure)).toBeTruthy();
    onGet = () => reply(200, config(saved));
    await tick(3000);
    expect([useAppStore.getState().config?.dispatcher_project, picker().value]).toEqual(["/p/hub", "/p/app"]);
    for (const text of [en.setting.saved, en.setting.reread, en.setting.errors.unsure]) expect(shown()).not.toContain(text);
  });

  it("還不確定時改選、關掉再開：回到送出去的那一次並說不確定，直接再按儲存不會清掉它", async () => {
    onPut = (path) => { saved = path; throw new TypeError("Load failed"); };
    onGet = () => { throw new TypeError("Load failed"); };
    const first = render(<DispatchCard />);
    choose("/p/hub");
    await pressSave();
    choose("/p/app");
    expect(screen.getByText(en.setting.errors.unsure)).toBeTruthy();
    first.unmount();
    render(<DispatchCard />);
    expect(picker().value).toBe("/p/hub");
    expect(screen.getByText(en.setting.errors.unsure)).toBeTruthy();
    await pressSave();
    expect(puts().map(([, body]) => body.path)).toEqual(["/p/hub", "/p/hub"]);
  });

  it.each([
    ["重啟", () => { const { setBackendStatus } = useAppStore.getState(); const { resetForSidecar } = useDispatchStore.getState();
      setBackendStatus("restarting"); resetForSidecar(); useAppStore.setState({ config: config(saved) }); resetForSidecar(); setBackendStatus("up"); }],
    ["健康檢查抖一下", () => { const { setBackendStatus } = useAppStore.getState(); setBackendStatus("suspect"); setBackendStatus("up"); }],
  ])("還不確定時又被拒絕，之後%s：說不確定；拒絕的原因不留到下一段連線", async (_name, change) => {
    onPut = (path) => { saved = path; throw new TypeError("Load failed"); };
    onGet = () => { throw new TypeError("Load failed"); };
    render(<DispatchCard />);
    choose("/p/hub");
    await pressSave();
    choose("/p/app");
    onPut = () => reply(409, { error: "dispatch_in_use" });
    await pressSave();
    expect(shown()).toContain(en.setting.errors.dispatch_in_use);
    expect(shown()).toContain(en.setting.errors.unsure);
    act(change);
    expect(shown()).toContain(en.setting.errors.unsure);
    expect(shown()).not.toContain(en.setting.errors.dispatch_in_use);
    onGet = () => reply(200, config(saved));
    await tick(3000);
    expect(picker().value).toBe("/p/hub");
    expect(shown()).not.toContain(en.setting.errors.dispatch_in_use);
    // 最後選的是 /p/app，讀到的是前一次的 /p/hub：不能說和選的一樣
    expect(screen.getByText(en.setting.reread)).toBeTruthy();
  });

  it("逾時的那一次之後才寫進去：重讀到的值不說成已儲存", async () => {
    let write!: () => void;
    onPut = (path) => new Promise(() => { write = () => { saved = path; }; });
    onGet = () => { throw new TypeError("Load failed"); };
    render(<DispatchCard />);
    choose("/p/hub");
    await pressSave();
    await tick(10_001);
    choose("");
    onPut = () => { throw new TypeError("Load failed"); };
    onGet = () => reply(200, config(saved));
    await pressSave();
    await tick(3000);
    expect(picker().value).toBe("");
    expect(shown()).not.toContain(en.setting.saved);
    write();      // 之後才寫進去：畫面這時不知道，所以前面不能說已儲存
    expect(saved).toBe("/p/hub");
  });

  it("重讀跨過一次換連線：那一份不算，連續失敗也會讀到成功為止", async () => {
    onPut = () => { throw new TypeError("Load failed"); };
    let late!: (r: Response) => void;
    onGet = () => new Promise((r) => { late = r; });
    render(<DispatchCard />);
    choose("/p/hub");
    await pressSave();
    act(() => { useAppStore.getState().setBackendStatus("suspect"); useAppStore.getState().setBackendStatus("up"); });
    onGet = () => { throw new TypeError("Load failed"); };
    late(reply(200, config("/p/app")));
    await tick();
    expect([useAppStore.getState().config?.dispatcher_project, picker().value]).toEqual(["", "/p/hub"]);
    await tick(10_000);
    expect(calls.filter((c) => c.url.endsWith("/api/config")).length).toBeGreaterThanOrEqual(5);
    onGet = () => reply(200, { ...config("/p/app"), kms_root: "/late" });
    await tick(3000);
    expect([useAppStore.getState().config?.dispatcher_project, picker().value]).toEqual(["/p/app", "/p/app"]);
    expect(useAppStore.getState().config).toEqual(config("/p/app"));      // 重讀也只換這一欄
  });

  it("後端回的是正式路徑：顯示回來的，不是送出的", async () => {
    onPut = () => reply(200, config("/p/app"));
    render(<DispatchCard />);
    choose("/p/hub");
    await pressSave();
    expect([useAppStore.getState().config?.dispatcher_project, picker().value]).toEqual(["/p/app", "/p/app"]);
  });

  it("還沒按儲存就關掉設定：再打開是存好的值；等結果時關掉，再打開看得到結果", async () => {
    let finish!: (r: Response) => void;
    onPut = () => new Promise((r) => { finish = r; });
    const first = render(<DispatchCard />);
    choose("/p/app");
    first.unmount();
    const second = render(<DispatchCard />);
    expect(picker().value).toBe("");
    choose("/p/hub");
    await pressSave();
    second.unmount();
    const third = render(<DispatchCard />);
    expect([picker().value, picker().disabled]).toEqual(["/p/hub", true]);
    third.unmount();
    finish(reply(200, config("/p/hub")));
    await tick();
    const fourth = render(<DispatchCard />);
    expect(screen.getByText(en.setting.saved)).toBeTruthy();
    fourth.unmount();
    render(<DispatchCard />);
    expect(shown()).not.toContain(en.setting.saved);      // 看過一次就不留
  });

  it("儲存只換這一欄，別的設定不動", async () => {
    const kept = { ...config(""), kms_root: "/kms" };
    useAppStore.setState({ config: kept });
    render(<DispatchCard />);
    choose("/p/hub");
    await pressSave();
    expect(useAppStore.getState().config).toEqual({ ...kept, dispatcher_project: "/p/hub" });
  });

  it("換過連線，先前的「已儲存」就不再顯示", async () => {
    render(<DispatchCard />);
    choose("/p/hub");
    await pressSave();
    expect(shown()).toContain(en.setting.saved);
    act(() => { useAppStore.setState({ port: 5678 }); });
    expect(shown()).not.toContain(en.setting.saved);
  });

  it("存好的值之後被別的回應換掉：不再說已儲存", async () => {
    render(<DispatchCard />);
    choose("/p/hub");
    await pressSave();
    expect(shown()).toContain(en.setting.saved);
    act(() => { useAppStore.setState({ config: config("") }); });
    expect(picker().value).toBe("");
    expect(shown()).not.toContain(en.setting.saved);
  });

  it.each([["沒見過的判別碼", () => reply(400, { error: "who_knows" })], ["沒有判別碼", () => reply(422, {})]])(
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

  it("存到一半關掉設定再開：還不能改、再按不會送；完成後改選別的再存，三處都是後來那個", async () => {
    let finish!: () => void;
    onPut = (path) => { saved = path; const r = reply(200, config(path)); return new Promise((ok) => { finish = () => ok(r); }); };
    const first = render(<DispatchCard />);
    choose("/p/hub");
    await pressSave();
    first.unmount();
    render(<DispatchCard />);
    expect([picker().value, picker().disabled]).toEqual(["/p/hub", true]);
    await pressSave();
    expect(puts()).toHaveLength(1);
    finish();
    await tick();
    expect(picker().disabled).toBe(false);
    choose("/p/app");
    await pressSave();
    finish();
    await tick();
    expect(puts().map(([, body]) => body.path)).toEqual(["/p/hub", "/p/app"]);
    expect([saved, useAppStore.getState().config?.dispatcher_project, picker().value]).toEqual(["/p/app", "/p/app", "/p/app"]);
  });

  // 舊的一段連線回來的，成功或失敗都不能當成現在的結果
  it.each([
    ["換過 port 又換回來，舊的成功才回來", [5678, 1234], () => reply(200, config("/p/hub"))],
    ["換了 port，舊的成功才回來", [5678], () => reply(200, config("/p/hub"))],
    ["換了 port，舊的拒絕才回來", [5678], () => reply(400, { error: "unknown_project" })],
  ])("存到一半%s：顯示重新讀到的值，不說已儲存、也不說舊的原因", async (_name, ports, answer) => {
    let finish!: (r: Response) => void;
    onPut = () => new Promise((r) => { finish = r; });
    render(<DispatchCard />);
    choose("/p/hub");
    await pressSave();
    saved = "/p/app";
    for (const port of ports) act(() => { useAppStore.setState({ port }); });
    act(() => { useAppStore.setState({ config: config("/p/app") }); });      // 換好之後 App 會重讀一次
    finish(answer());
    await tick();
    expect([useAppStore.getState().config?.dispatcher_project, picker().value]).toEqual(["/p/app", "/p/app"]);
    expect(shown()).not.toContain(en.setting.saved);
    expect(shown()).not.toContain(en.setting.errors.unknown_project);
  });

  it("已經存進去、回應卻不見了：重試被拒絕，也不會顯示成「不使用」", async () => {
    onPut = (path) => { saved = path; throw new TypeError("Load failed"); };
    onGet = () => { throw new TypeError("Load failed"); };
    render(<DispatchCard />);
    choose("/p/hub");
    await pressSave();
    act(() => { useAppStore.setState({ projects: [project("app")] }); });
    onPut = () => reply(400, { error: "unknown_project" });
    await pressSave();
    expect(picker().value).toBe("/p/hub");
    onGet = () => reply(200, config(saved));
    await tick(3000);
    expect([useAppStore.getState().config?.dispatcher_project, picker().value]).toEqual(["/p/hub", "/p/hub"]);
  });

  it("已經存進去、回應卻不見了：自己重讀，入口與輪詢恢復，請使用者確認", async () => {
    function Whole() {
      useDispatchPoller();
      return <DndContext><Sidebar onOpenPicker={() => {}} onOpenSettings={() => {}} /><DispatchCard /></DndContext>;
    }
    render(<Whole />);
    await tick();
    onPut = (path) => { saved = path; throw new TypeError("Load failed"); };
    choose("/p/hub");
    await pressSave();
    const before = asked();
    await tick(6000);
    expect(document.querySelector(".dispatch-entry")).not.toBeNull();
    expect(asked()).toBeGreaterThan(before);
    expect(screen.getByText(en.setting.reread)).toBeTruthy();
    expect(shown()).not.toContain(en.setting.saved);
  });

  it("中文介面整張卡是中文", async () => {
    await i18n.changeLanguage("zh-TW");
    render(<DispatchCard />);
    for (const text of [zh.setting.title, zh.setting.hint, zh.setting.none, zh.setting.save, zh.experimental]) expect(shown()).toContain(text);
  });
});
