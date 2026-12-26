import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import "./Terminal.css"; // 排在 xterm.css 之後：composition-view 覆寫同特異度、後者勝
import { WebglAddon } from "@xterm/addon-webgl";
import { resizeSession, wsUrl } from "../lib/sidecar";
import { DispatchError, redrawSession, resizeDispatchSession } from "../lib/dispatchApi";
import { useAppStore } from "../store/useAppStore";
import { elapsed, useDispatchStore, type Moment } from "../store/useDispatchStore";
import { shouldReconnect, nextDelay, MAX_RECONNECT_ATTEMPTS } from "../lib/wsReconnect";
import { recordActivity, recordProgramStatus, releaseProgramStatus, clearActivity } from "../lib/activityTracker";
import { parseProgramStatus } from "../lib/programStatus";
import { applyTermFontSize, createImeGhost, followTheme, readTermMinContrast, readTermTheme } from "../styles/term-theme";
import { getTermFontSize, onTermFontSizeChange, TERM_FONT_SIZE_DEFAULT } from "../lib/termFontSize";
import { ImeReplayGuard } from "../lib/imeReplayGuard";
import { ImeDraftTracker } from "../lib/imeDraftTracker";
import { FlowController, type FlowSignal } from "../lib/flowControl";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { readText as tauriReadText } from "@tauri-apps/plugin-clipboard-manager";
import { writeClipboard } from "../lib/clipboard";
import { formatPathsForPaste } from "../lib/dropPath";
import { registerTerminal, unregisterTerminal } from "../lib/terminalRegistry";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { homeDir } from "@tauri-apps/api/path";
import { linksInLine, strIndexToColumn } from "../lib/terminalLinks";

// WebGL kill switch：Tahoe WebKit 有破圖前例（xterm#5816），驗收若中獎改 false 一鍵退 DOM
// 改 false 之前先看 CONTEXT.md 的淺色主題例外：選取到反白的字，DOM 繪製只有約 1.5:1（WebGL 下 minimumContrastRatio 會調到 4.5，DOM 對反白算錯對照色、不調），那條知情接受以 WebGL 為前提（票 07）
const ENABLE_WEBGL = true;
// context loss / 載入失敗的永久停用旗標（attach throw 或短窗內 loss 達 3 次才設）
let webglFailed = false;
// 60 秒滾動窗內的 loss 計數：零星 loss（WebKit context 上限驅逐等暫時因素）允許下次
// activation 重掛；同窗累計 3 次 = 此頁 WebGL 渲染當前不穩（不限定 GPU 異常）→ 為避免
// 重建風暴永久停用。計數跨 tab 共享（module-level）——上限驅逐本就是 page-level 現象。
let lossWindowStart = 0;
let lossCountInWindow = 0;
const LOSS_WINDOW_MS = 60_000;
const LOSS_PERMANENT_THRESHOLD = 3;

// 剪貼簿讀取（右鍵貼上）：改走 Tauri 原生 clipboard plugin（Rust/NSPasteboard）而非
// navigator.clipboard.readText()——後者在打包版會觸發 macOS 15+ 的剪貼簿隱私「Paste 膠囊」
// （程式化 web 讀取被攔）。實測是否能繞掉。全程 try/catch 包住確保選單 onClick 不擲回，
// 否則 ContextMenu 的 onClose 不執行、選單卡住（Codex 審查 #3）。
async function pasteFromClipboard(term: XTerm): Promise<void> {
  try {
    const text = await tauriReadText();
    if (text) {
      term.focus();
      term.paste(text); // 走既有 onData→ws guard
    }
  } catch (err) {
    console.warn("剪貼簿讀取失敗（貼上）", err);
  }
}

// 開啟「貼上帶標記」：程式只在啟動時送一次，重新掛上的終端機沒收到過，貼多行就會變成一行一行送出
const OPEN_PASTE_MODE = "\x1b[?2004h";

/** 開工之後超過這麼久才第一次連上，就重畫一次：sidecar 對沒有人掛著的分頁，60 秒之後會丟掉輸出，
 *  開頭畫的東西可能已經不在。提早一點判斷，多畫一次沒有壞處。 */
const FIRST_OPEN_REDRAW_MS = 45_000;

/** 調度分頁的大小回報與重畫；一般分頁不經過這裡。
 *
 *  同一時間只有一個請求在路上：重畫會先改大小再放回，途中插進別的大小就亂了；兩個大小一起送，到達的順序也不一定。
 *  回來之後才看還有沒有更新的大小，或又有人要重畫。請求失敗不自己重試（sidecar 不在的話會一直送），
 *  只忘掉「上次回報的大小」，下一次量到時重送。
 *
 *  連線斷過就要重畫：請求回來只代表大小改過了，程式畫的東西收到多少並不知道。斷幾次都只記一個記號，連上後畫一次。
 *  @param launchedAt 開工什麼時候送出的；第一次掛上才有
 *  @param isDisposed 終端機卸載或換了 session；之後才回來的請求什麼都不做 */
