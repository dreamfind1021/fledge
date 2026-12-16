import { describe, it, expect } from "vitest";
import type { Tab } from "../store/useAppStore";
import { findReusablePiTab, isPiErrorTab } from "./piTabs";

const pi = (id: string, extra: Partial<Tab> = {}): Tab => ({
  id, projectPath: "/p", account: "work", title: "p", sessionId: "s", status: "ready",
  kind: "claude", agent: "pi", ...extra,
});
const VAULT = { route: "vault", session_id: "s-1", workspace: "p" } as const;

describe("findReusablePiTab", () => {
  it("normal：只認沒有保險室標記、不是 error 的同專案同帳號 Pi 分頁", () => {
    const tabs = [pi("v", { vault: { sessionId: "s-1", workspace: "p" } }), pi("e", { status: "error" }), pi("n")];
    expect(findReusablePiTab(tabs, "/p", "work", { route: "normal" })?.id).toBe("n");
    expect(findReusablePiTab([tabs[0], tabs[1]], "/p", "work", { route: "normal" })).toBeUndefined();
    expect(findReusablePiTab([pi("n", { status: "ended" })], "/p", "work", { route: "normal" })?.id).toBe("n");
  });
  it("vault：同 session_id 而且還活著才算；帳號不看", () => {
    const live = pi("a", { account: "other", vault: { sessionId: "s-1", workspace: "p" } });
    expect(findReusablePiTab([live], "/p", "work", VAULT)?.id).toBe("a");
    expect(findReusablePiTab([{ ...live, status: "ended" }], "/p", "work", VAULT)).toBeUndefined();
    expect(findReusablePiTab([{ ...live, vault: { sessionId: "s-0", workspace: "p" } }], "/p", "work", VAULT)).toBeUndefined();
    expect(findReusablePiTab([pi("n")], "/p", "work", VAULT)).toBeUndefined();
    expect(findReusablePiTab([{ ...live, vault: { sessionId: null, workspace: "p" } }], "/p", "work",
      { route: "vault", session_id: null, workspace: "p" })).toBeUndefined();
  });
  it("isPiErrorTab", () => {
    expect(isPiErrorTab(pi("e", { status: "error" }), "/p", "work")).toBe(true);
    expect(isPiErrorTab(pi("e", { status: "error", agent: undefined }), "/p", "work")).toBe(false);
    expect(isPiErrorTab(pi("e", { status: "error" }), "/p", "other")).toBe(false);
  });
});
