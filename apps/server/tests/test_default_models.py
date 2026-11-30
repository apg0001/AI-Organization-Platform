"""#106: 조직 기본 모델·시스템 기본 모델·결정 순서."""

from __future__ import annotations

import json
from collections.abc import Iterator
from dataclasses import replace
from typing import Any

import pytest
from fastapi.testclient import TestClient

from ai_org.config import Settings
from ai_org.main import create_app
from ai_org.models import Organization
from ai_org.services.model_defaults import effective_model
from tests.test_chat import FakeRuntime, setup_org, wait_message
from tests.test_designs import DesignerRuntime, wait_idle

BASE = "http://127.0.0.1:8000"


@pytest.fixture
def fake() -> FakeRuntime:
    return FakeRuntime()


@pytest.fixture
def chat(settings: Settings, fake: FakeRuntime, monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    monkeypatch.delenv("ANTHROPIC_MODEL", raising=False)
    with TestClient(create_app(settings, runtime_for=lambda _id: fake), base_url=BASE) as c:
        yield c


def test_effective_model_order() -> None:
    assert effective_model("haiku", "sonnet", "opus") == ("haiku", "agent")
    assert effective_model(None, "sonnet", "opus") == ("sonnet", "organization")
    assert effective_model(None, None, "opus") == ("opus", "system")
    assert effective_model(None, None, None) == (None, "claude_code")
    # 형식이 틀린 저장값·빈 값은 없는 것으로 보고 다음 단계로 넘어간다.
    assert effective_model("--bad", "", "fable") == ("fable", "system")
    assert effective_model(" ", "-x", None) == (None, "claude_code")


def test_org_default_model_patch(chat: TestClient) -> None:
    org, _ = setup_org(chat)
    url = f"/api/v1/organizations/{org['id']}"
    assert org["policy"]["default_model"] is None  # 새 필드의 기본값
    res = chat.patch(url, json={"policy": {"default_model": " opus "}})
    assert res.status_code == 200 and res.json()["policy"]["default_model"] == "opus"
    # 다른 정책 필드만 보내도 default_model은 지워지지 않는다(보낸 필드만 바꾼다).
    res = chat.patch(url, json={"policy": {"max_concurrent_agents": 5}})
    policy = res.json()["policy"]
    assert policy["default_model"] == "opus" and policy["max_concurrent_agents"] == 5
    # null이면 기본값으로 되돌린다.
    res = chat.patch(url, json={"policy": {"default_model": None}})
    assert res.json()["policy"]["default_model"] is None
    for bad in ("--model", "opus sonnet", "x" * 101, "'opus'"):
        res = chat.patch(url, json={"policy": {"default_model": bad}})
        assert res.status_code == 422, bad
    assert chat.get(url).json()["policy"]["default_model"] is None


def test_legacy_and_corrupt_org_policy_load(chat: TestClient) -> None:
    org, _ = setup_org(chat)
    with chat.app.state.runs.factory() as db:  # type: ignore[attr-defined]
        row = db.get(Organization, org["id"])
        row.policy = {"max_concurrent_agents": 2}  # 필드 없는 옛 값
        db.commit()
    assert chat.get(f"/api/v1/organizations/{org['id']}").json()["policy"]["default_model"] is None
    with chat.app.state.runs.factory() as db:  # type: ignore[attr-defined]
        row = db.get(Organization, org["id"])
        row.policy = {"default_model": "--dangerously-skip-permissions"}  # 형식이 틀린 저장값
        db.commit()
    res = chat.get(f"/api/v1/organizations/{org['id']}")
    assert res.status_code == 200 and res.json()["policy"]["default_model"] is None
    assert chat.post("/api/v1/designs", json={"organization_id": org["id"]}).status_code in (200, 201)
    # 다른 필드를 바꾸는 PATCH도 깨지지 않는다.
    res = chat.patch(f"/api/v1/organizations/{org['id']}", json={"policy": {"max_concurrent_agents": 4}})
    assert res.status_code == 200 and res.json()["policy"]["default_model"] is None


def test_system_default_settings_api(chat: TestClient, settings: Settings) -> None:
    res = chat.get("/api/v1/settings/models")
    assert res.status_code == 200
    assert res.json() == {
        "default_model": None,
        "claude_code_default": {"model": None, "source": None, "env": None, "settings_file": None},
    }
    res = chat.put("/api/v1/settings/models", json={"default_model": "fable"})
    assert res.status_code == 200 and res.json()["default_model"] == "fable"
    assert chat.get("/api/v1/settings/models").json()["default_model"] == "fable"
    assert chat.put("/api/v1/settings/models", json={"default_model": None}).json()["default_model"] is None
    for bad in ({"default_model": "-x"}, {"default_model": "a b"}, {}, {"default_model": 3}):
        assert chat.put("/api/v1/settings/models", json=bad).status_code == 422, bad


def test_claude_code_default_reads_only_model(
    chat: TestClient, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    secret = {"model": "sonnet", "env": {"ANTHROPIC_API_KEY": "SECRET9"}, "permissions": {"allow": ["Bash"]}}
    (settings.claude_home / "settings.json").write_text(json.dumps(secret))
    body = chat.get("/api/v1/settings/models").json()
    assert body["claude_code_default"] == {
        "model": "sonnet",
        "source": "settings_file",
        "env": None,
        "settings_file": "sonnet",
    }
    assert "SECRET9" not in json.dumps(body) and "permissions" not in json.dumps(body)
    # 서버 환경의 ANTHROPIC_MODEL이 settings.json보다 우선한다(Claude Code와 같은 순서).
    monkeypatch.setenv("ANTHROPIC_MODEL", "opus")
    cc = chat.get("/api/v1/settings/models").json()["claude_code_default"]
    assert cc == {"model": "opus", "source": "env", "env": "opus", "settings_file": "sonnet"}
    # 읽을 수 없는 파일·형식이 틀린 값은 없는 것으로 본다.
    monkeypatch.setenv("ANTHROPIC_MODEL", "--bad value")
    (settings.claude_home / "settings.json").write_text("{not json")
    cc = chat.get("/api/v1/settings/models").json()["claude_code_default"]
    assert cc == {"model": None, "source": None, "env": None, "settings_file": None}


def test_settings_models_requires_login(settings: Settings) -> None:
    with TestClient(create_app(replace(settings, auth_enabled=True)), base_url=BASE) as api:
        assert api.get("/api/v1/settings/models").status_code == 401
        assert api.put("/api/v1/settings/models", json={"default_model": "opus"}).status_code == 401
        res = api.put(
            "/api/v1/settings/models",
            json={"default_model": "opus"},
            headers={"origin": "https://evil.example"},
        )
        assert res.status_code == 403


def run_model(chat: TestClient, fake: FakeRuntime, conv: dict[str, Any]) -> str | None:
    res = chat.post(f"/api/v1/conversations/{conv['id']}/messages", json={"content": "안녕"}).json()
    wait_message(chat, conv["id"], res["assistant_message_ids"][0])
    model: str | None = fake.requests[-1].model
    return model


def test_run_uses_resolved_model(chat: TestClient, fake: FakeRuntime) -> None:
    org, conv = setup_org(chat)
    ceo = next(a for a in org["agents"] if a["is_lead"])
    assert run_model(chat, fake, conv) is None  # 아무것도 없으면 --model을 넘기지 않는다
    chat.put("/api/v1/settings/models", json={"default_model": "fable"})
    assert run_model(chat, fake, conv) == "fable"
    chat.patch(f"/api/v1/organizations/{org['id']}", json={"policy": {"default_model": "opus"}})
    assert run_model(chat, fake, conv) == "opus"
    chat.patch(f"/api/v1/organizations/{org['id']}/agents/{ceo['id']}", json={"model": "haiku"})
    assert run_model(chat, fake, conv) == "haiku"
    chat.patch(f"/api/v1/organizations/{org['id']}/agents/{ceo['id']}", json={"model": None})
    chat.patch(f"/api/v1/organizations/{org['id']}", json={"policy": {"default_model": None}})
    assert run_model(chat, fake, conv) == "fable"


def test_ai_proposal_cannot_change_models(settings: Settings) -> None:
    designer = DesignerRuntime()
    with TestClient(create_app(settings, runtime_for=lambda _id: designer), base_url=BASE) as api:
        d = api.post("/api/v1/designs", json={}).json()
        spec = d["spec"]
        spec["policy"]["default_model"] = "opus"
        spec["agents"][0]["model"] = "opus"
        spec["agents"].append({"key": "new", "name": "새 구성원", "reports_to": "ceo", "model": "fable"})
        designer.output = {"reply": "모델을 바꿨습니다.", "spec": spec}
        api.post(f"/api/v1/designs/{d['id']}/messages", json={"content": "모두 opus로"})
        d = wait_idle(api, d["id"])
        assert d["spec"]["policy"]["default_model"] is None
        assert all(a["model"] is None for a in d["spec"]["agents"])
        notes = d["messages"][-1]["notes"]
        assert any("조직 기본 모델" in n for n in notes)
        assert sum("의 모델을" in n for n in notes) == 2  # 기존 CEO·새 구성원
        assert any("새 구성원" in c for c in d["messages"][-1]["changes"])  # 모델 외 제안은 반영
        # 사용자가 조직도에서 직접 고치는 것은 그대로 반영된다.
        spec = d["spec"]
        spec["policy"]["default_model"] = "sonnet"
        res = api.put(f"/api/v1/designs/{d['id']}/spec", json={"spec": spec})
        assert res.status_code == 200 and res.json()["spec"]["policy"]["default_model"] == "sonnet"


def test_claude_settings_file_too_large_is_ignored(chat: TestClient, settings: Settings) -> None:
    from ai_org.services.model_defaults import SETTINGS_MAX_BYTES

    padding = " " * SETTINGS_MAX_BYTES
    (settings.claude_home / "settings.json").write_text('{"model": "sonnet"}' + padding)
    res = chat.get("/api/v1/settings/models")
    assert res.status_code == 200 and res.json()["claude_code_default"]["settings_file"] is None


@pytest.mark.parametrize("content", ["[" * 200_000 + "]" * 200_000, b"\xff\xfe{}"])
def test_claude_settings_file_deep_or_broken_is_ignored(
    chat: TestClient, settings: Settings, content: str | bytes
) -> None:
    path = settings.claude_home / "settings.json"
    if isinstance(content, bytes):
        path.write_bytes(content)
    else:
        path.write_text(content)
    res = chat.get("/api/v1/settings/models")
    assert res.status_code == 200 and res.json()["claude_code_default"]["settings_file"] is None
