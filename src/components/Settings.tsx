import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Settings as SettingsIcon, X, Folder, FolderPlus, Users, Trash2, ChartColumn, Brain, Palette, Globe, Package } from "lucide-react";
import { useAppStore } from "../store/useAppStore";
import { pickDirectory } from "../lib/dialog";
import { putKmsRoot, DEFAULT_ACCOUNT_KEY } from "../lib/sidecar";
import { AccountsEditor } from "./AccountsEditor";
import { BackupCard } from "./BackupCard";
import { DevEnvSection } from "./DevEnvSection";
import { DispatchCard } from "./DispatchCard";
import { LangSwitch } from "./LangSwitch";
import { ThemePicker } from "./ThemePicker";
import { RestoreCard, type MigrationResume } from "./RestoreCard";
import { VaultCard } from "./VaultCard";
import { validateSubscriptions } from "../lib/subscriptionsForm";
import "./Settings.css";

type PaneId = "general" | "projects" | "accounts" | "memory" | "ops";

// 左側分類的順序與圖示；文案 key 在 dashboard ns 的 settings.* 底下（pane 標題沿用同一個 key）
const NAV: { id: PaneId; key: string; Icon: typeof Palette }[] = [
  { id: "general", key: "navGeneral", Icon: Palette },
  { id: "projects", key: "navProjects", Icon: Folder },
  { id: "accounts", key: "navAccounts", Icon: Users },
  { id: "memory", key: "navMemory", Icon: Brain },
  { id: "ops", key: "navOps", Icon: Package },
];

interface SettingsProps {
  onClose: () => void;
  /** 重開全屏精靈（票 29 的「重跑引導」）。modal 狀態在 App，這裡只往上通知。 */
  onRerunOnboarding: () => void;
  /** 接續上次沒完成的移機（票 07）：同樣開精靈，但直接落在安裝頁並預填。 */
  onResumeMigration: (resume: MigrationResume) => void;
}

