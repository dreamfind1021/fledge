"""把使用者同意的那一份快照變成一個 claude 分頁。

只看快照，不再讀請求檔或設定：使用者看過的就是這一份。`spawn` 執行時登記表的鎖還握著，
裡面不得呼叫登記表或 `view`。
"""
from __future__ import annotations

from fledge_sidecar.dispatch import files
from fledge_sidecar.dispatch.compose import LaunchSnapshot
from fledge_sidecar.dispatch.registry import Gate
from fledge_sidecar.paths import dir_identity
from fledge_sidecar.pty_bridge import Session
from fledge_sidecar.routes import sessions


def dispatch_args(snap: LaunchSnapshot) -> list[str]:
    """比一般分頁多出來的參數。`--` 之後只有一個參數，內容以什麼開頭都不會被當成選項。"""
    return ["--name", snap.session_name, "--", snap.message]


def dispatch_env(snap: LaunchSnapshot) -> dict[str, str]:
    """只給總調度：工作分頁跑在別的專案裡，不該不小心把提案寫進這一輪。"""
    if snap.role != "dispatcher":
        return {}
    return {
        "FLEDGE_DISPATCH_RUN_ID": snap.run_id,
        "FLEDGE_DISPATCH_RUN_DIR": str(files.dispatch_root() / "runs" / snap.run_id),
    }


def spawn(snap: LaunchSnapshot, session_id: str, gate: Gate) -> Session:
    """這裡拋的錯都在進閘門之前，算確定沒開成，可以再試；閘門裡的由登記表判斷。"""
    # 重算之後到這裡之間，資料夾仍可能被換成同名的另一個
    if dir_identity(snap.project_path) != snap.project_identity:
        raise RuntimeError("project folder was replaced after it was approved")
    if snap.role == "dispatcher":
        files.create_run_dir(snap.run_id)
    return sessions.start_claude_session(
        path=snap.project_path, account=snap.account, config_dir=snap.config_dir, session_id=session_id,
        extra_args=dispatch_args(snap), extra_env=dispatch_env(snap), gate=gate)
