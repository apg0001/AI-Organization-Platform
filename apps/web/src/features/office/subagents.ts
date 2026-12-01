/**
 * 진행 중인 Claude Code 서브 에이전트(#108). 사무실 캐릭터와 커맨드 센터 실행 패널이 함께 쓴다.
 *
 * 상태 원천: GET /runs 각 실행의 active_subagents(새로고침·재접속 복원) + 실시간 subagent.started / subagent.finished.
 * 실시간 이벤트는 react-query 캐시(["runs"])에 바로 반영하고, 실행이 끝나면(message.completed) 목록을 다시 받아 맞춘다.
 * 서버는 실행이 끝날 때 남은 서브 에이전트에도 finished를 보낸다(유령 캐릭터 방지).
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import { api } from "@/lib/api";
import { onLive } from "@/lib/live";

export interface SubagentInfo {
  tool_use_id: string;
  subagent_type: string;
  description: string;
  started_at: string;
  /** 서브 에이전트의 최근 도구 활동(run.activity의 parent_tool_use_id로 이어 붙임). */
  activity?: string;
}

export interface ActiveRun {
  message_id: string;
  conversation_id: string;
  agent_id: string;
  active_subagents: SubagentInfo[];
}

/** 부모당 사무실에 그리는 최대 수(라즈베리 파이 성능). 넘는 수는 마지막 캐릭터 이름표에 "+n"으로 붙인다. */
export const MAX_SUBAGENTS_PER_PARENT = 4;

export interface SubagentEvent {
  type: string;
  run_id?: unknown;
  agent_id?: unknown;
  conversation_id?: unknown;
  tool_use_id?: unknown;
  subagent_type?: unknown;
  description?: unknown;
  at?: unknown;
  entry?: unknown;
}

/** 실시간 이벤트를 실행 목록에 반영한다(같은 tool_use_id는 한 번만, 끝나면 뺀다). 바뀐 것이 없으면 같은 배열. */
export function applySubagentEvent(runs: readonly ActiveRun[], event: SubagentEvent): ActiveRun[] {
  const list = runs as ActiveRun[];
  if (event.type === "subagent.started") {
    const runId = String(event.run_id ?? "");
    const toolUseId = String(event.tool_use_id ?? "");
    if (!runId || !toolUseId) return list;
    const info: SubagentInfo = {
      tool_use_id: toolUseId,
      subagent_type: typeof event.subagent_type === "string" && event.subagent_type ? event.subagent_type : "general-purpose",
      description: typeof event.description === "string" ? event.description : "",
      started_at: typeof event.at === "string" ? event.at : new Date().toISOString(),
    };
    const run = list.find((r) => r.message_id === runId);
    if (run?.active_subagents.some((s) => s.tool_use_id === toolUseId)) return list;
    if (!run) {
      return [
        ...list,
        { message_id: runId, conversation_id: String(event.conversation_id ?? ""), agent_id: String(event.agent_id ?? ""), active_subagents: [info] },
      ];
    }
    return list.map((r) => (r === run ? { ...r, active_subagents: [...r.active_subagents, info] } : r));
  }
  if (event.type === "subagent.finished") {
    const toolUseId = String(event.tool_use_id ?? "");
    if (!list.some((r) => r.active_subagents.some((s) => s.tool_use_id === toolUseId))) return list;
    return list.map((r) => ({ ...r, active_subagents: r.active_subagents.filter((s) => s.tool_use_id !== toolUseId) }));
  }
  if (event.type === "run.activity") {
    const entry = event.entry as { parent_tool_use_id?: unknown; activity?: unknown } | undefined;
    const parent = typeof entry?.parent_tool_use_id === "string" ? entry.parent_tool_use_id : null;
    const activity = typeof entry?.activity === "string" ? entry.activity : null;
    if (!parent || !activity) return list;
    if (!list.some((r) => r.active_subagents.some((s) => s.tool_use_id === parent && s.activity !== activity))) return list;
    return list.map((r) => ({
      ...r,
      active_subagents: r.active_subagents.map((s) => (s.tool_use_id === parent ? { ...s, activity } : s)),
    }));
  }
  return list;
}

export interface PlacedSubagent extends SubagentInfo {
  parent_agent_id: string;
  /** 이 부모에서 그리지 못한 수(마지막으로 그리는 캐릭터에만, 나머지는 0). */
  hidden: number;
}

/** 부모별로 묶어 최대 수까지만 고른다. 부모가 사무실에 없는(비활성 등) 서브 에이전트는 뺀다. */
export function placeSubagents(
  runs: readonly ActiveRun[],
  parents: ReadonlySet<string>,
  max: number = MAX_SUBAGENTS_PER_PARENT,
): PlacedSubagent[] {
  const byParent = new Map<string, SubagentInfo[]>();
  const seen = new Set<string>();
  for (const run of runs) {
    if (!parents.has(run.agent_id)) continue;
    for (const s of run.active_subagents) {
      if (seen.has(s.tool_use_id)) continue;
      seen.add(s.tool_use_id);
      byParent.set(run.agent_id, [...(byParent.get(run.agent_id) ?? []), s]);
    }
  }
  const out: PlacedSubagent[] = [];
  for (const [parent, list] of byParent) {
    const shown = list.slice(0, max);
    const hidden = list.length - shown.length;
    shown.forEach((s, i) => out.push({ ...s, parent_agent_id: parent, hidden: i === shown.length - 1 ? hidden : 0 }));
  }
  return out;
}

/** 실행 패널 한 줄 요약: "서브 에이전트 2개(Explore, Plan)". 없으면 null. */
export function subagentSummary(runs: readonly ActiveRun[], agentId: string): string | null {
  const list = runs.filter((r) => r.agent_id === agentId).flatMap((r) => r.active_subagents);
  if (list.length === 0) return null;
  const kinds = [...new Set(list.map((s) => s.subagent_type))];
  const shown = kinds.slice(0, 3).join(", ") + (kinds.length > 3 ? ` 외 ${kinds.length - 3}` : "");
  return `서브 에이전트 ${list.length}개(${shown})`;
}

/** 진행 중인 실행과 서브 에이전트. 실시간 이벤트로 캐시를 고친다. */
export function useActiveRuns() {
  const queryClient = useQueryClient();
  const runs = useQuery({ queryKey: ["runs"], queryFn: () => api<ActiveRun[]>("/runs") });
  useEffect(
    () =>
      onLive((event) => {
        if (event.type === "subagent.started" || event.type === "subagent.finished" || event.type === "run.activity") {
          queryClient.setQueryData<ActiveRun[]>(["runs"], (old) => (old ? applySubagentEvent(old, event) : old));
          // 목록을 아직 못 받았을 때 온 시작 이벤트는 다시 받아 맞춘다.
          if (event.type === "subagent.started" && !queryClient.getQueryData(["runs"])) void queryClient.invalidateQueries({ queryKey: ["runs"] });
        } else if (event.type === "message.completed") {
          void queryClient.invalidateQueries({ queryKey: ["runs"] });
        }
      }),
    [queryClient],
  );
  return runs.data ?? [];
}
