// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import "../i18n";
import type { DispatchState } from "../lib/dispatchApi";
import { useDispatchPoller } from "../lib/dispatchPoll";
import { applyTermFontAction } from "../lib/termFontSize";
import { getTerminal } from "../lib/terminalRegistry";
import { MAX_RECONNECT_ATTEMPTS } from "../lib/wsReconnect";
import { useAppStore, type Tab } from "../store/useAppStore";
import { useDispatchStore } from "../store/useDispatchStore";
import { pasteAs } from "../testing/xtermPaste";
import en from "../locales/en/dispatch.json";
import { Dispatch } from "./Dispatch";
import { Terminal } from "./Terminal";

// 字級（票 50，spec docs/superpowers/specs/2026-11-02-terminal-font-zoom-design.md §4.2）的行為測試。
// 真的 xterm 進不了 jsdom（canvas／WebGL），換成記錄字級寫入與 fit 先後的替身；替身的欄數跟著字級算（1000 / 字級），
// 字級變了、fit 過，PTY 才會收到新欄數。jsdom 不做版面，「看不看得到」由 offsetParent 的替身決定；
// rAF 手動執行，才看得到 forceRefresh 合併之後那一次做了什麼
const h = vi.hoisted(() => ({
  log: [] as string[],
  terms: [] as Array<{ options: { fontSize?: number }; textarea: HTMLTextAreaElement | null }>,
  resize: vi.fn(),
  links: vi.fn((..._args: unknown[]) => ({ dispose() {} })),
  openUrl: vi.fn(() => Promise.resolve()),
  reveal: vi.fn(() => Promise.resolve()),
  // 以下給連線與大小的測試：寫入可以扣住回呼、視窗大小可以指定
  events: [] as string[],                                  // 建立連線、寫進 xterm、送出的請求，依發生順序
  heldWrites: null as Array<() => void> | null,            // 非 null＝xterm 還沒寫完，回呼先收著
  size: null as { rows: number; cols: number } | null,     // 非 null＝fit 量到這個大小
  input: null as ((data: string) => void) | null,          // 使用者在終端機輸入
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    element: HTMLDivElement | null = null;
    textarea: HTMLTextAreaElement | null = null;
    parser = { registerOscHandler: () => ({ dispose() {} }) };
    options: Record<string, unknown>;
    constructor(opts: Record<string, unknown>) {
      // 只記字級的寫入：先換字級、再 fit 的先後是這組測試要守的
      this.options = new Proxy({ ...opts }, {
        set(target, key, value) {
          if (key === "fontSize") h.log.push(`fontSize=${value}`);
          target[key as string] = value;
          return true;
        },
      });
      h.terms.push(this as never);
    }
    loadAddon(addon: { activate?: (t: unknown) => void }) { addon.activate?.(this); }
    open(parent: HTMLElement) {
      this.element = document.createElement("div");
      const helpers = document.createElement("div");
      helpers.className = "xterm-helpers";
      this.textarea = document.createElement("textarea");
      helpers.appendChild(this.textarea);
      this.element.appendChild(helpers);
      parent.appendChild(this.element);
    }
    registerLinkProvider(...a: unknown[]) { return h.links(...a); }
    onData(cb: (data: string) => void) { h.input = cb; return { dispose() {} }; }
    isBracketed = false;
    paste(text: string) { h.input!(pasteAs(text, this.isBracketed)); }
    write(data: string | Uint8Array, cb?: () => void) {
      if (typeof data === "string" && data.includes("\x1b[?2004h")) this.isBracketed = true;
      h.events.push(`write ${JSON.stringify(typeof data === "string" ? data : new TextDecoder().decode(data))}`);
      if (h.heldWrites && cb) h.heldWrites.push(cb);
      else cb?.();
    }
    refresh() {}
    focus() {}
    dispose() {}
    hasSelection() { return false; }
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    private term: { options: { fontSize?: number }; cols: number; rows: number } | null = null;
    activate(term: { options: { fontSize?: number }; cols: number; rows: number }) { this.term = term; }
    fit() {
      h.log.push("fit");
      if (this.term && h.size) { Object.assign(this.term, h.size); return; }
      if (this.term) this.term.cols = Math.round(1000 / (this.term.options.fontSize ?? 13));
    }
  },
}));
vi.mock("@xterm/addon-webgl", () => ({ WebglAddon: class { onContextLoss() {} dispose() {} } }));
vi.mock("../lib/sidecar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/sidecar")>()),
  resizeSession: h.resize,
}));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: () => Promise.resolve(() => {}) }) }));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ readText: () => Promise.resolve(""), writeText: () => Promise.resolve() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: h.openUrl, revealItemInDir: h.reveal }));
vi.mock("@tauri-apps/api/path", () => ({ homeDir: () => Promise.resolve("/Users/test") }));

let sockets: FakeWebSocket[] = [];
class FakeWebSocket {
  static OPEN = 1;
  readyState = 0;
  binaryType = "blob";                                     // 瀏覽器的預設值
  sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: ArrayBuffer | Blob }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  constructor(readonly url: string) {
    sockets.push(this);
    h.events.push(`ws ${url}`);
  }
  send(data: unknown) { this.sent.push(data); }
  close() { this.readyState = 3; }
  /** 收到程式的輸出。跟瀏覽器一樣，由 binaryType 決定交出哪一種 */
  receive(text: string) {
    const bytes = new TextEncoder().encode(text);
    this.onmessage?.({ data: this.binaryType === "arraybuffer" ? bytes.buffer as ArrayBuffer : new Blob([bytes]) });
  }
}
let resizeObservers: Array<() => void> = [];
class FakeResizeObserver {
  constructor(cb: () => void) { resizeObservers.push(cb); }
  observe() {}
  disconnect() {}
}

