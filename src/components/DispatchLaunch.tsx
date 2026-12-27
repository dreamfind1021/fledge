// 開工的卡片：總調度的提案、收件匣的請求、使用者自己開的新的總調度。
// 使用者看到的就是會送出去的：每一格都來自伺服器那份快照，這裡不自己組。
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Trans, useTranslation } from "react-i18next";
import { fetchManualDraft, readDispatcherProject, type DispatchLang, type LaunchItem, type LaunchResult, type RunView } from "../lib/dispatchApi";
import {
  canLaunch, cardKey, dismissResult, isArriving, isDone, isManualPending, isOffered, lastFailure, launchItems, LAUNCH_BATCH_MAX, useAttemptStatus,
  type AttemptStatus,
} from "../lib/dispatchLaunch";
import { currentLang } from "../lib/dispatchPoll";
import { isDispatchMounted, useAppStore } from "../store/useAppStore";
import { useDispatchStore, type Sent } from "../store/useDispatchStore";

type Snapshot = NonNullable<LaunchItem["snapshot"]>;

/** 交接全文，純文字。捲得動的時候要看得出下面還有：藏在很多空行後面的內容不能沒看到。 */
function Brief({ text }: { text: string }) {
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
        {t("card.brief", { chars: Array.from(text).length, lines: text.split("\n").length })}
      </p>
      <pre className="dispatch-text" ref={box} onScroll={measure} tabIndex={0} aria-label={t("card.brief_label")}>{text}</pre>
      {/* 捲到底之後仍占著位置：收掉的話按鈕會往上移，剛讀完反而不能按 */}
      {left !== "none" && <p className={`dispatch-brief-more${left === "more" ? " is-on" : ""}`}>{t("card.more_below")}</p>}
    </div>
  );
}

function Details({ snapshot }: { snapshot: Snapshot }) {
  const { t } = useTranslation("dispatch");
  const facts = [
    [t("card.project"), snapshot.project_path],
    [t("card.account"), snapshot.account],
    [t("card.config_dir"), snapshot.config_dir],
    ...(snapshot.ws === null ? [] : [[t("card.ws"), snapshot.ws]]),
  ];
  return (
    <>
      <dl className="dispatch-facts">
        {facts.map(([name, value]) => (
          <div key={name}><dt>{name}</dt><dd><bdi>{value}</bdi></dd></div>
        ))}
      </dl>
      {snapshot.brief === "" ? <p className="dispatch-note">{t("card.no_brief")}</p> : <Brief text={snapshot.brief} />}
      <details className="dispatch-preamble">
        <summary>{t("card.preamble")}</summary>
        <pre className="dispatch-text" tabIndex={0} aria-label={t("card.preamble")}>{snapshot.preamble}</pre>
      </details>
    </>
  );
}

