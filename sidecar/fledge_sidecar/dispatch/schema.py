"""調度請求的文字規則與解析。

請求檔由別的程式寫入，可能是任何 bytes、任何 JSON 值。這裡的函式一律不拋例外，
問題用判別碼回報；一個壞檔不能讓整個面板的回應失敗。
"""
from __future__ import annotations

import json
import re
import unicodedata
from dataclasses import dataclass
from functools import lru_cache

from fledge_sidecar.dispatch import limits

# 控制字元、surrogate、行／段落分隔、格式字元（含雙向控制字：畫面順序會跟實際內容不同）
_BANNED_CATEGORIES = frozenset({"Cc", "Cs", "Zl", "Zp", "Cf"})
# Cf 以外看不見的字（Unicode 的 Default_Ignorable_Code_Point）。寫死範圍而不只靠類別：
# 不同 Python 版本的 Unicode 資料不同，尚未指定的碼位不屬於 Cf
_INVISIBLE_RANGES = (
    (0x034F, 0x034F), (0x115F, 0x1160), (0x17B4, 0x17B5), (0x180B, 0x180F), (0x2060, 0x206F),
    (0x3164, 0x3164), (0xFE00, 0xFE0F), (0xFFA0, 0xFFA0), (0xFFF0, 0xFFFC), (0x1BCA0, 0x1BCA3),
    (0x1D173, 0x1D17A), (0xE0000, 0xE0FFF),
    # 這一段不在那份清單裡：系統保留給字型轉換的提示字元。上面 0xFFF0 那段也多收了物件替代字元 U+FFFC。
    # 兩者在畫面上都沒有寬度、也沒有墨水
    (0xF850, 0xF87F),
    # 永遠不會指定給任何字的碼位：這一段，加上每一面的最後兩個（在 `_is_banned` 裡判斷，列成範圍會變慢）
    (0xFDD0, 0xFDEF),
)
# 組成表情符號要用的兩個，單獨看也是看不見的字，只在表情裡放行
_JOINER, _COLOR_STYLE = "\u200d", "\ufe0f"
# 前後可以有上面兩個字的：一般符號與表情所在的區塊，含留給以後新表情的位置。寫死範圍、不問字元類別：
# 不同 Python 版本的 Unicode 資料不同，同一份請求會一版合格、一版被擋
_EMOJI_RANGES = (
    (0x00A9, 0x00A9), (0x00AE, 0x00AE), (0x203C, 0x203C), (0x2049, 0x2049), (0x2122, 0x2122),
    (0x2139, 0x2139), (0x2190, 0x27BF), (0x2900, 0x297F), (0x2B00, 0x2BFF), (0x3030, 0x3030),
    (0x303D, 0x303D), (0x3297, 0x3297), (0x3299, 0x3299), (0x1F000, 0x1FAFF), (0x1FC00, 0x1FFFD),
)
_BRAILLE_BLANK = "\u2800"          # 類別是符號，畫面上卻是空白
_SHOWN = re.compile(rf"[^\s{_JOINER}{_COLOR_STYLE}{_BRAILLE_BLANK}]")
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


def _is_blank(text: str) -> bool:
    """畫面上看起來是空的，不只是空字串。"""
    return _SHOWN.search(text) is None


@lru_cache(maxsize=16_384)
def _is_banned(char: str) -> bool:
    code = ord(char)
    if unicodedata.category(char) in _BANNED_CATEGORIES or code & 0xFFFE == 0xFFFE:
        return True
    return any(first <= code <= last for first, last in _INVISIBLE_RANGES)


def _is_emoji_base(char: str) -> bool:
    return any(first <= ord(char) <= last for first, last in _EMOJI_RANGES)


def _is_emoji_joiner(text: str, index: int) -> bool:
    """這個位置是不是表情符號裡的連接符或彩色樣式選擇符。

    別的位置不放行：一長串可以把看不見的內容編進去，畫面上只有一句正常的話。"""
    before, after = text[max(index - 2, 0):index], text[index + 1:index + 2]
    if text[index] == _COLOR_STYLE:
        if before and before[-1] in "0123456789#*":
            return after == "\u20e3"                        # 鍵帽，例如 1️⃣
        return before != "" and _is_emoji_base(before[-1])
    if text[index] == _JOINER:
        joined = before[:-1] if before.endswith(_COLOR_STYLE) else before[-1:]
        return joined != "" and after != "" and _is_emoji_base(joined) and _is_emoji_base(after)
    return False


def _is_banned_at(text: str, index: int) -> bool:
    return _is_banned(text[index]) and not _is_emoji_joiner(text, index)


