import { describe, expect, it } from "vitest";
import { stripComments } from "../testing/cssRules";

// 防漏：蓋在畫面上的東西自己消失時，調度面板要停一下（`useFloatNote`）。新增一條 `position: fixed` 就要先歸類。
// 抓不到的：沿用舊樣式新掛一種橫幅、絕對定位的浮層、套件自己產生的。
const CSS = import.meta.glob("/src/**/*.css", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const CODE = import.meta.glob(["/src/**/*.{ts,tsx}", "!/src/**/*.test.{ts,tsx}"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;

/** 蓋住整個畫面的框：`useCoverFlags` 與確認框自己會讓面板停。 */
const COVERS = [
  "/src/App.css .confirm-overlay", "/src/components/LaunchConfirm.css .launch-overlay", "/src/components/LaunchConfirm.css .launch-box",
  "/src/components/Onboarding.css .ob-overlay", "/src/components/ProjectPicker.css .pp-overlay", "/src/components/Settings.css .settings-overlay",
  "/src/components/Splash.css .splash",
];
/** 露得出底下的：要用 `useFloatNote`。 */
const NOTED = ["/src/App.css .app-banner", "/src/App.css .app-banner-stack--bottom", "/src/App.css .app-toast", "/src/components/ContextMenu.css .ctx-menu"];
/** 擋不到滑鼠的。 */
const CLICK_THROUGH = ["/src/components/Onboarding.css .ob-glow", "/src/components/Onboarding.css .ob-glow-two", "/src/components/Splash.css .splash-glow"];

const FIXED = /^position\s*:\s*fixed\b/i;      // 屬性名稱要整個相同：`--position`、字串裡的字都不算

/** 每一條宣告與它所在的選擇器，巢狀的把外層接在前面；`@media` 這類不算選擇器。逐字走，不用一條正規表示式配大括號：那樣外層有巢狀規則時，外層自己的宣告會不見。 */
function declarations(css: string): { selector: string; text: string }[] {
  const found: { selector: string; text: string }[] = [];
  const open: string[] = [];
  let text = "";
  const end = () => {
    if (text.trim() !== "") found.push({ selector: open.filter((s) => !s.startsWith("@")).join(" "), text: text.trim() });
    text = "";
  };
  for (const c of stripComments(css)) {
    if (c === "{") { open.push(text.trim().replace(/\s+/g, " ")); text = ""; }
    else if (c === "}") { end(); open.pop(); }
    else if (c === ";") end();
    else text += c;
  }
  return found;
}

/** 同一件事用兩種方法數：逐字走出來的宣告，和直接在文字裡找的。 */
const counts = (css: string) => [declarations(css).filter((d) => FIXED.test(d.text)).length, stripComments(css).match(/(?<=[{;}]\s*)position\s*:\s*fixed\b/gi)?.length ?? 0];
const fixedIn = (css: string) => declarations(css).filter((d) => FIXED.test(d.text)).flatMap((d) => d.selector.split(",").map((s) => s.trim()));
const fixed = Object.entries(CSS).flatMap(([path, text]) => fixedIn(text).map((selector) => `${path} ${selector}`));

describe("固定在畫面上的東西都歸過類", () => {
  it("每個樣式檔都讀得到內容（讀到空的，下面幾條會空轉）", () => {
    expect(Object.keys(CSS)).toEqual(expect.arrayContaining(["/src/App.css", "/src/components/ContextMenu.css"]));
    expect(Object.entries(CSS).filter(([, text]) => text.trim() === "").map(([path]) => path)).toEqual([]);
    expect(Object.values(CODE).filter((text) => text.includes("useFloatNote(")).length).toBeGreaterThan(1);
  });

  it.each([
    [".a { position: fixed; }", [".a"]],
    [".a { position: fixed; & > button { color: red; } }", [".a"]],
    [".a { & > button { color: red; } position: fixed }", [".a"]],
    [".a { color: red; .b { top: 0; position: fixed; } }", [".a .b"]],
    ["@media (min-width: 1px) { .a, .b { position:fixed !important; } }", [".a", ".b"]],
    ["/* .a { position: fixed; } */ .b { position: sticky; }", []],
    ['.a::before { content: "position: fixed"; }', []],
    [".a { --position: fixed; position: relative; }", []],
  ])("掃得到：%s", (css, want) => {
    expect(fixedIn(css)).toEqual(want);
    const [walked, written] = counts(css);
    expect(walked).toBe(written);
  });

  it("樣式檔裡寫了幾次固定定位，就掃到幾條宣告", () => {
    for (const [path, text] of Object.entries(CSS)) {
      const [walked, written] = counts(text);
      expect([path, walked]).toEqual([path, written]);
    }
  });

  it("清單和樣式檔裡的一條不多、一條不少", () => {
    expect([...new Set(fixed)].sort()).toEqual([...COVERS, ...NOTED, ...CLICK_THROUGH].sort());
  });

  it("說是擋不到滑鼠的，真的擋不到", () => {
    const through = Object.entries(CSS).flatMap(([path, text]) => declarations(text).filter((d) => /^pointer-events\s*:\s*none\b/i.test(d.text)).flatMap((d) => d.selector.split(",").map((s) => `${path} ${s.trim()}`)));
    expect(CLICK_THROUGH.filter((name) => !through.includes(name))).toEqual([]);
  });

  it("元件裡不直接寫固定定位：寫在那裡上面掃不到", () => {
    const inline = /position["']?\s*:\s*["'`]fixed|position\s*=\s*["'`]fixed/;
    expect(Object.entries(CODE).filter(([, text]) => inline.test(text)).map(([path]) => path)).toEqual([]);
  });
});
