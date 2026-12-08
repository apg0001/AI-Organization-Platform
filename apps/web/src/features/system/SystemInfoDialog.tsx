/**
 * 시스템 정보 창(#140): 앱 버전 · Claude Code · 데이터 폴더 · 자동 업데이트 상태.
 * 화면 설정 메뉴의 '시스템 정보'로 연다. 열 때만 조회하고 자동으로 다시 받지 않는다.
 */

import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Clock, PauseCircle, PowerOff, XCircle } from "lucide-react";

import { LoadingState } from "@/components/common/states";
import { DialogContent } from "@/components/ui/overlay";
import { api } from "@/lib/api";
import { useSystemInfo } from "@/lib/queries";
import { cn, timeAgo } from "@/lib/utils";

import { NOT_CONFIGURED, type UpdateStatus, type UpdateTone, logFileName, needsAttention, newerVersion, resultMeta } from "./updateStatus";

const TONE: Record<UpdateTone, { className: string; icon: typeof CheckCircle2 }> = {
  ok: { className: "text-success", icon: CheckCircle2 },
  info: { className: "text-muted", icon: PauseCircle },
  warning: { className: "text-warning", icon: AlertTriangle },
  danger: { className: "text-danger", icon: XCircle },
  muted: { className: "text-faint", icon: PowerOff },
};

export function SystemInfoDialog() {
  const info = useSystemInfo();
  const update = useQuery({
    queryKey: ["system", "update"],
    queryFn: () => api<UpdateStatus>("/system/update"),
    staleTime: Infinity, // 창을 열 때만(자동 새로 고침 없음)
    refetchOnMount: "always",
  });
  const claude = info.data?.runtimes.find((r) => r.id === "claude-code");
  const au = update.data?.auto_update ?? null;
  const meta = au ? resultMeta(au.result) : null;
  const Icon = meta ? TONE[meta.tone].icon : null;
  const newer = au ? newerVersion(au) : null;

  return (
    <DialogContent title="시스템 정보">
      <dl className="grid grid-cols-[8rem_1fr] gap-x-3 gap-y-1.5 text-sm">
        <dt className="text-muted">앱 버전</dt>
        <dd className="font-mono tabular">{update.data?.version ?? info.data?.version ?? "…"}</dd>
        <dt className="text-muted">Claude Code</dt>
        <dd>{claude ? (claude.available ? `${claude.version ?? "버전 모름"}` : "찾지 못함") : "…"}</dd>
        <dt className="text-muted">데이터 폴더</dt>
        <dd className="truncate font-mono text-xs" title={info.data?.data_dir}>
          {info.data?.data_dir ?? "…"}
        </dd>
      </dl>

      <section className="mt-5 flex flex-col gap-2" aria-label="자동 업데이트">
        <h3 className="text-xs font-semibold text-muted">자동 업데이트</h3>
        {update.isLoading ? <LoadingState label="자동 업데이트 상태 확인 중…" /> : null}
        {update.error ? <p className="text-sm text-danger">상태를 불러오지 못했습니다. {(update.error as Error).message}</p> : null}
        {update.data && !au ? <p className="text-sm text-faint">{NOT_CONFIGURED}</p> : null}
        {au && meta && Icon ? (
          <div
            className={cn(
              "flex flex-col gap-1.5 rounded-md px-3 py-2.5",
              needsAttention(au.result) ? "border border-warning-border bg-warning-surface" : "border border-border",
            )}
            role={needsAttention(au.result) ? "alert" : undefined}
          >
            <span className={cn("flex items-center gap-1.5 text-sm font-medium", TONE[meta.tone].className)}>
              <Icon className="size-4 shrink-0" aria-hidden />
              {meta.label}
              {au.result === "updated" && au.updated_at ? (
                <span className="font-normal text-faint" title={new Date(au.updated_at).toLocaleString()}>
                  ({timeAgo(au.updated_at)})
                </span>
              ) : null}
            </span>
            <dl className="grid grid-cols-[8rem_1fr] gap-x-3 gap-y-1 text-xs">
              <dt className="text-faint">현재 버전</dt>
              <dd className="font-mono tabular">{au.current_version ?? "—"}</dd>
              {newer ? (
                <>
                  <dt className="text-faint">최신 버전</dt>
                  <dd className="font-mono tabular">{newer}</dd>
                </>
              ) : null}
              <dt className="text-faint">마지막 확인</dt>
              <dd className="flex items-center gap-1" title={au.checked_at ? new Date(au.checked_at).toLocaleString() : undefined}>
                <Clock className="size-3 text-faint" aria-hidden />
                {au.checked_at ? timeAgo(au.checked_at) : "—"}
              </dd>
              {au.log_file ? (
                <>
                  <dt className="text-faint">로그</dt>
                  <dd className="truncate font-mono" title={au.log_file}>
                    {logFileName(au.log_file)}
                  </dd>
                </>
              ) : null}
            </dl>
            {au.message ? <p className="text-xs text-muted">{au.message}</p> : null}
          </div>
        ) : null}
      </section>
    </DialogContent>
  );
}
