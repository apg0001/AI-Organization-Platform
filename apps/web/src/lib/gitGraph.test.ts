import { describe, expect, it } from "vitest";

import { aheadBehindText, layoutGraph, localBranches } from "./gitGraph";

const c = (sha: string, ...parents: string[]) => ({ sha, parents });

describe("레인 배정(#123)", () => {
  it("직선: 모두 레인 0", () => {
    const { rows, width } = layoutGraph([c("c", "b"), c("b", "a"), c("a")]);
    expect(rows.map((r) => r.lane)).toEqual([0, 0, 0]);
    expect(width).toBe(1);
    expect(rows[2]!.edges.filter((e) => e.kind === "down")).toEqual([]); // 뿌리 커밋은 아래로 선이 없다
  });

  it("분기: 두 가지 끝이 각자 레인을 쓰고 공통 조상에서 합류", () => {
    // f(feature) → b, d(main) → b, b → a
    const { rows, width } = layoutGraph([c("f", "b"), c("d", "b"), c("b", "a"), c("a")]);
    expect(rows.map((r) => r.lane)).toEqual([0, 1, 0, 0]);
    expect(width).toBe(2);
    // b에서 레인 0과 1이 모인다.
    expect(rows[2]!.edges.filter((e) => e.kind === "up").map((e) => e.from).sort()).toEqual([0, 1]);
  });

  it("병합: 병합 커밋에서 두 선이 내려가고 표시된다", () => {
    // m = merge(d, f), d → b, f → b, b → a
    const { rows } = layoutGraph([c("m", "d", "f"), c("d", "b"), c("f", "b"), c("b", "a"), c("a")]);
    expect(rows[0]!.merge).toBe(true);
    expect(rows[0]!.edges.filter((e) => e.kind === "down").map((e) => e.to)).toEqual([0, 1]);
    expect(rows.map((r) => r.lane)).toEqual([0, 0, 1, 0, 0]);
    // d 행에서 레인 1(f를 기다림)은 지나간다.
    expect(rows[1]!.edges).toContainEqual({ from: 1, to: 1, kind: "through" });
  });

  it("레인 상한: 넘으면 접고(collapsed) 넘는 레인은 마지막 자리로", () => {
    // 끝이 8개인 가지들이 모두 r로 모인다.
    const tips = Array.from({ length: 8 }, (_, i) => c(`t${i}`, "r"));
    const { rows, width } = layoutGraph([...tips, c("r")], 3);
    expect(rows.slice(0, 8).map((r) => r.lane)).toEqual([0, 1, 2, 3, 3, 3, 3, 3]);
    expect(rows.slice(3, 8).every((r) => r.collapsed)).toBe(true);
    expect(width).toBe(4); // 3 + 접힘 칸 1
    for (const row of rows) for (const e of row.edges) expect(Math.max(e.from, e.to)).toBeLessThanOrEqual(3);
  });
});

describe("앞섬·뒤짐 문구와 브랜치 목록", () => {
  it("문구", () => {
    expect(aheadBehindText({ name: "develop", ahead: 3, behind: 1 })).toBe("develop 대비 3 앞섬 · 1 뒤짐");
    expect(aheadBehindText({ name: "develop", ahead: 2, behind: 0 })).toBe("develop 대비 2 앞섬");
    expect(aheadBehindText({ name: "main", ahead: 0, behind: 0 })).toBe("main과(와) 같음");
  });
  it("원격 추적 브랜치는 빼고 현재 브랜치를 넣는다", () => {
    expect(localBranches([["main", "origin/main"], ["feat/#123-x"], ["HEAD -> develop"]], "work")).toEqual([
      "develop",
      "feat/#123-x",
      "main",
      "work",
    ]);
  });
});
