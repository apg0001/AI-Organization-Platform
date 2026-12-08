"""외부 자동 업데이트 스크립트와의 파일 계약(#140).

스크립트(systemd 타이머)는 서버 API에 로그인할 수 없으므로 데이터 폴더의 파일로만 소통한다.

1. 서버 → 스크립트(바쁨 신호): `<데이터 폴더>/runtime/activity.json`
   `{"pid", "version", "running_runs", "pending_approvals", "updated_at"}`
   실행 시작·종료, 승인 생성·결정 때와 30초마다 원자적으로 쓴다(같은 폴더의 임시 파일 → rename, 권한 600).
   서버가 끝나도 지우거나 0으로 고치지 않는다. 스크립트는 pid가 살아 있는지와 updated_at으로 판단한다.
2. 스크립트 → 서버(업데이트 결과): `<데이터 폴더>/update/status.json` — 서버는 읽기만 한다.
   64KB를 넘거나 깨진 JSON이면 없는 것으로 본다. `log_path`는 응답에 파일 이름만 넣는다.
"""

from __future__ import annotations

import contextlib
import json
import logging
import os
import tempfile
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from ai_org import __version__

log = logging.getLogger(__name__)

ACTIVITY_FILE = Path("runtime") / "activity.json"
STATUS_FILE = Path("update") / "status.json"
STATUS_MAX_BYTES = 64 * 1024
HEARTBEAT_S = 30.0
RESULTS = frozenset({"up_to_date", "updated", "deferred_busy", "failed_rolled_back", "failed", "disabled"})
MAX_TEXT = 500


def write_activity(home: Path, running_runs: int, pending_approvals: int) -> None:
    """바쁨 신호를 원자적으로 쓴다. 실패해도 서버 동작을 막지 않는다(로그만)."""
    path = home / ACTIVITY_FILE
    payload = {
        "pid": os.getpid(),
        "version": __version__,
        "running_runs": running_runs,
        "pending_approvals": pending_approvals,
        "updated_at": datetime.now(UTC).isoformat(),
    }
    tmp_name: str | None = None
    try:
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd, tmp_name = tempfile.mkstemp(
            prefix=".activity-", suffix=".tmp", dir=path.parent
        )  # 0600로 만들어진다
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp_name, 0o600)
        os.replace(tmp_name, path)
        tmp_name = None
    except OSError:
        log.warning("업데이트 신호 파일을 쓰지 못했습니다: %s", path, exc_info=True)
    finally:
        if tmp_name is not None:
            with contextlib.suppress(OSError):
                os.remove(tmp_name)


def _text(value: Any) -> str | None:
    return value[:MAX_TEXT] if isinstance(value, str) else None


def read_update_status(home: Path) -> dict[str, Any] | None:
    """스크립트가 남긴 마지막 업데이트 결과. 없거나 크거나 깨졌으면 None."""
    path = home / STATUS_FILE
    try:
        with path.open("rb") as fh:
            raw = fh.read(STATUS_MAX_BYTES + 1)
    except OSError:
        return None
    if len(raw) > STATUS_MAX_BYTES:
        return None
    try:
        data = json.loads(raw.decode("utf-8"))
    except (ValueError, RecursionError):
        return None
    if not isinstance(data, dict):
        return None
    result = data.get("result")
    log_path = data.get("log_path")
    return {
        "checked_at": _text(data.get("checked_at")),
        "current_version": _text(data.get("current_version")),
        "latest_version": _text(data.get("latest_version")),
        "result": result if result in RESULTS else None,
        "message": _text(data.get("message")),
        "updated_at": _text(data.get("updated_at")),
        # 경로는 내보내지 않고 파일 이름만(로그 위치는 서버 컴퓨터에서 확인)
        "log_file": Path(log_path).name[:200] if isinstance(log_path, str) and log_path else None,
    }
