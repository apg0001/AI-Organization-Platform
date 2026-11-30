"""API 입출력 스키마. ORM 모델과 분리해 계약을 명시한다."""

from __future__ import annotations

import logging
import re
from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

AgentStatus = Literal["idle", "thinking", "working", "waiting", "reviewing", "completed", "failed", "offline"]
CollaborationKind = Literal["handoff", "review", "consult"]
# bypassPermissions·dontAsk는 의도적으로 넣지 않는다.
PermissionMode = Literal["default", "acceptEdits", "plan", "auto"]


class ORM(BaseModel):
    model_config = ConfigDict(from_attributes=True)


# ── 정책 ───────────────────────────────────────────────────────────────────


class AgentPermissions(BaseModel):
    """에이전트 권한. Claude Code 권한 위에 덧씌우는 '더 좁히기 전용' 정책이다.

    - permission_mode: Claude Code permission mode. bypassPermissions·dontAsk는 의도적으로 허용하지 않는다.
      auto에서는 require_approval(묶음별 승인)을 적용하지 않고 Claude Code의 판단에 맡긴다.
      Claude Code가 되물으면 앱 승인으로 사용자에게 묻는다.
    - file_scope: 작업 가능한 디렉터리(프로젝트 루트 기준 상대 경로 또는 절대 경로). 비면 프로젝트 전체.
    - allow_shell / allow_network / allow_file_write / allow_file_delete: 도구 묶음 허용 여부.
    - require_approval: 사용자 승인을 받아야 하는 도구 묶음.
    - can_delegate: 다른 에이전트에게 업무를 위임할 수 있는지.
    - allow_rules: 허용 리스트(Claude Code 규칙 문법의 일부, services/rules.py). 맞는 호출은 묻지 않는다.
      꺼 둔 도구와 작업 폴더 밖 경로는 규칙으로도 열 수 없다. 셸 전체·삭제·sudo·git push 규칙은 저장 거부.
    """

    permission_mode: PermissionMode = "default"
    file_scope: list[str] = Field(default_factory=list)
    allow_shell: bool = False
    allow_network: bool = True
    allow_file_write: bool = True
    allow_file_delete: bool = False
    require_approval: list[Literal["shell", "file_write", "file_delete", "network", "delegate", "mcp"]] = (
        Field(
            default_factory=lambda: ["shell", "file_write", "file_delete", "mcp"]  # type: ignore[arg-type]
        )
    )
    can_delegate: bool = False
    allow_rules: list[str] = Field(default_factory=list)

    @field_validator("allow_rules")
    @classmethod
    def _check_rules(cls, value: list[str]) -> list[str]:
        from ai_org.services import rules  # 순환 import 방지(services.policy가 이 모듈을 쓴다)

        return rules.normalize(value)


# 에이전트 모델 이름(Claude Code `model` 옵션으로 넘어간다). 이름 목록으로 제한하지는 않는다
# (Claude Code가 받는 이름은 바뀔 수 있다). 형태만 본다: 옵션으로 오인될 `-` 시작·공백·따옴표·제어 문자 금지.
MODEL_NAME = re.compile(r"^[A-Za-z0-9._:\[\]][A-Za-z0-9._:\-\[\]]{0,99}$")


def clean_model(value: Any) -> str | None:
    """입력된 모델 이름을 정리·검증한다. 빈 값은 None(기본 모델). 잘못된 값은 ValueError."""
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("모델 이름은 문자열이어야 합니다.")
    name = value.strip()
    if not name:
        return None
    if len(name) > 100:
        raise ValueError("모델 이름은 100자를 넘을 수 없습니다.")
    if name.startswith("-"):
        raise ValueError("모델 이름은 `-`로 시작할 수 없습니다.")
    if MODEL_NAME.fullmatch(name) is None:
        raise ValueError(
            "모델 이름에는 영문·숫자와 `.` `_` `:` `-` `[` `]`만 쓸 수 있습니다(공백·따옴표 불가)."
        )
    return name


def stored_model(value: Any) -> str | None:
    """DB에 저장된 모델 이름을 읽는다(실행·응답용). 검증에 걸리는 값은 기본 모델(None)로 본다."""
    try:
        return clean_model(value)
    except ValueError:
        logging.getLogger(__name__).warning("저장된 모델 이름이 올바르지 않아 기본 모델을 씁니다: %r", value)
        return None


