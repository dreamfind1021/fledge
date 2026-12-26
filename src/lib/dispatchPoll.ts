// 調度狀態的輪詢，以及待送關閉的重送。掛在 App，跟面板開不開無關。
import { useEffect, useRef } from "react";
import i18n from "../i18n";
import { useAppStore } from "../store/useAppStore";
import { isBootGone, now, useDispatchStore, type PendingEnd } from "../store/useDispatchStore";
import { DispatchError, endDispatchRun, fetchDispatchState, readDispatcherProject, type DispatchLang } from "./dispatchApi";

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

/** 連線狀態或 port 一變就呼叫，不等畫面更新：很快切走又切回來時，畫面可能一次都沒有重畫。 */
export function notifyConnectionChanged(isPortChanged: boolean): void {
  useDispatchStore.setState((s) => ({ link: s.link + 1, portChanges: s.portChanges + (isPortChanged ? 1 : 0) }));
}

/** 目前介面的語言，換成 sidecar 認得的。 */
export const currentLang = (): DispatchLang => (i18n.language === "zh-TW" ? "zh-TW" : "en");

let readsStarted = 0;
let readNow: (() => void) | null = null;

/** 到目前為止送出過幾次讀取。之後才送出的 `Sent.seq` 一定比它大。 */
export const countReads = () => readsStarted;

/** 要一份從現在才送出的狀態，不等下一輪。已經有一次在路上就等它做完再問。沒在輪詢時不做事，恢復後本來就會重讀。 */
export function readAgain(): void {
  readNow?.();
}

/** 就算這個 sidecar 已經回過，還要不要繼續問。 */
function hasWork(): boolean {
  const { data, pendingEnds, attempts, arrivals } = useDispatchStore.getState();
  return data?.enabled === true
    || pendingEnds.length > 0
    || Object.keys(attempts).length > 0      // 有開工還沒問到結果
    || arrivals.length > 0                   // 開好了，還沒讀到它
    || readDispatcherProject(useAppStore.getState().config) !== "";
}

export function useDispatchPoller(): void {
  const port = useAppStore((s) => s.port);
  const backendStatus = useAppStore((s) => s.backendStatus);
  const epoch = useDispatchStore((s) => s.epoch);   // 重設後立刻重問
  const link = useDispatchStore((s) => s.link);
  const stateInFlight = useRef<number | null>(null);      // 屬於哪一段連線：換了之後，舊的不擋新的
  const endsInFlight = useRef(new Set<string>());
  // 成功回過的那一次連線。剛連上一定要問到成功：設定不見了、但還有活著的工作時才找得回來
  const answered = useRef<string | null>(null);

  // 在掛載時登記、不在模組頂層：分頁的 store 之後會匯入這個模組，頂層碰 store 會遇到循環匯入
  useEffect(() => {
    setDispatcherClosedHandler((runId) => useDispatchStore.getState().endRunLocally(runId));
  }, []);

  useEffect(() => {
    if (port === null || backendStatus !== "up") return;
    const generation = `${epoch}:${useDispatchStore.getState().portChanges}`;   // 換過 port，先前問到過的不算數
    const isStale = () => useDispatchStore.getState().link !== link;      // 換 port、斷線、重設都會加一

    let isAskedAgain = false;
    const askState = () => {
      if (stateInFlight.current === link) return;
      stateInFlight.current = link;
      isAskedAgain = false;
      readsStarted += 1;
      // 身分用這個 effect 的，不問 store：它可能剛換走
      const sent = { port, link, seq: readsStarted, lang: currentLang(), ...now() };
      const asked = useDispatchStore.getState().pendingEnds;
      fetchDispatchState(port, sent.lang)
        .then((state) => {
          // 舊連線的、太晚的都由 store 擋下
          if (useDispatchStore.getState().applyState(epoch, state, asked, sent)) answered.current = generation;
          update();      // 採用了才算問到過；沒採用就繼續問
        })
        .catch(() => {
          // 只記在 store：初次使用時還沒有東西可讀，不該跳提示打斷初始設定
          useDispatchStore.getState().recordFailure(epoch, link);
        })
        .finally(() => {
          if (stateInFlight.current === link) stateInFlight.current = null;
          if (isAskedAgain && !isDisposed && !isStale()) askState();
        });
    };
    const askSoon = () => {
      if (isStale()) return;
      isAskedAgain = stateInFlight.current === link;
      askState();
    };

    const sendEnd = (entry: PendingEnd) => {
      const bootId = entry.boot_id;
      if (bootId === null) return;   // 還不知道是哪一次啟動；讀到狀態時會補上或清掉
      // 這個 port 說過它不是那次啟動，再問也一樣。待送不在這裡移除：那次啟動可能還活在別的 port 上
      if (isBootGone(port, bootId)) return;
      // 結束要送到的是「哪個 port 的哪一次啟動」，和現在是哪一段連線無關：健康檢查抖一下不能重複送，也不能不認已經得到的答案
      const key = `${port}:${bootId}:${entry.run_id}`;
      if (endsInFlight.current.has(key)) return;
      endsInFlight.current.add(key);
      const confirm = () => useDispatchStore.getState().confirmEnd(entry);
      endDispatchRun(port, entry.run_id, bootId)
        .then((r) => {
          if (r.ended === true && r.run_id === entry.run_id && r.boot_id === bootId) confirm();
        })
        .catch((e) => {
          // 404＝sidecar 沒有這一輪了。其他的下一輪再送
          if (e instanceof DispatchError && e.status === 404) confirm();
          if (e instanceof DispatchError && e.code === "boot_changed") useDispatchStore.getState().bootIsGone(port, bootId);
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
      if (isStale()) return;      // 訂閱者可能剛換了連線
      useDispatchStore.getState().canAct();      // 順便記下「已經太舊」，之後時鐘調回來也不算新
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
    let isDisposed = false;
    const update = () => {
      if (isDisposed) return;      // 這一段已經收掉了才回來的回應，不能再開一個沒人收的計時器
      const isNeeded = useAppStore.getState().startup === "ready"      // 啟動畫面還在換 sidecar，先不問
        && (answered.current !== generation || hasWork());
      if (!isNeeded) stop();
      // 第一次也用計時器，等手上的事做完才問：啟動完成後緊接著還有一次重設，馬上問會白問一次
      else if (timers === null) {
        timers = { first: window.setTimeout(tick, 0), every: window.setInterval(tick, POLL_INTERVAL_MS) };
      }
    };
    const unsubscribes = [
      useAppStore.subscribe(update),
      useDispatchStore.subscribe(update),
      // 存不進去的不等下一輪，現在就送：早一點確認，重新載入時少一點機會遺失
      useDispatchStore.subscribe((now, before) => {
        if (now.isEndUnsaved && now.pendingEnds !== before.pendingEnds && !isStale()) now.pendingEnds.forEach(sendEnd);
      }),
    ];
    readNow = askSoon;
    update();
    return () => {
      isDisposed = true;
      if (readNow === askSoon) readNow = null;
      unsubscribes.forEach((off) => off());
      stop();
    };
  }, [port, backendStatus, epoch, link]);
}
