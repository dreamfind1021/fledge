"""調度請求的文字規則與解析：輸入由別的程式寫，任何內容都只能得到判別碼，不能拋例外。"""
import hashlib
import json
import random
import unicodedata
from collections import Counter

import pytest

from fledge_sidecar.dispatch import limits, schema

GOOD = {"id": "p1", "project": "/work/demo", "title": "票 03 可以合入嗎？", "brief": "第一行\n第二行"}


def _data(**override) -> bytes:
    # 用預設的 ASCII 跳脫：孤立 surrogate 只能這樣出現在檔案裡
    return json.dumps({**GOOD, **override}).encode("utf-8")


def _parse(data: bytes, *, needs_project: bool = True) -> schema.Request:
    return schema.parse_request("p1", data, needs_project=needs_project)


@pytest.mark.parametrize("text,want", [("票 03 可以合入嗎？", None), ("", "empty"), ("字" * 80, None), ("字" * 81, "too_long"), ("a\nb", "multiline"),
    ("a\u202eb", "control"), ("a\x1bb", "control"), ("看 @file", "special"), ("跑 `x`", "special"), (" /help", "special"), ("!ls", "special"), ("# x", "special"), ("a/b", None), (None, "empty"), (5, "empty")])
def test_line_problem(text, want):
    assert schema.line_problem(text, 80) == want


@pytest.mark.parametrize("text,want", [
    ("   ", "empty"), ("a\rb", "multiline"), ("a\u2028b", "multiline"), ("a\u2029b", "multiline"),
    ("a\tb", "control"), ("a\x00b", "control"), ("a\x85b", "control"), ("a\ud800b", "control"),
    ("a\u061cb", "control"), ("a\u200bb", "control"), ("a\u200eb", "control"), ("a\u200fb", "control"),
    ("a\u202ab", "control"), ("a\u2066b", "control"), ("a\u2069b", "control"), ("a\ufeffb", "control"),
    ("\u3000/help", "special"), ("a@b", "special"),
    ("👨\u200d👩", None),                      # U+200D 在組合表情裡放行
], ids=["blank", "cr", "u2028", "u2029", "tab", "nul", "nel", "surrogate", "alm", "zwsp", "lrm", "rlm",
        "lre", "lri", "pdi", "bom", "ideographic-space-slash", "at-inside", "zwj"])
def test_line_problem_character_rules(text, want):
    assert schema.line_problem(text, 80) == want


@pytest.mark.parametrize("value,want", [
    (None, ""), (5, ""), (["a"], ""),
    ("a\nb\u202ec\ud800", "abc"),
    ("@`/ 保留", "@`/ 保留"),                  # 只拿掉禁用字元，不套標題的其他規則
    ("字" * 80, "字" * 80),
    ("字" * 81, "字" * 79 + "…"),
], ids=["none", "int", "list", "stripped", "special-kept", "at-limit", "over-limit"])
def test_display_text(value, want):
    assert schema.display_text(value, 80) == want


@pytest.mark.parametrize("raw, expected", [
    ("", ("", None)), (" \u3000 ", ("", None)), (" " * 13, ("", None)),
    ("整理週報資料與寄送提醒信", ("整理週報資料與寄送提醒信", None)), ("ticket-97+99", ("ticket-97+99", None)),
    ("𠮷" * 12, ("𠮷" * 12, None)), (" 前後空白也算 ", (" 前後空白也算 ", None)), ("x" * 13, ("", "too_long")),
    (" " + "x" * 12, ("", "too_long")), ("a\nb", ("", "multiline")),
    ("a\u200bb", ("", "control")), ("看 @x", ("", "special")), ("`x`", ("", "special")), ("/clear", ("", "special")),
], ids=["empty", "blank", "long-blank", "zh12", "ascii12", "astral12", "spaces-kept", "13", "spaces-count", "newline",
        "hidden", "at", "tick", "command"])
def test_check_name(raw, expected):
    assert schema.check_name(raw) == expected


@pytest.mark.parametrize("raw, expected", [
    ("", ("", None)), (" \n\t\r\n\u3000", ("", None)), ("a\r\nb\tc\n", ("a\nb\tc\n", None)),
    ("字" * 8000, ("字" * 8000, None)), ("字" * 8001, ("字" * 8001, "brief_too_long")),
    ("\r\n" * 4000 + "x" * 4000, ("\n" * 4000 + "x" * 4000, None)),       # 換行換過才算字數
    ("a\u200bb", ("a\u200bb", "brief_has_control")), ("a\rb", ("a\rb", "brief_has_control")),
], ids=["empty", "blank", "newlines", "8000", "8001", "crlf-counts-once", "hidden", "lone-cr"])
def test_check_brief(raw, expected):
    assert schema.check_brief(raw) == expected