def stored_permissions(raw: Any) -> AgentPermissions:
    """DB에 저장된 권한을 읽는다(실행·응답용).

    저장 뒤 규칙 검증이 강화돼 더는 통과하지 못하는 allow_rules 항목만 버린다. 버리는 쪽은 항상
    '더 묻는' 쪽이고, 나머지 권한(꺼 둔 도구·승인 묶음 등)은 저장된 그대로 적용한다.
    """
    from ai_org.services import rules  # 순환 import 방지

    data = dict(raw) if isinstance(raw, dict) else {}
    if data.get("allow_rules"):
        kept, dropped = rules.keep_valid(data["allow_rules"])
        if dropped:
            logging.getLogger(__name__).warning(
                "저장된 허용 규칙 %d개가 현재 검증을 통과하지 못해 무시합니다: %s", len(dropped), dropped[:5]
            )
        data["allow_rules"] = kept
    return AgentPermissions.model_validate(data)


class OrgPolicy(BaseModel):
    max_concurrent_agents: int = Field(default=3, ge=1, le=16)
    require_plan_approval: bool = True
    default_permission_mode: PermissionMode = "default"
    # 조직 기본 모델(#106). 에이전트 model이 없을 때 쓴다.
    # 결정 순서는 services/model_defaults.effective_model.
    default_model: str | None = None

    @field_validator("default_model", mode="before")
    @classmethod
    def _check_default_model(cls, value: Any) -> str | None:
        return clean_model(value)


def stored_policy(raw: Any) -> dict[str, Any]:
    """DB에 저장된 조직 정책을 읽는다(응답·명세용). 검증에 걸리는 default_model은 기본값(None)으로 본다."""
    data = dict(raw) if isinstance(raw, dict) else {}
    if "default_model" in data:
        data["default_model"] = stored_model(data["default_model"])
    return data


# ── 조직 ───────────────────────────────────────────────────────────────────


class DepartmentIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    description: str = ""
    color: str = "dept-1"
    sort_order: int = 0


class DepartmentOut(ORM):
    id: str
    organization_id: str
    name: str
    description: str
    color: str
    sort_order: int


