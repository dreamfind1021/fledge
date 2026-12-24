// 調度狀態的輪詢，以及待送關閉的重送。掛在 App，跟面板開不開無關。
import { useEffect, useRef } from "react";
import i18n from "../i18n";
import { useAppStore } from "../store/useAppStore";
import { useDispatchStore, type PendingEnd } from "../store/useDispatchStore";
import { DispatchError, endDispatchRun, fetchDispatchState, readDispatcherProject } from "./dispatchApi";

export const POLL_INTERVAL_MS = 2000;

const pollListeners = new Set<() => void>();

/** 每一輪輪詢呼叫一次；回傳取消訂閱。只有在輪詢時才會通知：沒有東西要問、還沒啟動完、
 *  sidecar 連不上的時候都不會叫，不能拿來當一般的計時器。 */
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

/** 就算這個 sidecar 已經回過，還要不要繼續問。 */
function hasWork(): boolean {
  const { data, pendingEnds } = useDispatchStore.getState();
  return data?.enabled === true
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
  // 成功回過的那一次連線。剛連上一定要問到成功：設定不見了、但還有活著的工作時才找得回來
  const answered = useRef<string | null>(null);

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
      const asked = useDispatchStore.getState().pendingEnds;
      fetchDispatchState(port, i18n.language === "zh-TW" ? "zh-TW" : "en")
        .then((state) => {
          if (isStale()) return;
          answered.current = generation;      // 先記：套用內容時的通知會重新判斷要不要繼續問
          useDispatchStore.getState().applyState(epoch, state, asked);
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
          if (r.ended === true && r.run_id === entry.run_id && r.boot_id === entry.boot_id) confirm();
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
      askState();
    };

    // 沒用這個功能的人，問到一次之後就沒有計時器，直到有東西要問
    let timers: { first: number; every: number } | null = null;
    const stop = () => {
      if (timers === null) return;
      window.clearTimeout(timers.first);
      window.clearInterval(timers.every);
      timers = null;
    };
    const update = () => {
      const isNeeded = useAppStore.getState().startup === "ready"      // 啟動畫面還在換 sidecar，先不問
        && (answered.current !== generation || hasWork());
      if (!isNeeded) stop();
      // 第一次也用計時器，等手上的事做完才問：啟動完成後緊接著還有一次重設，馬上問會白問一次
      else if (timers === null) {
        timers = { first: window.setTimeout(tick, 0), every: window.setInterval(tick, POLL_INTERVAL_MS) };
      }
    };
    const unsubscribes = [useAppStore.subscribe(update), useDispatchStore.subscribe(update)];
    update();
    return () => {
      unsubscribes.forEach((off) => off());
      stop();
    };
  }, [port, backendStatus, epoch]);
}
