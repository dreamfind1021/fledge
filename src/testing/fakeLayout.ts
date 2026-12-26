import { vi } from "vitest";

/** 測試環境不排版，每個元素的位置都是 0。這裡給一個夠用的假版面：前面的元素越多、文字行數越多，位置越下面。
 *  真的版面由瀏覽器驗收看。`shift` 模擬整個畫面一起移動（捲動），
 *  `isHidden` 模擬分頁切到後面、不排版。 */
export function fakeLayout() {
  const layout = { shift: 0, isHidden: false };
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (layout.isHidden) return { left: 0, top: 0, right: 0, bottom: 0 } as DOMRect;
    let top = -layout.shift;
    for (const el of document.querySelectorAll("article *, .dispatch-warn, .dispatch-earlier, .dispatch-draft")) {
      if (!(el.compareDocumentPosition(this) & Node.DOCUMENT_POSITION_FOLLOWING) || el.contains(this)) continue;
      if (el.parentElement === this.parentElement) continue;      // 同一列的不會把按鈕往下推；按鈕靠右，也不會往旁邊推
      const isFolded = el.closest("details:not([open])") !== null && el.tagName !== "SUMMARY";
      const isSide = el.closest(".dispatch-work") !== null;      // 右邊那一欄不會推動左邊
      if (!isFolded && !isSide) top += 20 + (el.tagName === "PRE" ? 20 * (el.textContent ?? "").split("\n").length : 0);
    }
    return { left: 0, top, right: 80, bottom: top + 30 } as DOMRect;
  });
  return layout;
}
