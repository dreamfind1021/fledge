// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import i18n from "../i18n";
import { Settings } from "./Settings";

// 設定視窗的「外觀」區（票 07，spec docs/planning/daylight-themes-design.md §5.2）：放在最上面、裡面是外觀選項
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setTheme: () => Promise.resolve() }) }));

describe("設定視窗的外觀區", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-TW");
  });
  afterEach(() => cleanup());

  it("一般分類第一個區塊是「外觀」、第二個是「語言」，裡面是六個主題選項", () => {
    const { container } = render(<Settings onClose={() => {}} onRerunOnboarding={() => {}} onResumeMigration={() => {}} />);
    const titles = [...container.querySelectorAll('.st-pane[data-pane="general"] .settings-sec-title')];
    expect(titles[0].textContent).toBe("外觀");
    expect(titles[0].className).toContain("settings-sec-title--first");
    // 同一個 pane 裡的第二個區塊（語言）不是第一個
    expect(titles[1].textContent).toBe("語言");
    expect(titles[1].className).not.toContain("settings-sec-title--first");
    const tile = titles[0].nextElementSibling;
    expect(tile?.className).toBe("settings-rrow");
    expect([...(tile?.querySelectorAll("button") ?? [])].map((b) => b.textContent)).toEqual(["午夜藍", "濃巧棕", "深鐵黑", "冷調灰", "柔潤黃", "櫻花粉"]);
  });
});
