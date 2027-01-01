// @vitest-environment jsdom
// 總調度的名字在每個位置長什麼樣：分頁列、面板的按鈕、進行中清單。拖曳標籤與關閉確認在 App.dispatch.test.tsx。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { DndContext } from "@dnd-kit/core";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import i18n from "../i18n";
import type { RunView } from "../lib/dispatchApi";
import { useAppStore, type Tab } from "../store/useAppStore";
import { useDispatchStore } from "../store/useDispatchStore";
import { NAMES, nameParts } from "../testing/dispatcherNames";
import { DispatcherName } from "./DispatcherName";
import { DispatchWork } from "./DispatchWork";
import { TabBar } from "./TabBar";

afterEach(cleanup);
beforeEach(() => {
  useDispatchStore.setState(useDispatchStore.getInitialState(), true);
  useAppStore.setState({ port: 1, tabs: [], activeTabId: null });
});

const tab = (over: Partial<Tab> = {}): Tab => ({
  id: "t", projectPath: "/p", account: "work", title: "", sessionId: "s", status: "ready", kind: "claude",
  dispatch: { role: "dispatcher", runId: "1234abcd", ws: null, reattached: false }, ...over,
});
const showTabs = (...tabs: Tab[]) => {
  useAppStore.setState({ tabs });
  const ui = render(<DndContext><TabBar /></DndContext>);
  return [...ui.container.querySelectorAll<HTMLElement>(".tabbar-tab")];
};
const LANGS = [["zh-TW", "總調度 1234", "總調度："], ["en", "Dispatcher 1234", "Dispatcher: "]] as const;

describe.each(LANGS)("%s", (lang, code, prefix) => {
  beforeEach(async () => { await i18n.changeLanguage(lang); });

  it.each(NAMES)("分頁列：有名字就不出現代號，開頭不在名字那一格裡；滑鼠停留看得到代號（%s）", (_what, name) => {
    const [el] = showTabs(tab({ title: name }));
    expect(nameParts(el.querySelector(".tabbar-tab-title")!)).toEqual([prefix, name]);
    expect(el.title).toBe(code);
    expect(el.classList.contains("is-dispatcher")).toBe(true);
  });

  it("分頁列：沒有名字時是代號，沒有冒號", () => {
    const [el] = showTabs(tab());
    expect(nameParts(el.querySelector(".tabbar-tab-title")!)).toEqual([code]);
    expect(el.title).toBe(code);
  });

  it.each([...NAMES, ["沒有名字", ""] as const])("進行中清單：代號一行、名字一行（%s）", (_what, name) => {
    const run: RunView = {
      run_id: "1234abcd", active: true, ended_reason: null, workers: [], proposals: { status: "ok", truncated: false, skipped: 0, items: [] },
      dispatcher: { session_id: "s", alive: true, title: name, project_path: "/p", account: "work" },
    };
    render(<DispatchWork run={run} isEnded={false} />);
    const row = screen.getByRole("article");
    expect(nameParts(row.querySelector("h3")!)).toEqual(name === "" ? [code] : [code, name]);
    expect(row.getAttribute("aria-label")).toBe(name === "" ? code : `${code} ${name}`);
  });

  it("代號固定由左至右，名字單獨一格", () => {
    const ui = render(<DispatcherName runId="1234abcd" name="עברית" layout="stack" />);
    const [fixed, own] = ui.container.firstElementChild!.children;
    expect([fixed.getAttribute("dir"), fixed.textContent, own.tagName, own.textContent]).toEqual(["ltr", code, "BDI", "עברית"]);
  });
});

it("一般分頁與工作分頁：文字照舊，沒有滑鼠停留的字，也不套總調度的寬度", async () => {
  await i18n.changeLanguage("zh-TW");
  const plain = tab({ id: "a", title: "fledge", dispatch: undefined });
  const els = showTabs(plain, { ...plain, id: "b" },
    tab({ id: "c", title: "改登入頁 {{id}}", dispatch: { role: "worker", runId: "1234abcd", ws: "w1", reattached: false } }));
  expect(els.map((el) => el.querySelector(".tabbar-tab-title")!.innerHTML)).toEqual(["fledge", "fledge #2", "改登入頁 {{id}}"]);
  expect(els.map((el) => [el.className, el.hasAttribute("title")])).toEqual(els.map(() => ["tabbar-tab", false]));
});
