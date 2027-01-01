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

const has = (body: string, prop: string, value: string) => new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*${value}\\b`, "i").test(body);
const rules = Object.entries(CSS).flatMap(([path, text]) => [...stripComments(text).matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .flatMap(([, selectors, body]) => selectors.split(",").map((s) => ({ name: `${path} ${s.trim().replace(/\s+/g, " ")}`, body }))));
const fixed = rules.filter((r) => has(r.body, "position", "fixed"));

describe("固定在畫面上的東西都歸過類", () => {
  it("每個樣式檔都讀得到內容（讀到空的，下面幾條會空轉）", () => {
    expect(Object.keys(CSS)).toEqual(expect.arrayContaining(["/src/App.css", "/src/components/ContextMenu.css"]));
    expect(Object.entries(CSS).filter(([, text]) => text.trim() === "").map(([path]) => path)).toEqual([]);
    expect(Object.values(CODE).filter((text) => text.includes("useFloatNote(")).length).toBeGreaterThan(1);
  });

  it("清單和樣式檔裡的一條不多、一條不少", () => {
    expect([...new Set(fixed.map((r) => r.name))].sort()).toEqual([...COVERS, ...NOTED, ...CLICK_THROUGH].sort());
  });

  it("說是擋不到滑鼠的，真的擋不到", () => {
    expect(fixed.filter((r) => CLICK_THROUGH.includes(r.name) && !has(r.body, "pointer-events", "none"))).toEqual([]);
  });

  it("元件裡不直接寫固定定位：寫在那裡上面掃不到", () => {
    const inline = /position["']?\s*:\s*["'`]fixed|position\s*=\s*["'`]fixed/;
    expect(Object.entries(CODE).filter(([, text]) => inline.test(text)).map(([path]) => path)).toEqual([]);
  });
});
