// 開工的卡片：總調度的提案、收件匣的請求、使用者自己開的新的總調度。
// 使用者看到的就是會送出去的：每一格都來自伺服器那份快照，這裡不自己組。
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Trans, useTranslation } from "react-i18next";
import { readDispatcherProject, type DispatchLang, type LaunchItem, type LaunchResult, type RunView } from "../lib/dispatchApi";
import {
  askLaunch, canLaunch, cardKey, dismissResult, endAskAbout, forgetHeadNote, ignoreRepeat, isArriving, isDone, isFinal, isManualCurrent, isOffered, isSeenVersion, lastFailure,
  LAUNCH_BATCH_MAX, markSeen, pressOf, useAttemptStatus, type AttemptStatus,
} from "../lib/dispatchLaunch";
import { currentLang } from "../lib/dispatchPoll";
import { dropManualDraft, requestManualDraft } from "../lib/manualDraft";
import { isDispatchMounted, useAppStore } from "../store/useAppStore";
import { elapsed, isManualPending, useDispatchStore, type AskRefusal, type ManualDraft, type Sent } from "../store/useDispatchStore";
import { ManualInput } from "./ManualInput";

type Snapshot = NonNullable<LaunchItem["snapshot"]>;

/** 交接全文，純文字。捲得動的時候要看得出下面還有：藏在很多空行後面的內容不能沒看到。 */
function Brief({ text, context }: { text: string; context?: string }) {
  const { t } = useTranslation("dispatch");
  const box = useRef<HTMLPreElement>(null);
  const [left, setLeft] = useState<"none" | "end" | "more">("none");      // 不用捲、捲到底了、下面還有
  const measure = () => {
    const el = box.current;
    if (el) setLeft(el.scrollHeight - el.clientHeight <= 1 ? "none" : el.scrollHeight - el.scrollTop - el.clientHeight > 1 ? "more" : "end");
  };
  useLayoutEffect(measure);
  return (
    <div className="dispatch-brief">
      <p className="dispatch-brief-head">
        {t("card.brief", { context, chars: Array.from(text).length, lines: text.split("\n").length })}
      </p>
      <pre className="dispatch-text" ref={box} onScroll={measure} tabIndex={0} aria-label={t("card.brief_label", { context })}>{text}</pre>
      {/* 捲到底之後仍占著位置：收掉的話按鈕會往上移，剛讀完反而不能按 */}
      {left !== "none" && <p className={`dispatch-brief-more${left === "more" ? " is-on" : ""}`}>{t("card.more_below")}</p>}
    </div>
  );
}

/** `requestId`＝請求檔的檔名。標題和工作編號都可能重複，只有它在同一個資料夾裡不會。
 *  `context`＝使用者自己開的總調度，那段字叫「第一句話」；沒有專用的字串就用共同的。 */
function Details({ snapshot, requestId, context }: { snapshot: Snapshot; requestId: string | null; context?: string }) {
  const { t } = useTranslation("dispatch");
  const facts = [
    [t("card.project"), snapshot.project_path],
    [t("card.account"), snapshot.account],
    [t("card.config_dir"), snapshot.config_dir],
    ...(snapshot.ws === null ? [] : [[t("card.ws"), snapshot.ws]]),
    ...(requestId === null ? [] : [[t("card.request_id"), requestId]]),
  ];
  return (
    <>
      <dl className="dispatch-facts">
        {facts.map(([name, value]) => (
          <div key={name}><dt>{name}</dt><dd><bdi>{value}</bdi></dd></div>
        ))}
      </dl>
      {snapshot.brief === "" ? <p className="dispatch-note">{t("card.no_brief", { context })}</p> : <Brief text={snapshot.brief} context={context} />}
      <details className="dispatch-preamble">
        <summary>{t("card.preamble", { context })}</summary>
        <pre className="dispatch-text" tabIndex={0} aria-label={t("card.preamble", { context })}>{snapshot.preamble}</pre>
      </details>
    </>
  );
}

