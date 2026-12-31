// 調度面板的外殼：標題、收件匣、每一輪一個內層分頁、「等你」與「進行中」兩欄。
// 這裡只讀輪詢放進 store 的內容，自己不打任何請求；開工的卡片在 DispatchLaunch.tsx，工作清單在 DispatchWork.tsx。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { DispatchState, LaunchItem, ReadStatus, RunView } from "../lib/dispatchApi";
import { readDispatcherProject } from "../lib/appConfigGuard";
import { useSteadyButtons } from "../lib/useSteadyButtons";
import { useAppStore } from "../store/useAppStore";
import { MAX_OPERABLE_AGE_MS, READ_FAILED_AFTER, useDispatchStore } from "../store/useDispatchStore";
import { HeadNote, InboxCards, NewDispatcherButton, ProposalCards } from "./DispatchLaunch";
import { DispatchWork } from "./DispatchWork";
import { DispatcherName } from "./DispatcherName";
import { KeptInput } from "./ManualInput";
import "./Dispatch.css";

/** 本地結束的那幾輪，回來的內容可能還說它在進行，一樣當已結束。 */
const isEnded = (run: RunView, localEnded: string[]) => !run.active || localEnded.includes(run.run_id);

const countPending = (items: LaunchItem[]) =>
  items.filter((i) => i.state === "pending" && i.blocked === null && !i.maybe_processed).length;

const runPending = (run: RunView, localEnded: string[]) =>
  isEnded(run, localEnded) ? 0 : countPending(run.proposals.items);

/** 側欄上的數字：收件匣加上還沒結束的每一輪。刻意不看連線狀態，一次輪詢失敗數字不該消失。 */
export function dispatchPendingTotal(data: DispatchState | null, localEnded: string[]): number {
  if (!data?.enabled) return 0;
  return data.runs.reduce((sum, run) => sum + runPending(run, localEnded), countPending(data.inbox.items));
}

/** 每秒重畫一次。內容放久了變成太舊，store 不會變，沒有它提示不會出現，「幾秒前」也會凍住。 */
function useTicking(isOn: boolean): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!isOn) return;
    const id = window.setInterval(() => setTick((n) => n + 1), 1000);
    return () => window.clearInterval(id);
  }, [isOn]);
}

type T = (key: string, vars?: Record<string, string | number>) => string;

function ageText(t: T, age: number): string {
  const seconds = Math.floor(age / 1000);
  if (seconds < 60) return t("age.seconds", { n: seconds });
  if (seconds < 3600) return t("age.minutes", { n: Math.floor(seconds / 60) });
  return t("age.hours", { n: Math.floor(seconds / 3600) });
}

function Section({ title, count, children }: { title: string; count?: ReactNode; children: ReactNode }) {
  return (
    <section className="dispatch-sec" aria-label={title}>
      <h2>
        {title}
        {count !== undefined && <span className="dispatch-n">{count}</span>}
      </h2>
      {children}
    </section>
  );
}

/** 一個請求資料夾的讀取狀態。「讀不出來」與「還沒有」是兩句話。 */
function FolderNotes({ folder, kind }: {
  folder: { status: ReadStatus; truncated: boolean; skipped: number; items: LaunchItem[] };
  kind: "inbox" | "waiting";
}) {
  const { t } = useTranslation("dispatch");
  return (
    <>
      {folder.status === "unreadable" ? <p className="dispatch-warn">{t(`${kind}.unreadable`)}</p>
        : folder.items.length === 0 && !folder.truncated && <p className="dispatch-note">{t(`${kind}.empty`)}</p>}
      {folder.skipped > 0 && <p className="dispatch-note">{t("skipped", { n: folder.skipped })}</p>}
      {folder.truncated && <p className="dispatch-note">{t("truncated")}</p>}
    </>
  );
}

/** 讀不出來時不報件數：寫 0 會讓人以為沒有東西。 */
const folderCount = (status: ReadStatus, n: number) => (status === "unreadable" ? undefined : n);

