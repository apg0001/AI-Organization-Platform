/**
 * 자동 업데이트 상태(#140). GET /system/update의 auto_update를 화면 글자로 바꾼다. updateStatus.test.ts로 고정한다.
 * 외부 자동 업데이트 스크립트(라즈베리 파이)가 남긴 마지막 결과이며, 앱은 읽기만 한다.
 */

export type UpdateResult = "up_to_date" | "updated" | "deferred_busy" | "failed_rolled_back" | "failed" | "disabled";

export interface AutoUpdate {
  checked_at: string | null;
  current_version: string | null;
  latest_version: string | null;
  result: UpdateResult | string;
  message: string | null;
  updated_at: string | null;
  log_file: string | null;
}

export interface UpdateStatus {
  version: string;
  auto_update: AutoUpdate | null;
}

export type UpdateTone = "ok" | "info" | "warning" | "danger" | "muted";

export const RESULT_META: Record<UpdateResult, { label: string; tone: UpdateTone }> = {
  up_to_date: { label: "최신", tone: "ok" },
  updated: { label: "업데이트됨", tone: "ok" },
  deferred_busy: { label: "작업 중이라 미룸", tone: "info" },
  failed_rolled_back: { label: "실패 후 이전 버전으로 복구", tone: "warning" },
  failed: { label: "실패", tone: "danger" },
  disabled: { label: "꺼짐", tone: "muted" },
};

/** 결과 → 이름과 강조. 모르는 결과는 값 그대로 보인다(서버가 새 값을 더해도 숨기지 않게). */
export function resultMeta(result: string): { label: string; tone: UpdateTone } {
  return RESULT_META[result as UpdateResult] ?? { label: `알 수 없음(${result})`, tone: "muted" };
}

/** 실패·복구처럼 사용자가 봐야 하는 결과인지. */
export function needsAttention(result: string): boolean {
  const tone = resultMeta(result).tone;
  return tone === "warning" || tone === "danger";
}

/** 지금 쓰는 버전보다 새 버전이 있다고 알려 줄지(최신 버전이 있고 현재와 다를 때). */
export function newerVersion(update: Pick<AutoUpdate, "current_version" | "latest_version">): string | null {
  const latest = update.latest_version?.trim();
  if (!latest || latest === update.current_version?.trim()) return null;
  return latest;
}

/** 로그 경로에서 파일 이름만(전체 경로는 title로). */
export function logFileName(path: string | null): string | null {
  if (!path) return null;
  return path.split(/[\\/]/).pop() || null;
}

export const NOT_CONFIGURED = "자동 업데이트가 설정되지 않았습니다(설치 방법: docs/DEPLOYMENT.md).";
