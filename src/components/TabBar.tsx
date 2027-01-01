import { X, SquareTerminal, ChartColumn, Brain, ListTodo, Lock, Workflow } from "lucide-react";
import { useTranslation } from "react-i18next";
import { SortableContext, horizontalListSortingStrategy, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useAppStore } from "../store/useAppStore";
import { accountColor } from "../lib/accountColor";
import { dispatcherRunId } from "../lib/liveTab";
import { tabDotState } from "../lib/tabDotState";
import { displayTabTitle } from "../lib/tabTitle";
import { DispatcherName, dispatcherNameText } from "./DispatcherName";
import "./TabBar.css";

function SortableTab({
  t,
  title,
  isActive,
  onSelect,
  onClose,
  tDash,
  tMem,
  tTasks,
  tDispatch,
  tSide,
  tVault,
}: {
  t: ReturnType<typeof useAppStore.getState>["tabs"][number];
  title: string;
  isActive: boolean;
  onSelect: () => void;
  onClose: () => void;
  tDash: (k: string) => string;
  tMem: (k: string) => string;
  tTasks: (k: string) => string;
  tDispatch: (k: string, vars?: Record<string, string>) => string;
  tSide: (k: string) => string;
  tVault: (k: string) => string;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: t.id,
    data: { type: "tab" },
  });
  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  };
  const runId = dispatcherRunId(t);
  return (
    <div
      ref={setNodeRef}
      style={style}
      {...attributes}
      {...listeners}
      onClick={onSelect}
      className={`tabbar-tab${isActive ? " is-active" : ""}${runId === null ? "" : " is-dispatcher"}`}
      title={runId === null ? undefined : dispatcherNameText(tDispatch, runId, "", "line")}
    >
      {t.kind === "terminal" ? (
        <span className="tabbar-term-ico" aria-label={tSide("tabBar.terminal")}><SquareTerminal size={13} strokeWidth={1.75} /></span>
      ) : t.kind === "dashboard" ? (
        <span className="tabbar-term-ico" aria-label={tDash("tabTitle")}><ChartColumn size={13} strokeWidth={1.75} /></span>
      ) : t.kind === "memory" ? (
        <span className="tabbar-term-ico" aria-label={tMem("tabTitle")}><Brain size={13} strokeWidth={1.75} /></span>
      ) : t.kind === "tasks" ? (
        <span className="tabbar-term-ico" aria-label={tTasks("tabTitle")}><ListTodo size={13} strokeWidth={1.75} /></span>
      ) : t.kind === "dispatch" ? (
        <span className="tabbar-term-ico" aria-label={tDispatch("tabTitle")}><Workflow size={13} strokeWidth={1.75} /></span>
      ) : (
        <span className={`tab-dot is-${tabDotState(t)}`} />
      )}
      <span className="tabbar-tab-title">
        {t.kind === "dashboard" ? tDash("tabTitle") : t.kind === "memory" ? tMem("tabTitle") : t.kind === "tasks" ? tTasks("tabTitle") : t.kind === "dispatch" ? tDispatch("tabTitle") : runId === null ? title : <DispatcherName runId={runId} name={title} layout="line" />}
      </span>
      {t.vault && (
        <span className="tabbar-vault-mark" aria-label={tVault("tab.mark")}><Lock size={12} strokeWidth={1.75} /></span>
      )}
      {/* Pi 分頁：帳號照帶在 store 裡（§5.8）但畫面上不露出，改顯示 Pi chip（Pi spec §6.2 #17） */}
      {t.kind === "claude" && t.agent === "pi" ? (
        <span className="tabbar-chip is-pi">Pi</span>
      ) : t.account && (
        <span className="tabbar-chip" style={{ background: accountColor(t.account) }}>{t.account}</span>
      )}
      <button
        className="tabbar-close"
        aria-label={tSide("tabBar.close")}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
      >
        <X size={14} strokeWidth={1.75} />
      </button>
    </div>
  );
}

export function TabBar() {
  const { t: tDash } = useTranslation("dashboard");
  const { t: tMem } = useTranslation("memory");
  const { t: tTasks } = useTranslation("tasks");
  const { t: tDispatch } = useTranslation("dispatch");
  const { t: tSide } = useTranslation("sidebar");
  const { t: tVault } = useTranslation("vault");
  const tabs = useAppStore((s) => s.tabs);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const setActive = useAppStore((s) => s.setActive);
  const requestCloseTab = useAppStore((s) => s.requestCloseTab);

  return (
    <div className="tabbar">
      <SortableContext items={tabs.map((t) => t.id)} strategy={horizontalListSortingStrategy}>
        {tabs.map((t) => (
          <SortableTab
            key={t.id}
            t={t}
            title={displayTabTitle(tabs, t, (workspace) => tVault("tab.title", { workspace }))}
            isActive={t.id === activeTabId}
            onSelect={() => setActive(t.id)}
            onClose={() => requestCloseTab(t.id)}
            tDash={tDash}
            tMem={tMem}
            tTasks={tTasks}
            tDispatch={tDispatch}
            tSide={tSide}
            tVault={tVault}
          />
        ))}
      </SortableContext>
    </div>
  );
}
