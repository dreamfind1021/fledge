"""與地端 AI 工作站之間的外部契約。

這裡的每個值（路徑欄位、環境、argv）都是對方定的，不是 Fledge 自己的決定：
- PANEL_PATH 與 WorkstationPanel 交給子程序的 PATH 相同，狀態指令要在同一組環境下才會得到同樣的答案。
- LOCALAI_HOME 使用者沒填就不帶，由工作站用自己的預設；Fledge 不寫死別人的預設位置。
- SHELL_WRAPPER 不能 exec：PtyBridge 關分頁時約 0.4 秒內就對直接子程序送到 SIGKILL。
  包一層之後，吃 SIGKILL 的是 shell，agent.py 收到的是終端機斷線的 SIGHUP，才有時間收尾。
  `"$@"` 後面接 `rc=$?; exit $rc`，是為了讓任何 shell 都不會把最後一個指令直接 exec 掉。
"""

from __future__ import annotations

import logging
import os
import plistlib
import stat
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from xml.parsers.expat import ExpatError

logger = logging.getLogger(__name__)

PANEL_PATH = "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
SHELL_WRAPPER: tuple[str, ...] = ("/bin/sh", "-c", '"$@"; rc=$?; exit $rc', "sh")

_PATH_FIELDS = ("repo", "python", "localai_home")


@dataclass(frozen=True)
class VaultSettings:
    enabled: bool = False
    repo: str = ""
    python: str = ""
    localai_home: str = ""


def parse_vault(raw: Any) -> VaultSettings:
    """嚴格解析設定檔的 vault 區段；任何不合形狀都丟 ValueError，不猜。"""
    if not isinstance(raw, dict):
        raise ValueError("vault_malformed")
    if not raw:
        return VaultSettings()                      # 空的 {} 就是開關關著
    # 非空卻沒有 enabled：多半是手改時刪錯一行，不能默默當成開關關著
    enabled = raw.get("enabled")
    if not isinstance(enabled, bool):
        raise ValueError("vault_malformed")
    fields: dict[str, str] = {}
    for key in _PATH_FIELDS:
        if key in raw:
            if not isinstance(raw[key], str):
                raise ValueError("vault_malformed")
            fields[key] = raw[key]
    return VaultSettings(enabled=enabled, **fields)


def _is_regular_file(path: str) -> bool:
    # 用 os.stat（跟著連結）；is_file() 遇權限錯誤會回 False，被當成不在
    try:
        return stat.S_ISREG(os.stat(path).st_mode)
    except OSError:
        return False


def validate_vault(s: VaultSettings) -> str | None:
    """依序檢查，回第一個壞欄位的判別碼；全過回 None。不展開 ~。"""
    # NUL 會讓 os.stat 拋 ValueError（變成 500），先照欄位判別碼擋掉
    if (
        "\x00" in s.repo
        or not os.path.isabs(s.repo)
        or not _is_regular_file(os.path.join(s.repo, "admin", "workstation.py"))
        or not _is_regular_file(os.path.join(s.repo, "scripts", "agent.py"))
    ):
        return "vault_repo_invalid"
    if (
        "\x00" in s.python
        or not os.path.isabs(s.python)
        or not _is_regular_file(s.python)
        or not os.access(s.python, os.X_OK)
    ):
        return "vault_python_invalid"
    if s.localai_home and ("\x00" in s.localai_home or not os.path.isabs(s.localai_home)):
        return "vault_localai_home_invalid"
    return None


def panel_env(s: VaultSettings) -> dict[str, str]:
    env = {"HOME": str(Path.home()), "PATH": PANEL_PATH, "PYTHONIOENCODING": "utf-8"}
    if s.localai_home:
        env["LOCALAI_HOME"] = s.localai_home
    return env


def vault_env_remove(s: VaultSettings) -> list[str]:
    remove = ["CLAUDE_CONFIG_DIR", "PI_PROGRAM_STATUS"]
    if not s.localai_home:
        # sidecar 的環境若帶著它，不能漏給 agent.py
        remove.append("LOCALAI_HOME")
    return remove


def vault_pi_argv(s: VaultSettings, workspace: str) -> list[str]:
    # s.python 原樣放進去，不解析連結（venv 的 python 靠連結位置找套件）
    return [*SHELL_WRAPPER, s.python, "scripts/agent.py", "pi", "--workspace", workspace]


def panel_info_plist() -> Path:
    return Path.home() / "Applications/WorkstationPanel.app/Contents/Info.plist"


def read_panel_paths(plist: Path | None = None) -> dict[str, str] | None:
    """讀 WorkstationPanel 的 Info.plist 三個鍵；任何一步不如預期都回 None。"""
    path = plist if plist is not None else panel_info_plist()
    try:
        with open(path, "rb") as f:
            data = plistlib.load(f)
    except (OSError, plistlib.InvalidFileException, ExpatError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    keys = {
        "repo": "WorkstationRepo",
        "python": "WorkstationPython",
        "localai_home": "WorkstationLocalAIHome",
    }
    out: dict[str, str] = {}
    for name, key in keys.items():
        value = data.get(key)
        if not isinstance(value, str):
            return None
        out[name] = value
    return out
