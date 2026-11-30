/**
 * 승인 요청의 '항상 허용' 버튼 상태(#105). 화면 없는 순수 함수이고 approvalActions.test.ts로 고정한다.
 * 규칙을 만들 수 없는 요청(always_rule = null)이면 버튼을 끄고 강조색도 뺀다:
 * 공용 Button의 disabled는 흐리게만 해서, warning 변형이면 금색 배경이 남아 눌릴 것처럼 보였다.
 */

export interface AlwaysButtonState {
  disabled: boolean;
  /** 규칙을 만들 수 없어 꺼졌는지(결정 요청 중이라 잠깐 꺼진 것과 구분). */
  unavailable: boolean;
  variant: "warning" | "secondary";
}

export function alwaysButtonState(alwaysRule: string | null | undefined, busy: boolean): AlwaysButtonState {
  const unavailable = !alwaysRule;
  return { disabled: unavailable || busy, unavailable, variant: unavailable ? "secondary" : "warning" };
}
