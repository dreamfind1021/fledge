// @vitest-environment jsdom
// 隨機排列操作的一部分，說明在 testing/manualTextSuite.tsx。
import { vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./dispatchApi", async (original) => ({
  ...(await original<typeof import("./dispatchApi")>()),
  fetchDispatchState: vi.fn(), postLaunch: vi.fn(), settleAttempt: vi.fn(), fetchManualDraft: vi.fn(), checkName: vi.fn(),
}));

import { describeRandomText, manualWorldHooks } from "../testing/manualTextSuite";

manualWorldHooks();
describeRandomText([15, 16, 17, 18, 19, 20]);
