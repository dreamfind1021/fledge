# Fledge

Claude Code 多帳號桌面工作台（Tauri + React 前端、FastAPI sidecar 後端）：管理一或多個 Claude 帳號的終端機 session、用量觀測、記憶層與開發環境引導。**預設是單一帳號**（`~/.claude`）；多帳號是使用者自己在設定頁加出來的進階用法。

## Accessibility scope

**寫在這裡是給審查者看的**：以下不是疏漏，是記錄在案的產品決定。往後審查請不要重複提。

**不在規劃對象內**（因此不是驗收條件）：

- **螢幕報讀軟體的使用者**。報讀專用的 `aria-expanded` / `aria-pressed` / `aria-selected` / `aria-current` / `aria-label`、以及 heading 與 grouping 語意，一律不要求（2026-09-02 決定）。
- **色覺障礙**。顏色可以是唯一的狀態訊號。待辦總覽的刻度就是這樣做的——「進行中」只用主色（多數主題是橘、櫻花粉是粉）與其餘刻度區分，兩者對比 2.68（2026-09-03 當時）、低於 WCAG 1.4.11 的 3:1，是看過灰階模擬後的知情選擇（2026-09-03 決定）。

**仍然是驗收條件**（受益者包含使用者本人，與上面兩項性質不同）：

- **對比度**。文字 4.5:1、非文字 3:1。防線是 `src/index.contrast.test.ts`（token 本身）與 `src/components/Tasks.contrast.test.ts`（個別規則用的 token）。**淡化不得用 `opacity`**——它把顏色往底色拉，從 token 值算不出來，白名單機制見前者。
- **鍵盤操作**。`<button>` 而非可點擊 `div`、Enter/Space、Tab 可達、焦點不被收合吞掉。
- **`--focus` ring 可見性**、**重要狀態文字化**。

