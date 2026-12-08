/**
 * 커맨드 센터(운영 모드): 대화 목록 · 채팅 · 실행 패널.
 * 스트리밍 텍스트와 도구 활동은 WebSocket 이벤트로 받아 화면에만 누적하고, 완료되면 서버의 확정본으로 바꾼다.
 */

import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  Building2,
  Check,
  CheckCheck,
  FolderGit2,
  GitBranch,
  Hand,
  MessageSquarePlus,
  MessagesSquare,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  User,
  Users,
  X,
  FolderX,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate, useParams } from "react-router";
import { toast } from "sonner";

import { AgentAvatar } from "@/components/agent/AgentAvatar";
import { useSidebarSlot } from "@/components/layout/AppShell";
import { AgentStatus, EmptyState, ErrorState, LoadingState } from "@/components/common/states";
import { Button, IconButton } from "@/components/ui/button";
import { Field, Input, Select } from "@/components/ui/form";
import { Dialog, DialogContent, DialogFooter, Menu, MenuContent, MenuItem, MenuLabel, MenuTrigger } from "@/components/ui/overlay";
import {
  type ActivityEntry,
  type Agent,
  type ChatMessage,
  type ApprovalRequest,
  type ApprovalSource,
  type ContextItem,
  type Conversation,
  type ConversationDetail,
  type DecisionRequest,
  type DecisionResponse,
  type Task,
  api,
} from "@/lib/api";
import { PermissionMatrix } from "@/features/permissions/PermissionMatrix";
import { PermissionPopover } from "@/features/permissions/PermissionPopover";
import { usePermissionChange } from "@/features/permissions/usePermissionChange";
import { onLive } from "@/lib/live";
import {
  useApprovals,
  useCapabilities,
  useCommands,
  useConversation,
  useConversations,
  useCurrentOrg,
  useOrganization,
  useProjects,
  useTasks,
} from "@/lib/queries";
import { cn, timeAgo } from "@/lib/utils";
import { TaskStatus } from "@/features/dashboard/DashboardPage";

import { Composer, type SendPayload, sentHistory } from "./Composer";
import { LiveDock, type Unseen } from "./LiveDock";
import { dockItems, showDock } from "./dockState";
import { subagentSummary, useActiveRuns } from "@/features/office/subagents";

import { alwaysButtonState } from "./approvalActions";
import { isMissing } from "@/lib/missingOrg";
import { SCROLL_BOTTOM_KEYS, isAtBottom, isScrollBottomKey } from "@/lib/shortcuts";

import { ChatTabs } from "./ChatTabs";
import { ConversationMenu, useConversationActions } from "./ConversationMenu";
import { draftKey, pruneDrafts, recallScroll, rememberScroll } from "./drafts";
import { ACTIVITY_LABELS, MessageView } from "./Messages";
import {
  FULL_MESSAGE,
  TABS_KEY_PREFIX,
  type Tabs,
  closeTab,
  nthTab,
  openTab,
  parseStoredTabs,
  placeActive,
  pruneTabs,
  tabShortcut,
} from "./tabsState";
import { STALE_EDIT_MESSAGE, canEditQueued, editFailure } from "./queuedEdit";

const PANEL_KEY = "ai-org.command.panel";