function createDispatchSizer(port: number, sessionId: string, isReattached: boolean, launchedAt: Moment | undefined,
  isDisposed: () => boolean) {
  type Size = { rows: number; cols: number };
  let size: Size | null = null;          // 最近量到的；null＝還沒看得見過
  let reported: Size | null = null;
  let wantsRedraw = isReattached;
  let isOpen = false;
  let sending: "resize" | "redraw" | null = null;

  const sendSize = (target: Size) => {
    sending = "resize";
    reported = target;
    resizeDispatchSession(port, sessionId, target.rows, target.cols)
      .catch((e) => {
        console.error(`調度分頁 ${sessionId} 回報大小失敗`, e);
        reported = null;
      })
      .then(() => {
        sending = null;
        if (wantsRedraw || size !== target) next();
      });
  };

  const sendRedraw = (target: Size) => {
    sending = "redraw";
    wantsRedraw = false;
    // 還沒讀到調度狀態就沒有 boot_id：不等它，直接補送大小
    const bootId = useDispatchStore.getState().data?.boot_id;
    (bootId === undefined ? Promise.resolve() : redrawSession(port, sessionId, bootId, target.rows, target.cols))
      .catch((e) => {
        console.error(`調度分頁 ${sessionId} 重畫失敗`, e);
        // 背景服務換過了：面板上那次啟動的內容也不能再操作
        if (e instanceof DispatchError && e.code === "boot_changed") useDispatchStore.getState().bootIsGone(port, bootId!);
      })
      .then(() => {
        sending = null;
        if (!isDisposed()) sendSize(size!);   // 不論成敗都補一次當下的大小：途中改的都合併到這裡
      });
  };

  const next = () => {
    if (isDisposed() || sending || !size) return;
    if (wantsRedraw) {
      if (isOpen) sendRedraw(size);           // 還沒連上：畫了也沒有人收，大小也留到重畫之後一起送
    } else if (size.rows !== reported?.rows || size.cols !== reported.cols) {
      sendSize(size);
    }
  };

  return {
    measured: (rows: number, cols: number) => {
      if (size?.rows !== rows || size.cols !== cols) size = { rows, cols };
      next();
    },
    opened: () => {
      // 真的連上才看，不看建立畫面的時候：中間可能隔了很久
      if (launchedAt && elapsed(launchedAt) > FIRST_OPEN_REDRAW_MS) wantsRedraw = true;
      launchedAt = undefined;
      isOpen = true;
      next();
    },
    closed: () => {
      if (isOpen) wantsRedraw = true;         // 從沒連上過的不算：第一次連上本來就會收到完整的輸出
      isOpen = false;
    },
    redraw: () => { wantsRedraw = true; next(); },
  };
}

interface TerminalProps {
  port: number;
  sessionId: string;
  tabId: string;
  isActive: boolean;
  projectPath?: string; // 用於把終端機輸出裡的相對路徑解析成絕對路徑（Cmd+click 開連結）
  /** PTY EOF（WS 4001／1008）＝跑在裡面的命令真的結束了。給設置卡用：卡片的合成 tabId
   *  在 store 內沒有對應 tab，`setTabStatus` 是 no-op，卡片因此收不到任何結束訊號。
   *  **不含放棄重連的分支**——那時命令可能還在跑，說它結束是謊報。 */
  onEnded?: () => void;
  /** 工作區的終端機傳 true：字級跟著 Cmd+= / Cmd+- / Cmd+0 變（票 50）。設置卡不傳，固定 13（spec N2） */
  zoomable?: boolean;
  /** 保險室 Pi 分頁傳 true：不提供 Cmd+點網址與路徑，內建 OSC 8 超連結也不開。理由：畫面上的網址可能
   *  帶著對話內容，交給瀏覽器就會留在瀏覽紀錄或送到外面。掛載時固定，不進 effect 依賴。 */
  isVault?: boolean;
  /** 保險室分頁結束後保留最後畫面：停止輸入、不重建 xterm（重建會清掉畫面）。 */
  isEnded?: boolean;
  /** 調度分頁才給；沒給＝一般分頁。`reattached`＝掛到已經跑了一陣子的程序上，要先補設定再連線、連上後重畫一次。
   *  掛載時固定，不進 effect 依賴。 */
  dispatch?: { reattached: boolean; launchedAt?: Moment };
}

