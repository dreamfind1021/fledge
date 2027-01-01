// 總調度名字的測試資料：每個會顯示名字的位置用同一組。

export const NAMES: readonly (readonly [string, string])[] = [
  ["一般", "地端AI"],
  ["12 個中文字", "整理週報資料與寄送提醒信"],
  ["右到左文字", "עברית"],
  ["像翻譯的寫法", "{{id}} $t(title) <b>x</b>"],
  ["80 個英文字母", "W".repeat(80)],
];

/** 畫出來的每一段：固定的開頭或代號，再來是名字。順便確認名字單獨放在 `<bdi>`、開頭不在裡面。 */
export function nameParts(el: Element): string[] {
  const own = [...el.querySelectorAll("bdi")].map((b) => b.textContent!);
  const fixed = [...el.querySelectorAll(".dispatch-name-fixed")].map((f) => f.textContent!);
  if (own.length > 1 || fixed.length !== 1 || el.textContent !== [...fixed, ...own].join("")) throw new Error(`排法不對：${el.innerHTML}`);
  return [...fixed, ...own];
}