**淺色主題的例外**（冷調灰、柔潤黃，2026-09-29 票 07，spec `docs/planning/daylight-themes-design.md` §12.1；櫻花粉 2026-10-03 沿用）：
五個功能色（`--primary`、`--session`、`--ai`、`--warning`、`--error`）每個主題都用同一組亮色，是使用者看過 demo 後的決定（票 40 的兩個深色主題沿用）。
**例外是櫻花粉的主色**：用使用者給的色票 `#FBCEE1` 本身，按鈕上的字與焦點框跟著換色相（spec `docs/superpowers/specs/2026-10-03-cherry-blossom-theme-design.md` §3.2）。
拿來**寫字**的地方用深一階的 `--X-text`，文字 4.5:1 照常是驗收條件；但**非文字**——狀態點、圖示、按鈕底色對背景、圖表——
在淺色主題低於 3:1（薄荷綠約 1.6、黃約 1.5、琥珀約 1.9、紫約 2.1），**焦點框**（`--focus`＝琥珀 60%）只有約 1.5（午夜藍是 3.85），
帳號色點約 2.4。使用者看過數字與「狀態點、焦點框加深」的選項後選擇**全部知情接受**。
櫻花粉的主色更淡：對側欄約 1.30、對選中的列約 1.05、待辦進度條「進行中」那段對空軌道約 1.05；焦點框改用比主色深的粉，約 1.59（與冷調灰、柔潤黃同級）。
使用者看過 demo 與數字後同樣知情接受（2026-10-03，櫻花粉 spec §4）。接受的是「偏淡」：**焦點框在任何一處看不見，仍算鍵盤操作驗收失敗**。
規則層的對比測試因此把「功能色畫的非文字」只放在深色主題那一組，淺色不驗（例如 `Tasks.contrast.test.ts` 的 `FUNCTIONAL_NONTEXT`）。
**終端機的最低文字對比**（2026-09-30 真機驗收後追加，spec §12.5）：淺色主題開 xterm 的 `minimumContrastRatio: 4.5`（`--term-min-contrast`；午夜藍是 1＝不調色）。
起因是 Claude Code 深色主題用 RGB 寫死的次要字 `#999999`，在淺色終端機底上約 2.5，Fledge 的 token 管不到。xterm 會把前景對底色不到 4.5 的字調到 4.5（淡字 SGR 2 只要 2.25；方塊、框線字元不調）。
代價是 Claude Code 刻意畫淡的字與閃爍提示在淺色主題下變得不明顯——使用者選擇併進票 07。
**淡字屬性（SGR 2）不在救援範圍**：預設字色的淡字（claude-hud 的標籤就是這種）在淺色主題約 3.3（午夜藍 4.46）——WebGL 對淡字只要求一半門檻、判定為夠之後再打 50% 透明（`DIM_OPACITY` 寫死 0.5，沒有選項），DOM 繪製則用 CSS 把預設字色直接畫成 50%。指定色的淡字、選取中的淡字（WebGL 選取會清掉淡字旗標）兩種繪製算法不同，不在這個數字的範圍內。Fledge 程式改不到，使用者知情接受。
claude-hud 狀態列的標籤原本就是這種淡字，2026-09-30 使用者選擇改 claude-hud 自己的設定（`~/.claude/plugins/claude-hud/config.json` 的 `"colors": {"label": "#757880"}`＝午夜藍淡字實際畫出來的色，午夜藍不變、淺色被調到 4.5），不是 Fledge 的程式。
終端機**選中的**彩色字：原色對選取色約 3:1（ANSI 16 色對終端機底調在剛好 4.5，任何比底色深的選取色都會壓低它們；午夜藍現況是 xterm 預設的半透明白，最低 1.35）。使用者看過「選中時字一律變深色（約 10:1，但看不出原本的顏色）」的選項後選擇保留原色；開了最低對比之後，xterm 在兩種繪製下都會把選中的字對選取色調到 4.5（變深；xterm 逐 RGB 通道等比例縮小，色相大致保留，不是嚴格保證）。`index.contrast.test.ts` 對原色仍只擋到 3:1（防選中就看不見）。
選取到**反白**的字（前景、背景對調顯示的字，例如 TUI 的選中列）：平常的 WebGL 繪製會被最低對比調到 4.5（它先把反白的前景解成實際色再算）；退回 DOM 繪製時約 1.5（午夜藍 2.6）——xterm 的 DOM 繪製對「反白＋預設色」拿錯對照色、判定為夠而不調（依 xterm 6 原始碼，`DomRendererRowFactory`）。DOM 在 WebGL 載入失敗或繪圖環境遺失時接手：遺失一次，切回那個分頁時重試 WebGL；60 秒內遺失 3 次，這次開著的期間都用 DOM。DOM 下的 1.5 使用者知情接受。**`Terminal.tsx` 的 `ENABLE_WEBGL` 若改成 false，這條前提就不成立，要回頭處理。**

**已經寫進程式的不必拆。** 例如 `TasksList.tsx` 的三態記號（空心方／實心方／打勾）當初是照「顏色不得為唯一訊號」做的，留著沒有壞處；改的是「往後還要不要照這條驗收」，不是「把做好的拆掉」。

## Language

### 帳號與共通設置

**Account（帳號）**:
Fledge 登記的一個 Claude 帳號身分，由 key、config_dir（該帳號的 Claude 設定目錄）與顯示 label 組成。
_Avoid_: user、profile

**Source account（主帳號）**:
共通設置中實體檔案的持有者；其他帳號的共通項以 symlink 指向它。由呼叫端顯式指定，非持久狀態。
_Avoid_: canonical account、primary account、主帳戶

**Target account**:
共通設置中在自己 config_dir 內建 symlink 指向 source account 的帳號。
_Avoid_: secondary account、次帳號

**Common config entry（共通設置項）**:
帳號間共用的單一設定項（如 commands、plugins、skills、settings.json、CLAUDE.md），各有共享方式（symlink 或 copy）。
_Avoid_: shared file、sync item

**Canonical（路徑語意）**:
僅指路徑正規化（expand→absolute→resolve symlink）。不用於描述帳號角色——帳號角色用 source/target。

### 啟動

**Splash（啟動畫面）**:
每次啟動時蓋在主視窗內的品牌畫面（webview 內 overlay，非獨立視窗）。蓋住整段啟動序列，到「序列跑完且滿足最短顯示時間」才淡出——淡出瞬間底下已是可用的 UI。**只在 app 啟動出現一次**：淡出後即使後端斷線重啟也不再現（那走頂部 banner）。啟動失敗時就地轉為錯誤態並提供重試，不交還給底下的空殼 UI。
_Avoid_: loading 畫面（它是品牌展示，不只是等待指示）、開機畫面

