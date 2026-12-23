"""調度功能的所有上限數值。集中一處，判斷端一律從這裡取。"""
from __future__ import annotations

MAX_PER_RUN = 3                  # 一輪同時的工作分頁
MAX_TOTAL = 6                    # 所有輪合計
TITLE_MAX = 80
BRIEF_MAX = 8000                 # 交接內容，以字元計
REQUEST_MAX_BYTES = 64 * 1024    # 單一請求檔
PROPOSALS_MAX = 50               # 每一輪一次最多讀幾個提案
INBOX_MAX = 20
LAUNCH_BATCH_MAX = 6
NAMES_MAX = 2000                 # 超過就不回完整檔名清單