let visible = true;
const offsetParent = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetParent");
let raf = new Map<number, FrameRequestCallback>();
let rafId = 0;
const flushRaf = () => {
  const pending = [...raf.values()];
  raf = new Map();
  pending.forEach((cb) => cb(0));
};
const term = () => h.terms[h.terms.length - 1];

beforeEach(() => {
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { raf.set(++rafId, cb); return rafId; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { raf.delete(id); });
  Object.defineProperty(HTMLElement.prototype, "offsetParent", {
    configurable: true,
    get() { return visible ? document.body : null; },
  });
  visible = true;
  raf = new Map();
  h.log.length = 0;
  h.terms.length = 0;
  h.resize.mockClear();
  h.links.mockClear();
  h.openUrl.mockClear();
  h.reveal.mockClear();
  h.events.length = 0;
  h.heldWrites = null;
  h.size = null;
  h.input = null;
  sockets = [];
  resizeObservers = [];
  applyTermFontAction("reset");   // 字級是模組層狀態、跨測試留著：每條從 13 開始
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  if (offsetParent) Object.defineProperty(HTMLElement.prototype, "offsetParent", offsetParent);
});

/** 掛一個終端機、跑完掛載時那一次重繪，再把紀錄清空——之後的紀錄只有測試自己觸發的事 */
function mountTerminal({ isActive = true, zoomable }: { isActive?: boolean; zoomable?: boolean } = {}) {
  const ui = render(<Terminal port={1} sessionId="s1" tabId="t1" isActive={isActive} zoomable={zoomable} />);
  act(() => flushRaf());
  h.log.length = 0;
  h.resize.mockClear();
  return ui;
}

/** 組字中切走：compositionend 空字串＋視窗 blur → 懸置草稿顯示在游標處（Terminal.tsx 的 syncImeGhost） */
function suspendDraft() {
  const ta = term().textarea!;
  act(() => {
    ta.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    ta.dispatchEvent(new CompositionEvent("compositionupdate", { data: "ㄋㄧˇ", bubbles: true }));
    ta.dispatchEvent(new CompositionEvent("compositionend", { data: "", bubbles: true }));
    window.dispatchEvent(new Event("blur"));
  });
}
const ghost = (container: HTMLElement) => container.querySelector<HTMLElement>(".xterm-helpers > div")!;

describe("Terminal 的字級", () => {
  // 掛載時那一次重繪也會套用字級，所以要在它之前看——否則建立時寫成 13 也測不出來（只會先閃一下 13 再變大）
  it("建立時：zoomable 一開始就用存的字級", () => {
    applyTermFontAction("in");
    render(<Terminal port={1} sessionId="s1" tabId="t1" isActive zoomable />);
    expect(term().options.fontSize).toBe(14);
  });

  // 幽靈字是 term.open 之後才掛進 DOM 的；建立時字級就要對（同上，掛載那次重繪也會套，所以不先 mountTerminal）
  it("建立時：幽靈字（組字草稿）用存的字級", () => {
    applyTermFontAction("in");
    const { container } = render(<Terminal port={1} sessionId="s1" tabId="t1" isActive zoomable />);
    const el = container.querySelector<HTMLElement>(".xterm-helpers > div");
    expect(el).not.toBeNull();
    expect(el!.style.fontSize).toBe("14px");
  });

  it("建立時：沒有 zoomable 固定 13（設置卡）", () => {
    applyTermFontAction("in");
    mountTerminal();
    expect(term().options.fontSize).toBe(13);
  });

  it("看得到時字級變了：先換字級、再 fit", () => {
    mountTerminal({ zoomable: true });
    act(() => applyTermFontAction("in"));
    act(() => flushRaf());
    expect(h.log).toEqual(["fontSize=14", "fit"]);
  });

  it("看得到時字級變了：PTY 收到新的欄數", () => {
    mountTerminal({ zoomable: true });
    act(() => applyTermFontAction("in"));
    act(() => flushRaf());
    expect(h.resize).toHaveBeenCalledWith(1, "s1", 24, Math.round(1000 / 14));
  });

  // 組字懸置的幽靈字要跟終端機同字級，否則換字級後草稿停在舊大小（spec 反目標 A5）
  it("看得到時字級變了：幽靈字的 font-size 跟著變", () => {
    const { container } = mountTerminal({ zoomable: true });
    act(() => applyTermFontAction("in"));
    act(() => flushRaf());
    const el = container.querySelector<HTMLElement>(".xterm-helpers > div");
    expect(el).not.toBeNull();
    expect(el!.style.fontSize).toBe("14px");
  });

  // 隱藏中套用的話，xterm 的 DOM 量法會留下舊字級的尺寸、切回也不重量（spec §4.2，Codex spec R1）
  it("隱藏時字級變了：不套用", () => {
    visible = false;
    mountTerminal({ isActive: false, zoomable: true });
    act(() => applyTermFontAction("in"));
    act(() => flushRaf());
    expect(term().options.fontSize).toBe(13);
  });

  it("隱藏的分頁切回：在 fit 之前套用", () => {
    visible = false;
    const ui = mountTerminal({ isActive: false, zoomable: true });
    act(() => applyTermFontAction("in"));
    act(() => flushRaf());
    visible = true;
    ui.rerender(<Terminal port={1} sessionId="s1" tabId="t1" isActive zoomable />);
    act(() => flushRaf());
    expect(h.log).toEqual(["fontSize=14", "fit"]);
  });

  it("卸載之後字級變了：不再排重繪", () => {
    const ui = mountTerminal({ zoomable: true });
    ui.unmount();
    act(() => applyTermFontAction("in"));
    expect(raf.size).toBe(0);
  });

  it("沒有 zoomable：字級變了不排重繪", () => {
    mountTerminal();
    act(() => applyTermFontAction("in"));
    expect(raf.size).toBe(0);
  });

  it("沒有 zoomable：之後的重繪也不套用字級", () => {
    mountTerminal();
    act(() => applyTermFontAction("in"));
    act(() => { window.dispatchEvent(new Event("focus")); });
    act(() => flushRaf());
    expect(term().options.fontSize).toBe(13);
  });

  // 草稿的座標是懸置當下定格的，字級變了就對不上游標（Codex plan R1）
  it("草稿懸置中字級變了：收掉草稿", () => {
    const { container } = mountTerminal({ zoomable: true });
    suspendDraft();
    expect(ghost(container).style.display).toBe("block");   // 前提：草稿真的顯示出來了
    act(() => applyTermFontAction("in"));
    act(() => flushRaf());
    expect(ghost(container).style.display).toBe("none");
  });

  // 每次回前景、切回分頁都會重繪；字級沒變就不能順手把草稿收掉
  it("草稿懸置中、字級沒變的重繪（回到前景）：草稿留著", () => {
    const { container } = mountTerminal({ zoomable: true });
    suspendDraft();
    act(() => { window.dispatchEvent(new Event("focus")); });
    act(() => flushRaf());
    expect(ghost(container).style.display).toBe("block");
  });
});

