"""調度請求的文字規則與解析。

請求檔由別的程式寫入，可能是任何 bytes、任何 JSON 值。這裡的函式一律不拋例外，
問題用判別碼回報；一個壞檔不能讓整個面板的回應失敗。
"""
from __future__ import annotations

import json
import unicodedata
from dataclasses import dataclass

from fledge_sidecar.dispatch import limits

# 控制字元、surrogate、行／段落分隔、格式字元（含雙向控制字：畫面順序會跟實際內容不同）
_BANNED_CATEGORIES = frozenset({"Cc", "Cs", "Zl", "Zp", "Cf"})
# Cf 以外看不見的字（Unicode 的 Default_Ignorable_Code_Point）。寫死範圍而不只靠類別：
# 不同 Python 版本的 Unicode 資料不同，尚未指定的碼位不屬於 Cf
_INVISIBLE_RANGES = (
    (0x034F, 0x034F), (0x115F, 0x1160), (0x17B4, 0x17B5), (0x180B, 0x180F), (0x2060, 0x206F),
    (0x3164, 0x3164), (0xFE00, 0xFE0F), (0xFFA0, 0xFFA0), (0xFFF0, 0xFFF8), (0x1BCA0, 0x1BCA3),
    (0x1D173, 0x1D17A), (0xE0000, 0xE0FFF),
)
# 組成表情符號要用的兩個（連接符、彩色樣式選擇符），唯一的例外
_EMOJI_JOINERS = frozenset("\u200d\ufe0f")
_LINE_BREAKS = frozenset("\n\r\u2028\u2029")


@dataclass(frozen=True)
class Request:
    id: str
    project: str
    title: str
    # 被擋下的請求（problem 非 None），brief 可能含孤立的 surrogate（不能直接編成 UTF-8 的
    # 半個字元），輸出成 JSON 前要處理
    brief: str
    problem: str | None


def _is_banned(char: str) -> bool:
    if char in _EMOJI_JOINERS:
        return False
    if unicodedata.category(char) in _BANNED_CATEGORIES:
        return True
    return any(first <= ord(char) <= last for first, last in _INVISIBLE_RANGES)


def line_problem(value: object, max_len: int) -> str | None:
    """單行標題的檢查；None＝合格。"""
    if not isinstance(value, str) or not value.strip():
        return "empty"
    if len(value) > max_len:
        return "too_long"
    # 換行本身也是控制字元，要先判，回報才分得出來
    if any(char in _LINE_BREAKS for char in value):
        return "multiline"
    if any(_is_banned(char) for char in value):
        return "control"
    # 標題會進工作分頁的名稱：開頭像指令、或含檔案引用與指令語法的一律不收
    if "@" in value or "`" in value or value.lstrip().startswith(("/", "!", "#")):
        return "special"
    return None


def display_text(value: object, max_len: int) -> str:
    """不合格的標題只供顯示用：拿掉禁用字元，超長截斷（含「…」不超過 max_len）。"""
    if not isinstance(value, str):
        return ""
    cleaned = "".join(char for char in value if not _is_banned(char))
    if len(cleaned) <= max_len:
        return cleaned
    return cleaned[:max_len - 1] + "…"


def _brief_problem(brief: str) -> str | None:
    if not brief.strip():
        return "brief_empty"
    if len(brief) > limits.BRIEF_MAX:
        return "brief_too_long"
    if any(char not in "\n\t" and _is_banned(char) for char in brief):
        return "brief_has_control"
    return None


def _usable_project(value: object) -> bool:
    # 空字串交給後面當路徑解析會變成目前資料夾；NUL 與 surrogate 不可能是可用的路徑
    return (isinstance(value, str) and bool(value.strip())
            and not any(char == "\0" or unicodedata.category(char) == "Cs" for char in value))


def parse_request(file_id: str, data: bytes, *, needs_project: bool) -> Request:
    """解析一個請求檔。多個問題並存時回第一個：編號、標題、交接內容、專案。

    inbox 的請求沒有專案（`needs_project=False`），寫了也忽略。"""
    unreadable = Request(file_id, "", "", "", "unreadable")
    try:
        # 自己解碼：直接把 bytes 交給 json.loads 會自動接受 UTF-16／32
        body = json.loads(data.decode("utf-8"))
    except (ValueError, RecursionError):
        return unreadable
    if not isinstance(body, dict):
        return unreadable

    raw_title = body.get("title")
    title_problem = line_problem(raw_title, limits.TITLE_MAX)
    title = raw_title if title_problem is None else display_text(raw_title, limits.TITLE_MAX)

    raw_brief = body.get("brief")
    brief = raw_brief.replace("\r\n", "\n") if isinstance(raw_brief, str) else ""

    project = ""
    project_problem = None
    if needs_project:
        if _usable_project(body.get("project")):
            project = body["project"]
        else:
            project_problem = "project_missing"

    if body.get("id") != file_id:
        problem: str | None = "id_mismatch"
    elif title_problem is not None:
        problem = "title_invalid"
    else:
        problem = _brief_problem(brief) or project_problem
    return Request(file_id, project, title, brief, problem)