function Runs({ data }: { data: DispatchState }) {
  const { t } = useTranslation("dispatch");
  const localEnded = useDispatchStore((s) => s.localEnded);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // 進行中在前、已結束在後；同一組內照原本的順序
  const runs = [...data.runs].sort((a, b) => Number(isEnded(a, localEnded)) - Number(isEnded(b, localEnded)));
  const selected = runs.find((r) => r.run_id === selectedId) ?? runs[0];
  const shownId = selected?.run_id;

  // 沒點過時顯示的那一個也記下來，之後排序變了才不會自己跳走
  useEffect(() => {
    if (shownId !== undefined) setSelectedId(shownId);
  }, [shownId]);

  const max = data.limits.per_run;
  return (
    <>
      <div className="dispatch-runs">
        {runs.map((run) => {
          const pending = runPending(run, localEnded);
          return (
            <button
              key={run.run_id}
              type="button"
              className="dispatch-run"
              aria-pressed={run.run_id === shownId}
              onClick={() => setSelectedId(run.run_id)}
            >
              <DispatcherName runId={run.run_id} name={run.dispatcher.title} layout="stack" />
              <span className="dispatch-run-meta">{t("run.working", { n: run.workers.length, max })}</span>
              {isEnded(run, localEnded) && <span className="dispatch-run-meta">{t("run.ended")}</span>}
              {pending > 0 && <span className="dispatch-badge">{t("run.pending", { n: pending })}</span>}
            </button>
          );
        })}
        <NewDispatcherButton />
      </div>
      {selected === undefined ? <p className="dispatch-note">{t("run.none")}</p> : <div className="dispatch-cols">
        <Section
          title={t("waiting.title")}
          count={folderCount(selected.proposals.status, runPending(selected, localEnded))}
        >
          <FolderNotes folder={selected.proposals} kind="waiting" />
          <ProposalCards key={selected.run_id} run={selected} />
        </Section>
        <Section title={t("working.title")} count={`${selected.workers.length}/${max}`}>
          <DispatchWork key={selected.run_id} run={selected} isEnded={isEnded(selected, localEnded)} />
        </Section>
      </div>}
    </>
  );
}

export function Dispatch({ isActive }: { isActive: boolean }) {
  const { t } = useTranslation("dispatch");
  const data = useDispatchStore((s) => s.data);
  const isUnreadLink = useDispatchStore((s) => s.sent?.link !== s.link);
  const isEndUnsaved = useDispatchStore((s) => s.isEndUnsaved);
  const failures = useDispatchStore((s) => s.failures);
  const backendStatus = useAppStore((s) => s.backendStatus);
  const hasDispatcher = useAppStore((s) => readDispatcherProject(s.config) !== "");
  // sidecar 連不上時輪詢整個暫停、failures 不會增加，所以兩個都要看。一次失敗（suspect）不提示；
  // 重啟中內容已經清空，照「讀取中」顯示
  const age = useDispatchStore.getState().contentAge();
  // 沒啟用時問到一次就不再問，內容放久了不代表讀不到
  const isOutdated = data?.enabled === true
    && ((backendStatus === "up" && isUnreadLink) || age === null || age > MAX_OPERABLE_AGE_MS);
  const isStale = failures >= READ_FAILED_AFTER || backendStatus === "down" || isOutdated;
  useTicking(isActive && data !== null && (data.enabled || isStale));

  const page = useRef<HTMLDivElement>(null);
  useSteadyButtons(page, isActive);

  return (
    <div className="dispatch-panel" data-testid="dispatch-panel">
      {/* 在捲動區外面、不放任何可以按的東西：確認框的按鈕平常就蓋在這一列上，連按的第二下才不會按到別的 */}
      <header className="dispatch-head">
        <h1>{t("title")}</h1>
        <span className="dispatch-tag">{t("experimental")}</span>
        <HeadNote />
      </header>
      {/* 會打開確認框的按鈕都要在這裡面：捲出去的部分被裁掉，按不到上面去 */}
      <div ref={page} className="dispatch-root">
        <div className="dispatch-page">
          {isStale && (
            <p className="dispatch-warn">
              {data === null ? t("read_failed") : age === null ? t("stale_unknown") : t("stale", { age: ageText(t, age) })}
            </p>
          )}
          {isEndUnsaved && <p className="dispatch-warn">{t("end_unsaved")}</p>}
          {data === null ? (
            !isStale && <p className="dispatch-note">{t("loading")}</p>
          ) : (
            <>
              {!data.config_readable && <p className="dispatch-warn">{t("config_unreadable")}</p>}
              {!data.enabled ? <p className="dispatch-note">{t("disabled")}</p> : (
                <>
                  {/* 沒設定總調度專案時 sidecar 不讀收件匣，回的 absent 不代表沒有請求 */}
                  {(data.inbox.status !== "absent" || hasDispatcher) && (
                    <Section title={t("inbox.title")} count={folderCount(data.inbox.status, countPending(data.inbox.items))}>
                      <FolderNotes folder={data.inbox} kind="inbox" />
                      <InboxCards />
                    </Section>
                  )}
                  <Runs data={data} />
                </>
              )}
            </>
          )}
          {/* 開不了總調度的時候，寫過的第一句話放在這裡。只有這一個位置：原因換了，還是同一格 */}
          {(data === null || !data.enabled || !hasDispatcher) && <KeptInput />}
        </div>
      </div>
    </div>
  );
}