**Startup sequence（啟動序列）**:
從取得 sidecar port 到 app 可用的整串步驟（port → token → health → 設定 → 專案清單／首次引導）。是**可重跑的單一單元**，不是散在元件生命週期裡的一次性副作用——重試就是重跑它。
_Avoid_: 初始化、boot（後者在本專案指 Tauri 進程啟動）

### 引導與設置

**First run（首次啟動）**:
Fledge 尚未落地任何使用者設定的狀態。**第一次寫入設定即永久離開此狀態**，即使引導尚未走完——引導的完成度不屬於這個狀態。
_Avoid_: 未初始化、首次安裝（後者指的是應用程式本身）

**Onboarding wizard（引導精靈）**:
首次啟動時的線性容器，只負責把使用者帶到「最低可用」。不持久化「走到第幾步」；離開後由設定頁接手。
_Avoid_: setup wizard（與設定頁混淆）

**Setup card（設置卡）**:
引導精靈與設定頁共用的自包含設置單元（環境偵測、登入、共通設置、範本部署…）。現況一律**即時偵測**、不落存；「使用者主動略過」只存在於當次畫面。
_Avoid_: step（步是精靈的分頁，卡是內容單元）、區塊

### 備份與還原

**Claude ecosystem（Claude 生態）**:
所有登記帳號的 `config_dir` 內容總和——使用者真正的資產所在。與 Fledge 自身相對：Fledge 重裝後導入設定檔即可復原，生態一旦丟失無法再生。
_Avoid_: Claude 設定（低估了它的份量）、使用者資料（範圍過寬）

**Asset（資產）**:
隨使用累積、丟了就再也回不來的東西：使用者寫的 skill 與腳本、指令歷史、session 歷史、對話中貼入的圖片。備份的唯一目標。
_Avoid_: 重要檔案（沒有判準）、設定（只涵蓋其中一小部分）

**Runtime state（執行期狀態）**:
只在程序執行期間有意義的東西：鎖、pid 註冊、session 環境變數腳本、shell 快照。重啟即重生，備份它反而會在還原時製造衝突。
_Avoid_: 暫存檔（與 cache 混淆）

**Cache（快取）**:
可從上游重新取得或重新計算的副本：變更日誌、遙測佇列、統計快取。與 runtime state 的差別在於「重生的來源在外部」。
_Avoid_: 暫存檔

**Backup bundle（備份包）**:
一次備份的產物，涵蓋當下所有帳號的資產，帶時間戳。**永不含憑證**——憑證要嘛在 Keychain（拿不到），要嘛是明確排除的檔案。備份包因此可以自由存放，但仍含使用者識別資訊，不可公開。
_Avoid_: 快照（snapshot 在本專案指 UI 的偵測結果，見共通設置卡）、封存

**Restore（還原）**:
把備份包展開成可檢視的形式，**不寫現役目錄**——展開到獨立位置並產出差異報告，由使用者決定搬什麼回去。
_Avoid_: 匯入、覆蓋（後者正是本專案刻意不做的事）

**Migration（移機）**:
把備份包的資產實際寫進**新機器的現役目錄**，是 restore 的下一步而非同義詞。與 restore 的分界很硬：
restore 沒有寫入現役目錄的能力（`backup/restore.py` 檔頭的不變式），migration 有，且只有它有。
_Avoid_: 還原（會混淆「展開來看」與「裝回去」這兩件性質完全不同的事）

**Staging（展開目錄）**:
備份包解開後的獨立位置（`~/.claude-restore-<時間戳>`）。**全程唯讀**——migration 從這裡讀、往現役
目錄寫，不回頭改它。備份包本身因此永遠是原狀退路。
_Avoid_: 暫存目錄（與 runtime state 混淆）、解壓目錄

**Landing spot（授權落點）**:
使用者**逐項確認過**的寫入目標：每個帳號的 `config_dir`、每個帳號外資產的落點。備份包的 manifest
只能產生建議值，**不能授權目的地**——確認過的才算數。
_Avoid_: 目標路徑（沒表達出「經過授權」這層）

