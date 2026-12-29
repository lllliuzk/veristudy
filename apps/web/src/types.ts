import type {
  AnswerSegment,
  ChatMode,
  Citation,
  CoachOutcome,
  CoachStage,
  CoachTurnMeta,
  DocumentKind,
  Grounding,
  MasteryUpdateEventData,
  NoteProposalStatus,
} from "@study-agent/shared";

export type HealthState =
  | { status: "loading" }
  | { status: "ok"; degraded?: boolean }
  | { status: "error"; message: string };

/** 右侧面板四标签（Stage 3 + P1-3.4 + P1-4.4）：检索依据 / 原文预览 / 笔记工作区 / 复习与掌握。 */
export type RightPanelTab = "sources" | "preview" | "notes" | "review";

/** 复习面板子视图：今日 / 计划 / 概念（ADR-028，升级自 P1-4.4 due/all）。 */
export type ReviewSubView = "today" | "plan" | "concepts";

/** 前端教练会话状态视图（整合 GET /api/sessions/:id/coach 与 SSE coach_state，P1-3.4 / P1-4.4）。 */
export interface UiCoachState {
  stage: CoachStage;
  stuckCount: number;
  hintCount: number;
  stretchCount: number;
  usedEscapeHatch: boolean;
  outcome: CoachOutcome | null;
  revealCitations: boolean;
  targetTopic?: string | null;
  /** 可选：当前绑定的原子概念 ID（P1-4.4 / ADR-022）。 */
  conceptId?: string | null;
}

/** 聊天流内联渲染的 Agent 笔记修改 Diff 提案视图（P1-3.4 / ADR-019 二期）。 */
export interface UiNoteProposal {
  id: string;
  mountId: string;
  relativePath: string;
  summary: string | null;
  diffText: string;
  status: NoteProposalStatus;
  error?: string | null;
  busy?: boolean;
}

/** 对齐课堂实录联动打开主 PDF 时顶部附带的讲稿摘录与原文入口（P1-2.4 / ADR-021）。 */
export interface TranscriptPreviewExcerpt {
  documentId: string;
  documentTitle: string;
  timeStartSec?: number;
  timeEndSec?: number;
  quote: string;
}

/** 原文预览定位目标（Stage 3 / P1-2.4 扩展双源联动 / P1.5 Stage 4 扩展章节导览直达）。 */
export interface PreviewTarget {
  documentId: string;
  documentTitle: string;
  page: number;
  pageEnd?: number;
  /** 本次引用涉及的摘句（单条或多条，顶部固定展示并按第一条高亮）。 */
  quotes: string[];
  kind?: DocumentKind;
  /** 仅从已对齐课堂实录引用跳转至主 PDF 时携带：顶部展示讲稿摘录与切换原文入口。 */
  transcriptExcerpt?: TranscriptPreviewExcerpt;
  /** 可选：打开预览时默认展开 W1 章节掌握度路径导览（P1.5 Stage 4）。 */
  openOutline?: boolean;
  /** 每次点击递增，确保重复点击同页/同文档时仍触发重新定位与滚动。 */
  requestId: number;
}

/** 输入舱粘贴/拖入题目截图与 PDF 附件状态（P1.5 Stage 4 / ADR-027 / ADR-031）。 */
export interface QuestionAttachmentState {
  id: string;
  filename: string;
  fileKind?: "pdf" | "image";
  previewUrl: string | null;
  status: "parsing" | "ready" | "error";
  questionId?: string;
  parsedText?: string;
  pageStart?: number;
  pageEnd?: number;
  pageCount?: number;
  warning?: string | null;
  error?: string | null;
}

/** 预览页反向带入输入舱的页码上下文胶囊（P1.5 Stage 4 / ADR-027）。 */
export interface PageContextChip {
  documentId: string;
  documentTitle: string;
  page: number;
  label: string;
}

/** 前端消息视图：服务端持久化消息 + 本地流式占位消息共用。 */
export interface UiMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  citations: Citation[];
  grounding: Grounding | null;
  /** 段落级 grounding 标注（ADR-015）；direct 档或旧消息为 null。 */
  segments?: AnswerSegment[] | null;
  /** allow-supplement 下服务端是否插入了未找到声明（ADR-015）。 */
  notFound?: boolean;
  /** 是否因达到单次输出上限而截断（`stop_reason = 'length'`，ADR-016）。 */
  truncated?: boolean;
  /** 本轮校验池 chunkId 列表，用于切换历史会话或点选消息回查依据（P1.5 Stage 5 / ADR-027）。 */
  evidenceChunkIds?: string[] | null;
  /** 本条消息的交互模式（Stage 4 / ADR-020）。 */
  mode?: ChatMode | null;
  /** 本条教练模式消息的回合元数据（P1-3 / ADR-020）。 */
  coachMeta?: CoachTurnMeta | null;
  /** 本条消息期间由 Agent 触发的受保护笔记 Diff 提案（P1-3 / ADR-019 二期）。 */
  noteProposals?: UiNoteProposal[];
  /** 本条教练回合触发的原子概念掌握度更新快照（P1-4 / ADR-022）。 */
  masteryUpdate?: MasteryUpdateEventData | null;
  pending: boolean;
}

/** 别名导出，便于前端测试与组件引用。 */
export type ChatMessageItem = UiMessage;
