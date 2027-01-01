import type { LaunchItem } from "../lib/dispatchApi";
import { BAR, PIN } from "../lib/dispatchLaunch";
import { GO_Y } from "./fakeLayout";

interface Modules {
  launch: typeof import("../lib/dispatchLaunch");
  dispatch: typeof import("../store/useDispatchStore").useDispatchStore;
  app: typeof import("../store/useAppStore").useAppStore;
}

/** 沒有掛面板與確認框的測試，用這個走完「同意 → 確認開工」兩步，回傳送出幾筆。
 *  走的是真的檢查：開工只有 `confirmAsk` 一條路。面板、分頁、清單上的卡片是臨時擺的，走完就還原。
 *  要先呼叫 `fakeLaunchLayout()`。 */
export function launchDirectly({ launch, dispatch, app }: Modules, items: LaunchItem[]): number {
  const stage = document.body.appendChild(document.createElement("div"));
  stage.innerHTML = '<div class="dispatch-head"></div><div class="dispatch-root"><button></button></div>'
    + `<div class="launch-box" style="left: 245px; top: ${PIN.top}px; width: 551px"><div class="launch-bar" style="padding: ${PIN.buttonTop}px ${BAR.padding}px 0">`
    + `<button class="launch-go" style="width: ${BAR.goWidth}px; height: ${BAR.buttonHeight}px"></button></div></div>`;
  const { tabs, activeTabId } = app.getState();
  const { data, attempts } = dispatch.getState();
  app.setState({ tabs: [...tabs, { id: "stage", kind: "dispatch" } as (typeof tabs)[number]], activeTabId: "stage" });
  if (data !== null) {
    dispatch.setState({ data: { ...data,
      inbox: { ...data.inbox, items: items.filter((i) => i.kind === "inbox") },
      runs: data.runs.map((r) => ({ ...r, proposals: { ...r.proposals, items: items.filter((i) => i.kind === "proposal" && i.run_id === r.run_id) } })) } });
  }
  // 手動的要先是眼前的預覽才開得了。走完不收掉：正式畫面也是留到有結果為止
  const manual = items.find((i) => i.kind === "manual");
  if (manual && data !== null) {
    dispatch.setState((s) => ({ manual: { ...s.manual, isUpdating: false,
      draft: { item: manual, lang: s.sent!.lang, bootId: data.boot_id, sentBrief: s.manual.text.brief } } }));
  }
  launch.askLaunch(items, { opener: stage.querySelector("button")!, press: null }, { onSent: () => {}, onRefused: () => {} });
  const { asking } = dispatch.getState();
  if (asking !== null) {
    launch.settleAsk(asking, true);
    launch.confirmAsk(asking, { clientY: GO_Y });
  }
  const now = dispatch.getState().attempts;
  dispatch.setState({ data });
  app.setState({ tabs, activeTabId });
  stage.remove();
  return Object.values(now).filter((a) => !Object.values(attempts).includes(a)).length;
}
