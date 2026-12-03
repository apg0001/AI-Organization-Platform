/**
 * 커밋 그래프 레인 배정(#123). 화면 없는 순수 함수이고 gitGraph.test.ts로 고정한다.
 *
 * 입력은 위(최신)에서 아래로 topo 순서인 커밋 목록(서버 `git log --topo-order`)과 각 커밋의 parents.
 * 알고리즘(일반적인 'lane' 방식):
 * - lanes[i] = 그 레인이 다음에 기다리는 커밋 sha(없으면 빈 칸).
 * - 커밋 c를 만나면: c를 기다리던 레인들 중 가장 왼쪽이 c의 레인. 나머지 같은 레인들은 여기서 합류(선이 c로 모임)하고 비운다.
 *   기다리는 레인이 없으면(목록의 첫 커밋·새 가지 끝) 빈 칸이나 오른쪽 끝에 새 레인을 연다.
 * - c의 첫 부모는 c의 레인을 이어받고, 둘째 이후 부모(병합)는 이미 그 부모를 기다리는 레인이 있으면 그리로, 없으면 새 레인을 연다.
 * - 레인 수가 maxLanes를 넘으면 넘는 레인은 '접힘'으로 보고 그리지 않는다(collapsed 표시).
 */

export interface GraphCommitInput {
  sha: string;
  parents: string[];
}

export interface GraphEdge {
  /** 이 행의 위쪽(이전 행과의 경계)에서 출발하는 레인 → 이 커밋 점으로, 또는 아래로 지나가는 선. */
  from: number;
  to: number;
  /** "up": 위 경계에서 점까지(합류 포함), "down": 점에서 아래 경계까지(부모로), "through": 위에서 아래로 지나감. */
  kind: "up" | "down" | "through";
}

export interface GraphRow {
  sha: string;
  /** 이 커밋의 레인(0부터). 접힌 레인이면 maxLanes(그리는 마지막 자리)에 놓는다. */
  lane: number;
  edges: GraphEdge[];
  /** 병합 커밋(부모 둘 이상). */
  merge: boolean;
  /** 이 행에서 maxLanes를 넘는 레인이 있어 일부 선을 그리지 않았는지. */
  collapsed: boolean;
}

export interface GraphLayout {
  rows: GraphRow[];
  /** 그리는 레인 수(최대 maxLanes + 접힘 칸 1). */
  width: number;
}

export const MAX_LANES = 6;

export function layoutGraph(commits: GraphCommitInput[], maxLanes = MAX_LANES): GraphLayout {
  let lanes: (string | null)[] = [];
  const rows: GraphRow[] = [];
  let width = 1;
  const clamp = (lane: number) => Math.min(lane, maxLanes);

  for (const commit of commits) {
    const waiting = lanes.flatMap((sha, i) => (sha === commit.sha ? [i] : []));
    let lane: number;
    if (waiting.length) lane = waiting[0]!;
    else {
      const free = lanes.indexOf(null);
      lane = free >= 0 ? free : lanes.length;
    }
    const before = [...lanes];
    const edges: GraphEdge[] = [];
    // 위에서 내려오는 선: 이 커밋을 기다리던 레인은 점으로 모이고, 나머지는 지나간다.
    before.forEach((sha, i) => {
      if (sha === null) return;
      if (sha === commit.sha) edges.push({ from: i, to: lane, kind: "up" });
    });
    // 이 커밋을 기다리던 레인은 비운다(합류).
    lanes = lanes.map((sha) => (sha === commit.sha ? null : sha));
    while (lanes.length <= lane) lanes.push(null);
    // 부모 배정.
    const [first, ...rest] = commit.parents;
    lanes[lane] = first ?? null;
    if (first) edges.push({ from: lane, to: lane, kind: "down" });
    for (const parent of rest) {
      let target = lanes.indexOf(parent);
      if (target < 0) {
        const free = lanes.indexOf(null);
        target = free >= 0 ? free : lanes.length;
        while (lanes.length <= target) lanes.push(null);
        lanes[target] = parent;
      }
      edges.push({ from: lane, to: target, kind: "down" });
    }
    // 지나가는 선: 위에도 있고 아래에도 같은 커밋을 기다리는 레인.
    lanes.forEach((sha, i) => {
      if (sha !== null && i !== lane && before[i] === sha) edges.push({ from: i, to: i, kind: "through" });
    });
    // 오른쪽 끝의 빈 레인은 줄인다.
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();

    const used = Math.max(lane, ...edges.map((e) => Math.max(e.from, e.to))) + 1;
    const collapsed = used > maxLanes;
    width = Math.max(width, Math.min(used, maxLanes + (collapsed ? 1 : 0)));
    rows.push({
      sha: commit.sha,
      lane: clamp(lane),
      edges: edges
        .filter((e) => e.from < maxLanes || e.to < maxLanes || e.kind !== "through")
        .map((e) => ({ ...e, from: clamp(e.from), to: clamp(e.to) })),
      merge: commit.parents.length > 1,
      collapsed,
    });
  }
  return { rows, width };
}

/** "develop 대비 3 앞섬 · 1 뒤짐". 같으면 "develop과 같음". */
export function aheadBehindText(base: { name: string; ahead: number; behind: number }): string {
  if (base.ahead === 0 && base.behind === 0) return `${base.name}과(와) 같음`;
  const parts = [base.ahead ? `${base.ahead} 앞섬` : null, base.behind ? `${base.behind} 뒤짐` : null].filter(Boolean);
  return `${base.name} 대비 ${parts.join(" · ")}`;
}

/** 원격 추적 브랜치로 보는 접두(서버는 refs/remotes/를 떼고 "origin/main"처럼 준다). */
const REMOTE_PREFIXES = ["origin/", "upstream/"];

/**
 * 기준 브랜치 선택지: 응답 refs에서 로컬 브랜치로 보이는 이름 + 현재 브랜치.
 * 서버 refs는 짧은 이름이라 태그와 로컬 브랜치를 구분할 수 없다(태그도 섞일 수 있음). 원격 추적 브랜치(origin/…)는 뺀다.
 */
export function localBranches(refs: string[][], current?: string | null): string[] {
  const names = new Set<string>();
  if (current) names.add(current);
  for (const list of refs) {
    for (const raw of list) {
      const ref = raw.replace(/^HEAD -> /, "").replace(/^tag: /, "").trim();
      if (!ref || ref === "HEAD" || REMOTE_PREFIXES.some((p) => ref.startsWith(p))) continue;
      names.add(ref);
    }
  }
  return [...names].sort();
}