def test_valid_request():
    raw = json.dumps(GOOD, ensure_ascii=False).encode("utf-8")
    assert _parse(raw) == schema.Request("p1", "/work/demo", "票 03 可以合入嗎？", "第一行\n第二行", None)


def test_duplicate_keys_take_the_last_value():
    # 顯示與開工用的是同一次解析的結果，重複鍵不會讓兩邊看到不同的值
    data = b'{"id": "p1", "project": "/work/demo", "title": "a", "title": "b", "brief": "c"}'
    assert _parse(data).title == "b"


def test_request_ignores_extra_fields():
    extra = {name: f"SENTINEL-{name}" for name in ("model", "account", "permission_mode", "config_dir")}
    request = _parse(_data(**extra))
    # 逐欄比值：只比欄位名稱的話，多出來的內容蓋掉既有欄位時照樣通過
    assert vars(request) == {"id": "p1", "project": "/work/demo", "title": "票 03 可以合入嗎？",
                             "brief": "第一行\n第二行", "problem": None}


def test_inbox_request_ignores_project():
    request = _parse(_data(project="/somewhere/else"), needs_project=False)
    assert (request.project, request.problem) == ("", None)


@pytest.mark.parametrize("value", ["p2", "p1\n", "", None, 1],
                         ids=["other", "newline", "empty", "null", "int"])
def test_request_id_must_match_filename(value):
    request = _parse(_data(id=value))
    assert (request.id, request.problem) == ("p1", "id_mismatch")


@pytest.mark.parametrize("data", [b"{", b"[]", b"\xff", b""])
def test_broken_request_is_unreadable(data):
    assert _parse(data) == schema.Request("p1", "", "", "", "unreadable")


@pytest.mark.parametrize("data", [
    # 要夠深才會拋 RecursionError；門檻隨直譯器版本不同
    b"[" * 1_000_000,
    b'{"id": "p1", "n": ' + b"9" * 10000 + b"}",
    json.dumps(GOOD).encode("utf-16"),
    b"\xef\xbb\xbf" + json.dumps(GOOD).encode("utf-8"),
    b"null", b'"text"', b"5",
], ids=["deep", "huge-int", "utf16", "bom", "null", "string", "number"])
def test_hostile_json_is_unreadable(data):
    assert _parse(data).problem == "unreadable"


@pytest.mark.parametrize("title", [None, 5, "", "跑 `x`", "a\nb", "字" * 81],
                         ids=["null", "int", "empty", "backtick", "multiline", "long"])
def test_invalid_title(title):
    request = _parse(_data(title=title))
    assert request.problem == "title_invalid"
    assert request.title == schema.display_text(title, 80)


def test_brief_limit_counts_characters():
    assert _parse(_data(brief="😀" * 8000)).problem is None
    assert _parse(_data(brief="😀" * 8001)).problem == "brief_too_long"


def test_brief_control_and_newlines():
    ok = _parse(_data(brief="a\r\nb\tc\n"))
    assert (ok.brief, ok.problem) == ("a\nb\tc\n", None)
    for bad in ("a\x1bb", "a\u202eb", "a\x00b", "a\rb", "a\u2028b", "a\ud800b"):
        assert _parse(_data(brief=bad)).problem == "brief_has_control", repr(bad)
    for blank in ("", " \n\t\r\n ", "\u3000", None, 5, ["x"]):
        assert _parse(_data(brief=blank)).problem == "brief_empty", repr(blank)


@pytest.mark.parametrize("project", [None, 5, "", "  ", "/a\x00b", "/a\ud800b"],
                         ids=["null", "int", "empty", "blank", "nul", "surrogate"])
def test_unusable_project(project):
    # 空字串交給後面解析會變成目前資料夾，所以在這裡就擋掉
    request = _parse(_data(project=project))
    assert (request.project, request.problem) == ("", "project_missing")


def test_problem_priority():
    everything = dict(id="p2", title="", brief="", project="")
    assert _parse(_data(**everything)).problem == "id_mismatch"
    del everything["id"]
    assert _parse(_data(**everything)).problem == "title_invalid"
    del everything["title"]
    assert _parse(_data(**everything)).problem == "brief_empty"


