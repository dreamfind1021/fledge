// 開工的卡片：總調度的提案、收件匣的請求、使用者自己開的新的總調度。
// 使用者看到的就是會送出去的：每一格都來自伺服器那份快照，這裡不自己組。
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { fetchManualDraft, readDispatcherProject, type DispatchLang, type LaunchItem, type LaunchResult, type RunView } from "../lib/dispatchApi";
import {
  canLaunch, cardKey, isArriving, isOffered, launchItems, LAUNCH_BATCH_MAX, useAttemptStatus, type AttemptStatus,
} from "../lib/dispatchLaunch";
import { currentLang } from "../lib/dispatchPoll";
import { isDispatchMounted, useAppStore } from "../store/useAppStore";
import { useDispatchStore, type Sent } from "../store/useDispatchStore";

type Snapshot = NonNullable<LaunchItem["snapshot"]>;

/** 交接全文，純文字。捲得動的時候要看得出下面還有：藏在很多空行後面的內容不能沒看到。 */
function Brief({ text }: { text: string }) {
  const { t } = useTranslation("dispatch");
  const box = useRef<HTMLPreElement>(null);
  const [hasMore, setHasMore] = useState(false);
  const measure = () => {
    const el = box.current;
    if (el) setHasMore(el.scrollHeight - el.scrollTop - el.clientHeight > 1);
  };
  useLayoutEffect(measure);
  return (
    <div className="dispatch-brief">
      <p className="dispatch-brief-head">
        {t("card.brief", { chars: Array.from(text).length, lines: text.split("\n").length })}
      </p>
      <pre className="dispatch-text" ref={box} onScroll={measure} tabIndex={0} aria-label={t("card.brief_label")}>{text}</pre>
      {hasMore && <p className="dispatch-brief-more">{t("card.more_below")}</p>}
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
        <pre className="dispatch-text">{snapshot.preamble}</pre>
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

/** 已經建立的那個程序現在怎麼樣。 */
function createdKey(result: LaunchResult, sessions: Set<string>, tabs: Parameters<typeof isDispatchMounted>[0]): string {
  const sessionId = result.session_id ?? "";
  if (isArriving(sessionId)) return "status.arriving";
  if (isDispatchMounted(tabs, sessionId)) return "status.open";
  return sessions.has(sessionId) ? "status.unattached" : "status.exited";
}

function StatusLine({ item, status }: { item: LaunchItem; status: AttemptStatus }) {
  const { t } = useTranslation("dispatch");
  const codeText = useCodeText();
  const tabs = useAppStore((s) => s.tabs);
  const data = useDispatchStore((s) => s.data);
  useDispatchStore((s) => s.arrivals);
  const say = (text: string, isWarning = true) => (
    <p className={isWarning ? "dispatch-warn" : "dispatch-note"} role="status">{text}</p>);

  if (status === "sending" || status === "unknown") return say(t(`status.${status}`), status === "unknown");
  if (typeof status === "object" && status.outcome === "created") {
    const alive = new Set((data?.runs ?? []).flatMap((r) => [
      ...(r.dispatcher.alive ? [r.dispatcher.session_id] : []), ...r.workers.map((w) => w.session_id)]));
    return say(t(createdKey(status, alive, tabs)), false);
  }
  if (item.blocked !== null) return say(codeText(item.blocked, true));
  if (status === "none") return null;
  return say(status.outcome === "never_ran" ? t("status.never_ran") : codeText(status.code ?? "", false));
}

/** 按下時內容已經太舊：說一聲，讀到新的就收掉。 */
export function useOutdatedNotice(): [boolean, (sentCount: number) => void] {
  const sent = useDispatchStore((s) => s.sent);
  const [refusedAt, setRefusedAt] = useState<Sent | null | undefined>(undefined);
  return [refusedAt !== undefined && refusedAt === sent,
    (count) => setRefusedAt(count === 0 ? useDispatchStore.getState().sent : undefined)];
}

function waitedText(t: (key: string, vars?: Record<string, number>) => string, mtime: number | null): string | null {
  if (mtime === null) return null;
  const minutes = Math.floor((Date.now() / 1000 - mtime) / 60);
  if (minutes < 0) return null;
  if (minutes === 0) return t("card.waited_now");
  return minutes < 60 ? t("card.waited_minutes", { n: minutes }) : t("card.waited_hours", { n: Math.floor(minutes / 60) });
}

/** 一張卡片。內容太長時只有交接全文那一格會捲，按鈕一直看得到。 */
function Card({ item, status, tone, pick, actions, isOutdated }: {
  item: LaunchItem; status: AttemptStatus; tone: "proposal" | "inbox" | "manual";
  pick?: ReactNode; actions?: ReactNode; isOutdated?: boolean;
}) {
  const { t } = useTranslation("dispatch");
  const isDone = item.state === "created" || (typeof status === "object" && status.outcome === "created");
  const waited = waitedText(t, item.mtime);
  return (
    <article className={`dispatch-card dispatch-card-${tone}`} aria-label={item.title || t("card.untitled")}>
      <div className="dispatch-kind">
        <span>{t(`kind.${tone}`)}</span>
        <div className="dispatch-kind-foot">
          {!isDone && waited !== null && <span className="dispatch-waited">{waited}</span>}
          {pick}
        </div>
      </div>
      <div className="dispatch-card-body">
        {tone !== "manual" && <h3><bdi>{item.title || t("card.untitled")}</bdi></h3>}
        {!isDone && item.snapshot !== null && <Details snapshot={item.snapshot} />}
        <StatusLine item={item} status={status} />
        {isOutdated && <p className="dispatch-warn" role="status">{t("status.outdated")}</p>}
        {actions !== undefined && <div className="dispatch-actions">{actions}</div>}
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
  const isOpen = isOffered(item);
  return (
    <Card
      item={item} status={status} tone="proposal" isOutdated={isOutdated}
      pick={isOpen && (
        <label className="dispatch-pick">
          <input type="checkbox" checked={isPicked} disabled={!canLaunch(item) || (!isPicked && !canPickMore)} onChange={onPick} />
          {t("card.pick")}
        </label>
      )}
      actions={isOpen ? (
        <button type="button" className="dispatch-btn dispatch-btn-primary" disabled={!canLaunch(item)}
          onClick={() => report(launchItems([item]))}>{t("card.agree")}</button>
      ) : undefined}
    />
  );
}

export function ProposalCards({ run }: { run: RunView }) {
  const { t } = useTranslation("dispatch");
  useDispatchStore((s) => s.attempts);          // 送出之後就不能再勾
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
  if (items.length === 0) return null;
  const toggle = ({ id, fingerprint }: LaunchItem) => setPicked((now) => (now.some((p) => p.id === id)
    ? now.filter((p) => p.id !== id) : [...now, { id, fingerprint }].slice(0, LAUNCH_BATCH_MAX)));
  return (
    <>
      {items.some(isOffered) && <TrustNote />}
      {items.map((item) => (
        <ProposalCard key={item.id} item={item} isPicked={chosen.includes(item)}
          canPickMore={chosen.length < LAUNCH_BATCH_MAX} onPick={() => toggle(item)} />
      ))}
      {chosen.length > 0 && (
        <div className="dispatch-batch">
          <button type="button" className="dispatch-btn dispatch-btn-primary" disabled={!chosen.every((i) => canLaunch(i))}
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

// ---- 收件匣 ----

function InboxCard({ item }: { item: LaunchItem }) {
  const { t, i18n } = useTranslation("dispatch");
  const status = useAttemptStatus(item);
  const [isOutdated, report] = useOutdatedNotice();
  // 可能處理過的要多按一次。記的是哪一版、哪個語言：內容或語言變了就要重來
  const version = `${i18n.language}:${item.fingerprint}`;
  const [askedFor, setAskedFor] = useState<string | null>(null);
  const isAsking = item.maybe_processed && askedFor === version;
  const agree = () => {
    if (item.maybe_processed && !isAsking) {
      setAskedFor(version);
      return;
    }
    setAskedFor(null);
    report(launchItems([item]));
  };
  return (
    <Card
      item={item} status={status} tone="inbox" isOutdated={isOutdated}
      actions={isOffered(item) ? (
        <>
          {isAsking && <span className="dispatch-note">{t("earlier.ask")}</span>}
          {isAsking && <button type="button" className="dispatch-btn" onClick={() => setAskedFor(null)}>{t("card.cancel")}</button>}
          <button type="button" className="dispatch-btn dispatch-btn-primary" disabled={!canLaunch(item)} onClick={agree}>
            {t(isAsking ? "earlier.confirm" : "card.agree")}
          </button>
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
  if (items.length === 0) return null;
  return (
    <>
      {current.some(isOffered) && <TrustNote />}
      {current.map((item) => <InboxCard key={item.id} item={item} />)}
      {earlier.length > 0 && (
        <button type="button" className="dispatch-btn dispatch-earlier" aria-expanded={isExpanded}
          onClick={() => setExpanded((v) => !v)}>{t("earlier.title", { n: earlier.length })}</button>
      )}
      {earlier.length > 0 && isExpanded && (
        <>
          <p className="dispatch-note">{t("earlier.desc")}</p>
          {earlier.map((item) => <InboxCard key={item.id} item={item} />)}
        </>
      )}
    </>
  );
}

// ---- 新的總調度 ----

interface Draft { item: LaunchItem; lang: DispatchLang; bootId: string }

function DraftCard({ draft, notice, onClose, onRetry }: {
  draft: Draft; notice: LaunchResult | null; onClose: () => void; onRetry: (result: LaunchResult) => void;
}) {
  const { t } = useTranslation("dispatch");
  const codeText = useCodeText();
  const { item, lang } = draft;
  const status = useAttemptStatus(item);
  const [isOutdated, report] = useOutdatedNotice();
  const result = typeof status === "object" ? status : null;
  const isCreated = result?.outcome === "created";
  const canRetry = result !== null && isOffered(item);      // 沒開成、可以再來：要拿一份新的草稿重新確認
  useEffect(() => {
    if (isCreated) onClose();                                // 分頁會自己掛上、切過去
    else if (canRetry) onRetry(result);
  });
  const isWaiting = status === "sending" || status === "unknown";
  return (
    <div className="dispatch-draft">
      <TrustNote />
      {notice !== null && (
        <p className="dispatch-warn" role="status">
          {notice.outcome === "never_ran" ? t("status.never_ran") : codeText(notice.code ?? "", false)}
        </p>
      )}
      <Card
        item={item} status={status} tone="manual" isOutdated={isOutdated}
        actions={
          <>
            {!isWaiting && <button type="button" className="dispatch-btn" onClick={onClose}>{t("card.cancel")}</button>}
            {isOffered(item) && (
              <button type="button" className="dispatch-btn dispatch-btn-primary" disabled={!canLaunch(item, lang)}
                onClick={() => report(launchItems([item], lang))}>{t("new.confirm")}</button>
            )}
          </>
        }
      />
    </div>
  );
}

export function NewDispatcherButton() {
  const { t, i18n } = useTranslation("dispatch");
  const hasDispatcher = useAppStore((s) => readDispatcherProject(s.config) !== "");
  const bootId = useDispatchStore((s) => s.data?.boot_id);
  const [phase, setPhase] = useState<"closed" | "loading" | "failed" | "busy" | Draft>("closed");
  const [notice, setNotice] = useState<LaunchResult | null>(null);
  const asked = useRef(0);                                   // 只認最後一次問的

  const close = () => {
    asked.current += 1;
    setPhase("closed");
    setNotice(null);
  };
  const open = (from: LaunchResult | null) => {
    const { port } = useAppStore.getState();
    const { data, canAct } = useDispatchStore.getState();
    setNotice(from);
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
        setPhase(isOurs && item?.kind === "manual" ? { item, lang, bootId: boot_id } : "failed");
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
        disabled={phase === "loading" || !useDispatchStore.getState().canAct()}
        onClick={() => (phase === "closed" || draft === null ? open(null) : close())}>{t("new.button")}</button>
      {phase === "loading" && <p className="dispatch-note dispatch-draft">{t("loading")}</p>}
      {(phase === "failed" || phase === "busy") && <p className="dispatch-warn dispatch-draft" role="status">{t(`new.${phase}`)}</p>}
      {draft !== null && !isInvalid && (
        <DraftCard key={cardKey(draft.item)} draft={draft} notice={notice} onClose={close} onRetry={open} />
      )}
    </>
  );
}
