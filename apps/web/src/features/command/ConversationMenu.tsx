/**
 * 대화 설정 메뉴(#121): 이름 바꾸기 · 새 탭에서 열기 · 보관 · 삭제.
 * 대화 목록 항목의 ⋯ 버튼(우클릭으로도 열림)과 대화 머리에서 같은 메뉴를 쓴다.
 *
 * 서버 동작(apps/server api/chat.py):
 * - 이름: PATCH /conversations/{id} {title}(1~200자). 보관: PATCH {archived}.
 * - 삭제: DELETE /conversations/{id}. 실행 중이면 먼저 그 대화의 실행을 중지하고(대기 중인 승인은 거부·만료),
 *   메시지·첨부(파일 포함)·에이전트 세션 연결을 함께 지운다. 되돌릴 수 없다.
 * - 이름 변경·보관·삭제는 실시간 이벤트가 없다. 다른 창은 목록을 다시 받을 때(창 포커스 등) 반영된다.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Archive, ArchiveRestore, Ellipsis, PanelTop, Pencil, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { Button, IconButton } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/form";
import { Dialog, DialogContent, DialogFooter, Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/overlay";
import { type Conversation, api } from "@/lib/api";
import { cn } from "@/lib/utils";

import { MAX_TITLE_LENGTH, cleanTitle, titleProblem } from "./conversationTitle";
import { draftKey, saveDraft } from "./drafts";

type Target = Pick<Conversation, "id" | "title" | "organization_id" | "busy" | "archived">;

/**
 * 대화 동작과 그 창(이름 바꾸기·삭제 확인). onRemoved: 보관·삭제로 목록에서 빠진 대화(열린 탭을 닫는 데 쓴다).
 */
export function useConversationActions(orgId: string | null, onRemoved: (id: string) => void) {
  const queryClient = useQueryClient();
  const [renaming, setRenaming] = useState<Target | null>(null);
  const [deleting, setDeleting] = useState<Target | null>(null);
  const refresh = (id: string) => {
    // ["conversations", orgId]는 보관 목록(["conversations", orgId, "archived"])까지 함께 다시 받는다.
    void queryClient.invalidateQueries({ queryKey: ["conversations", orgId] });
    void queryClient.invalidateQueries({ queryKey: ["conversation", id] });
  };

  const patch = useMutation({
    mutationFn: ({ id, body }: { id: string; body: { title?: string; archived?: boolean } }) =>
      api<Conversation>(`/conversations/${id}`, { method: "PATCH", body }),
    onSettled: (_data, _error, { id }) => refresh(id),
  });
  const remove = useMutation({
    // 지우기 전에 그 대화에서 떠난다(#125): 열린 대화를 지우면 화면이 아직 그 대화를 그리는 동안
    // 조회(새로고침·실행 중지 이벤트·캐시 제거 뒤 재조회)가 다시 나가 404가 났다.
    // 먼저 탭을 닫아 이웃 탭으로 옮기고(flushSync로 바로 그림), 그 대화 조회를 취소한 뒤 삭제한다.
    mutationFn: async (id: string) => {
      onRemoved(id);
      await queryClient.cancelQueries({ queryKey: ["conversation", id] });
      await api<void>(`/conversations/${id}`, { method: "DELETE" });
    },
    onSuccess: (_data, id) => {
      saveDraft(draftKey(orgId, id), ""); // 그 대화의 입력 초안도 지운다
      // 이제 그 대화를 보는 화면이 없으므로 캐시를 지워도 다시 조회하지 않는다.
      queryClient.removeQueries({ queryKey: ["conversation", id] });
      toast.success("대화를 삭제했습니다.");
    },
    onError: (e) => toast.error(`삭제하지 못했습니다. ${e.message}`),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ["conversations", orgId] }),
  });

  const archive = (c: Target) =>
    patch.mutate(
      { id: c.id, body: { archived: true } },
      {
        onSuccess: () => {
          onRemoved(c.id);
          toast(`'${c.title}' 대화를 보관했습니다.`, {
            action: { label: "실행 취소", onClick: () => restore(c) },
          });
        },
        onError: (e) => toast.error(`보관하지 못했습니다. ${e.message}`),
      },
    );
  const restore = (c: Target) =>
    patch.mutate(
      { id: c.id, body: { archived: false } },
      {
        onSuccess: () => toast.success(`'${c.title}' 대화를 대화 목록으로 되돌렸습니다.`),
        onError: (e) => toast.error(`되돌리지 못했습니다. ${e.message}`),
      },
    );

  const dialogs = (
    <>
      <Dialog open={renaming !== null} onOpenChange={(open) => !open && setRenaming(null)}>
        {renaming ? (
          <RenameDialog
            key={renaming.id}
            conversation={renaming}
            pending={patch.isPending}
            onSave={(title) =>
              patch.mutate(
                { id: renaming.id, body: { title } },
                {
                  onSuccess: () => {
                    setRenaming(null);
                    toast.success("대화 이름을 바꿨습니다.");
                  },
                  onError: (e) => toast.error(`이름을 바꾸지 못했습니다. ${e.message}`),
                },
              )
            }
            onCancel={() => setRenaming(null)}
          />
        ) : null}
      </Dialog>
      <Dialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        {deleting ? (
          <DialogContent title="대화를 삭제할까요?" description={`'${deleting.title}'`}>
            <ul className="list-disc pl-5 text-sm text-muted">
              <li>메시지와 첨부 파일이 함께 삭제되며 되돌릴 수 없습니다.</li>
              <li>에이전트와 이어 오던 대화 맥락(세션 연결)도 사라집니다.</li>
              {deleting.busy ? (
                <li className="text-warning">지금 실행 중입니다. 삭제하면 실행을 중지하고, 기다리던 승인 요청도 거부됩니다.</li>
              ) : null}
            </ul>
            <p className="mt-2 text-xs text-faint">지우지 않고 목록에서만 치우려면 '보관'을 쓰세요(나중에 되돌릴 수 있음).</p>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setDeleting(null)}>
                취소
              </Button>
              <Button
                variant="danger"
                disabled={remove.isPending}
                onClick={() => {
                  const target = deleting;
                  setDeleting(null);
                  remove.mutate(target.id);
                }}
              >
                <Trash2 /> 삭제
              </Button>
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>
    </>
  );

  return { dialogs, rename: setRenaming, requestDelete: setDeleting, archive, restore, busy: patch.isPending || remove.isPending };
}

