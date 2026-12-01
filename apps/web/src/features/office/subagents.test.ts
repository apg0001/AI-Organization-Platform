import { describe, expect, it } from "vitest";

import type { Agent } from "@/lib/api";

import { toOfficeState } from "./orgOffice";
import { type ActiveRun, applySubagentEvent, placeSubagents, subagentSummary } from "./subagents";

const started = (tool: string, kind = "Explore", run = "m1", agent = "lead") => ({
  type: "subagent.started",
  run_id: run,
  agent_id: agent,
  conversation_id: "c1",
  tool_use_id: tool,
  subagent_type: kind,
  description: "코드 둘러보기",
  at: "2026-12-01T00:00:00Z",
});

describe("서브 에이전트 실시간 반영(#108)", () => {
  it("시작하면 생기고 끝나면 사라진다", () => {
    let runs: ActiveRun[] = [];
    runs = applySubagentEvent(runs, started("t1"));
    expect(runs).toHaveLength(1);
    expect(runs[0]!.active_subagents.map((s) => s.subagent_type)).toEqual(["Explore"]);
    runs = applySubagentEvent(runs, { type: "subagent.finished", tool_use_id: "t1" });
    expect(runs[0]!.active_subagents).toEqual([]);
  });
  it("같은 tool_use_id는 한 번만, 바뀐 것이 없으면 같은 배열", () => {
    const once = applySubagentEvent([], started("t1"));
    expect(applySubagentEvent(once, started("t1"))).toBe(once);
    expect(applySubagentEvent(once, { type: "subagent.finished", tool_use_id: "nope" })).toBe(once);
    expect(applySubagentEvent(once, { type: "message.delta" })).toBe(once);
  });
  it("서브 에이전트의 도구 활동(parent_tool_use_id)을 그 캐릭터에 붙인다", () => {
    const runs = applySubagentEvent(applySubagentEvent([], started("t1")), {
      type: "run.activity",
      entry: { parent_tool_use_id: "t1", activity: "reading" },
    });
    expect(runs[0]!.active_subagents[0]!.activity).toBe("reading");
  });
});

describe("배치와 상한", () => {
  const runs = [1, 2, 3, 4, 5, 6].reduce<ActiveRun[]>((list, n) => applySubagentEvent(list, started(`t${n}`, n === 6 ? "Plan" : "Explore")), []);
  it("부모당 최대 4명, 넘는 수는 마지막 캐릭터에 hidden으로", () => {
    const placed = placeSubagents(runs, new Set(["lead"]));
    expect(placed).toHaveLength(4);
    expect(placed.map((p) => p.hidden)).toEqual([0, 0, 0, 2]);
    expect(placed.every((p) => p.parent_agent_id === "lead")).toBe(true);
  });
  it("부모가 사무실에 없으면 그리지 않는다", () => {
    expect(placeSubagents(runs, new Set(["other"]))).toEqual([]);
  });
  it("실행 패널 요약", () => {
    expect(subagentSummary(runs, "lead")).toBe("서브 에이전트 6개(Explore, Plan)");
    expect(subagentSummary(runs, "other")).toBeNull();
  });
});

describe("toOfficeState에 서브 에이전트 캐릭터", () => {
  const lead = {
    id: "lead",
    organization_id: "o",
    name: "CEO",
    title: "",
    role: "",
    responsibilities: [],
    expertise: [],
    instructions: "",
    department_id: null,
    reports_to_id: null,
    is_lead: true,
    enabled: true,
    runtime: "claude-code",
    model: null,
    allowed_skills: [],
    allowed_mcp_servers: [],
    allowed_plugins: [],
    permissions: {} as Agent["permissions"],
    status: "working",
    pos_x: null,
    pos_y: null,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
  } as Agent;

  it("부모 세션의 subagent 캐릭터로 만들고 이름표는 종류(+n)", () => {
    const runs = [1, 2, 3, 4, 5].reduce<ActiveRun[]>((list, n) => applySubagentEvent(list, started(`t${n}`)), []);
    const state = toOfficeState([lead], {}, placeSubagents(runs, new Set(["lead"])));
    const subs = state.agents.filter((a) => a.role === "subagent");
    expect(subs).toHaveLength(4);
    expect(subs[0]).toMatchObject({ id: "sub:t1", session_id: "lead", parent_agent_id: "lead", label: "Explore", turn_state: "WORKING" });
    expect(subs[3]!.label).toBe("Explore +1");
  });
  it("끝나면(목록에서 빠지면) 캐릭터도 없다", () => {
    const runs = applySubagentEvent(applySubagentEvent([], started("t1")), { type: "subagent.finished", tool_use_id: "t1" });
    const state = toOfficeState([lead], {}, placeSubagents(runs, new Set(["lead"])));
    expect(state.agents.filter((a) => a.role === "subagent")).toEqual([]);
    expect(state.agents).toHaveLength(1);
  });
});
