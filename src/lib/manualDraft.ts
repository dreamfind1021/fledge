// 新的總調度：要預覽、檢查名字。使用者寫的兩格在 store 的 `manual.text`，這裡只讀不寫。
//
// 兩種請求各有一個序號，只認最後一次問的。放在模組裡、只增不減：面板關掉再開也不能認到上一次的回應。
import { useAppStore } from "../store/useAppStore";
import { isManualPending, useDispatchStore, type NameCheck } from "../store/useDispatchStore";
import { checkName, DispatchError, fetchManualDraft } from "./dispatchApi";
import { currentLang } from "./dispatchPoll";

/** 停止打字多久才問名字能不能用。 */
export const NAME_CHECK_DELAY_MS = 250;

let draftsAsked = 0;
let namesAsked = 0;
/** 還沒回來的那一次名字檢查是第幾次；0＝沒有。和 `namesAsked` 不同的話，問的已經不是現在這幾個字。 */
let nameInFlight = 0;
let nameTimer: ReturnType<typeof setTimeout> | undefined;

/** 還沒回來的預覽都不算數。 */
export const forgetDraftRequests = (): void => { draftsAsked += 1; };

/** 用現在那一格的原文要一份預覽。`id`＝同一張換一版，要的時候舊的還看得到；沒給就是新的一張。 */
export async function requestManualDraft(id?: string): Promise<void> {
  const { port } = useAppStore.getState();
  const { data, attempts, manual, canAct, setManualDraft } = useDispatchStore.getState();
  if (isManualPending(attempts)) return;      // 還不知道開成了沒，再拿一份去開可能開出兩個
  const mine = (draftsAsked += 1);
  if (port === null || data === null || !canAct()) return setManualDraft(null, false, "failed");
  const lang = currentLang();
  const sentBrief = manual.text.brief;
  setManualDraft(id === undefined ? null : manual.draft, true);
  try {
    const { boot_id, item } = await fetchManualDraft(port, lang, sentBrief, id);
    if (mine !== draftsAsked) return;
    // 草稿的請求不帶啟動編號，要自己核對：別次啟動的不能用
    const isOurs = boot_id === useDispatchStore.getState().data?.boot_id;
    if (isOurs) setManualDraft({ item, lang, bootId: boot_id, sentBrief }, false);
    else setManualDraft(null, false, "failed");
  } catch (e) {
    // 拿掉舊的，不留著：留著的話，把字改回去就又能開始
    if (mine === draftsAsked) setManualDraft(null, false, problemOf(e));
  }
}

function problemOf(e: unknown): "busy" | "too_big" | "failed" {
  if (!(e instanceof DispatchError)) return "failed";
  return e.code === "busy" ? "busy" : e.status === 422 ? "too_big" : "failed";
}

/** 預覽從畫面上收掉，還沒回來的也不要了。 */
export function dropManualDraft(): void {
  forgetDraftRequests();
  useDispatchStore.getState().setManualDraft(null, false);
}

const setNameCheck = (nameCheck: NameCheck) => useDispatchStore.setState((s) => ({ manual: { ...s.manual, nameCheck } }));

/** 名字改過之後呼叫。停止打字一下子才問；完全沒有字不用問。 */
export function scheduleNameCheck(): void {
  clearTimeout(nameTimer);
  namesAsked += 1;
  if (useDispatchStore.getState().manual.text.name === "") return;
  nameTimer = setTimeout(() => void askNameCheck(), NAME_CHECK_DELAY_MS);
}

/** 上一次問不到的再問一次。讀到新的狀態時呼叫：那代表背景服務又連得上了。
 *  同一份還在問就不再問：每問一次都讓前一次作廢，回得比讀狀態慢的話，永遠用不到答案。 */
export function retryNameCheck(): void {
  if (nameInFlight !== 0 && nameInFlight === namesAsked) return;
  const { nameCheck, text } = useDispatchStore.getState().manual;
  if (nameCheck?.problem === "unknown" && nameCheck.raw === text.name) void askNameCheck();
}

async function askNameCheck(): Promise<void> {
  clearTimeout(nameTimer);
  const mine = (namesAsked += 1);
  const { port } = useAppStore.getState();
  const { manual: { text: { name: raw }, nameCheck } } = useDispatchStore.getState();
  if (raw === "") return;
  const failed = (problem: string): NameCheck => ({ raw, name: "", problem, max: nameCheck?.max ?? 0 });
  let answer: NameCheck;
  nameInFlight = mine;
  try {
    if (port === null) throw new DispatchError(null, 0);
    answer = { raw, ...(await checkName(port, raw)) };
  } catch (e) {
    // 422＝長到背景服務不收，不是問不到
    answer = failed(e instanceof DispatchError && e.status === 422 ? "too_big" : "unknown");
  } finally {
    if (nameInFlight === mine) nameInFlight = 0;      // 晚到的舊的那次，不能清掉後來的
  }
  if (mine === namesAsked) setNameCheck(answer);
}