export function CommandCenter() {
  const { orgId, setOrgId } = useCurrentOrg();
  const { conversationId } = useParams();
  const navigate = useNavigate();
  const org = useOrganization(orgId);
  const conversations = useConversations(orgId);
  const projects = useProjects();
  const openConv = useConversation(conversationId ?? null);
  const queryClient = useQueryClient();
  const { slot, rail } = useSidebarSlot();
  const [panelOpen, setPanelOpen] = useState(() => localStorage.getItem(PANEL_KEY) !== "closed");
  const [newOpen, setNewOpen] = useState(false);
  // 권한 표 창(#87): 대화 화면을 떠나지 않고 조직의 권한 표를 연다. 연 요소를 기억해 닫을 때 포커스를 돌려준다.
  const [matrixOpen, setMatrixOpen] = useState(false);
  const matrixOpener = useRef<HTMLElement | null>(null);
  const openMatrix = () => {
    matrixOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setMatrixOpen(true);
  };

  // ── 대화 탭(#96) ─────────────────────────────────────────────────────
  // 활성 탭 = URL. 열린 탭 목록 = 조직별 localStorage. 조직이 바뀌면 그 조직의 탭 목록으로 바꾼다(렌더 중 맞춤).
  const [tabState, setTabState] = useState(() => ({ org: orgId, tabs: parseStoredTabs(localStorage.getItem(TABS_KEY_PREFIX + orgId)) as Tabs }));
  if (tabState.org !== orgId) setTabState({ org: orgId, tabs: parseStoredTabs(localStorage.getItem(TABS_KEY_PREFIX + orgId)) });
  const tabs = tabState.org === orgId ? tabState.tabs : [];
  const setTabs = (update: (tabs: Tabs) => Tabs) => setTabState((s) => ({ ...s, tabs: update(s.tabs) }));
  useEffect(() => {
    if (tabState.org) localStorage.setItem(TABS_KEY_PREFIX + tabState.org, JSON.stringify(tabState.tabs));
  }, [tabState]);
  // URL의 대화가 탭에 없으면(대화 목록 일반 클릭·조직 따라가기·직접 링크) 방금까지 보던 탭의 내용을 바꾼다. 새 탭은 열지 않는다.
  // 그 대화가 지금 조직의 것일 때만 반영한다. 다른 조직의 대화 링크면 조직이 바뀐 뒤 그 조직의 탭 목록에 넣는다(placeActive).
  const lastActive = useRef<string | null>(null);
  const convOrg = openConv.data?.id === conversationId ? openConv.data?.organization_id : undefined;
  useEffect(() => {
    if (!conversationId) return;
    const id = conversationId;
    const previous = lastActive.current;
    setTabs((t) => placeActive(t, previous, id, convOrg, orgId) ?? t);
    // 반영했을 때만 '방금까지 보던 탭'을 바꾼다(기다리는 동안에는 앞 탭을 기억해 둔다).
    if (convOrg && convOrg === orgId) lastActive.current = id;
  }, [conversationId, convOrg, orgId]); // eslint-disable-line react-hooks/exhaustive-deps
  // 삭제·보관된 대화의 탭은 뺀다. 목록을 받는 중에는 건드리지 않는다(방금 만든 대화가 빠지지 않게).
  const knownIds = conversations.isFetching ? undefined : conversations.data?.map((c) => c.id);
  const knownKey = knownIds?.join(",");
  useEffect(() => {
    if (!knownIds) return;
    setTabs((t) => pruneTabs(t, conversationId ? [...knownIds, conversationId] : knownIds));
    // 삭제·보관된 대화의 입력 초안도 함께 지운다.
    pruneDrafts(orgId, conversationId ? [...knownIds, conversationId] : knownIds);
  }, [knownKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // 비활성 탭에서 끝난 응답은 '새 응답' 점으로 알린다. 탭을 활성화하면 지운다.
  const [unread, setUnread] = useState<ReadonlySet<string>>(new Set());
  const activeRef = useRef(conversationId);
  activeRef.current = conversationId;
  useEffect(
    () =>
      onLive((event) => {
        if (event.type !== "message.completed") return;
        const id = String(event.conversation_id);
        if (id === activeRef.current || (event.message as { role?: string } | undefined)?.role !== "assistant") return;
        setUnread((u) => (u.has(id) ? u : new Set(u).add(id)));
      }),
    [],
  );
  useEffect(() => {
    if (conversationId) setUnread((u) => (u.has(conversationId) ? new Set([...u].filter((x) => x !== conversationId)) : u));
  }, [conversationId]);
  // 탭을 바꿀 때만 입력창으로 포커스를 옮긴다(처음 열 때는 그대로).
  // 어느 대화의 입력창인지까지 기억한다: 라우터 이동이 상태 갱신보다 늦게 반영될 수 있어, 그 사이 이전 대화가 포커스 요청을 가져가지 않게.
  const [focusTarget, setFocusTarget] = useState<string | null>(null);
  // 탭 이동은 flushSync로 바로 그린다. 라우터는 기본적으로 화면 갱신을 startTransition으로 미루는데,
  // 그러면 주소는 새 대화인데 화면·입력창·conversationId는 이전 대화로 남는 순간이 생긴다(느린 기기에서 길어짐).
  // 그 사이 입력·전송은 이전 대화로 가고, 그 사이 누른 Alt+숫자는 이전 값과 비교돼 무시됐다(#96 E2E).
  const activate = (id: string) => {
    setFocusTarget(id);
    if (id !== conversationId) navigate(`/command/${id}`, { flushSync: true });
    else window.requestAnimationFrame(() => document.querySelector<HTMLElement>("[data-composer-input]")?.focus());
  };
  const openInNewTab = (id: string) => {
    const result = openTab(tabs, id, conversationId);
    if (result.rejected) {
      toast.warning(FULL_MESSAGE);
      return;
    }
    setTabs(() => result.tabs);
    activate(id);
  };
  const close = (id: string) => {
    const result = closeTab(tabs, id, conversationId);
    setTabs(() => result.tabs);
    if (id !== conversationId) return;
    setFocusTarget(result.active);
    // 마지막 탭을 닫으면 가장 최근 대화가 다시 열린다(대화 화면이 빈 채로 남지 않게).
    lastActive.current = null;
    navigate(result.active ? `/command/${result.active}` : "/command", { replace: !result.active, flushSync: true });
  };
  // 대화 설정(#121): 보관·삭제로 목록에서 빠진 대화의 탭은 닫는다(열려 있던 탭이면 이웃 탭으로).
  // 열린 대화가 다른 창·API로 지워져 조회가 404면 그 탭을 닫고 목록을 다시 받는다(지운 대화를 거듭 조회하지 않게, #125).
  useEffect(() => {
    if (!conversationId || !isMissing(openConv.error)) return;
    queryClient.removeQueries({ queryKey: ["conversation", conversationId] });
    void queryClient.invalidateQueries({ queryKey: ["conversations", orgId] });
    close(conversationId);
  }, [openConv.error, conversationId]); // eslint-disable-line react-hooks/exhaustive-deps
  const convActions = useConversationActions(orgId, (id) => {
    if (tabs.includes(id) || id === conversationId) close(id);
  });
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const archived = useQuery({
    queryKey: ["conversations", orgId, "archived"],
    queryFn: () => api<Conversation[]>(`/conversations?organization_id=${orgId}&archived=true`),
    enabled: Boolean(orgId) && archivedOpen,
  });
  // Alt+1~9(n번째 탭), Alt+W(현재 탭 닫기). 브라우저 탭 단축키(Ctrl+…)와 겹치지 않는다. 입력 중에도 동작한다.
  const shortcut = useRef<(e: KeyboardEvent) => void>(() => undefined);
  shortcut.current = (e: KeyboardEvent) => {
    const action = tabShortcut(e);
    if (!action) return;
    if (action.kind === "nth") {
      const id = nthTab(tabs, action.n);
      if (!id) return;
      e.preventDefault();
      activate(id);
    } else if (conversationId) {
      e.preventDefault();
      close(conversationId);
    }
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => shortcut.current(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const approvalsAll = useApprovals(orgId);
  const created = useRef(false);

  // 대화를 고르지 않았으면 열린 첫 탭으로, 탭이 없으면 가장 최근 대화로.
  useEffect(() => {
    if (conversationId || !conversations.data) return;
    const known = new Set(conversations.data.map((c) => c.id));
    const target = tabs.find((t) => known.has(t)) ?? conversations.data[0]?.id;
    if (target) navigate(`/command/${target}`, { replace: true });
  }, [conversationId, conversations.data, navigate]); // eslint-disable-line react-hooks/exhaustive-deps

  // 조직과 열린 대화를 맞춘다(#79): 왼쪽 위에서 조직을 바꾸면 그 조직의 대화로 가고,
  // 다른 조직의 대화 링크를 열면 조직을 그 대화의 조직으로 바꾼다.
  const lastOrg = useRef(orgId);
  useEffect(() => {
    const convOrg = openConv.data?.organization_id;
    const orgChanged = lastOrg.current !== orgId;
    lastOrg.current = orgId;
    if (!convOrg || !orgId || convOrg === orgId) return;
    if (orgChanged) navigate("/command", { replace: true });
    else setOrgId(convOrg);
  }, [orgId, openConv.data?.organization_id, navigate, setOrgId]);

  const create = useMutation({
    mutationFn: (body: { target_kind: string; target_id: string | null; project_id?: string | null }) =>
      api<Conversation>("/conversations", { method: "POST", body: { organization_id: orgId, ...body } }),
    onSuccess: (c) => {
      void queryClient.invalidateQueries({ queryKey: ["conversations", orgId] });
      created.current = true;
      setNewOpen(false);
      // 새 대화는 새 탭으로 연다. 탭이 가득 찼으면 알리고 현재 탭에서 연다.
      const result = openTab(tabs, c.id, conversationId);
      if (result.rejected) toast.warning(`${FULL_MESSAGE} 새 대화는 현재 탭에서 열었습니다.`);
      else setTabs(() => result.tabs);
      activate(c.id);
    },
    onError: (e) => toast.error(e.message),
  });

  if (!orgId)
    return (
      <div className="p-6">
        <EmptyState icon={<Sparkles />} title="조직이 필요합니다" action={<Button variant="primary" asChild><Link to="/builder">조직 설계 시작</Link></Button>}>
          커맨드 센터에서는 조직의 CEO·팀·에이전트에게 일을 맡깁니다.
        </EmptyState>
      </div>
    );
  const agents = org.data?.agents ?? [];
  // 지금 열린 대화의 상대(권한 표에서 강조): 에이전트 대화는 그 에이전트, 조직 대화는 CEO, 팀 대화는 그 부서 구성원.
  const conv = openConv.data;
  const currentAgentIds = !conv
    ? []
    : conv.target_kind === "agent"
      ? agents.filter((a) => a.id === conv.target_id).map((a) => a.id)
      : conv.target_kind === "team"
        ? agents.filter((a) => a.department_id === conv.target_id).map((a) => a.id)
        : agents.filter((a) => a.is_lead).map((a) => a.id);

  const projectName = new Map((projects.data ?? []).map((p) => [p.id, p.name]));
  const list = (
    <section className="flex min-h-0 flex-1 flex-col border-t border-border" aria-label="대화 목록">
      <div className="flex items-center justify-between px-3 pt-2.5 pb-1.5">
        <h2 className="text-xs font-medium text-faint">대화</h2>
        <IconButton label="새 대화" size="icon-sm" onClick={() => setNewOpen(true)}>
          <MessageSquarePlus />
        </IconButton>
      </div>
      <ul className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 pb-3">
        {conversations.isLoading ? <LoadingState /> : null}
        {conversations.data?.length === 0 ? (
          <li className="px-2 py-2 text-xs text-faint">아직 대화가 없습니다. 새 대화로 첫 업무를 지시하세요.</li>
        ) : null}
        {(conversations.data ?? []).map((c) => (
          <li
            key={c.id}
            className="group/conv relative"
            onContextMenu={(e) => {
              // 우클릭으로도 같은 대화 설정 메뉴를 연다.
              e.preventDefault();
              setMenuFor(c.id);
            }}
          >
            <Link
              to={`/command/${c.id}`}
              aria-current={c.id === conversationId ? "page" : undefined}
              title="Ctrl/⌘+클릭 또는 가운데 클릭: 새 탭으로 열기"
              onClick={(e) => {
                // Ctrl/⌘+클릭은 새 탭으로. 일반 클릭은 현재 탭의 대화를 바꾼다(이미 다른 탭에 있으면 그 탭으로).
                if (e.ctrlKey || e.metaKey) {
                  e.preventDefault();
                  openInNewTab(c.id);
                } else if (e.button === 0 && !e.shiftKey && !e.altKey) {
                  // 탭 이동과 같이 flushSync로 바로 그린다(주소와 화면이 어긋나지 않게).
                  e.preventDefault();
                  if (tabs.includes(c.id)) setFocusTarget(c.id);
                  if (c.id !== conversationId) navigate(`/command/${c.id}`, { flushSync: true });
                }
              }}
              onAuxClick={(e) => {
                if (e.button !== 1) return;
                e.preventDefault();
                openInNewTab(c.id);
              }}
              className={cn(
                "flex flex-col gap-0.5 rounded-md py-1.5 pr-8 pl-2 transition-colors",
                c.id === conversationId ? "bg-surface-3" : "hover:bg-surface-2",
              )}
            >
              <span className="flex items-center gap-1.5 text-sm">
                {c.busy ? <span className="status-pulse size-1.5 shrink-0 rounded-full bg-[var(--status-working)]" aria-label="실행 중" /> : null}
                <span className="truncate">{c.title}</span>
              </span>
              <span className="flex items-center gap-1 truncate text-2xs text-faint">
                <TargetIcon kind={c.target_kind} />
                <span className="truncate">{targetName(c, org.data)}</span>
                <span aria-hidden>·</span>
                {c.project_id ? (
                  <span className="flex min-w-0 items-center gap-0.5">
                    <FolderGit2 className="size-3 shrink-0" aria-hidden />
                    <span className="truncate">{projectName.get(c.project_id) ?? "프로젝트"}</span>
                  </span>
                ) : (
                  <span className="text-warning">폴더 없음</span>
                )}
                <span aria-hidden>·</span>
                <span className="shrink-0">{timeAgo(c.updated_at)}</span>
              </span>
            </Link>
            {/* 마우스를 올리거나 포커스하면 보인다. 키보드로는 항목 다음 Tab으로 닿는다. */}
            <ConversationMenu
              conversation={c}
              actions={convActions}
              onOpenInNewTab={() => openInNewTab(c.id)}
              open={menuFor === c.id}
              onOpenChange={(o) => setMenuFor(o ? c.id : null)}
              className="absolute top-1.5 right-1 opacity-0 group-hover/conv:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
            />
          </li>
        ))}
      </ul>
      {/* 보관된 대화(#121): 펼치면 불러온다. 되돌리기·삭제는 같은 메뉴로. */}
      <div className="border-t border-border px-2 py-1.5">
        <button
          type="button"
          aria-expanded={archivedOpen}
          className="flex w-full cursor-pointer items-center justify-between rounded-sm px-1 py-1 text-xs text-faint hover:text-fg"
          onClick={() => setArchivedOpen((v) => !v)}
        >
          보관된 대화
          <span>{archivedOpen ? "접기" : "펼치기"}</span>
        </button>
        {archivedOpen ? (
          <ul aria-label="보관된 대화" className="flex max-h-48 flex-col gap-0.5 overflow-y-auto pt-1">
            {archived.isLoading ? <LoadingState /> : null}
            {archived.data?.length === 0 ? <li className="px-1 py-1 text-xs text-faint">보관된 대화가 없습니다.</li> : null}
            {(archived.data ?? []).map((c) => (
              <li key={c.id} className="flex items-center gap-1 rounded-md px-1 py-0.5 hover:bg-surface-2">
                <span className="min-w-0 flex-1 truncate text-xs text-muted" title={c.title}>
                  {c.title}
                </span>
                <ConversationMenu conversation={c} actions={convActions} />
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </section>
  );

  return (
    <div className={cn("grid h-full min-h-0", panelOpen ? "grid-cols-[1fr_320px]" : "grid-cols-[1fr]", "max-xl:grid-cols-[1fr]")}>
      {/* 대화 목록은 주 사이드바 안에 그린다(#79). 사이드바가 접혔거나 좁은 화면이면 대화 위쪽 '대화' 메뉴로. */}
      {slot ? createPortal(list, slot) : null}
      {conversationId ? (
        <div className="flex min-h-0 min-w-0 flex-col">
        <ChatTabs
          tabs={tabs.map((id) => {
            const c = conversations.data?.find((x) => x.id === id);
            return {
              id,
              title: c?.title ?? (id === conversationId ? openConv.data?.title : undefined) ?? "대화",
              busy: Boolean(c?.busy),
              approvals: (approvalsAll.data ?? []).filter((a) => a.detail?.conversation_id === id).length,
              unread: unread.has(id),
            };
          })}
          active={conversationId}
          onActivate={activate}
          onClose={close}
        />
        {/* 활성 탭의 내용만 그린다(비활성 탭은 그리지 않음). '채팅' 영역(region)은 그 안에 그대로 둔다. */}
        <div role="tabpanel" id="chat-tab-panel" aria-labelledby={`chat-tab-${conversationId}`} className="flex min-h-0 min-w-0 flex-1 flex-col">
        <ChatPane
          headerMenu={(c) => <ConversationMenu conversation={c} actions={convActions} />}
          focusComposer={focusTarget === conversationId}
          onFocused={() => setFocusTarget(null)}
          switcher={
            // 사이드바가 접혔거나 좁은 화면이면 대화 목록 대신 메뉴로 대화를 바꾼다.
            <Menu>
              <MenuTrigger asChild>
                <Button size="sm" variant="ghost" className={cn(!rail && "md:hidden")} aria-label="대화 목록">
                  <MessagesSquare /> 대화
                </Button>
              </MenuTrigger>
              <MenuContent align="start" className="max-h-96 w-72 overflow-y-auto">
                <MenuItem onSelect={() => setNewOpen(true)}>
                  <MessageSquarePlus /> 새 대화
                </MenuItem>
                {(conversations.data ?? []).map((c) => (
                  <MenuItem key={c.id} onSelect={() => navigate(`/command/${c.id}`, { flushSync: true })}>
                    <span className={cn("truncate", c.id === conversationId && "font-medium text-primary-text")}>{c.title}</span>
                  </MenuItem>
                ))}
              </MenuContent>
            </Menu>
          }
          key={conversationId}
          conversationId={conversationId}
          agents={agents}
          onOpenMatrix={openMatrix}
          panelOpen={panelOpen}
          togglePanel={() => {
            localStorage.setItem(PANEL_KEY, panelOpen ? "closed" : "open");
            setPanelOpen(!panelOpen);
          }}
        />
        </div>
        </div>
      ) : (
        <div className="p-6">
          <EmptyState
            icon={<MessageSquarePlus />}
            title="대화를 시작하세요"
            action={
              <Button variant="primary" onClick={() => create.mutate({ target_kind: "org", target_id: null })}>
                CEO에게 업무 지시
              </Button>
            }
          >
            조직 전체(CEO), 특정 팀, 개별 에이전트와 대화할 수 있습니다.
          </EmptyState>
        </div>
      )}

      {panelOpen ? <ExecutionPanel orgId={orgId} agents={agents} conversationId={conversationId ?? null} onOpenMatrix={openMatrix} /> : null}

      <Dialog open={matrixOpen} onOpenChange={setMatrixOpen}>
        <DialogContent
          title="권한 표"
          description="이 조직 에이전트의 권한과 모델입니다. 바꾸면 바로 저장되고, 조직 화면의 '권한' 탭과 같은 표입니다."
          className="max-w-6xl"
          onCloseAutoFocus={(event) => {
            // 연 요소가 사라졌으면(팝오버 안의 링크 등) 대화 머리의 '권한' 버튼으로 돌려준다.
            const opener = matrixOpener.current;
            matrixOpener.current = null;
            const target = opener?.isConnected ? opener : document.querySelector<HTMLElement>("[data-permission-matrix-button]");
            if (target) {
              event.preventDefault();
              target.focus();
            }
          }}
        >
          {org.data ? <PermissionMatrix org={org.data} currentAgentIds={currentAgentIds} /> : <LoadingState />}
        </DialogContent>
      </Dialog>

      {convActions.dialogs}
      <Dialog open={newOpen} onOpenChange={setNewOpen}>
        <NewConversation
          org={org.data}
          projects={(projects.data ?? []).map((p) => ({ id: p.id, name: p.name, linked: p.organization_id === orgId }))}
          onCreate={(kind, id, projectId) => create.mutate({ target_kind: kind, target_id: id, project_id: projectId })}
          pending={create.isPending}
          onCloseAutoFocus={(event) => {
            // 대화를 만들어 닫혔으면 연 버튼이 아니라 새 탭의 입력창으로 간다(ChatPane이 옮긴다).
            // 새 탭이 창보다 먼저 그려졌으면 창이 포커스를 붙잡고 있었으므로 여기서 옮긴다. 아직이면 ChatPane이 불러온 뒤 옮긴다.
            if (created.current) {
              created.current = false;
              event.preventDefault();
              window.requestAnimationFrame(() => document.querySelector<HTMLElement>("[data-composer-input]")?.focus());
            }
          }}
        />
      </Dialog>
    </div>
  );
}

function TargetIcon({ kind }: { kind: Conversation["target_kind"] }) {
  const Icon = kind === "org" ? Building2 : kind === "team" ? Users : User;
  return <Icon className="size-3 shrink-0" aria-hidden />;
}

function targetName(c: Conversation, org: ReturnType<typeof useOrganization>["data"]): string {
  if (c.target_kind === "org") return "조직 전체(CEO)";
  if (c.target_kind === "team") return org?.departments.find((d) => d.id === c.target_id)?.name ?? "팀";
  return org?.agents.find((a) => a.id === c.target_id)?.name ?? "에이전트";
}

function NewConversation({
  org,
  projects,
  onCreate,
  pending,
  onCloseAutoFocus,
}: {
  onCloseAutoFocus?: (event: Event) => void;
  org: ReturnType<typeof useOrganization>["data"];
  projects: { id: string; name: string; linked: boolean }[];
  onCreate: (kind: string, id: string | null, projectId: string | null) => void;
  pending: boolean;
}) {
  const [value, setValue] = useState("org:");
  const [kind, id] = value.split(":") as [string, string];
  // 이 조직에 연결된 프로젝트가 하나면 그것을 기본으로(#79).
  const linked = projects.filter((p) => p.linked);
  const [projectId, setProjectId] = useState(linked.length === 1 ? linked[0]!.id : "");
  return (
    <DialogContent title="새 대화" description="누구에게(대상) 어디서(작업 폴더) 일을 맡길지 고르세요." onCloseAutoFocus={onCloseAutoFocus}>
      <Field label="누구에게 — 대화 대상">
        {(fid) => (
          <Select id={fid} value={value} onChange={(e) => setValue(e.target.value)}>
            <option value="org:">조직 전체(CEO)</option>
            <optgroup label="팀">
              {(org?.departments ?? []).map((d) => (
                <option key={d.id} value={`team:${d.id}`}>
                  {d.name}
                </option>
              ))}
            </optgroup>
            <optgroup label="에이전트">
              {(org?.agents ?? []).filter((a) => a.enabled).map((a) => (
                <option key={a.id} value={`agent:${a.id}`}>
                  {a.name}
                  {a.title ? ` — ${a.title}` : ""}
                </option>
              ))}
            </optgroup>
          </Select>
        )}
      </Field>
      <Field label="어디서 — 작업 폴더(프로젝트)" hint="프로젝트가 없으면 에이전트는 빈 전용 폴더에서 일해 코드를 볼 수 없습니다.">
        {(fid) => (
          <Select id={fid} value={projectId} onChange={(e) => setProjectId(e.target.value)}>
            <option value="">프로젝트 없음(빈 전용 폴더)</option>
            {linked.length ? (
              <optgroup label="이 조직의 프로젝트">
                {linked.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </optgroup>
            ) : null}
            <optgroup label="다른 프로젝트">
              {projects
                .filter((p) => !p.linked)
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
            </optgroup>
          </Select>
        )}
      </Field>
      <DialogFooter>
        <Button variant="primary" disabled={pending} onClick={() => onCreate(kind, id || null, projectId || null)}>
          대화 시작
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

// ── 채팅 ──────────────────────────────────────────────────────────────────

function ChatPane({
  conversationId,
  agents,
  panelOpen,
  togglePanel,
  switcher,
  onOpenMatrix,
  focusComposer = false,
  onFocused,
  headerMenu,
}: {
  /** 대화 머리의 대화 설정 메뉴(#121). */
  headerMenu?: (conversation: ConversationDetail) => ReactNode;
  /** 탭을 바꿔 열렸으면 내용을 불러온 뒤 입력창으로 포커스를 옮긴다(#96). */
  focusComposer?: boolean;
  onFocused?: () => void;
  onOpenMatrix: () => void;
  switcher?: ReactNode;
  conversationId: string;
  agents: Agent[];
  panelOpen: boolean;
  togglePanel: () => void;
}) {
  const conv = useConversation(conversationId);
  const commands = useCommands();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { orgId } = useCurrentOrg();
  const [liveText, setLiveText] = useState<Record<string, string>>({});
  const [liveActivity, setLiveActivity] = useState<Record<string, ActivityEntry[]>>({});
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const agentById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  // 화면에 보이는 메시지(#46). 동시 응답 도크와 '새 응답' 알림이 화면 밖 메시지만 골라 보여 준다.
  const [visible, setVisible] = useState<ReadonlySet<string>>(new Set());
  const visibleRef = useRef<Set<string>>(new Set());
  const [unseen, setUnseen] = useState<Unseen[]>([]);
  const messageCount = conv.data?.messages.length ?? 0;

  useEffect(() => {
    const root = scrollRef.current;
    if (!root || typeof IntersectionObserver === "undefined") return;
    const seen = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.messageId;
          if (!id) continue;
          if (entry.isIntersecting) seen.add(id);
          else seen.delete(id);
        }
        visibleRef.current = new Set(seen);
        setVisible(new Set(seen));
        // 스크롤해서 본 응답은 '새 응답' 알림에서 뺀다.
        setUnseen((list) => (list.some((u) => seen.has(u.messageId)) ? list.filter((u) => !seen.has(u.messageId)) : list));
      },
      { root, threshold: 0.15 },
    );
    root.querySelectorAll<HTMLElement>("[data-message-id]").forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [conversationId, messageCount]);

  useEffect(() => setUnseen([]), [conversationId]);

  // '맨 아래로'(#122, #139): 두 가지를 나눠 다룬다.
  // - atBottom(버튼 표시): 실제 스크롤 위치 하나로만 정한다. scroll·scrollend·크기 변화(ResizeObserver)·자동 스크롤 뒤마다 다시 잰다.
  // - stick(새 내용 따라가기): 사용자의 뜻. 위로 굴리거나 맨 아래가 아닌 곳으로 스크롤하면 끄고, 맨 아래에 오거나 '맨 아래로'를 누르면 켠다.
  //   자동(부드러운) 스크롤 도중의 scroll 이벤트는 사용자의 뜻으로 보지 않는다(autoScrolling).
  const [atBottom, setAtBottom] = useState(true);
  const autoScrolling = useRef(false);
  /** 앱이 마지막으로 맨 아래로 옮긴 scrollTop. 이보다 위로 움직였을 때만 '사용자가 올림'으로 본다(#139). */
  const autoTop = useRef<number | null>(null);
  /** 따라가기가 켜져 있으면 맨 아래로 옮기고 그 자리를 기억한다. */
  const follow = (el: HTMLElement) => {
    el.scrollTop = el.scrollHeight;
    autoTop.current = el.scrollTop;
  };
  const measure = () => {
    const el = scrollRef.current;
    if (!el) return true;
    const bottom = isAtBottom(el.scrollHeight, el.scrollTop, el.clientHeight);
    setAtBottom(bottom);
    return bottom;
  };
  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    stick.current = true;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    autoScrolling.current = !reduce;
    el.scrollTo({ top: el.scrollHeight, behavior: reduce ? "auto" : "smooth" });
    // scrollend가 없거나 오지 않는 브라우저를 위해 잠시 뒤 한 번 더 잰다.
    window.setTimeout(() => {
      autoScrolling.current = false;
      measure();
    }, 1200);
    if (reduce) measure();
  };
  const scrollKey = useRef(scrollToBottom);
  scrollKey.current = scrollToBottom;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isScrollBottomKey(e)) return;
      e.preventDefault();
      scrollKey.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // 화면 아래쪽(맨 아래로 가면 보일 곳)에서 끝난 새 응답 수. 위쪽 응답은 '새 응답' 알림에서만 보인다.
  const unseenBelow = unseen.filter((u) => !u.above).length;

  const jumpTo = (messageId: string) => {
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`);
    if (!el) return;
    stick.current = false;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ block: "start", behavior: reduce ? "auto" : "smooth" });
    setUnseen((list) => list.filter((u) => u.messageId !== messageId));
  };

  useEffect(
    () =>
      onLive((event) => {
        if (event.conversation_id !== conversationId) return;
        if (event.type === "message.delta") {
          const id = String(event.message_id);
          setLiveText((t) => ({ ...t, [id]: (t[id] ?? "") + String(event.text) }));
        } else if (event.type === "run.activity") {
          const id = String(event.message_id);
          const entry = event.entry as ActivityEntry;
          setLiveActivity((a) => {
            const list = a[id] ?? [];
            const i = list.findIndex((x) => x.id === entry.id);
            return { ...a, [id]: i >= 0 ? list.map((x, j) => (j === i ? entry : x)) : [...list, entry] };
          });
        } else if (event.type === "message.created" || event.type === "message.status") {
          void queryClient.invalidateQueries({ queryKey: ["conversation", conversationId] });
        } else if (event.type === "message.completed") {
          // 화면 밖에서 끝난 응답은 '새 응답' 알림으로 알려 준다(#46).
          const done = event.message as { id: string; role: string; agent_id: string | null; status: string };
          if (done.role !== "assistant" || visibleRef.current.has(done.id)) return;
          const root = scrollRef.current;
          const el = root?.querySelector<HTMLElement>(`[data-message-id="${done.id}"]`);
          const above = Boolean(root && el && el.getBoundingClientRect().top < root.getBoundingClientRect().top);
          setUnseen((list) =>
            list.some((u) => u.messageId === done.id)
              ? list
              : [...list, { messageId: done.id, agentId: done.agent_id, failed: done.status !== "done", above }].slice(-4),
          );
        }
      }),
    [conversationId, queryClient],
  );

  // 탭을 오가도 읽던 자리로 돌아온다(#96): 맨 아래에 붙어 있지 않았으면 기억한 위치로.
  const restored = useRef(false);
  const loaded = Boolean(conv.data);
  useLayoutEffect(() => {
    if (!loaded || restored.current) return;
    restored.current = true;
    const memo = recallScroll(conversationId);
    const el = scrollRef.current;
    if (memo && !memo.stick && el) {
      stick.current = false;
      el.scrollTop = memo.top;
    }
  }, [loaded, conversationId]);
  useEffect(() => {
    if (!loaded || !focusComposer) return;
    window.requestAnimationFrame(() => document.querySelector<HTMLElement>("[data-composer-input]")?.focus());
    onFocused?.();
  }, [loaded, focusComposer]); // eslint-disable-line react-hooks/exhaustive-deps

  // 새 내용(스트리밍 조각·새 메시지)이 오면 따라가기가 켜져 있을 때만 맨 아래로 내려가고, 버튼 표시는 실제 위치로 다시 잰다.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (stick.current && !autoScrolling.current) follow(el);
    measure();
  }, [conv.data?.messages.length, liveText, liveActivity]); // eslint-disable-line react-hooks/exhaustive-deps
  // 내용·창 크기가 바뀌면(코드 강조·도크·배너가 생기고 사라짐) 따라가기를 유지하고 다시 잰다. scrollend(지원 브라우저)에도 다시 잰다.
  const loadedForScroll = Boolean(conv.data);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const settle = () => {
      if (stick.current && !autoScrolling.current) follow(el);
      measure();
    };
    const onEnd = () => {
      autoScrolling.current = false;
      measure();
    };
    el.addEventListener("scrollend", onEnd);
    if (typeof ResizeObserver === "undefined") return () => el.removeEventListener("scrollend", onEnd);
    const observer = new ResizeObserver(settle);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => {
      observer.disconnect();
      el.removeEventListener("scrollend", onEnd);
    };
  }, [loadedForScroll, conversationId]); // eslint-disable-line react-hooks/exhaustive-deps

  const refresh = () => void queryClient.invalidateQueries({ queryKey: ["conversation", conversationId] });
  const send = async (p: SendPayload) => {
    try {
      const res = await api<{ queued_agent_ids: string[] }>(`/conversations/${conversationId}/messages`, {
        method: "POST",
        body: { content: p.content, mention_agent_ids: p.mentionIds, mention_all: p.mentionAll, attachment_ids: p.attachmentIds },
      });
      if (res.queued_agent_ids?.length) toast("응답 중이라 대기열에 넣었습니다. 지금 응답이 끝나면 이어서 전달합니다.");
      stick.current = true;
      refresh();
    } catch (e) {
      toast.error((e as Error).message);
      throw e;
    }
  };
  const runCommand = async (name: string, args: Record<string, string>) => {
    const msg = await api<ConversationDetail["messages"][number]>(`/conversations/${conversationId}/commands`, {
      method: "POST",
      body: { name, args },
    });
    refresh();
    const action = msg.data.result?.action;
    if (action?.type === "conversation.open" && action.id) {
      void queryClient.invalidateQueries({ queryKey: ["conversations", orgId] });
      navigate(`/command/${action.id}`);
    } else if (action?.type === "conversation.updated") {
      void queryClient.invalidateQueries({ queryKey: ["conversations", orgId] });
    } else if (action?.type === "approvals.open" && !panelOpen) togglePanel();
  };
  const stop = () =>
    void api<{ stopped: number }>(`/conversations/${conversationId}/stop`, { method: "POST" }).then((r) =>
      toast(r.stopped ? `실행 ${r.stopped}개를 중지했습니다.` : "실행 중인 작업이 없습니다."),
    );
  const cancelQueued = (messageId: string) =>
    void api(`/conversations/${conversationId}/messages/${messageId}/cancel-queued`, { method: "POST" })
      .then(refresh)
      .catch((e: Error) => toast.error(e.message));
  // 대기 중인 메시지 수정(#95). 응답(갱신된 메시지)으로 캐시를 바로 고친다.
  const editQueued = async (messageId: string, content: string): Promise<"saved" | "stale" | "error"> => {
    try {
      const updated = await api<ChatMessage>(`/conversations/${conversationId}/messages/${messageId}/edit-queued`, {
        method: "POST",
        body: { content },
      });
      queryClient.setQueryData<ConversationDetail>(["conversation", conversationId], (old) =>
        old ? { ...old, messages: old.messages.map((m) => (m.id === updated.id ? updated : m)) } : old,
      );
      toast.success("대기 중인 메시지를 고쳤습니다.");
      return "saved";
    } catch (e) {
      const kind = editFailure(e);
      if (kind === "stale") {
        toast.warning(STALE_EDIT_MESSAGE);
        refresh();
      } else toast.error((e as Error).message);
      return kind;
    }
  };
  const regenerate = (messageId: string) =>
    void api(`/conversations/${conversationId}/messages/${messageId}/regenerate`, { method: "POST" })
      .then(refresh)
      .catch((e: Error) => toast.error(e.message));

  if (conv.isLoading) return <LoadingState className="p-6" />;
  if (conv.error || !conv.data) return <ErrorState className="m-6" error={conv.error} retry={() => void conv.refetch()} />;
  const c = conv.data;
  const busy = c.messages.some((m) => m.status === "pending" || m.status === "streaming");
  const live = dockItems(c.messages, liveText, liveActivity);
  const target =
    c.target_kind === "agent"
      ? agentById.get(c.target_id ?? "")?.name
      : c.target_kind === "team"
        ? "팀"
        : "CEO";

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label="채팅">
      <ChatHeader
        conversation={c}
        agents={agents}
        panelOpen={panelOpen}
        togglePanel={togglePanel}
        switcher={switcher}
        onOpenMatrix={onOpenMatrix}
        menu={headerMenu?.(c)}
      />
      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          const bottom = isAtBottom(el.scrollHeight, el.scrollTop, el.clientHeight);
          if (bottom !== atBottom) setAtBottom(bottom);
          if (bottom) {
            stick.current = true;
            autoScrolling.current = false;
            autoTop.current = el.scrollTop;
          } else if (!autoScrolling.current) {
            // 맨 아래가 아니어도, 앱이 맨 아래로 옮긴 자리에서 위로 움직이지 않았으면 사용자가 올린 것이 아니다.
            // (앱이 scrollTop을 바꾼 뒤 scroll 이벤트가 오기 전에 새 내용이 더 자라면 '맨 아래 아님'이 된다 — CI에서 이 때문에
            //  따라가기가 꺼져 마지막 응답을 놓쳤다, #139.) 그때는 계속 따라간다.
            const movedUp = autoTop.current === null || el.scrollTop < autoTop.current - 1;
            if (movedUp) stick.current = false; // 사용자가 위로 스크롤함
            else if (stick.current) {
              el.scrollTop = el.scrollHeight;
              autoTop.current = el.scrollTop;
            }
          }
          rememberScroll(conversationId, { top: el.scrollTop, stick: stick.current });
        }}
        onWheel={(e) => {
          // 위로 굴리면 scroll 이벤트를 기다리지 않고 바로 따라가기를 끈다(그 사이 온 새 조각이 다시 끌어내리지 않게).
          if (e.deltaY < 0) {
            stick.current = false;
            autoScrolling.current = false;
          }
        }}
        className="min-h-0 flex-1 overflow-y-auto"
        aria-live="polite"
      >
        <div className="mx-auto flex max-w-3xl flex-col gap-6 px-5 py-6">
          {c.messages.length === 0 ? (
            <div className="flex flex-col gap-2 text-sm text-muted">
              <p className="text-fg">무엇을 맡길까요?</p>
              <p>
                메시지는 {c.target_kind === "org" ? "CEO가 받아 분석하고 분배 계획을 세웁니다" : `${target ?? "대상"}에게 바로 전달됩니다`}.
                <code className="mx-1 font-mono text-xs">@이름</code>으로 특정 에이전트에게,
                <code className="mx-1 font-mono text-xs">/delegate</code>로 작업을 위임할 수 있습니다.
              </p>
            </div>
          ) : null}
          {c.messages.map((m) => (
            // 방금 생긴 메시지만 떠오르며 나타난다(대화를 열 때 불러온 기록은 그대로).
            <div
              key={m.id}
              data-message-id={m.id}
              className={cn("scroll-mt-4", Date.now() - Date.parse(m.created_at) < 8_000 && "message-in")}
            >
            <MessageView
              message={m}
              agent={m.agent_id ? agentById.get(m.agent_id) : undefined}
              delegatedBy={m.data.delegated_by ? agentById.get(m.data.delegated_by) : undefined}
              liveText={liveText[m.id]}
              liveActivity={liveActivity[m.id]}
              onRegenerate={m.role === "assistant" && !busy ? () => regenerate(m.id) : undefined}
              queuedFor={m.data.queued?.map((q) => agentById.get(q.agent_id)?.name ?? "에이전트")}
              onCancelQueued={m.data.queue_state === "waiting" ? () => cancelQueued(m.id) : undefined}
              onEditQueued={canEditQueued(m) ? (content) => editQueued(m.id, content) : undefined}
              onAction={() => !panelOpen && togglePanel()}
            />
            </div>
          ))}
        </div>
      </div>
      <PendingApprovalBanner conversationId={c.id} agents={agents} />
      <NoProjectNotice conversationId={c.id} organizationId={c.organization_id} projectId={c.project_id} onLinked={refresh} />
      <div className="relative mx-auto w-full max-w-3xl">
        {!atBottom ? (
          <button
            type="button"
            aria-label={unseenBelow ? `맨 아래로 (새 응답 ${unseenBelow}개)` : "맨 아래로"}
            title={`맨 아래로 (${SCROLL_BOTTOM_KEYS})`}
            onClick={scrollToBottom}
            className="overlay-in absolute right-4 bottom-full z-10 mb-2 flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-border-strong bg-surface-2 px-3 text-xs text-fg shadow-overlay transition-colors duration-[120ms] hover:bg-surface-3"
          >
            <ArrowDown className="size-3.5" aria-hidden />
            맨 아래로
            {unseenBelow ? (
              <span className="rounded-full bg-primary px-1.5 text-2xs font-semibold text-white tabular" aria-hidden>
                {unseenBelow}
              </span>
            ) : null}
          </button>
        ) : null}
        <LiveDock
          items={live}
          visible={visible}
          show={showDock(live, visible)}
          unseen={unseen}
          agentById={agentById}
          onJump={jumpTo}
          onDismiss={(id) => setUnseen((list) => list.filter((u) => u.messageId !== id))}
        />
        <Composer
          agents={agents}
          commands={commands.data ?? []}
          busy={busy}
          history={sentHistory(c.messages)}
          draftKey={draftKey(c.organization_id, c.id)}
          onSend={send}
          onCommand={runCommand}
          onStop={stop}
          placeholder={
            busy
              ? "응답 중에도 보낼 수 있어요. 지금 응답이 끝나면 이어서 전달합니다…"
              : `${target ?? "대상"}에게 메시지 보내기…`
          }
        />
      </div>
    </section>
  );
}

function ChatHeader({
  conversation,
  agents,
  panelOpen,
  togglePanel,
  switcher,
  onOpenMatrix,
  menu,
}: {
  /** 대화 설정 메뉴(#121). */
  menu?: ReactNode;
  onOpenMatrix: () => void;
  switcher?: ReactNode;
  conversation: ConversationDetail;
  agents: Agent[];
  panelOpen: boolean;
  togglePanel: () => void;
}) {
  const { orgId } = useCurrentOrg();
  const org = useOrganization(orgId);
  const projects = useProjects();
  const tasks = useTasks(orgId);
  const caps = useCapabilities();
  const queryClient = useQueryClient();
  const [pathOpen, setPathOpen] = useState(false);
  const [repo, setRepo] = useState("");
  const patch = useMutation({
    mutationFn: (body: Record<string, unknown>) => api(`/conversations/${conversation.id}`, { method: "PATCH", body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["conversation", conversation.id] });
      void queryClient.invalidateQueries({ queryKey: ["conversations", orgId] });
    },
    onError: (e) => toast.error(e.message),
  });
  const ctx = conversation.context;
  const addContext = (item: ContextItem) => {
    if (ctx.some((x) => x.kind === item.kind && x.ref === item.ref)) return;
    patch.mutate({ context: [...ctx, item] });
  };
  const project = projects.data?.find((p) => p.id === conversation.project_id);
  const targetValue = conversation.target_kind === "org" ? "org:" : `${conversation.target_kind}:${conversation.target_id}`;
  const doneTasks = (tasks.data ?? []).filter((t) => t.status === "done").slice(0, 10);

  return (
    <header className="flex flex-col gap-2 border-b border-border px-4 py-2.5">
      <div className="flex items-center gap-2">
        {switcher}
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{conversation.title}</h2>
        {menu}
        <span className="text-2xs text-faint max-lg:hidden">누구에게</span>
        <Select
          aria-label="대화 대상"
          className="h-7 w-44 text-xs"
          value={targetValue}
          onChange={(e) => {
            const [kind, id] = e.target.value.split(":");
            patch.mutate({ target_kind: kind, target_id: id || null });
          }}
        >
          <option value="org:">조직 전체(CEO)</option>
          {(org.data?.departments ?? []).map((d) => (
            <option key={d.id} value={`team:${d.id}`}>
              팀 · {d.name}
            </option>
          ))}
          {agents.filter((a) => a.enabled).map((a) => (
            <option key={a.id} value={`agent:${a.id}`}>
              {a.name}
            </option>
          ))}
        </Select>
        <span className="text-2xs text-faint max-lg:hidden">어디서</span>
        <Select
          aria-label="연결된 프로젝트"
          className={cn("h-7 w-44 text-xs", !conversation.project_id && "border-warning-border text-warning")}
          value={conversation.project_id ?? ""}
          onChange={(e) => patch.mutate({ project_id: e.target.value || null, context: ctx.filter((x) => x.kind !== "path") })}
        >
          <option value="">폴더 없음(빈 전용 폴더)</option>
          {(projects.data ?? []).map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
        <Button size="sm" variant="ghost" aria-label="권한 표 열기" title="권한 표 열기(에이전트별 권한·모델)" data-permission-matrix-button onClick={onOpenMatrix}>
          <ShieldCheck /> 권한
        </Button>
        <IconButton label={panelOpen ? "실행 패널 닫기" : "실행 패널 열기"} size="icon-sm" onClick={togglePanel}>
          {panelOpen ? <PanelRightClose /> : <PanelRightOpen />}
        </IconButton>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {project ? (
          <span className="flex items-center gap-1 rounded-sm bg-surface-3 px-1.5 py-0.5 text-2xs text-muted" title={project.path}>
            <FolderGit2 className="size-3" aria-hidden /> {project.name}
          </span>
        ) : null}
        {ctx.map((item) => (
          <span key={`${item.kind}:${item.ref}`} className="flex items-center gap-1 rounded-sm border border-border px-1.5 py-0.5 text-2xs text-muted">
            {item.kind === "github" ? <GitBranch className="size-3" aria-hidden /> : null}
            <span className="max-w-48 truncate">{item.label || item.ref}</span>
            <button
              type="button"
              aria-label={`${item.label || item.ref} 컨텍스트 제거`}
              className="cursor-pointer text-faint hover:text-fg"
              onClick={() => patch.mutate({ context: ctx.filter((x) => x !== item) })}
            >
              <X className="size-3" />
            </button>
          </span>
        ))}
        <Menu>
          <MenuTrigger className="flex cursor-pointer items-center gap-1 rounded-sm px-1.5 py-0.5 text-2xs text-faint hover:bg-surface-2 hover:text-fg">
            <Plus className="size-3" aria-hidden /> 컨텍스트
          </MenuTrigger>
          <MenuContent align="start" className="w-64">
            <MenuItem disabled={!project} onSelect={() => setPathOpen(true)}>
              프로젝트 폴더·파일{!project ? " (프로젝트 먼저 연결)" : ""}
            </MenuItem>
            <MenuLabel>에이전트 소개</MenuLabel>
            {agents.slice(0, 8).map((a) => (
              <MenuItem key={a.id} onSelect={() => addContext({ kind: "agent", ref: a.id, label: `@${a.name}` })}>
                {a.name}
              </MenuItem>
            ))}
            {doneTasks.length ? <MenuLabel>이전 작업 결과</MenuLabel> : null}
            {doneTasks.map((t) => (
              <MenuItem key={t.id} onSelect={() => addContext({ kind: "task", ref: t.id, label: `작업: ${t.title}` })}>
                <span className="truncate">{t.title}</span>
              </MenuItem>
            ))}
            {(caps.data ?? []).filter((x) => x.kind === "skill").length ? <MenuLabel>Skills 정보</MenuLabel> : null}
            {(caps.data ?? [])
              .filter((x) => x.kind === "skill")
              .slice(0, 6)
              .map((cap) => (
                <MenuItem key={cap.id} onSelect={() => addContext({ kind: "capability", ref: cap.name, label: `Skill: ${cap.name}` })}>
                  {cap.name}
                </MenuItem>
              ))}
          </MenuContent>
        </Menu>
        <form
          className="flex items-center"
          onSubmit={(e) => {
            e.preventDefault();
            if (/^[\w.-]+\/[\w.-]+$/.test(repo.trim())) {
              addContext({ kind: "github", ref: repo.trim(), label: repo.trim() });
              setRepo("");
            } else toast.error("GitHub 저장소는 owner/repo 형식으로 입력하세요.");
          }}
        >
          <Input
            aria-label="GitHub 저장소(owner/repo)"
            value={repo}
            onChange={(e) => setRepo(e.target.value)}
            placeholder="GitHub owner/repo…"
            className="h-6 w-40 text-2xs"
            spellCheck={false}
          />
        </form>
      </div>
      {project ? (
        <PathPicker
          open={pathOpen}
          onOpenChange={setPathOpen}
          projectId={project.id}
          onPick={(path) => addContext({ kind: "path", ref: path, label: path || project.name })}
        />
      ) : null}
    </header>
  );
}

function PathPicker({
  open,
  onOpenChange,
  projectId,
  onPick,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  projectId: string;
  onPick: (path: string) => void;
}) {
  const [dir, setDir] = useState("");
  const [entries, setEntries] = useState<{ name: string; path: string; is_dir: boolean }[] | null>(null);
  useEffect(() => {
    if (!open) return;
    setEntries(null);
    void api<{ path: string; entries: { name: string; path: string; is_dir: boolean }[] }>(
      `/projects/${projectId}/tree?path=${encodeURIComponent(dir)}`,
    )
      .then((r) => setEntries(r.entries))
      .catch((e: Error) => toast.error(e.message));
  }, [open, dir, projectId]);
  const parent = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="컨텍스트로 넣을 폴더·파일" description="프로젝트 안의 경로만 고를 수 있습니다. 에이전트는 내용을 자기 권한 안에서 직접 읽습니다.">
        <p className="mb-2 font-mono text-xs text-muted">/{dir}</p>
        {entries === null ? <LoadingState /> : null}
        <ul className="flex max-h-80 flex-col overflow-y-auto">
          {dir ? (
            <li>
              <button type="button" className="w-full cursor-pointer rounded-sm px-2 py-1 text-left text-sm text-muted hover:bg-surface-2" onClick={() => setDir(parent)}>
                ..
              </button>
            </li>
          ) : null}
          {(entries ?? []).map((e) => (
            <li key={e.path} className="flex items-center gap-2 rounded-sm px-2 py-1 hover:bg-surface-2">
              {e.is_dir ? (
                <button type="button" className="min-w-0 flex-1 cursor-pointer truncate text-left text-sm" onClick={() => setDir(e.path)}>
                  {e.name}/
                </button>
              ) : (
                <span className="min-w-0 flex-1 truncate text-sm text-muted">{e.name}</span>
              )}
              <Button size="sm" variant="ghost" onClick={() => { onPick(e.path); onOpenChange(false); }}>
                추가
              </Button>
            </li>
          ))}
        </ul>
        <DialogFooter>
          <Button onClick={() => { onPick(dir); onOpenChange(false); }}>현재 폴더 추가</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── 승인·실행 패널 ────────────────────────────────────────────────────────

const DECISION_KEY = ["approval-decision"];

/**
 * 승인 결정. busy는 결정 요청을 보내고 승인 목록을 다시 받을 때까지 참이다(배너·실행 패널이 함께 본다).
 * 그동안 결정 버튼을 잠가, 이미 처리된 요청을 다시 눌러 409가 나는 일을 막는다.
 */
function useDecide() {
  const queryClient = useQueryClient();
  const busy = useIsMutating({ mutationKey: DECISION_KEY }) > 0;
  const mutation = useMutation({
    mutationKey: DECISION_KEY,
    mutationFn: ({ id, allow, always }: { id: string } & DecisionRequest) =>
      api<DecisionResponse>(`/approvals/${id}/decision`, { method: "POST", body: always ? { allow, always } : { allow } }),
    // 목록을 다시 받을 때까지 기다린다(그동안 busy).
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["approvals"] }),
    onSuccess: (result) => {
      if (!result.always) return;
      // '항상 허용': 규칙이 그 에이전트의 허용 리스트에 더해졌으면 권한을 다시 불러온다.
      const { rule, added, reason } = result.always;
      if (rule === null) toast.warning(`이번만 허용했습니다. ${reason ?? "규칙을 만들 수 없는 요청입니다."}`);
      else toast.success(added ? `허용 규칙을 추가했습니다: ${rule}` : `이미 있는 허용 규칙입니다: ${rule}`);
      void queryClient.invalidateQueries({ queryKey: ["organization"] });
      void queryClient.invalidateQueries({ queryKey: ["agent"] });
    },
    onError: (e) => toast.error(e.message),
  });
  return { mutate: mutation.mutate, busy };
}

/**
 * 승인 요청의 결정 버튼: 거부 · 권한 보기 · 이번만 허용 · 항상 허용.
 * '항상 허용'은 추가될 규칙을 글자로 보여 준다. 규칙을 만들 수 없는 요청이면 버튼을 끄고 사유를 보인다.
 */
function ApprovalActions({
  id,
  agentId,
  alwaysRule,
  alwaysReason,
  source,
  decide,
}: {
  id: string;
  agentId: string;
  alwaysRule: string | null | undefined;
  alwaysReason: string | null | undefined;
  source?: ApprovalSource;
  decide: ReturnType<typeof useDecide>;
}) {
  const noteId = useId();
  const always = alwaysButtonState(alwaysRule, decide.busy);
  return (
    <>
      <p id={noteId} className="text-xs text-muted">
        {source === "runtime" ? <span className="block text-faint">auto 모드에서 Claude Code가 확인을 요청했습니다.</span> : null}
        {alwaysRule ? (
          <>
            '항상 허용'을 누르면 이 에이전트의 허용 규칙에 추가됩니다:{" "}
            <code className="font-mono break-all text-fg">{alwaysRule}</code>
            {/^Bash\(.*:\*\)$/.test(alwaysRule) ? (
              <span className="block text-faint">이 접두로 시작하는 명령은 앞으로 묻지 않습니다(스크립트를 실행하는 명령이면 그 내용까지).</span>
            ) : null}
          </>
        ) : (
          <>항상 허용할 수 없음: {alwaysReason || "이 요청으로는 허용 규칙을 만들 수 없습니다."}</>
        )}
      </p>
      <span className="flex flex-wrap items-center justify-end gap-1.5">
        <Button size="sm" variant="ghost" asChild>
          <Link to={`/agents/${agentId}?tab=settings`}>
            <ShieldAlert /> 권한 보기
          </Link>
        </Button>
        <Button size="sm" variant="ghost" disabled={decide.busy} onClick={() => decide.mutate({ id, allow: false })}>
          거부
        </Button>
        <Button size="sm" variant="secondary" disabled={decide.busy} onClick={() => decide.mutate({ id, allow: true })}>
          <Check /> 이번만 허용
        </Button>
        {/* 규칙을 만들 수 없으면 꺼진 회색 버튼으로 보인다(강조색 없음). 사유는 위 문구이고 aria-describedby로 연결한다. */}
        <span className={cn(always.unavailable && "cursor-not-allowed")} title={always.unavailable ? "이 요청은 항상 허용할 수 없습니다" : undefined}>
          <Button
            size="sm"
            variant={always.variant}
            disabled={always.disabled}
            aria-disabled={always.disabled || undefined}
            aria-describedby={noteId}
            onClick={() => decide.mutate({ id, allow: true, always: true })}
          >
            <CheckCheck /> 항상 허용
          </Button>
        </span>
      </span>
    </>
  );
}

function PendingApprovalBanner({ conversationId, agents }: { conversationId: string; agents: Agent[] }) {
  const { orgId } = useCurrentOrg();
  const [pending, setPending] = useState<ApprovalRequest[]>([]);
  const [resolved, setResolved] = useState<Set<string>>(new Set());
  const approvals = useApprovals(orgId);
  const decide = useDecide();
  useEffect(
    () =>
      onLive((event) => {
        if (event.type === "approval.requested" && event.conversation_id === conversationId) {
          const a = event.approval as ApprovalRequest;
          setPending((p) => [...p.filter((x) => x.id !== a.id), a]);
        } else if (event.type === "approval.resolved") {
          const id = String(event.approval_id);
          setPending((p) => p.filter((x) => x.id !== id));
          setResolved((r) => new Set(r).add(id));
        }
      }),
    [conversationId],
  );
  // 서버 목록이 기준이다(새로고침 뒤에도 이 대화의 대기 요청이 보인다).
  // 실시간 이벤트는 목록을 다시 받는 동안의 틈만 메운다: 방금 온 요청은 먼저 보이고, 방금 처리된 요청은 먼저 사라진다.
  const listed = (approvals.data ?? []).filter((a) => a.detail?.conversation_id === conversationId);
  const fresh = !approvals.data || approvals.isFetching ? pending.filter((p) => !listed.some((a) => a.id === p.id)) : [];
  const open: ApprovalRequest[] = [
    ...listed.map((a) => ({
          id: a.id,
          agent_id: a.agent_id,
          agent_name: agents.find((x) => x.id === a.agent_id)?.name ?? "에이전트",
          tool: a.detail.tool ?? a.summary,
          target: a.detail.target ?? "",
          group: a.detail.group ?? null,
          reason: a.detail.reason,
          source: a.detail.source,
      always_rule: a.detail.always_rule,
      always_reason: a.detail.always_reason,
    })),
    ...fresh,
  ].filter((a) => !resolved.has(a.id));
  if (open.length === 0) return null;
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-1.5 px-4 pb-2" role="alert">
      {open.map((a) => (
        <div key={a.id} className="flex flex-col gap-2 rounded-md border border-warning-border bg-warning-surface px-3 py-2">
          <div className="flex items-start gap-3">
            <Hand className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
            <span className="min-w-0 flex-1 text-sm">
              <span className="font-medium">{a.agent_name}</span>이(가) <span className="font-medium">{a.tool}</span> 실행 승인을 요청합니다
              {a.target ? <code className="mt-0.5 block truncate font-mono text-xs text-muted">{a.target}</code> : null}
              {a.reason ? <span className="mt-0.5 block text-xs text-warning">{a.reason}</span> : null}
            </span>
          </div>
          <ApprovalActions id={a.id} agentId={a.agent_id} alwaysRule={a.always_rule} alwaysReason={a.always_reason} source={a.source} decide={decide} />
        </div>
      ))}
    </div>
  );
}

/**
 * 프로젝트 없이 시작한 대화는 에이전트가 빈 전용 폴더에서 일한다(코드를 볼 수 없음).
 * 이 조직에 연결된 프로젝트가 있으면 알려 주고 바로 연결하게 한다(#71).
 */
function NoProjectNotice({
  conversationId,
  organizationId,
  projectId,
  onLinked,
}: {
  conversationId: string;
  organizationId: string;
  projectId: string | null;
  onLinked: () => void;
}) {
  const projects = useProjects();
  const linked = (projects.data ?? []).filter((p) => p.organization_id === organizationId);
  const link = useMutation({
    mutationFn: (id: string) => api(`/conversations/${conversationId}`, { method: "PATCH", body: { project_id: id } }),
    onSuccess: () => {
      onLinked();
      toast.success("프로젝트를 연결했습니다. 다음 메시지부터 그 폴더에서 일합니다.");
    },
    onError: (e) => toast.error(e.message),
  });
  if (projectId || linked.length === 0) return null;
  return (
    <div className="mx-auto flex w-full max-w-3xl px-4 pb-2" role="status">
      <div className="flex w-full flex-wrap items-center gap-2 rounded-md border border-warning-border bg-warning-surface px-3 py-2 text-sm">
        <FolderX className="size-4 shrink-0 text-warning" aria-hidden />
        <span className="min-w-0 flex-1">
          이 대화는 프로젝트 없이 <strong>빈 작업 폴더</strong>에서 실행됩니다. 에이전트가 코드를 볼 수 없습니다.
        </span>
        {linked.map((p) => (
          <Button key={p.id} size="sm" variant="warning" disabled={link.isPending} onClick={() => link.mutate(p.id)}>
            {p.name} 연결
          </Button>
        ))}
      </div>
    </div>
  );
}

function ExecutionPanel({
  orgId,
  agents,
  onOpenMatrix,
}: {
  orgId: string;
  agents: Agent[];
  conversationId: string | null;
  onOpenMatrix: () => void;
}) {
  const approvals = useApprovals(orgId);
  const tasks = useTasks(orgId);
  const decide = useDecide();
  const permissions = usePermissionChange();
  // 진행 중인 서브 에이전트(#108)를 '실행 중' 각 줄에 한 줄로 요약한다.
  const runs = useActiveRuns();
  const agentOf = (id: string) => agents.find((a) => a.id === id);
  const [events, setEvents] = useState<{ key: string; agentId: string; entry: ActivityEntry }[]>([]);
  const [sections, setSections] = useState({ approvals: true, agents: true, events: true, tasks: true });
  useEffect(
    () =>
      onLive((event) => {
        if (event.type === "run.activity") {
          const entry = event.entry as ActivityEntry;
          setEvents((list) =>
            [{ key: `${entry.id}-${entry.status}`, agentId: String(event.agent_id), entry }, ...list.filter((x) => x.entry.id !== entry.id)].slice(0, 30),
          );
        }
      }),
    [],
  );
  const active = agents.filter((a) => ["thinking", "working", "waiting", "reviewing"].includes(a.status));
  const name = (id: string) => agents.find((a) => a.id === id)?.name ?? "—";
  const toggle = (k: keyof typeof sections) => setSections((s) => ({ ...s, [k]: !s[k] }));

  return (
    <aside className="flex min-h-0 flex-col overflow-y-auto border-l border-border bg-surface-1 max-xl:hidden" aria-label="실행 현황">
      <PanelSection title={`승인 대기 ${approvals.data?.length ?? 0}`} open={sections.approvals} onToggle={() => toggle("approvals")}>
        {(approvals.data ?? []).length === 0 ? <p className="text-xs text-faint">없음</p> : null}
        {(approvals.data ?? []).map((a) => {
          const agent = agentOf(a.agent_id);
          return (
            <div key={a.id} className="flex flex-col gap-1.5 rounded-md border border-warning-border bg-warning-surface px-2.5 py-2">
              <span className="flex items-center gap-1 text-xs">
                {agent ? (
                  <PermissionPopover
                    agent={agent}
                    request={permissions.request}
                    confirming={permissions.confirming}
                    pending={permissions.pending}
                    onOpenMatrix={onOpenMatrix}
                    className="font-medium"
                  />
                ) : (
                  <span className="font-medium">—</span>
                )}
                <span className="shrink-0 text-faint"> · {timeAgo(a.created_at)}</span>
              </span>
              <code className="font-mono text-2xs break-all text-muted">{a.summary}</code>
              {a.detail?.reason ? <span className="text-2xs text-warning">{a.detail.reason}</span> : null}
              <ApprovalActions
                id={a.id}
                agentId={a.agent_id}
                alwaysRule={a.detail?.always_rule}
                alwaysReason={a.detail?.always_reason}
                source={a.detail?.source}
                decide={decide}
              />
            </div>
          );
        })}
      </PanelSection>
      <PanelSection title={`실행 중 ${active.length}`} open={sections.agents} onToggle={() => toggle("agents")}>
        {active.length === 0 ? <p className="text-xs text-faint">지금 일하는 에이전트가 없습니다.</p> : null}
        {active.map((a) => {
          const latest = events.find((e) => e.agentId === a.id);
          return (
            <div key={a.id} className="flex items-start gap-2">
              <AgentAvatar id={a.id} lead={a.is_lead} size={26} />
              <div className="min-w-0 flex-1">
                <span className="flex items-center justify-between gap-2 text-sm">
                  <PermissionPopover
                    agent={a}
                    request={permissions.request}
                    confirming={permissions.confirming}
                    pending={permissions.pending}
                    onOpenMatrix={onOpenMatrix}
                  />
                  <AgentStatus status={a.status} />
                </span>
                {latest ? (
                  <span className="block truncate text-2xs text-faint" title={latest.entry.target}>
                    {latest.entry.tool} {latest.entry.target}
                  </span>
                ) : null}
                {subagentSummary(runs, a.id) ? (
                  <span className="block truncate text-2xs text-muted">{subagentSummary(runs, a.id)}</span>
                ) : null}
              </div>
            </div>
          );
        })}
      </PanelSection>
      <PanelSection title="최근 도구 사용" open={sections.events} onToggle={() => toggle("events")}>
        {events.length === 0 ? <p className="text-xs text-faint">실행 이벤트가 오면 여기에 표시됩니다(새로고침하면 비워집니다).</p> : null}
        <ol className="flex flex-col gap-1">
          {events.map(({ key, agentId, entry }) => (
            <li key={key} className="flex items-center gap-2 text-2xs">
              <span className="w-14 shrink-0 truncate text-muted">{name(agentId)}</span>
              <span className="w-8 shrink-0 text-faint">{ACTIVITY_LABELS[entry.activity] ?? "도구"}</span>
              <span className="min-w-0 truncate font-mono text-faint" title={entry.target}>
                {entry.tool} {entry.target}
              </span>
              <span className={cn("ml-auto shrink-0", entry.status === "failed" ? "text-danger" : entry.status === "running" ? "text-primary-text" : "text-faint")}>
                {entry.status === "running" ? "실행" : entry.status === "failed" ? "실패" : "완료"}
              </span>
            </li>
          ))}
        </ol>
      </PanelSection>
      <PanelSection title="작업" open={sections.tasks} onToggle={() => toggle("tasks")}>
        {(tasks.data ?? []).length === 0 ? <p className="text-xs text-faint">/delegate로 만든 작업이 여기에 표시됩니다.</p> : null}
        {taskTree(tasks.data ?? []).slice(0, 16).map(({ task: t, depth }) => (
          <div key={t.id} className="flex items-center justify-between gap-2 text-xs" style={{ paddingLeft: depth * 12 }}>
            <span className="min-w-0 truncate">
              {depth > 0 ? <span className="mr-1 text-faint" aria-hidden>↳</span> : null}
              {t.title}
              {t.assignee_id ? <span className="ml-1.5 text-faint">{name(t.assignee_id)}</span> : null}
            </span>
            <TaskStatus status={t.status} />
          </div>
        ))}
      </PanelSection>
      <p className="mt-auto px-3 py-3 text-2xs text-faint">
        진행률은 표시하지 않습니다. Claude Code는 진행률을 알려 주지 않으며, 보이는 것은 모두 실제 실행 이벤트입니다.
      </p>
      {permissions.dialog}
    </aside>
  );
}

/** 위임 트리 순서로 펼친다(부모 바로 아래 자식). 최근 작업 트리가 위로. */
function taskTree(tasks: Task[]): { task: Task; depth: number }[] {
  const children = new Map<string, Task[]>();
  const ids = new Set(tasks.map((t) => t.id));
  for (const t of tasks) {
    if (t.parent_id && ids.has(t.parent_id)) children.set(t.parent_id, [...(children.get(t.parent_id) ?? []), t]);
  }
  const out: { task: Task; depth: number }[] = [];
  const visit = (t: Task, depth: number) => {
    out.push({ task: t, depth });
    (children.get(t.id) ?? []).slice().reverse().forEach((c) => visit(c, depth + 1));
  };
  tasks.filter((t) => !t.parent_id || !ids.has(t.parent_id)).forEach((t) => visit(t, 0));
  return out;
}

function PanelSection({ title, open, onToggle, children }: { title: string; open: boolean; onToggle: () => void; children: React.ReactNode }) {
  return (
    <section className="border-b border-border px-3 py-2.5">
      <button type="button" className="flex w-full cursor-pointer items-center justify-between text-xs font-semibold text-muted hover:text-fg" onClick={onToggle} aria-expanded={open}>
        {title}
        <span className="text-faint">{open ? "접기" : "펼치기"}</span>
      </button>
      {open ? <div className="mt-2 flex flex-col gap-2">{children}</div> : null}
    </section>
  );
}
