import { vi } from "vitest";
import { PIN } from "../lib/dispatchLaunch";

type Rect = { left: number; top: number; right: number; bottom: number };
const rect = (left: number, top: number, right: number, bottom: number): Rect => ({ left, top, right, bottom });
const asDomRect = (r: Rect) => ({ ...r, width: r.right - r.left, height: r.bottom - r.top }) as DOMRect;

/** 開工確認框要量的那幾個位置，照預設視窗 800×600 的實際版面。測試環境不排版，不給的話一律「視窗太小」。
 *  `go`＝「確認開工」實際畫在哪裡，和元件給它的樣式差多少。 */
export interface LaunchLayout {
  head: { left: number; top: number; width: number };
  scrollTop: number;
  go: { left: number; top: number; height: number };
  isTitleCut: boolean;
  /** 框裡的清單：看得到多高、內容多高。 */
  list: { seen: number; full: number };
}

/** 測試裡在「同意」與「確認開工」上按的高度。 */
export const AGREE_Y = 130;
export const GO_Y = 69;

// 先記住真的：同一個測試可能換一次假版面，後面那次拿到的已經是假的
const realScrollWidth = Object.getOwnPropertyDescriptor(Element.prototype, "scrollWidth")!.get!;

function spyLaunchLayout(others: (el: Element) => Rect): LaunchLayout {
  const layout: LaunchLayout = {
    head: { left: 245, top: 50, width: 551 }, scrollTop: 102, go: { left: 0, top: 0, height: 0 }, isTitleCut: false, list: { seen: 150, full: 150 },
  };
  Object.assign(window, { innerWidth: 800, innerHeight: 600, screenX: 0, screenY: 0 });
  vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const { head, scrollTop, go } = layout;
    const right = head.left + head.width;
    if (this.matches(".dispatch-head")) return asDomRect(rect(head.left, head.top, right, head.top + PIN.barHeight));
    if (this.matches(".dispatch-root")) return asDomRect(rect(head.left, scrollTop, right, 600));
    if (this.matches(".launch-go")) {
      // 全部取自元件真的寫上去的樣式，不用程式裡的數字代替：樣式給錯了，量到的就要是錯的
      const [box, bar, own] = [this.closest<HTMLElement>(".launch-box")!, this.closest<HTMLElement>(".launch-bar")!, this as HTMLElement].map((el) => el.style);
      const end = parseFloat(box.left) + parseFloat(box.width) - parseFloat(bar.paddingRight) + go.left;
      const top = parseFloat(box.top) + parseFloat(bar.paddingTop) + go.top;
      return asDomRect(rect(end - parseFloat(own.width), top, end, top + parseFloat(own.height) + go.height));
    }
    return asDomRect(others(this));
  });
  vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(function (this: Element) {
    return this.matches(".launch-bar strong") && layout.isTitleCut ? 999 : realScrollWidth.call(this) as number;
  });
  for (const [name, key] of [["clientHeight", "seen"], ["scrollHeight", "full"]] as const) {
    vi.spyOn(Element.prototype, name, "get").mockImplementation(function (this: Element) { return this.matches(".launch-list") ? layout.list[key] : 0; });
  }
  return layout;
}

/** 只給確認框要量的位置，其他元素都在 0。 */
export const fakeLaunchLayout = () => spyLaunchLayout(() => rect(0, 0, 0, 0));

/** 測試環境不排版，每個元素的位置都是 0。這裡給一個夠用的假版面：前面的元素越多、文字行數越多，位置越下面。
 *  真的版面由瀏覽器驗收看。`shift` 模擬整個畫面一起移動（捲動），
 *  `isHidden` 模擬分頁切到後面、不排版。 */
export function fakeLayout() {
  const layout = { shift: 0, isHidden: false };
  spyLaunchLayout((target) => {
    if (layout.isHidden) return rect(0, 0, 0, 0);
    let top = -layout.shift;
    for (const el of document.querySelectorAll("article *, .dispatch-warn, .dispatch-earlier, .dispatch-draft")) {
      if (!(el.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING) || el.contains(target)) continue;
      if (el.parentElement === target.parentElement) continue;      // 同一列的不會把按鈕往下推；按鈕靠右，也不會往旁邊推
      const isFolded = el.closest("details:not([open])") !== null && el.tagName !== "SUMMARY";
      const isSide = el.closest(".dispatch-work") !== null;      // 右邊那一欄不會推動左邊
      if (!isFolded && !isSide) top += 20 + (el.tagName === "PRE" ? 20 * (el.textContent ?? "").split("\n").length : 0);
    }
    return rect(0, top, 80, top + 30);
  });
  return layout;
}
