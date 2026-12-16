"""地端 AI 工作站的狀態指令：整個 sidecar 唯一執行 `admin/workstation.py status --json` 的出口。"""

from __future__ import annotations

import json
import logging
import subprocess
from dataclasses import dataclass
from typing import Mapping

logger = logging.getLogger(__name__)

STATUS_TIMEOUT_SECONDS = 15.0


@dataclass(frozen=True)
class WorkstationMode:
    name: str
    session_id: str | None


class WorkstationStatusError(Exception):
    """狀態指令跑不成或輸出不合形狀。訊息只給 log，不含 stdout 內容。"""


def run_workstation_status(
    python: str,
    repo: str,
    env: Mapping[str, str],
    *,
    timeout: float = STATUS_TIMEOUT_SECONDS,
) -> WorkstationMode:
    try:
        proc = subprocess.run(
            [python, "admin/workstation.py", "status", "--json"],
            cwd=repo,
            env=dict(env),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:   # run 逾時會自己 kill 子程序
        logger.warning("workstation status: timeout after %ss", timeout)
        raise WorkstationStatusError("status_timeout") from exc
    except OSError as exc:
        logger.warning("workstation status: cannot start (%s)", type(exc).__name__)
        raise WorkstationStatusError("status_not_started") from exc
    if proc.returncode != 0:
        logger.warning("workstation status: exit code %s", proc.returncode)
        raise WorkstationStatusError("status_nonzero_exit")
    try:
        data = json.loads(proc.stdout)
    except ValueError as exc:                  # 含 UnicodeDecodeError、JSONDecodeError
        logger.warning("workstation status: stdout is not JSON")
        raise WorkstationStatusError("status_not_json") from exc
    mode = data.get("mode") if isinstance(data, dict) else None
    if not isinstance(mode, dict):
        logger.warning("workstation status: no mode object")
        raise WorkstationStatusError("status_shape")
    name = mode.get("name")
    if not isinstance(name, str) or not name:
        logger.warning("workstation status: mode.name missing")
        raise WorkstationStatusError("status_shape")
    session = mode.get("session")
    session_id = session.get("id") if isinstance(session, dict) else None
    return WorkstationMode(name, session_id if isinstance(session_id, str) else None)