describe("保險室分頁不開連結（設計 §6.5、計劃審查第 4 條）", () => {
  it("isVault：不註冊連結；內建超連結交給什麼都不做的 linkHandler，opener 一次都沒被叫", () => {
    render(<Terminal port={1} sessionId="s1" tabId="t1" isActive isVault />);
    expect(h.links).not.toHaveBeenCalled();
    const handler = (term().options as Record<string, unknown>).linkHandler as
      { activate: (e: MouseEvent, uri: string) => void } | undefined;
    expect(handler).toBeDefined();
    // xterm 沒給 linkHandler 時的預設是 confirm 之後 window.open（票 64：這兩條也要盯住）。
    // 用按住 Cmd 的點擊：一般分頁的連結就是 Cmd 點才開，「只有 Cmd 點才開」這種改壞方式普通點擊抓不到
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const confirm = vi.spyOn(window, "confirm").mockImplementation(() => true);
    handler!.activate(new MouseEvent("click", { metaKey: true }), "https://example.com/?q=x");
    expect(h.openUrl).not.toHaveBeenCalled();
    expect(h.reveal).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    open.mockRestore();
    confirm.mockRestore();
  });
  it("一般分頁照舊註冊連結、不另給 linkHandler", () => {
    render(<Terminal port={1} sessionId="s2" tabId="t2" isActive />);
    expect(h.links).toHaveBeenCalledTimes(1);
    expect((term().options as Record<string, unknown>).linkHandler).toBeUndefined();
  });
});

describe("保險室分頁結束後（設計 §6.5）", () => {
  it("isEnded：停止輸入，且不重建 xterm", () => {
    const ui = render(<Terminal port={1} sessionId="s1" tabId="t1" isActive isVault />);
    const before = h.terms.length;
    ui.rerender(<Terminal port={1} sessionId="s1" tabId="t1" isActive isVault isEnded />);
    expect(h.terms.length).toBe(before);
    expect((term().options as Record<string, unknown>).disableStdin).toBe(true);
  });
});

// ── 連線、輸入與大小 ─────────────────────────────────────────

const reply = (status: number, body: unknown = {}) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;
/** 假 sidecar 怎麼回；測試自己換。沒換掉的一律成功 */
let respond: (path: string) => Response | Promise<Response>;

const posts = () => h.events.filter((e) => e.startsWith("POST"));
const writes = () => h.events.filter((e) => e.startsWith("write"));
const resizePost = (rows: number, cols: number) => `POST /api/sessions/s1/resize ${JSON.stringify({ rows, cols })}`;
/** 送出的請求走完（含失敗後的處理） */
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const current = () => sockets[sockets.length - 1];
/** 這條連線送出的輸入 */
const typed = () => current().sent.map((d) => new TextDecoder().decode(d as Uint8Array));
const open = (socket = current()) => act(async () => { socket.readyState = 1; socket.onopen?.(); });
const drop = (code = 1006, socket = current()) => act(async () => { socket.readyState = 3; socket.onclose?.({ code }); });
/** 視窗改變大小：真的瀏覽器由 ResizeObserver 通知 */
const resizeTo = (rows: number, cols: number) => act(async () => {
  h.size = { rows, cols };
  resizeObservers[resizeObservers.length - 1]();
});

