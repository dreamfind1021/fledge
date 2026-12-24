import { describe, it, expect } from "vitest";
import type { Tab } from "../store/useAppStore";
import { displayTabTitle } from "./tabTitle";

// 建一個 claude Tab（title 預設 "fledge"）。
const ctab = (id: string, projectPath: string, account: string, title = "fledge"): Tab => ({
  id,
  projectPath,
  account,
  title,
  sessionId: "s",
  status: "ready",
  kind: "claude",
});

describe("displayTabTitle", () => {
  it("單一 claude 分頁 → 無後綴", () => {
    const a = ctab("1", "/p", "work");
    expect(displayTabTitle([a], a)).toBe("fledge");
  });

  it("同 (path, account) 第二、三個 → #2、#3", () => {
    const a = ctab("1", "/p", "work");
    const b = ctab("2", "/p", "work");
    const c = ctab("3", "/p", "work");
    const tabs = [a, b, c];
    expect(displayTabTitle(tabs, a)).toBe("fledge");
    expect(displayTabTitle(tabs, b)).toBe("fledge #2");
    expect(displayTabTitle(tabs, c)).toBe("fledge #3");
  });

  it("不同 account 同 path → 各自從第一個（無後綴）起算、不互相計入", () => {
    const a = ctab("1", "/p", "work");
    const b = ctab("2", "/p", "personal");
    const tabs = [a, b];
    expect(displayTabTitle(tabs, a)).toBe("fledge");
    expect(displayTabTitle(tabs, b)).toBe("fledge");
  });

  it("terminal / dashboard / memory → 一律回 raw title（不加序號）", () => {
    const term: Tab = { ...ctab("1", "/p", "work", "fledge"), kind: "terminal" };
    const dash: Tab = { ...ctab("2", "", "", "dash"), kind: "dashboard" };
    const mem: Tab = { ...ctab("3", "", "", "mem"), kind: "memory" };
    const tabs = [term, dash, mem];
    expect(displayTabTitle(tabs, term)).toBe("fledge");
    expect(displayTabTitle(tabs, dash)).toBe("dash");
    expect(displayTabTitle(tabs, mem)).toBe("mem");
  });

  it("同 (path, account) 的 claude 與 pi 各自編號、不互相計入（Pi spec §6.2 #16）", () => {
    const c1 = ctab("1", "/p", "work");
    const p1: Tab = { ...ctab("2", "/p", "work"), agent: "pi" };
    const p2: Tab = { ...ctab("3", "/p", "work"), agent: "pi" };
    const tabs = [c1, p1, p2];
    expect(displayTabTitle(tabs, c1)).toBe("fledge");
    expect(displayTabTitle(tabs, p1)).toBe("fledge");
    expect(displayTabTitle(tabs, p2)).toBe("fledge #2");
  });

  it("調度分頁不影響同專案一般分頁的 #2 編號", () => {
    const d = (id: string, title: string): Tab => ({
      ...ctab(id, "/p", "work", title), dispatch: { role: "worker", runId: "r1", ws: "w1", reattached: false },
    });
    const d1 = d("1", "改登入頁");
    const a = ctab("2", "/p", "work");
    const d2 = d("3", "改登入頁");
    const b = ctab("4", "/p", "work");
    const tabs = [d1, a, d2, b];
    expect(displayTabTitle(tabs, a)).toBe("fledge");
    expect(displayTabTitle(tabs, b)).toBe("fledge #2");
    expect(displayTabTitle(tabs, d1)).toBe("改登入頁");
    expect(displayTabTitle(tabs, d2)).toBe("改登入頁");   // 自己也不編號
  });

  it("關閉中間分頁後重新編號（原 #3 → #2）", () => {
    const a = ctab("1", "/p", "work");
    const c = ctab("3", "/p", "work");
    const afterClose = [a, c]; // 移除中間分頁（id="2"），c 應升為 #2
    expect(displayTabTitle(afterClose, c)).toBe("fledge #2");
  });

  it("保險室分頁用工作區標題，與普通 Pi 分頁各自算序號", () => {
    const p = (id: string, vault?: { sessionId: string; workspace: string }): Tab =>
      ({ ...ctab(id, "/p", "work"), agent: "pi", ...(vault ? { vault } : {}) });
    const v1 = p("1", { sessionId: "s-1", workspace: "proj-a" });
    const n = p("2");
    const v2 = p("3", { sessionId: "s-2", workspace: "proj-a" });
    const label = (ws: string) => `V:${ws}`;
    const tabs = [v1, n, v2];
    expect(displayTabTitle(tabs, v1, label)).toBe("V:proj-a");
    expect(displayTabTitle(tabs, n, label)).toBe("fledge");
    expect(displayTabTitle(tabs, v2, label)).toBe("V:proj-a #2");
    expect(displayTabTitle(tabs, v1)).toBe("fledge");          // 不給 label（關閉確認）照舊用專案名
  });
});
