// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import i18n from "../i18n";
import zh from "../locales/zh-TW/backup.json";
import {
  BackupError,
  SessionError,
  type BackupStatus,
  type CreateSessionOptions,
} from "../lib/sidecar";
import { BackupCard } from "./BackupCard";

// mock 樣板照既有的 CommonConfigCard.test.tsx：importOriginal 保留其他匯出，只替換要控的幾支
const fetchBackupStatus = vi.fn<(port: number) => Promise<BackupStatus>>();
const putBackupDir = vi.fn<(port: number, path: string) => Promise<unknown>>();
const pickDirectory = vi.fn<() => Promise<string | null>>();
const createSession = vi.fn<(port: number, opts: CreateSessionOptions) => Promise<string>>();
const closeSession = vi.fn<(port: number, id: string) => Promise<void>>();

vi.mock("../lib/sidecar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/sidecar")>()),
  fetchBackupStatus: (port: number) => fetchBackupStatus(port),
  putBackupDir: (port: number, path: string) => putBackupDir(port, path),
  createSession: (port: number, opts: CreateSessionOptions) => createSession(port, opts),
  closeSession: (port: number, id: string) => closeSession(port, id),
}));
vi.mock("../lib/dialog", () => ({ pickDirectory: () => pickDirectory() }));
// xterm 進 jsdom 會炸（canvas/WebGL）；本卡只需驗「終端機有沒有被掛上、掛在哪個 session」
vi.mock("./Terminal", () => ({
  Terminal: ({
    sessionId,
    tabId,
    onEnded,
  }: {
    sessionId: string;
    tabId: string;
    onEnded?: () => void;
  }) => (
    <div data-testid="terminal" data-session={sessionId} data-tab={tabId}>
      {/* 讓測試能模擬 PTY EOF */}
      <button type="button" data-testid="end-session" onClick={() => onEnded?.()} />
    </div>
  ),
}));

const OK: BackupStatus = {
  configured: true,
  backup_dir: "/out/backups",
  dir_status: "dir",
  containment: "ok",
  script_available: true,
  restore_script_available: true,
  python3_available: true,
  last_attempt_failed: false,
  bundles: [
    { name: "claude-backup-20260727-1432.tar.gz", created_ts: 1785220320, size_bytes: 168820736 },
  ],
  last_backup_ts: 1785220320,
  days_since: 3,
};

function mockStatus(overrides: Partial<BackupStatus> = {}) {
  fetchBackupStatus.mockResolvedValue({ ...OK, ...overrides });
}

beforeEach(async () => {
  await i18n.changeLanguage("zh-TW");   // 固定語言，斷言才對得上 catalog
  vi.clearAllMocks();
  putBackupDir.mockResolvedValue({ ok: true, backup_dir: "/picked" });
  createSession.mockResolvedValue("session-1");
  closeSession.mockResolvedValue(undefined);
});
afterEach(cleanup);   // vitest 無 globals，cleanup 要自己掛