const tab = (over: Partial<Tab> = {}): Tab => ({
  id: "t1", projectPath: "/p/demo", account: "work", title: "demo", sessionId: "s1", status: "ready", kind: "claude", ...over,
});
const status = () => useAppStore.getState().tabs[0].status;

function useFakeSidecar() {
  beforeEach(async () => {
    const actual = await vi.importActual<typeof import("../lib/sidecar")>("../lib/sidecar");
    h.resize.mockImplementation(actual.resizeSession);     // 連送出的網址與內容一起驗
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    respond = () => reply(200);
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("http://127.0.0.1:1/", "/");
      h.events.push(`${init?.method ?? "GET"} ${path}${init?.body ? ` ${init.body}` : ""}`);
      return respond(path);
    }));
    h.size = { rows: 40, cols: 120 };
    useAppStore.setState({ startup: "ready", port: 1, backendStatus: "up", tabs: [tab()], activeTabId: "t1" });
  });
  afterEach(() => {
    cleanup();
    h.resize.mockReset();
    vi.useRealTimers();
    vi.restoreAllMocks();
    useAppStore.setState({ port: null, backendStatus: "up", tabs: [], activeTabId: null });
    useDispatchStore.setState(useDispatchStore.getInitialState(), true);
  });
}

// 調度分頁共用同一個元件：這一組釘住沒有 `dispatch` 的分頁送出什麼、寫進什麼
describe.each([
  ["claude／終端機／Pi", { zoomable: true }],
  ["保險室 Pi", { zoomable: true, isVault: true }],
  ["設置卡", {}],
])("一般分頁的連線與大小：%s", (_name, props) => {
  useFakeSidecar();
  const mount = async (extra: { onEnded?: () => void } = {}) => {
    const ui = render(<Terminal port={1} sessionId="s1" tabId="t1" isActive {...props} {...extra} />);
    act(() => flushRaf());
    await settle();
    return ui;
  };

  it("一般分頁：不寫入序列、不呼叫 redraw、resize 失敗的行為不變", async () => {
    respond = () => reply(500);
    await mount();
    await open();
    // 掛上就連線、量到大小就回報；此外什麼都不做
    expect(h.events).toEqual(["ws ws://127.0.0.1:1/ws/s1", resizePost(40, 120)]);
    await resizeTo(40, 120);
    expect(posts()).toEqual([resizePost(40, 120)]);           // 失敗了，同樣的大小也不重送
    respond = () => new Promise(() => {});
    await resizeTo(41, 120);
    await resizeTo(42, 120);                                  // 前一筆還沒回來也照送
    expect(posts()).toEqual([resizePost(40, 120), resizePost(41, 120), resizePost(42, 120)]);
    expect(writes()).toEqual([]);
    expect(Object.keys(getTerminal("t1")!)).toEqual(["paste", "isComposing"]);
  });

  it("輸出原樣寫進 xterm，輸入原樣送出；重連後的新連線也一樣", async () => {
    await mount();
    h.input!("a");                                            // 還沒連上：丟掉
    await open();
    act(() => current().receive("hello 你好"));
    h.input!("ls\r");
    expect(writes()).toEqual(['write "hello 你好"']);
    expect(typed()).toEqual(["ls\r"]);
    await drop();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await open();
    expect(sockets).toHaveLength(2);
    act(() => current().receive("again"));
    h.input!("pwd\r");
    expect(writes()).toEqual(['write "hello 你好"', 'write ""', 'write "again"']);
    expect(typed()).toEqual(["pwd\r"]);
  });

  it("程序結束（4001）→ ended 並通知；不重連", async () => {
    const onEnded = vi.fn();
    await mount({ onEnded });
    await open();
    await drop(4001);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(status()).toBe("ended");
    expect(onEnded).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(1);
  });

  it("斷線會重連，連上後不多送東西；次數用完 → ended", async () => {
    // 沒用調度的人，App 也讀到過一次狀態、拿得到 boot_id：不能因此多送重畫
    const read: DispatchState = {
      enabled: false, boot_id: "b1", config_readable: true, limits: { per_run: 3, total: 6 }, total_active: 0,
      inbox: { status: "absent", truncated: false, skipped: 0, items: [] }, runs: [] };
    useDispatchStore.setState({ data: read });
    await mount();
    await open();
    await drop();
    expect(status()).toBe("offline");
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await open();
    act(() => flushRaf());
    await settle();
    expect(status()).toBe("ready");
    expect(sockets).toHaveLength(2);
    expect(posts()).toEqual([resizePost(40, 120)]);           // 只有掛上時那一次
    expect(writes()).toEqual(['write ""']);                   // 斷線時放掉燈號接管用的空寫入
    for (let i = 0; i < MAX_RECONNECT_ATTEMPTS; i++) {
      await drop();
      expect(status()).toBe("offline");
      await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
    }
    await drop();
    expect(status()).toBe("ended");
    expect(sockets).toHaveLength(2 + MAX_RECONNECT_ATTEMPTS);
  });

  // 真的瀏覽器關掉連線之後不會再開；釘住的是「沒有替一般分頁多加判斷」
  it("卸載之後舊連線才開：照舊把分頁標成 ready", async () => {
    const ui = await mount();
    const socket = current();
    ui.unmount();
    useAppStore.getState().setTabStatus("t1", "offline");
    await open(socket);
    expect(status()).toBe("ready");
  });

  it("sidecar 不是 up 時斷線 → offline，不重連", async () => {
    await mount();
    await open();
    useAppStore.setState({ backendStatus: "suspect" });
    await drop();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(status()).toBe("offline");
    expect(sockets).toHaveLength(1);
  });
});

