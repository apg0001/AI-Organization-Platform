"""#108: Claude Code 서브 에이전트(Agent/Task 도구) 시작·끝 이벤트."""

from __future__ import annotations

import threading
import time
from collections.abc import Iterator
from typing import Any

import pytest
from fastapi.testclient import TestClient

from ai_org.config import Settings
from ai_org.main import create_app
from ai_org.runtime.fake import FakeRuntime as MarkerRuntime
from tests.test_chat import FakeRuntime, setup_org, wait_message

WS = "ws://127.0.0.1:8000/api/v1/ws"
SUB_INPUT = {
    "id": "toolu_sub1",
    "subagent_type": "Explore",
    "description": "  코드 구조를\n 살펴보기 ",
    "prompt": "x",
}


@pytest.fixture
def fake() -> FakeRuntime:
    return FakeRuntime()


@pytest.fixture
def chat(settings: Settings, fake: FakeRuntime) -> Iterator[TestClient]:
    with TestClient(
        create_app(settings, runtime_for=lambda _id: fake), base_url="http://127.0.0.1:8000"
    ) as c:
        yield c


def collect(ws: Any, until: str) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []
    while True:
        event = ws.receive_json()
        events.append(event)
        if event["type"] == until:
            return events


def interesting(events: list[dict[str, Any]]) -> list[tuple[str, str]]:
    # run.activity는 같은 항목을 시작·끝에 두 번 보낸다(버스가 보낼 때 이미 상태가 바뀌어 있을 수 있어
    # status로 거르지 않고 항목 id의 첫 등장만 쓴다).
    out = []
    seen: set[str] = set()
    for e in events:
        if e["type"] in ("subagent.started", "subagent.finished"):
            out.append((e["type"], e["status"]))
        elif e["type"] == "run.activity" and e["entry"]["id"] not in seen:
            seen.add(e["entry"]["id"])
            out.append((e["entry"]["tool"], str(e["entry"].get("parent_tool_use_id"))))
    return out


def test_subagent_events_in_order(chat: TestClient, fake: FakeRuntime) -> None:
    org, conv = setup_org(chat)
    ceo = next(a for a in org["agents"] if a["is_lead"])
    fake.script = [
        ("open", "Agent", SUB_INPUT),
        ("subtool", "Read", {"file_path": "README.md"}, "toolu_sub1"),
        ("close", "toolu_sub1", True),
        ("text", "끝"),
    ]
    with chat.websocket_connect(WS) as ws:
        res = chat.post(f"/api/v1/conversations/{conv['id']}/messages", json={"content": "조사해 줘"}).json()
        events = collect(ws, "message.completed")
    run_id = res["assistant_message_ids"][0]
    assert interesting(events) == [
        ("Agent", "None"),
        ("subagent.started", "running"),
        ("Read", "toolu_sub1"),
        ("subagent.finished", "done"),
    ]
    started = next(e for e in events if e["type"] == "subagent.started")
    assert {k: started[k] for k in started if k != "at"} == {
        "type": "subagent.started",
        "run_id": run_id,
        "agent_id": ceo["id"],
        "conversation_id": conv["id"],
        "tool_use_id": "toolu_sub1",
        "subagent_type": "Explore",
        "description": "코드 구조를 살펴보기",
        "status": "running",
    }
    read = next(e for e in events if e["type"] == "run.activity" and e["entry"]["tool"] == "Read")
    assert read["entry"]["subagent"] is True
    # 저장된 활동에도 parent_tool_use_id가 남는다(DB 스키마 변경 없음: activity JSON).
    msg = wait_message(chat, conv["id"], run_id)
    assert [(a["tool"], a["parent_tool_use_id"]) for a in msg["activity"]] == [
        ("Agent", None),
        ("Read", "toolu_sub1"),
    ]


def test_failed_subagent_and_permission_unchanged(chat: TestClient, fake: FakeRuntime) -> None:
    org, conv = setup_org(chat)
    dev = next(a for a in org["agents"] if a["name"] == "백엔드 개발자")
    # 위임 권한이 없는 에이전트는 기존과 같이 Agent 도구가 거부된다(권한 판단 변화 없음).
    fake.script = [("open", "Agent", SUB_INPUT), ("text", "끝")]
    with chat.websocket_connect(WS) as ws:
        chat.post(
            f"/api/v1/conversations/{conv['id']}/messages",
            json={"content": "x", "mention_agent_ids": [dev["id"]]},
        )
        events = collect(ws, "message.completed")
    assert interesting(events) == [
        ("Agent", "None"),
        ("subagent.started", "running"),
        ("subagent.finished", "failed"),
    ]
    assert any(e["type"] == "run.denied" and e["tool"] == "Agent" for e in events)


def test_stop_finishes_open_subagents_and_runs_api_lists_them(chat: TestClient, fake: FakeRuntime) -> None:
    _, conv = setup_org(chat)
    gate = threading.Event()
    fake.script = [("open", "Agent", SUB_INPUT), ("gate", gate), ("text", "끝")]
    with chat.websocket_connect(WS) as ws:
        res = chat.post(f"/api/v1/conversations/{conv['id']}/messages", json={"content": "조사"}).json()
        deadline = time.time() + 5
        runs: list[dict[str, Any]] = []
        while time.time() < deadline:
            runs = chat.get("/api/v1/runs").json()
            if runs and runs[0]["active_subagents"]:
                break
            time.sleep(0.02)
        assert runs[0]["message_id"] == res["assistant_message_ids"][0]
        [sub] = runs[0]["active_subagents"]
        assert sub["tool_use_id"] == "toolu_sub1" and sub["subagent_type"] == "Explore" and sub["started_at"]
        assert chat.post(f"/api/v1/conversations/{conv['id']}/stop").status_code == 200
        events = collect(ws, "message.completed")
    finished = [e for e in events if e["type"] == "subagent.finished"]
    assert [(e["tool_use_id"], e["status"]) for e in finished] == [("toolu_sub1", "cancelled")]
    assert chat.get("/api/v1/runs").json() == []


def test_marker_runtime_subagent(settings: Settings) -> None:
    runtime = MarkerRuntime()
    with TestClient(
        create_app(settings, runtime_for=lambda _id: runtime), base_url="http://127.0.0.1:8000"
    ) as c:
        _, conv = setup_org(c)
        with c.websocket_connect(WS) as ws:
            c.post(
                f"/api/v1/conversations/{conv['id']}/messages", json={"content": "[서브:Explore:구조 조사]"}
            )
            events = collect(ws, "message.completed")
    assert interesting(events) == [
        ("Agent", "None"),
        ("subagent.started", "running"),
        ("Read", "fake-sub-0"),
        ("subagent.finished", "done"),
    ]
    started = next(e for e in events if e["type"] == "subagent.started")
    assert started["subagent_type"] == "Explore" and started["description"] == "구조 조사"
