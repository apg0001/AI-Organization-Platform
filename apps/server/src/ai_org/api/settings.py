"""앱 전역 설정 API. 지금은 시스템 기본 모델(#106)만 있다.

/api 아래라 다른 API와 같이 로그인·Host·Origin 보호를 받는다(security.AuthMiddleware·LocalOnlyMiddleware).
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter
from pydantic import BaseModel, field_validator

from ai_org.deps import DB, AppSettings
from ai_org.schemas import clean_model
from ai_org.services import model_defaults as svc

router = APIRouter(prefix="/api/v1/settings", tags=["settings"])


class ModelSettingsIn(BaseModel):
    default_model: str | None

    @field_validator("default_model", mode="before")
    @classmethod
    def _check(cls, value: Any) -> str | None:
        return clean_model(value)


def _payload(db: DB, settings: AppSettings) -> dict[str, Any]:
    return {
        "default_model": svc.get_system_default(db),
        "claude_code_default": svc.claude_code_default(settings.claude_home),
    }


@router.get("/models")
def get_model_settings(db: DB, settings: AppSettings) -> dict[str, Any]:
    return _payload(db, settings)


@router.put("/models")
def put_model_settings(body: ModelSettingsIn, db: DB, settings: AppSettings) -> dict[str, Any]:
    svc.set_system_default(db, body.default_model)
    return _payload(db, settings)