# 每一段的頭尾；U+200D 與 U+FE0F 要看前後的字，另外測
_INVISIBLE_EDGES = [
    0x00AD, 0x0600, 0x061C, 0x200B, 0x200C, 0x200E, 0x202A, 0x202E, 0x2066, 0x2069, 0xFEFF,      # Cf
    0x034F, 0x115F, 0x1160, 0x17B4, 0x17B5, 0x180B, 0x180F, 0x2060, 0x2065, 0x206F, 0x3164,
    0xFE00, 0xFE0E, 0xFFA0, 0xFFF0, 0xFFF8, 0xFFFC, 0xF850, 0xF860, 0xF861, 0xF87F, 0x1BCA0, 0x1BCA3, 0x1D173, 0x1D17A,
    0xE0000, 0xE0041, 0xE0FFF,
]


@pytest.mark.parametrize("code", _INVISIBLE_EDGES, ids=[f"U+{code:04X}" for code in _INVISIBLE_EDGES])
def test_invisible_characters_are_banned(code):
    text = f"a{chr(code)}b"
    assert schema.line_problem(text, 80) == "control"
    assert _parse(_data(brief=text)).problem == "brief_has_control"
    assert schema.display_text(text, 80) == "ab"


_EMOJI = {
    "family": "\U0001F468\u200d\U0001F469\u200d\U0001F467", "heart": "\u2764\ufe0f",
    "rainbow-flag": "\U0001F3F3\ufe0f\u200d\U0001F308",
    "astronaut-tone": "\U0001F9D1\U0001F3FD\u200d\U0001F680",
    "eye-bubble": "\U0001F441\ufe0f\u200d\U0001F5E8\ufe0f",
    "heart-fire": "\u2764\ufe0f\u200d\U0001F525", "head-shake": "\U0001F642\u200d\u2194\ufe0f",
    "keycap-1": "1\ufe0f\u20e3", "keycap-hash": "#\ufe0f\u20e3",
    "info": "\u2139\ufe0f", "bangbang": "\u203c\ufe0f", "interrobang": "\u2049\ufe0f",
    "wavy-dash": "\u3030\ufe0f", "part-alternation": "\u303d\ufe0f", "copyright": "\u00a9\ufe0f", "circled-m": "\u24c2\ufe0f",
    "congratulations": "\u3297\ufe0f", "flag-tw": "\U0001F1F9\U0001F1FC", "thumb-tone": "\U0001F44D\U0001F3FD",
    # 直譯器的 Unicode 資料還不認得的新表情：不能因為版本舊就把它擋掉
    "unassigned": "\U0001F9D1\u200d\U0001FAEA\ufe0f",
}


@pytest.mark.parametrize("text", [
    "{}", "請看{}這裡", "done {} thanks", "{0}{0}",
], ids=["alone", "in-chinese", "in-english", "twice"])
@pytest.mark.parametrize("name", _EMOJI)
def test_emoji_is_allowed(name, text):
    text = text.format(_EMOJI[name])
    # 「#」開頭的標題另有規則（像指令），這裡只看表情符號本身
    assert schema.line_problem(text, 80) == ("special" if text.startswith("#") else None)
    assert _parse(_data(brief=text)).problem is None
    assert _parse(_data(brief=text)).brief == text
    assert schema.display_text(text, 80) == text


def test_noncharacters_are_banned():
    """Unicode 永遠不會指定的 66 個碼位：每一面的最後兩個，加上 U+FDD0 到 U+FDEF。"""
    codes = [plane * 0x10000 + low for plane in range(17) for low in (0xFFFE, 0xFFFF)] + list(range(0xFDD0, 0xFDF0))
    assert len(codes) == 66
    assert [hex(code) for code in codes if not schema._is_banned(chr(code))] == []
    assert schema.line_problem("a\uffffb", 80) == "control"
    assert _parse(_data(brief="a\ufdd0b")).problem == "brief_has_control"
    # 緊鄰的都是正常的字
    assert [hex(code) for code in (0xFDCF, 0xFDF0, 0xFFFD, 0x1FFFD, 0x20000) if schema._is_banned(chr(code))] == []