def has_banned(text: str) -> bool:
    return any(_is_banned_at(text, index) for index in range(len(text)))


def without_banned(text: str) -> str:
    """拿掉看不見的字。切過的文字要再過一次：可能剛好切在組合表情中間。"""
    return "".join(char for index, char in enumerate(text) if not _is_banned_at(text, index))


def line_problem(value: object, max_len: int) -> str | None:
    """單行標題的檢查；None＝合格。"""
    if not isinstance(value, str) or _is_blank(value):
        return "empty"
    if len(value) > max_len:
        return "too_long"
    # 換行本身也是控制字元，要先判，回報才分得出來
    if any(char in _LINE_BREAKS for char in value):
        return "multiline"
    if has_banned(value):
        return "control"
    # 標題會進工作分頁的名稱：開頭像指令、或含檔案引用與指令語法的一律不收
    if "@" in value or "`" in value or value.lstrip().startswith(("/", "!", "#")):
        return "special"
    return None


def check_name(raw: str) -> tuple[str, str | None]:
    """使用者替新的總調度取的名字：（有效的名字, 問題）。看起來是空白的算沒填；有問題時名字是空字串。

    打字當下的檢查與開工都用這一個，兩邊說的才不會不同。"""
    if _is_blank(raw):
        return "", None
    problem = line_problem(raw, limits.MANUAL_NAME_MAX)
    return ("", problem) if problem else (raw, None)


def display_text(value: object, max_len: int) -> str:
    """不合格的標題只供顯示用：拿掉禁用字元，超長截斷（含「…」不超過 max_len）。

    先切再過濾：請求檔可以很大，而且每次輪詢都會重讀。切過的一律以「…」結尾。"""
    if not isinstance(value, str):
        return ""
    head = value[:max_len * 4]
    cleaned = without_banned(head)
    if len(head) == len(value) and len(cleaned) <= max_len:
        return cleaned
    # 可能剛好切在組合表情中間，留下後面沒有東西的連接符，所以再過濾一次
    return without_banned(cleaned[:max_len - 1]) + "…"


def _brief_problem(brief: str) -> str | None:
    if _is_blank(brief):
        return "brief_empty"
    if len(brief) > limits.BRIEF_MAX:
        return "brief_too_long"
    # 先看用到哪些字：每次輪詢都會重讀，一份長內容逐字看位置要好幾毫秒，而幾乎每一份都沒有禁用字元
    suspects = {char for char in set(brief) - {"\n", "\t"} if _is_banned(char)}
    if suspects and any(char in suspects and _is_banned_at(brief, index) for index, char in enumerate(brief)):
        return "brief_has_control"
    return None


def _unix_newlines(text: str) -> str:
    return text.replace("\r\n", "\n")


def check_brief(raw: str) -> tuple[str, str | None]:
    """使用者寫的第一句話：（換行統一過的內容, 問題）。可以不寫，看起來是空白的也算沒寫。"""
    brief = _unix_newlines(raw)
    return ("", None) if _is_blank(brief) else (brief, _brief_problem(brief))


def _usable_project(value: object) -> bool:
    # 空字串交給後面當路徑解析會變成目前資料夾；NUL 與 surrogate 不可能是可用的路徑
    return (isinstance(value, str) and bool(value.strip())
            and not any(char == "\0" or unicodedata.category(char) == "Cs" for char in value))


def parse_request(file_id: str, data: bytes, *, needs_project: bool, checks_body: bool = True) -> Request:
    """解析一個請求檔。多個問題並存時回第一個：編號、標題、交接內容、專案。

    inbox 的請求沒有專案（`needs_project=False`），寫了也忽略。
    `checks_body=False`：不檢查交接內容與專案，原樣交回。它們可以很長，逐字檢查要好幾毫秒；給確定不能
    開工、只要顯示標題或算摘要的用。這時 `problem` 是 None 不代表合格。"""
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
    brief = _unix_newlines(raw_brief) if isinstance(raw_brief, str) else ""

    project = ""
    project_problem = None
    if needs_project:
        raw_project = body.get("project")
        if _usable_project(raw_project) if checks_body else isinstance(raw_project, str):
            project = raw_project
        else:
            project_problem = "project_missing"

    if body.get("id") != file_id:
        problem: str | None = "id_mismatch"
    elif title_problem is not None:
        problem = "title_invalid"
    else:
        problem = (_brief_problem(brief) or project_problem) if checks_body else None
    return Request(file_id, project, title, brief, problem)
