// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import i18n from "../i18n";
import enVault from "../locales/en/vault.json";
import * as sidecar from "../lib/sidecar";
import { useAppStore } from "../store/useAppStore";
import { VaultCard } from "./VaultCard";

vi.mock("../lib/sidecar", async (orig) => ({
  ...(await orig<typeof import("../lib/sidecar")>()),
  putVaultConfig: vi.fn(),
  fetchPanelPaths: vi.fn(),
}));

const cfg = (vault?: unknown) => ({ version: 1, roots: [], accounts: {}, manual_projects: [],
  project_overrides: {}, ui: { theme: "dark" }, ...(vault === undefined ? {} : { vault }) });

describe("VaultCard", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    vi.mocked(sidecar.putVaultConfig).mockReset();
    vi.mocked(sidecar.fetchPanelPaths).mockReset();
  });
  afterEach(cleanup);

  it("開關關著不顯示路徑；勾起來才出現三個欄位", () => {
    useAppStore.setState({ port: 1234, config: cfg() });
    render(<VaultCard />);
    expect(screen.queryByLabelText(enVault.card.repo)).toBeNull();
    fireEvent.click(screen.getByLabelText(enVault.card.enabled));
    expect(screen.queryByLabelText(enVault.card.repo)).not.toBeNull();
    expect(screen.queryByLabelText(enVault.card.python)).not.toBeNull();
    expect(screen.queryByLabelText(enVault.card.localaiHome)).not.toBeNull();
  });

  it("儲存送修剪過的值；錯誤碼顯示對應文案", async () => {
    useAppStore.setState({ port: 1234, config: cfg({ enabled: true, repo: "/r", python: "/p", localai_home: "" }) });
    vi.mocked(sidecar.putVaultConfig).mockRejectedValueOnce(new sidecar.VaultError("vault_python_invalid", 400));
    render(<VaultCard />);
    fireEvent.change(screen.getByLabelText(enVault.card.repo), { target: { value: " /r2 " } });
    fireEvent.click(screen.getByText(enVault.card.save));
    await waitFor(() => expect(sidecar.putVaultConfig).toHaveBeenCalledWith(1234,
      { enabled: true, repo: "/r2", python: "/p", localai_home: "" }));
    expect(await screen.findByText(enVault.card.errors.vault_python_invalid)).toBeTruthy();
  });

  it("從 WorkstationPanel 帶入只填欄位、不存檔；找不到就說明", async () => {
    useAppStore.setState({ port: 1234, config: cfg({ enabled: true }) });
    vi.mocked(sidecar.fetchPanelPaths).mockResolvedValueOnce({ repo: "/R", python: "/P", localai_home: "/H" })
      .mockRejectedValueOnce(new sidecar.VaultError("panel_not_found", 404));
    render(<VaultCard />);
    fireEvent.click(screen.getByText(enVault.card.importPanel));
    await waitFor(() => expect((screen.getByLabelText(enVault.card.repo) as HTMLInputElement).value).toBe("/R"));
    expect((screen.getByLabelText(enVault.card.python) as HTMLInputElement).value).toBe("/P");
    expect(sidecar.putVaultConfig).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText(enVault.card.importPanel));
    expect(await screen.findByText(enVault.card.errors.panel_not_found)).toBeTruthy();
  });

  it("儲存進行中欄位與按鈕鎖住，畫面不會同時出現勾著與「已儲存」", async () => {
    useAppStore.setState({ port: 1234, config: cfg({ enabled: false }) });
    let resolve!: (v: unknown) => void;
    vi.mocked(sidecar.putVaultConfig).mockReturnValueOnce(new Promise((r) => { resolve = r; }) as never);
    render(<VaultCard />);
    const box = screen.getByLabelText(enVault.card.enabled) as HTMLInputElement;
    fireEvent.click(screen.getByText(enVault.card.save));
    await waitFor(() => expect(sidecar.putVaultConfig).toHaveBeenCalled());
    expect(box.disabled).toBe(true);
    expect((screen.getByText(enVault.card.save) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText(enVault.card.enabled) as HTMLInputElement).checked).toBe(false);
    resolve({ ...cfg(), vault: { enabled: false, repo: "", python: "", localai_home: "" } });
    expect(await screen.findByText(enVault.card.saved)).toBeTruthy();
    expect(box.checked).toBe(false);
    expect(box.disabled).toBe(false);
  });

  const vaultOn = { enabled: true, repo: "/a", python: "/a/py", localai_home: "" };
  const inputs = () => [enVault.card.repo, enVault.card.python, enVault.card.localaiHome]
    .map((l) => screen.getByLabelText(l) as HTMLInputElement);

  it("帶入進行中整張卡鎖住；回來後欄位是帶入的值、不顯示「已儲存」", async () => {
    useAppStore.setState({ port: 1234, config: cfg(vaultOn) });
    let resolve!: (v: unknown) => void;
    vi.mocked(sidecar.fetchPanelPaths).mockReturnValueOnce(new Promise((r) => { resolve = r; }) as never);
    render(<VaultCard />);
    fireEvent.click(screen.getByText(enVault.card.importPanel));
    await Promise.resolve();
    expect((screen.getByText(enVault.card.save) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByText(enVault.card.importPanel) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText(enVault.card.enabled) as HTMLInputElement).disabled).toBe(true);
    for (const i of inputs()) expect(i.disabled).toBe(true);
    fireEvent.click(screen.getByText(enVault.card.save));
    expect(sidecar.putVaultConfig).not.toHaveBeenCalled();
    resolve({ repo: "/B", python: "/B/py", localai_home: "/BH" });
    await waitFor(() => expect(inputs()[0].value).toBe("/B"));
    expect(inputs().map((i) => i.value)).toEqual(["/B", "/B/py", "/BH"]);
    expect(inputs().every((i) => !i.disabled)).toBe(true);
    expect((screen.getByText(enVault.card.save) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByLabelText(enVault.card.enabled) as HTMLInputElement).disabled).toBe(false);
    expect(screen.queryByText(enVault.card.saved)).toBeNull();
    expect(sidecar.putVaultConfig).not.toHaveBeenCalled();
  });

  it("開關開著儲存進行中，帶入鈕與三個欄位也鎖住", async () => {
    useAppStore.setState({ port: 1234, config: cfg(vaultOn) });
    let resolve!: (v: unknown) => void;
    vi.mocked(sidecar.putVaultConfig).mockReturnValueOnce(new Promise((r) => { resolve = r; }) as never);
    render(<VaultCard />);
    fireEvent.click(screen.getByText(enVault.card.save));
    await Promise.resolve();
    expect(sidecar.putVaultConfig).toHaveBeenCalled();
    expect((screen.getByText(enVault.card.importPanel) as HTMLButtonElement).disabled).toBe(true);
    for (const i of inputs()) expect(i.disabled).toBe(true);
    resolve(cfg(vaultOn));
    expect(await screen.findByText(enVault.card.saved)).toBeTruthy();
  });

  it("儲存成功後欄位改成存檔的值（去掉前後空白），並顯示「已儲存」", async () => {
    useAppStore.setState({ port: 1234, config: cfg(vaultOn) });
    vi.mocked(sidecar.putVaultConfig).mockResolvedValueOnce(
      cfg({ enabled: true, repo: "/repo", python: "/a/py", localai_home: "" }) as never);
    render(<VaultCard />);
    fireEvent.change(screen.getByLabelText(enVault.card.repo), { target: { value: " /repo " } });
    fireEvent.click(screen.getByText(enVault.card.save));
    expect(await screen.findByText(enVault.card.saved)).toBeTruthy();
    expect(inputs()[0].value).toBe("/repo");
  });

  it("port 還沒就緒時按儲存：不送、也不顯示「已儲存」", async () => {
    useAppStore.setState({ port: null, config: cfg(vaultOn) });
    render(<VaultCard />);
    fireEvent.click(screen.getByText(enVault.card.save));
    await new Promise((r) => setTimeout(r, 0)); // 讓 onSave 的 await 與 setState 都跑完，再斷言「沒出現」
    expect(sidecar.putVaultConfig).not.toHaveBeenCalled();
    expect(screen.queryByText(enVault.card.saved)).toBeNull();
  });

  // 票 64：改任何欄位（含開關）就清掉上一次的錯誤訊息，跟「已儲存」一樣
  it("存檔失敗後改路徑欄位，錯誤訊息消失", async () => {
    useAppStore.setState({ port: 1234, config: cfg(vaultOn) });
    vi.mocked(sidecar.putVaultConfig).mockRejectedValueOnce(new sidecar.VaultError("vault_python_invalid", 400));
    render(<VaultCard />);
    fireEvent.click(screen.getByText(enVault.card.save));
    await waitFor(() => expect(screen.queryByText(enVault.card.errors.vault_python_invalid)).not.toBeNull());
    fireEvent.change(screen.getByLabelText(enVault.card.python), { target: { value: "/b/py" } });
    expect(screen.queryByText(enVault.card.errors.vault_python_invalid)).toBeNull();
  });

  it("存檔失敗後切換開關，錯誤訊息消失", async () => {
    useAppStore.setState({ port: 1234, config: cfg(vaultOn) });
    vi.mocked(sidecar.putVaultConfig).mockRejectedValueOnce(new sidecar.VaultError("vault_python_invalid", 400));
    render(<VaultCard />);
    fireEvent.click(screen.getByText(enVault.card.save));
    await waitFor(() => expect(screen.queryByText(enVault.card.errors.vault_python_invalid)).not.toBeNull());
    fireEvent.click(screen.getByLabelText(enVault.card.enabled));
    expect(screen.queryByText(enVault.card.errors.vault_python_invalid)).toBeNull();
  });

  // 票 64：鎖住時按鈕 disabled，WebKit 會把鍵盤焦點丟到頁面最外層。
  // 只有按下時焦點就在那顆鈕上（鍵盤操作）才還原：WebKit 用滑鼠點按鈕不會給它焦點
  describe("存完之後的鍵盤焦點", () => {
    // jsdom 不會把焦點從 disabled 的鈕移走，對它 blur() 也不起作用：讓暫時的元素接走焦點再拿掉，焦點就落到 body
    const dropFocusToBody = () => act(() => {
      const tmp = document.createElement("input");
      document.body.appendChild(tmp);
      tmp.focus();
      tmp.remove();
    });
    const deferred = () => {
      let resolve!: (v: unknown) => void;
      let reject!: (e: unknown) => void;
      const p = new Promise((res, rej) => { resolve = res; reject = rej; });
      return { p, resolve, reject };
    };
    const saveBtn = () => screen.getByText(enVault.card.save) as HTMLButtonElement;
    const importBtn = () => screen.getByText(enVault.card.importPanel) as HTMLButtonElement;

    it("用鍵盤按儲存：存好後焦點回到儲存鈕", async () => {
      useAppStore.setState({ port: 1234, config: cfg(vaultOn) });
      const d = deferred();
      vi.mocked(sidecar.putVaultConfig).mockReturnValueOnce(d.p as never);
      render(<VaultCard />);
      saveBtn().focus();
      fireEvent.click(saveBtn());
      dropFocusToBody();
      await act(async () => { d.resolve(cfg(vaultOn)); });
      expect(document.activeElement).toBe(saveBtn());
    });

    it("用鍵盤按儲存：存檔失敗也回到儲存鈕", async () => {
      useAppStore.setState({ port: 1234, config: cfg(vaultOn) });
      const d = deferred();
      vi.mocked(sidecar.putVaultConfig).mockReturnValueOnce(d.p as never);
      render(<VaultCard />);
      saveBtn().focus();
      fireEvent.click(saveBtn());
      dropFocusToBody();
      await act(async () => { d.reject(new sidecar.VaultError("vault_python_invalid", 400)); });
      expect(document.activeElement).toBe(saveBtn());
    });

    it("用鍵盤按帶入：帶入完焦點回到帶入鈕", async () => {
      useAppStore.setState({ port: 1234, config: cfg(vaultOn) });
      const d = deferred();
      vi.mocked(sidecar.fetchPanelPaths).mockReturnValueOnce(d.p as never);
      render(<VaultCard />);
      importBtn().focus();
      fireEvent.click(importBtn());
      dropFocusToBody();
      await act(async () => { d.resolve({ repo: "/B", python: "/B/py", localai_home: "" }); });
      expect(document.activeElement).toBe(importBtn());
    });

    it("用滑鼠按（按下時焦點不在鈕上）：存好後不去動焦點", async () => {
      useAppStore.setState({ port: 1234, config: cfg(vaultOn) });
      const d = deferred();
      vi.mocked(sidecar.putVaultConfig).mockReturnValueOnce(d.p as never);
      render(<VaultCard />);
      fireEvent.click(saveBtn());
      await act(async () => { d.resolve(cfg(vaultOn)); });
      expect(document.activeElement).toBe(document.body);
    });

    it("等待中焦點移到別處：存好後不搶回來", async () => {
      useAppStore.setState({ port: 1234, config: cfg(vaultOn) });
      const d = deferred();
      vi.mocked(sidecar.putVaultConfig).mockReturnValueOnce(d.p as never);
      render(<><VaultCard /><button type="button">outside</button></>);
      saveBtn().focus();
      fireEvent.click(saveBtn());
      const outside = screen.getByText("outside");
      act(() => outside.focus());
      await act(async () => { d.resolve(cfg(vaultOn)); });
      expect(document.activeElement).toBe(outside);
    });

    // WebKit 用滑鼠點按鈕或空白不會移動焦點，焦點還在 body：只看 activeElement 分不出「使用者改用滑鼠了」
    it("等待中用滑鼠點了別處（焦點仍在 body）：存好後不搶回來", async () => {
      useAppStore.setState({ port: 1234, config: cfg(vaultOn) });
      const d = deferred();
      vi.mocked(sidecar.putVaultConfig).mockReturnValueOnce(d.p as never);
      render(<VaultCard />);
      saveBtn().focus();
      fireEvent.click(saveBtn());
      dropFocusToBody();
      fireEvent.pointerDown(document.body);
      await act(async () => { d.resolve(cfg(vaultOn)); });
      expect(document.activeElement).toBe(document.body);
    });
  });
});
