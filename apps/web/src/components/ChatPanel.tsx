import { memo, useEffect, useRef, useState } from "react";

import type {
  AnswerSegment,
  ChatMode,
  ChatModelRole,
  ChunkSourceKind,
  Citation,
  CoachAction,
  CoachOutcome,
  CoachStage,
  CoachState,
  Course,
  Document,
  MasteryUpdateEventData,
  NoteProposalStatus,
  ProcedureRecord,
  SessionCognitiveSummary,
  SseEvent,
  SseStatusPhase,
  ToolActivityData,
} from "@study-agent/shared";

import type {
  PageContextChip,
  QuestionAttachmentState,
  UiCoachState,
  UiMessage,
  UiNoteProposal,
} from "../types";
import { UnifiedDiffView } from "./ui/UnifiedDiffView";
import {
  ArrowUpRightIcon,
  BookmarkPlusIcon,
  BookOpenIcon,
  BrainIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CompassIcon,
  CopyIcon,
  FileTextIcon,
  FilterIcon,
  ImageIcon,
  LayersIcon,
  MessageSquareIcon,
  NotebookPenIcon,
  PencilIcon,
  RotateCcwIcon,
  SearchIcon,
  SendIcon,
  ShieldCheckIcon,
  StopCircleIcon,
  TargetIcon,
  XIcon,
  ZapIcon,
} from "./Icons";
import {
  MarkdownContent,
  type InlineCitationMarker,
  type InlineCitationPlacement,
} from "./MarkdownContent";
import { formatMasteryUpdateBadge } from "./ReviewPanel";

const PHASE_LABEL: Record<SseStatusPhase, string> = {
  retrieving: "检索课程资料…",
  reranking: "重排候选片段…",
  generating: "生成回答…",
  critiquing: "核验引导质量…",
  validating: "校验引用…",
};

export const COACH_STAGE_LABEL: Record<CoachStage, string> = {
  diagnose: "诊断中",
  probe: "追问中",
  hint: "已给提示",
  stretch: "边界深挖",
  resolved: "已通关",
  revealed: "已揭晓",
};

export const COACH_OUTCOME_LABEL: Record<CoachOutcome, string> = {
  verified_pass: "独立通关",
  hinted_pass: "提示后通关",
  revealed: "已揭晓解析",
};

const PROPOSAL_STATUS_LABEL: Record<NoteProposalStatus, string> = {
  pending: "待审阅",
  applied: "已应用",
  rejected: "已拒绝",
  stale: "文件已变更（冲突）",
};

export type DiffLineKind = "meta" | "hunk" | "add" | "del" | "context";

export interface ParsedDiffLine {
  kind: DiffLineKind;
  text: string;
}

/** 按 Unified Diff 前缀将单行分类，供聊天内 Diff 卡片高亮渲染（P1-3.4）。 */
export function classifyDiffLine(line: string): DiffLineKind {
  if (line.startsWith("--- ") || line.startsWith("+++ ")) return "meta";
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "context";
}

export function parseDiffLines(diffText: string): ParsedDiffLine[] {
  if (!diffText) return [];
  return diffText.replace(/\r\n/gu, "\n").split("\n").map((line) => ({
    kind: classifyDiffLine(line),
    text: line,
  }));
}

/** 将持久化 CoachState 映射为前端 UiCoachState。 */
export function toUiCoachState(state: CoachState | null): UiCoachState | null {
  if (!state) return null;
  return {
    stage: state.stage,
    stuckCount: state.stuckCount,
    hintCount: state.hintCount,
    stretchCount: state.stretchCount,
    usedEscapeHatch: state.usedEscapeHatch,
    outcome: state.lastOutcome,
    revealCitations: state.stage === "resolved" || state.stage === "revealed",
    targetTopic: state.targetTopic,
    conceptId: state.conceptId ?? null,
  };
}

/** 归约 SSE `coach_state` / `done.coachMeta` 事件为最新前端教练状态（P1-3.4 / P1-4.4）。 */
export function reduceCoachSseEvent(
  previous: UiCoachState | null,
  event: SseEvent,
): UiCoachState | null {
  if (event.event === "coach_state") {
    const nextConceptId =
      event.data.conceptId !== undefined ? event.data.conceptId : (previous?.conceptId ?? null);
    return {
      stage: event.data.stage,
      stuckCount: event.data.stuckCount,
      hintCount: event.data.hintCount,
      stretchCount: event.data.stretchCount ?? previous?.stretchCount ?? 0,
      usedEscapeHatch: event.data.usedEscapeHatch,
      outcome: event.data.outcome ?? previous?.outcome ?? null,
      revealCitations: event.data.revealCitations,
      ...(previous?.targetTopic !== undefined ? { targetTopic: previous.targetTopic } : {}),
      conceptId: nextConceptId,
    };
  }
  if (event.event === "done" && event.data.coachMeta) {
    const meta = event.data.coachMeta;
    return {
      stage: meta.nextStage ?? meta.stage,
      stuckCount: meta.stuckCount,
      hintCount: meta.hintCount,
      stretchCount: meta.stretchCount ?? previous?.stretchCount ?? 0,
      usedEscapeHatch: meta.usedEscapeHatch,
      outcome: meta.outcome ?? previous?.outcome ?? null,
      revealCitations: meta.revealCitations,
      ...(previous?.targetTopic !== undefined ? { targetTopic: previous.targetTopic } : {}),
      ...(previous?.conceptId !== undefined ? { conceptId: previous.conceptId } : {}),
    };
  }
  return previous;
}

/** 归约 SSE `mastery_update` 事件为消息级掌握度变化快照（P1-4.4）。 */
export function reduceMasteryUpdateSseEvent(
  previous: MasteryUpdateEventData | null | undefined,
  event: SseEvent,
): MasteryUpdateEventData | null {
  if (event.event === "mastery_update") {
    return event.data;
  }
  return previous ?? null;
}

/** 归约 SSE `note_proposal` 事件至待审阅提案列表（按 proposalId 去重，P1-3.4）。 */
export function reduceNoteProposalSseEvent(
  previous: readonly UiNoteProposal[],
  event: SseEvent,
): UiNoteProposal[] {
  if (event.event !== "note_proposal") return [...previous];
  const incoming: UiNoteProposal = {
    id: event.data.proposalId,
    mountId: event.data.mountId,
    relativePath: event.data.relativePath,
    summary: event.data.summary ?? null,
    diffText: event.data.diffText,
    status: "pending",
    error: null,
    busy: false,
  };
  const idx = previous.findIndex((item) => item.id === incoming.id);
  if (idx >= 0) {
    const next = [...previous];
    next[idx] = incoming;
    return next;
  }
  return [...previous, incoming];
}

/** 组装教练模式显式逃生阀与重置动作的请求正文（P1-3.4）。 */
export function buildCoachActionPayload(
  action: CoachAction,
  draft: string,
): { message: string; coachAction: CoachAction } {
  const trimmed = draft.trim();
  if (trimmed) {
    return { message: trimmed, coachAction: action };
  }
  switch (action) {
    case "hint":
      return { message: "请给我一点提示", coachAction: "hint" };
    case "reveal":
      return { message: "直接看解析", coachAction: "reveal" };
    case "reset":
      return { message: "换一道新题继续练习", coachAction: "reset" };
    default:
      return { message: "", coachAction: "answer" };
  }
}

/** 判断一条助手消息是否属于教练模式的隐藏引导阶段（不展示未验证红黄噪音标签）。 */
export function isHiddenCoachMessage(message: UiMessage): boolean {
  return (
    message.role === "assistant" &&
    message.mode === "coach" &&
    message.coachMeta?.revealCitations !== true
  );
}