/** sidecar 的代碼換成一句話。沒見過的代碼也要說得出東西。 */
function useCodeText(): (code: string, isBlocked: boolean, context?: string) => string {
  const { t, i18n } = useTranslation("dispatch");
  return (code, isBlocked, context) => (i18n.exists(`dispatch:code.${code}`)
    ? t(`code.${code}`, { context }) : t(isBlocked ? "code_unknown.blocked" : "code_unknown.result", { code }));
}

/** 沒開成的原因。 */
function useFailureText(): (result: LaunchResult) => string {
  const { t } = useTranslation("dispatch");
  const codeText = useCodeText();
  return (result) => (result.outcome === "never_ran" ? t("status.never_ran") : codeText(result.code ?? "", false));
}

/** 已經建立的那個程序現在怎麼樣。 */
function createdKey(result: LaunchResult, sessions: Set<string>, tabs: Parameters<typeof isDispatchMounted>[0]): string {
  const sessionId = result.session_id ?? "";
  if (isArriving(sessionId)) return "status.arriving";
  if (!sessions.has(sessionId)) return "status.exited";         // 分頁可能還沒收掉，程式在不在要看狀態
  return isDispatchMounted(tabs, sessionId) ? "status.open" : "status.unattached";
}

function StatusLine({ item, status }: { item: LaunchItem; status: AttemptStatus }) {
  const { t } = useTranslation("dispatch");
  const codeText = useCodeText();
  const failureText = useFailureText();
  const tabs = useAppStore((s) => s.tabs);
  const data = useDispatchStore((s) => s.data);
  useDispatchStore((s) => s.arrivals);
  const say = (text: string, isWarning = true) => (
    <p className={isWarning ? "dispatch-warn" : "dispatch-note"} role="status">{text}</p>);

  if (status === "sending" || status === "unknown") return say(t(`status.${status}`), status === "unknown");
  // 要在「開過」之前：編號開過之後檔案又被換掉，這張卡片寫的是新內容，不能說它已經開過
  if (item.blocked !== null) return say(codeText(item.blocked, true, item.kind));
  if (typeof status === "object" && status.outcome === "created") {
    const alive = new Set((data?.runs ?? []).flatMap((r) => [
      ...(r.dispatcher.alive ? [r.dispatcher.session_id] : []), ...r.workers.map((w) => w.session_id)]));
    return say(t(createdKey(status, alive, tabs)), false);
  }
  if (status === "none") return null;
  return say(failureText(status));
}

/** 給 `useSteadyButtons` 認按鈕用。按下去做的事不同，名稱就要不同。帶著版本：同一個位置換成下一版的按鈕，也算換了一個。 */
const guardKey = (what: string, item: LaunchItem) => `${what}:${cardKey(item)}:${item.fingerprint}`;

/** 按鈕的位置剛變過，暫時不能按。只放在還會停的按鈕旁邊：「看過了」、換過版的較早請求。字一直占著位置，出現時才不會又推動按鈕。 */
function MovedNote() {
  const { t } = useTranslation("dispatch");
  const isMoving = useDispatchStore((s) => s.isMoving);
  return <span className={`dispatch-note dispatch-moved${isMoving ? " is-on" : ""}`} aria-hidden={!isMoving}>{t("card.moved")}</span>;
}

/** 按下時內容已經太舊：說一聲，讀到新的就收掉。 */
export function useOutdatedNotice(): [boolean, (sentCount: number) => void] {
  const sent = useDispatchStore((s) => s.sent);
  const [refusedAt, setRefusedAt] = useState<Sent | null | undefined>(undefined);
  return [refusedAt !== undefined && refusedAt === sent,
    (count) => {
      const { sent: now, isMoving } = useDispatchStore.getState();      // 按鈕剛移動過而沒送的，旁邊已經有字說了
      setRefusedAt(count === 0 && !isMoving ? now : undefined);
    }];
}

