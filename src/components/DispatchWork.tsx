// 進行中的工作清單：總調度一列、每個工作一列。可以切到分頁、把沒掛上的掛上、關閉。
import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { AttentionView, RunView, WorkerView } from "../lib/dispatchApi";
import { attachDispatcher, attachWorker, closeFromList, goTo, isClosing } from "../lib/dispatchWork";
import { isDispatchMounted, useAppStore } from "../store/useAppStore";
import { elapsed, READ_FAILED_AFTER, useDispatchStore, type Closing, type Sent } from "../store/useDispatchStore";
import { DispatcherName, dispatcherNameText } from "./DispatcherName";
import { useOutdatedNotice } from "./DispatchLaunch";

const CLOSING_TEXT = {
  sending: "closing", closed: "closing", unknown: "checking", unsure: "unsure", failed: "failed",
} as const satisfies Record<Closing["phase"], string>;

const ATTENTION_VALUES: readonly unknown[] = ["waiting", "not_listed", "unknown", "none"] satisfies AttentionView["value"][];

/** 看得懂的觀測。看不懂的只當成不知道，不為了一句提示丟掉整份狀態。 */
const isUsableAttention = (view: AttentionView | null | undefined): view is AttentionView & { age_ms: number } =>
  ATTENTION_VALUES.includes(view?.value) && Number.isFinite(view!.age_ms) && view!.age_ms! >= 0;

/** 觀測超過這麼久就不算數。和「內容超過 6 秒不能操作」是兩回事。 */
const ATTENTION_MAX_AGE_MS = 10_000;

/** 分頁是不是停著等使用者。觀測太舊、連不上、換過連線都說不知道，包括原本沒有要說的。連線狀態一變 `link` 就會變。
 *  畫面每秒重畫一次，放久了自己會變。 */
export function attentionOf(view: AttentionView | undefined, sent: Sent | null): AttentionView["value"] {
  const { link, failures } = useDispatchStore.getState();
  if (sent === null || sent.link !== link || failures >= READ_FAILED_AFTER) return "unknown";
  return isUsableAttention(view) && view.age_ms + elapsed(sent) <= ATTENTION_MAX_AGE_MS ? view.value : "unknown";
}

/** 要說的那一句；沒有就是 null。 */
function useAttentionText(view: AttentionView | undefined): string | null {
  const { t } = useTranslation("dispatch");
  const sent = useDispatchStore((s) => s.sent);
  useDispatchStore((s) => s.failures);
  useDispatchStore((s) => s.link);
  const value = attentionOf(view, sent);
  return value === "none" ? null : t(`work.attn_${value}`);
}

function Row({ title, heading, path, account, ws, notes, warning, isOutdated, actions }: {
  title: string;
  /** 標題不只是一段文字時怎麼畫；沒給就照 `title`。 */
  heading?: ReactNode;
  path: string; account: string; ws?: string; notes: string[]; warning?: string | null;
  isOutdated: boolean; actions: ReactNode;
}) {
  const { t } = useTranslation("dispatch");
  return (
    <article className="dispatch-work" aria-label={title}>
      <h3>{heading ?? <bdi>{title}</bdi>}</h3>
      <p className="dispatch-work-meta">
        <bdi>{path}</bdi><bdi>{account}</bdi>{ws !== undefined && <span>{ws}</span>}
      </p>
      {notes.map((note) => <p key={note} className="dispatch-note">{note}</p>)}
      {warning && <p className="dispatch-warn" role="status">{warning}</p>}
      {isOutdated && <p className="dispatch-warn" role="status">{t("status.outdated")}</p>}
      <div className="dispatch-actions">{actions}</div>
    </article>
  );
}

