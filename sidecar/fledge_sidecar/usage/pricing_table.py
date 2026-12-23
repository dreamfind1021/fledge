"""定價表：自動生成，請勿手改（單位一律 USD per MTok）。

由 `python admin/sync_pricing.py` 從 LiteLLM model_prices_and_context_window.json 重生；
表 key 已套用 pricing.py 的正規化（剝日期後綴），故等同 runtime 查表用的 key。
計價公式與正規化在 pricing.py；刻意偏離上游的項目與理由記在 pricing.py 的 PINNED / EXCLUDED。
"""
from __future__ import annotations

# <生成日期>.<表內容 sha256 前 8 碼>：內容一變就變，改表不可能忘記遞增。
# cache.py 只做相等比對，不解析內容。
TABLE_VERSION = "2026-12-23.5f317a72"

# Claude：(input, output, cache_5m_write, cache_1h_write, cache_read)——三層 cache 存
# 上游真價而非倍率（倍率只對現行世代成立，claude-3-haiku 實為 1.2x/0.12x）；
# 上游缺哪層才由 sync 用 1.25x/2x/0.1x 推導。
CLAUDE_PRICING: dict[str, tuple[float, float, float, float, float]] = {
    "claude-fable-5": (10.0, 50.0, 12.5, 20.0, 1.0),
    "claude-fable-5-1": (10.0, 50.0, 12.5, 20.0, 0.25),
    "claude-fable-5-2": (8.0, 40.0, 10.0, 16.0, 0.2),
    "claude-haiku-4-5": (1.0, 5.0, 1.25, 2.0, 0.1),
    "claude-haiku-5-5": (0.1, 0.5, 0.125, 0.2, 0.01),
    "claude-mythos-5": (10.0, 50.0, 12.5, 20.0, 1.0),
    "claude-mythos-5-1": (10.0, 50.0, 12.5, 20.0, 0.25),
    "claude-mythos-5-2": (8.0, 40.0, 10.0, 16.0, 0.2),
    "claude-mythos-preview": (10.0, 50.0, 12.5, 20.0, 1.0),
    "claude-opus-4-5": (5.0, 25.0, 6.25, 10.0, 0.5),
    "claude-opus-4-6": (5.0, 25.0, 6.25, 10.0, 0.5),
    "claude-opus-4-7": (5.0, 25.0, 6.25, 10.0, 0.5),
    "claude-opus-4-8": (5.0, 25.0, 6.25, 10.0, 0.5),
    "claude-opus-5": (5.0, 25.0, 6.25, 10.0, 0.5),
    "claude-opus-5-5": (4.0, 20.0, 5.0, 8.0, 0.2),
    "claude-opus-5-6": (4.0, 20.0, 5.0, 8.0, 0.2),
    "claude-sonnet-4-5": (3.0, 15.0, 3.75, 6.0, 0.3),
    "claude-sonnet-4-6": (3.0, 15.0, 3.75, 6.0, 0.3),
    "claude-sonnet-5": (2.0, 10.0, 2.5, 4.0, 0.2),
    "claude-sonnet-5-5": (2.0, 10.0, 2.5, 4.0, 0.1),
    "claude-sonnet-5-6": (2.0, 10.0, 2.5, 4.0, 0.1),
}

# Claude 依單次請求 prompt 長度分段的價：key → (門檻, 越線後的五欄)。prompt 長度＝input＋
# cache 5m 寫入＋cache 1h 寫入＋cache 讀取，「大於」門檻才用這組，五欄（含 output）整組替換
# 基本價。欄位順序同 CLAUDE_PRICING；來源是上游的 `<欄位>_above_<N>k_tokens`。
CLAUDE_LONG_CONTEXT: dict[str, tuple[int, tuple[float, float, float, float, float]]] = {
    "claude-haiku-5-5": (100000, (0.5, 2.5, 0.625, 1.0, 0.05)),
}

