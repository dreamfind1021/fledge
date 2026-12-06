// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, fireEvent, waitFor } from "@testing-library/react";
import i18n from "../i18n";
import zh from "../locales/zh-TW/onboarding.json";
import { useAppStore } from "../store/useAppStore";
import type { CommonConfigPlan, DirStatus, TemplateInfo, TemplatePlan } from "../lib/sidecar";
import { DevEnvSection } from "./DevEnvSection";

const checkDir = vi.fn<(port: number, path: string) => Promise<DirStatus>>();
const commonConfigPlan = vi.fn<() => Promise<CommonConfigPlan>>();
const fetchTemplates = vi.fn<() => Promise<TemplateInfo[]>>();
const templatesPlan = vi.fn<() => Promise<TemplatePlan>>();

vi.mock("../lib/sidecar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/sidecar")>()),
  checkDir: (port: number, path: string) => checkDir(port, path),
  commonConfigPlan: () => commonConfigPlan(),
  // 後端推不出 source 時回 null，卡片退回第一個登記帳號——本檔各案例沿用這個舊慣例
  commonConfigSource: async () => null,
  fetchTemplates: () => fetchTemplates(),
  templatesPlan: () => templatesPlan(),
}));
vi.mock("../lib/dialog", () => ({ pickDirectory: vi.fn() }));

const accounts = {
  work: { config_dir: "~/.claude", label: "工作" },
  personal: { config_dir: "~/.claude-tc", label: "私人" },
};

const onRerun = vi.fn<() => void>();
const renderSection = (onPending = vi.fn<(count: number) => void>()) => ({
  ...render(
    <DevEnvSection port={1234} accounts={accounts} onRerunOnboarding={onRerun} onPendingChange={onPending} />,
  ),
  onPending,
});

describe("DevEnvSection 設定頁「開發環境」區", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-TW"); // 固定語言，斷言才對得上 catalog
    onRerun.mockReset();
    checkDir.mockReset().mockResolvedValue("dir");
    commonConfigPlan.mockReset().mockResolvedValue({
      source_dir: "/Users/x/.claude",
      operations: [
        {
          account: "personal", entry: "commands", target_path: "/t/commands",
          state: "missing", action: "create_link", needs_overwrite: false,
        },
        {
          account: "personal", entry: "CLAUDE.md", target_path: "/t/CLAUDE.md",
          state: "content_differs", action: "backup_and_copy", needs_overwrite: true,
        },
      ],
    });
    fetchTemplates.mockReset().mockResolvedValue([
      {
        id: "project-starter", label: "Project starter", description: "en",
        source_class: "public", available: true,
      },
    ]);
    templatesPlan.mockReset().mockResolvedValue({
      template: "project-starter", destination: "/p", state: "not_installed", operations: [],
    });
    useAppStore.setState({ port: 1234, projects: [] });
  });
  afterEach(cleanup); // vitest 未開 globals → testing-library 不會自動 cleanup

  // 沒有摺疊殼：兩張卡直接顯示；待處理數改由 callback 往上報（Settings 掛在分類按鈕上），
  // 分類被隱藏時使用者也看得到數字，所以卡片不必等點進分類才偵測
  it("沒有摺疊標題，兩張卡直接顯示，並回報待處理數 2", async () => {
    const ui = renderSection();

    expect(ui.container.querySelector(".st-fold")).toBeNull();
    await waitFor(() => expect(ui.onPending).toHaveBeenLastCalledWith(2));
    // 不必點任何東西，逐項授權勾選框就在
    await waitFor(() => expect(ui.container.querySelector(".st-check input")).toBeTruthy());
  });

  it("嵌著設定頁版共通設置卡與範本卡（同一元件，不是複製一份）", async () => {
    const ui = renderSection();
    await waitFor(() => expect(commonConfigPlan).toHaveBeenCalled());

    // 設定頁版的標誌：逐項授權勾選框 + 套用鍵（精靈版是 chip + 導覽列）
    await waitFor(() => expect(ui.container.querySelector(".st-check input")).toBeTruthy());
    expect(ui.getByText(zh.st.apply)).toBeTruthy();
    expect(ui.queryByText(zh.common.next)).toBeNull();
    // 範本卡也在
    await waitFor(() => expect(ui.getByText(zh.sys.tplTitle)).toBeTruthy());
    expect(ui.getByText(zh.sys.tpl["project-starter"].name)).toBeTruthy();
  });

  // 票 22 定案「中途離開不再自動彈」的配套出口：沒有這顆按鈕，中途離開的使用者就沒有回頭路
  it("「重跑引導」按鈕通知呼叫端重開精靈", async () => {
    const ui = renderSection();

    fireEvent.click(ui.getByText("重跑引導"));

    expect(onRerun).toHaveBeenCalledTimes(1);
  });

  it("沒有待處理項目時回報 0", async () => {
    commonConfigPlan.mockResolvedValue({
      source_dir: "/Users/x/.claude",
      operations: [
        {
          account: "personal", entry: "commands", target_path: "/t/commands",
          state: "ok", action: "skip", needs_overwrite: false,
        },
      ],
    });
    const ui = renderSection();

    await waitFor(() => expect(commonConfigPlan).toHaveBeenCalled());
    // 舊斷言查摺疊標題上的 chip 不存在——標題一刪就永遠通過，所以改驗回報的數字
    await waitFor(() => expect(ui.onPending).toHaveBeenLastCalledWith(0));
  });

  // 卡片的回報 effect 依賴 callback 引用；中間每 render 包一層新函式，props 不變的 rerender 也會再回報一次
  it("同一個 callback 重新 render 不會重複回報", async () => {
    const ui = renderSection();
    await waitFor(() => expect(ui.onPending).toHaveBeenLastCalledWith(2));
    expect(ui.onPending.mock.calls.length).toBeGreaterThan(0);   // 否則基線時從沒被呼叫，會變假綠
    const before = ui.onPending.mock.calls.length;

    ui.rerender(
      <DevEnvSection port={1234} accounts={accounts} onRerunOnboarding={onRerun} onPendingChange={ui.onPending} />,
    );
    await new Promise((r) => setTimeout(r, 0));

    expect(ui.onPending.mock.calls.length).toBe(before);
  });
});
