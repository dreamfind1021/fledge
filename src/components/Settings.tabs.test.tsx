// @vitest-environment jsdom
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import i18n from "../i18n";
import zhDash from "../locales/zh-TW/dashboard.json";
import { Settings } from "./Settings";

// 設定視窗改成左側分類（spec docs/superpowers/specs/2026-12-06-settings-tabs-design.md §4.2、§4.4）
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setTheme: () => Promise.resolve() }) }));

// 三張重卡換成替身，只數掛載／卸載次數：卸載備份／還原卡會關掉執行中的 PTY，切分類必須是純隱藏。
// vi.mock 會被提到檔頂，計數要用 vi.hoisted 才能在替身裡讀到
const counts = vi.hoisted(() => ({
  mounts: { backup: 0, restore: 0, dev: 0 },
  unmounts: { backup: 0, restore: 0, dev: 0 },
}));
function useTrack(kind: "backup" | "restore" | "dev") {
  useEffect(() => {
    counts.mounts[kind]++;
    return () => {
      counts.unmounts[kind]++;
    };
  }, [kind]);
}
vi.mock("./BackupCard", () => ({
  BackupCard: () => {
    useTrack("backup");
    return <div data-testid="backup" />;
  },
}));
vi.mock("./RestoreCard", () => ({
  RestoreCard: () => {
    useTrack("restore");
    return <div data-testid="restore" />;
  },
}));
vi.mock("./DevEnvSection", () => ({
  DevEnvSection: () => {
    useTrack("dev");
    return <div data-testid="dev" />;
  },
}));

const noop = () => {};
function mount(onClose: () => void = noop) {
  return render(<Settings onClose={onClose} onRerunOnboarding={noop} onResumeMigration={noop} />).container;
}
const IDS = ["general", "projects", "accounts", "memory", "ops"] as const;

beforeEach(async () => {
  await i18n.changeLanguage("zh-TW");
  for (const k of ["backup", "restore", "dev"] as const) {
    counts.mounts[k] = 0;
    counts.unmounts[k] = 0;
  }
});
afterEach(cleanup);

describe("設定視窗的左側分類", () => {
  it("左側依序是 5 個分類，預設選中「一般」", () => {
    const container = mount();
    const nav = [...container.querySelectorAll(".st-nav-item")];
    expect(nav.map((b) => b.textContent)).toEqual(["一般", "專案", "帳號與費用", "記憶", "環境與備份"]);
    expect(nav[0].getAttribute("aria-current")).toBe("page");
    expect(nav[0].className).toContain("is-on");
  });

  it("同一時間只有選中的 pane 沒有 hidden", () => {
    const container = mount();
    const visible = () => [...container.querySelectorAll(".st-pane:not([hidden])")].map((p) => p.getAttribute("data-pane"));
    expect(visible()).toEqual(["general"]);
    fireEvent.click(container.querySelector('[data-nav="projects"]')!);
    expect(visible()).toEqual(["projects"]);
  });

  it("每個 pane 都已渲染（隱藏的也在 DOM 裡）", () => {
    const container = mount();
    expect(container.querySelectorAll(".st-pane").length).toBe(5);
  });

  it("來回切過 5 個分類，備份卡／還原卡／開發環境區都沒有被卸載或重掛", () => {
    const container = mount();
    for (const id of [...IDS, "general"]) fireEvent.click(container.querySelector(`[data-nav="${id}"]`)!);
    expect(counts.mounts).toEqual({ backup: 1, restore: 1, dev: 1 });
    expect(counts.unmounts).toEqual({ backup: 0, restore: 0, dev: 0 });
  });

  it("語言切換在「一般」裡，不在標題列", () => {
    const container = mount();
    const general = within(container.querySelector('.st-pane[data-pane="general"]') as HTMLElement);
    // 用語言鈕自己的名稱查：主題按鈕也用 .lang-switch-btn，不能靠 class
    expect(general.getByRole("button", { name: "中文" })).toBeTruthy();
    expect(general.getByRole("button", { name: "English" })).toBeTruthy();
    expect(container.querySelector(".settings-head .lang-switch")).toBeNull();
  });

  it("沒有底部「完成」", () => {
    const container = mount();
    expect(container.querySelector(".settings-foot")).toBeNull();
    expect(screen.queryByText("完成")).toBeNull();
  });

  it("開啟時最後焦點在第一個分類按鈕", () => {
    const container = mount();
    expect(document.activeElement).toBe(container.querySelector(".st-nav-item"));
  });

  it("根目錄輸入框從未搶過焦點", () => {
    const seen: EventTarget[] = [];
    const rec = (e: Event) => {
      if (e.target) seen.push(e.target);
    };
    document.addEventListener("focusin", rec);
    try {
      mount();
    } finally {
      document.removeEventListener("focusin", rec);
    }
    // 至少看到分類按鈕取得焦點，監聽才算有效（監聽失效時這條不能假綠）
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.some((el) => (el as HTMLElement).classList?.contains("settings-input"))).toBe(false);
  });

  it("Esc、✕、點遮罩都會關閉", () => {
    const onEsc = vi.fn();
    mount(onEsc);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onEsc).toHaveBeenCalledTimes(1);
    cleanup();

    const onX = vi.fn();
    const c2 = mount(onX);
    fireEvent.click(c2.querySelector(".settings-head-close")!);
    expect(onX).toHaveBeenCalledTimes(1);
    cleanup();

    const onOverlay = vi.fn();
    const c3 = mount(onOverlay);
    fireEvent.click(c3.querySelector(".settings-overlay")!);
    expect(onOverlay).toHaveBeenCalledTimes(1);
  });

  it("根目錄說明在 projects pane 內", () => {
    const container = mount();
    const pane = container.querySelector('.st-pane[data-pane="projects"]') as HTMLElement;
    expect(within(pane).getByText(zhDash.settings.rootsNote)).toBeTruthy();
  });

  it("手動專案說明在 projects pane 內", () => {
    const container = mount();
    const pane = container.querySelector('.st-pane[data-pane="projects"]') as HTMLElement;
    expect(within(pane).getByText(zhDash.settings.manualNote)).toBeTruthy();
  });
});