describe("調度分頁", () => {
  useFakeSidecar();
  const OPEN_PASTE_MODE = `write ${JSON.stringify("\x1b[?2004h")}`;
  const WS = "ws ws://127.0.0.1:1/ws/s1";
  const redrawPost = (rows: number, cols: number) =>
    `POST /api/dispatch/sessions/s1/redraw ${JSON.stringify({ boot_id: "b1", rows, cols })}`;
  const element = (reattached: boolean, over: { isActive?: boolean; sessionId?: string } = {}) => (
    <Terminal port={1} sessionId="s1" tabId="t1" isActive zoomable dispatch={{ reattached }} {...over} />);
  const mount = async (reattached: boolean, over: { isActive?: boolean } = {}) => {
    const ui = render(element(reattached, over));
    act(() => flushRaf());
    await settle();
    return ui;
  };
  /** 扣住下一個送到這個端點的請求；呼叫回傳的函式才回應 */
  const hold = (endpoint: "redraw" | "resize") => {
    let release!: (r: Response) => void;
    const held = new Promise<Response>((r) => { release = r; });
    let isUsed = false;
    respond = (path) => {
      if (isUsed || !path.endsWith(endpoint)) return reply(200);
      isUsed = true;
      return held;
    };
    return (code = 200) => act(async () => { release(reply(code)); await vi.advanceTimersByTimeAsync(0); });
  };
  /** 大小沒變的重新量測（切回分頁、視窗回到前景） */
  const refocus = async () => {
    act(() => { window.dispatchEvent(new Event("focus")); });
    act(() => flushRaf());
    await settle();
  };

  beforeEach(() => {
    useAppStore.setState({ tabs: [tab({ dispatch: { role: "dispatcher", runId: "r1", ws: null, reattached: true } })] });
    useDispatchStore.setState({
      failures: 0, localEnded: [], pendingEnds: [],
      sent: { port: 1234, link: useDispatchStore.getState().link, seq: 1, lang: "en", wall: Date.now(), mono: performance.now() },
      data: { enabled: true, boot_id: "b1", runs: [{ run_id: "r1", active: true }] } as unknown as DispatchState,
    });
  });

  it("reattached：xterm 寫入回呼之前沒有建立 WebSocket；開啟序列沒有經 WebSocket 送出", async () => {
    h.heldWrites = [];
    await mount(true);
    expect(h.events).toEqual([OPEN_PASTE_MODE]);
    h.input!("a");                                             // 還沒連線：送不出去
    const written = h.heldWrites;
    h.heldWrites = null;
    act(() => written.forEach((cb) => cb()));
    expect(h.events).toEqual([OPEN_PASTE_MODE, WS]);
    await open();
    await settle();
    expect(current().sent).toEqual([]);
    h.input!("b");
    expect(current().sent).toHaveLength(1);
  });

  it.each([["重新掛上的", true], ["全新開的", false]])("調度分頁的輸出原樣寫進 xterm，重連後也一樣：%s", async (_name, reattached) => {
    await mount(reattached);
    for (const text of ["hello 你好", "again"]) {
      await open();
      h.events.length = 0;
      act(() => current().receive(text));
      expect(writes()).toEqual([`write ${JSON.stringify(text)}`]);
      await drop();
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    }
    expect(sockets).toHaveLength(3);
  });

  // 程式只在啟動時說一次「貼上要帶標記」。剛好在它送到之前斷線，那一段就不會再來；重連用的是同一個 xterm
  it("全新開的分頁，啟動時的設定在路上斷線遺失：自動重連後貼多行仍帶標記，不會一行一行送出；一般分頁會遺失（現況）", async () => {
    const pasteAfterLoss = async (ui: React.ReactElement) => {
      const view = render(ui);
      act(() => flushRaf());
      await settle();
      await open();
      const before = current();
      await drop();                                              // 設定還沒收到就斷
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(current()).not.toBe(before);                        // 真的建了新的連線，不是把舊的替身再打開
      expect(current().readyState).toBe(0);
      await open();
      act(() => current().receive("prompt> "));                  // 重連後只收得到之後的輸出
      act(() => (term() as unknown as { paste: (t: string) => void }).paste("一\n二\n三"));
      const sent = typed();
      expect(before.sent).toEqual([]);
      view.unmount();
      return sent;
    };
    expect(await pasteAfterLoss(element(false))).toEqual(["\x1b[200~一\r二\r三\x1b[201~"]);
    expect(await pasteAfterLoss(<Terminal port={1} sessionId="s1" tabId="t1" isActive zoomable />)).toEqual(["一\r二\r三"]);
  });

  it("reattached：連上後呼叫 redraw 一次，之後用當下的大小再 resize；redraw 失敗也一樣", async () => {
    for (const outcome of [200, 404, 500, null]) {
      h.events.length = 0;
      respond = (path) => {
        if (outcome === null && path.endsWith("redraw")) throw new TypeError("Load failed");
        return reply(path.endsWith("redraw") ? outcome! : 200);
      };
      const ui = await mount(true);
      expect(posts(), `還沒連上（${outcome}）`).toEqual([]);
      await open();
      await settle();
      const all = [OPEN_PASTE_MODE, WS, redrawPost(40, 120), resizePost(40, 120)];
      expect(h.events, `連上之後（${outcome}）`).toEqual(all);
      await refocus();
      expect(h.events, `之後不再重複（${outcome}）`).toEqual(all);
      ui.unmount();
    }
  });

  it.each([["boot_changed", true], ["resize_failed", false]])("重畫收到 %s：面板上那次啟動的內容作廢 → %s", async (code, isGone) => {
    // 自己的啟動編號：確認不在的會一直記著，不能影響別的測試
    const data: DispatchState = {
      enabled: true, boot_id: `boot-${code}`, config_readable: true, limits: { per_run: 3, total: 6 }, total_active: 0,
      inbox: { status: "absent", truncated: false, skipped: 0, items: [] }, runs: [] };
    useDispatchStore.setState((s) => ({ data,
      sent: { port: 1, link: s.link, seq: 1, lang: "en", wall: Date.now(), mono: performance.now() } }));
    respond = (path) => (path.endsWith("redraw")
      ? { ok: false, status: 409, json: async () => ({ boot_id: "b2", error: code }) } as unknown as Response : reply(200));
    await mount(true);
    const panel = render(<Dispatch isActive />);
    const says = () => panel.getByTestId("dispatch-panel").textContent;
    expect(says()).not.toContain(en.loading);
    await open();
    await settle();
    expect(useDispatchStore.getState().data === null).toBe(isGone);
    expect(says()!.includes(en.loading)).toBe(isGone);      // 面板上那次啟動的東西都收掉了
  });

  it("redraw 進行中視窗改變大小：最後送出的是最新的大小", async () => {
    const release = hold("redraw");
    await mount(true);
    await open();
    await resizeTo(41, 121);
    await resizeTo(50, 130);
    expect(posts()).toEqual([redrawPost(40, 120)]);            // 重畫途中不送其他大小
    await release();
    expect(posts()).toEqual([redrawPost(40, 120), resizePost(50, 130)]);
  });

  it("reattached 掛上時分頁藏著：連上了也先不重畫，第一次看得見才用量到的大小重畫", async () => {
    visible = false;
    const ui = await mount(true, { isActive: false });
    await open();
    await settle();
    expect(h.events).toEqual([OPEN_PASTE_MODE, WS]);
    visible = true;
    ui.rerender(element(true));
    act(() => flushRaf());
    await settle();
    expect(posts()).toEqual([redrawPost(40, 120), resizePost(40, 120)]);
  });

  it("拿不到 boot_id：跳過 redraw，照樣補送大小", async () => {
    useDispatchStore.setState({ data: null });
    await mount(true);
    await open();
    await settle();
    expect(posts()).toEqual([resizePost(40, 120)]);
  });

  describe("步驟進行中卸載或換 session", () => {
    const leave = {
      "卸載": (ui: ReturnType<typeof render>) => ui.unmount(),
      "換 session": (ui: ReturnType<typeof render>) => ui.rerender(element(true, { sessionId: "s2" })),
    };
    const old = () => h.events.filter((e) => e.includes("s1"));
    describe.each(Object.entries(leave))("%s", (_name, go) => {
      it("xterm 還沒寫完：之後不連舊的 session", async () => {
        h.heldWrites = [];
        const ui = await mount(true);
        const written = [...h.heldWrites];
        expect(written).toHaveLength(1);
        act(() => go(ui));
        act(() => written.forEach((cb) => cb()));
        expect(old()).toEqual([]);
      });

      it("連線還沒開：之後不重畫、不改分頁狀態", async () => {
        const ui = await mount(true);
        const socket = current();
        act(() => go(ui));
        useAppStore.getState().setTabStatus("t1", "offline");
        await open(socket);
        await settle();
        expect(old()).toEqual([WS]);
        expect(status()).toBe("offline");
      });

      it("重畫還沒回來：之後不補送大小", async () => {
        const release = hold("redraw");
        const ui = await mount(true);
        await open();
        act(() => go(ui));
        await release();
        expect(old()).toEqual([WS, redrawPost(40, 120)]);
      });
    });
  });

  it("連上之前就斷線：重新連上後才重畫，只有一次", async () => {
    await mount(true);
    await drop();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(posts()).toEqual([]);
    await open();
    await settle();
    expect(posts()).toEqual([redrawPost(40, 120), resizePost(40, 120)]);
  });

  it("重畫進行中斷線：大小照樣補送，重新連上後再重畫一次", async () => {
    const release = hold("redraw");
    await mount(true);
    await open();
    await drop();
    await release();
    expect(posts()).toEqual([redrawPost(40, 120), resizePost(40, 120)]);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(posts()).toHaveLength(2);                           // 還沒連上
    await open();
    await settle();
    expect(posts().slice(2)).toEqual([redrawPost(40, 120), resizePost(40, 120)]);
  });

  // 請求回來只代表大小改過了，不代表程式畫的東西都收到了；斷線那一刻還在路上的也可能丟掉
  it.each([
    ["重新掛上的", true],
    ["全新開的", false],
  ])("閒置時斷線，自動重連後重畫一次、補送一次大小：%s", async (_name, reattached) => {
    await mount(reattached);
    await open();
    await settle();
    h.events.length = 0;
    await drop();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(posts()).toEqual([]);                               // 還沒連上
    await open();
    await settle();
    await refocus();
    expect(h.events).toEqual(['write ""', WS, redrawPost(40, 120), resizePost(40, 120)]);   // 不再寫入序列
  });

  it("重畫回來了、補送大小還沒回來時斷線：重連後重畫一次、補送一次", async () => {
    const release = hold("resize");
    await mount(true);
    await open();
    await settle();
    expect(posts()).toEqual([redrawPost(40, 120), resizePost(40, 120)]);
    await drop();
    await release();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(posts()).toHaveLength(2);
    await open();
    await settle();
    expect(posts().slice(2)).toEqual([redrawPost(40, 120), resizePost(40, 120)]);
  });

  it("連續斷線兩次才連上、期間改了大小也叫過重畫：只重畫一次，用最新的大小", async () => {
    await mount(false);
    await open();
    await settle();
    h.events.length = 0;
    await drop();
    await resizeTo(41, 121);
    getTerminal("t1")!.redraw!();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await drop();                                              // 這次連都沒連上
    await resizeTo(50, 130);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(posts()).toEqual([]);
    await open();
    await settle();
    expect(posts()).toEqual([redrawPost(50, 130), resizePost(50, 130)]);
  });

  it("重畫進行中一再斷線：每次連上只補一次，不累積", async () => {
    const release = hold("redraw");
    await mount(true);
    await open();
    for (let i = 0; i < 2; i++) {                              // 重畫一直沒回來，連上又斷
      await drop();
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      await open();
    }
    expect(posts()).toEqual([redrawPost(40, 120)]);
    await release();
    expect(posts()).toEqual([
      redrawPost(40, 120), resizePost(40, 120), redrawPost(40, 120), resizePost(40, 120)]);
  });

  it("重連時分頁藏著、從沒量到過大小：第一次看得見才重畫，只有一次", async () => {
    visible = false;
    const ui = await mount(false, { isActive: false });
    await open();
    await drop();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await open();
    await settle();
    expect(posts()).toEqual([]);
    visible = true;
    ui.rerender(element(false));
    act(() => flushRaf());
    await settle();
    expect(posts()).toEqual([redrawPost(40, 120), resizePost(40, 120)]);
  });

  it("全新開的分頁第一次就沒連上、之後才連上：不算重連，不重畫", async () => {
    await mount(false);
    await drop();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await open();
    await settle();
    expect(posts()).toEqual([resizePost(40, 120)]);
  });

  it("第一次掛上的調度分頁：一樣先補設定再連線，回報大小，不重畫", async () => {
    await mount(false);
    await open();
    await settle();
    expect(h.events).toEqual([OPEN_PASTE_MODE, WS, resizePost(40, 120)]);
  });

  it("畫面早就建好、過了很久才連上：照連上的時候算，要重畫", async () => {
    let passed = 44_000;                            // 建立畫面時還不到
    const [wall, mono] = [Date.now(), performance.now()];
    vi.spyOn(Date, "now").mockImplementation(() => wall + passed);
    vi.spyOn(performance, "now").mockImplementation(() => mono + passed);
    try {
      render(<Terminal port={1} sessionId="s1" tabId="t1" isActive zoomable dispatch={{ reattached: false, launchedAt: { wall, mono } }} />);
      act(() => flushRaf());
      await settle();
      passed = 50_000;
      await open();
      await settle();
      expect(posts().filter((e) => e.includes("/redraw"))).toEqual([redrawPost(40, 120)]);
    } finally {
      vi.mocked(Date.now).mockRestore();
      vi.mocked(performance.now).mockRestore();
    }
  });

  it.each([[44, false], [46, true]])("開工後 %i 秒才第一次連上：要不要重畫 → %s；之後不再因此重畫", async (seconds, isRedrawn) => {
    // 這裡的假計時器不動時鐘，所以直接給「多久以前送出的」
    const launchedAt = { wall: Date.now() - seconds * 1000, mono: performance.now() - seconds * 1000 };
    render(<Terminal port={1} sessionId="s1" tabId="t1" isActive zoomable dispatch={{ reattached: false, launchedAt }} />);
    act(() => flushRaf());
    await settle();
    expect(posts().filter((e) => e.includes("/redraw"))).toEqual([]);
    await open();
    getTerminal("t1")!.paste("a\r\nb");                 // 一連上就貼
    await settle();
    const redraws = () => posts().filter((e) => e.includes("/redraw"));
    expect(redraws()).toEqual(isRedrawn ? [redrawPost(40, 120)] : []);
    expect(h.events[0]).toBe(OPEN_PASTE_MODE);
    expect(typed()).toEqual(["\x1b[200~a\rb\x1b[201~"]);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    await refocus();
    expect(redraws()).toHaveLength(isRedrawn ? 1 : 0);
  });

  // 503＝sidecar 說底層沒有改成功
  it.each([500, 503])("調度分頁的大小回報失敗（%i）：不自己重試，下一次量到同樣的大小會重送", async (code) => {
    respond = () => reply(code);
    await mount(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(posts()).toEqual([resizePost(40, 120)]);
    respond = () => reply(200);
    await refocus();
    expect(posts()).toEqual([resizePost(40, 120), resizePost(40, 120)]);
    await refocus();
    expect(posts()).toHaveLength(2);                           // 送成功了就不再送
  });

  it("調度分頁的大小一次只送一個，最後送的是最新的；前一個失敗也照樣送", async () => {
    for (const code of [200, 500]) {
      h.events.length = 0;
      h.size = { rows: 40, cols: 120 };
      const release = hold("resize");
      const ui = await mount(false);
      await resizeTo(41, 121);
      await resizeTo(50, 130);
      expect(posts()).toEqual([resizePost(40, 120)]);
      await release(code);
      expect(posts()).toEqual([resizePost(40, 120), resizePost(50, 130)]);
      ui.unmount();
    }
  });

  it("調度分頁在 backend 不是 up 時斷線 → ended；一般分頁仍是 offline", async () => {
    const cases: [Partial<Tab>, React.ReactElement, string][] = [
      [{ dispatch: { role: "worker", runId: "r1", ws: "w1", reattached: false } }, element(false), "ended"],
      [{ dispatch: { role: "worker", runId: "r1", ws: "w1", reattached: true } }, element(true), "ended"],
      [{}, <Terminal port={1} sessionId="s1" tabId="t1" isActive zoomable />, "offline"],
    ];
    for (const [over, ui, expected] of cases) {
      sockets = [];
      useAppStore.setState({ backendStatus: "up", tabs: [tab(over)] });
      const { unmount } = render(ui);
      await open();
      useAppStore.setState({ backendStatus: "suspect" });
      await drop();
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(status()).toBe(expected);
      expect(sockets).toHaveLength(1);
      unmount();
    }
  });

  // 一輪進行中、沒有工作也沒有請求
  const dispatchState = {
    enabled: true, boot_id: "b1", config_readable: true, limits: { per_run: 3, total: 6 },
    runs: [{ run_id: "r1", active: true, dispatcher: { session_id: "s1", alive: true, title: "" }, workers: [], proposals: { status: "ok", items: [] } }],
    inbox: { status: "ok", items: [] },
  };

  it("總調度分頁重連次數用完變成 ended：沒有送 /end，run 仍可操作", async () => {
    respond = (path) => reply(200, path.includes("/state")
      ? dispatchState : {});
    const isOperable = () => useDispatchStore.getState().isRunOperable("r1");
    const ends = () => h.events.filter((e) => e.includes("/end"));
    const App = () => { useDispatchPoller(); return element(false); };
    render(<App />);
    await open();
    for (let i = 0; i < MAX_RECONNECT_ATTEMPTS; i++) {
      await drop();
      expect(status()).toBe("offline");                        // 還會重連，仍算掛著
      await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
    }
    await drop();
    await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
    expect(status()).toBe("ended");
    expect(ends()).toEqual([]);
    expect(isOperable()).toBe(true);
    // 同一條線在使用者關分頁時是通的
    await act(async () => { await useAppStore.getState().closeTab("t1"); });
    expect(isOperable()).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(ends()).toHaveLength(1);
  });

  it.each([4001, 1008])("總調度分頁收到 %i：變成 ended、不重連，沒有送 /end", async (code) => {
    respond = (path) => reply(200, path.includes("/state")
      ? dispatchState : {});
    const ends = () => h.events.filter((e) => e.includes("/end"));
    const App = () => { useDispatchPoller(); return element(false); };
    render(<App />);
    await open();
    await drop(code);
    expect(status()).toBe("ended");
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(status()).toBe("ended");
    expect(sockets).toHaveLength(1);
    expect(ends()).toEqual([]);
    // 使用者關分頁時才送
    await act(async () => { await useAppStore.getState().closeTab("t1"); await vi.advanceTimersByTimeAsync(2000); });
    expect(ends()).toHaveLength(1);
  });

  describe("從外面叫的重畫（關閉失敗之後）", () => {
    const ready = async () => {
      const ui = await mount(false);
      await open();
      await settle();
      h.events.length = 0;
      return ui;
    };
    const redraw = () => act(async () => { getTerminal("t1")!.redraw!(); await vi.advanceTimersByTimeAsync(0); });

    it("用目前的大小重畫一次，再補送大小", async () => {
      await ready();
      await redraw();
      expect(h.events).toEqual([redrawPost(40, 120), resizePost(40, 120)]);
    });

    it("重畫進行中再叫幾次：合併成結束後再一次", async () => {
      await ready();
      const release = hold("redraw");
      await redraw();
      await redraw();
      await redraw();
      expect(posts()).toEqual([redrawPost(40, 120)]);
      await release();
      expect(posts()).toEqual([
        redrawPost(40, 120), resizePost(40, 120), redrawPost(40, 120), resizePost(40, 120)]);
    });

    it("大小還在路上：等它回來才重畫，不會插在重畫中間", async () => {
      await ready();
      const release = hold("resize");
      await resizeTo(41, 120);
      await redraw();
      expect(posts()).toEqual([resizePost(41, 120)]);
      await release();
      expect(posts()).toEqual([resizePost(41, 120), redrawPost(41, 120), resizePost(41, 120)]);
    });

    it("正在重連：連上之後才重畫", async () => {
      await ready();
      await drop();
      await redraw();
      expect(posts()).toEqual([]);
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      await open();
      await settle();
      expect(posts()).toEqual([redrawPost(40, 120), resizePost(40, 120)]);
    });

    it("分頁已經卸載：拿著舊的入口也不會送出東西", async () => {
      const ui = await ready();
      const stale = getTerminal("t1")!.redraw!;
      ui.unmount();
      expect(getTerminal("t1")).toBeUndefined();
      stale();
      await settle();
      expect(posts()).toEqual([]);
    });
  });
});