describe("BackupCard", () => {
  it("未設定時顯示引導與選擇位置的按鈕", async () => {
    mockStatus({ configured: false, backup_dir: "", dir_status: "missing" });
    render(<BackupCard port={1} />);
    await screen.findByText(zh.blocked.not_configured);
    expect(screen.getByRole("button", { name: zh.chooseLocation })).toBeTruthy();
  });

  it("已設定且目錄可用時顯示路徑", async () => {
    mockStatus();
    render(<BackupCard port={1} />);
    await screen.findByText("/out/backups");
    expect(screen.queryByText(zh.blocked.not_configured)).toBeNull();
  });

  it.each([
    ["missing", zh.blocked.dir_missing],
    ["not_dir", zh.blocked.dir_not_dir],
    ["denied", zh.blocked.dir_denied],
  ] as const)("目錄異常 %s 顯示可分辨的說明", async (status, message) => {
    mockStatus({ dir_status: status });
    render(<BackupCard port={1} />);
    await screen.findByText(message);
  });

  it.each([
    ["inside_source", zh.blocked.inside_source],
    ["is_home", zh.blocked.is_home],
    ["is_root", zh.blocked.is_root],
    ["invalid", zh.blocked.invalid],
  ] as const)("位置不合法 %s 顯示可分辨的說明", async (containment, message) => {
    mockStatus({ containment });
    render(<BackupCard port={1} />);
    await screen.findByText(message);
  });

  it("位置不合法且目錄也不存在時，顯示位置那條——把目錄建出來也沒用", async () => {
    mockStatus({ containment: "inside_source", dir_status: "missing" });
    render(<BackupCard port={1} />);
    await screen.findByText(zh.blocked.inside_source);
    expect(screen.queryByText(zh.blocked.dir_missing)).toBeNull();
  });

  it("選完位置會存回後端並重新讀狀態", async () => {
    mockStatus({ configured: false, backup_dir: "", dir_status: "missing" });
    pickDirectory.mockResolvedValue("/picked");
    render(<BackupCard port={1} />);
    fireEvent.click(await screen.findByRole("button", { name: zh.chooseLocation }));
    await waitFor(() => expect(putBackupDir).toHaveBeenCalledWith(1, "/picked"));
    expect(fetchBackupStatus).toHaveBeenCalledTimes(2);   // 初次載入 + 存完回讀
  });

  it("取消選擇時不寫入", async () => {
    mockStatus({ configured: false, backup_dir: "", dir_status: "missing" });
    pickDirectory.mockResolvedValue(null);
    render(<BackupCard port={1} />);
    fireEvent.click(await screen.findByRole("button", { name: zh.chooseLocation }));
    await waitFor(() => expect(pickDirectory).toHaveBeenCalled());
    expect(putBackupDir).not.toHaveBeenCalled();
  });

  it("後端拒絕時顯示 i18n 文案，不外洩判別碼", async () => {
    mockStatus({ configured: false, backup_dir: "", dir_status: "missing" });
    pickDirectory.mockResolvedValue("foo");
    putBackupDir.mockRejectedValue(new BackupError("backup_dir_invalid", 400));
    render(<BackupCard port={1} />);
    fireEvent.click(await screen.findByRole("button", { name: zh.chooseLocation }));
    await screen.findByText(zh.blocked.invalid);
    expect(screen.queryByText(/backup_dir_invalid/)).toBeNull();
  });

  it("判別碼沒有對應文案時退回通用訊息，仍不顯示原文", async () => {
    mockStatus({ configured: false, backup_dir: "", dir_status: "missing" });
    pickDirectory.mockResolvedValue("/x");
    putBackupDir.mockRejectedValue(new BackupError("something_new", 400));
    render(<BackupCard port={1} />);
    fireEvent.click(await screen.findByRole("button", { name: zh.chooseLocation }));
    await screen.findByText(zh.errors.saveFailed);
    expect(screen.queryByText(/something_new/)).toBeNull();
  });
});

describe("BackupCard 天數與清單", () => {
  it("顯示天數與備份包大小", async () => {
    mockStatus();
    render(<BackupCard port={1} />);
    await screen.findByText(zh.daysAgo.replace("{{count}}", "3"));
    expect(screen.getByText("161.0 MB")).toBeTruthy();
  });

  it("今天備份過時說「今天」而不是「0 天前」", async () => {
    mockStatus({ days_since: 0 });
    render(<BackupCard port={1} />);
    await screen.findByText(zh.today);
  });

  it("從未備份時說「從未備份」，不是 0 天前", async () => {
    mockStatus({ bundles: [], last_backup_ts: null, days_since: null });
    render(<BackupCard port={1} />);
    await screen.findByText(zh.neverBackedUp);
    expect(screen.queryByText(zh.bundles)).toBeNull();   // 沒有備份包就不列空清單
  });

  it("超過五份才給展開，展開後全部列出", async () => {
    const many = Array.from({ length: 7 }, (_, i) => ({
      name: `claude-backup-2026072${i}-1000.tar.gz`,
      created_ts: 1785220320 + i,
      size_bytes: 1024,
    }));
    mockStatus({ bundles: many });
    render(<BackupCard port={1} />);
    const expand = await screen.findByRole("button", {
      name: zh.showAll.replace("{{count}}", "7"),
    });
    expect(screen.getAllByText("1.0 KB")).toHaveLength(5);
    fireEvent.click(expand);
    expect(screen.getAllByText("1.0 KB")).toHaveLength(7);
  });
});

