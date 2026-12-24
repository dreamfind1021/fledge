// 調度狀態的輪詢，以及待送關閉的重送。掛在 App，跟面板開不開無關。
import { useEffect, useRef } from "react";
import i18n from "../i18n";
import { useAppStore } from "../store/useAppStore";
import { useDispatchStore, type PendingEnd } from "../store/useDispatchStore";
import { DispatchError, endDispatchRun, fetchDispatchState, readDispatcherProject } from "./dispatchApi";

export const POLL_INTERVAL_MS = 2000;

const pollListeners = new Set<() => void>();

/** 每一輪呼叫一次（sidecar 連得上時）；回傳取消訂閱。 */
export function onPoll(fn: () => void): () => void {
  pollListeners.add(fn);
  return () => {
    pollListeners.delete(fn);
  };
}

// 分頁那邊要通知「總調度關了」，經過這裡轉手，兩個 store 不必互相匯入
let dispatcherClosedHandler: ((runId: string) => void) | null = null;

export function setDispatcherClosedHandler(fn: (runId: string) => void): void {
  dispatcherClosedHandler = fn;
}

export function notifyDispatcherClosed(runId: string): void {
  dispatcherClosedHandler?.(runId);
}

/** 要不要繼續問。沒用這個功能的人，拿到一次回應後就不再打擾 sidecar。 */
function shouldPoll(): boolean {
  const { data, pendingEnds } = useDispatchStore.getState();
  return data === null
    || data.enabled
    || pendingEnds.length > 0
    || readDispatcherProject(useAppStore.getState().config) !== "";
}

export function useDispatchPoller(): void {
  const port = useAppStore((s) => s.port);
  const backendStatus = useAppStore((s) => s.backendStatus);
  const epoch = useDispatchStore((s) => s.epoch);   // 重設後立刻重問
  // 進行中的請求以「哪個 epoch、哪個 port」記：換了之後，舊的不擋新的
  const stateInFlight = useRef<string | null>(null);
  const endsInFlight = useRef(new Set<string>());
  const askedPort = useRef<number | null>(null);

  // 在掛載時登記、不在模組頂層：分頁的 store 之後會匯入這個模組，頂層碰 store 會遇到循環匯入
  useEffect(() => {
    setDispatcherClosedHandler((runId) => useDispatchStore.getState().endRunLocally(runId));
  }, []);

  useEffect(() => {
    if (port === null || backendStatus !== "up") return;
    const generation = `${epoch}:${port}`;
    const isStale = () =>
      useDispatchStore.getState().epoch !== epoch || useAppStore.getState().port !== port;

    const askState = () => {
      if (stateInFlight.current === generation) return;
      stateInFlight.current = generation;
      askedPort.current = port;
      const asked = useDispatchStore.getState().pendingEnds;
      fetchDispatchState(port, i18n.language === "zh-TW" ? "zh-TW" : "en")
        .then((state) => {
          if (!isStale()) useDispatchStore.getState().applyState(epoch, state, asked);
        })
        .catch(() => {
          // 只記在 store：初次使用時還沒有東西可讀，不該跳提示打斷初始設定
          if (!isStale()) useDispatchStore.getState().recordFailure(epoch);
        })
        .finally(() => {
          if (stateInFlight.current === generation) stateInFlight.current = null;
        });
    };

    const sendEnd = (entry: PendingEnd) => {
      if (entry.boot_id === null) return;   // 還不知道是哪一次啟動；讀到狀態時會補上或清掉
      const key = `${generation}:${entry.run_id}`;
      if (endsInFlight.current.has(key)) return;
      endsInFlight.current.add(key);
      const confirm = () => {
        if (!isStale()) useDispatchStore.getState().confirmEnd(entry);
      };
      endDispatchRun(port, entry.run_id, entry.boot_id)
        .then((r) => {
          if (r.ended === true) confirm();
        })
        .catch((e) => {
          // 404＝sidecar 沒有這一輪了。其他的下一輪再送
          if (e instanceof DispatchError && e.status === 404) confirm();
        })
        .finally(() => endsInFlight.current.delete(key));
    };

    const tick = () => {
      // 狀態剛切走、這個 effect 還沒清掉的空檔
      if (useAppStore.getState().backendStatus !== "up" || isStale()) return;
      pollListeners.forEach((fn) => {
        try {
          fn();
        } catch (e) {
          console.error("調度輪詢的訂閱者出錯", e);
        }
      });
      useDispatchStore.getState().pendingEnds.forEach(sendEnd);
      // 剛拿到的 port 一定先問一次：設定不見了、但還有活著的工作時才找得回來
      if (askedPort.current !== port || shouldPoll()) askState();
    };

    tick();
    const id = window.setInterval(tick, POLL_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [port, backendStatus, epoch]);
}
