import { describe, expect, it } from "vitest";

import { pickWindow } from "./windows";

const windows = [
  { id: "five_hour", label: "5시간" },
  { id: "seven_day", label: "주간" },
  { id: "seven_day_opus", label: "주간(Opus)" },
  { id: "seven_day_fable", label: "주간(Fable)" },
];

describe("사용량 칸 고르기(#107)", () => {
  it("Fable 칸도 다른 칸과 똑같이 고를 수 있다", () => {
    expect(pickWindow(windows, "seven_day_fable")).toEqual({ id: "seven_day_fable", label: "주간(Fable)" });
  });
  it("고른 칸이 없거나 사라졌으면 첫 칸, 칸이 없으면 undefined", () => {
    expect(pickWindow(windows, null)?.id).toBe("five_hour");
    expect(pickWindow(windows.slice(0, 3), "seven_day_fable")?.id).toBe("five_hour"); // 응답에서 Fable 칸이 빠진 경우
    expect(pickWindow([], "seven_day")).toBeUndefined();
  });
});