function DispatcherRow({ run, isEnded }: { run: RunView; isEnded: boolean }) {
  const { t } = useTranslation("dispatch");
  const isMounted = useAppStore((s) => isDispatchMounted(s.tabs, run.dispatcher.session_id));
  const isEnding = useDispatchStore((s) => s.pendingEnds.some((e) => e.run_id === run.run_id));
  const { canAct, isRunOperable, endRunLocally } = useDispatchStore.getState();
  const [isOutdated, report] = useOutdatedNotice();
  const attention = useAttentionText(run.dispatcher.attention);
  const { alive, session_id: sessionId, project_path: path, account, title: name } = run.dispatcher;
  if (isEnded && !alive) return null;

  // 結束了就不能再掛回去用，只能把還在跑的程式關掉
  const actions = isEnded ? (
    <button type="button" className="dispatch-btn" disabled={isEnding || !canAct()}
      onClick={() => {
        const canSend = useDispatchStore.getState().canAct();
        if (canSend) endRunLocally(run.run_id);
        report(Number(canSend));
      }}>{t("work.close_again")}</button>
  ) : isMounted ? (
    <button type="button" className="dispatch-btn" onClick={() => goTo(sessionId)}>{t("work.goto")}</button>
  ) : alive && (
    <button type="button" className="dispatch-btn" disabled={!isRunOperable(run.run_id)}
      onClick={() => report(Number(attachDispatcher(run.run_id)))}>{t("work.attach")}</button>
  );
  const note = isEnded ? (isEnding ? "closing" : "lingering") : !alive ? "exited" : isMounted ? null : "unattached";
  return (
    <Row title={dispatcherNameText(t, run.run_id, name, "stack")} heading={<DispatcherName runId={run.run_id} name={name} layout="stack" />} path={path} account={account} isOutdated={isOutdated}
      notes={[...(note === null ? [] : [t(`work.${note}`)]), ...(isEnded || !alive || attention === null ? [] : [attention])]} actions={actions} />
  );
}

function WorkerRow({ worker, isRunEnded }: { worker: WorkerView; isRunEnded: boolean }) {
  const { t } = useTranslation("dispatch");
  const isMounted = useAppStore((s) => isDispatchMounted(s.tabs, worker.session_id));
  const closing = useDispatchStore((s) => s.closings[worker.session_id]);
  const canAct = useDispatchStore.getState().canAct();
  const [isAsking, setAsking] = useState(false);
  const [isOutdated, report] = useOutdatedNotice();
  const isBusy = isClosing(closing);
  const attention = useAttentionText(worker.attention);
  const notes = [
    ...(isRunEnded ? [t("work.run_ended")] : []),
    ...(isMounted || isBusy ? [] : [t("work.unattached")]),
    ...(isBusy || attention === null ? [] : [attention]),
    ...(isBusy ? [t(`work.${CLOSING_TEXT[closing.phase]}`)] : []),
    ...(isAsking && !isBusy ? [t("work.close_ask")] : []),
  ];
  return (
    <Row
      title={worker.title} path={worker.project_path} account={worker.account} ws={worker.ws} isOutdated={isOutdated}
      notes={notes} warning={closing && !isBusy ? t(`work.${CLOSING_TEXT[closing.phase]}`) : null}
      actions={isAsking && !isBusy ? (
        <>
          <button type="button" className="dispatch-btn" onClick={() => setAsking(false)}>{t("card.cancel")}</button>
          <button type="button" className="dispatch-btn" disabled={!canAct}
            onClick={() => {
              const isSent = closeFromList(worker.session_id);
              report(Number(isSent));
              if (isSent) setAsking(false);
            }}>{t("work.close_confirm")}</button>
        </>
      ) : (
        <>
          {isMounted ? (
            <button type="button" className="dispatch-btn" onClick={() => goTo(worker.session_id)}>{t("work.goto")}</button>
          ) : !isBusy && (
            <button type="button" className="dispatch-btn" disabled={!canAct}
              onClick={() => report(Number(attachWorker(worker.session_id)))}>{t("work.attach")}</button>
          )}
          {!isBusy && (
            <button type="button" className="dispatch-btn" disabled={!canAct}
              onClick={() => setAsking(true)}>{t("work.close")}</button>
          )}
        </>
      )}
    />
  );
}

export function DispatchWork({ run, isEnded }: { run: RunView; isEnded: boolean }) {
  const { t } = useTranslation("dispatch");
  return (
    <>
      <DispatcherRow run={run} isEnded={isEnded} />
      {run.workers.length === 0 && <p className="dispatch-note">{t("working.empty")}</p>}
      {run.workers.map((worker) => <WorkerRow key={worker.session_id} worker={worker} isRunEnded={isEnded} />)}
    </>
  );
}
