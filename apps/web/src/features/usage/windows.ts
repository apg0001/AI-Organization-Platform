/**
 * 사용량 칸(windows) 고르기(#107). 칸은 고정 id(five_hour·seven_day·seven_day_opus)를 가정하지 않고
 * 서버가 준 순서·라벨 그대로 쓴다. 서버는 응답에 Fable 항목이 있을 때만 '주간(Fable)'(seven_day_fable) 칸을 뒤에 더한다.
 */

import type { UsageWindow } from "@/lib/api";

/** 추이 차트에 보일 칸: 고른 칸이 있으면 그것, 없거나 사라졌으면 첫 칸. 칸이 없으면 undefined. */
export function pickWindow<T extends Pick<UsageWindow, "id">>(windows: readonly T[], selectedId: string | null): T | undefined {
  return windows.find((w) => w.id === selectedId) ?? windows[0];
}