describe("BackupCard 執行", () => {
  it("按預覽只送 kind 與 backup_mode——不含命令字串也不含路徑", async () => {
    mockStatus();
    render(<BackupCard port={1} />);
    fireEvent.click(await screen.findByRole("button", { name: zh.preview }));
    await waitFor(() => expect(createSession).toHaveBeenCalled());
    const [, opts] = createSession.mock.calls[0];
    expect(opts).toEqual({ path: "", kind: "backup", backupMode: "list" });
    expect(JSON.stringify(opts)).not.toMatch(/backup-claude|\/Users|bash/);
  });

  it("掛載時只讀一次狀態——「session 收掉就回讀」不能在初次掛載也觸發", async () => {
    mockStatus();
    render(<BackupCard port={1} />);
    await screen.findByRole("button", { name: zh.preview });
    expect(fetchBackupStatus).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["script_available", zh.blocked.script_missing],
    ["python3_available", zh.blocked.python3_missing],
  ] as const)("%s 為否時說明原因並且沒有預覽鈕", async (flag, message) => {
    mockStatus({ [flag]: false });
    render(<BackupCard port={1} />);
    await screen.findByText(message);
    expect(screen.queryByRole("button", { name: zh.preview })).toBeNull();
  });

  it("後端擋下時顯示 i18n 文案，不外洩判別碼", async () => {
    mockStatus();
    createSession.mockRejectedValue(new SessionError("python3_missing", 400));
    render(<BackupCard port={1} />);
    fireEvent.click(await screen.findByRole("button", { name: zh.preview }));
    await screen.findByText(zh.blocked.python3_missing);
    expect(screen.queryByText(/python3_missing$/)).toBeNull();
  });
});

it("session 建起來後掛上卡內終端機", async () => {
  mockStatus();
  render(<BackupCard port={1} />);
  fireEvent.click(await screen.findByRole("button", { name: zh.preview }));
  const term = await screen.findByTestId("terminal");
  expect(term.getAttribute("data-session")).toBe("session-1");
});

describe("BackupCard 立即備份", () => {
  it("送出 run 模式", async () => {
    mockStatus();
    render(<BackupCard port={1} />);
    fireEvent.click(await screen.findByRole("button", { name: zh.runNow }));
    await waitFor(() => expect(createSession).toHaveBeenCalled());
    expect(createSession.mock.calls[0][1]).toEqual({
      path: "",
      kind: "backup",
      backupMode: "run",
    });
  });

  it("執行中兩顆按鈕都停用——一次只跑一個", async () => {
    mockStatus();
    render(<BackupCard port={1} />);
    fireEvent.click(await screen.findByRole("button", { name: zh.runNow }));
    await waitFor(() => expect(screen.queryByTestId("terminal")).toBeTruthy());
    expect(screen.getByRole("button", { name: zh.runNow }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: zh.preview }).hasAttribute("disabled")).toBe(true);
  });

  it("跑完後按鈕解除停用，但終端機留在原地讓人看輸出", async () => {
    mockStatus();
    render(<BackupCard port={1} />);
    fireEvent.click(await screen.findByRole("button", { name: zh.runNow }));
    fireEvent.click(await screen.findByTestId("end-session"));   // 模擬 PTY EOF
    await waitFor(() =>
      expect(screen.getByRole("button", { name: zh.runNow }).hasAttribute("disabled")).toBe(false),
    );
    expect(screen.getByRole("button", { name: zh.preview }).hasAttribute("disabled")).toBe(false);
    expect(screen.queryByTestId("terminal")).toBeTruthy();
  });

  it("跑完後回讀狀態——天數與清單不能停在舊值", async () => {
    mockStatus();
    render(<BackupCard port={1} />);
    fireEvent.click(await screen.findByRole("button", { name: zh.runNow }));
    await waitFor(() => expect(fetchBackupStatus).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId("end-session"));
    await waitFor(() => expect(fetchBackupStatus).toHaveBeenCalledTimes(2));
  });

  it("預覽跑完後仍能按立即備份（不必重開設定頁）", async () => {
    mockStatus();
    render(<BackupCard port={1} />);
    fireEvent.click(await screen.findByRole("button", { name: zh.preview }));
    fireEvent.click(await screen.findByTestId("end-session"));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: zh.runNow }).hasAttribute("disabled")).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: zh.runNow }));
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(2));
    expect(createSession.mock.calls[1][1]).toMatchObject({ backupMode: "run" });
  });

  it("last_attempt_failed 時多一行提示，但不停用備份", async () => {
    mockStatus({ last_attempt_failed: true });
    render(<BackupCard port={1} />);
    await screen.findByText(zh.lastAttemptFailed);
    expect(screen.getByRole("button", { name: zh.runNow }).hasAttribute("disabled")).toBe(false);
  });

  it("沒有殘骸時不顯示未完成提示", async () => {
    mockStatus();
    render(<BackupCard port={1} />);
    await screen.findByRole("button", { name: zh.runNow });
    expect(screen.queryByText(zh.lastAttemptFailed)).toBeNull();
  });
});

