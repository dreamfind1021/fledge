"""保險室 Pi 的工作區名稱：自動轉、手動優先、撞名算「需要設定」。

WORKSPACE_RE 與地端 AI 工作站的工作區名稱規則相同（小寫英數字開頭、其後可含 `-`、
最長 32 字元）。Fledge 這邊先擋掉不合規則的名稱，免得送進工作站才被拒。
所有路徑參數都由呼叫端先正規化成絕對路徑字串；overrides 就是
AppConfig.project_overrides，值可能不是 dict、也可能沒有 vault_workspace 鍵。
"""

import re
from collections.abc import Iterable, Mapping
from pathlib import PurePath
from typing import Any

# re.ASCII ＋ fullmatch：全形字母、結尾換行都不能溜過去
WORKSPACE_RE = re.compile(r"[a-z0-9][a-z0-9-]{0,31}", re.ASCII)

_MANUAL_KEY = "vault_workspace"


def is_valid_workspace(name: object) -> bool:
    return isinstance(name, str) and WORKSPACE_RE.fullmatch(name) is not None


def derive_workspace(project_path: str) -> str | None:
    """由資料夾名稱自動轉出工作區名稱；轉不出合法值回 None（不截斷）。"""
    raw = PurePath(project_path).name
    # 非 ASCII 不音譯、不丟字：靜默改名會讓使用者對不上工作區
    if not raw.isascii():
        return None
    name = re.sub(r"[\s_.]+", "-", raw.lower())
    name = re.sub(r"-{2,}", "-", name).strip("-")
    return name if is_valid_workspace(name) else None


def _has_manual(path: str, overrides: Mapping[str, Any]) -> bool:
    entry = overrides.get(path)
    return isinstance(entry, dict) and _MANUAL_KEY in entry


def _manual_name(path: str, overrides: Mapping[str, Any]) -> str | None:
    value = overrides[path][_MANUAL_KEY]
    return value if is_valid_workspace(value) else None


def _name_of(path: str, overrides: Mapping[str, Any]) -> str | None:
    # 有手動設定就只看手動值：不合法時也不退回自動轉，
    # 否則會默默開到另一個工作區
    if _has_manual(path, overrides):
        return _manual_name(path, overrides)
    return derive_workspace(path)


def _others(
    project_path: str, project_paths: Iterable[str]
) -> list[str]:
    # 候選集合＝掃到的專案加目標本身（目標可能還沒出現在掃描結果裡）
    return [p for p in dict.fromkeys(project_paths) if p != project_path]


def resolve_workspace(
    project_path: str,
    project_paths: Iterable[str],
    overrides: Mapping[str, Any],
) -> str | None:
    """回這個專案該用的工作區名稱；沒有或撞名回 None（= 需要設定）。"""
    name = _name_of(project_path, overrides)
    if name is None:
        return None
    others = _others(project_path, project_paths)
    if _has_manual(project_path, overrides):
        # 手動名稱只跟別人的「手動名稱」比；撞到別人的自動名稱時手動優先
        clash = any(
            _has_manual(p, overrides) and _manual_name(p, overrides) == name
            for p in others
        )
    else:
        clash = any(_name_of(p, overrides) == name for p in others)
    return None if clash else name


def workspace_taken(
    project_path: str,
    name: str,
    project_paths: Iterable[str],
    overrides: Mapping[str, Any],
) -> bool:
    """name 是否已是「別的」專案的名稱（目標專案自己不算）。"""
    return any(
        _name_of(p, overrides) == name
        for p in _others(project_path, project_paths)
    )


def suggest_workspace(
    project_path: str, overrides: Mapping[str, Any]
) -> str | None:
    """對話框預填：合法的手動值優先，否則自動轉。"""
    if _has_manual(project_path, overrides):
        manual = _manual_name(project_path, overrides)
        if manual is not None:
            return manual
    return derive_workspace(project_path)