type Refusal = { reason: AskRefusal; version: string; at: Sent | null };

/** 按了沒有開框、或確認了沒有送出：說一聲為什麼，讀到新的內容就收掉。
 *  「視窗太小」讀到新的也還是太小，留到視窗大小改變。`version`＝說的是哪一版，換版就不算數。 */
function useRefusalNotice(version: string): [AskRefusal | null, (reason: AskRefusal | null) => void] {
  const sent = useDispatchStore((s) => s.sent);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  useEffect(() => {
    if (refusal?.reason !== "narrow") return;
    const clear = () => setRefusal(null);
    window.addEventListener("resize", clear);
    return () => window.removeEventListener("resize", clear);
  }, [refusal]);
  // 真的拿掉，不只是藏起來：換版或改選之後又變回來，舊的說明不能又冒出來
  useLayoutEffect(() => { if (refusal !== null && refusal.version !== version) setRefusal(null); }, [refusal, version]);
  const isCurrent = refusal !== null && (refusal.reason === "narrow" || refusal.at === sent);
  return [isCurrent ? refusal.reason : null,
    (reason) => setRefusal(reason === null ? null : { reason, version, at: useDispatchStore.getState().sent })];
}

function RefusalNote({ reason }: { reason: AskRefusal | null }) {
  const { t } = useTranslation("dispatch");
  return reason && <p className="dispatch-warn" role="status">{t(`status.${reason}`)}</p>;
}

const HEAD_NOTE_MS = 10_000;

/** 標題列上的一句話：請求變了而這次沒有開工、或新的總調度開好了。放在標題列，捲到哪裡、看著哪一輪都看得到，
 *  出現時也不會推動按鈕；不能放可以按的東西。留 10 秒，或到下一次按「同意」。 */
export function HeadNote() {
  const { t } = useTranslation("dispatch");
  const note = useDispatchStore((s) => s.headNote);
  const opened = note?.text === "opened" ? note.sessionId : null;
  const isMounted = useAppStore((s) => opened === null || isDispatchMounted(s.tabs, opened));
  const isAlive = useDispatchStore((s) => opened === null || !!s.data?.runs.some((r) => r.dispatcher.session_id === opened && r.dispatcher.alive));
  useLayoutEffect(() => {      // 面板關掉期間到期的，再開時畫出來之前就收掉
    if (note === null) return;
    const left = HEAD_NOTE_MS - elapsed(note.at);
    if (left <= 0) return forgetHeadNote();
    const timer = window.setTimeout(forgetHeadNote, left);
    return () => window.clearTimeout(timer);
  }, [note]);
  return note !== null && isMounted && isAlive && <p className={`${note.text === "changed" ? "dispatch-warn" : "dispatch-note"} dispatch-head-note`}>{t(`status.${note.text}`)}</p>;
}

/** 按下「同意」：打開確認框。 */
function openConfirm(
  e: MouseEvent<HTMLButtonElement>, items: LaunchItem[], report: (reason: AskRefusal | null) => void,
  { lang, onSent }: { lang?: DispatchLang; onSent?: () => void } = {},
): void {
  report(null);
  askLaunch(items, { opener: e.currentTarget, press: pressOf(e) }, { onSent: () => onSent?.(), onRefused: report }, lang);
}

/** 使用者看的是哪一版。內容換掉之後要先按「看過了」才能再同意：手已經放在按鈕上時換版，按鈕的位置沒變，
 *  那一下不能算同意新的。還沒能開的（例如檔案寫到一半）不算看過，第一次能開的那一版才開始記。 */
function useSeenVersion(item: LaunchItem): boolean {
  const key = useDispatchStore((s) => `${s.data?.boot_id}:${cardKey(item)}`);
  const seen = useDispatchStore((s) => s.seen[key]);
  const isOpen = isOffered(item);
  useEffect(() => {
    // 不經過 `markSeen`：第一次出現不是使用者按的，畫面剛變動時也要記
    if (seen === undefined && isOpen) useDispatchStore.setState((s) => ({ seen: { ...s.seen, [key]: item.fingerprint } }));
  });
  return isSeenVersion(item) || !isOpen;
}

