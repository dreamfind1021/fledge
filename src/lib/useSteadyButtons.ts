// 會走向開工的按鈕，位置一變就先不讓按：手是照變動前的畫面按下去的，那個位置現在可能是別張卡片。
//
// 只看結果、不管原因。列舉「哪些事會推動版面」一定會漏：卡片增減、換順序、寫到一半、內容變長變短、提示出現……
import { useEffect, type RefObject } from "react";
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

/** 使用者自己按出來的變化不算；但按下的正是這些按鈕時要算，連按的第二下可能落在別張上。點在空白處不會改變什麼。 */
function isOwnAction(e: Event): boolean {
  const control = (e.target as Element).closest("button, summary, label, input");
  return control !== null && (!control.hasAttribute("data-guard") || control.hasAttribute("data-guard-quiet"));
}

export function useSteadyButtons(ref: RefObject<HTMLElement | null>, isActive: boolean, isLoaded: boolean): void {
  // 還沒讀到內容、面板不在前面時不量；第一次看到的畫面就是起點
  const isWatching = isActive && isLoaded;
  useEffect(() => {
    const page = ref.current;
    if (!isWatching || page === null) return;
    let known = measure(page);
    let isOwn = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const accept = () => { known = measure(page); };
    const check = () => {
      const next = measure(page);
      const moved = !isOwn && hasMoved(known, next);
      // 沒超過誤差的留著原本的位置，慢慢累積也看得出來
      known = moved || isOwn ? next : new Map([...next.keys()].map((key) => [key, known.get(key)!]));
      if (!moved) return;
      clearTimeout(timer);
      timer = setTimeout(() => useDispatchStore.setState({ isMoving: false }), SETTLE_MS);
      useDispatchStore.setState({ isMoving: true });
    };
    const onClick = (e: Event) => {
      if (!isOwnAction(e)) return;
      isOwn = true;                                   // 展開、收合這些在事件之後才生效，等它做完
      setTimeout(() => { accept(); isOwn = false; }, 0);
    };
    const observer = new MutationObserver(check);
    observer.observe(page, { subtree: true, childList: true, characterData: true, attributes: true });
    page.addEventListener("click", onClick, true);
    page.addEventListener("scroll", accept, true);    // 使用者自己捲的；內容變少造成的，在上面量的時候就已經算進去
    window.addEventListener("resize", accept);
    return () => {
      observer.disconnect();
      page.removeEventListener("click", onClick, true);
      page.removeEventListener("scroll", accept, true);
      window.removeEventListener("resize", accept);
      clearTimeout(timer);
      useDispatchStore.setState({ isMoving: false });
    };
  }, [isWatching]);
}
