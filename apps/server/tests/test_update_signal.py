"""#140: 자동 업데이트 스크립트와의 파일 계약(바쁨 신호·업데이트 결과)."""

from __future__ import annotations

import json
import os
import stat
import threading
import time
from collections.abc import Iterator
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from ai_org import __version__
from ai_org.config import Settings
from ai_org.main import create_app
from ai_org.services import update_signal
from tests.test_chat import FakeRuntime, setup_org, wait_message


@pytest.fixture
def fake() -> FakeRuntime:
    return FakeRuntime()


@pytest.fixture
def chat(settings: Settings, fake: FakeRuntime) -> Iterator[TestClient]:
    with TestClient(
        create_app(settings, runtime_for=lambda _id: fake), base_url="http://127.0.0.1:8000"
    ) as c:
        yield c


def activity(settings: Settings) -> dict[str, Any]:
    data: dict[str, Any] = json.loads((settings.home / "runtime" / "activity.json").read_text())
    return data


def until(condition: Any, timeout: float = 5) -> Any:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if result := condition():
            return result
        time.sleep(0.02)
    raise AssertionError("조건이 되지 않았습니다")


def test_write_activity_is_atomic_and_private(tmp_path: Path) -> None:
    update_signal.write_activity(tmp_path, 2, 1)
    path = tmp_path / "runtime" / "activity.json"
    data = json.loads(path.read_text())
    assert set(data) == {"pid", "version", "running_runs", "pending_approvals", "updated_at"}
    assert data["pid"] == os.getpid() and data["version"] == __version__
    assert data["running_runs"] == 2 and data["pending_approvals"] == 1
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert stat.S_IMODE(path.parent.stat().st_mode) == 0o700
    update_signal.write_activity(tmp_path, 0, 0)
    assert json.loads(path.read_text())["running_runs"] == 0
    assert [p.name for p in path.parent.iterdir()] == ["activity.json"]  # 임시 파일이 남지 않는다


def test_activity_follows_runs_and_approvals(chat: TestClient, fake: FakeRuntime, settings: Settings) -> None:
    assert activity(settings)["running_runs"] == 0  # 시작할 때 쓴다
    org, conv = setup_org(chat)
    ceo = next(a for a in org["agents"] if a["is_lead"])
    chat.patch(
        f"/api/v1/organizations/{org['id']}/agents/{ceo['id']}",
        json={"permissions": {**ceo["permissions"], "allow_shell": True, "require_approval": ["shell"]}},
    )
    gate = threading.Event()
    fake.script = [("gate", gate), ("tool", "Bash", {"command": "npm test"}), ("text", "끝")]
    reply = chat.post(f"/api/v1/conversations/{conv['id']}/messages", json={"content": "x"}).json()
    assert activity(settings)["running_runs"] == 1  # 실행 시작
    gate.set()
    pending = until(lambda: chat.get("/api/v1/approvals").json())
    assert until(lambda: activity(settings)["pending_approvals"] == 1)  # 승인 생성
    chat.post(f"/api/v1/approvals/{pending[0]['id']}/decision", json={"allow": True})
    wait_message(chat, conv["id"], reply["assistant_message_ids"][0])
    final = until(lambda: (a := activity(settings))["running_runs"] == 0 and a)
    assert final["pending_approvals"] == 0  # 결정·실행 종료


def write_status(settings: Settings, content: str | bytes) -> None:
    path = settings.home / "update" / "status.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(content, bytes):
        path.write_bytes(content)
    else:
        path.write_text(content)


def test_update_status_api(chat: TestClient, settings: Settings) -> None:
    assert chat.get("/api/v1/system/update").json() == {"version": __version__, "auto_update": None}
    status = {
        "checked_at": "2026-12-08T04:00:00+09:00",
        "current_version": "0.9.0",
        "latest_version": "0.10.0",
        "result": "updated",
        "message": "0.10.0으로 업데이트했습니다.",
        "updated_at": "2026-12-08T04:01:00+09:00",
        "log_path": "/home/u/.ai-org/update/update-20261208.log",
        "extra": "무시",
    }
    write_status(settings, json.dumps(status))
    body = chat.get("/api/v1/system/update").json()["auto_update"]
    assert body == {
        "checked_at": "2026-12-08T04:00:00+09:00",
        "current_version": "0.9.0",
        "latest_version": "0.10.0",
        "result": "updated",
        "message": "0.10.0으로 업데이트했습니다.",
        "updated_at": "2026-12-08T04:01:00+09:00",
        "log_file": "update-20261208.log",  # 경로는 내보내지 않는다
    }
    write_status(settings, json.dumps({"result": "rm -rf", "updated_at": None, "message": 3}))
    body = chat.get("/api/v1/system/update").json()["auto_update"]
    assert body["result"] is None and body["updated_at"] is None and body["message"] is None


@pytest.mark.parametrize(
    "content",
    ["{broken", "[1, 2]", b"\xff\xfe", "[" * 100_000, json.dumps({"message": "x" * (64 * 1024)})],
)
def test_update_status_broken_or_large_is_ignored(chat: TestClient, settings: Settings, content: Any) -> None:
    write_status(settings, content)
    res = chat.get("/api/v1/system/update")
    assert res.status_code == 200 and res.json()["auto_update"] is None


def test_update_status_requires_login(settings: Settings) -> None:
    with TestClient(
        create_app(replace(settings, auth_enabled=True)), base_url="http://127.0.0.1:8000"
    ) as api:
        assert api.get("/api/v1/system/update").status_code == 401