/** sidecar 的代碼換成一句話。沒見過的代碼也要說得出東西。 */
function useCodeText(): (code: string, isBlocked: boolean) => string {
  const { t, i18n } = useTranslation("dispatch");
  return (code, isBlocked) => (i18n.exists(`dispatch:code.${code}`)
    ? t(`code.${code}`) : t(isBlocked ? "code_unknown.blocked" : "code_unknown.result", { code }));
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
  if (item.blocked !== null) return say(codeText(item.blocked, true));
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

/** 按鈕的位置剛變過，暫時不能按。字一直占著位置，出現時才不會又推動按鈕。 */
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

/** 使用者看的是哪一版。內容換掉之後要先按「看過了」才能再同意：手已經放在按鈕上時換版，按鈕的位置沒變，
 *  那一下不能算同意新的。還沒能開的（例如檔案寫到一半）不算看過，第一次能開的那一版才開始記。 */
function useSeenVersion(item: LaunchItem): [isSeen: boolean, markSeen: () => void] {
  const key = useDispatchStore((s) => `${s.data?.boot_id}:${cardKey(item)}`);
  const seen = useDispatchStore((s) => s.seen[key]);
  const isOpen = isOffered(item);
  const markSeen = () => useDispatchStore.setState((s) => ({ seen: { ...s.seen, [key]: item.fingerprint } }));
  useEffect(() => {
    if (seen === undefined && isOpen) markSeen();
  });
  return [seen === undefined || seen === item.fingerprint || !isOpen, markSeen];
}

function waitedText(t: (key: string, vars?: Record<string, number>) => string, mtime: number | null): string | null {
  if (mtime === null) return null;
  const minutes = Math.floor((Date.now() / 1000 - mtime) / 60);
  if (minutes < 0) return null;
  if (minutes === 0) return t("card.waited_now");
  return minutes < 60 ? t("card.waited_minutes", { n: minutes }) : t("card.waited_hours", { n: Math.floor(minutes / 60) });
}

/** 一張卡片。內容太長時只有交接全文那一格會捲，按鈕一直看得到。
 *  要用內容的版本當 `key`：換版就整張重來，捲動位置、焦點、展開與問到一半的確認都不能留給新的一版。 */
function Card({ item, status, tone, pick, actions, isOutdated, isRenewed, onSeen }: {
  item: LaunchItem; status: AttemptStatus; tone: "proposal" | "inbox" | "manual";
  pick?: ReactNode; actions?: ReactNode; isOutdated?: boolean;
  /** 內容換過、使用者還沒說看過。 */
  isRenewed?: boolean;
  onSeen?: () => void;
}) {
  const { t } = useTranslation("dispatch");
  const failureText = useFailureText();
  const isMoving = useDispatchStore((s) => s.isMoving);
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
            {onSeen && (
              <button type="button" className="dispatch-btn" data-guard={guardKey("seen", item)}
                disabled={isMoving} onClick={onSeen}>{t("card.seen")}</button>
            )}
          </div>
        )}
        {!isCollapsed && item.snapshot !== null && <Details snapshot={item.snapshot} />}
        <StatusLine item={item} status={status} />
        {last !== null && <p className="dispatch-note" role="status">{t("status.last_time", { reason: failureText(last) })}</p>}
        {isOutdated && <p className="dispatch-warn" role="status">{t("status.outdated")}</p>}
        {actions !== undefined && (
          <div className="dispatch-actions">
            <MovedNote />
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
  const [isOutdated, report] = useOutdatedNotice();
  const [isSeen, markSeen] = useSeenVersion(item);
  const isOpen = isOffered(item);
  return (
    <Card
      key={item.fingerprint} item={item} status={status} tone="proposal" isOutdated={isOutdated} isRenewed={!isSeen} onSeen={markSeen}
      pick={isOpen && (
        <label className="dispatch-pick">
          <input type="checkbox" data-guard={guardKey("pick", item)} checked={isPicked} disabled={!isSeen || !canLaunch(item) || (!isPicked && !canPickMore)} onChange={onPick} />
          {t("card.pick")}
        </label>
      )}
      actions={isOpen ? (
        <button type="button" className="dispatch-btn dispatch-btn-primary" data-guard={guardKey("agree", item)}
          disabled={!isSeen || !canLaunch(item)}
          onClick={() => report(launchItems([item]))}>{t("card.agree")}</button>
      ) : undefined}
    />
  );
}

export function ProposalCards({ run }: { run: RunView }) {
  const { t } = useTranslation("dispatch");
  useDispatchStore((s) => s.attempts);          // 送出之後就不能再勾
  useDispatchStore((s) => s.isMoving);
  const [picked, setPicked] = useState<{ id: string; fingerprint: string }[]>([]);
  const [isOutdated, report] = useOutdatedNotice();
  const items = run.proposals.items;
  // 照勾選的順序。內容變了、不見了、不能開了的，都不算勾著
  const chosen = picked.flatMap((p) => items.filter((i) => i.id === p.id && i.fingerprint === p.fingerprint && isOffered(i)));
  const isDrifted = chosen.length !== picked.length;
  useEffect(() => {
    // 真的拿掉，不只是藏起來：內容之後又變回來，也要使用者重新勾
    if (isDrifted) setPicked(chosen.map(({ id, fingerprint }) => ({ id, fingerprint })));
  });
  const toggle = ({ id, fingerprint }: LaunchItem) => setPicked((now) => (now.some((p) => p.id === id)
    ? now.filter((p) => p.id !== id) : [...now, { id, fingerprint }].slice(0, LAUNCH_BATCH_MAX)));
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
          <MovedNote />
          <button type="button" className="dispatch-btn dispatch-btn-primary" data-guard="batch"
            disabled={!chosen.every((i) => canLaunch(i))}
            onClick={() => {
              const count = launchItems(chosen);
              report(count);
              if (count > 0) setPicked([]);
            }}>{t("card.agree_picked", { n: chosen.length })}</button>
          <span className="dispatch-note">{t("card.pick_max", { n: LAUNCH_BATCH_MAX })}</span>
          {isOutdated && <p className="dispatch-warn" role="status">{t("status.outdated")}</p>}
        </div>
      )}
    </>
  );
}

