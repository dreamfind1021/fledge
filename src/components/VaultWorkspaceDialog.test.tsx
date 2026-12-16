// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
});
