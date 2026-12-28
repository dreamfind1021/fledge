// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import i18n from "../i18n";
import zhDash from "../locales/zh-TW/dashboard.json";
import zhDispatch from "../locales/zh-TW/dispatch.json";
import zhBackup from "../locales/zh-TW/backup.json";
import zhOnb from "../locales/zh-TW/onboarding.json";
import zhRestore from "../locales/zh-TW/restore.json";
import { useAppStore } from "../store/useAppStore";
import type {
  AppConfigData,
  BackupStatus,
  CommonConfigPlan,
  CreateSessionOptions,
  DirStatus,
  MigrationStatus,
  RestorePlan,
  TemplateInfo,
  TemplatePlan,
} from "../lib/sidecar";
import { Settings } from "./Settings";

// 本檔不替換任何元件：掛真的 Settings＋真的備份卡／還原卡／開發環境區，只把 sidecar 請求與
// 終端機換掉。守的是 spec §7.2：切分類不卸載、不重發探測、執行中的 session 不被關。
// 替身層（Settings.tabs.test.tsx）看不到真卡片的回報 effect 與 session 生命週期，這裡補上。
const fetchConfig = vi.fn<(port: number) => Promise<AppConfigData>>();
const fetchBackupStatus = vi.fn<(port: number) => Promise<BackupStatus>>();
const fetchMigrationStatus = vi.fn<(port: number) => Promise<MigrationStatus>>();
const restorePlan = vi.fn<(port: number, bundle: string, dest?: string) => Promise<RestorePlan>>();
const commonConfigPlan = vi.fn<(port: number, req: unknown) => Promise<CommonConfigPlan>>();
const fetchTemplates = vi.fn<() => Promise<TemplateInfo[]>>();
const templatesPlan = vi.fn<() => Promise<TemplatePlan>>();
const checkDir = vi.fn<(port: number, path: string) => Promise<DirStatus>>();
const createSession = vi.fn<(port: number, opts: CreateSessionOptions) => Promise<string>>();
const closeSession = vi.fn<(port: number, id: string) => Promise<void>>();

vi.mock("../lib/sidecar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/sidecar")>()),
  // Settings 掛載時一定呼叫 loadConfig()，store 見到非 null 的 port 就會 fetchConfig(port)；
  // 不替換的話會對 http://127.0.0.1:1/api/config 發真實請求
  fetchConfig: (port: number) => fetchConfig(port),
  fetchBackupStatus: (port: number) => fetchBackupStatus(port),
  fetchMigrationStatus: (port: number) => fetchMigrationStatus(port),
  restorePlan: (port: number, bundle: string, dest?: string) => restorePlan(port, bundle, dest),
  commonConfigPlan: (port: number, req: unknown) => commonConfigPlan(port, req),
  // 後端推不出 source 時回 null，卡片退回第一個登記帳號——沿用 DevEnvSection.test.tsx 的慣例
  commonConfigSource: async () => null,
  fetchTemplates: () => fetchTemplates(),
  templatesPlan: () => templatesPlan(),
  checkDir: (port: number, path: string) => checkDir(port, path),
  createSession: (port: number, opts: CreateSessionOptions) => createSession(port, opts),
  closeSession: (port: number, id: string) => closeSession(port, id),
}));
vi.mock("../lib/dialog", () => ({ pickDirectory: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setTheme: () => Promise.resolve() }) }));
// xterm 進 jsdom 會炸（canvas/WebGL）；只需驗「終端機有沒有被掛上、掛在哪個 session」，
// end-session 按鈕模擬 PTY EOF（與 BackupCard.test.tsx／RestoreCard.test.tsx 同款）
vi.mock("./Terminal", () => ({
  Terminal: ({ sessionId, onEnded }: { sessionId: string; onEnded?: () => void }) => (
    <div data-testid="terminal" data-session={sessionId}>
      <button type="button" data-testid="end-session" onClick={() => onEnded?.()} />
    </div>
  ),
}));