describe("BackupCard 執行中的位置變更", () => {
  it("執行中不能改位置——備份寫舊位置、回讀掃新位置會讓成功的備份憑空消失", async () => {
    mockStatus();
    render(<BackupCard port={1} />);
    fireEvent.click(await screen.findByRole("button", { name: zh.runNow }));
    await waitFor(() => expect(screen.queryByTestId("terminal")).toBeTruthy());
    expect(screen.getByRole("button", { name: zh.change }).hasAttribute("disabled")).toBe(true);
  });

  it("跑完後恢復可改位置", async () => {
    mockStatus();
    render(<BackupCard port={1} />);
    fireEvent.click(await screen.findByRole("button", { name: zh.runNow }));
    fireEvent.click(await screen.findByTestId("end-session"));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: zh.change }).hasAttribute("disabled")).toBe(false),
    );
  });
});

describe("BackupCard 離開提示", () => {
  it("執行中提醒關閉設定會中斷——設定頁是條件掛載的 modal，卸載會殺掉子程序", async () => {
    mockStatus();
    render(<BackupCard port={1} />);
    fireEvent.click(await screen.findByRole("button", { name: zh.runNow }));
    await screen.findByText(zh.leaveHint);
  });

  it("沒在跑就不顯示", async () => {
    mockStatus();
    render(<BackupCard port={1} />);
    await screen.findByRole("button", { name: zh.runNow });
    expect(screen.queryByText(zh.leaveHint)).toBeNull();
  });

  it("跑完就收起來", async () => {
    mockStatus();
    render(<BackupCard port={1} />);
    fireEvent.click(await screen.findByRole("button", { name: zh.runNow }));
    fireEvent.click(await screen.findByTestId("end-session"));
    await waitFor(() => expect(screen.queryByText(zh.leaveHint)).toBeNull());
  });
});

describe("BackupCard onBusyChange", () => {
  it("請求在途與 PTY 執行中都回報 true，只有 EOF 後才回報 false", async () => {
    mockStatus();
    let resolveSession!: (id: string) => void;
    createSession.mockReturnValue(new Promise<string>((r) => { resolveSession = r; }));
    const onBusyChange = vi.fn<(busy: boolean) => void>();
    render(<BackupCard port={1} onBusyChange={onBusyChange} />);
    fireEvent.click(await screen.findByRole("button", { name: zh.runNow }));
    await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(true));   // 請求在途
    await act(async () => { resolveSession("session-1"); });
    await screen.findByTestId("terminal");                                      // PTY 已建立
    expect(onBusyChange).toHaveBeenLastCalledWith(true);                         // 執行中仍是 true（只回報 starting 的變異會在這裡紅）
    fireEvent.click(screen.getByTestId("end-session"));
    await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(false));
  });

  it("狀態先讀不到、之後才讀到：不拋 hook 順序錯誤，全程只回報 false", async () => {
    let resolveStatus!: (s: BackupStatus) => void;
    fetchBackupStatus.mockReturnValue(new Promise<BackupStatus>((r) => { resolveStatus = r; }));
    const onBusyChange = vi.fn<(busy: boolean) => void>();
    render(<BackupCard port={1} onBusyChange={onBusyChange} />);
    expect(onBusyChange).toHaveBeenLastCalledWith(false);   // 卡片還沒畫（status 為 null）時也已回報
    await act(async () => { resolveStatus(OK); });           // null → 有值：hook 順序放錯會在這次 render 拋錯
    await screen.findByRole("button", { name: zh.runNow });
    expect(onBusyChange.mock.calls.every(([v]) => v === false)).toBe(true);
  });

  it("建立失敗後的狀態回讀也失敗：卡片消失，最後回報是 false", async () => {
    // BackupCard 在建立失敗（!created）後會 await refresh()；讓第一次探測成功、第二次（回讀）失敗，
    // 才會走到 setStatus(null) 使卡片消失那條路徑
    fetchBackupStatus.mockResolvedValueOnce(OK).mockRejectedValue(new Error("down"));
    createSession.mockRejectedValue(new Error("boom"));
    const onBusyChange = vi.fn<(busy: boolean) => void>();
    render(<BackupCard port={1} onBusyChange={onBusyChange} />);
    fireEvent.click(await screen.findByRole("button", { name: zh.runNow }));
    await waitFor(() => expect(onBusyChange).toHaveBeenCalledWith(true));
    await waitFor(() => expect(fetchBackupStatus).toHaveBeenCalledTimes(2));   // 回讀確實發生且失敗
    await waitFor(() => expect(screen.queryByRole("button", { name: zh.runNow })).toBeNull());   // 卡片消失
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
  });

  it("沒傳 onBusyChange 照常運作", async () => {
    mockStatus();
    render(<BackupCard port={1} />);
    await screen.findByRole("button", { name: zh.runNow });
  });
});