def test_character_rules_do_not_depend_on_the_python_version():
    """發行版是 3.12、開發用 3.14，內建的 Unicode 資料不同。每個字元的判定都要一樣，所以寫死結果，兩版都跑。

    改了規則或換了 Python 版本才會不同：確認差在哪些字，再更新這裡。"""
    def result(rule) -> str:
        return hashlib.sha256(bytes(rule(chr(code)) for code in range(0x110000))).hexdigest()[:16]
    assert {"banned": result(schema._is_banned), "emoji": result(schema._is_emoji_base),
            "shown": result(lambda char: not schema._is_blank(char))} == {
        "banned": "5e2d3140499645f2", "emoji": "29dfa4628b7fd8fa", "shown": "d77ff116c4a5f935"}


@pytest.mark.parametrize("text", ["\U0002EBF0\ufe0f", "\U0002EBF0\u200d\U0002EBF1", "\u1c89\ufe0f", "字\ufe0f"],
                         ids=["new-han-vs16", "new-han-zwj", "new-cyrillic-vs16", "han-vs16"])
def test_letters_new_to_python_are_not_emoji(text):
    assert schema.line_problem(text, 80) == "control"
    assert _parse(_data(brief=text)).problem == "brief_has_control"


@pytest.mark.parametrize("text", ["\u2192\ufe0f", "\u2265\ufe0f", "\u2713\ufe0f", "\u2605\ufe0f", "\u2611\ufe0f"],
                         ids=["arrow", "math", "check", "star", "ballot"])
def test_ordinary_symbols_may_carry_the_color_style(text):
    assert schema.line_problem(text, 80) is None


# 後兩個緊鄰看不見的那幾段，但畫面上看得見：Apple 標誌、替代字元
@pytest.mark.parametrize("text", ["，。！？：；（）「」、", "甲\u3000乙", "甲\uf8ff乙", "甲\ufffd乙"],
                         ids=["fullwidth-punct", "ideographic-space", "apple-logo", "replacement"])
def test_visible_text_is_allowed(text):
    assert schema.line_problem(text, 80) is None
    assert _parse(_data(brief=text)).problem is None
    assert schema.display_text(text, 80) == text


_HIDDEN_BITS = "".join("\u200d" if bit == "0" else "\ufe0f" for bit in "0110010100" * 20)


@pytest.mark.parametrize("text,shown", [
    ("請更新說明。" + _HIDDEN_BITS, "請更新說明。"),
    ("\u200d".join("請更新說明"), "請更新說明"), ("\ufe0f".join("請更新說明"), "請更新說明"),
    ("好\U0001F44D" + _HIDDEN_BITS, "好\U0001F44D"),
    ("\u2764\ufe0f\ufe0f", "\u2764\ufe0f"), ("\U0001F468\u200d\u200d\U0001F469", "\U0001F468\U0001F469"),
    ("\U0001F468\u200d", "\U0001F468"), ("\u200d\U0001F468", "\U0001F468"), ("a\u200d\U0001F468", "a\U0001F468"),
    ("\U0001F468\u200da", "\U0001F468a"), ("1\ufe0f", "1"), ("1\ufe0fa", "1a"), ("a\ufe0f\u20e3", "a\u20e3"),
    ("a\u2800\ufe0f", "a\u2800"),                     # 點字空白的類別跟表情一樣，但畫面上什麼都沒有
    ("a\ufff0\ufe0f", "a"),                          # 尚未指定、但本來就看不見的字，不能當成新表情
], ids=["bits-after-sentence", "zwj-between", "vs16-between", "bits-after-emoji", "vs16-twice", "zwj-twice",
        "zwj-last", "zwj-first", "letter-before-zwj", "letter-after-zwj", "digit-vs16", "digit-vs16-letter",
        "letter-keycap", "braille-vs16", "invisible-unassigned"])
def test_emoji_joiners_outside_emoji_are_banned(text, shown):
    assert schema.line_problem(text, 300) == "control"
    assert _parse(_data(brief=text)).problem == "brief_has_control"
    assert schema.display_text(text, 300) == shown


@pytest.mark.parametrize("hidden", ["\uf860\uf861" * 1500, "\ufffc" * 3000, "\ufffc\ufe0f" * 1500],
                         ids=["transcoding-hints", "object-replacement", "object-replacement-vs16"])
def test_long_invisible_tail_is_banned(hidden):
    assert _parse(_data(brief="請更新說明。" + hidden)).problem == "brief_has_control"