function waitedText(t: (key: string, vars?: Record<string, number>) => string, mtime: number | null): string | null {
  if (mtime === null) return null;
  const minutes = Math.floor((Date.now() / 1000 - mtime) / 60);
  if (minutes < 0) return null;
  if (minutes === 0) return t("card.waited_now");
  return minutes < 60 ? t("card.waited_minutes", { n: minutes }) : t("card.waited_hours", { n: Math.floor(minutes / 60) });
}

/** 一張卡片。內容太長時只有交接全文那一格會捲，按鈕一直看得到。
 *  要用內容的版本當 `key`：換版就整張重來，捲動位置、焦點與展開都不能留給新的一版。 */
function Card({ item, status, tone, pick, actions, refusal, isRenewed, canMarkSeen }: {
  item: LaunchItem; status: AttemptStatus; tone: "proposal" | "inbox" | "manual";
  pick?: ReactNode; actions?: ReactNode; refusal: AskRefusal | null;
  /** 內容換過、使用者還沒說看過。 */
  isRenewed?: boolean;
  canMarkSeen?: boolean;
}) {
  const { t } = useTranslation("dispatch");
  const failureText = useFailureText();
  const isMoving = useDispatchStore((s) => s.isMoving);
  const isCovered = useAppStore((s) => s.isCovered);
  const last = lastFailure(item);
  const isCollapsed = isDone(item);
  const waited = waitedText(t, item.mtime);
  return (
    <article className={`dispatch-card dispatch-card-${tone}`} aria-label={item.title || t("card.untitled")}>
      <div className="dispatch-kind">
        <span>{t(`kind.${tone}`)}</span>
        <div className="dispatch-kind-foot">
          {!isCollapsed && waited !== null && <span className="dispatch-waited">{waited}</span>}
          {pick}
        </div>
      </div>
      <div className="dispatch-card-body">
        {tone !== "manual" && <h3><bdi>{item.title || t("card.untitled")}</bdi></h3>}
        {isRenewed && (
          <div className="dispatch-renewed">
            <p className="dispatch-warn" role="status">{t("card.renewed")}</p>
            {canMarkSeen && <MovedNote />}
            {canMarkSeen && (
              <button type="button" className="dispatch-btn" data-guard={guardKey("seen", item)}
                disabled={isMoving || isCovered} onClick={() => markSeen(item)}>{t("card.seen")}</button>
            )}
          </div>
        )}
        {!isCollapsed && item.snapshot !== null && <Details snapshot={item.snapshot} requestId={tone === "manual" ? null : item.id} context={tone === "manual" ? tone : undefined} />}
        <StatusLine item={item} status={status} />
        {last !== null && <p className="dispatch-note" role="status">{t("status.last_time", { reason: failureText(last) })}</p>}
        <RefusalNote reason={refusal} />
        {actions !== undefined && (
          <div className="dispatch-actions">
            {actions}
          </div>
        )}
      </div>
    </article>
  );
}

function TrustNote() {
  const { t } = useTranslation("dispatch");
  return <p className="dispatch-note">{t("card.trust")}</p>;
}

// ---- 提案 ----

