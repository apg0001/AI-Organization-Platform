import { describe, expect, it } from "vitest";

import { ApiError } from "./api";
import { isMissing, nextOrg, shouldRetry } from "./missingOrg";

describe("지워진 조직을 다시 조회하지 않기", () => {
  it("4xx는 재시도하지 않고, 연결 오류·5xx는 한 번 재시도", () => {
    expect(shouldRetry(0, new ApiError(404, "없음", null))).toBe(false);
    expect(shouldRetry(0, new ApiError(422, "검증", null))).toBe(false);
    expect(shouldRetry(0, new ApiError(503, "일시", null))).toBe(true);
    expect(shouldRetry(1, new ApiError(503, "일시", null))).toBe(false);
    expect(shouldRetry(0, new Error("연결 끊김"))).toBe(true);
  });
  it("404만 '없음'으로 본다", () => {
    expect(isMissing(new ApiError(404, "없음", null))).toBe(true);
    expect(isMissing(new ApiError(403, "금지", null))).toBe(false);
    expect(isMissing(new Error("x"))).toBe(false);
  });
  it("없어진 조직 대신 남은 첫 조직, 없으면 null", () => {
    expect(nextOrg(["a", "b"], "a")).toBe("b");
    expect(nextOrg(["a", "b"], "gone")).toBe("a");
    expect(nextOrg(["a"], "a")).toBeNull();
    expect(nextOrg([], "a")).toBeNull();
  });
});
