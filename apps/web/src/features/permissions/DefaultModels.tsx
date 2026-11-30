/**
 * 권한 표 위의 기본 모델 설정(#106): 조직 기본 모델(이 조직의 모든 에이전트) · 시스템 기본 모델(앱 전체, 모든 조직).
 * 실행에 쓸 모델은 에이전트 → 조직 기본 → 시스템 기본 → Claude Code 기본 순서로 정한다(lib/models.ts effectiveModel).
 * - 조직 기본: 기존 조직 PATCH에 `{ policy: { default_model } }`만 보낸다(서버가 보낸 정책 필드만 바꾼다).
 * - 시스템 기본: PUT /settings/models.
 * 고르면 바로 저장한다. 저장 중에는 그 상자만 잠그고, 실패하면 서버 사유를 알린 뒤 값이 서버 값으로 돌아간다.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId } from "react";
import { toast } from "sonner";

import { Select } from "@/components/ui/form";
import { type Organization, api } from "@/lib/api";
import {
  MODEL_NOTE,
  type ModelSettings,
  claudeCodeDefaultNote,
  modelFromValue,
  modelLabel,
  modelOptions,
  modelToValue,
  orgInheritLabel,
  systemInheritLabel,
} from "@/lib/models";
import { useModelSettings } from "@/lib/queries";

export function DefaultModels({ org }: { org: Organization }) {
  const queryClient = useQueryClient();
  const settings = useModelSettings();
  const orgSelectId = useId();
  const systemSelectId = useId();
  const systemNoteId = useId();
  const orgDefault = org.policy?.default_model ?? null;
  const systemDefault = settings.data?.default_model ?? null;
  const claudeCode = settings.data?.claude_code_default;

  const saveOrg = useMutation({
    mutationFn: (value: string) =>
      api<Organization>(`/organizations/${org.id}`, { method: "PATCH", body: { policy: { default_model: modelFromValue(value) } } }),
    onSuccess: (updated) => {
      queryClient.setQueryData<Organization>(["organization", org.id], (old) => (old ? { ...old, policy: updated.policy } : old));
      toast.success(`조직 기본 모델을 ${updated.policy?.default_model ? modelLabel(updated.policy.default_model) : "시스템 기본 따름"}(으)로 저장했습니다. 다음 실행부터 적용됩니다.`);
    },
    onError: (e) => toast.error(`조직 기본 모델을 저장하지 못했습니다. ${e.message}`),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["organization", org.id] }),
  });
  const saveSystem = useMutation({
    mutationFn: (value: string) => api<ModelSettings>("/settings/models", { method: "PUT", body: { default_model: modelFromValue(value) } }),
    onSuccess: (updated) => {
      queryClient.setQueryData(["settings", "models"], updated);
      toast.success(`시스템 기본 모델을 ${updated.default_model ? modelLabel(updated.default_model) : "Claude Code 기본 따름"}(으)로 저장했습니다. 모든 조직의 다음 실행부터 적용됩니다.`);
    },
    onError: (e) => toast.error(`시스템 기본 모델을 저장하지 못했습니다. ${e.message}`),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["settings", "models"] }),
  });

  return (
    <section className="flex flex-wrap items-start gap-x-6 gap-y-3 rounded-md border border-border bg-surface-1 px-3 py-2.5" aria-label="기본 모델">
      <div className="flex flex-col gap-1">
        <label htmlFor={orgSelectId} className="text-xs font-medium text-muted">
          조직 기본 모델 <span className="font-normal text-faint">— 이 조직의 모든 에이전트</span>
        </label>
        <Select
          id={orgSelectId}
          className="h-8 w-64 text-xs"
          value={modelToValue(orgDefault)}
          disabled={saveOrg.isPending}
          aria-busy={saveOrg.isPending || undefined}
          onChange={(e) => e.target.value !== modelToValue(orgDefault) && saveOrg.mutate(e.target.value)}
        >
          {modelOptions(orgDefault, orgInheritLabel(systemDefault, claudeCode?.model)).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </Select>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={systemSelectId} className="text-xs font-medium text-muted">
          시스템 기본 모델 <span className="font-normal text-faint">— 앱 전체, 모든 조직</span>
        </label>
        <Select
          id={systemSelectId}
          className="h-8 w-64 text-xs"
          value={modelToValue(systemDefault)}
          disabled={!settings.data || saveSystem.isPending}
          aria-busy={saveSystem.isPending || undefined}
          aria-describedby={systemNoteId}
          onChange={(e) => e.target.value !== modelToValue(systemDefault) && saveSystem.mutate(e.target.value)}
        >
          {modelOptions(systemDefault, systemInheritLabel(claudeCode?.model)).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </Select>
        <p id={systemNoteId} className="max-w-[40ch] text-2xs text-faint">
          {settings.error ? "시스템 기본 모델을 불러오지 못했습니다." : settings.data ? claudeCodeDefaultNote(claudeCode) : "불러오는 중…"}
          <br />
          바꾸면 모든 조직에 적용됩니다.
        </p>
      </div>
      <p className="max-w-[48ch] self-center text-2xs text-faint">
        실행 모델은 에이전트 → 조직 기본 → 시스템 기본 → Claude Code 기본 순서로 정합니다. {MODEL_NOTE}
      </p>
    </section>
  );
}