**Node（節點）**:
staging 內的一個待安裝物件——目錄、一般檔或 symlink。`install` 的結果、symlink 的依賴判定、
provenance journal 的記錄單位都是 node。
_Avoid_: 檔案（漏掉目錄與 symlink）、項目

**Provenance journal（發布簿記）**:
記錄「哪些 node 確實由本次 migration 發布」的檔案，放 `~/.fledge/`（不放 staging，那是唯讀；也不放
現役目錄，那是使用者的）。兩個用途：symlink 依賴判定（只認自己裝過的目標），以及「這次移機還沒
收尾」的訊號。**install 完整成功後才刪除。**
_Avoid_: log（它是判定依據不是紀錄）、manifest（那是備份包裡的東西）

**四個 outcome**:
`installed`＝本次確實寫進去了；`skipped`＝現役已有同名物件，**我們沒動它**（好事，不需要行動）；
`excluded`＝我們刻意不處理或判定不安全（`.claude.json`、指向未授權目標的 symlink、未對應的專案）；
`failed`＝該裝但沒裝成（可重跑）。**只有 `excluded` 與 `failed` 需要使用者行動**，報告的分層依此而定。
_Avoid_: 把 `skipped` 與 `excluded` 混用（前者是「你的東西受保護」，後者是「有東西沒帶過來」）

### 用量與計價

**等價 API 價值（equivalent API value）**:
把用量按第一方 API 定價換算出的金額。使用者跑的是訂閱制、不實際付這筆錢——它衡量的是「這些用量若走 API 要值多少」，也是 Net ROI 的分子（等價 API 價值 − 訂閱月費）。因此價基取**標準價**而非限時促銷價：跨月可比比貼近當下帳單重要。
_Avoid_: 成本、花費（兩者都暗示真的付了錢）

**價格帶（price band）**:
一組共用同一份定價的模型。同系列的不同尺寸／tier 是**各自獨立的價格帶**，不是彼此的近似值——`gpt-5.4-pro` 與 `gpt-5.4` 差 12 倍、`-nano` 與全尺寸差 25 倍。因此模型名查不到定價時不得往同系列靠，寧可標示為未收錄。
_Avoid_: 模型等級、系列（後者指命名家族，與定價無關）

**釘住價（pinned price）**:
刻意不跟隨上游、由我們自行決定的定價項，附理由記在 `pricing.py` 的 `PINNED`。與「上游還沒收錄」不同：釘住是主動選擇，不是落後。
_Avoid_: 覆寫、硬編碼（後者暗示沒有理由）

**未收錄定價（missing pricing）**:
模型名不在定價表內的狀態，該筆用量計 0 並在面板標示。這是刻意的：寧可標示不完整，也不用近似價默默算錯。
_Avoid_: 查無定價（讀起來像故障）、低估（那些 token 是算 0，不是算少）

### 地端 AI 工作站

**保險室（vault）**:
地端 AI 工作站的敏感處理模式。Fledge 只經 `status --json` 問它現在是不是在保險室裡，不讀保險室裡的內容。
_Avoid_: 安全模式、沙箱模式

**保險室 Pi（vault Pi）**:
經地端 AI 工作站開的 Pi（`scripts/agent.py pi --workspace`），它能碰什麼、接哪個模型由工作站決定。與「普通 Pi」（直接跑 `pi` 執行檔）相對。
_Avoid_: 安全 Pi、沙箱 Pi

**工作區（vault workspace）**:
保險室 Pi 用的工作區名稱，規則 `[a-z0-9][a-z0-9-]{0,31}`；從專案資料夾名自動轉、或使用者手動取（存在 `project_overrides[路徑].vault_workspace`）。**不是專案資料夾**：保險室 Pi 看不到專案的檔。
_Avoid_: 專案、workspace folder

**問路（Pi route）**:
按 Pi 時後端判斷該開普通或保險室 Pi 的那一步；開分頁時再判斷一次，兩次不同就拒絕（`pi_route_changed`）。
_Avoid_: 偵測模式（它不持續偵測，只在按下時問）
