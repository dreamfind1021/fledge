import { describe, it, expect } from "vitest";
import { dispatcherRunId, isDispatcherGone, isLiveClaudeTab, needsCloseConfirm } from "./liveTab";
import type { DispatchState } from "./dispatchApi";
import type { Tab } from "../store/useAppStore";

const mk = (over: Partial<Tab>): Tab => ({
  id: "t", projectPath: "/p", account: "work", title: "p",
  sessionId: "s", status: "ready", kind: "claude", ...over,
});

describe("isLiveClaudeTab", () => {
  it("claude + ready + sessionId → true", () => {
    expect(isLiveClaudeTab(mk({}))).toBe(true);
  });
  it("terminal 一律 false（即使 ready+sessionId）", () => {
    expect(isLiveClaudeTab(mk({ kind: "terminal" }))).toBe(false);
  });
  it("非 ready → false", () => {
    expect(isLiveClaudeTab(mk({ status: "offline" }))).toBe(false);
    expect(isLiveClaudeTab(mk({ status: "ended", sessionId: null }))).toBe(false);
  });
  it("無 sessionId → false", () => {
    expect(isLiveClaudeTab(mk({ sessionId: null }))).toBe(false);
  });
});

describe("isDispatcherGone", () => {
  const state = (alive: boolean) =>
    ({ runs: [{ run_id: "r0", dispatcher: { alive: !alive } }, { run_id: "r1", dispatcher: { alive } }] }) as unknown as DispatchState;
  it("只有狀態裡找得到這一輪、而且說程序不在了，才是 true", () => {
    expect(isDispatcherGone(state(false), "r1")).toBe(true);
    expect(isDispatcherGone(state(true), "r1")).toBe(false);
    expect(isDispatcherGone(state(false), "r9")).toBe(false);   // 找不到這一輪＝不知道
    expect(isDispatcherGone(null, "r1")).toBe(false);           // 還沒讀到
    expect(isDispatcherGone(state(false), null)).toBe(false);
  });
});

describe("dispatcherRunId", () => {
  const dispatch = { runId: "r1", ws: null, reattached: false };
  it("只有總調度分頁才有", () => {
    expect(dispatcherRunId(mk({ dispatch: { ...dispatch, role: "dispatcher" } }))).toBe("r1");
    expect(dispatcherRunId(mk({ dispatch: { ...dispatch, role: "worker" } }))).toBeNull();
    expect(dispatcherRunId(mk({}))).toBeNull();
    expect(dispatcherRunId(undefined)).toBeNull();
  });
  it("不是總調度的分頁完全不看調度狀態：內容缺欄位也不會出錯", () => {
    expect(isDispatcherGone({} as DispatchState, null)).toBe(false);
  });
});

describe("needsCloseConfirm", () => {
  const STATUSES = ["creating", "ready", "offline", "ended", "error"] as const;
  const ask = (over: Partial<Tab>, isGone = false) => STATUSES.map((status) => needsCloseConfirm(mk({ status, ...over }), isGone));
  const dispatch = (role: "dispatcher" | "worker") => ({ role, runId: "r1", ws: null, reattached: false });

  it("一般分頁與工作分頁：跟 isLiveClaudeTab 相同，不受調度狀態影響", () => {
    for (const over of [{}, { agent: "pi" as const }, { vault: { sessionId: null, workspace: "w" } }, { dispatch: dispatch("worker") }]) {
      for (const isGone of [false, true]) expect(ask(over, isGone)).toEqual([false, true, false, false, false]);
    }
    expect(ask({ kind: "terminal" })).toEqual([false, false, false, false, false]);
  });
  it("總調度分頁：只看程序還在不在，不看連線", () => {
    const over = { dispatch: dispatch("dispatcher") };
    expect(ask(over)).toEqual([true, true, true, true, true]);
    expect(ask(over, true)).toEqual([false, false, false, false, false]);
    expect(ask({ ...over, sessionId: null })).toEqual([false, false, false, false, false]);
  });
});
