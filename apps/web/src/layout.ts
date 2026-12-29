export const LAYOUT_STORAGE_KEY = "study-agent:layout:v1";

export const DEFAULT_LEFT_WIDTH = 252;
export const MIN_LEFT_WIDTH = 210;
export const MAX_LEFT_WIDTH = 360;

export const DEFAULT_RIGHT_WIDTH = 420;
export const MIN_RIGHT_WIDTH = 320;
export const MAX_RIGHT_WIDTH = 640;

export interface WorkspaceLayoutState {
  leftWidth: number;
  rightWidth: number;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
}

export const DEFAULT_WORKSPACE_LAYOUT: WorkspaceLayoutState = {
  leftWidth: DEFAULT_LEFT_WIDTH,
  rightWidth: DEFAULT_RIGHT_WIDTH,
  leftCollapsed: false,
  rightCollapsed: false,
};

export function clampLeftWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_LEFT_WIDTH;
  return Math.round(Math.min(MAX_LEFT_WIDTH, Math.max(MIN_LEFT_WIDTH, width)));
}

export function clampRightWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_RIGHT_WIDTH;
  return Math.round(Math.min(MAX_RIGHT_WIDTH, Math.max(MIN_RIGHT_WIDTH, width)));
}

export function readStoredLayout(
  storage?: Pick<Storage, "getItem"> | null,
): WorkspaceLayoutState {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    const raw = store?.getItem(LAYOUT_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_WORKSPACE_LAYOUT };
    const parsed = JSON.parse(raw) as Partial<WorkspaceLayoutState>;
    return {
      leftWidth: clampLeftWidth(parsed.leftWidth ?? DEFAULT_LEFT_WIDTH),
      rightWidth: clampRightWidth(parsed.rightWidth ?? DEFAULT_RIGHT_WIDTH),
      leftCollapsed: parsed.leftCollapsed === true,
      rightCollapsed: parsed.rightCollapsed === true,
    };
  } catch {
    return { ...DEFAULT_WORKSPACE_LAYOUT };
  }
}

export function writeStoredLayout(
  state: WorkspaceLayoutState,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    store?.setItem(
      LAYOUT_STORAGE_KEY,
      JSON.stringify({
        leftWidth: clampLeftWidth(state.leftWidth),
        rightWidth: clampRightWidth(state.rightWidth),
        leftCollapsed: state.leftCollapsed,
        rightCollapsed: state.rightCollapsed,
      }),
    );
  } catch {
    // 隐私模式或存储受限时静默忽略
  }
}

/** 根据折叠与拖拽宽度计算三栏桌面网格模板（P1.5 Stage 5 / ADR-027）。 */
export function resolveWorkspaceGridTemplate(state: WorkspaceLayoutState): string {
  const parts: string[] = [];
  if (!state.leftCollapsed) {
    parts.push(`${clampLeftWidth(state.leftWidth)}px`, "5px");
  }
  parts.push("minmax(0, 1fr)");
  if (!state.rightCollapsed) {
    parts.push("5px", `${clampRightWidth(state.rightWidth)}px`);
  }
  return parts.join(" ");
}

/**
 * 通过 CSS 自定义属性传递桌面左右栏宽度，避免内联 `gridTemplateColumns` 覆盖 `@media` 响应式规则。
 */
export function resolveWorkspaceCssVars(state: WorkspaceLayoutState): Record<string, string> {
  return {
    "--left-pane-w": `${clampLeftWidth(state.leftWidth)}px`,
    "--right-pane-w": `${clampRightWidth(state.rightWidth)}px`,
  };
}

export type GlobalShortcutAction =
  | "toggle-left"
  | "toggle-right"
  | "command-palette"
  | "open-today"
  | "open-memory"
  | "save-note";

export interface ShortcutKeyEventLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

/**
 * 统一解析高频键盘快捷键（ADR-027 / ADR-028 / ADR-029 / ADR-030）：
 * - `Ctrl/Cmd + B`：折叠/展开左侧栏
 * - `Ctrl/Cmd + \`：折叠/展开右侧栏
 * - `Ctrl/Cmd + K`：打开课程内快速搜索跳转面板
 * - `Ctrl/Cmd + J`：打开跨课程「今日」学习总览
 * - `Ctrl/Cmd + M`：打开「记忆与流程」工作台
 * - `Ctrl/Cmd + S`：保存当前笔记
 */
export function matchGlobalShortcut(
  event: ShortcutKeyEventLike,
): GlobalShortcutAction | null {
  const primary = event.ctrlKey || event.metaKey;
  if (!primary || event.altKey) return null;
  const lowerKey = event.key.toLowerCase();
  if (lowerKey === "b" && !event.shiftKey) return "toggle-left";
  if ((event.key === "\\" || event.code === "Backslash") && !event.shiftKey) {
    return "toggle-right";
  }
  if (lowerKey === "k" && !event.shiftKey) return "command-palette";
  if (lowerKey === "j" && !event.shiftKey) return "open-today";
  if (lowerKey === "m" && !event.shiftKey) return "open-memory";
  if (lowerKey === "s" && !event.shiftKey) return "save-note";
  return null;
}