function ProposalCard({ item, isPicked, canPickMore, onPick }: {
  item: LaunchItem; isPicked: boolean; canPickMore: boolean; onPick: () => void;
}) {
  const { t } = useTranslation("dispatch");
  const status = useAttemptStatus(item);
  const [refusal, report] = useRefusalNotice(item.fingerprint);
  const isSeen = useSeenVersion(item);
  const isOpen = isOffered(item);
  const isMoving = useDispatchStore((s) => s.isMoving);
  return (
    <Card
      key={item.fingerprint} item={item} status={status} tone="proposal" refusal={refusal} isRenewed={!isSeen} canMarkSeen
      pick={isOpen && (
        <label className="dispatch-pick">
          <input type="checkbox" data-guard={guardKey("pick", item)} checked={isPicked} disabled={isMoving || !isSeen || !canLaunch(item) || (!isPicked && !canPickMore)} onChange={onPick} />
          {t("card.pick")}
        </label>
      )}
      actions={isOpen ? (
        <button type="button" className="dispatch-btn dispatch-btn-primary" data-guard={guardKey("agree", item)} onKeyDown={ignoreRepeat}
          disabled={!isSeen || !canLaunch(item)}
          onClick={(e) => openConfirm(e, [item], report)}>{t("card.agree")}</button>
      ) : undefined}
    />
  );
}

export function ProposalCards({ run }: { run: RunView }) {
  const { t } = useTranslation("dispatch");
  useDispatchStore((s) => s.attempts);          // 送出之後就不能再勾
  useAppStore((s) => s.isCovered);
  const [picked, setPicked] = useState<{ id: string; fingerprint: string }[]>([]);
  const items = run.proposals.items;
  // 照勾選的順序。內容變了、不見了、不能開了的，都不算勾著
  const chosen = picked.flatMap((p) => items.filter((i) => i.id === p.id && i.fingerprint === p.fingerprint && isOffered(i)));
  const [refusal, report] = useRefusalNotice(chosen.map((i) => `${i.id}:${i.fingerprint}`).join(" "));
  const isDrifted = chosen.length !== picked.length;
  useEffect(() => {
    // 真的拿掉，不只是藏起來：內容之後又變回來，也要使用者重新勾
    if (isDrifted) setPicked(chosen.map(({ id, fingerprint }) => ({ id, fingerprint })));
  });
  const toggle = ({ id, fingerprint }: LaunchItem) => {
    if (useAppStore.getState().isCovered || useDispatchStore.getState().isMoving) return;      // 畫面還沒跟上時按到也一樣
    setPicked((now) => (now.some((p) => p.id === id)
      ? now.filter((p) => p.id !== id) : [...now, { id, fingerprint }].slice(0, LAUNCH_BATCH_MAX)));
  };
  return (
    <>
      <Vanished prefix={`proposal:${run.run_id}:`} items={items} />
      {items.some(isOffered) && <TrustNote />}
      {items.map((item) => (
        <ProposalCard key={item.id} item={item} isPicked={chosen.includes(item)}
          canPickMore={chosen.length < LAUNCH_BATCH_MAX} onPick={() => toggle(item)} />
      ))}
      {chosen.length > 0 && (
        <div className="dispatch-batch">
          <button type="button" className="dispatch-btn dispatch-btn-primary" data-guard="batch" onKeyDown={ignoreRepeat}
            disabled={!chosen.every((i) => canLaunch(i))}
            onClick={(e) => openConfirm(e, chosen, report, { onSent: () => setPicked([]) })}>{t("card.agree_picked", { n: chosen.length })}</button>
          <span className="dispatch-note">{t("card.pick_max", { n: LAUNCH_BATCH_MAX })}</span>
          <RefusalNote reason={refusal} />
        </div>
      )}
    </>
  );
}

/** 收件匣的請求，後端因為內容或提醒變了而沒有開。 */
const isRefusedInbox = (key: string, result: LaunchResult) => key.startsWith("inbox:") && result.code === "stale";

/** 哪一張沒有開工。卡片這時可能換了一版、移到收合的那一區，或掉出清單，所以不寫在卡片上；和別的請求開成沒有無關，所以寫出是哪一張。
 *  標題可能重複，靠請求編號分辨。留到使用者說知道了，或同一張重新送出（那時結果就清掉了）。 */
