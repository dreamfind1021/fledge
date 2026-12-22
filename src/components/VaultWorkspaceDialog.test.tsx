// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import i18n from "../i18n";
import enVault from "../locales/en/vault.json";
import * as sidecar from "../lib/sidecar";
import { useAppStore } from "../store/useAppStore";
import { VaultWorkspaceDialog } from "./VaultWorkspaceDialog";

vi.mock("../lib/sidecar", async (orig) => ({
  ...(await orig<typeof import("../lib/sidecar")>()),
  fetchWorkspaceSuggestion: vi.fn(),
  putVaultWorkspace: vi.fn(),
}));

const cfg = (vault?: unknown) => ({ version: 1, roots: [], accounts: {}, manual_projects: [],
  project_overrides: {}, ui: { theme: "dark" }, ...(vault === undefined ? {} : { vault }) });

const project = { name: "會議", path: "/r/會議", account: "work", source: "root", root: "/r", recent: null };

describe("VaultWorkspaceDialog", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    useAppStore.setState({ port: 1234, config: cfg() });
    vi.mocked(sidecar.fetchWorkspaceSuggestion).mockReset();
    vi.mocked(sidecar.putVaultWorkspace).mockReset();
  });
  afterEach(cleanup);

  it("預填建議；儲存送修剪過的值後關閉", async () => {
    vi.mocked(sidecar.fetchWorkspaceSuggestion).mockResolvedValue("team-notes");
    vi.mocked(sidecar.putVaultWorkspace).mockResolvedValue(cfg());
    const onClose = vi.fn();
    render(<VaultWorkspaceDialog project={project} onClose={onClose} />);
    const input = await screen.findByDisplayValue("team-notes");
    fireEvent.change(input, { target: { value: " custom " } });
    fireEvent.click(screen.getByText(enVault.dialog.save));
    await waitFor(() => expect(sidecar.putVaultWorkspace).toHaveBeenCalledWith(1234, "/r/會議", "custom"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("撞名：說明原因、不關閉；改回自動送空字串", async () => {
    vi.mocked(sidecar.fetchWorkspaceSuggestion).mockResolvedValue(null);
    vi.mocked(sidecar.putVaultWorkspace).mockRejectedValueOnce(new sidecar.VaultError("workspace_taken", 400))
      .mockResolvedValueOnce(cfg());
    const onClose = vi.fn();
    render(<VaultWorkspaceDialog project={project} onClose={onClose} />);
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "foo" } });
    fireEvent.click(screen.getByText(enVault.dialog.save));
    expect(await screen.findByText(enVault.dialog.errors.workspace_taken)).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText(enVault.dialog.clear));
    await waitFor(() => expect(sidecar.putVaultWorkspace).toHaveBeenLastCalledWith(1234, "/r/會議", ""));
  });

  it("Esc 關掉對話框", () => {
    vi.mocked(sidecar.fetchWorkspaceSuggestion).mockResolvedValue(null);
    const onClose = vi.fn();
    render(<VaultWorkspaceDialog project={project} onClose={onClose} />);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 票 64：輸入法組字中的 Esc、Enter 是給輸入法的。WKWebView 裡確認組字的那一下，
  // keydown 可能是 isComposing=false、keyCode=229，兩種形狀都要擋
  const IME_SHAPES: Array<[string, KeyboardEventInit]> = [["isComposing", { isComposing: true }], ["keyCode 229", { keyCode: 229 }]];

  it.each(IME_SHAPES)("輸入法組字中按 Esc（%s）不關對話框", (_shape, ime) => {
    vi.mocked(sidecar.fetchWorkspaceSuggestion).mockResolvedValue(null);
    const onClose = vi.fn();
    render(<VaultWorkspaceDialog project={project} onClose={onClose} />);
    fireEvent.keyDown(window, { key: "Escape", ...ime });
    expect(onClose).not.toHaveBeenCalled();
  });

  // 真機（WKWebView＋注音）實測：按 Esc 結束組字時先送 compositionend，再送 keyCode 27、isComposing=false 的 keydown，
  // 上面兩種形狀都不是；keydown 的時間戳是按鍵當下，比 compositionend 早幾毫秒。jsdom 不能指定 timeStamp，建好事件再蓋掉
  const fireAt = (target: Element | Window, ev: Event, timeStamp: number) => {
    Object.defineProperty(ev, "timeStamp", { value: timeStamp });
    fireEvent(target, ev);
  };
  const compositionEndAt = (input: HTMLElement, ts: number) =>
    fireAt(input, createEvent.compositionEnd(input, { data: "測試" }), ts);
  const escAt = (ts: number) => fireAt(window, createEvent.keyDown(window, { key: "Escape", keyCode: 27 }), ts);

  it("注音按 Esc 結束組字（先 compositionend、再送普通的 Esc）不關；再按一次 Esc 才關", () => {
    vi.mocked(sidecar.fetchWorkspaceSuggestion).mockResolvedValue(null);
    const onClose = vi.fn();
    render(<VaultWorkspaceDialog project={project} onClose={onClose} />);
    compositionEndAt(screen.getByRole("textbox"), 1014);
    escAt(1000);
    expect(onClose).not.toHaveBeenCalled();
    escAt(1300);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("組字結束後 0.499 秒按的普通 Esc 會被吃掉一次", () => {
    vi.mocked(sidecar.fetchWorkspaceSuggestion).mockResolvedValue(null);
    const onClose = vi.fn();
    render(<VaultWorkspaceDialog project={project} onClose={onClose} />);
    compositionEndAt(screen.getByRole("textbox"), 1000);
    escAt(1499);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("組字結束超過 0.5 秒後按的 Esc 照樣關", () => {
    vi.mocked(sidecar.fetchWorkspaceSuggestion).mockResolvedValue(null);
    const onClose = vi.fn();
    render(<VaultWorkspaceDialog project={project} onClose={onClose} />);
    compositionEndAt(screen.getByRole("textbox"), 1000);
    escAt(1600);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each(IME_SHAPES)("輸入法組字中按 Enter（%s）不送出；組完再按 Enter 才送出", async (_shape, ime) => {
    vi.mocked(sidecar.fetchWorkspaceSuggestion).mockResolvedValue(null);
    vi.mocked(sidecar.putVaultWorkspace).mockResolvedValue(cfg());
    render(<VaultWorkspaceDialog project={project} onClose={vi.fn()} />);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "notes" } });
    fireEvent.keyDown(input, { key: "Enter", ...ime });
    expect(sidecar.putVaultWorkspace).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(sidecar.putVaultWorkspace).toHaveBeenCalledWith(1234, "/r/會議", "notes"));
  });

  it("建議值晚到：欄位沒動過就照樣預填", async () => {
    let resolveSuggestion!: (s: string | null) => void;
    vi.mocked(sidecar.fetchWorkspaceSuggestion).mockReturnValue(new Promise((r) => { resolveSuggestion = r; }));
    render(<VaultWorkspaceDialog project={project} onClose={vi.fn()} />);
    const input = screen.getByRole("textbox") as HTMLInputElement;
    await act(async () => { resolveSuggestion("team-notes"); });
    expect(input.value).toBe("team-notes");
  });

  it("建議值晚到：使用者已經打過字又清空，不填進欄位", async () => {
    let resolveSuggestion!: (s: string | null) => void;
    vi.mocked(sidecar.fetchWorkspaceSuggestion).mockReturnValue(new Promise((r) => { resolveSuggestion = r; }));
    render(<VaultWorkspaceDialog project={project} onClose={vi.fn()} />);
    const input = screen.getByRole("textbox") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "n" } });
    fireEvent.change(input, { target: { value: "" } });
    await act(async () => { resolveSuggestion("team-notes"); });
    expect(input.value).toBe("");
  });

  it("沒有對應文案的判別碼：顯示通用的儲存失敗", async () => {
    vi.mocked(sidecar.fetchWorkspaceSuggestion).mockResolvedValue(null);
    vi.mocked(sidecar.putVaultWorkspace).mockRejectedValue(new sidecar.VaultError("disk_full", 500));
    render(<VaultWorkspaceDialog project={project} onClose={vi.fn()} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "foo" } });
    fireEvent.click(screen.getByText(enVault.dialog.save));
    await waitFor(() => expect(screen.queryByText("Save failed: vault request failed: 500")).not.toBeNull());
  });
});