export function Settings({ onClose, onRerunOnboarding, onResumeMigration }: SettingsProps) {
  const { t } = useTranslation("dashboard");
  const { t: tMem } = useTranslation("memory");
  const { t: tTheme } = useTranslation("theme");
  // 執行中警告沿用兩張卡既有的 leaveHint，不另立文案
  const { t: tBackup } = useTranslation("backup");
  const { t: tRestore } = useTranslation("restore");
  const config = useAppStore((s) => s.config);
  const port = useAppStore((s) => s.port);
  const loadConfig = useAppStore((s) => s.loadConfig);
  const addRoot = useAppStore((s) => s.addRoot);
  const removeRoot = useAppStore((s) => s.removeRoot);
  const setRootAccount = useAppStore((s) => s.setRootAccount);
  const addManual = useAppStore((s) => s.addManual);
  const removeManual = useAppStore((s) => s.removeManual);
  const saveSubscriptions = useAppStore((s) => s.saveSubscriptions);

  const [newRootPath, setNewRootPath] = useState("");
  const [newRootAccount, setNewRootAccount] = useState(DEFAULT_ACCOUNT_KEY);
  const [newManualPath, setNewManualPath] = useState("");
  const [newManualAccount, setNewManualAccount] = useState(DEFAULT_ACCOUNT_KEY);
  const [error, setError] = useState<string | null>(null);

  // 分類：純 state、不落 localStorage。所有 pane 都常駐掛載、只切 hidden——卸載備份／還原卡
  // 會關掉執行中的 PTY，等於中斷作業（spec §4.2）
  const [active, setActive] = useState<PaneId>("general");
  const firstNavRef = useRef<HTMLButtonElement>(null);
  const paneRefs = useRef<Partial<Record<PaneId, HTMLElement | null>>>({});

  // 開發環境的待處理數與備份／還原的執行中狀態：卡片在別的分類（hidden）時使用者看不到它們，
  // 所以由卡片往上報、掛在左側分類按鈕與標題列下方。setDevPending 原樣傳給 DevEnvSection
  // （state setter 引用穩定，卡片的回報 effect 依賴它）
  const [devPending, setDevPending] = useState(0);
  const [busy, setBusy] = useState<{ backup: boolean; restore: boolean }>({ backup: false, restore: false });
  // useCallback 讓引用穩定（卡片的回報 effect 依賴它，引用一變就重報）；值沒變就回傳原物件，避免多餘 render
  const onBackupBusy = useCallback(
    (b: boolean) => setBusy((cur) => (cur.backup === b ? cur : { ...cur, backup: b })),
    [],
  );
  const onRestoreBusy = useCallback(
    (b: boolean) => setBusy((cur) => (cur.restore === b ? cur : { ...cur, restore: b })),
    [],
  );
  const opBusy = busy.backup || busy.restore;
  // 顯示規則（順序固定）：先依忙碌狀態選句子，再把文字完全相同的去重——英文兩張卡的 leaveHint
  // 一字不差，並列兩次沒有資訊量。不能寫成「兩個譯文不同才畫還原那句」：備份先結束、還原仍在跑時
  // 警告會變空
  const busyHints = [
    ...new Set([
      ...(busy.backup ? [tBackup("leaveHint")] : []),
      ...(busy.restore ? [tRestore("leaveHint")] : []),
    ]),
  ];

  // 開啟時焦點交給第一個分類按鈕：App 允許從作用中的終端機按 Cmd+, 開設定，焦點若留在 xterm，
  // 之後的按鍵仍會經 Terminal.onData 送進背景 session。不做焦點陷阱、也不做關閉後還原焦點（spec §4.4）
  useEffect(() => {
    firstNavRef.current?.focus();
  }, []);

  // 切換後把新 pane 捲回頂端。必須在 layout effect 做：click handler 執行時目標 pane 還帶著
  // hidden、沒有版面盒，寫 scrollTop 無效
  useLayoutEffect(() => {
    const el = paneRefs.current[active];
    if (el) el.scrollTop = 0;
  }, [active]);

  // 訂閱費編輯 state（以字串保留輸入中的值，存檔時才 parse；?? [] 兼容後端未回傳舊快取）
  const [subsRows, setSubsRows] = useState<{ name: string; monthly_cost: string }[]>(() =>
    (config?.subscriptions ?? []).map((s) => ({ name: s.name, monthly_cost: String(s.monthly_cost) })),
  );
  const [subsError, setSubsError] = useState<string | null>(null);

  // KMS 根目錄編輯 state（字串輸入，存檔時才送；初值在 config 載入後同步）
  const [kmsRoot, setKmsRoot] = useState("");
  const [kmsError, setKmsError] = useState<string | null>(null);

  useEffect(() => {
    loadConfig();
  }, [loadConfig]);

  // config 初次載入後同步 subsRows / kmsRoot（Settings 打開時 config 可能尚未就緒）
  const [subsInitialized, setSubsInitialized] = useState(false);
  useEffect(() => {
    if (!subsInitialized && config != null) {
      setSubsRows((config.subscriptions ?? []).map((s) => ({ name: s.name, monthly_cost: String(s.monthly_cost) })));
      setKmsRoot(config.kms_root ?? "");
      setSubsInitialized(true);
    }
  }, [config, subsInitialized]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // 帳號被刪/改後，若加根/加 manual 的 select 仍指向已不存在的帳號，重設為第一個（避免送出 _require_account 400）
  useEffect(() => {
    if (!config) return;
    const keys = Object.keys(config.accounts);
    if (keys.length && !keys.includes(newRootAccount)) setNewRootAccount(keys[0]);
    if (keys.length && !keys.includes(newManualAccount)) setNewManualAccount(keys[0]);
  }, [config, newRootAccount, newManualAccount]);

  const accountKeys = config ? Object.keys(config.accounts) : [DEFAULT_ACCOUNT_KEY];

  return (
    <div className="settings-overlay" onClick={onClose}>
      <div className="settings-modal settings-modal--tabs" onClick={(e) => e.stopPropagation()}>

        {/* ── header：gear 圖示 + 標題 + X 關閉（語言切換已搬進「一般」）── */}
        <div className="settings-head">
          <span className="settings-head-ico">
            <SettingsIcon size={19} strokeWidth={1.75} />
          </span>
          <span className="settings-head-title">設定</span>
          <button className="settings-head-close" onClick={onClose} aria-label="關閉設定">
            <X size={18} strokeWidth={1.75} />
          </button>
        </div>

        {/* 不在任何 pane 內：Esc、✕、點遮罩仍會卸載設定視窗而中斷作業，所有分類都要看得到 */}
        {opBusy && (
          <div className="settings-busy-warn">
            {busyHints.map((hint) => <p key={hint}>{hint}</p>)}
          </div>
        )}

        <div className="st-shell">
          {/* ── 左側分類 ── */}
          <nav className="st-nav">
            {NAV.map(({ id, key, Icon }) => (
              <button
                key={id}
                type="button"
                className={active === id ? "st-nav-item is-on" : "st-nav-item"}
                data-nav={id}
                title={t(`settings.${key}`)}  // 左欄放不下時名稱會被省略號截斷，滑鼠移上去要看得到全名
                aria-current={active === id ? "page" : undefined}
                ref={id === "general" ? firstNavRef : undefined}
                onClick={() => setActive(id)}
              >
                <Icon size={15} strokeWidth={1.9} />
                <span className="st-nav-label">{t(`settings.${key}`)}</span>
                {/* 「環境與備份」的標記：執行中優先（關掉設定會中斷它，比待處理數急），其次待處理數，都沒有就不放 */}
                {id === "ops" && opBusy && (
                  <span className="settings-busy-mark">{t("settings.busyMark")}</span>
                )}
                {id === "ops" && !opBusy && devPending > 0 && (
                  <span className="b4-chip warn">{devPending}</span>
                )}
              </button>
            ))}
          </nav>

          {/* ── 右側 pane：全部渲染，非選中者 hidden ── */}
          <div className="st-panes">
            <section
              className="st-pane"
              data-pane="general"
              hidden={active !== "general"}
              ref={(el) => { paneRefs.current.general = el; }}
            >
              <h2 className="st-pane-h">{t("settings.navGeneral")}</h2>
              <p className="st-pane-sub">{t("settings.paneGeneralSub")}</p>

              {/* 外觀（票 07）：一塊暗磚、深色淺色各一排（2026-10-03），點了立刻生效 */}
              <div className="settings-sec-title settings-sec-title--first">
                <Palette size={14} strokeWidth={2} />
                {tTheme("appearance")}
              </div>
              <div className="settings-rrow">
                <ThemePicker />
              </div>

              {/* 語言：原本在標題列，搬進一般分類（暗磚、點了立刻生效） */}
              <div className="settings-sec-title">
                <Globe size={14} strokeWidth={2} />
                {t("settings.langTitle")}
              </div>
              <div className="settings-rrow">
                <LangSwitch />
              </div>
            </section>

            <section
              className="st-pane"
              data-pane="projects"
              hidden={active !== "projects"}
              ref={(el) => { paneRefs.current.projects = el; }}
            >
              <h2 className="st-pane-h">{t("settings.navProjects")}</h2>
              <p className="st-pane-sub">{t("settings.paneProjectsSub")}</p>

              {/* 全域錯誤只來自加根／加入手動專案，所以放在這個 pane 最上方 */}
              {error && (
                <div className="settings-error">{error}</div>
              )}

              {/* 根目錄 */}
              <div className="settings-sec-title settings-sec-title--first">
                <Folder size={14} strokeWidth={2} />
                根目錄
              </div>
              <p className="st-note">{t("settings.rootsNote")}</p>
              {config?.roots.map((r) => (
                <div key={r.path} className="settings-rrow">
                  <span className="settings-rrow-path">{r.path}</span>
                  <select
                    value={r.default_account}
                    onChange={(e) => setRootAccount(r.path, e.target.value)}
                    className="settings-rrow-select"
                  >
                    {accountKeys.map((a) => (<option key={a} value={a}>{a}</option>))}
                  </select>
                  <button
                    onClick={() => removeRoot(r.path)}
                    className="settings-del"
                    aria-label={`刪除根目錄 ${r.path}`}
                  >
                    <Trash2 size={15} strokeWidth={1.75} />
                  </button>
                </div>
              ))}
              <div className="settings-add-row">
                <input
                  placeholder="/絕對路徑/到/工作根目錄"
                  value={newRootPath}
                  onChange={(e) => setNewRootPath(e.target.value)}
                  className="settings-input"
                />
                <button
                  onClick={async () => {
                    const p = await pickDirectory();
                    if (p) setNewRootPath(p);
                  }}
                  className="settings-btn-ghost"
                >瀏覽…</button>
                <select
                  value={newRootAccount}
                  onChange={(e) => setNewRootAccount(e.target.value)}
                  className="settings-add-select"
                >
                  {accountKeys.map((a) => (<option key={a} value={a}>{a}</option>))}
                </select>
                <button
                  onClick={async () => {
                    const path = newRootPath.trim();
                    if (!path) return;
                    setError(null);
                    try {
                      await addRoot(path, newRootAccount);
                      setNewRootPath(""); // 成功才清輸入
                    } catch (e) {
                      setError(`加根失敗：${e instanceof Error ? e.message : String(e)}`);
                    }
                  }}
                  className="settings-btn-primary"
                >加根</button>
              </div>

              {/* 手動專案 */}
              <div className="settings-sec-title">
                <FolderPlus size={14} strokeWidth={2} />
                手動專案
              </div>
              <p className="st-note">{t("settings.manualNote")}</p>
              {config?.manual_projects.map((m) => (
                <div key={m.path} className="settings-rrow">
                  <span className="settings-rrow-path">{m.path}</span>
                  <span className="settings-rrow-acct">{m.account}</span>
                  <button
                    onClick={() => removeManual(m.path)}
                    className="settings-del"
                    aria-label={`刪除手動專案 ${m.path}`}
                  >
                    <Trash2 size={15} strokeWidth={1.75} />
                  </button>
                </div>
              ))}
              <div className="settings-add-row">
                <input
                  placeholder="/絕對路徑/到/單一專案"
                  value={newManualPath}
                  onChange={(e) => setNewManualPath(e.target.value)}
                  className="settings-input"
                />
                <button
                  onClick={async () => {
                    const p = await pickDirectory();
                    if (p) setNewManualPath(p);
                  }}
                  className="settings-btn-ghost"
                >瀏覽…</button>
                <select
                  value={newManualAccount}
                  onChange={(e) => setNewManualAccount(e.target.value)}
                  className="settings-add-select"
                >
                  {accountKeys.map((a) => (<option key={a} value={a}>{a}</option>))}
                </select>
                <button
                  onClick={async () => {
                    const path = newManualPath.trim();
                    if (!path) return;
                    setError(null);
                    try {
                      await addManual(path, newManualAccount);
                      setNewManualPath(""); // 成功才清輸入
                    } catch (e) {
                      setError(`加入失敗：${e instanceof Error ? e.message : String(e)}`);
                    }
                  }}
                  className="settings-btn-primary"
                >加入</button>
              </div>

              <DispatchCard />
            </section>

            <section
              className="st-pane"
              data-pane="accounts"
              hidden={active !== "accounts"}
              ref={(el) => { paneRefs.current.accounts = el; }}
            >
              <h2 className="st-pane-h">{t("settings.navAccounts")}</h2>
              <p className="st-pane-sub">{t("settings.paneAccountsSub")}</p>

              {/* 帳號 */}
              <div className="settings-sec-title settings-sec-title--first">
                <Users size={14} strokeWidth={2} />
                帳號
              </div>
              <AccountsEditor />

              {/* 訂閱費用 */}
              <div className="settings-sec-title">
                <ChartColumn size={14} strokeWidth={2} />
                {t("settings.subsTitle")}
              </div>
              <div className="settings-subs-hint">{t("settings.subsHint")}</div>
              {subsRows.map((row, i) => (
                <div key={i} className="settings-rrow">
                  <input
                    className="settings-input settings-subs-name"
                    placeholder={t("settings.name")}
                    value={row.name}
                    onChange={(e) => {
                      setSubsError(null);
                      setSubsRows((rows) => rows.map((r, j) => j === i ? { ...r, name: e.target.value } : r));
                    }}
                  />
                  <input
                    className="settings-input settings-subs-cost"
                    type="number"
                    min="0"
                    step="0.01"
                    placeholder={t("settings.monthlyCost")}
                    value={row.monthly_cost}
                    onChange={(e) => {
                      setSubsError(null);
                      setSubsRows((rows) => rows.map((r, j) => j === i ? { ...r, monthly_cost: e.target.value } : r));
                    }}
                  />
                  <button
                    className="settings-del"
                    aria-label={t("settings.remove")}
                    onClick={() => {
                      setSubsError(null);
                      setSubsRows((rows) => rows.filter((_, j) => j !== i));
                    }}
                  >
                    <Trash2 size={15} strokeWidth={1.75} />
                  </button>
                </div>
              ))}
              {subsError && <div className="settings-error">{subsError}</div>}
              <div className="settings-add-row">
                <button
                  className="settings-btn-ghost"
                  onClick={() => setSubsRows((rows) => [...rows, { name: "", monthly_cost: "" }])}
                >
                  {t("settings.add")}
                </button>
                <button
                  className="settings-btn-primary"
                  onClick={async () => {
                    setSubsError(null);
                    const result = validateSubscriptions(subsRows);
                    if (!result.ok) {
                      setSubsError(result.error === "name" ? t("settings.errName") : t("settings.errCost"));
                      return;
                    }
                    try {
                      await saveSubscriptions(result.value);
                    } catch (e) {
                      setSubsError(t("settings.errSave", { msg: e instanceof Error ? e.message : String(e) }));
                    }
                  }}
                >
                  {t("settings.save")}
                </button>
              </div>
            </section>

            <section
              className="st-pane"
              data-pane="memory"
              hidden={active !== "memory"}
              ref={(el) => { paneRefs.current.memory = el; }}
            >
              <h2 className="st-pane-h">{t("settings.navMemory")}</h2>
              <p className="st-pane-sub">{t("settings.paneMemorySub")}</p>

              {/* 記憶層 KMS 根目錄 */}
              <div className="settings-sec-title settings-sec-title--first">
                <Brain size={14} strokeWidth={2} />
                {tMem("settings.kmsRoot")}
              </div>
              <div className="settings-subs-hint">{tMem("settings.kmsRootHint")}</div>
              {kmsError && <div className="settings-error">{kmsError}</div>}
              <div className="settings-add-row">
                <input
                  className="settings-input"
                  placeholder={tMem("settings.kmsRootPlaceholder")}
                  value={kmsRoot}
                  onChange={(e) => {
                    setKmsError(null);
                    setKmsRoot(e.target.value);
                  }}
                />
                <button
                  onClick={async () => {
                    const p = await pickDirectory();
                    if (p) {
                      setKmsError(null);
                      setKmsRoot(p);
                    }
                  }}
                  className="settings-btn-ghost"
                >{tMem("settings.browse")}</button>
                <button
                  className="settings-btn-primary"
                  onClick={async () => {
                    if (port == null) return;
                    setKmsError(null);
                    try {
                      await putKmsRoot(port, kmsRoot.trim());
                      await loadConfig(); // 回讀讓 config.kms_root 與其他面板同步
                    } catch (e) {
                      setKmsError(tMem("settings.saveError", { msg: e instanceof Error ? e.message : String(e) }));
                    }
                  }}
                >
                  {tMem("settings.save")}
                </button>
              </div>
            </section>

            <section
              className="st-pane"
              data-pane="ops"
              hidden={active !== "ops"}
              ref={(el) => { paneRefs.current.ops = el; }}
            >
              <h2 className="st-pane-h">{t("settings.navOps")}</h2>
              <p className="st-pane-sub">{t("settings.paneOpsSub")}</p>

              {/* 開發環境（票 29）：共通設置與範本兩張常用卡 + 重跑引導 */}
              <DevEnvSection
                port={port}
                accounts={config?.accounts ?? {}}
                onRerunOnboarding={onRerunOnboarding}
                onPendingChange={setDevPending}
              />

              {/* 備份（票 02）：常駐顯示備份位置與其狀態。刻意不自動備份、不提醒——
                  這是「有一個固定的落腳處」而不是「催使用者」。 */}
              <BackupCard port={port} onBusyChange={onBackupBusy} />

              {/* 還原（票 09）：接在備份卡下面——選備份包、展開到獨立位置、看差異報告。
                  **不寫現役目錄**是這個功能的核心約束（ADR-0004），不是保守的預設值。 */}
              <RestoreCard port={port} accounts={config?.accounts ?? {}}
                           onResumeMigration={onResumeMigration} onBusyChange={onRestoreBusy} />
              <VaultCard />
            </section>
          </div>
        </div>

      </div>
    </div>
  );
}
