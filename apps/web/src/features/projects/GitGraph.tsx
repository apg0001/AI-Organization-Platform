/**
 * 프로젝트 화면의 커밋 그래프(#123). GET /projects/{id}/git/graph — 로컬 ref 기준(원격 fetch 안 함), 읽기 전용.
 * - 라즈베리 파이에서 무겁지 않게: 영역은 접힌 상태가 기본이고 펼칠 때만 조회한다. 자동 새로 고침은 없다.
 * - 그래프 SVG는 장식(aria-hidden)이고, 커밋 목록이 실제 정보다.
 */

import { useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronRight, Copy, GitBranch, RefreshCw } from "lucide-react";
import { useId, useState } from "react";
import { toast } from "sonner";

import { LoadingState } from "@/components/common/states";
import { Button, IconButton } from "@/components/ui/button";
import { Select } from "@/components/ui/form";
import { ApiError, api } from "@/lib/api";
import { type GraphRow, aheadBehindText, layoutGraph, localBranches } from "@/lib/gitGraph";
import { timeAgo } from "@/lib/utils";

interface GraphCommit {
  sha: string;
  short: string;
  parents: string[];
  subject: string;
  author_name: string;
  committed_at: string;
  refs: string[];
}

type GraphResponse =
  | {
      available: true;
      branch: string | null;
      head: string | null;
      base: { name: string; ahead: number; behind: number } | null;
      commits: GraphCommit[];
      truncated: boolean;
    }
  | { available: false; reason: string };

const ROW = 30; // px, 행 높이(목록과 그래프가 같은 높이)
const LANE = 12; // px, 레인 간격

function RowGraph({ row, width }: { row: GraphRow; width: number }) {
  const x = (lane: number) => LANE / 2 + lane * LANE;
  const mid = ROW / 2;
  return (
    <svg width={width * LANE} height={ROW} aria-hidden className="shrink-0 overflow-visible">
      {row.edges.map((e, i) => {
        const [y1, y2] = e.kind === "up" ? [0, mid] : e.kind === "down" ? [mid, ROW] : [0, ROW];
        return <line key={i} x1={x(e.from)} y1={y1} x2={x(e.to)} y2={y2} stroke="var(--border-strong)" strokeWidth={1.5} />;
      })}
      <circle
        cx={x(row.lane)}
        cy={mid}
        r={row.merge ? 4.5 : 3.5}
        fill={row.merge ? "var(--surface-1)" : "var(--primary-text)"}
        stroke="var(--primary-text)"
        strokeWidth={1.5}
      />
    </svg>
  );
}