# Codex：(input, cached_input, output)
CODEX_PRICING: dict[str, tuple[float, float, float]] = {
    "gpt-5": (1.25, 0.125, 10.0),
    "gpt-5-chat": (1.25, 0.125, 10.0),
    "gpt-5-chat-latest": (1.25, 0.125, 10.0),
    "gpt-5-codex": (1.25, 0.125, 10.0),
    "gpt-5-mini": (0.25, 0.025, 2.0),
    "gpt-5-nano": (0.05, 0.005, 0.4),
    "gpt-5-pro": (15.0, 1.5, 120.0),
    "gpt-5-search-api": (1.25, 0.125, 10.0),
    "gpt-5.1": (1.25, 0.125, 10.0),
    "gpt-5.1-chat-latest": (1.25, 0.125, 10.0),
    "gpt-5.1-codex": (1.25, 0.125, 10.0),
    "gpt-5.1-codex-max": (1.25, 0.125, 10.0),
    "gpt-5.1-codex-mini": (0.25, 0.025, 2.0),
    "gpt-5.2": (1.75, 0.175, 14.0),
    "gpt-5.2-chat-latest": (1.75, 0.175, 14.0),
    "gpt-5.2-codex": (1.75, 0.175, 14.0),
    "gpt-5.2-pro": (21.0, 2.1, 168.0),
    "gpt-5.3-chat-latest": (1.75, 0.175, 14.0),
    "gpt-5.3-codex": (1.75, 0.175, 14.0),
    "gpt-5.4": (2.5, 0.25, 15.0),
    "gpt-5.4-mini": (0.75, 0.075, 4.5),
    "gpt-5.4-nano": (0.2, 0.02, 1.25),
    "gpt-5.4-pro": (30.0, 3.0, 180.0),
    "gpt-5.5": (5.0, 0.5, 30.0),
    "gpt-5.5-cyber": (12.5, 1.25, 75.0),
    "gpt-5.5-cyber-preview": (12.5, 1.25, 75.0),
    "gpt-5.5-pro": (30.0, 3.0, 180.0),
    "gpt-5.6-cyber": (12.5, 1.25, 75.0),
    "gpt-5.6-luna": (0.2, 0.02, 1.2),
    "gpt-5.6-sol": (5.0, 0.5, 30.0),
    "gpt-5.6-terra": (2.0, 0.2, 12.0),
    "gpt-6-astra": (10.0, 1.0, 50.0),
    "gpt-6-astra-healthcare": (10.0, 1.0, 50.0),
    "gpt-6-astra-law": (10.0, 1.0, 50.0),
    "gpt-6-cyber": (20.0, 2.0, 100.0),
    "gpt-6-luna": (0.1, 0.01, 0.5),
    "gpt-6-luna-healthcare": (0.1, 0.01, 0.5),
    "gpt-6-rosalind": (10.0, 1.0, 50.0),
    "gpt-6-sol": (2.0, 0.2, 10.0),
    "gpt-6.1-sol": (2.0, 0.1, 10.0),
    "gpt-6.1-sol-healthcare": (2.0, 0.1, 10.0),
    "gpt-6.1-terra": (1.0, 0.05, 5.0),
    "gpt-6.1-terra-healthcare": (1.0, 0.05, 5.0),
    "gpt-6.2-astra": (8.0, 0.4, 40.0),
    "gpt-6.2-astra-healthcare": (8.0, 0.4, 40.0),
    "gpt-6.2-astra-law": (8.0, 0.4, 40.0),
    "gpt-6.2-cyber": (40.0, 2.0, 200.0),
    "gpt-6.2-sol": (2.0, 0.1, 10.0),
    "gpt-6.2-sol-healthcare": (2.0, 0.1, 10.0),
    "gpt-6.3-astra": (8.0, 0.4, 40.0),
    "gpt-6.3-astra-healthcare": (8.0, 0.4, 40.0),
    "gpt-6.3-astra-law": (8.0, 0.4, 40.0),
}
