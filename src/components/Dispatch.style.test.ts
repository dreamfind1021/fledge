import { describe, expect, it } from "vitest";
import { THEMES } from "../lib/themeIds";
import {
  baseLevel, containerBlock, contrast, cssRules, decl, hasDecl, readCss, rootBlock, stripComments, themeBlock, tokenNames,
} from "../testing/cssRules";

// 調度面板與側欄入口的樣式防線。
const css = stripComments(readCss("/src/components/Dispatch.css"));
const base = baseLevel(css);
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
  selector: m[1].trim(),
  decls: m[2].split(";").map((d) => d.trim()).filter(Boolean),
}));
const all = rules.flatMap((r) => r.decls.map((d) => `${r.selector} → ${d}`));

// [文字的規則, 它坐落的底色規則]
const PAIRS: [string, string][] = [
  [".dispatch-head h1", ".dispatch-root"],
  [".dispatch-tag", ".dispatch-tag"],
  [".dispatch-note", ".dispatch-root"],
  [".dispatch-note", ".dispatch-sec"],
  [".dispatch-warn", ".dispatch-warn"],
  [".dispatch-sec h2", ".dispatch-sec"],
  [".dispatch-n", ".dispatch-n"],
  [".dispatch-run", ".dispatch-run"],
  [".dispatch-run:hover", ".dispatch-run:hover"],
  [".dispatch-run[aria-pressed=\"true\"]", ".dispatch-run[aria-pressed=\"true\"]"],
  [".dispatch-run-meta", ".dispatch-run"],
  [".dispatch-run-meta", ".dispatch-run:hover"],
  [".dispatch-run[aria-pressed=\"true\"] .dispatch-run-meta", ".dispatch-run[aria-pressed=\"true\"]"],
  [".dispatch-badge", ".dispatch-badge"],
  [".dispatch-kind", ".dispatch-card-proposal .dispatch-kind"],
  [".dispatch-kind", ".dispatch-card-inbox .dispatch-kind"],
  [".dispatch-kind", ".dispatch-card-manual .dispatch-kind"],
  [".dispatch-card-body h3", ".dispatch-card"],
  [".dispatch-facts dt", ".dispatch-card"],
  [".dispatch-facts dd", ".dispatch-card"],
  [".dispatch-brief-head", ".dispatch-card"],
  [".dispatch-brief-more", ".dispatch-card"],
  [".dispatch-text", ".dispatch-text"],
  [".dispatch-preamble summary", ".dispatch-card"],
  [".dispatch-note", ".dispatch-card"],
  [".dispatch-btn", ".dispatch-btn"],
  [".dispatch-btn", ".dispatch-btn:hover"],
  [".dispatch-btn-primary", ".dispatch-btn-primary"],
  [".dispatch-btn-primary", ".dispatch-btn-primary:hover"],
  [".dispatch-btn:disabled", ".dispatch-btn:disabled"],
  [".dispatch-work h3", ".dispatch-work"],
  [".dispatch-work-meta", ".dispatch-work"],
  [".dispatch-note", ".dispatch-work"],
  [".dispatch-write-title", ".dispatch-write"],
  [".dispatch-write-label", ".dispatch-write"],
  [".dispatch-field", ".dispatch-field"],
  [".dispatch-entry", ".dispatch-entry"],
  [".dispatch-entry:hover", ".dispatch-entry:hover"],
];

describe.each(THEMES)("調度面板的文字對比：%s", (theme) => {
  const { paintColor } = cssRules(base, theme);
  it.each(PAIRS)("%s 在 %s 上 ≥ 4.5", (fg, bg) => {
    expect(contrast(paintColor(fg, "color"), paintColor(bg, "background"))).toBeGreaterThanOrEqual(4.5);
  });
});

