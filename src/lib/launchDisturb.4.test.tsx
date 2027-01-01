// @vitest-environment jsdom
// 通知遍歷的一部分，說明在 testing/disturbSuite.tsx。
import { vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./dispatchApi", async (original) => ({
  ...(await original<typeof import("./dispatchApi")>()),
  postLaunch: vi.fn(), settleAttempt: vi.fn(), fetchManualDraft: vi.fn(), readDispatcherProject: () => "/p/hub",
}));

import { describeDisturbed } from "../testing/disturbSuite";

describeDisturbed(["取消", "開框被拒"]);