const BUNDLE = "claude-backup-20260727-1432.tar.gz";
const RESTORE_DEST = "/home/me/.claude-restore-20260727-1432";
const BK: BackupStatus = {
  configured: true,
  backup_dir: "/out/backups",
  dir_status: "dir",
  containment: "ok",
  script_available: true,
  restore_script_available: true,
  python3_available: true,
  last_attempt_failed: false,
  bundles: [{ name: BUNDLE, created_ts: 1785220320, size_bytes: 168820736 }],
  last_backup_ts: 1785220320,
  days_since: 3,
};
// 兩個帳號的最小 config：共通設置卡要有第二個帳號才有東西可偵測
const CONFIG: AppConfigData = {
  version: 1,
  roots: [],
  accounts: {
    work: { config_dir: "~/.claude", label: "工作" },
    personal: { config_dir: "~/.claude-tc", label: "私人" },
  },
  manual_projects: [],
  project_overrides: {},
  ui: { theme: "nightfall" },
  kms_root: "",
  subscriptions: [],
};

function planWith(states: ("ok" | "missing")[]): CommonConfigPlan {
  return {
    source_dir: "/Users/x/.claude",
    operations: states.map((state, i) => ({
      account: "personal", entry: `e${i}`, target_path: `/t/e${i}`, state,
      action: state === "ok" ? "skip" : "create_link", needs_overwrite: false,
    })),
  } as CommonConfigPlan;
}

const NAV = ["general", "projects", "accounts", "memory", "ops"] as const;
const nav = (id: string) => document.querySelector(`.st-nav-item[data-nav="${id}"]`) as HTMLElement;
const warn = () => document.querySelector(".settings-busy-warn");
const probeCounts = () => ({
  config: fetchConfig.mock.calls.length,
  backup: fetchBackupStatus.mock.calls.length,
  migration: fetchMigrationStatus.mock.calls.length,
  common: commonConfigPlan.mock.calls.length,
  restore: restorePlan.mock.calls.length,
  templates: fetchTemplates.mock.calls.length,
  tplPlan: templatesPlan.mock.calls.length,
  checkDir: checkDir.mock.calls.length,
});