export function GitGraph({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  const [base, setBase] = useState("");
  const [limit, setLimit] = useState(30);
  const [copied, setCopied] = useState<string | null>(null);
  const baseId = useId();
  const graph = useQuery({
    queryKey: ["project-git-graph", projectId, base, limit],
    queryFn: () => api<GraphResponse>(`/projects/${projectId}/git/graph?limit=${limit}${base ? `&base=${encodeURIComponent(base)}` : ""}`),
    enabled: open,
    retry: false,
    staleTime: Infinity, // 자동으로 다시 받지 않는다('새로고침'으로만)
  });
  const data = graph.data;
  const layout = data?.available ? layoutGraph(data.commits) : null;
  const branches = data?.available ? localBranches(data.commits.map((c) => c.refs), data.branch) : [];
  const failure = graph.error instanceof ApiError ? graph.error : null;

  const copy = (sha: string) =>
    void navigator.clipboard
      ?.writeText(sha)
      .then(() => {
        setCopied(sha);
        window.setTimeout(() => setCopied((c) => (c === sha ? null : c)), 1500);
      })
      .catch(() => toast.error("복사하지 못했습니다."));

  return (
    <section className="flex flex-col gap-2 rounded-md border border-border px-3 py-2" aria-label="커밋 그래프">
      <button
        type="button"
        aria-expanded={open}
        className="flex cursor-pointer items-center gap-1.5 text-left text-xs font-medium text-muted hover:text-fg"
        onClick={() => setOpen((v) => !v)}
      >
        {open ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
        커밋 그래프
        {!open ? <span className="font-normal text-faint">(펼치면 불러옵니다)</span> : null}
      </button>
      {open ? (
        <>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {data?.available ? (
              <span className="flex items-center gap-1 font-mono">
                <GitBranch className="size-3.5 text-faint" aria-hidden />
                {data.branch ?? "(detached)"}
              </span>
            ) : null}
            {data?.available && data.base ? (
              <span className="flex items-center gap-1 text-muted tabular">
                {data.base.ahead ? <ArrowUp className="size-3" aria-hidden /> : null}
                {data.base.behind ? <ArrowDown className="size-3" aria-hidden /> : null}
                {aheadBehindText(data.base)}
              </span>
            ) : null}
            <span className="ml-auto flex items-center gap-1.5">
              <label htmlFor={baseId} className="text-faint">
                기준
              </label>
              <Select id={baseId} className="h-7 w-40 text-xs" value={base} onChange={(e) => setBase(e.target.value)}>
                <option value="">자동(develop·main)</option>
                {branches
                  .filter((b) => b !== base)
                  .concat(base ? [base] : [])
                  .map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
              </Select>
              <IconButton label="커밋 그래프 새로고침" size="icon-sm" onClick={() => void graph.refetch()} disabled={graph.isFetching}>
                <RefreshCw className={graph.isFetching ? "animate-spin motion-reduce:animate-none" : undefined} />
              </IconButton>
            </span>
          </div>
          <p className="text-2xs text-faint">로컬 기준입니다(원격을 가져오지 않음). 원격 변경은 git fetch 뒤에 보입니다.</p>

          {graph.isLoading ? <LoadingState label="커밋 불러오는 중…" /> : null}
          {failure ? (
            <p className="text-xs text-warning" role="status">
              {failure.status === 503
                ? `Git을 실행할 수 없습니다: ${failure.message}`
                : failure.status === 422
                  ? `기준 브랜치를 쓸 수 없습니다: ${failure.message}`
                  : `커밋을 불러오지 못했습니다: ${failure.message}`}
            </p>
          ) : null}
          {data && !data.available ? (
            <p className="text-xs text-faint" role="status">
              {data.reason}
            </p>
          ) : null}

          {data?.available && layout ? (
            <>
              {data.commits.length === 0 ? <p className="text-xs text-faint">커밋이 없습니다.</p> : null}
              <ol aria-label="최근 커밋" className="flex flex-col">
                {data.commits.map((commit, i) => (
                  <li key={commit.sha} className="flex items-center gap-2 text-xs" style={{ height: ROW }}>
                    <RowGraph row={layout.rows[i]!} width={layout.width} />
                    <code className="shrink-0 font-mono text-2xs text-muted">{commit.short}</code>
                    <IconButton
                      label={copied === commit.sha ? "복사됨" : `커밋 ${commit.short} 전체 SHA 복사`}
                      size="icon-sm"
                      className="size-5 shrink-0 [&_svg]:size-3"
                      onClick={() => copy(commit.sha)}
                    >
                      {copied === commit.sha ? <Check /> : <Copy />}
                    </IconButton>
                    {commit.refs.map((ref) => (
                      <span key={ref} className="shrink-0 rounded-sm border border-border px-1 font-mono text-2xs text-primary-text">
                        {ref}
                      </span>
                    ))}
                    <span className="min-w-0 flex-1 truncate" title={commit.subject}>
                      {layout.rows[i]!.merge ? <span className="sr-only">병합 커밋: </span> : null}
                      {commit.subject}
                    </span>
                    <span className="hidden shrink-0 text-faint sm:inline">{commit.author_name}</span>
                    <span className="shrink-0 text-faint tabular" title={new Date(commit.committed_at).toLocaleString()}>
                      {timeAgo(commit.committed_at)}
                    </span>
                  </li>
                ))}
              </ol>
              {layout.rows.some((r) => r.collapsed) ? (
                <p className="text-2xs text-faint">가지가 많아 일부 선은 오른쪽 끝 한 칸으로 접어 그렸습니다.</p>
              ) : null}
              {data.truncated && limit < 100 ? (
                <Button size="sm" variant="ghost" className="w-fit" onClick={() => setLimit(100)}>
                  더 보기(최근 100개)
                </Button>
              ) : null}
            </>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
