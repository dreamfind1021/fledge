// 守住「開工只有一條路」：從原始碼看，誰能送出開工、誰能寫確認中的那一次、會開框的按鈕放在哪裡。
import { describe, expect, it } from "vitest";
import { decl, readCss, stripComments } from "../testing/cssRules";
import { BAR, CLEAR_PX, PIN } from "./dispatchLaunch";

const RAW = import.meta.glob("/src/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const SOURCES = Object.entries(RAW)
  .filter(([path]) => !/\.test\.tsx?$/.test(path) && !path.startsWith("/src/testing/"))
  .map(([path, text]) => [path, code(text)] as const);
/** 每個檔案各出現幾次。 */
const found = (pattern: RegExp) => Object.fromEntries(
  SOURCES.map(([path, text]) => [path, [...text.matchAll(pattern)].length] as const).filter(([, n]) => n > 0));

const API = "/src/lib/dispatchApi.ts";
const STORE = "/src/store/useDispatchStore.ts";
const LAUNCH = "/src/lib/dispatchLaunch.ts";
const CARDS = "/src/components/DispatchLaunch.tsx";
const BOX = "/src/components/LaunchConfirm.tsx";

const bodyOf = (name: string) => {
  const text = code(RAW[LAUNCH]);
  const from = text.search(new RegExp(`function ${name}\\(`));
  expect(from).toBeGreaterThan(0);
  return text.slice(from, text.indexOf("\n}\n", from));
};

describe("開工只有一條路", () => {
  it("掃得到該掃的檔案", () => {
    expect(SOURCES.length).toBeGreaterThan(90);
    for (const path of [API, LAUNCH, CARDS, BOX]) expect(SOURCES.map(([p]) => p)).toContain(path);
  });

  it("開工的網址只有 postLaunch 組得出來；只有 launchItems 呼叫它", () => {
    expect(found(/dispatch\/launch(?![A-Za-z])/g)).toEqual({ [API]: 1 });
    expect(found(/\bpostLaunch\b/g)).toEqual({ [API]: 1, [LAUNCH]: 2 });      // 匯入一次、呼叫一次
    expect(bodyOf("launchItems")).toContain("postLaunch(");
  });

  it("launchItems 不匯出，只有 confirmAsk 呼叫", () => {
    expect(found(/\blaunchItems\b/g)).toEqual({ [LAUNCH]: 2 });               // 定義一次、呼叫一次
    expect(RAW[LAUNCH]).not.toMatch(/export (async )?(function|const) launchItems/);
    expect(bodyOf("confirmAsk")).toContain("launchItems(");
  });

  it("confirmAsk 只有確認鈕呼叫，帶著這一次與按的位置", () => {
    // 看名字出現幾次，不只看呼叫：當成參數傳出去、存進別的變數、`.bind()` 也會多一次
    expect(found(/\bconfirmAsk\b/g)).toEqual({ [LAUNCH]: 1, [BOX]: 2 });       // 定義一次；匯入一次、呼叫一次
    expect(code(RAW[BOX])).toContain("onClick={(e) => confirmAsk(ask, pressOf(e))}");
  });

  it("askLaunch 只從一個地方呼叫，四種「同意」都走它", () => {
    expect(found(/\baskLaunch\(/g)).toEqual({ [LAUNCH]: 1, [CARDS]: 1 });
    expect(found(/onClick=\{\(e\) => openConfirm\(e, /g)).toEqual({ [CARDS]: 4 });
    expect(found(/\bopenConfirm\(/g)).toEqual({ [CARDS]: 5 });
  });

  it("只有 dispatchLaunch 寫得了確認中的那一次", () => {
    expect(found(/\basking: (ask|null)\b/g)).toEqual({ [LAUNCH]: 3, [STORE]: 1 });      // 後者是初始值
    expect(found(/\bisAskReady: true\b/g)).toEqual({ [LAUNCH]: 1 });
  });

  it("正在確認的那一次：開框時寫入，成立、收框、沒送出去時清掉，都在 dispatchLaunch", () => {
    // 成立（launchItems）、收框（endAsk）、沒送出去（release）各清一次
    expect(found(/\bconfirming: (ask|null)\b/g)).toEqual({ [LAUNCH]: 4, [STORE]: 1 });      // 後者是初始值
    expect(bodyOf("launchItems")).toContain("confirming: null");
  });

  it("使用者寫的兩格只有 editManual 寫得了，預覽只有 manualDraft 換得了", () => {
    const store = code(RAW[STORE]);
    // 每一個從舊的 `manual` 組出新的一份的地方：editManual、setManualDraft；名字檢查的結果；開工有結果時
    expect(found(/\{ \.\.\.(?:s|get\(\))\.manual\b/g)).toEqual({ [STORE]: 2, "/src/lib/manualDraft.ts": 1, [LAUNCH]: 1 });
    expect(found(/\{ \.\.\.s\.manual,[^}]*\btext\b/g)).toEqual({ [STORE]: 1 });
    expect(store.slice(store.indexOf("editManual: (change) =>"), store.lastIndexOf("clearUsedBrief: () =>"))).toContain("text: next");
    expect(Object.keys(found(/\bsetManualDraft\b/g)).sort()).toEqual(["/src/lib/manualDraft.ts", STORE]);
  });

  it("正式程式不引用測試用的工具：launchDirectly 會自己把兩步走完", () => {
    expect(found(/["'][^"']*testing\/[^"']*["']/g)).toEqual({});
  });

  it("沒有程式代替使用者去按按鈕", () => {
    expect(found(/\.click\(\)/g)).toEqual({});
  });

  it("會走向開工的六種控制項都標了 data-guard：少量一顆，勾選的 1 秒保護會悄悄變弱", () => {
    expect([...code(RAW[CARDS]).matchAll(/data-guard=(?:\{guardKey\(([^,]+),|"(\w+)")/g)].map((m) => m[1] ?? m[2]))
      .toEqual(['"seen"', '"pick"', '"agree"', "batch", 'item.maybe_processed ? "ask" : "agree"', '"start"']);
  });

  it("確認與送出的每一步都不看 isMoving", () => {
    for (const name of ["confirmAsk", "launchItems", "isLaunchable", "whyInvalid", "settleAsk"]) expect(bodyOf(name)).not.toMatch(/isMoving/);
  });
});

describe("「同意」到不了「確認開工」的高度", () => {
  const px = (value: string) => {
    expect(value).toMatch(/^\d+px$/);
    return parseInt(value, 10);
  };
  const tabbar = stripComments(readCss("/src/components/TabBar.css"));
  const panel = stripComments(readCss("/src/components/Dispatch.css"));

  it("從樣式算：分頁列最矮的高度＋標題列，離確認鈕的下緣至少 8px", () => {
    const [stripTop, , stripBottom] = decl(tabbar, ".workspace .tabbar", "padding").split(" ");
    const tabPadding = px(decl(tabbar, ".workspace .tabbar-tab", "padding").split(" ")[0]);
    const border = px(decl(tabbar, ".workspace .tabbar-tab", "border").split(" ")[0]);
    const overlap = decl(tabbar, ".workspace .tabbar-tab", "margin-bottom");
    const icon = Number(/className="tabbar-close"[\s\S]*?<X size=\{(\d+)\}/.exec(RAW["/src/components/TabBar.tsx"])![1]);
    expect([stripBottom, overlap, decl(tabbar, ".tabbar-close", "padding")]).toEqual(["0", "-1px", "0"]);
    expect(decl(tabbar, ".workspace .tabbar", "height")).toBe("auto");
    const strip = px(stripTop) + border + tabPadding * 2 + icon - 1;
    const scrollTop = strip + px(decl(panel, ".dispatch-head", "height"));
    expect(scrollTop - (PIN.top + PIN.buttonTop + BAR.buttonHeight)).toBeGreaterThanOrEqual(CLEAR_PX);
  });

  it("標題列的高度固定、不會被壓扁，和程式裡的數字相同", () => {
    expect(px(decl(panel, ".dispatch-head", "height"))).toBe(PIN.barHeight);
    expect([decl(panel, ".dispatch-head", "flex"), decl(panel, ".dispatch-head", "box-sizing")]).toEqual(["none", "border-box"]);
  });

  it("標題列在捲動區外、沒有可以按的；會開框的按鈕都在捲動區裡，捲出去的會被裁掉", () => {
    const text = RAW["/src/components/Dispatch.tsx"];
    const head = /<header className="dispatch-head">([\s\S]*?)<\/header>/.exec(text)!;
    expect(head[1]).not.toMatch(/<(button|a|input|summary)\b|onClick|role=/);
    const scroller = text.indexOf('className="dispatch-root"');
    expect(scroller).toBeGreaterThan(head.index + head[0].length);
    for (const inside of ["<InboxCards />", "<Runs data={data} />"]) expect(text.indexOf(inside)).toBeGreaterThan(scroller);
    expect(decl(panel, ".dispatch-root", "overflow-y")).toBe("auto");
  });

  it("確認框釘在視窗上，按鈕不會依文字變寬或換行", () => {
    const css = stripComments(readCss("/src/components/LaunchConfirm.css"));
    expect(decl(css, ".launch-overlay", "position")).toBe("fixed");
    expect(decl(css, ".launch-box", "position")).toBe("fixed");
    expect([decl(css, ".launch-bar .dispatch-btn", "flex"), decl(css, ".launch-bar .dispatch-btn", "padding"), decl(css, ".launch-bar .dispatch-btn", "white-space")])
      .toEqual(["none", "0", "nowrap"]);
    expect(css).not.toMatch(/transform|transition|animation/);
  });
});
