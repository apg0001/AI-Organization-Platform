import { describe, expect, it } from "vitest";

import {
  DEFAULT_MODEL_LABEL,
  MODEL_ALIASES,
  agentDefaultLabel,
  claudeCodeDefaultNote,
  effectiveModel,
  isKnownModel,
  modelFromValue,
  modelLabel,
  modelOptions,
  modelPatch,
  modelToValue,
  orgInheritLabel,
  systemInheritLabel,
} from "./models";

describe("Claude 모델 선택지", () => {
  it("기본값 + Claude Code 별칭(fable 포함)", () => {
    expect(MODEL_ALIASES).toEqual(["fable", "opus", "sonnet", "haiku"]);
    expect(modelOptions(null)).toEqual([
      { value: "", label: "기본값(Claude Code 기본 모델)" },
      { value: "fable", label: "Fable" },
      { value: "opus", label: "opus" },
      { value: "sonnet", label: "sonnet" },
      { value: "haiku", label: "haiku" },
    ]);
    expect(modelOptions("sonnet")).toEqual(modelOptions(null));
    expect(modelOptions(null, "기본값 (조직: opus)")[0]).toEqual({ value: "", label: "기본값 (조직: opus)" });
  });

  it("목록에 없는 저장 값은 '사용자 지정'으로 그대로 보여 준다(지우지 않는다)", () => {
    const options = modelOptions("claude-opus-4-1-20250805");
    expect(options).toHaveLength(6);
    expect(options[5]).toEqual({ value: "claude-opus-4-1-20250805", label: "사용자 지정: claude-opus-4-1-20250805" });
    expect(modelPatch(modelToValue("claude-opus-4-1-20250805"))).toEqual({ model: "claude-opus-4-1-20250805" });
    expect(isKnownModel("claude-opus-4-1-20250805")).toBe(false);
    expect(isKnownModel("Opus")).toBe(false); // 대소문자를 바꿔 주지 않는다(서버 값 그대로)
  });

  it("라벨", () => {
    expect(modelLabel(null)).toBe(DEFAULT_MODEL_LABEL);
    expect(modelLabel("")).toBe(DEFAULT_MODEL_LABEL);
    expect(modelLabel("haiku")).toBe("haiku");
    expect(modelLabel("fable")).toBe("Fable");
    expect(modelLabel("my-model")).toBe("사용자 지정: my-model");
  });

  it("선택 상자 값 ↔ model: 지정 없음은 null", () => {
    expect(modelToValue(null)).toBe("");
    expect(modelFromValue("")).toBeNull();
    expect(modelFromValue("opus")).toBe("opus");
    for (const model of [null, "fable", "opus", "sonnet", "haiku", "custom-id"]) expect(modelFromValue(modelToValue(model))).toBe(model);
  });

  it("PATCH 본문은 model 하나만 담는다", () => {
    expect(modelPatch("sonnet")).toEqual({ model: "sonnet" });
    expect(modelPatch("")).toEqual({ model: null });
    expect(Object.keys(modelPatch("opus"))).toEqual(["model"]);
  });
});

describe("기본 모델 결정 순서(#106, 서버 effective_model과 같은 규칙)", () => {
  it("에이전트 → 조직 → 시스템 → Claude Code", () => {
    expect(effectiveModel("haiku", "opus", "sonnet", "fable")).toEqual({ model: "haiku", source: "agent" });
    expect(effectiveModel(null, "opus", "sonnet", "fable")).toEqual({ model: "opus", source: "organization" });
    expect(effectiveModel(null, null, "sonnet", "fable")).toEqual({ model: "sonnet", source: "system" });
    expect(effectiveModel(null, null, null, "fable")).toEqual({ model: "fable", source: "claude_code" });
    expect(effectiveModel(null, null, null, null)).toEqual({ model: null, source: "claude_code" });
  });
  it("빈 값·공백은 지정 없음으로 본다", () => {
    expect(effectiveModel("", " ", undefined, "opus")).toEqual({ model: "opus", source: "claude_code" });
  });
});

describe("기본값 표시 이름", () => {
  it("에이전트 '기본값'은 실제로 쓰일 값과 출처", () => {
    expect(agentDefaultLabel("opus", "fable", null)).toBe("기본값 (조직: opus)");
    expect(agentDefaultLabel(null, "fable", "opus")).toBe("기본값 (시스템: Fable)");
    expect(agentDefaultLabel(null, null, "opus")).toBe("기본값 (Claude Code: opus)");
    expect(agentDefaultLabel(null, null, null)).toBe("기본값 (Claude Code가 정함)");
  });
  it("조직·시스템 '따름' 이름과 Claude Code 기본 안내", () => {
    expect(orgInheritLabel("sonnet", "opus")).toBe("시스템 기본 따름 (시스템: sonnet)");
    expect(orgInheritLabel(null, "opus")).toBe("시스템 기본 따름 (Claude Code: opus)");
    expect(orgInheritLabel(null, null)).toBe("시스템 기본 따름 (Claude Code가 정함)");
    expect(systemInheritLabel("opus")).toBe("Claude Code 기본 따름 (opus)");
    expect(systemInheritLabel(null)).toBe("Claude Code 기본 따름 (Claude Code가 정함)");
    expect(claudeCodeDefaultNote({ model: "opus", source: "env" })).toBe("Claude Code 기본: opus — 서버 환경 변수 ANTHROPIC_MODEL");
    expect(claudeCodeDefaultNote({ model: "sonnet", source: "settings_file" })).toBe("Claude Code 기본: sonnet — ~/.claude/settings.json");
    expect(claudeCodeDefaultNote({ model: null, source: null })).toBe("Claude Code 기본: 지정 없음(Claude Code가 정함)");
  });
});