/** 收集单条历史消息关联的全部 chunkId（引用优先，去重合并 evidenceChunkIds，P1.5 Stage 5）。 */
export function collectMessageEvidenceChunkIds(message: UiMessage): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const citation of message.citations) {
    if (citation.chunkId && !seen.has(citation.chunkId)) {
      seen.add(citation.chunkId);
      result.push(citation.chunkId);
    }
  }
  for (const id of message.evidenceChunkIds ?? []) {
    if (id && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

/** 格式化工具实时活动进度胶囊文案（P1.5 Stage 5 / ADR-027）。 */
export function formatToolActivityLabel(activity: ToolActivityData): string {
  if (activity.label.trim()) return activity.label.trim();
  if (activity.toolName === "read_page" && activity.documentTitle && activity.page) {
    return `正在翻阅《${activity.documentTitle}》第 ${activity.page} 页`;
  }
  if (activity.toolName === "course_search") return "正在检索课程资料…";
  if (activity.toolName === "note_read") return "正在阅读个人笔记…";
  return "正在整理个人笔记…";
}

function sanitizeNoteSlug(raw: string, maxLen = 36): string {
  const cleaned = raw
    .normalize("NFKC")
    .trim()
    .replace(/^#+\s*/u, "")
    .replace(/[\\/:*?"<>|]/gu, "-")
    .replace(/\s+/gu, "-")
    .replace(/\.+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, maxLen);
  return cleaned || "study-note";
}

function deriveAnswerTitle(message: UiMessage, userPrompt?: string | null): string {
  const trimmedPrompt = userPrompt?.replace(/\s+/gu, " ").trim();
  if (trimmedPrompt && trimmedPrompt.length >= 2) {
    return trimmedPrompt.slice(0, 60);
  }
  const headingLine = message.content
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (headingLine) {
    return headingLine.replace(/^#+\s*/u, "").replace(/[*`]/gu, "").trim().slice(0, 60) || "学习要点";
  }
  return "学习要点";
}

export interface SaveToNotePayload {
  title: string;
  suggestedPath: string;
  markdown: string;
}

/**
 * 构造「好回答 → 一键存入笔记」Markdown 内容与推荐路径（保留文档页码引用，P1.5 Stage 5 / ADR-027）。
 */
export function buildSaveToNotePayload(
  message: UiMessage,
  options?: { userPrompt?: string | null; courseName?: string | null },
): SaveToNotePayload {
  const title = deriveAnswerTitle(message, options?.userPrompt);
  const courseSlug = options?.courseName?.trim()
    ? `courses/${sanitizeNoteSlug(options.courseName, 40)}`
    : "courses/notes";
  const fileSlug = sanitizeNoteSlug(title, 36);
  const suggestedPath = `${courseSlug}/${fileSlug}.md`;

  const groups = groupCitations(message.citations);
  const lines: string[] = [`## ${title}`, "", message.content.trim()];
  if (groups.length > 0) {
    lines.push("", "### 参考出处");
    for (const group of groups) {
      const pageStr =
        group.pageStart === group.pageEnd
          ? `p.${group.pageStart}`
          : `p.${group.pageStart}–${group.pageEnd}`;
      const quotePreview = group.quotes[0] ? `：“${group.quotes[0].slice(0, 80)}”` : "";
      lines.push(`- 《${group.documentTitle}》（${pageStr}）${quotePreview}`);
    }
  }
  return {
    title,
    suggestedPath,
    markdown: `${lines.join("\n")}\n`,
  };
}

export interface AddToReviewPayload {
  title: string;
  description: string;
  documentId?: string;
  chunkIds: string[];
}

/**
 * 构造「好回答 → 一键加入复习」预填概念载荷（自动关联有效引用 chunkIds 与主文档，P1.5 Stage 5 / ADR-027）。
 */
export function buildAddToReviewPayload(
  message: UiMessage,
  options?: { userPrompt?: string | null },
): AddToReviewPayload {
  const title = deriveAnswerTitle(message, options?.userPrompt).slice(0, 120);
  const plainSummary = message.content
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/^#+\s*/gmu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 360);
  const chunkIds = [...new Set(message.citations.map((c) => c.chunkId).filter(Boolean))].slice(
    0,
    20,
  );
  const primaryDocumentId = message.citations[0]?.alignedDocumentId ?? message.citations[0]?.documentId;
  return {
    title,
    description: plainSummary,
    ...(primaryDocumentId ? { documentId: primaryDocumentId } : {}),
    chunkIds,
  };
}

export interface GroupedCitation {
  key: string;
  documentId: string;
  documentTitle: string;
  pageStart: number;
  pageEnd: number;
  quotes: string[];
  count: number;
  sourceKind?: ChunkSourceKind;
  alignedDocumentId?: string;
  alignedDocumentTitle?: string;
  timeStartSec?: number;
  timeEndSec?: number;
}

export function formatTimestampSec(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const pad = (n: number): string => String(n).padStart(2, "0");
  return hours > 0
    ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
}

export function formatTimeRangeLabel(startSec?: number, endSec?: number): string {
  if (startSec === undefined && endSec === undefined) return "";
  if (startSec !== undefined && endSec !== undefined && endSec > startSec) {
    return `${formatTimestampSec(startSec)}–${formatTimestampSec(endSec)}`;
  }
  return formatTimestampSec(startSec ?? endSec ?? 0);
}

function citationGroupKey(citation: Citation): string {
  const isTranscript = citation.sourceKind === "transcript";
  return isTranscript
    ? citation.alignedDocumentId
      ? `${citation.documentId}\u0000tr\u0000${citation.alignedDocumentId}\u0000${citation.pageStart}\u0000${citation.pageEnd}`
      : `${citation.documentId}\u0000tr\u0000solo\u0000${citation.timeStartSec ?? ""}`
    : `${citation.documentId}\u0000${citation.pageStart}\u0000${citation.pageEnd}`;
}

/**
 * 按文档与定位范围合并重复引用跳转卡片（I-19 / P1-2.4 双源兼容）：
 * - 课件按 `(documentId, pageStart, pageEnd)` 合并；
 * - 对齐课堂实录按 `(documentId, alignedDocumentId, pageStart, pageEnd)` 合并并保留时间戳跨度；
 * - 独立/未对齐课堂实录按 `(documentId, timeStartSec)` 分组，不展示误导性页码。
 */
export function groupCitations(citations: readonly Citation[]): GroupedCitation[] {
  const map = new Map<string, GroupedCitation>();
  for (const citation of citations) {
    const key = citationGroupKey(citation);
    const trimmedQuote = citation.quote.trim();
    const existing = map.get(key);
    if (existing) {
      existing.count += 1;
      if (trimmedQuote && !existing.quotes.includes(trimmedQuote)) {
        existing.quotes.push(trimmedQuote);
      }
      if (citation.timeStartSec !== undefined) {
        existing.timeStartSec =
          existing.timeStartSec === undefined
            ? citation.timeStartSec
            : Math.min(existing.timeStartSec, citation.timeStartSec);
      }
      if (citation.timeEndSec !== undefined) {
        existing.timeEndSec =
          existing.timeEndSec === undefined
            ? citation.timeEndSec
            : Math.max(existing.timeEndSec, citation.timeEndSec);
      }
    } else {
      map.set(key, {
        key,
        documentId: citation.documentId,
        documentTitle: citation.documentTitle,
        pageStart: citation.pageStart,
        pageEnd: citation.pageEnd,
        quotes: trimmedQuote ? [trimmedQuote] : [],
        count: 1,
        ...(citation.sourceKind !== undefined ? { sourceKind: citation.sourceKind } : {}),
        ...(citation.alignedDocumentId !== undefined
          ? { alignedDocumentId: citation.alignedDocumentId }
          : {}),
        ...(citation.alignedDocumentTitle !== undefined
          ? { alignedDocumentTitle: citation.alignedDocumentTitle }
          : {}),
        ...(citation.timeStartSec !== undefined ? { timeStartSec: citation.timeStartSec } : {}),
        ...(citation.timeEndSec !== undefined ? { timeEndSec: citation.timeEndSec } : {}),
      });
    }
  }
  return [...map.values()];
}

function pageRange(citation: Pick<Citation, "pageStart" | "pageEnd">): string {
  return citation.pageStart === citation.pageEnd
    ? `第 ${citation.pageStart} 页`
    : `第 ${citation.pageStart}–${citation.pageEnd} 页`;
}

function shortPageRange(citation: Pick<Citation, "pageStart" | "pageEnd">): string {
  return citation.pageStart === citation.pageEnd
    ? `p.${citation.pageStart}`
    : `p.${citation.pageStart}–${citation.pageEnd}`;
}

function formatCitationPageBadge(citation: Citation): string {
  const isTranscript = citation.sourceKind === "transcript";
  if (isTranscript) {
    const time = formatTimeRangeLabel(citation.timeStartSec, citation.timeEndSec);
    if (citation.alignedDocumentId) {
      const page = shortPageRange(citation);
      return time ? `对应课件 ${page} · ${time}` : `对应课件 ${page}`;
    }
    return time || "课堂实录";
  }
  return shortPageRange(citation);
}

/**
 * 将带 `offsets` 的校验引用映射为正文行内 `[1][2]` 角标位置列表（ADR-026）。
 * 序号严格与 `groupCitations` 产出的来源列表一致。
 */
export function buildInlineCitationPlacements(
  citations: readonly Citation[],
  groups: readonly GroupedCitation[],
): InlineCitationPlacement[] {
  if (citations.length === 0 || groups.length === 0) return [];
  const indexByKey = new Map<string, number>();
  groups.forEach((group, idx) => indexByKey.set(group.key, idx + 1));

  const byOffset = new Map<number, InlineCitationMarker[]>();
  for (const citation of citations) {
    if (!citation.offsets || citation.offsets.length === 0) continue;
    const key = citationGroupKey(citation);
    const index = indexByKey.get(key);
    if (index === undefined) continue;
    const marker: InlineCitationMarker = {
      index,
      groupKey: key,
      documentTitle: citation.documentTitle,
      pageLabel: formatCitationPageBadge(citation),
      quote: citation.quote.trim(),
      ...(citation.sourceKind === "transcript" ? { isTranscript: true } : {}),
    };
    for (const rawOffset of citation.offsets) {
      if (!Number.isFinite(rawOffset) || rawOffset < 0) continue;
      const offset = Math.floor(rawOffset);
      const list = byOffset.get(offset) ?? [];
      if (!list.some((existing) => existing.groupKey === marker.groupKey)) {
        list.push(marker);
        list.sort((left, right) => left.index - right.index);
      }
      byOffset.set(offset, list);
    }
  }

  return [...byOffset.entries()]
    .sort(([a], [b]) => a - b)
    .map(([offset, markers]) => ({ offset, markers }));
}

/** 按分段边界 `[start, end]` 过滤并平移行内引用角标偏移，供 SegmentedMarkdown 复用（ADR-026）。 */
export function sliceInlinePlacements(
  placements: readonly InlineCitationPlacement[],
  start: number,
  end: number,
): InlineCitationPlacement[] {
  if (placements.length === 0) return [];
  const sliced: InlineCitationPlacement[] = [];
  for (const item of placements) {
    if (item.offset >= start && item.offset <= end) {
      sliced.push({
        offset: item.offset - start,
        markers: item.markers,
      });
    }
  }
  return sliced;
}

function formatGroupTooltip(group: GroupedCitation): string {
  if (group.quotes.length === 0) return group.documentTitle;
  if (group.quotes.length === 1) return group.quotes[0]!;
  return group.quotes.map((quote, idx) => `[${idx + 1}] ${quote}`).join("\n");
}

/**
 * 回答底部来源列表（ADR-015 / ADR-026 / ADR-031 / I-48）：
 * - 默认折叠为紧凑单行摘要条，避免长回答/实录 17～79 枚标签铺满屏幕干扰阅读；
 * - 完整保留去重统计、实录未对齐提示、历史无行内 `[1]` 消息兼容与点击跳页审计能力。
 */
export function CitationChips({
  groups,
  onOpenCitation,
  defaultExpanded = false,
}: {
  groups: readonly GroupedCitation[];
  onOpenCitation?: (group: GroupedCitation) => void;
  defaultExpanded?: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  if (groups.length === 0) return null;

  const unalignedTranscriptCount = groups.filter(
    (group) => group.sourceKind === "transcript" && !group.alignedDocumentId,
  ).length;

  return (
    <div className={`citations-wrap${expanded ? " expanded" : " collapsed"}`} aria-label="引用来源">
      <button
        type="button"
        className="citations-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        {expanded ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
        <span className="citations-toggle-label">引用来源（{groups.length} 处）</span>
        {unalignedTranscriptCount > 0 && (
          <span className="citations-toggle-warn">
            {unalignedTranscriptCount} 处实录未对齐
          </span>
        )}
        <span className="citations-toggle-hint">{expanded ? "收起" : "展开"}</span>
      </button>
      {expanded && (
        <div className="citations">
          {groups.map((group, idx) => {
            const isTranscript = group.sourceKind === "transcript";
            const isAlignedTranscript = isTranscript && Boolean(group.alignedDocumentId);
            const targetHref = isAlignedTranscript
              ? `/api/documents/${encodeURIComponent(group.alignedDocumentId!)}/file#page=${group.pageStart}`
              : isTranscript
                ? `/api/documents/${encodeURIComponent(group.documentId)}/file`
                : `/api/documents/${encodeURIComponent(group.documentId)}/file#page=${group.pageStart}`;
            const timeLabel = isTranscript
              ? formatTimeRangeLabel(group.timeStartSec, group.timeEndSec)
              : "";
            return (
              <a
                key={group.key}
                className={`citation-chip${isTranscript ? " citation-chip-transcript" : ""}`}
                href={targetHref}
                target="_blank"
                rel="noreferrer"
                title={formatGroupTooltip(group)}
                onClick={(event) => {
                  if (
                    onOpenCitation &&
                    !event.metaKey &&
                    !event.ctrlKey &&
                    !event.shiftKey &&
                    !event.altKey &&
                    event.button === 0
                  ) {
                    event.preventDefault();
                    onOpenCitation(group);
                  }
                }}
              >
                <span className="citation-chip-index">{idx + 1}</span>
                {isTranscript && <span className="citation-source-badge">课堂实录</span>}
                <span className="citation-doc">{group.documentTitle}</span>
                {isAlignedTranscript ? (
                  <span className="citation-aligned-page">
                    → 对应课件 {shortPageRange(group)}
                  </span>
                ) : !isTranscript ? (
                  <span>{pageRange(group)}</span>
                ) : null}
                {timeLabel && <span className="citation-time">{timeLabel}</span>}
                {group.count > 1 && (
                  <span className="citation-count" aria-label={`引用 ${group.count} 次`}>
                    ×{group.count}
                  </span>
                )}
              </a>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** 聊天流内联 Unified Diff 笔记修改审阅卡片（P1-3.4 / ADR-019 二期）。 */
export function NoteProposalCard({
  proposal,
  onApply,
  onReject,
}: {
  proposal: UiNoteProposal;
  onApply?: (proposalId: string) => void;
  onReject?: (proposalId: string) => void;
}) {
  return (
    <div
      className={`note-proposal-card note-proposal-${proposal.status}`}
      role="region"
      aria-label={`笔记修改提案 ${proposal.relativePath}`}
    >
      <div className="note-proposal-head">
        <div className="note-proposal-title">
          <span className="note-proposal-badge">笔记修改提案</span>
          <span className="note-proposal-path" title={`${proposal.mountId}:${proposal.relativePath}`}>
            {proposal.mountId !== "default" ? `${proposal.mountId}/` : ""}
            {proposal.relativePath}
          </span>
        </div>
        <span className={`proposal-status-pill proposal-status-${proposal.status}`}>
          {PROPOSAL_STATUS_LABEL[proposal.status]}
        </span>
      </div>
      {proposal.summary && <p className="note-proposal-summary">{proposal.summary}</p>}
      <UnifiedDiffView diffText={proposal.diffText} className="diff-viewer" ariaLabel="Unified Diff 预览" />
      {proposal.error && (
        <p className="note-proposal-error" role="alert">
          {proposal.error}
        </p>
      )}
      {proposal.status === "pending" && (onApply || onReject) && (
        <div className="note-proposal-actions">
          {onApply && (
            <button
              type="button"
              className="primary-button proposal-btn"
              disabled={proposal.busy}
              onClick={() => onApply(proposal.id)}
            >
              {proposal.busy ? "应用中…" : "确认应用"}
            </button>
          )}
          {onReject && (
            <button
              type="button"
              className="secondary-button proposal-btn"
              disabled={proposal.busy}
              onClick={() => onReject(proposal.id)}
            >
              拒绝
            </button>
          )}
        </div>
      )}
    </div>
  );
}

const NOT_FOUND_PREFIX = "课件中未找到与该问题直接相关的内容";

function SegmentedMarkdown({
  content,
  segments,
  inlineCitations,
  onOpenInlineCitation,
}: {
  content: string;
  segments: readonly AnswerSegment[];
  inlineCitations?: readonly InlineCitationPlacement[];
  onOpenInlineCitation?: (marker: InlineCitationMarker) => void;
}) {
  return (
    <div className="segmented-answer">
      {segments.map((segment, index) => {
        const start = Math.max(0, Math.min(content.length, segment.start));
        const end = Math.max(start, Math.min(content.length, segment.end));
        const slice = content.slice(start, end);
        if (!slice.trim()) return null;
        const segmentPlacements =
          inlineCitations && inlineCitations.length > 0
            ? sliceInlinePlacements(inlineCitations, start, end)
            : undefined;
        if (segment.status === "uncited") {
          return (
            <div key={`${start}-${end}-${index}`} className="answer-segment answer-segment-uncited">
              <div className="segment-badge-row">
                <span
                  className="segment-badge-unverified"
                  title="补充推导 · 未经课件核验"
                >
                  课件外 / 未验证
                </span>
              </div>
              <MarkdownContent content={slice} />
            </div>
          );
        }
        if (segment.status === "structural" && slice.startsWith(NOT_FOUND_PREFIX)) {
          return (
            <div
              key={`${start}-${end}-${index}`}
              className="answer-segment answer-segment-notice"
              role="note"
            >
              <MarkdownContent content={slice} />
            </div>
          );
        }
        return (
          <div
            key={`${start}-${end}-${index}`}
            className={`answer-segment answer-segment-${segment.status}`}
          >
            <MarkdownContent
              content={slice}
              inlineCitations={segmentPlacements}
              onOpenCitation={onOpenInlineCitation}
            />
          </div>
        );
      })}
    </div>
  );
}

const MessageBubble = memo(function MessageBubble({
  message,
  precedingUserMessage,
  streaming,
  inspected,
  onContinue,
  onOpenCitation,
  onApplyProposal,
  onRejectProposal,
  onInspectEvidence,
  onRegenerate,
  onEditResend,
  onSaveToNote,
  onAddToReview,
}: {
  message: UiMessage;
  precedingUserMessage?: UiMessage | null;
  streaming: boolean;
  inspected?: boolean;
  onContinue?: (mode?: ChatMode) => void;
  onOpenCitation?: (group: GroupedCitation) => void;
  onApplyProposal?: (proposalId: string) => void;
  onRejectProposal?: (proposalId: string) => void;
  onInspectEvidence?: (message: UiMessage) => void;
  onRegenerate?: (assistantMessage: UiMessage, userMessage: UiMessage) => void;
  onEditResend?: (userMessage: UiMessage, editedContent: string) => void;
  onSaveToNote?: (assistantMessage: UiMessage, userMessage?: UiMessage | null) => void;
  onAddToReview?: (assistantMessage: UiMessage, userMessage?: UiMessage | null) => void;
}) {
  const [copiedAnswer, setCopiedAnswer] = useState(false);
  const [editingUser, setEditingUser] = useState(false);
  const [editDraft, setEditDraft] = useState(message.content);
  const hiddenCoach = isHiddenCoachMessage(message);
  const evidenceIds =
    message.role === "assistant" && !hiddenCoach ? collectMessageEvidenceChunkIds(message) : [];
  const coachStage = message.coachMeta?.nextStage ?? message.coachMeta?.stage;
  const coachOutcome = message.coachMeta?.outcome ?? null;
  const refused =
    !hiddenCoach &&
    message.role === "assistant" &&
    message.grounding === "insufficient" &&
    message.content.includes("没有找到足够依据");
  const notFound = !hiddenCoach && message.role === "assistant" && message.notFound === true;
  const truncated = message.role === "assistant" && message.truncated === true;
  const partial = !hiddenCoach && message.role === "assistant" && message.grounding === "partial";
  const hasUncitedSegments =
    !hiddenCoach &&
    message.role === "assistant" &&
    !message.pending &&
    Array.isArray(message.segments) &&
    message.segments.length > 0 &&
    message.segments.some((segment) => segment.status === "uncited");
  const proposals = message.noteProposals ?? [];

  const groups = !refused && !hiddenCoach ? groupCitations(message.citations) : [];
  const groupByKey = new Map(groups.map((group) => [group.key, group]));
  const inlinePlacements =
    message.role === "assistant" && !message.pending && groups.length > 0
      ? buildInlineCitationPlacements(message.citations, groups)
      : [];

  const handleOpenInlineCitation = onOpenCitation
    ? (marker: InlineCitationMarker): void => {
        const target = groupByKey.get(marker.groupKey);
        if (target) onOpenCitation(target);
      }
    : undefined;

  async function handleCopyAnswer(): Promise<void> {
    if (!message.content) return;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(message.content);
        setCopiedAnswer(true);
        setTimeout(() => setCopiedAnswer(false), 1_800);
      }
    } catch {
      // 剪贴板权限受限时静默忽略
    }
  }

  const modeAccentClass =
    message.role === "assistant" && (message.mode === "coach" || message.mode === "solve")
      ? ` message-mode-${message.mode}`
      : "";

  return (
    <article className={`message message-${message.role}${modeAccentClass}`}>
      <div className="message-role">
        {message.role === "user" ? "你" : "学习助手"}
        {message.mode === "solve" && (
          <span className="mode-badge mode-badge-solve">解题</span>
        )}
        {message.mode === "coach" && (
          <span className="mode-badge mode-badge-coach">教练</span>
        )}
        {message.role === "assistant" && message.mode === "coach" && coachStage && (
          <span className={`coach-stage-pill coach-stage-${coachStage}`}>
            {COACH_STAGE_LABEL[coachStage]}
          </span>
        )}
        {message.role === "assistant" && message.mode === "coach" && coachOutcome && (
          <span className={`coach-outcome-pill coach-outcome-${coachOutcome}`}>
            {COACH_OUTCOME_LABEL[coachOutcome]}
          </span>
        )}
        {!hiddenCoach && message.role === "assistant" && !message.pending && message.grounding && (
          <span
            className={`grounding grounding-${refused ? "insufficient" : truncated || notFound ? "partial" : message.grounding}`}
          >
            {refused
              ? "依据不足 · 已拒答"
              : truncated
                ? "输出已截断"
                : notFound
                  ? "课件未找到 · 课件外解释"
                  : partial
                    ? "部分已验证"
                    : message.grounding === "insufficient"
                      ? "未引用课程资料"
                      : "已依据课程资料"}
          </span>
        )}
      </div>
      <div className={`message-body${message.role === "assistant" ? " message-body-md" : ""}`}>
        {message.role === "user" && editingUser ? (
          <div className="user-edit-box">
            <textarea
              className="user-edit-textarea"
              value={editDraft}
              onChange={(event) => setEditDraft(event.target.value)}
              rows={3}
              aria-label="编辑用户消息"
            />
            <div className="user-edit-actions">
              <button
                type="button"
                className="primary-button user-edit-btn"
                disabled={streaming || !editDraft.trim()}
                onClick={() => {
                  const trimmed = editDraft.trim();
                  if (!trimmed) return;
                  setEditingUser(false);
                  onEditResend?.(message, trimmed);
                }}
              >
                重新发送
              </button>
              <button
                type="button"
                className="secondary-button user-edit-btn"
                onClick={() => {
                  setEditDraft(message.content);
                  setEditingUser(false);
                }}
              >
                取消
              </button>
            </div>
          </div>
        ) : message.content ? (
          message.role === "assistant" ? (
            hasUncitedSegments && message.segments ? (
              <SegmentedMarkdown
                content={message.content}
                segments={message.segments}
                inlineCitations={inlinePlacements}
                onOpenInlineCitation={handleOpenInlineCitation}
              />
            ) : (
              <MarkdownContent
                content={message.content}
                inlineCitations={inlinePlacements}
                onOpenCitation={handleOpenInlineCitation}
              />
            )
          ) : (
            message.content
          )
        ) : message.pending ? (
          <span className="typing" aria-label="正在生成">
            <i />
            <i />
            <i />
          </span>
        ) : null}
      </div>
      {message.role === "user" && !editingUser && onEditResend && (
        <div className="user-message-actions">
          <button
            type="button"
            className="msg-action-btn"
            disabled={streaming}
            title="编辑此问题并重新发送"
            onClick={() => {
              setEditDraft(message.content);
              setEditingUser(true);
            }}
          >
            <PencilIcon size={11} />
            <span>编辑重发</span>
          </button>
        </div>
      )}
      {groups.length > 0 && (
        <CitationChips groups={groups} onOpenCitation={onOpenCitation} />
      )}
      {message.role === "assistant" && message.masteryUpdate && (() => {
        const badge = formatMasteryUpdateBadge(message.masteryUpdate);
        return (
          <div
            className={`mastery-update-badge mastery-update-${badge.tone}`}
            role="status"
            aria-label="掌握度更新"
          >
            <span className="mastery-update-concept">{message.masteryUpdate.conceptTitle}</span>
            <span className="mastery-update-sep" aria-hidden="true">
              ·
            </span>
            <span className="mastery-update-text">{badge.text}</span>
          </div>
        );
      })()}
      {proposals.length > 0 && (
        <div className="message-proposals">
          {proposals.map((proposal) => (
            <NoteProposalCard
              key={proposal.id}
              proposal={proposal}
              onApply={onApplyProposal}
              onReject={onRejectProposal}
            />
          ))}
        </div>
      )}
      {truncated && !message.pending && (
        <div className="message-truncated" role="status">
          <span>回答达到单次输出上限，内容尚未完整结束。</span>
          {onContinue && (
            <button
              type="button"
              className="continue-button"
              disabled={streaming}
              onClick={() => onContinue(message.mode ?? undefined)}
            >
              继续
            </button>
          )}
        </div>
      )}
      {message.role === "assistant" && !message.pending && message.content.trim().length > 0 && (
        <div className="message-actions-bar">
          <button
            type="button"
            className="msg-action-btn"
            aria-label={copiedAnswer ? "已复制回答" : "复制回答"}
            onClick={() => void handleCopyAnswer()}
          >
            {copiedAnswer ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
            <span>{copiedAnswer ? "已复制" : "复制"}</span>
          </button>
          {onRegenerate && precedingUserMessage && (
            <button
              type="button"
              className="msg-action-btn"
              disabled={streaming}
              title="重新生成本条回答"
              onClick={() => onRegenerate(message, precedingUserMessage)}
            >
              <RotateCcwIcon size={12} />
              <span>重新生成</span>
            </button>
          )}
          {onInspectEvidence && evidenceIds.length > 0 && (
            <button
              type="button"
              className={`msg-action-btn${inspected ? " active" : ""}`}
              title="在右侧依据栏回显本条回答关联的课程原文片段"
              onClick={() => onInspectEvidence(message)}
            >
              <LayersIcon size={12} />
              <span>查看依据 ({evidenceIds.length})</span>
            </button>
          )}
          {onSaveToNote && (
            <button
              type="button"
              className="msg-action-btn"
              title="将本条回答及出处一键存入个人笔记"
              onClick={() => onSaveToNote(message, precedingUserMessage)}
            >
              <NotebookPenIcon size={12} />
              <span>存入笔记</span>
            </button>
          )}
          {onAddToReview && (
            <button
              type="button"
              className="msg-action-btn"
              title="将本条回答提炼为原子概念加入间隔复习队列"
              onClick={() => onAddToReview(message, precedingUserMessage)}
            >
              <BookmarkPlusIcon size={12} />
              <span>加入复习</span>
            </button>
          )}
        </div>
      )}
    </article>
  );
});

const QUESTION_FILE_EXT_RE = /\.(?:png|jpe?g|webp|pdf)$/iu;

function isQuestionFile(file: File, imagesOnly = false): boolean {
  if (file.type.startsWith("image/")) return true;
  if (!imagesOnly && file.type === "application/pdf") return true;
  if (imagesOnly) return /\.(?:png|jpe?g|webp)$/iu.test(file.name);
  return QUESTION_FILE_EXT_RE.test(file.name);
}

/**
 * 从剪贴板或拖拽 DataTransfer 中提取题目截图/PDF 文件（P1.5 Stage 4 / ADR-027）。
 */
export function extractQuestionFilesFromTransfer(
  transfer:
    | {
        items?: ArrayLike<{ kind: string; type: string; getAsFile(): File | null }>;
        files?: ArrayLike<File>;
      }
    | null
    | undefined,
  options?: { imagesOnly?: boolean },
): File[] {
  if (!transfer) return [];
  const imagesOnly = options?.imagesOnly === true;
  const results: File[] = [];
  if (transfer.items && transfer.items.length > 0) {
    for (let i = 0; i < transfer.items.length; i += 1) {
      const item = transfer.items[i]!;
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file && isQuestionFile(file, imagesOnly)) {
        results.push(file);
      }
    }
  }
  if (results.length === 0 && transfer.files && transfer.files.length > 0) {
    for (let i = 0; i < transfer.files.length; i += 1) {
      const file = transfer.files[i]!;
      if (isQuestionFile(file, imagesOnly)) {
        results.push(file);
      }
    }
  }
  return results;
}

/** 切换课程文档范围聚焦集合（P1.5 Stage 4 / ADR-027）。 */
export function toggleScopedDocumentId(
  current: readonly string[],
  documentId: string,
): string[] {
  if (current.includes(documentId)) {
    return current.filter((id) => id !== documentId);
  }
  return [...current, documentId];
}

/** 过滤有效文档范围并返回应透传给 `/api/chat/stream` 的 `documentIds`（全课程时返回 undefined）。 */
export function resolveEffectiveDocumentIds(
  scopedIds: readonly string[],
  documents: readonly Document[] | undefined,
): string[] | undefined {
  if (scopedIds.length === 0) return undefined;
  const validSet = documents ? new Set(documents.map((doc) => doc.id)) : null;
  const filtered = validSet ? scopedIds.filter((id) => validSet.has(id)) : [...scopedIds];
  return filtered.length > 0 ? filtered : undefined;
}

export interface ChatPanelProps {
  course: Course | null;
  messages: UiMessage[];
  streaming: boolean;
  phase: SseStatusPhase | null;
  error: string | null;
  loading: boolean;
  draft: string;
  strictMode?: boolean;
  onStrictModeChange?: (strict: boolean) => void;
  /** 三态交互模式：查阅 / 解题 / 教练（P1-3.4 / ADR-020）。 */
  chatMode?: ChatMode;
  onChatModeChange?: (mode: ChatMode) => void;
  /** 兼容旧版双态 props（若未传 chatMode 时回退使用）。 */
  solveMode?: boolean;
  onSolveModeChange?: (solve: boolean) => void;
  /** 当前会话教练状态（P1-3.4 / ADR-020）。 */
  coachState?: UiCoachState | null;
  /** 当前教练模式绑定的目标原子概念标题（P1-4.4 / ADR-022）。 */
  activeConceptTitle?: string | null;
  /** 长会话早期对话认知摘要（P1-4.4 / ADR-023 第 1 条）。 */
  sessionSummary?: SessionCognitiveSummary | null;
  /** 可选：是否默认展开早期对话记忆胶囊（默认折叠，供测试验证展开态）。 */
  defaultSummaryExpanded?: boolean;
  /** 教练模式显式逃生阀与重置动作（hint / reveal / reset）。 */
  onCoachAction?: (action: CoachAction) => void;
  /** 会话级未挂靠到单条消息的待审阅笔记 Diff 提案（如刷新后恢复）。 */
  sessionProposals?: readonly UiNoteProposal[];
  onApplyProposal?: (proposalId: string) => void;
  onRejectProposal?: (proposalId: string) => void;
  /** 全局粘贴/上传题目解析中状态（P1-2.4 / P1.5 Stage 4）。 */
  parsingQuestion?: boolean;
  /** 题目解析后的非致命提示（如 PDF 截断说明）。 */
  questionWarning?: string | null;
  onDismissQuestionWarning?: () => void;
  onUploadQuestion?: (file: File) => Promise<void>;
  /** 可选：对当前上传的多页题目 PDF 切换页码范围重新解析（每次最多 5 页，ADR-031 / I-49）。 */
  onReparseQuestionPdf?: (startPage: number, endPage: number) => Promise<void>;
  /** P1.5 Stage 4：粘贴/拖入题目图片缩略图与 OCR 状态。 */
  questionAttachment?: QuestionAttachmentState | null;
  onRemoveQuestionAttachment?: () => void;
  /** P1.5 Stage 4：文档范围聚焦（Scope Picker）。 */
  scopedDocuments?: readonly Document[];
  previewDocument?: { id: string; title: string } | null;
  onRemoveScopeDocument?: (documentId: string) => void;
  onClearScope?: () => void;
  onFocusPreviewDocument?: (documentId: string) => void;
  /** P1.5 Stage 4：由预览页「问本页」带入的页码上下文胶囊。 */
  pageContextChip?: PageContextChip | null;
  onClearPageContext?: () => void;
  /** P1.5 Stage 4：外部触发聚焦输入舱（如点「问本页」/「划词追问」）。 */
  composerFocusNonce?: number;
  /** P1.5 Stage 5：工具实时进度胶囊（如“正在翻阅《…》第 N 页”）。 */
  toolActivity?: ToolActivityData | null;
  /** P1.5 Stage 5：显式思考深度开关（快速 Fast / 深度 Smart）。 */
  thinkingRole?: ChatModelRole;
  onThinkingRoleChange?: (role: ChatModelRole) => void;
  /** P1.6 / ADR-030：输入舱教学流程选择胶囊。 */
  availableProcedures?: readonly ProcedureRecord[];
  activeProcedureId?: string | null;
  onProcedureChange?: (procedureId: string | null) => void;
  /** P1.5 Stage 5：当前在右侧依据栏回显的历史消息 ID。 */
  inspectedMessageId?: string | null;
  onInspectEvidence?: (message: UiMessage) => void;
  onRegenerate?: (assistantMessage: UiMessage, userMessage: UiMessage) => void;
  onEditResend?: (userMessage: UiMessage, editedContent: string) => void;
  onSaveToNote?: (assistantMessage: UiMessage, userMessage?: UiMessage | null) => void;
  onAddToReview?: (assistantMessage: UiMessage, userMessage?: UiMessage | null) => void;
  onDraftChange: (value: string) => void;
  onSend: () => void;
  onContinue?: (mode?: ChatMode) => void;
  onOpenCitation?: (group: GroupedCitation) => void;
  onStop: () => void;
  onNewSession: () => void;
  onPickPrompt: (text: string) => void;
  onRequestCreateCourse?: () => void;
}

const COURSE_PROMPTS = [
  "这份资料的核心概念是什么？",
  "请解释资料中的关键公式或方法。",
  "把这一章的内容按要点总结。",
];

const COACH_PROMPTS = [
  "请以苏格拉底教练的方式考我一个核心考点，先别直接给答案。",
  "我来解释这道题的思路，请指出我的盲区并一步步追问我。",
  "抽查我本资料中最容易混淆的两个概念。",
];

export function ChatPanel({
  course,
  messages,
  streaming,
  phase,
  error,
  loading,
  draft,
  strictMode = false,
  onStrictModeChange,
  chatMode,
  onChatModeChange,
  solveMode = false,
  onSolveModeChange,
  coachState = null,
  activeConceptTitle = null,
  sessionSummary = null,
  defaultSummaryExpanded = false,
  onCoachAction,
  sessionProposals = [],
  onApplyProposal,
  onRejectProposal,
  parsingQuestion = false,
  questionWarning = null,
  onDismissQuestionWarning,
  onUploadQuestion,
  onReparseQuestionPdf,
  questionAttachment = null,
  onRemoveQuestionAttachment,
  scopedDocuments = [],
  previewDocument = null,
  onRemoveScopeDocument,
  onClearScope,
  onFocusPreviewDocument,
  pageContextChip = null,
  onClearPageContext,
  composerFocusNonce = 0,
  toolActivity = null,
  thinkingRole = "fast",
  onThinkingRoleChange,
  availableProcedures = [],
  activeProcedureId = null,
  onProcedureChange,
  inspectedMessageId = null,
  onInspectEvidence,
  onRegenerate,
  onEditResend,
  onSaveToNote,
  onAddToReview,
  onDraftChange,
  onSend,
  onContinue,
  onOpenCitation,
  onStop,
  onNewSession,
  onPickPrompt,
  onRequestCreateCourse,
}: ChatPanelProps) {
  const endRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [summaryOpen, setSummaryOpen] = useState(defaultSummaryExpanded);
  const [composerDragOver, setComposerDragOver] = useState(false);
  const [pdfRangeStart, setPdfRangeStart] = useState("1");
  const [pdfRangeEnd, setPdfRangeEnd] = useState("5");
  const [pdfRangeError, setPdfRangeError] = useState<string | null>(null);

  useEffect(() => {
    if (!questionAttachment) return;
    setPdfRangeStart(String(questionAttachment.pageStart ?? 1));
    setPdfRangeEnd(
      String(
        questionAttachment.pageEnd ??
          Math.min(5, questionAttachment.pageCount ?? 5),
      ),
    );
    setPdfRangeError(null);
  }, [
    questionAttachment?.id,
    questionAttachment?.pageStart,
    questionAttachment?.pageEnd,
    questionAttachment?.pageCount,
  ]);
  const activeMode: ChatMode = chatMode ?? (solveMode ? "solve" : "chat");
  const isSolve = activeMode === "solve";
  const isCoach = activeMode === "coach";
  const coachFinished = coachState?.stage === "resolved" || coachState?.stage === "revealed";
  const canEscapeHatch = !streaming && (coachState !== null || messages.length > 0 || draft.trim().length > 0);
  const prompts = isCoach ? COACH_PROMPTS : COURSE_PROMPTS;
  const hasSessionSummary = Boolean(sessionSummary && sessionSummary.coveredMessageCount > 0);

  useEffect(() => {
    setSummaryOpen(defaultSummaryExpanded);
  }, [sessionSummary?.sessionId, defaultSummaryExpanded]);

  useEffect(() => {
    if (composerFocusNonce > 0) {
      textareaRef.current?.focus();
    }
  }, [composerFocusNonce]);

  // 悬浮命令舱输入框自适应高度（最大 220px，无原生 resize 斜纹）
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(220, Math.max(44, el.scrollHeight))}px`;
  }, [draft]);

  const attachedProposalIds = new Set(
    messages.flatMap((message) => (message.noteProposals ?? []).map((proposal) => proposal.id)),
  );
  const orphanProposals = sessionProposals.filter(
    (proposal) => !attachedProposalIds.has(proposal.id),
  );

  function handleSelectMode(nextMode: ChatMode): void {
    if (onChatModeChange) {
      onChatModeChange(nextMode);
    } else if (onSolveModeChange) {
      onSolveModeChange(nextMode === "solve");
    }
  }

  const messagesScrollRef = useRef<HTMLDivElement | null>(null);
  const nearBottomRef = useRef(true);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  function handleMessagesScroll(): void {
    const el = messagesScrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isNear = distance < 96;
    nearBottomRef.current = isNear;
    setShowScrollBottom(!isNear && messages.length > 0);
  }

  function scrollToBottom(behavior: ScrollBehavior = "smooth"): void {
    nearBottomRef.current = true;
    setShowScrollBottom(false);
    endRef.current?.scrollIntoView({ block: "end", behavior });
  }

  useEffect(() => {
    if (!nearBottomRef.current) return;
    endRef.current?.scrollIntoView({ block: "end", behavior: "auto" });
  }, [messages, phase, orphanProposals.length]);

  if (!course) {
    return (
      <section className="panel chat-panel" aria-label="对话">
        <div className="empty-state">
          <div className="empty-state-icon" aria-hidden="true">
            <BookOpenIcon size={22} />
          </div>
          <h2>选择或新建一门课程</h2>
          <p>上传课件或同步笔记后，即可开始检索查阅、分步解题或苏格拉底教练抽查。</p>
          {onRequestCreateCourse && (
            <button
              type="button"
              className="primary-button"
              onClick={onRequestCreateCourse}
            >
              + 新建课程
            </button>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="panel chat-panel" aria-label="对话">
      <header className="chat-header">
        <div className="chat-title-row">
          <h2>{course.name}</h2>
        </div>
        <button type="button" className="secondary-button" onClick={onNewSession}>
          + 新对话
        </button>
      </header>

      {hasSessionSummary && sessionSummary && (
        <div className="session-memory-bar" role="region" aria-label="早期对话认知记忆">
          <div className="session-memory-card">
            <button
              type="button"
              className="session-memory-toggle"
              aria-expanded={summaryOpen}
              onClick={() => setSummaryOpen((open) => !open)}
            >
              <span className="session-memory-capsule">
                <span className="session-memory-dot" aria-hidden="true" />
                <span>已压缩早期对话记忆（{sessionSummary.coveredMessageCount} 条）</span>
              </span>
              <span className="session-memory-chevron" aria-hidden="true">
                {summaryOpen ? "▾" : "▸"}
              </span>
            </button>
            {summaryOpen && (
              <div className="session-memory-body">
                {sessionSummary.currentGoal.trim() && (
                  <div className="session-memory-field">
                    <span className="session-memory-label">当前目标</span>
                    <p className="session-memory-goal">{sessionSummary.currentGoal}</p>
                  </div>
                )}
                {sessionSummary.confirmedMastery.length > 0 && (
                  <div className="session-memory-field">
                    <span className="session-memory-label">已确认掌握点</span>
                    <ul className="session-memory-tags">
                      {sessionSummary.confirmedMastery.map((item, idx) => (
                        <li key={`${item}-${idx}`} className="session-memory-tag session-memory-tag-ok">
                          {item}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {sessionSummary.exposedMisconceptions.length > 0 && (
                  <div className="session-memory-field">
                    <span className="session-memory-label">已暴露误区</span>
                    <ul className="session-memory-tags">
                      {sessionSummary.exposedMisconceptions.map((item, idx) => (
                        <li
                          key={`${item}-${idx}`}
                          className="session-memory-tag session-memory-tag-warn"
                        >
                          {item}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {sessionSummary.openQuestions.length > 0 && (
                  <div className="session-memory-field">
                    <span className="session-memory-label">未决问题</span>
                    <ul className="session-memory-list">
                      {sessionSummary.openQuestions.map((item, idx) => (
                        <li key={`${item}-${idx}`}>{item}</li>
                      ))}
                    </ul>
                  </div>
                )}
                <p className="session-memory-note">
                  仅用于承接长对话上下文记忆，不作为课件原文引用依据。
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      <div
        ref={messagesScrollRef}
        className="messages"
        onScroll={handleMessagesScroll}
      >
        <div className="messages-inner">
          {loading ? (
            <p className="muted">正在加载对话…</p>
          ) : messages.length === 0 ? (
            <div className="empty-chat">
              <div className="empty-state-icon" aria-hidden="true">
                {isCoach ? <TargetIcon size={20} /> : <MessageSquareIcon size={20} />}
              </div>
              <p>
                {isCoach
                  ? "输入一道题或一个知识点开始练习；随时可点「给点提示」或「直接看解析」。"
                  : "开始提问吧。正文中的 [1] 引用角标可悬停预览或点击直达原页。"}
              </p>
              <div className="prompt-list">
                {prompts.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className="prompt-button"
                    onClick={() => onPickPrompt(prompt)}
                  >
                    <span className="prompt-button-text">{prompt}</span>
                    <ArrowUpRightIcon size={13} className="prompt-button-arrow" />
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((message, index) => {
              let precedingUserMessage: UiMessage | null = null;
              if (message.role === "assistant") {
                for (let j = index - 1; j >= 0; j -= 1) {
                  if (messages[j]!.role === "user") {
                    precedingUserMessage = messages[j]!;
                    break;
                  }
                }
              }
              return (
                <MessageBubble
                  key={message.id}
                  message={message}
                  precedingUserMessage={precedingUserMessage}
                  streaming={streaming}
                  inspected={inspectedMessageId === message.id}
                  onContinue={onContinue}
                  onOpenCitation={onOpenCitation}
                  onApplyProposal={onApplyProposal}
                  onRejectProposal={onRejectProposal}
                  onInspectEvidence={onInspectEvidence}
                  onRegenerate={onRegenerate}
                  onEditResend={onEditResend}
                  onSaveToNote={onSaveToNote}
                  onAddToReview={onAddToReview}
                />
              );
            })
          )}
          {orphanProposals.length > 0 && (
            <div className="orphan-proposals">
              {orphanProposals.map((proposal) => (
                <NoteProposalCard
                  key={proposal.id}
                  proposal={proposal}
                  onApply={onApplyProposal}
                  onReject={onRejectProposal}
                />
              ))}
            </div>
          )}
          <div ref={endRef} />
        </div>
        {showScrollBottom && (
          <button
            type="button"
            className="scroll-to-bottom-btn"
            aria-label="滚动到底部"
            onClick={() => scrollToBottom("smooth")}
          >
            ↓ 回到底部
          </button>
        )}
      </div>

      {streaming && (phase || toolActivity) && (
        <div className="phase-strip" role="status" aria-live="polite">
          {phase && <span className="phase-text">{PHASE_LABEL[phase]}</span>}
          {toolActivity && (
            <span className="tool-activity-pill" data-tool={toolActivity.toolName}>
              <span className="tool-activity-dot" aria-hidden="true" />
              <span>{formatToolActivityLabel(toolActivity)}</span>
            </span>
          )}
        </div>
      )}

      {error && (
        <div className="inline-error" role="alert">
          {error}
        </div>
      )}

      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault();
          if (!streaming) onSend();
        }}
      >
        <div className="composer-inner">
          {isCoach && (
            <div className="coach-bar" role="region" aria-label="教练引导状态与快捷操作">
              <div className="coach-bar-status">
                <span
                  className={`coach-stage-pill coach-stage-${coachState?.stage ?? "diagnose"}`}
                >
                  {coachState ? COACH_STAGE_LABEL[coachState.stage] : "待开始"}
                </span>
                {activeConceptTitle && (
                  <span className="coach-concept-pill" title={`当前抽查概念：${activeConceptTitle}`}>
                    抽查：{activeConceptTitle}
                  </span>
                )}
                {coachState?.outcome && (
                  <span className={`coach-outcome-pill coach-outcome-${coachState.outcome}`}>
                    {COACH_OUTCOME_LABEL[coachState.outcome]}
                  </span>
                )}
                {coachState && coachState.hintCount > 0 && (
                  <span className="coach-stat">已提示 {coachState.hintCount} 次</span>
                )}
                {coachState && !coachFinished && coachState.stuckCount > 0 && (
                  <span className="coach-stat">连续卡壳 {coachState.stuckCount} 轮</span>
                )}
              </div>
              {onCoachAction && (
                <div className="coach-bar-actions">
                  {!coachFinished ? (
                    <>
                      <button
                        type="button"
                        className="coach-action-btn"
                        disabled={!canEscapeHatch}
                        title="在不直接泄底的前提下获取 1 条最小化方向提示"
                        onClick={() => onCoachAction("hint")}
                      >
                        给点提示
                      </button>
                      <button
                        type="button"
                        className="coach-action-btn coach-action-reveal"
                        disabled={!canEscapeHatch}
                        title="立即结束引导并展示带引用校验的完整解析"
                        onClick={() => onCoachAction("reveal")}
                      >
                        直接看解析
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="coach-action-btn coach-action-reset"
                      disabled={streaming}
                      title="重置当前题目状态并开启下一题"
                      onClick={() => onCoachAction("reset")}
                    >
                      重置/新题
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
          {questionWarning && (
            <div className="question-warning-bar" role="status">
              <span>{questionWarning}</span>
              {onDismissQuestionWarning && (
                <button
                  type="button"
                  className="text-button"
                  onClick={onDismissQuestionWarning}
                >
                  关闭
                </button>
              )}
            </div>
          )}
          <div
            className={`composer-box${composerDragOver ? " composer-box-dragover" : ""}`}
            onDragOver={(event) => {
              if (!onUploadQuestion || streaming || parsingQuestion) return;
              if (event.dataTransfer?.types?.includes("Files")) {
                event.preventDefault();
                setComposerDragOver(true);
              }
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setComposerDragOver(false);
              }
            }}
            onDrop={(event) => {
              setComposerDragOver(false);
              if (!onUploadQuestion || streaming || parsingQuestion) return;
              const files = extractQuestionFilesFromTransfer(event.dataTransfer);
              if (files.length > 0) {
                event.preventDefault();
                void onUploadQuestion(files[0]!);
              }
            }}
          >
            {(scopedDocuments.length > 0 ||
              (previewDocument && onFocusPreviewDocument) ||
              pageContextChip ||
              questionAttachment) && (
              <div className="composer-context-strip" role="region" aria-label="范围与附件上下文">
                {scopedDocuments.length > 0 ? (
                  <>
                    {scopedDocuments.map((doc) => (
                      <span
                        key={doc.id}
                        className="composer-scope-pill"
                        title={`当前提问范围限定在《${doc.title}》`}
                      >
                        <FilterIcon size={11} />
                        <span className="composer-scope-title">仅问《{doc.title}》</span>
                        {onRemoveScopeDocument && (
                          <button
                            type="button"
                            className="composer-pill-remove"
                            aria-label={`移除范围 ${doc.title}`}
                            onClick={() => onRemoveScopeDocument(doc.id)}
                          >
                            <XIcon size={10} />
                          </button>
                        )}
                      </span>
                    ))}
                    {onClearScope && (
                      <button
                        type="button"
                        className="composer-scope-reset"
                        onClick={onClearScope}
                      >
                        切回全课程
                      </button>
                    )}
                  </>
                ) : previewDocument && onFocusPreviewDocument ? (
                  <button
                    type="button"
                    className="composer-scope-suggest"
                    title="一键将提问范围锁定到右侧正在阅读的课件"
                    onClick={() => onFocusPreviewDocument(previewDocument.id)}
                  >
                    <FilterIcon size={11} />
                    <span>仅问当前预览《{previewDocument.title}》</span>
                  </button>
                ) : null}

                {pageContextChip && (
                  <span className="composer-page-pill" title={pageContextChip.documentTitle}>
                    <span>{pageContextChip.label}</span>
                    {onClearPageContext && (
                      <button
                        type="button"
                        className="composer-pill-remove"
                        aria-label="移除页码上下文"
                        onClick={onClearPageContext}
                      >
                        <XIcon size={10} />
                      </button>
                    )}
                  </span>
                )}

                {questionAttachment && (() => {
                  const isPdfAttachment =
                    questionAttachment.fileKind === "pdf" ||
                    /\.pdf$/iu.test(questionAttachment.filename);
                  const totalPdfPages = questionAttachment.pageCount ?? 0;
                  const canSwitchPdfRange =
                    isPdfAttachment &&
                    questionAttachment.status === "ready" &&
                    totalPdfPages > 1 &&
                    Boolean(onReparseQuestionPdf);
                  return (
                    <div
                      className={`composer-attachment-card composer-attachment-${questionAttachment.status}`}
                      role="status"
                    >
                      {questionAttachment.previewUrl ? (
                        <img
                          src={questionAttachment.previewUrl}
                          alt={questionAttachment.filename}
                          className="composer-attachment-thumb"
                        />
                      ) : (
                        <span className="composer-attachment-icon" aria-hidden="true">
                          {isPdfAttachment ? <FileTextIcon size={14} /> : <ImageIcon size={14} />}
                        </span>
                      )}
                      <div className="composer-attachment-info">
                        <span className="composer-attachment-name" title={questionAttachment.filename}>
                          {questionAttachment.filename}
                        </span>
                        <span className="composer-attachment-status">
                          {questionAttachment.status === "parsing"
                            ? isPdfAttachment
                              ? "正在提取 PDF 题干…"
                              : "OCR 解析题干中…"
                            : questionAttachment.status === "ready"
                              ? isPdfAttachment && questionAttachment.pageStart && questionAttachment.pageEnd
                                ? `已提取 p.${questionAttachment.pageStart}–${questionAttachment.pageEnd}${totalPdfPages ? ` / ${totalPdfPages}p` : ""}`
                                : "已解析回填"
                              : questionAttachment.error ?? "解析失败"}
                        </span>
                        {canSwitchPdfRange && (
                          <div className="composer-pdf-range" aria-label="切换题目 PDF 页码范围">
                            <span className="composer-pdf-range-label">第</span>
                            <input
                              type="number"
                              min={1}
                              max={totalPdfPages}
                              aria-label="起始页"
                              className="composer-pdf-range-input"
                              value={pdfRangeStart}
                              disabled={parsingQuestion || streaming}
                              onChange={(event) => {
                                setPdfRangeStart(event.target.value);
                                setPdfRangeError(null);
                              }}
                            />
                            <span className="composer-pdf-range-label">–</span>
                            <input
                              type="number"
                              min={1}
                              max={totalPdfPages}
                              aria-label="结束页"
                              className="composer-pdf-range-input"
                              value={pdfRangeEnd}
                              disabled={parsingQuestion || streaming}
                              onChange={(event) => {
                                setPdfRangeEnd(event.target.value);
                                setPdfRangeError(null);
                              }}
                            />
                            <span className="composer-pdf-range-label">页 / {totalPdfPages}</span>
                            <button
                              type="button"
                              className="composer-pdf-range-btn"
                              disabled={parsingQuestion || streaming}
                              onClick={() => {
                                const s = Number.parseInt(pdfRangeStart, 10);
                                const e = Number.parseInt(pdfRangeEnd, 10);
                                if (!Number.isInteger(s) || !Number.isInteger(e) || s < 1 || e < s || s > totalPdfPages) {
                                  setPdfRangeError("页码范围无效");
                                  return;
                                }
                                if (e - s + 1 > 5) {
                                  setPdfRangeError("单次最多 5 页");
                                  return;
                                }
                                setPdfRangeError(null);
                                void onReparseQuestionPdf?.(s, Math.min(totalPdfPages, e));
                              }}
                            >
                              重新解析
                            </button>
                            {pdfRangeError && (
                              <span className="composer-pdf-range-error">{pdfRangeError}</span>
                            )}
                          </div>
                        )}
                      </div>
                      {onRemoveQuestionAttachment && (
                        <button
                          type="button"
                          className="composer-pill-remove"
                          aria-label="移除题目附件"
                          onClick={onRemoveQuestionAttachment}
                        >
                          <XIcon size={11} />
                        </button>
                      )}
                    </div>
                  );
                })()}
              </div>
            )}

            <textarea
              ref={textareaRef}
              value={draft}
              onChange={(event) => onDraftChange(event.target.value)}
              onPaste={(event) => {
                if (!onUploadQuestion || streaming || parsingQuestion) return;
                const images = extractQuestionFilesFromTransfer(event.clipboardData, {
                  imagesOnly: true,
                });
                if (images.length > 0) {
                  event.preventDefault();
                  void onUploadQuestion(images[0]!);
                }
              }}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  if (!streaming && draft.trim()) onSend();
                }
              }}
              placeholder={
                isCoach
                  ? "输入你的思路、答案或 Ctrl+V 贴入题目截图，教练将逐轮引导…（Enter 发送）"
                  : isSolve
                    ? "输入题目条件或作业题（支持 Ctrl+V 粘贴截图），将先核对课件依据再分步解答…（Enter 发送）"
                    : "基于课程资料提问，支持 Ctrl+V 粘贴题目截图…（Enter 发送，Shift+Enter 换行）"
              }
              rows={2}
              aria-label="输入问题"
            />
            <div className="composer-actions">
              <div className="composer-meta">
                {(onChatModeChange || onSolveModeChange) && (
                  <div className="mode-segmented" role="radiogroup" aria-label="交互模式">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={activeMode === "chat"}
                      className={`mode-segment-btn${activeMode === "chat" ? " active" : ""}`}
                      disabled={streaming}
                      title="查阅模式：基于课件或笔记原文检索并附页码引用"
                      onClick={() => handleSelectMode("chat")}
                    >
                      <SearchIcon size={12} />
                      <span>查阅</span>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={activeMode === "solve"}
                      className={`mode-segment-btn mode-segment-solve${activeMode === "solve" ? " active" : ""}`}
                      disabled={streaming}
                      title="解题模式：按「题目条件 → 课件依据核对 → 分步解答」作答"
                      onClick={() => handleSelectMode("solve")}
                    >
                      <CompassIcon size={12} />
                      <span>解题</span>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={activeMode === "coach"}
                      className={`mode-segment-btn mode-segment-coach${activeMode === "coach" ? " active" : ""}`}
                      disabled={streaming}
                      title="教练模式：隐藏参考答案，通过单问题追问引导独立作答"
                      onClick={() => handleSelectMode("coach")}
                    >
                      <TargetIcon size={12} />
                      <span>教练</span>
                    </button>
                  </div>
                )}
                {onUploadQuestion && (
                  <label
                    className={`question-upload-btn${streaming || parsingQuestion ? " disabled" : ""}`}
                    title="上传或 Ctrl+V 粘贴题目截图 / PDF，自动 OCR 解析回填"
                  >
                    <ImageIcon size={12} />
                    <span>
                      {parsingQuestion
                        ? "解析题目中…"
                        : isSolve
                          ? "上传题目（PDF/截图）"
                          : "贴图/题干"}
                    </span>
                    <input
                      type="file"
                      accept=".pdf,.png,.jpg,.jpeg,.webp"
                      disabled={streaming || parsingQuestion}
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        event.target.value = "";
                        if (file) void onUploadQuestion(file);
                      }}
                    />
                  </label>
                )}
                {onThinkingRoleChange && (
                  <div className="thinking-segmented" role="radiogroup" aria-label="思考深度">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={thinkingRole === "fast"}
                      className={`thinking-btn${thinkingRole === "fast" ? " active" : ""}`}
                      disabled={streaming}
                      title="快速响应（Fast）：关闭冗长思考链，首字更快"
                      onClick={() => onThinkingRoleChange("fast")}
                    >
                      <ZapIcon size={11} />
                      <span>快速</span>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={thinkingRole === "smart"}
                      className={`thinking-btn thinking-btn-smart${thinkingRole === "smart" ? " active" : ""}`}
                      disabled={streaming}
                      title="深度思考（Smart）：开启深度推理，适合复杂推导与难题"
                      onClick={() => onThinkingRoleChange("smart")}
                    >
                      <BrainIcon size={11} />
                      <span>深度思考</span>
                    </button>
                  </div>
                )}
                {onStrictModeChange && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={strictMode}
                    className={`policy-pill${strictMode ? " active" : ""}`}
                    disabled={streaming}
                    title="开启后仅依据课件作答，课件未覆盖时拒答"
                    onClick={() => onStrictModeChange(!strictMode)}
                  >
                    <ShieldCheckIcon size={12} />
                    <span>严格模式</span>
                  </button>
                )}
                {onProcedureChange && availableProcedures.length > 0 && (
                  <label
                    className={`procedure-pill${activeProcedureId && activeProcedureId !== "none" ? " active" : ""}`}
                    title="按需选用本会话的教学流程（ADR-030）"
                  >
                    <select
                      className="procedure-select"
                      aria-label="选择教学流程"
                      disabled={streaming}
                      value={activeProcedureId ?? ""}
                      onChange={(event) => {
                        const val = event.target.value;
                        onProcedureChange(val === "" ? null : val);
                      }}
                    >
                      <option value="">无流程</option>
                      {course?.defaultProcedureId && (
                        <option value="none">关闭默认流程</option>
                      )}
                      {availableProcedures.map((proc) => (
                        <option key={proc.id} value={proc.id}>
                          {proc.title ?? proc.id} (v{proc.version})
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
              {streaming ? (
                <button
                  type="button"
                  className="secondary-button composer-submit-btn"
                  onClick={onStop}
                >
                  <StopCircleIcon size={13} />
                  <span>停止</span>
                </button>
              ) : (
                <button
                  type="submit"
                  className="primary-button composer-submit-btn"
                  disabled={!draft.trim()}
                >
                  <SendIcon size={13} />
                  <span>发送</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </form>
    </section>
  );
}
