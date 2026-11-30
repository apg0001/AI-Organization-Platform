/**
 * Claude 모델 선택지와 기본 모델 결정 규칙(권한 표·권한 팝오버·에이전트 편집기 공용, models.test.ts로 고정).
 *
 * 서버는 모델 이름을 형식만 검증해 저장하고(`clean_model`), 실행을 시작할 때 Claude Code의 모델 옵션으로 넘긴다
 * (apps/server: services/runs.py → runtime/claude_code.py).
 * - 형식: 1~100자, 영문·숫자와 `. _ : - [ ]`만, `-`로 시작할 수 없다. 틀리면 저장이 422로 거부된다(사유는 실패 토스트에 그대로 보인다).
 * - 빈 값·null은 '지정 없음'이다. 실행에 쓸 모델은 에이전트 → 조직 기본 → 시스템 기본 → Claude Code 기본 순서로 정한다(#106).
 * - 예전에 저장된 값이 형식에 맞지 않으면 조회 응답에서 null로 보인다.
 * 서버는 그 이름의 모델이 실제로 있는지는 확인하지 않는다. 그래서 여기서는 Claude Code가 받는 별칭만 고르게 하고,
 * 이미 저장된 다른 값(전체 모델 ID 등)은 지우지 않고 그대로 보여 준다.
 */

/** Claude Code가 받는 모델 별칭. */
export const MODEL_ALIASES = ["fable", "opus", "sonnet", "haiku"] as const;
export type ModelAlias = (typeof MODEL_ALIASES)[number];

/** 선택 상자에서 '지정 없음'(model: null)을 나타내는 값. */
export const DEFAULT_MODEL_VALUE = "";

export const DEFAULT_MODEL_LABEL = "기본값(Claude Code 기본 모델)";

export const MODEL_NOTE = "모델은 다음 실행부터 적용됩니다(실행 중인 작업은 바뀌지 않음). 모델마다 속도와 사용량이 다릅니다.";

export function isKnownModel(model: string | null): boolean {
  return model === null || model === "" || (MODEL_ALIASES as readonly string[]).includes(model);
}

function shortName(model: string): string {
  return model === "fable" ? "Fable" : model;
}

/** 화면에 보일 이름. 목록에 없는 값은 '사용자 지정: 값'. */
export function modelLabel(model: string | null): string {
  if (model === null || model === "") return DEFAULT_MODEL_LABEL;
  return isKnownModel(model) ? shortName(model) : `사용자 지정: ${model}`;
}

export interface ModelOption {
  value: string;
  label: string;
}

/**
 * 선택지: '지정 없음'(이름은 defaultLabel) + 별칭. 지금 저장된 값이 목록에 없으면 맨 끝에 그대로 넣는다(고르지 않는 한 지워지지 않게).
 */
export function modelOptions(current: string | null, defaultLabel: string = DEFAULT_MODEL_LABEL): ModelOption[] {
  const options: ModelOption[] = [
    { value: DEFAULT_MODEL_VALUE, label: defaultLabel },
    ...MODEL_ALIASES.map((alias) => ({ value: alias, label: modelLabel(alias) })),
  ];
  if (current !== null && !isKnownModel(current)) options.push({ value: current, label: modelLabel(current) });
  return options;
}

/** 선택 상자의 값 ↔ model. */
export function modelToValue(model: string | null | undefined): string {
  return model ?? DEFAULT_MODEL_VALUE;
}
export function modelFromValue(value: string): string | null {
  return value === DEFAULT_MODEL_VALUE ? null : value;
}

/** 모델만 바꾸는 PATCH 본문. 권한 등 다른 필드는 함께 보내지 않는다. */
export function modelPatch(value: string): { model: string | null } {
  return { model: modelFromValue(value) };
}

// ── 기본 모델의 결정 순서(#106) ─────────────────────────────────────────
// 서버 services/model_defaults.py의 effective_model과 같은 규칙:
// 에이전트 model → 조직 policy.default_model → 시스템 기본 → Claude Code 기본(서버 환경 ANTHROPIC_MODEL > ~/.claude/settings.json).

export type ModelSource = "agent" | "organization" | "system" | "claude_code";

export interface ClaudeCodeDefault {
  model: string | null;
  source: "env" | "settings_file" | null;
  env?: string | null;
  settings_file?: string | null;
}

/** GET/PUT /settings/models 응답. */
export interface ModelSettings {
  default_model: string | null;
  claude_code_default: ClaudeCodeDefault;
}

function present(value: string | null | undefined): string | null {
  const v = value?.trim();
  return v ? v : null;
}

/** 실제로 쓰일 모델과 출처. claude_code이고 model이 null이면 Claude Code가 스스로 정한다(알 수 없음). */
export function effectiveModel(
  agentModel: string | null | undefined,
  orgDefault: string | null | undefined,
  systemDefault: string | null | undefined,
  claudeCodeDefault: string | null | undefined,
): { model: string | null; source: ModelSource } {
  const steps: [string | null | undefined, ModelSource][] = [
    [agentModel, "agent"],
    [orgDefault, "organization"],
    [systemDefault, "system"],
  ];
  for (const [value, source] of steps) {
    const model = present(value);
    if (model) return { model, source };
  }
  return { model: present(claudeCodeDefault), source: "claude_code" };
}

const SOURCE_LABELS: Record<ModelSource, string> = { agent: "에이전트", organization: "조직", system: "시스템", claude_code: "Claude Code" };

/** 에이전트 모델 선택의 '기본값' 이름: 에이전트에 지정이 없을 때 실제로 쓰일 값. 예 "기본값 (조직: opus)". */
export function agentDefaultLabel(
  orgDefault: string | null | undefined,
  systemDefault: string | null | undefined,
  claudeCodeDefault: string | null | undefined,
): string {
  const { model, source } = effectiveModel(null, orgDefault, systemDefault, claudeCodeDefault);
  if (!model) return "기본값 (Claude Code가 정함)";
  return `기본값 (${SOURCE_LABELS[source]}: ${shortName(model)})`;
}

/** 조직 기본 모델 선택의 '따름' 이름. */
export function orgInheritLabel(systemDefault: string | null | undefined, claudeCodeDefault: string | null | undefined): string {
  const { model, source } = effectiveModel(null, null, systemDefault, claudeCodeDefault);
  if (!model) return "시스템 기본 따름 (Claude Code가 정함)";
  return `시스템 기본 따름 (${SOURCE_LABELS[source]}: ${shortName(model)})`;
}

/** 시스템 기본 모델 선택의 '따름' 이름. */
export function systemInheritLabel(claudeCodeDefault: string | null | undefined): string {
  const model = present(claudeCodeDefault);
  return model ? `Claude Code 기본 따름 (${shortName(model)})` : "Claude Code 기본 따름 (Claude Code가 정함)";
}

/** Claude Code 기본 값과 출처 안내. */
export function claudeCodeDefaultNote(cc: ClaudeCodeDefault | null | undefined): string {
  if (!cc?.model) return "Claude Code 기본: 지정 없음(Claude Code가 정함)";
  const where = cc.source === "env" ? "서버 환경 변수 ANTHROPIC_MODEL" : cc.source === "settings_file" ? "~/.claude/settings.json" : "출처 모름";
  return `Claude Code 기본: ${shortName(cc.model)} — ${where}`;
}
