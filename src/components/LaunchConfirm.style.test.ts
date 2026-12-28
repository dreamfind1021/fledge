import { describe, expect, it } from "vitest";
import { THEMES } from "../lib/themeIds";
import { baseOf, contrast, cssRules, readCss, stripComments } from "../testing/cssRules";

// 開工確認框的樣式防線。按鈕、警告、「下面還有」沿用 Dispatch.css 的規則，由 Dispatch.style.test.ts 看。
const css = baseOf("/src/components/LaunchConfirm.css");
const panel = baseOf("/src/components/Dispatch.css");
const TEXTS = [".launch-overlay", ".launch-list dt", ".launch-list dd"];

describe.each(THEMES)("確認框的文字對比：%s", (theme) => {
  const box = cssRules(css, theme);
  it.each(TEXTS)("%s 在框的底色上 ≥ 4.5", (selector) => {
    expect(contrast(box.paintColor(selector, "color"), box.paintColor(".launch-box", "background"))).toBeGreaterThanOrEqual(4.5);
  });
  it("「下面還有」在框的底色上 ≥ 4.5", () => {
    expect(contrast(cssRules(panel, theme).paintColor(".dispatch-brief-more", "color"), box.paintColor(".launch-box", "background"))).toBeGreaterThanOrEqual(4.5);
  });
});

describe("LaunchConfirm.css 的規矩", () => {
  const all = [...stripComments(readCss("/src/components/LaunchConfirm.css")).matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .flatMap(([, selector, body]) => body.split(";").map((d) => d.trim()).filter(Boolean).map((d) => `${selector.trim()} → ${d}`));

  it("有文字色的規則都列在對比清單裡", () => {
    expect(all.length).toBeGreaterThan(30);
    expect(all.filter((d) => / → color\s*:/.test(d)).map((d) => d.split(" → ")[0])).toEqual(TEXTS);
  });

  it("不用 opacity 淡化、不畫分隔線、不寫死顏色、不給 fallback；選擇器都有自己的前綴", () => {
    const banned = /→ (opacity|filter|border(-(top|bottom|left|right)[\w-]*)?)\s*:|--(divider|border|term-divider)(?![\w-])|#[0-9a-fA-F]{3,8}\b|\b(rgb|rgba|hsl|hsla)\(|var\(\s*--[\w-]+\s*,/;
    expect(all.filter((d) => banned.test(d))).toEqual([]);
    expect(all.filter((d) => !d.startsWith(".launch-"))).toEqual([]);
  });
});