function RefusedInbox() {
  const { t } = useTranslation("dispatch");
  const results = useDispatchStore((s) => s.results);
  return Object.entries(results).filter(([key, { result }]) => isRefusedInbox(key, result)).map(([key, { title }]) => (
    <Dismissible key={key} className="dispatch-refused" resultKey={key} text={<>
      <span><bdi>{title || t("card.untitled")}</bdi> <span className="dispatch-refused-id">{t("card.request_id")} {key.slice("inbox::".length)}</span></span>
      <span>{t("status.changed")}</span>
    </>} />
  ));
}

/** 按過同意、之後從清單上消失的卡片：沒有卡片可以說結果，在這一區最上面說。開成的不說，通常有分頁和工作清單可看；
 *  `RefusedInbox` 說過的也不說。 */
function Vanished({ prefix, items }: { prefix: "inbox::" | `proposal:${string}:`; items: LaunchItem[] }) {
  const { t } = useTranslation("dispatch");
  const failureText = useFailureText();
  const attempts = useDispatchStore((s) => s.attempts);
  const results = useDispatchStore((s) => s.results);
  const listed = new Set(items.map(cardKey));
  const isGone = ([key]: [string, unknown]) => key.startsWith(prefix) && !listed.has(key);
  // 標題是檔案裡的字：放進翻譯字串的話，裡面的 {{reason}} 會被換掉，所以當成子節點放進去
  const line = (key: "waiting" | "failed" | "never_ran", title: string, reason = "") => (
    <Trans t={t} i18nKey={`vanished.${key}`} components={{ name: <bdi>{title || t("card.untitled")}</bdi>, reason: <>{reason}</> }} />
  );
  return (
    <>
      {Object.entries(attempts).filter(isGone).map(([key, { title }]) => (
        <p key={key} className="dispatch-warn" role="status">{line("waiting", title)}</p>
      ))}
      {Object.entries(results).filter(isGone).filter(([key, { result }]) => result.outcome !== "created" && !isRefusedInbox(key, result)).map(([key, { title, result }]) => (
        <Dismissible key={key} resultKey={key} text={line(result.outcome === "never_ran" ? "never_ran" : "failed", title, failureText(result))} />
      ))}
    </>
  );
}

/** 一句結果，留到使用者說知道了。 */
function Dismissible({ resultKey, text, className = "" }: { resultKey: string; text: ReactNode; className?: string }) {
  const { t } = useTranslation("dispatch");
  return (
    <div className={`dispatch-renewed ${className}`}>
      <p className="dispatch-warn" role="status">{text}</p>
      <button type="button" className="dispatch-btn" onClick={() => dismissResult(resultKey)}>{t("new.dismiss")}</button>
    </div>
  );
}

// ---- 收件匣 ----

/** 可能處理過的，內容換過時不用另外按「看過了」：確認框會提醒，框一成立就算看過了。 */
function InboxCard({ item }: { item: LaunchItem }) {
  const { t, i18n } = useTranslation("dispatch");
  const status = useAttemptStatus(item);
  const [refusal, report] = useRefusalNotice(item.fingerprint);
  const isSeen = useSeenVersion(item);
  const isMoving = useDispatchStore((s) => s.isMoving);
  const willMarkSeen = item.maybe_processed && !isSeen;
  return (
    <Card
      key={`${i18n.language}:${item.fingerprint}`} item={item} status={status} tone="inbox" refusal={refusal}
      isRenewed={!isSeen} canMarkSeen={!item.maybe_processed}
      actions={isOffered(item) ? (
        <>
          {willMarkSeen && <MovedNote />}
          <button type="button" className="dispatch-btn dispatch-btn-primary" data-guard={guardKey(item.maybe_processed ? "ask" : "agree", item)} onKeyDown={ignoreRepeat}
            disabled={(!isSeen && !item.maybe_processed) || (willMarkSeen && isMoving) || !canLaunch(item)}
            onClick={(e) => openConfirm(e, [item], report)}>{t("card.agree")}</button>
        </>
      ) : undefined}
    />
  );
}

