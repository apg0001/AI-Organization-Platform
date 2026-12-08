import { describe, expect, it } from "vitest";

import { RESULT_META, logFileName, needsAttention, newerVersion, resultMeta } from "./updateStatus";

describe("자동 업데이트 결과 표시(#140)", () => {
  it("결과 → 이름", () => {
    expect(Object.fromEntries(Object.entries(RESULT_META).map(([k, v]) => [k, v.label]))).toEqual({
      up_to_date: "최신",
      updated: "업데이트됨",
      deferred_busy: "작업 중이라 미룸",
      failed_rolled_back: "실패 후 이전 버전으로 복구",
      failed: "실패",
      disabled: "꺼짐",
    });
    expect(resultMeta("something_new")).toEqual({ label: "알 수 없음(something_new)", tone: "muted" });
  });
  it("실패·복구만 눈에 띄게", () => {
    expect(needsAttention("failed")).toBe(true);
    expect(needsAttention("failed_rolled_back")).toBe(true);
    for (const r of ["up_to_date", "updated", "deferred_busy", "disabled", "x"]) expect(needsAttention(r)).toBe(false);
  });
  it("새 버전·로그 파일 이름", () => {
    expect(newerVersion({ current_version: "0.8.0", latest_version: "0.9.0" })).toBe("0.9.0");
    expect(newerVersion({ current_version: "0.9.0", latest_version: "0.9.0" })).toBeNull();
    expect(newerVersion({ current_version: "0.9.0", latest_version: null })).toBeNull();
    expect(logFileName("/home/pi/.ai-org/logs/update-2026-12-07.log")).toBe("update-2026-12-07.log");
    expect(logFileName(null)).toBeNull();
  });
});
