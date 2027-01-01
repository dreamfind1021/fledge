// 有沒有框蓋在主畫面上。調度面板的操作、拖檔與快捷鍵都看這兩個旗標。
import { useLayoutEffect } from "react";
import { useAppStore } from "../store/useAppStore";
import { useDispatchStore } from "../store/useDispatchStore";

/** 寫入 `isCovered`（開工確認框以外的框）與 `modalOpen`（任何一種框），回傳開工確認框開著沒。
 *  只有 App 用；測試也用這一份，才會有和正式畫面相同的通知。 */
export function useCoverFlags(isCovered: boolean): boolean {
  const isAskingLaunch = useDispatchStore((s) => s.asking !== null);
  const setModalOpen = useAppStore((s) => s.setModalOpen);
  // 用 useLayoutEffect：paint 前同步更新旗標，避免「modal 開啟到旗標寫入」之間的 drop 漏判（Codex 階段3）。
  useLayoutEffect(() => {
    useAppStore.setState({ isCovered });
    setModalOpen(isCovered || isAskingLaunch);
  }, [isCovered, isAskingLaunch, setModalOpen]);
  return isAskingLaunch;
}