export function InboxCards() {
  const { t } = useTranslation("dispatch");
  const items = useDispatchStore((s) => s.data?.inbox.items) ?? [];
  const [isExpanded, setExpanded] = useState(false);
  const current = items.filter((i) => !i.maybe_processed);
  const earlier = items.filter((i) => i.maybe_processed);
  return (
    <>
      <RefusedInbox />
      <Vanished prefix="inbox::" items={items} />
      {current.some(isOffered) && <TrustNote />}
      {current.map((item) => <InboxCard key={item.id} item={item} />)}
      {earlier.length > 0 && (
        <button type="button" className="dispatch-btn dispatch-earlier" aria-expanded={isExpanded}
          onClick={() => setExpanded((v) => !v)}>{t("earlier.title", { n: earlier.length })}</button>
      )}
      {earlier.length > 0 && isExpanded && (
        <>
          <p className="dispatch-note">{t("earlier.desc")}</p>
          {!current.some(isOffered) && earlier.some(isOffered) && <TrustNote />}
          {earlier.map((item) => <InboxCard key={item.id} item={item} />)}
        </>
      )}
    </>
  );
}

// ---- 新的總調度 ----

/** 預覽：後端回的那一份。有結果時由 `NewDispatcherButton` 收掉，不在這裡處理：結果出現的同時這張就不在了。 */
function UpdateButton({ id }: { id?: string }) {
  const { t } = useTranslation("dispatch");
  const isUpdating = useDispatchStore((s) => s.manual.isUpdating);
  const isCovered = useAppStore((s) => s.isCovered);
  return (
    <button type="button" className="dispatch-btn dispatch-btn-primary" disabled={isUpdating || isCovered || !useDispatchStore.getState().canAct()}
      onClick={() => void requestManualDraft(id)}>{t("new.update")}</button>
  );
}

function DraftCard({ draft, onClose }: { draft: ManualDraft; onClose: () => void }) {
  const { t } = useTranslation("dispatch");
  const { item, lang } = draft;
  const brief = useDispatchStore((s) => s.manual.text.brief);
  const status = useAttemptStatus(item);
  const [refusal, report] = useRefusalNotice(item.fingerprint);
  useLayoutEffect(() => () => endAskAbout(item), [item]);      // 草稿收掉或換了一份：問到一半的就不算
  const isWaiting = status === "sending" || status === "unknown";
  const isCurrent = isManualCurrent(item);
  return (
    <>
      <TrustNote />
      {!isWaiting && draft.sentBrief !== brief && <p className="dispatch-warn" role="status">{t("new.edited")}</p>}
      <Card
        item={item} status={status} tone="manual" refusal={refusal}
        actions={
          <>
            {!isWaiting && (
              <button type="button" className="dispatch-btn" onClick={onClose}>{t("card.cancel")}</button>
            )}
            {/* 被擋下的也能再要一次：擋下的原因可能是設定，改好了內容沒變 */}
            {!isWaiting && (!isCurrent || item.blocked !== null) && <UpdateButton id={item.id} />}
            {isOffered(item) && isCurrent && (
              <button type="button" className="dispatch-btn dispatch-btn-primary" data-guard={guardKey("start", item)} onKeyDown={ignoreRepeat} disabled={!canLaunch(item, lang)}
                onClick={(e) => openConfirm(e, [item], report, { lang })}>{t("new.confirm")}</button>
            )}
          </>
        }
      />
    </>
  );
}

