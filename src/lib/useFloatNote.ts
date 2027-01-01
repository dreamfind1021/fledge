// 浮在主畫面上、沒有把底下鎖住的東西（小提示、橫幅、右鍵選單）自己出現、消失、換了狀態時記一次。
// 底下的按鈕沒有移動，也可能沒有人按，調度面板自己看不出來；`useSteadyButtons` 看到次數變了就先停一下。
import { useLayoutEffect } from "react";
import { useAppStore } from "../store/useAppStore";

const note = () => useAppStore.setState((s) => ({ floatChanges: s.floatChanges + 1 }));

/** `place`＝蓋到哪裡是由什麼決定的（座標、哪一句、哪幾條）；變了就再記一次。視窗改大小造成的移位不算。 */
export function useFloatNote(place: string): void {
  useLayoutEffect(() => {
    note();
    return note;
  }, [place]);
}
