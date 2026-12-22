"""按下 Pi 鈕當下的判斷：開普通 Pi 還是保險室 Pi（設計 §6.3）。

核心規則「讀不到就不放行」：只有嚴格讀到開關確實是關（且沒有記號檔）、
或確實讀到 maintenance，才會開普通 Pi；其餘讀不到、驗不過、問不到一律報錯。
"""
from __future__ import annotations

import errno
import logging
import os
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

from fledge_sidecar import project_scanner
from fledge_sidecar.api import workstation_status
from fledge_sidecar.api.workstation_status import WorkstationMode, WorkstationStatusError
from fledge_sidecar.app_config import CONFIG_READ_ERRORS, AppConfig, vault_marker_path
from fledge_sidecar.paths import resolve_best_effort
from fledge_sidecar.vault.workspace import resolve_workspace
from fledge_sidecar.vault.workstation import VaultSettings, panel_env, parse_vault, validate_vault

ROUTE_ERROR_CODES = ("config_unreadable", "vault_config_invalid", "mode_unknown", "workspace_unset")

logger = logging.getLogger(__name__)

StatusRunner = Callable[[str, str, Mapping[str, str]], WorkstationMode]


class RouteError(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def read_error_kind(exc: BaseException) -> str:
    """讀取錯誤的種類：OSError 用 errno 名稱（ENOENT、EACCES…），其餘用例外類別名。
    不用 str(exc)：OSError 的字串帶著檔案路徑。"""
    if isinstance(exc, OSError) and exc.errno is not None:
        return errno.errorcode.get(exc.errno, type(exc).__name__)
    return type(exc).__name__


def log_config_unreadable(stage: str, kind: str) -> None:
    """回 config_unreadable 之前記下是哪一步、哪一種，之後查得到原因。
    用 warning：sidecar 沒設 logging handler，info 不會印。"""
    logger.warning("pi route: config_unreadable (%s: %s)", stage, kind)


@dataclass(frozen=True)
class PiRoute:
    route: Literal["normal", "vault"]
    session_id: str | None = None
    workspace: str | None = None
    # 相等只比前三欄：Task 6 拿它比對畫面帶回的預期結果
    checked_mode: bool = field(default=False, compare=False)
    settings: VaultSettings | None = field(default=None, compare=False)


def judge_route(
    project_path: str,
    *,
    run_status: StatusRunner | None = None,
    config_path: Path | None = None,
) -> PiRoute:
    # 1. 嚴格讀設定：讀不到、壞掉、vault 段畸形都不能當成「開關關著」
    try:
        config = AppConfig.load_existing(config_path)
        settings = parse_vault(config.vault)
    except CONFIG_READ_ERRORS as exc:
        log_config_unreadable("config", read_error_kind(exc))
        raise RouteError("config_unreadable") from None

    # 2. 開關關著：只有記號檔確實不在才放行。用 lstat：壞掉的連結也算「在」，
    #    權限錯誤不能被當成「不在」。此路徑不跑狀態指令、不驗路徑。
    if not settings.enabled:
        try:
            os.lstat(vault_marker_path(config_path))
        except FileNotFoundError:
            return PiRoute("normal")
        except OSError as exc:
            log_config_unreadable("marker", read_error_kind(exc))
            raise RouteError("config_unreadable") from None
        log_config_unreadable("marker", "present_while_off")
        raise RouteError("config_unreadable")

    # 3. 開關開著：三個路徑先驗過才敢執行
    if validate_vault(settings) is not None:
        raise RouteError("vault_config_invalid")

    # 4. 問工作站現在的模式；呼叫時才從模組取預設 runner（路由測試靠 monkeypatch 注入）
    runner = run_status or workstation_status.run_workstation_status
    try:
        mode = runner(settings.python, settings.repo, panel_env(settings))
    except WorkstationStatusError:
        raise RouteError("mode_unknown") from None

    # 5. 確實是維護模式才開普通 Pi
    if mode.name == "maintenance":
        return PiRoute("normal", checked_mode=True, settings=settings)

    # 6. 其他任何模式名稱都走保險室；算不出工作區就要使用者先設定
    canonical = resolve_best_effort(project_path)
    paths = [p["path"] for p in project_scanner.scan_all(config)[0]]
    workspace = resolve_workspace(canonical, paths, config.project_overrides)
    if workspace is None:
        raise RouteError("workspace_unset")
    return PiRoute("vault", mode.session_id, workspace, checked_mode=True, settings=settings)