export function Terminal({ port, sessionId, tabId, isActive, projectPath, onEnded, zoomable, isVault, isEnded, dispatch }: TerminalProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const isActiveRef = useRef(isActive);
  // 走 ref 而非 effect 依賴：呼叫端每次 render 都會給新的 callback 引用，放進依賴會
  // teardown+rebuild xterm（term.dispose 毀掉終端機內容）
  const onEndedRef = useRef(onEnded);
  onEndedRef.current = onEnded;
  // 掛載點決定、不會變（Workspace 傳、設置卡不傳）；走 ref 不放進 effect 依賴，免得多一個重建 xterm 的理由
  const zoomableRef = useRef(zoomable);
  const isVaultRef = useRef(isVault);
  const dispatchRef = useRef(dispatch);
  const forceRefreshRef = useRef<(() => void) | null>(null);
  const webglRef = useRef<WebglAddon | null>(null);
  const webglCanvasRef = useRef<HTMLCanvasElement | null>(null);
  // 該終端機是否正在 IME 組字（供 dnd drop 的 §8.4 gate；compositionstart/end 切換）
  const composingRef = useRef(false);
  // Cmd+click 開連結用：home（~/ 展開＋containment）、修飾鍵是否按住、專案根（相對路徑基準）
  const homeRef = useRef<string | null>(null);
  const linkModHeldRef = useRef(false);
  const projectPathRef = useRef(projectPath);
  projectPathRef.current = projectPath; // render body 同步（比照 isActiveRef，無 gap）
  const { t } = useTranslation("sidebar");
  // 右鍵選單狀態（per-terminal）：座標 + 當下是否有選取（決定要不要放「複製」項）
  const [menu, setMenu] = useState<{ x: number; y: number; hasSelection: boolean } | null>(null);

  // drop gate 需要「無 gap」的 active 旗標：render body 同步賦值（每次 render 即時，早於任何 effect）。
  // 底部 isActive effect 只保留 focus／WebGL 副作用，不再負責更新此 ref（Codex 階段3 LOW）。
  isActiveRef.current = isActive;

  // WebGL 只掛 active terminal：隱藏 tab 的渲染本來就暫停（畫了也看不到），
  // 且 WebKit 對單頁 WebGL context 數量有上限，全 tab 掛載會在多 tab 時互逐（design §4.3）
  const detachWebgl = () => {
    const addon = webglRef.current;
    if (!addon) return;
    const canvas = webglCanvasRef.current; // attach 成功當下 capture，不在 detach 時 query DOM
    webglRef.current = null;
    webglCanvasRef.current = null;
    addon.dispose(); // dispose 後 xterm 自動退回 DOM renderer、canvas 移出 DOM
    // addon 不釋放 WebGL context（等 GC）；WebKit 對單頁 context 有上限、滾動驅逐
    //（真機驗收實證）→ 顯式歸還。對已 lost 的 context 呼叫為預期 no-op。
    canvas?.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
  };
  const attachWebgl = () => {
    if (!ENABLE_WEBGL || webglFailed || webglRef.current || !termRef.current) return;
    let addon: WebglAddon | null = null;
    try {
      addon = new WebglAddon();
      addon.onContextLoss(() => {
        const now = Date.now();
        if (now - lossWindowStart > LOSS_WINDOW_MS) {
          lossWindowStart = now;
          lossCountInWindow = 0;
        }
        lossCountInWindow += 1;
        if (lossCountInWindow >= LOSS_PERMANENT_THRESHOLD) {
          // 短窗內反覆 loss：此頁 WebGL 當前不穩 → 停止重建風暴，本生命週期退 DOM
          webglFailed = true;
          console.warn("WebGL context 短時間內反覆 loss：本次 app 生命週期全域退回 DOM renderer");
        } else {
          console.warn("WebGL context loss：已卸載，下次切回此分頁時重試 WebGL");
        }
        detachWebgl();
        forceRefreshRef.current?.(); // renderer 轉換後重繪閉環不變
      });
      termRef.current.loadAddon(addon);
      webglRef.current = addon;
      // attach 成功當下 capture 主 canvas（無 class；link layer 有 xterm-link-layer class）。
      // 依賴 xterm 6.0.0 / addon-webgl 0.19.0 的 DOM contract——升級這兩個套件時重驗（design §4.3-3）
      webglCanvasRef.current =
        termRef.current.element?.querySelector<HTMLCanvasElement>(".xterm-screen canvas:not([class])") ?? null;
    } catch (err) {
      webglFailed = true; // 建構/載入 throw＝環境不支援 → 本生命週期停用
      console.warn("WebGL renderer 載入失敗，本生命週期退回 DOM renderer", err);
      // throw 可能發生在 context 已建立之後 → best-effort 清掉 partial addon 與殘留 context
      try {
        addon?.dispose();
      } catch {
        // partial addon dispose 再失敗屬預期可能，忽略
      }
      const orphan = termRef.current.element?.querySelector<HTMLCanvasElement>(".xterm-screen canvas:not([class])");
      orphan?.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
      orphan?.remove();
    }
    forceRefreshRef.current?.(); // 成功（首幀）與失敗（DOM 接手）都補一次重繪
  };

  const setTabStatus = useAppStore((s) => s.setTabStatus);

  // home 目錄抓一次（連結偵測的 ~/ 展開與 containment 用）；失敗則 URL 仍可用、路徑連結略過
  useEffect(() => {
    homeDir().then((h) => { homeRef.current = h.replace(/\/+$/, ""); }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!containerRef.current) return;

    const term = new XTerm({
      // xterm canvas 不解析 CSS 變數 → fontFamily 用實字串、theme 由 readTermTheme() 讀成實 hex
      fontFamily: "JetBrains Mono, ui-monospace, monospace",
      // 工作區終端機用使用者調過的字級（票 50），設置卡固定預設（spec N2）
      fontSize: zoomableRef.current ? getTermFontSize() : TERM_FONT_SIZE_DEFAULT,
      theme: readTermTheme(),
      // 淺色主題把不到 4.5 的字調到 4.5（Claude Code 用 RGB 寫死的淡字，spec §12.5）；切主題時由 followTheme 重設
      minimumContrastRatio: readTermMinContrast(),
      cursorBlink: true,
      // 實體滾輪以 125ms 動畫捲動（VS Code 同值）；xterm 6.0 內建判別器只對實體滾輪
      // 生效、觸控板維持即時捲動，不會重演 5.x「smooth scroll 毀觸控板」的坑
      smoothScrollDuration: 125,
      // 預設 1000 行對 claude 長對話太早丟歷史；記憶體成本見 design §5（實測於 Task 4-2-5）
      scrollback: 5000,
      // 保險室分頁：xterm 內建 OSC 8 超連結沒給 linkHandler 時會 confirm 後 window.open，這裡換成什麼都不做
      ...(isVaultRef.current ? { linkHandler: { activate: () => {} } } : {}),
    });
    termRef.current = term;
    // 程式狀態回報（OSC 7501）：Pi 分頁的燈改由它驅動（Pi spec §5.6／§8）。對所有 PTY 分頁註冊——
    // claude 從不送 7501，對它是 no-op，不必依 agent 分支。回 true＝已處理、不往下傳。
    const programStatus = term.parser.registerOscHandler(7501, (data) => {
      const state = parseProgramStatus(data);
      if (state != null) recordProgramStatus(tabId, state);
      return true;
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(containerRef.current);

    // ── Cmd+click 開連結（iTerm2 風格）──────────────────────────────
    // 修飾鍵閘控：Mac 用 Meta(⌘)、其餘用 Ctrl。未按住時 provideLinks 回 undefined＝
    // 不顯示底線、不奪點擊（選字照常）；按住才浮現底線+手指游標、點擊開啟。
    const linkMod = navigator.platform.toLowerCase().includes("mac") ? "Meta" : "Control";
    const onLinkModDown = (e: KeyboardEvent) => { if (e.key === linkMod) linkModHeldRef.current = true; };
    const onLinkModUp = (e: KeyboardEvent) => { if (e.key === linkMod) linkModHeldRef.current = false; };
    const onLinkModReset = () => { linkModHeldRef.current = false; }; // 失焦時鬆開保險
    window.addEventListener("keydown", onLinkModDown);
    window.addEventListener("keyup", onLinkModUp);
    window.addEventListener("blur", onLinkModReset);

    const linkProvider = isVaultRef.current ? null : term.registerLinkProvider({
      provideLinks(y, callback) {
        if (!linkModHeldRef.current) { callback(undefined); return; } // 未按修飾鍵＝不奪點擊
        const line = term.buffer.active.getLine(y - 1);
        const text = line?.translateToString();
        if (!line || !text) { callback(undefined); return; }
        // home 缺（homeDir 失敗）時 linksInLine 只回 URL、跳過檔案路徑
        const found = linksInLine(text, { home: homeRef.current ?? undefined, projectPath: projectPathRef.current });
        if (found.length === 0) { callback(undefined); return; }
        callback(found.map((l) => ({
          // 字串索引→欄位（全形字校正）；xterm range 1-based、含端點
          range: {
            start: { x: strIndexToColumn(line, l.start) + 1, y },
            end: { x: strIndexToColumn(line, l.end - 1) + 1, y },
          },
          text: text.slice(l.start, l.end),
          decorations: { underline: true, pointerCursor: true },
          activate: (ev: MouseEvent) => {
            // 二次確認修飾鍵（防 provide→click 之間鬆開）
            if (linkMod === "Meta" ? !ev.metaKey : !ev.ctrlKey) return;
            (l.kind === "url" ? openUrl(l.target) : revealItemInDir(l.target)).catch(() => {});
          },
        })));
      },
    });

    // 機制 A 重放攔截。listener 掛 container 的 capture phase（第三參數 true）是攔截成立的前提：
    // 同一 target 上的 listener 按註冊序執行、xterm 在 term.open() 已先在 textarea 註冊，
    // 掛 ancestor capture 才保證先於 xterm 看到事件、preventDefault 才來得及。
    const imeGuard = new ImeReplayGuard();
    const imeContainer = containerRef.current!; // cleanup 時 ref 可能已被 React 清掉，捕捉成變數
    let imeBlockedData: string | null = null;
    // 幽靈草稿（接線）：純視覺、不進 PTY。掛 .xterm-helpers＝與 helper textarea 同座標系，
    // 其 style.left/top 即游標座標；懸置當下定格、第一個互動移除，偏移屬可接受的暫態。
    const imeDraft = new ImeDraftTracker();
    const imeGhost = createImeGhost(term.options.fontSize);
    term.element?.querySelector(".xterm-helpers")?.appendChild(imeGhost);
    // 切主題時這個終端機跟著換色（票 07）；清理時取消訂閱，不再碰已經 dispose 的 xterm
    const stopFollowingTheme = followTheme(term, imeGhost);
    const syncImeGhost = () => {
      const draft = imeDraft.suspendedDraft;
      if (draft == null) {
        imeGhost.style.display = "none";
        return;
      }
      imeGhost.textContent = draft;
      imeGhost.style.left = term.textarea?.style.left || "0px";
      imeGhost.style.top = term.textarea?.style.top || "0px";
      imeGhost.style.display = "block";
    };
    const onImeCompStart = () => {
      composingRef.current = true;
      imeGuard.compositionStart();
      imeDraft.compositionStart();
      syncImeGhost();
    };
    const onImeCompEnd = (e: Event) => {
      composingRef.current = false;
      imeGuard.compositionEnd((e as CompositionEvent).data ?? "", performance.now());
      imeDraft.compositionEnd((e as CompositionEvent).data ?? "", performance.now());
      syncImeGhost();
    };
    const onImeWinBlur = () => {
      imeGuard.markBlur(performance.now());
      imeDraft.markBlur(performance.now());
      syncImeGhost();
    };
    const onImeBeforeInput = (e: Event) => {
      const ie = e as InputEvent;
      if (imeGuard.shouldBlock(ie.inputType, ie.data, ie.isTrusted)) {
        if (ie.cancelable) {
          ie.preventDefault(); // 取消插入：xterm 收不到 input、textarea 也不會殘值重灌
        } else {
          // 防禦性分支（標準上 insertText beforeinput 可取消）：由下方 input capture 擋傳播；
          // setTimeout(0) 同 task 過期——preventDefault 生效時 input 不會 fire，flag 不清會
          // 殘留到日後誤攔相同字串（階段 4 審查 H2）
          imeBlockedData = ie.data;
          window.setTimeout(() => { imeBlockedData = null; }, 0);
        }
        console.warn("IME 重放已攔截（真懸置保險網）：", ie.data);
      }
      if (ie.inputType === "insertText") {
        imeDraft.dismiss(); // Enter 重放（或一般英數輸入）→ 幽靈草稿退場
        syncImeGhost();
      }
    };
    const onImeInput = (e: Event) => {
      const ie = e as InputEvent;
      if (imeBlockedData !== null && ie.inputType === "insertText" && ie.data === imeBlockedData) {
        ie.stopPropagation(); // xterm 的 textarea input listener 收不到 → 不送出（殘值無害）
      }
      imeBlockedData = null; // one-shot
    };
    const onImeKeyDown = (e: Event) => {
      if (imeGuard.shouldSwallowKeydown((e as KeyboardEvent).key)) {
        // 只擋 xterm（stopPropagation）、不擋 OS（無 preventDefault）：Cmd+Tab 照常切視窗，
        // xterm 看不到 Meta keydown 就不會提前 finalize 組字（design §1.1 真懸置）
        e.stopPropagation();
      }
      if ((e as KeyboardEvent).key === "Escape") {
        imeDraft.dismiss();
        syncImeGhost();
      }
    };
    const onImeCompUpdate = (e: Event) => imeDraft.compositionUpdate((e as CompositionEvent).data ?? "");
    const onImePointerDown = () => {
      imeDraft.dismiss(); // 點擊即消隱（保守：點擊後 IME 是否保留懸置不可知，視覺先收掉）
      syncImeGhost();
    };
    const onImeFocusOut = () => {
      imeDraft.dismiss(); // in-app 焦點轉移（切 tab、點 sidebar）→ 不殘留 ghost；
      syncImeGhost();     // Cmd+Tab 切走不觸發 focusout（WKWebView 保持 activeElement）、ghost 正確保留
    };
    // 問題 1：選取 → Cmd+C 複製。xterm 選取是內部狀態、非 DOM Selection，webview 原生
    // Cmd+C 抓不到可複製內容 → NSBeep（警示音）＋無動作。capture 階段接管：preventDefault
    // 消 beep、stopPropagation 讓 xterm 不誤當輸入；有選取才寫剪貼簿（選取保留，比照一般
    // 終端機）。組字中（Cmd 罕見）讓 IME 自理、不攔。
    const onClipboardKeydown = (e: Event) => {
      const ke = e as KeyboardEvent;
      if (ke.metaKey && !ke.ctrlKey && !ke.altKey && (ke.key === "c" || ke.code === "KeyC")) {
        if (composingRef.current) return;
        ke.preventDefault();
        ke.stopPropagation();
        if (term.hasSelection()) void writeClipboard(term.getSelection());
      }
    };
    // 問題 2：右鍵自訂選單。WKWebView 原生選單的 Copy 抓 DOM Selection，與 xterm（WebGL
    // 文字畫在 canvas、DOM 無對齊文字）視覺選取錯位 → 前移後移。preventDefault 擋原生選單，
    // 改開以 term.getSelection() 為準的自訂選單；hasSelection 當下定格供 render 決定選單項。
    const onContextMenuEvent = (e: Event) => {
      const me = e as MouseEvent;
      me.preventDefault();
      setMenu({ x: me.clientX, y: me.clientY, hasSelection: term.hasSelection() });
    };
    imeContainer.addEventListener("compositionstart", onImeCompStart, true);
    imeContainer.addEventListener("compositionend", onImeCompEnd, true);
    imeContainer.addEventListener("beforeinput", onImeBeforeInput, true);
    imeContainer.addEventListener("input", onImeInput, true);
    imeContainer.addEventListener("keydown", onImeKeyDown, true);
    imeContainer.addEventListener("compositionupdate", onImeCompUpdate, true);
    imeContainer.addEventListener("mousedown", onImePointerDown, true);
    imeContainer.addEventListener("focusout", onImeFocusOut, true);
    imeContainer.addEventListener("keydown", onClipboardKeydown, true);
    imeContainer.addEventListener("contextmenu", onContextMenuEvent);
    window.addEventListener("blur", onImeWinBlur);

    let ws: WebSocket | null = null;
    let attempt = 0;
    let reconnectTimer: number | null = null;
    let disposed = false;
    // null＝一般分頁。下面凡是看它的地方，都是調度分頁才走的分支
    const dispatchSizer = dispatchRef.current
      ? createDispatchSizer(port, sessionId, dispatchRef.current.reattached, dispatchRef.current.launchedAt, () => disposed)
      : null;

    const connect = () => {
      const socket = new WebSocket(wsUrl(port, sessionId));
      ws = socket; // 外層 mutable：term.onData 送鍵盤輸入、cleanup 的 ws?.close() 都參照「當前」連線
      socket.binaryType = "arraybuffer";
      // 每條連線全新計帳：重連後舊連線的延遲 ack 落在舊 instance，無共享狀態、無計數污染（design §6）
      const flow = new FlowController();
      // 控制訊息一律送往這條連線的 socket（closure capture，不引用外層 ws）：
      // 舊連線延遲 ack 觸發的 resume 不會誤入新連線的 gate。舊 socket 已 CLOSED → readyState guard no-op。
      const sendFlow = (sig: FlowSignal) => {
        if (sig && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: sig })); // text frame＝控制通道
        }
      };
      socket.onopen = () => {
        if (dispatchSizer && disposed) return;   // 重新掛上沿用同一個 tabId，舊的連線不能改到新的狀態
        attempt = 0; // 連上就重置重連計數
        setTabStatus(tabId, "ready");
        dispatchSizer?.opened();
      };
      socket.onmessage = (ev) => {
        const buf = new Uint8Array(ev.data as ArrayBuffer);
        const n = buf.byteLength;
        // 越過 HIGH → 請後端暫停讀 PTY（write 前計入；write callback 回呼時扣除、回落 LOW → resume）
        sendFlow(flow.record(n));
        term.write(buf, () => sendFlow(flow.ack(n)));
        // 先 write 再記活動（旁路、不阻斷 bytes）；傳 chunk 大小供 size-gate 過濾 idle 游標心跳
        recordActivity(tabId, n);
      };
      socket.onclose = (e) => {
        if (disposed) return;
        dispatchSizer?.closed();
        // 非 dispose 的斷線（重連、offline、ended 都算）：放掉 OSC 7501 的接管，見 activityTracker.releaseProgramStatus。
        // 要排在 xterm 的解析佇列後面：onmessage 的 term.write 是非同步解析（WriteBuffer 用 setTimeout 分批），
        // 斷線前收到、還沒解析的 chunk 若帶 OSC，直接放會被它事後再接管（Codex plan C R2）。空字串 write 的 callback
        // 在它前面所有 chunk 解析完才跑；重連後的新 chunk 排在它後面，順序正確。dispose 後不跑：cleanup 已 clearActivity，
        // 且同一個 tabId 可能已掛了新的 Terminal（重啟），不能動它的接管。
        term.write("", () => {
          if (!disposed) releaseProgramStatus(tabId);
        });
        // 4001/1008：session 已結束 → 不重連
        if (!shouldReconnect(e.code)) {
          setTabStatus(tabId, "ended");
          onEndedRef.current?.();
          return;
        }
        // backend 非 up（suspect/down/restarting）→ 不重連（整個後端沒了、徒勞），留 offline 由 banner 主導。
        // 刻意用 getState() 讀當下值、不放進 effect 依賴：否則 backendStatus 每次轉換都會 teardown+rebuild
        // xterm（term.dispose 毀掉終端機內容）。已排程的 timer 即使在 backend 掛掉後 fire，也只是 connect
        // 失敗→onclose→這個 gate→offline，無害。
        // 調度分頁標成 ended：這裡之後不會自己接回來，標成 offline 的話面板會當它還掛著，不提供「掛上」。
        if (useAppStore.getState().backendStatus !== "up") {
          setTabStatus(tabId, dispatchSizer ? "ended" : "offline");
          return;
        }
        // 網路異常：backoff 重連，最多 5 次
        if (attempt >= MAX_RECONNECT_ATTEMPTS) {
          setTabStatus(tabId, "ended");
          return;
        }
        setTabStatus(tabId, "offline");
        const delay = nextDelay(attempt); // nextDelay 以 0-based attempt 取 backoff（先取 delay 再遞增）
        attempt += 1;
        reconnectTimer = window.setTimeout(connect, delay);
      };
    };

    term.onData((data) => {
      imeGuard.noteData(data);
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(new TextEncoder().encode(data));
      }
    });

    if (dispatchRef.current) {
      // 只設定這個 xterm，不送給程序。設定好才連線：連線之前輸入與貼上都送不出去，就不會有「還沒設定好就貼上」。
      // 第一次掛上的也一樣：連上時，程序自己送的那一段設定可能已經丟了
      term.write(OPEN_PASTE_MODE, () => {
        if (!disposed) connect();
      });
    } else {
      connect();
    }

    // 註冊貼路徑 handle（需求 4）：dnd drop 命中終端機時由 App onDragEnd 呼叫。
    registerTerminal(tabId, {
      paste: (text: string) => { term.focus(); term.paste(text); },
      isComposing: () => composingRef.current,
      ...(dispatchSizer ? { redraw: dispatchSizer.redraw } : {}),
    });

    // 拖檔貼路徑（包 4）：Finder 拖檔/資料夾進視窗任意位置 → 跳脫後路徑貼進 active terminal。
    // 整窗收 drop（決策 4-2，不做 hit-test／座標）；N 個 Terminal 各掛一份、isActive 閘控 → 同時恰一個動作。
    // onDragDropEvent 回傳 Promise<UnlistenFn>；cleanup 以 then(f => f()) unlisten（StrictMode 雙掛載不漏）。
    const dropUnlisten = getCurrentWebview().onDragDropEvent((event) => {
      const payload = event.payload;
      if (payload.type !== "drop") return; // enter/over/leave 忽略
      if (!isActiveRef.current) return; // 僅 active tab 動作
      if (disposed) return; // unlisten 是 async，teardown 後到 unlisten 生效前的窗內不得動 disposed term
      if (useAppStore.getState().modalOpen) return; // modal 開啟 → no-op（design §5）
      if (composingRef.current) return; // IME 組字中不貼，與 dnd path drop gate 對稱（PR review F2）
      // 此 tab 須為 ready：offline/ended/creating 安靜忽略，不得寫進死連線
      const tab = useAppStore.getState().tabs.find((t) => t.id === tabId);
      if (!tab || tab.status !== "ready") return;
      if (payload.paths.length === 0) return; // 非檔案拖曳（文字/URL）paths 為空
      const text = formatPathsForPaste(payload.paths);
      if (!text) return; // 全部項目被跳過（控制字元）→ no-op
      term.focus();
      term.paste(text); // 單次整串；xterm 6.0 自動換行正規化 + bracketed paste + 走 onData→既有 ws.send guard
    });

    // 用 ResizeObserver 觀察自己的 container 尺寸：視窗縮放、sidebar 變化、
    // 以及從隱藏（display:none）切回顯示時都會觸發，據以 fit + 回報 PTY 尺寸。
    // 隱藏中的 tab container 尺寸為 0、offsetParent 為 null → 跳過；否則 fit 會算出
    // 最小 1×2、切回時 Claude 全螢幕 TUI 亂掉（Codex／final review MEDIUM）。
    const lastDims = { rows: 0, cols: 0 };
    const syncSize = () => {
      if (!containerRef.current?.offsetParent) return;
      fit.fit();
      if (dispatchSizer) {
        dispatchSizer.measured(term.rows, term.cols);
        return;
      }
      // 行列實際變動才回報 PTY：切回瞬間多觸發點齊發時不連打 resize HTTP（design §4.2）
      if (term.rows !== lastDims.rows || term.cols !== lastDims.cols) {
        lastDims.rows = term.rows;
        lastDims.cols = term.cols;
        resizeSession(port, sessionId, term.rows, term.cols);
      }
    };
    const ro = new ResizeObserver(syncSize);
    ro.observe(containerRef.current);

    // 回前景／切回 tab 的強制重繪：fit 結果相同也補一次 full refresh——
    // 堵住「fit 不變就不重繪」的洞（WKWebView 停 rAF 後 xterm 的恢復補繪訊號會漏接，
    // design §1）。多觸發點（isActive/visibilitychange/focus）以 rAF coalesce 成同
    // frame 一次；rAF 同時讓 display:none→block 的 layout 先發生再量測。
    let refreshRaf: number | null = null;
    const forceRefresh = () => {
      if (refreshRaf != null) return;
      refreshRaf = requestAnimationFrame(() => {
        refreshRaf = null;
        // 排程後才切走的殘留 rAF：隱藏中不量測不重繪（hidden tab 不渲染、不 churn）
        if (!containerRef.current?.offsetParent) return;
        // 字級在看得到之後、fit 之前才套用（票 50，spec §4.2）：隱藏中改字級，xterm 的 DOM 量法會留下舊尺寸、切回也不重量。
        // 真的換了字級就收掉懸置草稿：它的座標是懸置當下定格的，字級變了就對不上游標（同點擊、切走時的保守做法，Codex plan R1）
        if (zoomableRef.current && applyTermFontSize(term, imeGhost, getTermFontSize())) {
          imeDraft.dismiss();
          syncImeGhost();
        }
        syncSize();
        term.refresh(0, term.rows - 1);
      });
    };
    forceRefreshRef.current = forceRefresh;
    // 字級變了交給 forceRefresh：看得到的當場套用並重算行列（rAF 合併連按），隱藏中的等切回時 forceRefresh 再套（票 50）
    const stopFollowingFontSize = zoomableRef.current ? onTermFontSizeChange(forceRefresh) : () => {};

    // 視窗回前景／app 回焦：僅 active terminal 響應（ref 取當下值，不擴 effect 依賴）
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible" && isActiveRef.current) forceRefresh();
    };
    const onWindowFocus = () => {
      if (isActiveRef.current) forceRefresh();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", onWindowFocus);

    // 字型非同步載完後清 WebGL glyph atlas，避免用 fallback 字型快取出錯字形（design §4.3）
    document.fonts?.ready.then(() => webglRef.current?.clearTextureAtlas());

    // 首次掛載與 mount effect 重建（restartTab 換 sessionId 等）時，若本 tab 為 active
    // 直接掛 WebGL——isActive effect 只依賴 isActive，effect 重建時不會重跑，漏掛會讓
    // active terminal 卡在 DOM renderer 直到下次切 tab。attachWebgl 有 webglRef guard，冪等。
    // forceRefresh 獨立呼叫：attachWebgl 在 kill switch／webglFailed 路徑會早退、不補 refresh
    //（Codex plan review R1 MEDIUM）；rAF coalesce 使其與 attachWebgl 內部那次同 frame 合一。
    if (isActiveRef.current) {
      attachWebgl();
      forceRefreshRef.current?.();
    }

    return () => {
      disposed = true;
      if (reconnectTimer != null) window.clearTimeout(reconnectTimer);
      if (refreshRaf != null) cancelAnimationFrame(refreshRaf);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", onWindowFocus);
      forceRefreshRef.current = null;
      ro.disconnect();
      ws?.close();
      // unlisten 拖檔 listener（Promise<UnlistenFn>）；.catch 避免註冊/unlisten reject 變 unhandled rejection（Codex 階段3 LOW）
      dropUnlisten.then((f) => f()).catch((err) => console.warn("拖檔 listener 清理失敗", err));
      detachWebgl();
      imeContainer.removeEventListener("compositionstart", onImeCompStart, true);
      imeContainer.removeEventListener("compositionend", onImeCompEnd, true);
      imeContainer.removeEventListener("beforeinput", onImeBeforeInput, true);
      imeContainer.removeEventListener("input", onImeInput, true);
      imeContainer.removeEventListener("keydown", onImeKeyDown, true);
      imeContainer.removeEventListener("compositionupdate", onImeCompUpdate, true);
      imeContainer.removeEventListener("mousedown", onImePointerDown, true);
      imeContainer.removeEventListener("focusout", onImeFocusOut, true);
      imeContainer.removeEventListener("keydown", onClipboardKeydown, true);
      imeContainer.removeEventListener("contextmenu", onContextMenuEvent);
      imeGhost.remove();
      stopFollowingTheme();
      stopFollowingFontSize();
      window.removeEventListener("blur", onImeWinBlur);
      window.removeEventListener("keydown", onLinkModDown);
      window.removeEventListener("keyup", onLinkModUp);
      window.removeEventListener("blur", onLinkModReset);
      linkProvider?.dispose();
      programStatus.dispose();
      unregisterTerminal(tabId);
      term.dispose();
      clearActivity(tabId);
      termRef.current = null;
    };
  }, [port, sessionId, tabId, setTabStatus]);

  // 結束後只停輸入：不放進建 xterm 那個 effect 的依賴，否則畫面會被清掉
  useEffect(() => {
    if (termRef.current) termRef.current.options.disableStdin = !!isEnded;
  }, [isEnded]);

  // 開 tab／切回此 tab（變 active）時聚焦終端機 + 強制重繪。
  // 隱藏中的 tab 不聚焦（focus 對 display:none 無效）。
  useEffect(() => {
    if (isActive) {
      attachWebgl(); // active-only：掛 WebGL（失敗自動留在 DOM renderer）
      termRef.current?.focus();
      forceRefreshRef.current?.();
    } else {
      detachWebgl(); // 切走即卸；此時已 display:none，不需 refresh
    }
  }, [isActive]);

  // 右鍵選單項（render body 建，用 t() + termRef）：有選取才放「複製」；貼上/全選恆有。
  // 複製/全選讀 xterm 內部選取（getSelection/selectAll）；貼上走 term.paste（既有 onData→ws）。
  const menuItems: MenuItem[] = menu
    ? [
        {
          label: t("termMenu.copy"),
          disabled: !menu.hasSelection, // 無選取＝灰階常駐（符合終端機右鍵慣例，不再隱藏）
          onClick: () => {
            const term = termRef.current;
            if (term?.hasSelection()) void writeClipboard(term.getSelection());
          },
        },
        {
          label: t("termMenu.paste"),
          onClick: () => {
            // 右鍵手勢；pasteFromClipboard 全程 try/catch，不擲回故不破壞選單關閉（Cmd+V 仍走 xterm 原生 paste）
            const term = termRef.current;
            if (term) void pasteFromClipboard(term);
          },
        },
        { label: t("termMenu.selectAll"), onClick: () => termRef.current?.selectAll() },
      ]
    : [];

  return (
    <>
      <div ref={containerRef} style={{ width: "100%", height: "100%" }} />
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems} onClose={() => setMenu(null)} />}
    </>
  );
}
