/** 대화 이름 규칙(#121). 서버 ConversationPatch.title과 같다: 앞뒤 공백을 뺀 1~200자. */

export const MAX_TITLE_LENGTH = 200;

/** 저장할 이름(앞뒤 공백 제거). */
export function cleanTitle(input: string): string {
  return input.trim();
}

/** 문제가 있으면 사유, 없으면 null. 바뀐 것이 없으면 "same"(저장하지 않고 닫는다). */
export function titleProblem(current: string, input: string): string | "same" | null {
  const title = cleanTitle(input);
  if (!title) return "이름을 입력하세요.";
  if (title.length > MAX_TITLE_LENGTH) return `이름은 ${MAX_TITLE_LENGTH}자까지 쓸 수 있습니다.`;
  if (title === current) return "same";
  return null;
}
