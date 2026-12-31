// 隨機排列操作，使用者寫的字不能丟。幾個測試檔分著跑不同的種子，說明見 manualWorld.tsx。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fields, openWorld, seeded, wait, type World } from "./manualWorld";

const STEPS = 60;
const MIN_CREATED = 2;
const BRIEFS = ["A", "看 @README.md", "第一行\r\n第二行", "", " \n ", "👍好", "長".repeat(8001), "結尾有空白 "];
const NAMES = ["地端AI", "", " ", "weekly", "這個名字超過十二個字一定不能用"];

type Pick = ReturnType<typeof seeded>["pick"];
/** 名稱、做什麼、出現幾次（越多越常抽到）。 */
const STEPS_OF: [string, (w: World, pick: Pick) => unknown, number][] = [
  ["打字", (w, pick) => w.type({ brief: pick(BRIEFS) }), 6],
  ["真的在格子裡打字", (w, pick) => w.typeInPlace(pick(BRIEFS)), 4],
  ["真的按清空", (w) => w.clearInPlace(), 3],
  ["接著打一個字", (w) => w.type({ brief: `${w.book.text.brief.slice(0, 50)}字` }), 4],
  ["改名字", async (w, pick) => { w.type({ name: pick(NAMES) }); if (pick([true, false])) await wait(300); }, 4],
  ["清空第一句話", (w) => w.clear(), 3],
  ["更新", (w) => w.update(), 3],
  ["打開或收起開工區", (w) => w.toggleDraft(), 2],
  ["按開始", (w) => w.start(), 3],
  ["按取消", (w) => w.cancel(), 2],
  ["按確認", (w) => w.go(), 2],
  ["開成", (w) => w.launch("created"), 5],
  ["沒開成", (w) => w.launch("failed"), 2],
  ["失聯", (w) => w.launch("start_lost"), 1],
  ["逾時", (w) => w.launch("timeout"), 2],
  ["之後才知道開成", (w) => w.late("created"), 6],
  ["之後才知道沒開成", (w) => w.late("failed"), 1],
  ["斷線", (w) => w.disconnect(), 1],
  ["恢復連線", (w) => w.reconnect(), 7],
  ["背景服務重啟", (w) => w.restart(), 1],
  ["換語言", (w) => w.switchLanguage(), 1],
  ["關面板", (w) => w.closePanel(), 1],
  ["開面板", (w) => w.openPanel(), 3],
  ["拿掉專案設定", (w) => w.setProject(false), 1],
  ["設回專案", (w) => w.setProject(true), 3],
  ["停用功能", (w) => w.setEnabled(false), 1],
  ["啟用功能", (w) => w.setEnabled(true), 3],
  ["收件匣開工", (w) => w.launchCard("inbox"), 2],
  ["提案開工", (w) => w.launchCard("proposal"), 2],
];
/** 固定在這兩步真的開成一次：靠抽牌的話，有的種子會一路斷線、一次都沒開成。 */
const SURE_AT = [20, 45];
const SURE: (typeof STEPS_OF)[number] = ["一定要開成", async (w) => { await w.reconnect(); await w.late("created"); await w.launch("created"); }, 0];
STEPS_OF.push(SURE);
const DECK = STEPS_OF.flatMap(([name, , times]) => Array<string>(times).fill(name));
/** 只有這些動作可以送出開工。 */
const MAY_SEND = new Set(["按確認", "開成", "沒開成", "失聯", "逾時", SURE[0]]);

export function manualWorldHooks(): void {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z"), toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance", "requestAnimationFrame", "cancelAnimationFrame"] });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
}

export function describeRandomText(seeds: number[]): void {
  it.each(seeds)("種子 %i：隨便怎麼操作，兩格的字都和自己記的帳相同", async (seed) => {
    const { pick } = seeded(seed);
    const world = await openWorld();
    const done: string[] = [];
    try {
      for (let step = 0; step < STEPS; step++) {
        const name = SURE_AT.includes(step) ? SURE[0] : pick(DECK);
        done.push(name);
        const { sent } = world.book;
        await STEPS_OF.find(([n]) => n === name)![1](world, pick);
        await wait();
        const wrong = [...world.check(), ...world.look()];
        if (world.book.sent > sent && !MAY_SEND.has(name)) wrong.push("沒有按確認就送出了");
        if (world.book.sent > sent + 1) wrong.push("一次送出兩個");
        expect(wrong, `種子 ${seed}，第 ${step + 1} 步「${name}」；步驟：${done.join(" → ")}`).toEqual([]);
      }
      // 面板可能一直關著或被蓋住：最後恢復一次，要拿得到
      await world.cancel();
      await world.openPanel();
      await world.reconnect();
      if (fields().first === null) await world.toggleDraft();
      const last = [...world.look(), ...(fields().first === null ? ["恢復之後找不到第一句話那一格"] : [])];
      expect(last, `種子 ${seed}，恢復之後；步驟：${done.join(" → ")}`).toEqual([]);
      expect(world.book.created, `種子 ${seed} 只開成 ${world.book.created} 次，等於沒測到；步驟：${done.join(" → ")}`).toBeGreaterThanOrEqual(MIN_CREATED);
    } finally { world.close(); }
  }, 30_000);
}