/** 按過同意、之後從清單上消失的卡片：沒有卡片可以說結果，在這一區最上面說。開成的不說，通常有分頁和工作清單可看。 */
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
      {Object.entries(results).filter(isGone).filter(([, { result }]) => result.outcome !== "created").map(([key, { title, result }]) => (
        <Dismissible key={key} resultKey={key} text={line(result.outcome === "never_ran" ? "never_ran" : "failed", title, failureText(result))} />
      ))}
    </>
  );
}

/** 一句結果，留到使用者說知道了。 */
function Dismissible({ resultKey, text }: { resultKey: string; text: ReactNode }) {
  const { t } = useTranslation("dispatch");
  return (
    <div className="dispatch-renewed">
      <p className="dispatch-warn" role="status">{text}</p>
      <button type="button" className="dispatch-btn" onClick={() => dismissResult(resultKey)}>{t("new.dismiss")}</button>
    </div>
  );
}

// ---- 收件匣 ----

/** 可能處理過的要按兩次，內容換過時第一下就算看過了。放在卡片裡面：換了內容或語言，問到一半的就不算。 */
function InboxActions({ item, isSeen, markSeen, onAgree }: {
  item: LaunchItem; isSeen: boolean; markSeen: () => void; onAgree: () => void;
}) {
  const { t } = useTranslation("dispatch");
  const [isAsking, setAsking] = useState(false);
  const agree = () => {
    if (!isSeen) markSeen();
    setAsking(item.maybe_processed && !isAsking);
    if (!item.maybe_processed || isAsking) onAgree();
  };
  return (
    <>
      {isAsking && <span className="dispatch-note">{t("earlier.ask")}</span>}
      {isAsking && <button type="button" className="dispatch-btn" onClick={() => setAsking(false)}>{t("card.cancel")}</button>}
      <button type="button" className="dispatch-btn dispatch-btn-primary" data-guard={guardKey(isAsking ? "confirm" : item.maybe_processed ? "ask" : "agree", item)}
        disabled={(!isSeen && !item.maybe_processed) || !canLaunch(item)} onClick={agree}>
        {t(isAsking ? "earlier.confirm" : "card.agree")}
      </button>
    </>
  );
}

