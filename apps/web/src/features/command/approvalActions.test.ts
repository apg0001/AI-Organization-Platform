import { describe, expect, it } from "vitest";

import { alwaysButtonState } from "./approvalActions";

describe("'항상 허용' 버튼 상태", () => {
  it("always_rule이 null이면 끄고 강조색(warning)을 뺀다", () => {
    expect(alwaysButtonState(null, false)).toEqual({ disabled: true, unavailable: true, variant: "secondary" });
    expect(alwaysButtonState(undefined, false)).toEqual({ disabled: true, unavailable: true, variant: "secondary" });
    expect(alwaysButtonState("", false).disabled).toBe(true);
  });
  it("규칙이 있으면 켜고 강조한다. 결정 요청 중에는 잠깐 끈다(강조색은 유지)", () => {
    expect(alwaysButtonState("Bash(npm test:*)", false)).toEqual({ disabled: false, unavailable: false, variant: "warning" });
    expect(alwaysButtonState("Bash(npm test:*)", true)).toEqual({ disabled: true, unavailable: false, variant: "warning" });
  });
});