def test_title_of_only_an_object_replacement_is_invalid():
    request = _parse(_data(title="\ufffc"))
    assert (request.problem, request.title) == ("title_invalid", "")


@pytest.mark.parametrize("text", [
    "\u200d", "\ufe0f", "\u2800", "\u3000\u200d", " \u2800\ufe0f\u200d ", "\u200d" * 81,
], ids=["zwj", "vs16", "braille-blank", "ideographic-space-zwj", "mixed", "over-limit"])
def test_blank_looking_text_is_empty(text):
    assert schema.line_problem(text, 80) == "empty"
    assert _parse(_data(title=text)).problem == "title_invalid"
    assert _parse(_data(brief=text)).problem == "brief_empty"


def test_display_text_work_does_not_grow_with_input(monkeypatch):
    """請求檔可以很大，而且每次輪詢都重讀：看的字數要有固定上限。"""
    calls = []
    real = schema._is_banned
    monkeypatch.setattr(schema, "_is_banned", lambda char: calls.append(char) or real(char))
    assert schema.display_text("字" * 130_000, 80) == "字" * 79 + "…"
    assert 80 <= len(calls) <= 80 * 8
    calls.clear()
    assert _parse(_data(title="字" * 40_000)).problem == "title_invalid"
    assert 80 <= len(calls) <= 80 * 8


def test_display_text_marks_every_cut():
    # 切掉的部分沒有看過，剩下的再短也要說「後面還有」
    assert schema.display_text("\x00" * 5000 + "字", 80) == "…"
    # 剛好切在組合表情中間：連接符後面接的不再是表情
    assert schema.display_text("字" * 77 + "\U0001F468\u200d\U0001F469字", 80) == "字" * 77 + "\U0001F468…"


def _was_banned(char: str) -> bool:
    return (unicodedata.category(char) in schema._BANNED_CATEGORIES or ord(char) % 0x10000 >= 0xFFFE
            or any(first <= ord(char) <= last for first, last in schema._INVISIBLE_RANGES))


def _was_brief_problem(brief: str) -> str | None:
    """原本逐個位置檢查的寫法，留著當對照：換快的寫法之後，判定要完全一樣。"""
    if schema._is_blank(brief):
        return "brief_empty"
    if len(brief) > limits.BRIEF_MAX:
        return "brief_too_long"
    if any(char not in "\n\t" and _was_banned(char) and not schema._is_emoji_joiner(brief, index)
           for index, char in enumerate(brief)):
        return "brief_has_control"
    return None


def test_fast_brief_check_agrees_with_the_plain_one_on_every_character():
    banned = 0
    for code in range(0x110000):
        char = chr(code)
        assert schema._is_banned(char) is _was_banned(char), hex(code)
        text = f"a{char}b"
        want = _was_brief_problem(text)
        assert schema._brief_problem(text) == want, hex(code)
        banned += want is not None
    assert 6_000 < banned < 7_000                # 兩邊都全放行或全擋，也會「一樣」


def test_fast_brief_check_agrees_with_the_plain_one_on_mixtures():
    """連接符、彩色樣式、雙向控制字、換行混在一起：能不能放行要看前後的字。"""
    special = "\u200d\ufe0f\u20e3\U0001f468\U0001f469\u2764\u202e\x00\t\n\r\xad\u3000\u2800\ud800\uf860\u0378" + "1#"
    rnd, seen = random.Random(69), Counter()
    for _ in range(100_000):
        text = "".join(rnd.choice(special) if rnd.random() < 0.6 else chr(rnd.randrange(0x110000))
                       for _ in range(rnd.randint(1, 8)))
        want = _was_brief_problem(text)
        assert schema._brief_problem(text) == want, ascii(text)
        seen[want] += "\u200d" in text or "\ufe0f" in text
    assert seen[None] > 100 and seen["brief_has_control"] > 100      # 放行與擋下的都真的比到了


def test_clean_brief_is_not_checked_position_by_position(monkeypatch):
    """每次輪詢都重讀全部請求：正常的長內容不能再逐個位置檢查。數次數，不看時間。"""
    calls = []
    real = schema._is_banned_at
    monkeypatch.setattr(schema, "_is_banned_at", lambda *args: calls.append(args) or real(*args))
    assert schema._brief_problem("第一行\n第二行\t" * 800) is None
    assert calls == []
    assert schema._brief_problem("字" * 7_000 + "\u202e") == "brief_has_control"
    assert len(calls) == 1