describe("Dispatch.css 的規矩", () => {
  it("掃得到宣告（掃描失效時下面幾條會空轉）", () => {
    expect(all.length).toBeGreaterThan(40);
  });

  it("每條有文字色的規則都列在對比清單裡", () => {
    const painted = rules.filter((r) => r.decls.some((d) => /^color\s*:/.test(d))).map((r) => r.selector);
    expect(painted.length).toBeGreaterThan(0);
    expect(painted.filter((s) => !PAIRS.some(([fg]) => fg === s))).toEqual([]);
  });

  it("不用 opacity 淡化、不畫分隔線、不寫死顏色、不給 fallback", () => {
    const banned = /(^|→ )(opacity|filter|border-(top|bottom|left|right)[\w-]*)\s*:|--(divider|border|term-divider)(?![\w-])|#[0-9a-fA-F]{3,8}\b|\b(rgb|rgba|hsl|hsla)\(|var\(\s*--[\w-]+\s*,/;
    expect(all.filter((d) => banned.test(d))).toEqual([]);
  });

  it("不用外框、外輪廓或陰影畫線", () => {
    const drawn = rules.flatMap((r) => r.decls.filter((d) => {
      const [prop, value = ""] = d.split(/\s*:\s*/);
      if (/^(none|0)$/.test(value)) return false;
      if (/^border(?!-radius)(-[a-z]+)*$/.test(prop)) return true;
      // 焦點外框是唯一的例外
      if (/^outline(?!-offset)/.test(prop)) return !r.selector.split(",").every((s) => s.includes(":focus-visible"));
      // 只准主題的浮起陰影；自己寫位移的陰影就能畫出一條線
      return prop === "box-shadow" && !/^var\(--[a-z-]*shadow[a-z-]*\)$/.test(value);
    }).map((d) => `${r.selector} → ${d}`));
    expect(drawn).toEqual([]);
  });

  it("用到的變數每個主題都有定義", () => {
    const used = [...css.matchAll(/var\(\s*--([a-z0-9-]+)/g)].map((m) => m[1]);
    expect(used.length).toBeGreaterThan(0);
    for (const theme of THEMES) {
      const defined = new Set([...tokenNames(rootBlock()), ...tokenNames(themeBlock(theme))]);
      expect(used.filter((name) => !defined.has(name))).toEqual([]);
    }
  });

  it("選擇器一律有自己的前綴，不影響別的畫面", () => {
    const selectors = rules.flatMap((r) => r.selector.split(",").map((s) => s.trim()));
    expect(selectors.filter((s) => !s.startsWith(".dispatch-"))).toEqual([]);
  });

  it("面板寬度不足 900px 時單欄：看容器寬度，不看視窗", () => {
    expect(decl(base, ".dispatch-root", "container-type")).toBe("inline-size");
    expect(decl(base, ".dispatch-root", "container-name")).toBe("dispatch");
    expect(decl(base, ".dispatch-cols", "grid-template-columns")).toBe("minmax(0, 1fr)");
    expect(decl(containerBlock(css, "dispatch", 900), ".dispatch-cols", "grid-template-columns"))
      .toBe("minmax(0, 1.25fr) minmax(0, 1fr)");
    expect(css).not.toContain("@media");
  });

  it("交接全文自己捲：最高 40vh、長行會折；卡片本身不捲，按鈕不會被推進捲動區", () => {
    expect(decl(base, ".dispatch-text", "max-height")).toBe("40vh");
    expect(decl(base, ".dispatch-text", "overflow")).toBe("auto");
    expect(decl(base, ".dispatch-text", "white-space")).toBe("pre-wrap");
    expect(decl(base, ".dispatch-text", "overflow-wrap")).toBe("anywhere");
    expect(css).not.toMatch(/\.dispatch-card(-body)? \{[^}]*(max-height|overflow: auto)/);
  });

  it("警告裡會放檔案寫的標題：很長又沒有空格也會折行，不撐寬畫面", () => {
    expect(decl(base, ".dispatch-warn", "overflow-wrap")).toBe("anywhere");
  });

  it("「清單剛變動」一直占著位置：出現和消失都不會再推動按鈕", () => {
    expect(hasDecl(base, ".dispatch-moved", "visibility")).toBe(true);
    expect(decl(base, ".dispatch-moved", "visibility")).toBe("hidden");
    expect(decl(base, ".dispatch-moved.is-on", "visibility")).toBe("visible");
    expect(hasDecl(base, ".dispatch-moved", "display")).toBe(false);
  });

  it("標題列的說明排在 .dispatch-warn 後面：同樣的邊距才是它的，不會撐出固定高度的標題列", () => {
    expect(base.indexOf(".dispatch-head-note {")).toBeGreaterThan(base.indexOf(".dispatch-warn {"));
    expect(decl(base, ".dispatch-head-note", "padding")).toBe("4px 10px");
  });

  it("「看過了」那一列的「清單剛變動」自己占一行、排在後面：不和按鈕搶寬度，不會把它擠到別的位置", () => {
    expect(decl(base, ".dispatch-renewed .dispatch-moved", "flex")).toBe("0 0 100%");
    expect(decl(base, ".dispatch-renewed .dispatch-moved", "order")).toBe("1");
  });

  it("名稱與路徑裡的連續空白看得出來，不會和只差空白的另一個一樣", () => {
    for (const selector of [".dispatch-facts dd", ".dispatch-card-body h3", ".dispatch-work h3", ".dispatch-work-meta"]) {
      expect(decl(base, selector, "white-space"), selector).toBe("break-spaces");
    }
  });

  it("鍵盤走到時看得到外框", () => {
    for (const selector of [".dispatch-root :focus-visible", ".dispatch-entry:focus-visible"]) {
      expect(decl(base, selector, "outline")).toBe("2px solid var(--focus)");
    }
  });
});