function mount() {
  return render(<Settings onClose={() => {}} onRerunOnboarding={() => {}} onResumeMigration={() => {}} />);
}
/** 等到三種探測都至少跑過一輪（還原預覽算出來＝還原卡載完） */
async function settled() {
  await screen.findByText(RESTORE_DEST);
  await waitFor(() => expect(commonConfigPlan).toHaveBeenCalled());
  await waitFor(() => expect(fetchTemplates).toHaveBeenCalled());
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

beforeEach(async () => {
  await i18n.changeLanguage("zh-TW");   // 固定語言，斷言才對得上 catalog
  vi.clearAllMocks();
  fetchConfig.mockResolvedValue(CONFIG);
  fetchBackupStatus.mockResolvedValue(BK);
  fetchMigrationStatus.mockResolvedValue({ state: "none" });
  restorePlan.mockResolvedValue({ bundle: BUNDLE, dest: RESTORE_DEST, dest_status: "ok" });
  commonConfigPlan.mockResolvedValue(planWith(["missing", "missing"]));
  fetchTemplates.mockResolvedValue([
    { id: "project-starter", label: "Project starter", description: "en", source_class: "public", available: true },
  ]);
  templatesPlan.mockResolvedValue({ template: "project-starter", destination: "/p", state: "not_installed", operations: [] });
  checkDir.mockResolvedValue("dir");
  createSession.mockResolvedValue("session-1");
  closeSession.mockResolvedValue(undefined);
  useAppStore.setState({ port: 1, config: CONFIG, projects: [] });
});
afterEach(cleanup);   // vitest 無 globals，cleanup 要自己掛

describe("Settings 整合（真卡片）", () => {
  it("總調度專案的回應比別張卡的晚到：不蓋掉剛存好的訂閱費，之後再加也不會少", async () => {
    const back = { ...CONFIG, subscriptions: [] as { name: string; monthly_cost: number }[], dispatcher_project: "" };
    const sentSubs: unknown[] = [];
    let finish!: () => void;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(init!.body as string);
      if (url.endsWith("/dispatcher-project")) back.dispatcher_project = body.path;
      else { sentSubs.push(body.subscriptions); back.subscriptions = body.subscriptions; }
      const resp = { ok: true, status: 200, json: async () => answer } as unknown as Response;
      const answer = structuredClone(back);      // 處理完那一刻的整份設定，和真的背景服務一樣
      return url.endsWith("/dispatcher-project") ? new Promise<Response>((r) => { finish = () => r(resp); }) : resp;
    }));
    fetchConfig.mockImplementation(async () => structuredClone(back));
    useAppStore.setState({ config: structuredClone(back), projectsLoaded: true, projects: [{ name: "hub", path: "/p/hub", account: "work", source: "manual", root: null, recent: null }] });
    const pane = (id: string) => document.querySelector(`.st-pane[data-pane="${id}"]`) as HTMLElement;
    const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const names = () => [...pane("accounts").querySelectorAll<HTMLInputElement>(".settings-subs-name")].map((e) => e.value);
    const addSub = async (name: string, cost: string) => {
      fireEvent.click(nav("accounts"));
      const all = within(pane("accounts"));
      fireEvent.click(all.getByRole("button", { name: zhDash.settings.add }));
      const last = (cls: string) => [...pane("accounts").querySelectorAll<HTMLInputElement>(cls)].slice(-1)[0];
      fireEvent.change(last(".settings-subs-name"), { target: { value: name } });
      fireEvent.change(last(".settings-subs-cost"), { target: { value: cost } });
      fireEvent.click(all.getByRole("button", { name: zhDash.settings.save }));
      await flush();
    };
    try {
      const first = mount();
      await settled();
      fireEvent.click(nav("projects"));
      fireEvent.change(screen.getByRole("combobox", { name: zhDispatch.setting.title }), { target: { value: "/p/hub" } });
      fireEvent.click(within(pane("projects")).getByRole("button", { name: zhDispatch.setting.save }));
      await flush();
      await addSub("X", "9");
      expect(useAppStore.getState().config?.subscriptions).toEqual([{ name: "X", monthly_cost: 9 }]);
      finish();
      await flush();
      expect(useAppStore.getState().config?.subscriptions).toEqual([{ name: "X", monthly_cost: 9 }]);
      expect(useAppStore.getState().config?.dispatcher_project).toBe("/p/hub");
      first.unmount();
      mount();
      await settled();
      expect(names()).toEqual(["X"]);
      await addSub("Y", "7");
      expect(sentSubs[sentSubs.length - 1]).toEqual([{ name: "X", monthly_cost: 9 }, { name: "Y", monthly_cost: 7 }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("初開設定：零次 createSession；切遍 5 個分類不增加任何載入請求", async () => {
    mount();
    await settled();
    expect(createSession).not.toHaveBeenCalled();
    const before = probeCounts();
    for (const id of [...NAV, "general"]) fireEvent.click(nav(id));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(probeCounts()).toEqual(before);
    expect(createSession).not.toHaveBeenCalled();
  });

  it("備份在「建立中」與「執行中」切分類再切回：只建立一次、沒關、警告全程在", async () => {
    mount();
    await settled();
    fireEvent.click(nav("ops"));
    let resolveSession!: (id: string) => void;
    createSession.mockReturnValue(new Promise<string>((r) => { resolveSession = r; }));
    fireEvent.click(await screen.findByRole("button", { name: zhBackup.runNow }));
    await waitFor(() => expect(warn()).toBeTruthy());   // 建立請求在途
    fireEvent.click(nav("general"));
    expect(warn()?.textContent).toContain(zhBackup.leaveHint);
    // 不在任何 pane 內——querySelector 查得到 hidden pane 裡的元素，不加這句「移進 ops pane」不會紅
    expect(warn()?.closest(".st-pane")).toBeNull();
    expect(closeSession).not.toHaveBeenCalled();
    await act(async () => { resolveSession("session-1"); });
    const term = await screen.findByTestId("terminal");   // 執行中
    expect(warn()).toBeTruthy();
    fireEvent.click(nav("ops")); fireEvent.click(nav("general")); fireEvent.click(nav("ops"));
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(closeSession).not.toHaveBeenCalled();
    expect(screen.getByTestId("terminal")).toBe(term);   // 同一個節點＝沒被卸載重掛
    expect(screen.getByTestId("terminal").getAttribute("data-session")).toBe("session-1");
    expect(warn()).toBeTruthy();
    fireEvent.click(screen.getByTestId("end-session"));
    await waitFor(() => expect(warn()).toBeNull());
  });

  it("還原在「建立中」與「執行中」切分類再切回：只建立一次、沒關、警告全程在", async () => {
    mount();
    await settled();   // 內含等還原預覽（展開位置）出現：run 鍵在那之前是 disabled，按了會假通過
    fireEvent.click(nav("ops"));
    let resolveSession!: (id: string) => void;
    createSession.mockReturnValue(new Promise<string>((r) => { resolveSession = r; }));
    fireEvent.click(screen.getByRole("button", { name: zhRestore.run }));
    await waitFor(() => expect(warn()).toBeTruthy());   // 建立請求在途
    fireEvent.click(nav("projects"));
    expect(warn()?.textContent).toContain(zhRestore.leaveHint);
    expect(warn()?.closest(".st-pane")).toBeNull();
    expect(closeSession).not.toHaveBeenCalled();
    await act(async () => { resolveSession("session-1"); });
    const term = await screen.findByTestId("terminal");   // 執行中
    expect(warn()).toBeTruthy();
    fireEvent.click(nav("ops")); fireEvent.click(nav("general")); fireEvent.click(nav("ops"));
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(closeSession).not.toHaveBeenCalled();
    expect(screen.getByTestId("terminal")).toBe(term);
    expect(screen.getByTestId("terminal").getAttribute("data-session")).toBe("session-1");
    expect(warn()).toBeTruthy();
    fireEvent.click(screen.getByTestId("end-session"));
    await waitFor(() => expect(warn()).toBeNull());
  });

  it("沒進過「環境與備份」，待處理數已在分類按鈕上；按重新檢查變全正常後 chip 消失；全部正常起始時沒有", async () => {
    const first = mount();
    await waitFor(() => expect(nav("ops").querySelector(".b4-chip")?.textContent).toBe("2"));
    // 切 pane 來回不重複探測
    const before = commonConfigPlan.mock.calls.length;
    for (const id of [...NAV, "general"]) fireEvent.click(nav(id));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(commonConfigPlan.mock.calls.length).toBe(before);

    // 同一個 Settings：下一輪探測改回全部正常，進 ops 按真實卡片的「重新檢查」。
    // 重新掛載第二個 Settings 測不到「只在數量大於 0 時才回報」——新的 Settings 本來就從 0 起算
    commonConfigPlan.mockResolvedValue(planWith(["ok", "ok"]));
    fireEvent.click(nav("ops"));
    fireEvent.click(screen.getByRole("button", { name: zhOnb.env.recheck }));
    await waitFor(() => expect(commonConfigPlan.mock.calls.length).toBeGreaterThan(before));
    await waitFor(() => expect(nav("ops").querySelector(".b4-chip")).toBeNull());
    first.unmount();

    mount();   // 另一個 render 直接以全部正常起始
    await settled();
    expect(nav("ops").querySelector(".b4-chip")).toBeNull();
  });
});
