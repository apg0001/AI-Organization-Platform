import { describe, expect, it } from "vitest";

import { SCROLL_BOTTOM_KEYS, SHORTCUT_GROUPS, isAtBottom, isScrollBottomKey } from "./shortcuts";

describe("단축키 목록(#122)", () => {
  it("묶음과 항목이 고정돼 있다", () => {
    expect(SHORTCUT_GROUPS.map((g) => g.title)).toEqual(["대화 탭", "입력창", "채팅", "화면"]);
    const keys = SHORTCUT_GROUPS.flatMap((g) => g.items.map((i) => i.keys));
    expect(keys).toEqual([
      "Alt+1~9",
      "Alt+W",
      "← / →",
      "Home / End",
      "Enter / Space",
      "Delete",
      "Ctrl/⌘+클릭, 가운데 클릭",
      "Enter",
      "Shift+Enter",
      "↑ / ↓",
      "↑ / ↓, Tab·Enter, Esc",
      "Alt+↓",
      "Ctrl/⌘+Enter",
      "Esc",
      "Ctrl+B (macOS ⌘B)",
    ]);
  });
  it("모든 항목에 설명과 코드 위치가 있다", () => {
    for (const item of SHORTCUT_GROUPS.flatMap((g) => g.items)) {
      expect(item.action).not.toBe("");
      expect(item.where).not.toBe("");
    }
  });
  it("'맨 아래로'는 Alt+↓", () => {
    expect(SCROLL_BOTTOM_KEYS).toBe("Alt+↓");
    const key = (mods: Partial<Record<"altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "isComposing", boolean>>, code = "ArrowDown") => ({
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      code,
      ...mods,
    });
    expect(isScrollBottomKey(key({ altKey: true }))).toBe(true);
    expect(isScrollBottomKey(key({}))).toBe(false); // ↓만은 입력 기록
    expect(isScrollBottomKey(key({ altKey: true, shiftKey: true }))).toBe(false);
    expect(isScrollBottomKey(key({ altKey: true, isComposing: true }))).toBe(false);
    expect(isScrollBottomKey(key({ altKey: true }, "ArrowUp"))).toBe(false);
  });
});

describe("맨 아래 판정", () => {
  it("남은 거리가 80px 미만이면 맨 아래(경계 80은 아님)", () => {
    expect(isAtBottom(1000, 480, 520)).toBe(true); // 남은 0
    expect(isAtBottom(1000, 401, 520)).toBe(true); // 남은 79
    expect(isAtBottom(1000, 400, 520)).toBe(false); // 남은 80
    expect(isAtBottom(1000, 0, 520)).toBe(false);
  });
  it("내용이 화면보다 짧으면 맨 아래", () => {
    expect(isAtBottom(300, 0, 520)).toBe(true);
  });
});