function InboxCard({ item }: { item: LaunchItem }) {
  const { i18n } = useTranslation("dispatch");
  const status = useAttemptStatus(item);
  const [isOutdated, report] = useOutdatedNotice();
  const [isSeen, markSeen] = useSeenVersion(item);
  return (
    <Card
      key={`${i18n.language}:${item.fingerprint}`} item={item} status={status} tone="inbox" isOutdated={isOutdated}
      isRenewed={!isSeen} onSeen={item.maybe_processed ? undefined : markSeen}
      actions={isOffered(item)
        ? <InboxActions item={item} isSeen={isSeen} markSeen={markSeen} onAgree={() => report(launchItems([item]))} /> : undefined}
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

interface Draft { item: LaunchItem; lang: DispatchLang; bootId: string }

function DraftCard({ draft, onClose, onRetry }: { draft: Draft; onClose: () => void; onRetry: () => void }) {
  const { t } = useTranslation("dispatch");
  const { item, lang } = draft;
  const status = useAttemptStatus(item);
  const [isOutdated, report] = useOutdatedNotice();
  const result = typeof status === "object" ? status : null;
  const isCreated = result?.outcome === "created";
  const isLost = result !== null && !isCreated && !isOffered(item);      // 可能開過，不能再按：說明留到使用者說知道了
  const canRetry = result !== null && isOffered(item);      // 沒開成、可以再來：要拿一份新的草稿重新確認
  useEffect(() => {
    if (isCreated) onClose();                                // 分頁會自己掛上、切過去
    else if (canRetry) onRetry();                            // 原因留在 store，由外面說
  });
  const isWaiting = status === "sending" || status === "unknown";
  return (
    <div className="dispatch-draft">
      <TrustNote />
      <Card
        item={item} status={status} tone="manual" isOutdated={isOutdated}
        actions={
          <>
            {!isWaiting && (
              <button type="button" className="dispatch-btn" onClick={() => {
                if (isLost) dismissResult(cardKey(item));
                onClose();
              }}>{t(isLost ? "new.dismiss" : "card.cancel")}</button>
            )}
            {isOffered(item) && (
              <button type="button" className="dispatch-btn dispatch-btn-primary" data-guard={guardKey("start", item)} disabled={!canLaunch(item, lang)}
                onClick={() => report(launchItems([item], lang))}>{t("new.confirm")}</button>
            )}
          </>
        }
      />
    </div>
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

export function NewDispatcherButton() {
  const { t, i18n } = useTranslation("dispatch");
  const isPending = useDispatchStore((s) => isManualPending(s.attempts));
  const hasDispatcher = useAppStore((s) => readDispatcherProject(s.config) !== "");
  const bootId = useDispatchStore((s) => s.data?.boot_id);
  const [phase, setPhase] = useState<"closed" | "loading" | "failed" | "busy" | Draft>("closed");
  const asked = useRef(0);                                   // 只認最後一次問的

  const close = () => {
    asked.current += 1;
    setPhase("closed");
  };
  const open = () => {
    const { port } = useAppStore.getState();
    const { data, canAct } = useDispatchStore.getState();
    if (port === null || data === null || !canAct()) {
      setPhase("failed");
      return;
    }
    const mine = (asked.current += 1);
    const lang = currentLang();
    setPhase("loading");
    fetchManualDraft(port, lang)
      .then(({ boot_id, item }) => {
        if (mine !== asked.current) return;
        // 草稿的請求不帶啟動編號，要自己核對：別次啟動的不能用
        const isOurs = boot_id === useDispatchStore.getState().data?.boot_id;
        setPhase(isOurs ? { item, lang, bootId: boot_id } : "failed");
      })
      .catch((e) => { if (mine === asked.current) setPhase(e?.code === "busy" ? "busy" : "failed"); });
  };

  const draft = typeof phase === "object" ? phase : null;
  // 換了語言或背景服務換過：看到的不是會送出的那一份了
  const isInvalid = draft !== null && (draft.lang !== currentLang() || (bootId !== undefined && draft.bootId !== bootId));
  useEffect(() => { if (isInvalid) close(); }, [isInvalid, i18n.language]);

  if (!hasDispatcher) return null;
  return (
    <>
      <button type="button" className="dispatch-btn dispatch-new" aria-expanded={phase !== "closed"}
        disabled={phase === "loading" || isPending || !useDispatchStore.getState().canAct()}
        onClick={() => (phase === "closed" || draft === null ? open() : close())}>{t("new.button")}</button>
      {phase === "loading" && <p className="dispatch-note dispatch-draft">{t("loading")}</p>}
      {(phase === "failed" || phase === "busy") && <p className="dispatch-warn dispatch-draft" role="status">{t(`new.${phase}`)}</p>}
      <EarlierDrafts shownKey={draft !== null && !isInvalid ? cardKey(draft.item) : null} />
      {draft !== null && !isInvalid && (
        <DraftCard key={cardKey(draft.item)} draft={draft} onClose={close} onRetry={open} />
      )}
    </>
  );
}
