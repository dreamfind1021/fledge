import type { DispatchState, LaunchItem } from "../lib/dispatchApi";

/** 一張提案。 */
export const proposalItem = (id: string, over: Partial<LaunchItem> = {}): LaunchItem => ({
  kind: "proposal", run_id: "r1", id, title: `標題 ${id}`, mtime: null, state: "pending", blocked: null, maybe_processed: false, fingerprint: `f-${id}`, result: null,
  snapshot: { project_path: "/p/app", account: "work", config_dir: "/c", ws: "w1", session_name: id, preamble: "前言", brief: "內容" }, ...over,
});
export const inboxItem = (id: string, over: Partial<LaunchItem> = {}) =>
  proposalItem(id, { kind: "inbox", run_id: "n1", snapshot: { ...proposalItem(id).snapshot!, ws: null }, ...over });

/** sidecar 會回的預覽：第一句話整理過，指紋跟著內容變。 */
export function manualItem(id: string, raw = "", over: Partial<LaunchItem> = {}): LaunchItem {
  const brief = /\S/.test(raw) ? raw.replace(/\r\n/g, "\n").replace(/@/g, "＠") : "";
  return proposalItem(id, { kind: "manual", run_id: `new-${id}`, title: "", fingerprint: `f-${id}-${brief}`,
    snapshot: { ...proposalItem(id).snapshot!, ws: null, brief }, ...over });
}

const folder = (items: LaunchItem[]) => ({ status: "ok" as const, truncated: false, skipped: 0, items });
export const dispatchState = (items: LaunchItem[], letters: LaunchItem[] = [], over: Partial<DispatchState> = {}): DispatchState => ({
  enabled: true, boot_id: "b1", config_readable: true, limits: { per_run: 3, total: 6 }, total_active: 0, inbox: folder(letters),
  runs: [{ run_id: "r1", active: true, ended_reason: null, proposals: folder(items), workers: [],
    dispatcher: { session_id: "d", alive: true, title: "", project_path: "/p/hub", account: "work" } }], ...over,
});
