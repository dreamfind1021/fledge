"""調度功能的所有上限數值。集中一處，判斷端一律從這裡取。"""
from __future__ import annotations

MAX_PER_RUN = 3                  # 一輪同時的工作分頁
MAX_TOTAL = 6                    # 所有輪合計
TITLE_MAX = 80                   # 收件匣與提案的標題
MANUAL_NAME_MAX = 12             # 使用者自己開總調度時取的名字；分頁列要放得下
SESSION_TITLE_CHARS = 40         # 分頁名稱裡標題只取前面這麼多字
BRIEF_MAX = 8000                 # 交接內容，以字元計
MANUAL_TEXT_MAX_CHARS = 131_072  # 使用者寫的兩格，一次請求最多收這麼多字元；只防塞進超大的內容
REQUEST_MAX_BYTES = 128 * 1024   # 單一請求檔；要裝得下用 ASCII 跳脫寫成的 BRIEF_MAX 個 emoji
PROPOSALS_MAX = 50               # 每一輪一次最多讀幾個提案
INBOX_MAX = 20
LAUNCH_BATCH_MAX = 6
NAMES_MAX = 2000                 # 超過就不回完整檔名清單