export type ConversationActions = ReturnType<typeof useConversationActions>;

function RenameDialog({
  conversation,
  pending,
  onSave,
  onCancel,
}: {
  conversation: Target;
  pending: boolean;
  onSave: (title: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(conversation.title);
  const [problem, setProblem] = useState<string | null>(null);
  const submit = () => {
    const found = titleProblem(conversation.title, value);
    if (found === "same") return onCancel();
    setProblem(found);
    if (!found) onSave(cleanTitle(value));
  };
  return (
    <DialogContent title="대화 이름 바꾸기">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Field label="이름" error={problem}>
          {(id) => (
            <Input
              id={id}
              autoFocus
              value={value}
              maxLength={MAX_TITLE_LENGTH + 20}
              aria-invalid={problem ? true : undefined}
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => {
                setValue(e.target.value);
                setProblem(null);
              }}
            />
          )}
        </Field>
        <DialogFooter>
          <Button variant="ghost" onClick={onCancel}>
            취소
          </Button>
          <Button type="submit" variant="primary" disabled={pending}>
            저장
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

/** ⋯ 버튼 + 메뉴. open을 주면 바깥(우클릭)에서도 열 수 있다. */
export function ConversationMenu({
  conversation,
  actions,
  onOpenInNewTab,
  open,
  onOpenChange,
  className,
}: {
  conversation: Target;
  actions: ConversationActions;
  onOpenInNewTab?: () => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}) {
  return (
    <Menu open={open} onOpenChange={onOpenChange}>
      <MenuTrigger asChild>
        <IconButton label={`대화 설정: ${conversation.title}`} size="icon-sm" className={cn("data-[state=open]:bg-surface-3", className)}>
          <Ellipsis />
        </IconButton>
      </MenuTrigger>
      <MenuContent align="end" className="w-44">
        <MenuItem onSelect={() => actions.rename(conversation)}>
          <Pencil /> 이름 바꾸기
        </MenuItem>
        {onOpenInNewTab ? (
          <MenuItem onSelect={onOpenInNewTab}>
            <PanelTop /> 새 탭에서 열기
          </MenuItem>
        ) : null}
        {conversation.archived ? (
          <MenuItem onSelect={() => actions.restore(conversation)}>
            <ArchiveRestore /> 대화 목록으로 되돌리기
          </MenuItem>
        ) : (
          <MenuItem onSelect={() => actions.archive(conversation)}>
            <Archive /> 보관
          </MenuItem>
        )}
        <MenuSeparator />
        <MenuItem className="text-danger [&_svg]:text-danger" onSelect={() => actions.requestDelete(conversation)}>
          <Trash2 /> 삭제…
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
