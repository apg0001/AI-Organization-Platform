"""기본 모델 결정(#106): 에이전트 → 조직 기본 → 시스템 기본 → Claude Code 자체 기본.

- 시스템 기본은 앱 전역 설정(AppSetting["models"])에 저장한다.
- 모두 없으면 `--model`을 넘기지 않는다. 그때는 Claude Code가 자기 규칙대로 정한다
  (서버 프로세스 환경의 ANTHROPIC_MODEL이 ~/.claude/settings.json의 model보다 우선).
- 저장값은 모두 stored_model로 읽어, 형식이 틀린 값은 없는 것으로 본다.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Literal

from sqlalchemy.orm import Session

from ai_org.models import AppSetting
from ai_org.schemas import clean_model, stored_model

SETTINGS_KEY = "models"
SETTINGS_MAX_BYTES = 1024 * 1024  # ~/.claude/settings.json 읽기 상한(넘으면 없는 것으로 본다)
ModelSource = Literal["agent", "organization", "system", "claude_code"]


def effective_model(
    agent_model: Any, org_default: Any, system_default: Any
) -> tuple[str | None, ModelSource]:
    """실행에 쓸 모델과 그 출처. None이면 `--model`을 넘기지 않는다(Claude Code 기본)."""
    for value, source in (
        (agent_model, "agent"),
        (org_default, "organization"),
        (system_default, "system"),
    ):
        if (model := stored_model(value)) is not None:
            return model, source  # type: ignore[return-value]
    return None, "claude_code"


def get_system_default(db: Session) -> str | None:
    row = db.get(AppSetting, SETTINGS_KEY)
    return stored_model((row.value or {}).get("default_model") if row else None)


def set_system_default(db: Session, value: str | None) -> str | None:
    model = clean_model(value)
    row = db.get(AppSetting, SETTINGS_KEY)
    if row is None:
        db.add(AppSetting(key=SETTINGS_KEY, value={"default_model": model}))
    else:
        row.value = {**(row.value or {}), "default_model": model}
    db.commit()
    return model


def claude_code_default(claude_home: Path) -> dict[str, Any]:
    """Claude Code 자체 기본 모델(표시용). 환경 변수와 settings.json의 `model` 값만 읽는다.

    settings.json의 다른 내용은 읽어도 돌려주지 않는다. 읽기 실패·형식 오류는 없는 것으로 본다.
    """
    env = stored_model(os.environ.get("ANTHROPIC_MODEL"))
    from_file: str | None = None
    try:
        with (claude_home / "settings.json").open("rb") as fh:
            raw = fh.read(SETTINGS_MAX_BYTES + 1)
        # 너무 큰 파일은 읽지 않는다(표시용 값 하나를 위해 메모리·시간을 쓰지 않게).
        if len(raw) <= SETTINGS_MAX_BYTES:
            data = json.loads(raw.decode("utf-8"))
            if isinstance(data, dict):
                from_file = stored_model(data.get("model"))
    except (OSError, ValueError, RecursionError, MemoryError):
        # 읽기 실패·UTF-8 오류(ValueError 하위)·형식 오류·과도한 중첩은 모두 '없음'(500이 나지 않게).
        from_file = None
    if env is not None:
        model, source = env, "env"
    elif from_file is not None:
        model, source = from_file, "settings_file"
    else:
        model, source = None, None
    return {"model": model, "source": source, "env": env, "settings_file": from_file}
