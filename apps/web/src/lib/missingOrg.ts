/**
 * 지워진 조직을 다시 조회하지 않기(간헐 404 수정). 화면 없는 순수 함수이고 missingOrg.test.ts로 고정한다.
 *
 * 다른 창·API로 조직이 지워져도 이 창은 그 조직을 '현재 조직'(localStorage)으로 들고 있을 수 있다.
 * 그러면 그 조직 조회가 404가 되고, 예전에는 재시도(1회)와 새로고침마다 같은 404가 반복됐다.
 * - 4xx(없음·권한·검증 오류)는 다시 시도해도 같으므로 재시도하지 않는다.
 * - 현재 조직 조회가 404면 그 조직을 버리고 남은 조직(없으면 없음)으로 옮긴다(CurrentOrgProvider).
 */

import { ApiError } from "./api";

/** react-query 재시도 판단: 4xx는 재시도하지 않고, 그 밖(연결 끊김·5xx)은 maxRetries번까지. */
export function shouldRetry(failureCount: number, error: unknown, maxRetries = 1): boolean {
  if (error instanceof ApiError && error.status >= 400 && error.status < 500) return false;
  return failureCount < maxRetries;
}

/** 조회 오류가 '그 조직이 없음'인지. */
export function isMissing(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

/** 없어진 조직 대신 고를 조직: 목록에서 그 조직을 뺀 첫 조직, 없으면 null. */
export function nextOrg(orgIds: readonly string[], missingId: string): string | null {
  return orgIds.find((id) => id !== missingId) ?? null;
}
