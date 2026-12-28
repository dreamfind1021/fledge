// @vitest-environment jsdom
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import i18n from "../i18n";
import zhDash from "../locales/zh-TW/dashboard.json";
import zhBackup from "../locales/zh-TW/backup.json";
import zhDispatch from "../locales/zh-TW/dispatch.json";
import zhRestore from "../locales/zh-TW/restore.json";
import enBackup from "../locales/en/backup.json";
import enRestore from "../locales/en/restore.json";
import { Settings } from "./Settings";

// 設定視窗改成左側分類（spec docs/superpowers/specs/2026-12-06-settings-tabs-design.md §4.2、§4.4）
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setTheme: () => Promise.resolve() }) }));

// 三張重卡換成替身，數掛載／卸載次數：卸載備份／還原卡會關掉執行中的 PTY，切分類必須是純隱藏。
// 替身也把收到的 callback 存起來，由 emit 觸發；真卡片的行為由 Settings.integration.test.tsx 守。
// vi.mock 會被提到檔頂，計數要用 vi.hoisted 才能在替身裡讀到
const counts = vi.hoisted(() => ({
  mounts: { backup: 0, restore: 0, dev: 0 },
  unmounts: { backup: 0, restore: 0, dev: 0 },
}));
const cbs = vi.hoisted(() => ({
  dev: undefined as ((n: number) => void) | undefined,
  backup: undefined as ((b: boolean) => void) | undefined,
  restore: undefined as ((b: boolean) => void) | undefined,
}));
// 每次 render 收到的 callback 引用，供「引用不變」那條檢查
const seen = vi.hoisted(() => ({
  dev: [] as unknown[],
  backup: [] as unknown[],
  restore: [] as unknown[],
}));
// 永遠可呼叫：未接線時 callback 是 undefined、什麼都不做，測試會紅在畫面斷言上而不是 TypeError
const emit = {
  dev: (n: number) => cbs.dev?.(n),
  backup: (b: boolean) => cbs.backup?.(b),
  restore: (b: boolean) => cbs.restore?.(b),
};
function useTrack(kind: "backup" | "restore" | "dev") {
  useEffect(() => {
    counts.mounts[kind]++;
    return () => {
      counts.unmounts[kind]++;
    };
  }, [kind]);
}
vi.mock("./BackupCard", () => ({
  BackupCard: (p: { onBusyChange?: (b: boolean) => void }) => {
    useTrack("backup");
    cbs.backup = p.onBusyChange;
    seen.backup.push(p.onBusyChange);
    return <div data-testid="backup" />;
  },
}));
vi.mock("./RestoreCard", () => ({
  RestoreCard: (p: { onBusyChange?: (b: boolean) => void }) => {
    useTrack("restore");
    cbs.restore = p.onBusyChange;
    seen.restore.push(p.onBusyChange);
    return <div data-testid="restore" />;
  },
}));
vi.mock("./DevEnvSection", () => ({
  DevEnvSection: (p: { onPendingChange?: (n: number) => void }) => {
    useTrack("dev");
    cbs.dev = p.onPendingChange;
    seen.dev.push(p.onPendingChange);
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
    // 不清空會跨測試累積：上一條的 callback 與 render 紀錄會讓這一條假綠
    cbs[k] = undefined;
    seen[k].length = 0;
  }
});
afterEach(cleanup);

describe("設定視窗的左側分類", () => {
  it("每顆分類按鈕帶 title＝全名（名稱被省略號截斷時仍看得到）", () => {
    const container = mount();
    const nav = [...container.querySelectorAll(".st-nav-item")];
    expect(nav.length).toBe(5);
    for (const b of nav) expect(b.getAttribute("title")).toBe(b.querySelector(".st-nav-label")?.textContent);
    expect(nav[4].getAttribute("title")).toBe("環境與備份");
  });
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

  it("總調度專案的卡片在「專案」最下面，不在別的分類", () => {
    const container = mount();
    const title = screen.getByText(zhDispatch.setting.title);
    const pane = container.querySelector('.st-pane[data-pane="projects"]')!;
    expect(pane.contains(title)).toBe(true);
    const titles = [...pane.querySelectorAll(".settings-sec-title")];
    expect(titles.length).toBeGreaterThan(1);
    expect(titles[titles.length - 1].contains(title)).toBe(true);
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

// 卡片在隱藏的分類裡時使用者看不到它們，待處理數與執行中狀態要往上報、掛在分類按鈕與標題列下方
describe("設定視窗的待處理數與執行中警告（替身層）", () => {
  const navOps = () => document.querySelector('.st-nav-item[data-nav="ops"]') as HTMLElement;
  const navButton = (id: string) => document.querySelector(`[data-nav="${id}"]`) as HTMLElement;

  it("待處理數顯示在「環境與備份」分類按鈕上，變 0 就消失", () => {
    mount();
    act(() => emit.dev(3));
    expect(navOps().querySelector(".b4-chip")?.textContent).toBe("3");
    act(() => emit.dev(0));
    expect(navOps().querySelector(".b4-chip")).toBeNull();
  });

  it("備份執行中：沿用備份卡的 leaveHint，任何分類都看得到，分類按鈕出現進行中標記", () => {
    const container = mount();
    act(() => emit.backup(true));
    const warn = container.querySelector(".settings-busy-warn");
    expect(warn?.textContent).toBe(zhBackup.leaveHint);
    expect(navOps().textContent).toContain("進行中");
    fireEvent.click(navButton("projects"));   // 切到別的分類
    expect(container.querySelector(".settings-busy-warn")).toBeTruthy();
    expect(container.querySelector(".settings-busy-warn")?.closest(".st-pane")).toBeNull();   // 不在任何 pane 裡
  });

  it("還原執行中顯示還原卡的 leaveHint，不是備份那句", () => {
    const container = mount();
    act(() => emit.restore(true));
    expect(container.querySelector(".settings-busy-warn")?.textContent).toBe(zhRestore.leaveHint);
  });

  it("備份與還原同時忙碌：兩句並列，其中一個結束只剩另一句，兩個都結束才消失", () => {
    const container = mount();
    act(() => { emit.backup(true); emit.restore(true); });
    expect(container.querySelector(".settings-busy-warn")?.textContent).toBe(zhBackup.leaveHint + zhRestore.leaveHint);
    act(() => emit.backup(false));
    expect(container.querySelector(".settings-busy-warn")?.textContent).toBe(zhRestore.leaveHint);
    act(() => emit.restore(false));
    expect(container.querySelector(".settings-busy-warn")).toBeNull();
  });

  it("執行中時分類按鈕顯示進行中標記而不是待處理數", () => {
    mount();
    act(() => { emit.dev(3); emit.backup(true); });
    expect(navOps().textContent).toContain("進行中");
    expect(navOps().querySelector(".b4-chip")).toBeNull();
  });

  // 卡片的回報 effect 都依賴 callback 引用：引用一變，effect 就重跑（onBusyChange 的 useCallback 與
  // setDevPending 原樣傳下去都由這條守住）
  it("切分類、狀態更新後，傳給三個子元件的 callback 引用不變", () => {
    mount();
    act(() => emit.dev(3));
    act(() => emit.backup(true));
    for (const id of IDS) fireEvent.click(navButton(id));
    for (const k of ["dev", "backup", "restore"] as const) {
      expect(seen[k].length).toBeGreaterThanOrEqual(2);   // 確實重畫過多次，「引用不變」才有意義
      // 未接線時替身收到 undefined，new Set([undefined]).size 也是 1——不先擋會假綠
      expect(seen[k].every((f) => typeof f === "function")).toBe(true);
      expect(new Set(seen[k]).size).toBe(1);
    }
  });

  // 英文兩張卡的 leaveHint 一字不差，並列兩次沒有資訊量；但只剩還原在跑時那一句仍要在
  it("英文下備份與還原同時忙碌、兩句相同時只顯示一句", async () => {
    await act(async () => { await i18n.changeLanguage("en"); });   // beforeEach 會切回 zh-TW，不污染其他條
    const container = mount();
    const ps = () => [...container.querySelectorAll(".settings-busy-warn p")].map((p) => p.textContent);
    // ① 雙忙：兩句相同只放一句
    act(() => { emit.backup(true); emit.restore(true); });
    expect(ps()).toEqual([enBackup.leaveHint]);
    // ② 備份先結束：只剩還原在跑，那一句不能因為「與備份相同」被省掉
    act(() => emit.backup(false));
    expect(ps()).toEqual([enRestore.leaveHint]);
    // ③ 全結束
    act(() => emit.restore(false));
    expect(container.querySelector(".settings-busy-warn")).toBeNull();
  });
});
