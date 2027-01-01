// 會走向開工的按鈕，位置一變就先不讓按：手是照變動前的畫面按下去的，那個位置現在可能是別張卡片。
//
// 只看結果，不管原因，也不管是誰造成的。列舉「哪些事會推動版面」一定會漏：卡片增減、換順序、寫到一半、內容變長變短、提示出現……
import { useLayoutEffect, type RefObject } from "react";
import { useAppStore } from "../store/useAppStore";
import { useDispatchStore } from "../store/useDispatchStore";

/** 停多久。估計值：假設人看到畫面變動到停手不到半秒，再留一倍。 */
export const SETTLE_MS = 1000;

type Box = [left: number, top: number, right: number, bottom: number];

/** 每個有 `data-guard` 的按鈕在螢幕上的位置。用螢幕而不是頁面裡的位置：捲到底之後內容變少，畫面會自己往下掉。 */
function measure(page: HTMLElement): Map<string, Box> {
  return new Map([...page.querySelectorAll<HTMLElement>("[data-guard]")].map((el) => {
    const { left, top, right, bottom } = el.getBoundingClientRect();
    return [el.dataset.guard!, [left, top, right, bottom]];
  }));
}

/** 多了一個也算：它可能就出現在別的按鈕原本的位置。少了一個、其他都沒動就不算。 */
function hasMoved(before: Map<string, Box>, after: Map<string, Box>): boolean {
  return [...after].some(([key, box]) => {
    const old = before.get(key);
    return !old || box.some((v, i) => Math.abs(v - old[i]) > 1);
  });
}

export function useSteadyButtons(ref: RefObject<HTMLElement | null>, isActive: boolean): void {
  const isCovered = useAppStore((s) => s.modalOpen);
  const floatChanges = useAppStore((s) => s.floatChanges);
  useLayoutEffect(() => {                             // 在畫出來之前：畫出來之後才停的話，中間按得到
    const page = ref.current;
    if (!isActive || page === null) return;
    let known = measure(page);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const accept = () => { known = measure(page); };
    const pause = () => {
      clearTimeout(timer);
      // 框還開著就一直停：滑鼠點不到底下，鍵盤卻走得到
      if (!isCovered) timer = setTimeout(() => useDispatchStore.setState({ isMoving: false }), SETTLE_MS);
      useDispatchStore.setState({ isMoving: true });
    };
    const check = () => {
      const next = measure(page);
      const moved = hasMoved(known, next);
      // 沒超過誤差的留著原本的位置，慢慢累積也看得出來
      known = moved ? next : new Map([...next.keys()].map((key) => [key, known.get(key)!]));
      if (moved) pause();
    };
    if (known.size > 0 || isCovered) pause();                      // 面板剛出現，或蓋在上面的框、選單、小提示、橫幅剛出現或消失：手可能是照上一個畫面按的，例如連按兩下
    const observer = new MutationObserver(check);
    observer.observe(page, { subtree: true, childList: true, characterData: true, attributes: true });
    const resizing = new ResizeObserver(check);       // 面板外的事也會讓內容重新折行，例如收合側欄
    resizing.observe(page);
    // 蓋在面板上的東西常常一按就消失，連按的第二下會落在底下的按鈕
    const onClick = (e: Event) => { if (!page.contains(e.target as Node)) pause(); };
    window.addEventListener("click", onClick, true);
    page.addEventListener("scroll", accept, true);    // 使用者自己捲的；內容變少造成的，在上面量的時候就已經算進去
    window.addEventListener("resize", accept);        // 比上面那個早通知，所以使用者改視窗大小不算移動
    return () => {
      observer.disconnect();
      resizing.disconnect();
      window.removeEventListener("click", onClick, true);
      page.removeEventListener("scroll", accept, true);
      window.removeEventListener("resize", accept);
      clearTimeout(timer);
      useDispatchStore.setState({ isMoving: false });
    };
  }, [isActive, isCovered, floatChanges]);
}
