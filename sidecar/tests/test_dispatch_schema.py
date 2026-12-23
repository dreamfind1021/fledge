"""調度請求的文字規則與解析：輸入由別的程式寫，任何內容都只能得到判別碼，不能拋例外。"""
import json

import pytest

from fledge_sidecar.dispatch import schema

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
    ("👨\u200d👩", None),                      # U+200D 是組合 emoji 用的，不在清單上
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


# 每一段的頭尾；中間的 U+200D 與 U+FE0F 是組成表情符號要用的，另外測它們放行
_INVISIBLE_EDGES = [
    0x00AD, 0x0600, 0x061C, 0x200B, 0x200C, 0x200E, 0x202A, 0x202E, 0x2066, 0x2069, 0xFEFF,      # Cf
    0x034F, 0x115F, 0x1160, 0x17B4, 0x17B5, 0x180B, 0x180F, 0x2060, 0x2065, 0x206F, 0x3164,
    0xFE00, 0xFE0E, 0xFFA0, 0xFFF0, 0xFFF8, 0x1BCA0, 0x1BCA3, 0x1D173, 0x1D17A,
    0xE0000, 0xE0041, 0xE0FFF,
]


@pytest.mark.parametrize("code", _INVISIBLE_EDGES, ids=[f"U+{code:04X}" for code in _INVISIBLE_EDGES])
def test_invisible_characters_are_banned(code):
    text = f"a{chr(code)}b"
    assert schema.line_problem(text, 80) == "control"
    assert _parse(_data(brief=text)).problem == "brief_has_control"
    assert schema.display_text(text, 80) == "ab"


@pytest.mark.parametrize("text", [
    "\U0001F468\u200d\U0001F469\u200d\U0001F467", "\u2764\ufe0f", "\U0001F44D\U0001F3FD",
    "1\ufe0f\u20e3", "\U0001F1F9\U0001F1FC", "，。！？：；（）「」、", "甲\u3000乙",
], ids=["family-zwj", "heart-vs16", "skin-tone", "keycap", "flag", "fullwidth-punct", "ideographic-space"])
def test_emoji_and_cjk_text_is_allowed(text):
    assert schema.line_problem(text, 80) is None
    assert _parse(_data(brief=text)).problem is None
    assert schema.display_text(text, 80) == text
