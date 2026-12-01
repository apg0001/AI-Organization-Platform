/**
 * 앱 단축키 목록(#122). 탭 줄의 '단축키 보기' 창이 이 목록을 그대로 보여 준다. shortcuts.test.ts로 고정한다.
 * 실제 코드에서 확인한 것만 적는다(각 항목의 where가 그 코드 위치).
 */

export interface Shortcut {
  keys: string;
  action: string;
  /** 이 단축키를 처리하는 코드(확인용). */
  where: string;
}

export interface ShortcutGroup {
  title: string;
  items: Shortcut[];
}

/** 채팅 '맨 아래로' 단축키. Alt+↓는 입력 기록(↑/↓, Alt 없음)·탭(Alt+숫자)과 겹치지 않는다. */
export const SCROLL_BOTTOM_KEYS = "Alt+↓";

export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: "대화 탭",
    items: [
      { keys: "Alt+1~9", action: "n번째 탭으로(9는 마지막 탭)", where: "features/command/tabsState.ts tabShortcut" },
      { keys: "Alt+W", action: "현재 탭 닫기", where: "features/command/tabsState.ts tabShortcut" },
      { keys: "← / →", action: "탭 줄에서 옆 탭으로 포커스", where: "features/command/ChatTabs.tsx" },
      { keys: "Home / End", action: "탭 줄에서 첫·마지막 탭으로 포커스", where: "features/command/ChatTabs.tsx" },
      { keys: "Enter / Space", action: "포커스한 탭 열기", where: "features/command/ChatTabs.tsx" },
      { keys: "Delete", action: "포커스한 탭 닫기", where: "features/command/ChatTabs.tsx" },
      { keys: "Ctrl/⌘+클릭, 가운데 클릭", action: "대화 목록에서 새 탭으로 열기", where: "features/command/CommandCenter.tsx 대화 목록" },
    ],
  },
  {
    title: "입력창",
    items: [
      { keys: "Enter", action: "보내기", where: "features/command/Composer.tsx onKeyDown" },
      { keys: "Shift+Enter", action: "줄바꿈", where: "features/command/Composer.tsx onKeyDown" },
      { keys: "↑ / ↓", action: "보낸 글 다시 불러오기(첫 줄에서 ↑, 마지막 줄에서 ↓)", where: "features/command/Composer.tsx onKeyDown(#69)" },
      { keys: "↑ / ↓, Tab·Enter, Esc", action: "/ 명령·@ 멘션 자동완성: 고르기, 넣기, 닫기", where: "features/command/Composer.tsx onKeyDown" },
    ],
  },
  {
    title: "채팅",
    items: [
      { keys: SCROLL_BOTTOM_KEYS, action: "맨 아래로(새 메시지를 다시 따라감)", where: "features/command/CommandCenter.tsx ChatPane" },
      { keys: "Ctrl/⌘+Enter", action: "대기 중인 메시지 수정 저장", where: "features/command/Messages.tsx UserMessage" },
      { keys: "Esc", action: "대기 중인 메시지 수정 취소", where: "features/command/Messages.tsx UserMessage" },
    ],
  },
  {
    title: "화면",
    items: [{ keys: "Ctrl+B (macOS ⌘B)", action: "사이드바 접기·펴기", where: "components/layout/AppShell.tsx" }],
  },
];

/** 맨 아래에 붙어 있는지(이 거리 안이면 새 메시지를 따라 내려간다). */
export const BOTTOM_THRESHOLD = 80;

export function isAtBottom(scrollHeight: number, scrollTop: number, clientHeight: number, threshold = BOTTOM_THRESHOLD): boolean {
  return scrollHeight - scrollTop - clientHeight < threshold;
}

/** '맨 아래로' 단축키인지: Alt+↓(다른 수식키 없이, 입력기 조합 중이 아닐 때). macOS는 Option 키. */
export function isScrollBottomKey(e: Pick<KeyboardEvent, "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "code"> & Partial<Pick<KeyboardEvent, "isComposing">>): boolean {
  return !e.isComposing && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === "ArrowDown";
}
