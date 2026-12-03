import { describe, expect, it } from "vitest";

import { MAX_TITLE_LENGTH, cleanTitle, titleProblem } from "./conversationTitle";

describe("대화 이름 바꾸기 검사(#121)", () => {
  it("빈 값·공백만은 막는다", () => {
    expect(titleProblem("원래", "")).toBe("이름을 입력하세요.");
    expect(titleProblem("원래", "   ")).toBe("이름을 입력하세요.");
  });
  it("200자까지(앞뒤 공백은 빼고 센다)", () => {
    expect(titleProblem("원래", "가".repeat(MAX_TITLE_LENGTH))).toBeNull();
    expect(titleProblem("원래", ` ${"가".repeat(MAX_TITLE_LENGTH)} `)).toBeNull();
    expect(titleProblem("원래", "가".repeat(MAX_TITLE_LENGTH + 1))).toContain("200자");
  });
  it("바뀐 것이 없으면 same", () => {
    expect(titleProblem("원래", " 원래 ")).toBe("same");
    expect(titleProblem("원래", "새 이름")).toBeNull();
    expect(cleanTitle("  새 이름 ")).toBe("새 이름");
  });
});
