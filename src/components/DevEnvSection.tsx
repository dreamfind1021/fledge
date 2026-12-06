import { useTranslation, Trans } from "react-i18next";
import { CommonConfigCard } from "./CommonConfigCard";
import { TemplateCard } from "./TemplateCard";
import "./Onboarding.css";   // 兩張卡用的 b4-* 樣式住在這裡（精靈沒掛載時也要有）

interface AccountInfo {
  config_dir: string;
  label: string;
}

interface DevEnvSectionProps {
  port: number | null;
  accounts: Record<string, AccountInfo>;
  /** 重開全屏精靈。由 App 持有 modal 狀態，這裡只負責通知。 */
  onRerunOnboarding: () => void;
  /** 共通設置卡偵測到的待處理項目數；由 Settings 掛在「環境與備份」分類按鈕上。 */
  onPendingChange: (count: number) => void;
}

/** 設定頁「環境與備份」分類裡的開發環境區（票 29）：日常會反覆用到的兩張卡＋重跑引導入口。
 *
 * 這是票 22 定案「中途離開不再自動彈」的配套出口——沒有這一區，中途離開精靈的使用者就沒有回頭路。
 *
 * **卡片即使分類被隱藏也照樣掛著**：分類被隱藏時，待處理數仍要能偵測——數字掛在分類按鈕上，
 * 等使用者點進分類才數等於那個數字永遠遲到一步（得先點進去才知道該不該點進去）。兩張卡在載入
 * 階段都只做唯讀探測，代價是開設定頁時多幾次本機檔案系統檢查。 */
export function DevEnvSection({ port, accounts, onRerunOnboarding, onPendingChange }: DevEnvSectionProps) {
  const { t } = useTranslation("onboarding");

  return (
    <div>
      {/* 同一個元件，兩處掛載——設定頁版多了逐項授權（spec-b4 定案 8：精靈不給破壞性授權）。
          onPendingChange 是 Settings 傳來的 state setter、引用穩定，**原樣轉傳、不在中間包函式**：
          卡片的回報 effect 依賴它，每 render 包一層新函式會讓回報反覆重跑 */}
      <CommonConfigCard
        port={port}
        accounts={accounts}
        allowOverwrite
        onPendingChange={onPendingChange}
      />
      <TemplateCard port={port} />
      <p className="b4-hint">
        <Trans
          t={t}
          i18nKey="st.rerunHint"
          components={{ rerun: <button type="button" className="st-link" onClick={onRerunOnboarding} /> }}
        />
      </p>
    </div>
  );
}