class AgentBase(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    title: str = ""
    role: str = ""
    responsibilities: list[str] = Field(default_factory=list)
    expertise: list[str] = Field(default_factory=list)
    instructions: str = ""
    department_id: str | None = None
    reports_to_id: str | None = None
    is_lead: bool = False
    enabled: bool = True
    runtime: Literal["claude-code"] = "claude-code"
    model: str | None = None
    allowed_skills: list[str] = Field(default_factory=list)
    allowed_mcp_servers: list[str] = Field(default_factory=list)
    allowed_plugins: list[str] = Field(default_factory=list)
    permissions: AgentPermissions = Field(default_factory=AgentPermissions)
    pos_x: float | None = None
    pos_y: float | None = None

    @field_validator("model", mode="before")
    @classmethod
    def _check_model(cls, value: Any) -> str | None:
        return clean_model(value)


class AgentIn(AgentBase):
    pass


class AgentPatch(BaseModel):
    """부분 수정. 보낸 필드만 바꾼다."""

    name: str | None = Field(default=None, min_length=1, max_length=80)
    title: str | None = None
    role: str | None = None
    responsibilities: list[str] | None = None
    expertise: list[str] | None = None
    instructions: str | None = None
    department_id: str | None = None
    reports_to_id: str | None = None
    is_lead: bool | None = None
    enabled: bool | None = None
    model: str | None = None
    allowed_skills: list[str] | None = None
    allowed_mcp_servers: list[str] | None = None
    allowed_plugins: list[str] | None = None
    permissions: AgentPermissions | None = None
    pos_x: float | None = None
    pos_y: float | None = None

    @field_validator("model", mode="before")
    @classmethod
    def _check_model(cls, value: Any) -> str | None:
        # null을 명시하면 기본 모델로 되돌린다(필드를 생략한 것과는 exclude_unset으로 구분된다).
        return clean_model(value)


class AgentOut(ORM, AgentBase):
    id: str
    organization_id: str
    status: AgentStatus
    created_at: datetime
    updated_at: datetime

    @field_validator("permissions", mode="before")
    @classmethod
    def _stored_permissions(cls, value: Any) -> Any:
        # 응답은 저장된 값을 읽는 것이므로, 검증이 강화돼 걸리는 옛 규칙 때문에 조회가 실패하지 않게 한다.
        return stored_permissions(value) if isinstance(value, dict) else value

    @field_validator("model", mode="before")
    @classmethod
    def _check_model(cls, value: Any) -> str | None:
        # 응답은 저장된 값을 읽는 것: 검증에 걸리는 옛 값 때문에 조회가 실패하지 않게 기본값으로 보인다.
        return stored_model(value)


class CollaborationIn(BaseModel):
    source_agent_id: str
    target_agent_id: str
    kind: CollaborationKind = "handoff"
    label: str = ""


class CollaborationOut(ORM):
    id: str
    organization_id: str
    source_agent_id: str
    target_agent_id: str
    kind: CollaborationKind
    label: str


class OrganizationIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    description: str = ""
    mission: str = ""
    base_instructions: str = ""
    policy: OrgPolicy = Field(default_factory=OrgPolicy)
    template_key: str | None = None


class OrganizationPatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    description: str | None = None
    mission: str | None = None
    base_instructions: str | None = None
    policy: OrgPolicy | None = None
    default_project_id: str | None = None


class OrganizationSummary(ORM):
    id: str
    name: str
    description: str
    mission: str
    template_key: str | None
    agent_count: int = 0
    department_count: int = 0
    project_count: int = 0
    created_at: datetime
    updated_at: datetime


class OrganizationOut(ORM):
    id: str
    name: str
    description: str
    mission: str
    base_instructions: str
    policy: OrgPolicy
    template_key: str | None
    default_project_id: str | None

    @field_validator("policy", mode="before")
    @classmethod
    def _stored_policy(cls, value: Any) -> Any:
        return stored_policy(value) if isinstance(value, dict) else value

    created_at: datetime
    updated_at: datetime
    departments: list[DepartmentOut]
    agents: list[AgentOut]
    collaborations: list[CollaborationOut]


class LayoutItem(BaseModel):
    id: str
    x: float
    y: float


class LayoutIn(BaseModel):
    positions: list[LayoutItem]


# ── 템플릿 ─────────────────────────────────────────────────────────────────


class TemplateSummary(BaseModel):
    key: str
    name: str
    description: str
    departments: list[str]
    agent_count: int


class FromTemplateIn(BaseModel):
    template_key: str
    name: str | None = Field(default=None, max_length=120)


# ── 프로젝트 ───────────────────────────────────────────────────────────────


class ProjectRootIn(BaseModel):
    path: str = Field(min_length=1)
    max_depth: int = Field(default=2, ge=0, le=4)


class ProjectRootOut(ORM):
    id: str
    path: str
    max_depth: int
    exists: bool = True


class ProjectCandidate(BaseModel):
    name: str
    path: str
    kind: str
    is_git: bool
    registered: bool


class ProjectIn(BaseModel):
    path: str = Field(min_length=1)
    name: str | None = Field(default=None, max_length=120)
    description: str = ""
    organization_id: str | None = None


class ProjectPatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    description: str | None = None
    organization_id: str | None = None


class GitInfo(BaseModel):
    is_repo: bool
    branch: str | None = None
    head: str | None = None
    head_subject: str | None = None
    dirty_files: int = 0
    ahead: int | None = None
    behind: int | None = None
    remote: str | None = None
    error: str | None = None


class ProjectOut(ORM):
    id: str
    name: str
    path: str
    description: str
    kind: str
    organization_id: str | None
    exists: bool = True
    created_at: datetime
    updated_at: datetime


class ProjectDetail(ProjectOut):
    git: GitInfo


# ── 실행 기록(Phase 3·5에서 채워짐) ────────────────────────────────────────


class TaskOut(ORM):
    id: str
    organization_id: str
    project_id: str | None
    parent_id: str | None
    assignee_id: str | None
    title: str
    status: str
    priority: int
    created_at: datetime
    updated_at: datetime


class ApprovalOut(ORM):
    id: str
    organization_id: str
    agent_id: str
    kind: str
    summary: str
    detail: dict[str, Any] = Field(default_factory=dict)
    status: str
    created_at: datetime


class ActivityOut(ORM):
    id: str
    organization_id: str | None
    agent_id: str | None
    kind: str
    summary: str
    created_at: datetime


class WorkspaceOverview(BaseModel):
    organizations: list[OrganizationSummary]
    projects: list[ProjectOut]
    running_agents: list[AgentOut]
    recent_tasks: list[TaskOut]
    pending_approvals: list[ApprovalOut]
    activity: list[ActivityOut]


# ── 시스템 ─────────────────────────────────────────────────────────────────


class RuntimeInfo(BaseModel):
    id: str
    name: str
    available: bool
    version: str | None = None
    path: str | None = None
    detail: str | None = None


class SystemInfo(BaseModel):
    version: str
    data_dir: str
    runtimes: list[RuntimeInfo]