/** 不是眼前這份草稿的那幾次：還沒有答案的、沒開成的，都在這裡說，換了語言、離開面板再回來也還在。 */
function EarlierDrafts({ shownKey }: { shownKey: string | null }) {
  const { t } = useTranslation("dispatch");
  const failureText = useFailureText();
  const attempts = useDispatchStore((s) => s.attempts);
  const results = useDispatchStore((s) => s.results);
  const isHidden = (key: string) => key.startsWith("manual:") && key !== shownKey;
  // 照發生的順序。不是最近一次的要標出來：兩句話可能相反，一次可以再試，另一次可能開過
  const latest = useDispatchStore((s) => s.lastManualKey);
  const failed = Object.entries(results).filter(([key, { result }]) => isHidden(key) && result.outcome !== "created");
  return (
    <>
      {Object.keys(attempts).some(isHidden) && <p className="dispatch-warn dispatch-draft" role="status">{t("status.unknown")}</p>}
      {failed.map(([key, { result }]) => (
        <div key={key} className="dispatch-draft">
          <Dismissible resultKey={key} text={key === latest ? failureText(result) : t("status.earlier_time", { reason: failureText(result) })} />
        </div>
      ))}
    </>
  );
}

/** 開工區。開著沒有只記在這裡：面板關掉再開，要使用者自己再打開。使用者寫的字在 store，不受影響。 */
export function NewDispatcherButton() {
  const { t, i18n } = useTranslation("dispatch");
  const hasDispatcher = useAppStore((s) => readDispatcherProject(s.config) !== "");
  const bootId = useDispatchStore((s) => s.data?.boot_id);
  const { draft, isUpdating, draftProblem } = useDispatchStore((s) => s.manual);
  const result = useDispatchStore((s) => (s.lastManualKey === null ? undefined : s.results[s.lastManualKey]));
  const attempts = useDispatchStore((s) => s.attempts);
  const [isOpen, setOpen] = useState(false);

  const close = () => {
    dropManualDraft();
    setOpen(false);
  };
  const open = () => {
    setOpen(true);
    void requestManualDraft();
  };

  // 每個結果只處理一次；面板剛打開時就在的那個，先前已經處理過，或是關著的時候得到的
  const handled = useRef(result);
  useEffect(() => {
    if (result === handled.current) return;
    handled.current = result;
    if (result === undefined || !isOpen) return;
    if (result.result.outcome === "created") close();             // 分頁會自己掛上，由標題列說開好了
    else if (!isFinal(result.result)) void requestManualDraft();      // 沒開成、可以再來：要一份新編號的重新確認。可能開過的不自己要
  });
  useEffect(() => dropManualDraft, []);      // 面板關掉

  // 換了語言或背景服務換過：看到的不是會送出的那一份了
  const isInvalid = draft !== null && (draft.lang !== currentLang() || (bootId !== undefined && draft.bootId !== bootId));
  useEffect(() => { if (isInvalid) close(); }, [isInvalid, i18n.language]);

  if (!hasDispatcher) return null;
  const isLoading = isUpdating && draft === null;
  const isPending = isManualPending(attempts);
  const shown = isOpen && !isInvalid ? draft : null;
  return (
    <>
      <button type="button" className="dispatch-btn dispatch-new" aria-expanded={isOpen} disabled={isLoading}
        onClick={() => (isOpen && draftProblem === null ? close() : open())}>{t("new.button")}</button>
      <EarlierDrafts shownKey={shown === null ? null : cardKey(shown.item)} />
      {isOpen && (
        <div className="dispatch-draft">
          {/* 兩格和下面的預覽互不依附：拿不拿得到預覽，寫過的字都看得到，更新時也不會重畫 */}
          <ManualInput mode="open" />
          {isLoading && <p className="dispatch-note">{t("loading")}</p>}
          {draftProblem !== null && <p className="dispatch-warn" role="status">{t(`new.${draftProblem}`)}</p>}
          {shown !== null ? <DraftCard key={`${cardKey(shown.item)}:${shown.item.fingerprint}`} draft={shown} onClose={close} />
            : !isLoading && !isPending && (
              <div className="dispatch-actions">
                <button type="button" className="dispatch-btn" onClick={close}>{t("card.cancel")}</button>
                <UpdateButton />
              </div>
            )}
        </div>
      )}
    </>
  );
}
