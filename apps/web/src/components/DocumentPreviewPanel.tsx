import { useEffect, useMemo, useRef, useState } from "react";

import {
  locateQuoteInRuns,
  locateQuoteRanges,
  type ChunkHit,
  type Concept,
  type Document,
  type DocumentKind,
  type DocumentSummariesResponse,
  type DocumentSummaryNode,
  type RunHighlightRange,
} from "@study-agent/shared";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";

import {
  ApiError,
  documentFileUrl,
  fetchDocument,
  fetchDocumentPage,
  fetchDocumentSummaries,
} from "../api/client";
import { loadPdfJs, type PdfDocumentCache } from "../api/pdf-cache";
import type { PreviewTarget, TranscriptPreviewExcerpt } from "../types";
import { formatTimeRangeLabel, formatTimestampSec, type GroupedCitation } from "./ChatPanel";
import {
  ArrowUpRightIcon,
  FileTextIcon,
  ListTreeIcon,
  MessageSquareIcon,
  SparklesIcon,
  TargetIcon,
} from "./Icons";
import { MarkdownContent } from "./MarkdownContent";

const MIN_SCALE = 0.6;
const MAX_SCALE = 2.2;
const SCALE_STEP = 0.2;

export type HighlightStatus = "idle" | "locating" | "found" | "not-found";

export type SectionMasteryStatus = "empty" | "unseen" | "learning" | "mastered";

export interface SectionMasterySummary {
  total: number;
  masteredCount: number;
  learningCount: number;
  unseenCount: number;
  status: SectionMasteryStatus;
  label: string | null;
}

export interface TranscriptPreviewSection {
  id: string;
  index: number;
  timeLabel?: string;
  timeStartSec?: number;
  heading: string;
  text: string;
}

export interface PreviewSelectionState {
  text: string;
  top: number;
  left: number;
}

function describePreviewError(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return "加载原文失败，请重试。";
}

function isAbortLike(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof Error && error.name === "RenderingCancelledException") return true;
  return false;
}

/**
 * 将左栏任意文档直接解析为右侧原文预览目标（P1.5 Stage 4 / ADR-027）。
 */
export function resolvePreviewTargetFromDocument(
  doc: Document,
  requestId: number,
  options?: { page?: number; openOutline?: boolean },
): PreviewTarget {
  return {
    documentId: doc.id,
    documentTitle: doc.title,
    page: Math.max(1, options?.page ?? 1),
    quotes: [],
    kind: doc.kind,
    ...(options?.openOutline ? { openOutline: true } : {}),
    requestId,
  };
}

/**
 * 按 W1 摘要小节的页码区间、chunkIds 与 sourceSummaryId 聚合当前课程原子概念掌握度（P1.5 Stage 4 / ADR-027）。
 */
export function aggregateSectionMastery(
  section: DocumentSummaryNode,
  concepts: readonly Concept[],
): SectionMasterySummary {
  if (concepts.length === 0) {
    return {
      total: 0,
      masteredCount: 0,
      learningCount: 0,
      unseenCount: 0,
      status: "empty",
      label: null,
    };
  }
  const sectionChunkSet = new Set(section.chunkIds);
  const matched = concepts.filter((concept) => {
    if (concept.sourceSummaryId && concept.sourceSummaryId === section.id) return true;
    if (concept.documentId && concept.documentId !== section.documentId) return false;
    if (
      sectionChunkSet.size > 0 &&
      concept.chunkIds.some((chunkId) => sectionChunkSet.has(chunkId))
    ) {
      return true;
    }
    if (concept.documentId === section.documentId && concept.pageStart != null) {
      const cStart = concept.pageStart;
      const cEnd = concept.pageEnd ?? concept.pageStart;
      return cStart <= section.pageEnd && cEnd >= section.pageStart;
    }
    return false;
  });

  if (matched.length === 0) {
    return {
      total: 0,
      masteredCount: 0,
      learningCount: 0,
      unseenCount: 0,
      status: "empty",
      label: null,
    };
  }

  let masteredCount = 0;
  let learningCount = 0;
  let unseenCount = 0;
  for (const concept of matched) {
    if (concept.masteryLevel === "mastered") masteredCount += 1;
    else if (concept.masteryLevel === "unseen") unseenCount += 1;
    else learningCount += 1;
  }

  const total = matched.length;
  if (masteredCount === total) {
    return { total, masteredCount, learningCount, unseenCount, status: "mastered", label: "已掌握" };
  }
  if (masteredCount > 0 || learningCount > 0) {
    return { total, masteredCount, learningCount, unseenCount, status: "learning", label: "学习中" };
  }
  return { total, masteredCount, learningCount, unseenCount, status: "unseen", label: "未学" };
}

function parseTimestampSec(raw: string): number | null {
  const cleaned = raw.trim().replace(/[.,]\d+$/u, "");
  const parts = cleaned.split(":").map((part) => Number(part));
  if (parts.some((n) => !Number.isInteger(n) || n < 0)) return null;
  if (parts.length === 2) {
    const [m, s] = parts as [number, number];
    return s < 60 ? m * 60 + s : null;
  }
  if (parts.length === 3) {
    const [h, m, s] = parts as [number, number, number];
    return m < 60 && s < 60 ? h * 3600 + m * 60 + s : null;
  }
  return null;
}

const PREVIEW_SRT_ARROW =
  /^\s*(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)/u;
const PREVIEW_BRACKET_TS =
  /^\s*[[(（]\s*(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s*[\])）]\s*(.*)$/u;
const PREVIEW_SPEAKER_TS =
  /^\s*([^:：，。！？,.!?]{1,24}?)\s+(\d{1,2}:\d{2}(?::\d{2})?)(?:\s*[:：]?\s*(.*))?$/u;
const PREVIEW_BARE_TS = /^\s*(\d{1,2}:\d{2}(?::\d{2})?)\s+(.+)$/u;

function summarizeSectionHeading(text: string, fallback: string): string {
  const singleLine = text.replace(/\s+/gu, " ").trim();
  if (!singleLine) return fallback;
  return singleLine.length > 28 ? `${singleLine.slice(0, 28)}…` : singleLine;
}

/**
 * 将长课堂实录文本按时间戳或自然段落切分为可跳转分节视图（I-40 / ADR-027）。
 */
export function parseTranscriptPreviewSections(rawText: string): TranscriptPreviewSection[] {
  const normalized = rawText.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n").trim();
  if (!normalized) return [];

  const lines = normalized.split("\n");
  const timedItems: { sec: number; text: string }[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (!line || line === "WEBVTT" || line.startsWith("WEBVTT ")) continue;

    const srt = line.match(PREVIEW_SRT_ARROW);
    if (srt) {
      const sec = parseTimestampSec(srt[1]!);
      if (sec !== null) {
        const body: string[] = [];
        while (i + 1 < lines.length) {
          const next = lines[i + 1]!.trim();
          if (!next || PREVIEW_SRT_ARROW.test(next)) break;
          if (/^\d+$/u.test(next) && i + 2 < lines.length && PREVIEW_SRT_ARROW.test(lines[i + 2]!.trim())) {
            break;
          }
          body.push(next.replace(/<\/?[^>]+>/gu, ""));
          i += 1;
        }
        const joined = body.join(" ").trim();
        if (joined) timedItems.push({ sec, text: joined });
        continue;
      }
    }

    const bracket = line.match(PREVIEW_BRACKET_TS);
    if (bracket) {
      const sec = parseTimestampSec(bracket[1]!);
      if (sec !== null) {
        timedItems.push({ sec, text: (bracket[2] ?? "").trim() });
        continue;
      }
    }

    const bare = line.match(PREVIEW_BARE_TS);
    if (bare) {
      const sec = parseTimestampSec(bare[1]!);
      if (sec !== null) {
        timedItems.push({ sec, text: (bare[2] ?? "").trim() });
        continue;
      }
    }

    const speaker = line.match(PREVIEW_SPEAKER_TS);
    if (speaker && !/^\d+$/u.test(speaker[1]!.trim())) {
      const sec = parseTimestampSec(speaker[2]!);
      if (sec !== null) {
        const rest = (speaker[3] ?? "").trim();
        timedItems.push({ sec, text: rest ? `${speaker[1]!.trim()}：${rest}` : speaker[1]!.trim() });
        continue;
      }
    }

    if (timedItems.length > 0 && !/^\d+$/u.test(line)) {
      const last = timedItems[timedItems.length - 1]!;
      last.text = last.text ? `${last.text}\n${line}` : line;
    }
  }

  // 若存在至少 2 处单调时间戳，则按时间窗口/字数聚合成可读时间轴分节
  const hasTimed =
    timedItems.length >= 2 &&
    timedItems.every((item, idx) => idx === 0 || item.sec >= timedItems[idx - 1]!.sec);

  if (hasTimed) {
    const sections: TranscriptPreviewSection[] = [];
    let bucketStartSec = timedItems[0]!.sec;
    let bucketLastSec = timedItems[0]!.sec;
    let bucketLines: string[] = [];
    let bucketChars = 0;

    const flush = (): void => {
      const text = bucketLines.join("\n\n").trim();
      if (!text) return;
      const idx = sections.length;
      const timeLabel = formatTimestampSec(bucketStartSec);
      sections.push({
        id: `tr-sec-${idx}`,
        index: idx,
        timeLabel,
        timeStartSec: bucketStartSec,
        heading: summarizeSectionHeading(text, `片段 ${idx + 1}`),
        text,
      });
      bucketLines = [];
      bucketChars = 0;
    };

    for (const item of timedItems) {
      const itemText = item.text.trim();
      if (!itemText) continue;
      if (
        bucketLines.length > 0 &&
        (item.sec - bucketLastSec >= 90 ||
          (bucketChars >= 450 && item.sec - bucketStartSec >= 45) ||
          bucketChars + itemText.length > 800)
      ) {
        flush();
        bucketStartSec = item.sec;
      }
      if (bucketLines.length === 0) bucketStartSec = item.sec;
      bucketLastSec = item.sec;
      bucketLines.push(itemText);
      bucketChars += itemText.length;
    }
    flush();
    if (sections.length > 0) return sections;
  }

  // 无时间戳纯文本：按空行段落聚合成 ~700 字左右的可导航分段
  const rawParagraphs = normalized
    .split(/\n\s*\n+/u)
    .map((p) => p.trim())
    .filter(Boolean);
  const units: string[] = [];
  for (const para of rawParagraphs) {
    if (para.length <= 750) {
      units.push(para);
    } else {
      for (let pos = 0; pos < para.length; pos += 650) {
        units.push(para.slice(pos, pos + 650).trim());
      }
    }
  }

  const sections: TranscriptPreviewSection[] = [];
  let buf: string[] = [];
  let chars = 0;
  const flushPlain = (): void => {
    const text = buf.join("\n\n").trim();
    if (!text) return;
    const idx = sections.length;
    sections.push({
      id: `tr-sec-${idx}`,
      index: idx,
      heading: summarizeSectionHeading(text, `第 ${idx + 1} 段`),
      text,
    });
    buf = [];
    chars = 0;
  };
  for (const unit of units) {
    if (buf.length > 0 && chars + unit.length > 800) {
      flushPlain();
    }
    buf.push(unit);
    chars += unit.length;
  }
  flushPlain();
  return sections;
}

export const MIN_COACH_PAGE_CHARS = 30;

/** 判定当前页有效正文是否过少（如封面/标题/空白页），用于禁用「考我本页」（ADR-031 / I-52）。 */
export function isSparsePageForCoach(charCount: number | null): boolean {
  return charCount !== null && charCount < MIN_COACH_PAGE_CHARS;
}

/** 构造「问本页」预设提示语（P1.5 Stage 4 / ADR-027 / ADR-031）。 */
export function buildAskPagePrompt(
  documentTitle: string,
  page: number,
  kind?: DocumentKind,
): string {
  if (kind === "pdf" || !kind) {
    return `请结合《${documentTitle}》第 ${page} 页的原文内容，讲解这一页的核心概念与要点。`;
  }
  return `请结合《${documentTitle}》的原文内容，梳理核心概念与关键要点。`;
}

/** 构造「考我本页」教练抽查提示语（P1.5 Stage 4 / ADR-027）。 */
export function buildCoachPagePrompt(
  documentTitle: string,
  page: number,
  kind?: DocumentKind,
): string {
  if (kind === "pdf" || !kind) {
    return `请以教练模式针对《${documentTitle}》第 ${page} 页的核心内容考我一道题。`;
  }
  return `请以教练模式针对《${documentTitle}》的核心内容考我一道题。`;
}

/** 构造 W1 章节导览节点级快捷动作提示语（P1.5 Stage 4 / ADR-027）。 */
export function buildSectionActionPrompt(
  documentTitle: string,
  section: Pick<DocumentSummaryNode, "title" | "pageStart" | "pageEnd">,
  action: "guide" | "coach",
): string {
  const pageText =
    section.pageStart === section.pageEnd
      ? `第 ${section.pageStart} 页`
      : `第 ${section.pageStart}–${section.pageEnd} 页`;
  if (action === "coach") {
    return `请以教练模式抽查我对《${documentTitle}》${pageText}「${section.title}」核心考点的掌握情况。`;
  }
  return `请结合《${documentTitle}》${pageText}「${section.title}」的原文内容，系统导读本节核心概念、逻辑结构与关键细节。`;
}

/** 构造预览区划词浮条提示语（P1.5 Stage 4 / ADR-027）。 */
export function buildSelectionPrompt(
  documentTitle: string,
  page: number,
  selectedText: string,
  action: "explain" | "followup",
  kind?: DocumentKind,
): string {
  const clipped = selectedText.replace(/\s+/gu, " ").trim().slice(0, 320);
  const location = kind === "pdf" || !kind ? `《${documentTitle}》第 ${page} 页` : `《${documentTitle}》`;
  if (action === "explain") {
    return `请结合${location}的上下文，详细解释下面这段内容：\n> ${clipped}`;
  }
  return `针对${location}的「${clipped}」，我想追问：`;
}

/**
 * 将 `locateQuoteInRuns` 的命中范围以纯 DOM 节点方式高亮到 PDF 文本层，不使用 innerHTML（Stage 3）。
 */
export function applyPdfTextLayerHighlight(
  textDivs: readonly HTMLElement[],
  quote: string,
): HTMLElement | null {
  const trimmed = quote.trim();
  if (!trimmed || textDivs.length === 0) return null;
  const runs = textDivs.map((div) => div.textContent ?? "");
  const ranges = locateQuoteInRuns(runs, trimmed);
  if (ranges.length === 0) return null;

  const rangesByRun = new Map<number, RunHighlightRange[]>();
  for (const range of ranges) {
    const list = rangesByRun.get(range.runIndex);
    if (list) list.push(range);
    else rangesByRun.set(range.runIndex, [range]);
  }

  let firstMark: HTMLElement | null = null;
  for (const [runIndex, runRanges] of rangesByRun.entries()) {
    const div = textDivs[runIndex];
    if (!div) continue;
    const raw = div.textContent ?? "";
    const fragment = document.createDocumentFragment();
    let last = 0;
    for (const range of runRanges) {
      const start = Math.max(last, Math.min(raw.length, range.start));
      const end = Math.max(start, Math.min(raw.length, range.end));
      if (start > last) {
        fragment.appendChild(document.createTextNode(raw.slice(last, start)));
      }
      if (end > start) {
        const mark = document.createElement("mark");
        mark.className = "pdf-quote-highlight";
        mark.dataset.quoteHit = "true";
        mark.textContent = raw.slice(start, end);
        if (!firstMark) firstMark = mark;
        fragment.appendChild(mark);
      }
      last = end;
    }
    if (last < raw.length) {
      fragment.appendChild(document.createTextNode(raw.slice(last)));
    }
    div.replaceChildren(fragment);
  }
  return firstMark;
}

/**
 * 将分组引用解析为右侧原文预览目标（P1-2.4 / ADR-021 双源联动）：
 * - 课件：直接打开课件对应页并高亮摘句；
 * - 对齐课堂实录：联动打开主 PDF 对应页，同时顶部展示该段讲稿摘录与“查看实录全文”切换入口；
 * - 未对齐/独立课堂实录：直接打开转录稿原文并高亮摘句。
 */
export function resolvePreviewTargetFromCitation(
  group: GroupedCitation,
  documents: readonly Document[] | undefined,
  requestId: number,
): PreviewTarget {
  const quotes = group.quotes.filter((quote) => quote.trim().length > 0);
  if (group.sourceKind === "transcript" && group.alignedDocumentId) {
    const alignedDoc = documents?.find((item) => item.id === group.alignedDocumentId);
    return {
      documentId: group.alignedDocumentId,
      documentTitle: alignedDoc?.title ?? group.alignedDocumentTitle ?? group.documentTitle,
      page: Math.max(1, group.pageStart),
      pageEnd: group.pageEnd,
      quotes: [],
      kind: alignedDoc?.kind ?? "pdf",
      transcriptExcerpt: {
        documentId: group.documentId,
        documentTitle: group.documentTitle,
        ...(group.timeStartSec !== undefined ? { timeStartSec: group.timeStartSec } : {}),
        ...(group.timeEndSec !== undefined ? { timeEndSec: group.timeEndSec } : {}),
        quote: quotes[0] ?? "",
      },
      requestId,
    };
  }

  if (group.sourceKind === "transcript") {
    return {
      documentId: group.documentId,
      documentTitle: group.documentTitle,
      page: 1,
      quotes,
      kind: "transcript",
      requestId,
    };
  }

  const doc = documents?.find((item) => item.id === group.documentId);
  return {
    documentId: group.documentId,
    documentTitle: doc?.title ?? group.documentTitle,
    page: Math.max(1, group.pageStart),
    pageEnd: group.pageEnd,
    quotes,
    ...(doc?.kind ? { kind: doc.kind } : {}),
    requestId,
  };
}

/** 将检索依据卡片（ChunkHit）解析为右侧原文预览目标（支持双源联动）。 */
export function resolvePreviewTargetFromSource(
  hit: ChunkHit,
  documents: readonly Document[] | undefined,
  requestId: number,
): PreviewTarget {
  const snippet = hit.text.replace(/…$/u, "").trim().slice(0, 140).trim();
  const quotes = snippet ? [snippet] : [];
  if (hit.sourceKind === "transcript" && hit.alignedDocumentId) {
    const alignedDoc = documents?.find((item) => item.id === hit.alignedDocumentId);
    return {
      documentId: hit.alignedDocumentId,
      documentTitle: alignedDoc?.title ?? hit.alignedDocumentTitle ?? hit.documentTitle,
      page: Math.max(1, hit.pageStart),
      pageEnd: hit.pageEnd,
      quotes: [],
      kind: alignedDoc?.kind ?? "pdf",
      transcriptExcerpt: {
        documentId: hit.documentId,
        documentTitle: hit.documentTitle,
        ...(hit.timeStartSec !== undefined ? { timeStartSec: hit.timeStartSec } : {}),
        ...(hit.timeEndSec !== undefined ? { timeEndSec: hit.timeEndSec } : {}),
        quote: snippet,
      },
      requestId,
    };
  }

  if (hit.sourceKind === "transcript") {
    return {
      documentId: hit.documentId,
      documentTitle: hit.documentTitle,
      page: 1,
      quotes,
      kind: "transcript",
      requestId,
    };
  }

  const doc = documents?.find((item) => item.id === hit.documentId);
  return {
    documentId: hit.documentId,
    documentTitle: doc?.title ?? hit.documentTitle,
    page: Math.max(1, hit.pageStart),
    pageEnd: hit.pageEnd,
    quotes,
    ...(doc?.kind ? { kind: doc.kind } : {}),
    requestId,
  };
}

export interface DocumentPreviewPanelProps {
  target: PreviewTarget | null;
  documents?: readonly Document[];
  concepts?: readonly Concept[];
  pdfCache: PdfDocumentCache<PDFDocumentProxy>;
  /** 可选：显式控制 PDF 视觉增强按钮可见性（默认 true，未配视觉模型时由服务端返回可读引导）。 */
  visionEnabled?: boolean;
  /** 可选：预置 W1 摘要树响应（便于单测与首屏渲染验证）。 */
  initialSummaries?: DocumentSummariesResponse | null;
  onOpenTranscript?: (excerpt: TranscriptPreviewExcerpt) => void;
  onAskPage?: (payload: {
    documentId: string;
    documentTitle: string;
    page: number;
    kind?: DocumentKind;
    mode: "chat" | "coach";
  }) => void;
  onAskSelection?: (payload: {
    documentId: string;
    documentTitle: string;
    page: number;
    kind?: DocumentKind;
    selectedText: string;
    action: "explain" | "followup";
  }) => void;
  onAskSection?: (payload: {
    documentId: string;
    documentTitle: string;
    section: DocumentSummaryNode;
    action: "guide" | "coach";
  }) => void;
  onEnhanceVisionPage?: (documentId: string, page: number) => Promise<void>;
}

/**
 * 原文预览与主动看课面板（Stage 3 + P1.5 Stage 4）：
 * - PDF：本地 pdfjs-dist worker 渲染 canvas + TextLayer，用共享归一化规则定位并高亮摘句；
 * - W1 章节掌握度路径导览（Mastery Path）：聚合课程概念状态（未学/学习中/已掌握），支持跳页与节点级「导读本节 / 考我本节」；
 * - 长实录分段视图：按时间戳或自然段落生成时间轴导航与分段展示；
 * - `Preview → Chat` 反向提问：工具栏「问本页」「考我本页」「视觉增强本页」与文本划选浮条。
 */
export function DocumentPreviewPanel({
  target,
  documents,
  concepts = [],
  pdfCache,
  visionEnabled = true,
  initialSummaries = null,
  onOpenTranscript,
  onAskPage,
  onAskSelection,
  onAskSection,
  onEnhanceVisionPage,
}: DocumentPreviewPanelProps) {
  const [currentPage, setCurrentPage] = useState<number>(target?.page ?? 1);
  const [pageInput, setPageInput] = useState<string>(String(target?.page ?? 1));
  const [totalPages, setTotalPages] = useState<number | null>(null);
  const [scale, setScale] = useState<number>(1);
  const [activeQuoteIndex, setActiveQuoteIndex] = useState<number>(0);
  const [resolvedKind, setResolvedKind] = useState<DocumentKind | null>(target?.kind ?? null);
  const [resolvedTitle, setResolvedTitle] = useState<string>(target?.documentTitle ?? "");
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [highlightStatus, setHighlightStatus] = useState<HighlightStatus>("idle");
  const [pageText, setPageText] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState<number>(0);
  const [outlineOpen, setOutlineOpen] = useState<boolean>(Boolean(target?.openOutline));
  const [summaries, setSummaries] = useState<DocumentSummariesResponse | null>(initialSummaries);
  const [loadingSummaries, setLoadingSummaries] = useState<boolean>(false);
  const [summariesError, setSummariesError] = useState<string | null>(null);
  const [expandedSectionId, setExpandedSectionId] = useState<string | null>(null);
  const [enhancingVision, setEnhancingVision] = useState<boolean>(false);
  const [selectionPopover, setSelectionPopover] = useState<PreviewSelectionState | null>(null);
  const [activeTranscriptSectionId, setActiveTranscriptSectionId] = useState<string | null>(null);
  const [currentPageTextChars, setCurrentPageTextChars] = useState<number | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const markdownContainerRef = useRef<HTMLDivElement>(null);

  const knownDocument = useMemo(
    () => (target ? documents?.find((doc) => doc.id === target.documentId) ?? null : null),
    [documents, target],
  );

  // 每次切换目标引用时重置页码、摘句索引与错误状态
  useEffect(() => {
    if (!target) {
      setResolvedKind(null);
      setResolvedTitle("");
      setTotalPages(null);
      setPageText(null);
      setError(null);
      setHighlightStatus("idle");
      setOutlineOpen(false);
      setSelectionPopover(null);
      return;
    }
    setCurrentPage(target.page);
    setPageInput(String(target.page));
    setActiveQuoteIndex(0);
    setError(null);
    setPageText(null);
    setHighlightStatus("idle");
    setSelectionPopover(null);
    setCurrentPageTextChars(null);
    setResolvedTitle(knownDocument?.title ?? target.documentTitle);
    setResolvedKind(target.kind ?? knownDocument?.kind ?? null);
    setTotalPages(knownDocument?.pageCount ?? null);
    if (target.openOutline) {
      setOutlineOpen(true);
    }
  }, [target, knownDocument?.kind, knownDocument?.pageCount, knownDocument?.title]);

  // 切换文档时按需刷新 W1 摘要树缓存
  useEffect(() => {
    if (!target) {
      setSummaries(initialSummaries);
      setSummariesError(null);
      return;
    }
    if (initialSummaries && initialSummaries.documentId === target.documentId) {
      setSummaries(initialSummaries);
      return;
    }
    setSummaries((prev) => (prev && prev.documentId === target.documentId ? prev : null));
    setSummariesError(null);
  }, [target, initialSummaries]);

  useEffect(() => {
    if (!target || !outlineOpen) return;
    if (summaries && summaries.documentId === target.documentId) return;
    const controller = new AbortController();
    setLoadingSummaries(true);
    setSummariesError(null);
    fetchDocumentSummaries(target.documentId, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setSummaries(res);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setSummariesError(describePreviewError(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingSummaries(false);
      });
    return () => controller.abort();
  }, [target, outlineOpen, summaries]);

  const activeQuote = target?.quotes[activeQuoteIndex] ?? target?.quotes[0] ?? "";

  // 若目标未携带 kind（如历史消息引用对应已删除或未在当前缓存中的文档），先查元信息
  useEffect(() => {
    if (!target) return;
    if (resolvedKind !== null) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setHighlightStatus("idle");
    fetchDocument(target.documentId, controller.signal)
      .then((doc) => {
        if (controller.signal.aborted) return;
        setResolvedKind(doc.kind);
        setResolvedTitle(doc.title);
        setTotalPages(doc.pageCount);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setLoading(false);
        setHighlightStatus("idle");
        setError(describePreviewError(err));
      });
    return () => controller.abort();
  }, [target, resolvedKind, retryNonce]);

  // PDF 渲染 + 文本层叠加 + 摘句高亮（同文档复用 PDFDocumentProxy，不重复下载）
  useEffect(() => {
    if (!target || resolvedKind !== "pdf") return;
    let cancelled = false;
    let activeRenderTask: RenderTask | null = null;
    let activeTextLayer: { cancel(): void } | null = null;
    let activePage: { cleanup?: () => void } | null = null;

    setLoading(true);
    setError(null);
    setSelectionPopover(null);
    setHighlightStatus(activeQuote ? "locating" : "idle");

    void (async () => {
      try {
        const [pdfjs, pdfDoc] = await Promise.all([
          loadPdfJs(),
          pdfCache.get(target.documentId),
        ]);
        if (cancelled) return;

        const pageCount = pdfDoc.numPages;
        setTotalPages(pageCount);
        const safePage = Math.max(1, Math.min(pageCount, currentPage));
        if (safePage !== currentPage) {
          setCurrentPage(safePage);
          setPageInput(String(safePage));
        }

        const page = await pdfDoc.getPage(safePage);
        if (cancelled) {
          page.cleanup();
          return;
        }
        activePage = page;

        const canvas = canvasRef.current;
        const textLayerEl = textLayerRef.current;
        if (!canvas || !textLayerEl) return;

        const baseViewport = page.getViewport({ scale: 1 });
        const stageWidth = stageRef.current?.clientWidth ?? 0;
        const fitScale =
          stageWidth > 180
            ? Math.min(1.6, Math.max(0.5, (stageWidth - 24) / baseViewport.width))
            : 1;
        const effectiveScale = Math.max(0.35, fitScale * scale);
        const viewport = page.getViewport({ scale: effectiveScale });
        const dpr = Math.min(window.devicePixelRatio || 1, 2);

        canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
        canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;

        activeRenderTask = page.render({
          canvas,
          viewport,
          ...(dpr !== 1 ? { transform: [dpr, 0, 0, dpr, 0, 0] } : {}),
        });
        await activeRenderTask.promise;
        if (cancelled) return;

        textLayerEl.replaceChildren();
        textLayerEl.style.width = `${viewport.width}px`;
        textLayerEl.style.height = `${viewport.height}px`;
        textLayerEl.style.setProperty("--total-scale-factor", String(viewport.scale));

        const textContent = await page.getTextContent();
        if (cancelled) return;
        let nonWsChars = 0;
        for (const item of textContent.items) {
          if (typeof (item as { str?: unknown }).str === "string") {
            nonWsChars += (item as { str: string }).str.replace(/\s+/gu, "").length;
          }
        }
        setCurrentPageTextChars(nonWsChars);

        const textLayer = new pdfjs.TextLayer({
          textContentSource: textContent,
          container: textLayerEl,
          viewport,
        });
        activeTextLayer = textLayer;
        await textLayer.render();
        if (cancelled) return;

        if (activeQuote.trim().length > 0) {
          const firstMark = applyPdfTextLayerHighlight(textLayer.textDivs, activeQuote);
          if (firstMark) {
            setHighlightStatus("found");
            firstMark.scrollIntoView?.({ block: "center", behavior: "smooth" });
          } else {
            setHighlightStatus("not-found");
          }
        } else {
          setHighlightStatus("idle");
        }
        setLoading(false);
      } catch (err: unknown) {
        if (cancelled || isAbortLike(err)) return;
        setLoading(false);
        setHighlightStatus("idle");
        setError(describePreviewError(err));
      }
    })();

    return () => {
      cancelled = true;
      activeRenderTask?.cancel();
      activeTextLayer?.cancel();
      activePage?.cleanup?.();
    };
  }, [target, resolvedKind, currentPage, scale, activeQuote, pdfCache, retryNonce]);

  // Markdown / 纯文本 / 课堂实录页面拉取与高亮定位
  useEffect(() => {
    if (
      !target ||
      (resolvedKind !== "markdown" && resolvedKind !== "text" && resolvedKind !== "transcript")
    ) {
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setSelectionPopover(null);
    setHighlightStatus(activeQuote ? "locating" : "idle");

    fetchDocumentPage(target.documentId, currentPage, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setPageText(res.text);
        setLoading(false);
        if (activeQuote.trim().length > 0) {
          const matched = locateQuoteRanges(res.text, activeQuote).length > 0;
          setHighlightStatus(matched ? "found" : "not-found");
        } else {
          setHighlightStatus("idle");
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setLoading(false);
        setHighlightStatus("idle");
        setError(describePreviewError(err));
      });

    return () => controller.abort();
  }, [target, resolvedKind, currentPage, activeQuote, retryNonce]);

  // Markdown / 实录高亮渲染完成后自动滚动到首个命中摘句
  useEffect(() => {
    if (!pageText || highlightStatus !== "found") return;
    const mark = markdownContainerRef.current?.querySelector<HTMLElement>(
      '[data-quote-hit="true"]',
    );
    mark?.scrollIntoView?.({ block: "center", behavior: "smooth" });
  }, [pageText, highlightStatus, activeQuote]);

  const transcriptSections = useMemo(
    () =>
      resolvedKind === "transcript" && pageText !== null
        ? parseTranscriptPreviewSections(pageText)
        : [],
    [resolvedKind, pageText],
  );

  if (!target) {
    return (
      <div className="preview-empty">
        <div className="empty-state-icon empty-state-icon-sm" aria-hidden="true">
          <FileTextIcon size={18} />
        </div>
        <p className="muted">
          点击左侧资料，或点击回答中的引用标签或「检索依据」卡片，即可在此阅读原文、高亮摘句并反向提问。
        </p>
      </div>
    );
  }

  const displayTitle = resolvedTitle || target.documentTitle;
  const fileUrl = documentFileUrl(target.documentId, currentPage);
  const canPrev = currentPage > 1;
  const canNext = totalPages !== null ? currentPage < totalPages : false;
  const isPdf = resolvedKind === "pdf";
  const hasReadyOutline =
    knownDocument?.summaryStatus === "ready" ||
    Boolean(
      summaries &&
        summaries.documentId === target.documentId &&
        (summaries.sections.length > 0 || summaries.documentOverview !== null),
    );
  const isPageVisionEnhanced = Boolean(knownDocument?.visionPages?.includes(currentPage));

  const commitPageInput = (): void => {
    const parsed = Number.parseInt(pageInput.trim(), 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setPageInput(String(currentPage));
      return;
    }
    const clamped = totalPages !== null ? Math.min(totalPages, parsed) : parsed;
    setCurrentPage(clamped);
    setPageInput(String(clamped));
  };

  const jumpToPage = (page: number): void => {
    const safe = Math.max(1, totalPages !== null ? Math.min(totalPages, page) : page);
    setCurrentPage(safe);
    setPageInput(String(safe));
  };

  const handleRetry = (): void => {
    pdfCache.evict(target.documentId);
    setError(null);
    if (resolvedKind === null) {
      setResolvedKind(target.kind ?? knownDocument?.kind ?? null);
    }
    setRetryNonce((n) => n + 1);
  };

  const handleVisionEnhance = async (): Promise<void> => {
    if (!onEnhanceVisionPage || enhancingVision) return;
    setEnhancingVision(true);
    try {
      await onEnhanceVisionPage(target.documentId, currentPage);
    } finally {
      setEnhancingVision(false);
    }
  };

  const captureStageSelection = (): void => {
    if (!onAskSelection || typeof window === "undefined") return;
    const stage = stageRef.current;
    if (!stage) return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) {
      setSelectionPopover(null);
      return;
    }
    const text = selection.toString().replace(/\s+/gu, " ").trim();
    if (text.length < 2) {
      setSelectionPopover(null);
      return;
    }
    const anchorNode = selection.anchorNode;
    if (anchorNode && !stage.contains(anchorNode)) {
      setSelectionPopover(null);
      return;
    }
    try {
      const range = selection.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      const stageRect = stage.getBoundingClientRect();
      const top = Math.max(
        8,
        rect.top - stageRect.top + stage.scrollTop - 42,
      );
      const left = Math.max(
        12,
        Math.min(stageRect.width - 210, rect.left - stageRect.left + rect.width / 2 - 90),
      );
      setSelectionPopover({ text, top, left });
    } catch {
      setSelectionPopover(null);
    }
  };

  const triggerSelectionAction = (action: "explain" | "followup"): void => {
    if (!onAskSelection || !selectionPopover) return;
    onAskSelection({
      documentId: target.documentId,
      documentTitle: displayTitle,
      page: currentPage,
      ...(resolvedKind ? { kind: resolvedKind } : {}),
      selectedText: selectionPopover.text,
      action,
    });
    setSelectionPopover(null);
    if (typeof window !== "undefined") {
      window.getSelection()?.removeAllRanges();
    }
  };

  return (
    <div className="preview-panel">
      <div className="preview-header">
        <div className="preview-title-row">
          <strong className="preview-title" title={displayTitle}>
            {displayTitle}
          </strong>
          {resolvedKind && (
            <span className="preview-kind-badge">
              {resolvedKind === "transcript" ? "课堂实录" : resolvedKind.toUpperCase()}
            </span>
          )}
        </div>
        <div className="preview-header-actions">
          {hasReadyOutline && (
            <button
              type="button"
              className={`preview-outline-toggle${outlineOpen ? " active" : ""}`}
              aria-expanded={outlineOpen}
              onClick={() => setOutlineOpen((open) => !open)}
              title="展开 W1 章节脉络与掌握度路径导览"
            >
              <ListTreeIcon size={12} />
              <span>章节导览</span>
            </button>
          )}
          <a
            className="preview-fallback-link"
            href={fileUrl}
            target="_blank"
            rel="noreferrer"
          >
            <span>新窗口打开原文件</span>
            <ArrowUpRightIcon size={12} />
          </a>
        </div>
      </div>

      {outlineOpen && (
        <div className="outline-drawer" role="region" aria-label="W1 章节掌握度路径导览">
          <div className="outline-drawer-head">
            <span className="outline-drawer-title">章节脉络与掌握度路径</span>
            <button
              type="button"
              className="text-button subtle"
              onClick={() => setOutlineOpen(false)}
            >
              收起
            </button>
          </div>
          {loadingSummaries ? (
            <p className="muted outline-drawer-status">正在加载章节概览…</p>
          ) : summariesError ? (
            <p className="document-error">{summariesError}</p>
          ) : summaries && (summaries.documentOverview || summaries.sections.length > 0) ? (
            <div className="outline-drawer-body">
              {summaries.documentOverview && (
                <div className="outline-overview-box">
                  <span className="outline-overview-label">整章概览</span>
                  <div className="outline-overview-text">
                    <MarkdownContent content={summaries.documentOverview.text} />
                  </div>
                </div>
              )}
              {summaries.sections.length > 0 && (
                <ol className="outline-section-list">
                  {summaries.sections.map((section) => {
                    const mastery = aggregateSectionMastery(section, concepts);
                    const expanded = expandedSectionId === section.id;
                    const pageLabel =
                      section.pageStart === section.pageEnd
                        ? `p.${section.pageStart}`
                        : `p.${section.pageStart}–${section.pageEnd}`;
                    const isCurrent =
                      isPdf &&
                      currentPage >= section.pageStart &&
                      currentPage <= section.pageEnd;
                    return (
                      <li
                        key={section.id}
                        className={`outline-section-item${isCurrent ? " current" : ""}`}
                      >
                        <div className="outline-section-row">
                          <button
                            type="button"
                            className="outline-section-jump"
                            onClick={() => {
                              jumpToPage(section.pageStart);
                              setExpandedSectionId((prev) =>
                                prev === section.id ? null : section.id,
                              );
                            }}
                            title={`跳转到 ${pageLabel} 并查看本节核验要点`}
                          >
                            {mastery.status !== "empty" && (
                              <span
                                className={`mastery-micro-dot mastery-micro-${mastery.status}`}
                                title={`${mastery.label}（已掌握 ${mastery.masteredCount}/${mastery.total}）`}
                                aria-hidden="true"
                              />
                            )}
                            <span className="outline-section-title">{section.title}</span>
                          </button>
                          <div className="outline-section-meta">
                            {mastery.label && (
                              <span
                                className={`mastery-micro-label mastery-micro-label-${mastery.status}`}
                              >
                                {mastery.label}
                                {mastery.total > 1
                                  ? ` ${mastery.masteredCount}/${mastery.total}`
                                  : ""}
                              </span>
                            )}
                            <span className="outline-section-pages">{pageLabel}</span>
                          </div>
                        </div>
                        {expanded && (
                          <div className="outline-section-summary">
                            <MarkdownContent content={section.text} />
                          </div>
                        )}
                        {onAskSection && (
                          <div className="outline-section-actions">
                            <button
                              type="button"
                              className="outline-action-btn"
                              onClick={() =>
                                onAskSection({
                                  documentId: target.documentId,
                                  documentTitle: displayTitle,
                                  section,
                                  action: "guide",
                                })
                              }
                            >
                              导读本节
                            </button>
                            <button
                              type="button"
                              className="outline-action-btn outline-action-coach"
                              onClick={() =>
                                onAskSection({
                                  documentId: target.documentId,
                                  documentTitle: displayTitle,
                                  section,
                                  action: "coach",
                                })
                              }
                            >
                              考我本节
                            </button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>
          ) : (
            <p className="muted outline-drawer-status">该文档暂无已生成的章节概览。</p>
          )}
        </div>
      )}

      {target.transcriptExcerpt && (
        <div className="preview-transcript-bar" role="region" aria-label="课堂实录摘录">
          <div className="preview-transcript-head">
            <span className="citation-source-badge">课堂实录摘录</span>
            <span className="preview-transcript-doc" title={target.transcriptExcerpt.documentTitle}>
              {target.transcriptExcerpt.documentTitle}
            </span>
            {formatTimeRangeLabel(
              target.transcriptExcerpt.timeStartSec,
              target.transcriptExcerpt.timeEndSec,
            ) && (
              <span className="citation-time">
                {formatTimeRangeLabel(
                  target.transcriptExcerpt.timeStartSec,
                  target.transcriptExcerpt.timeEndSec,
                )}
              </span>
            )}
            {onOpenTranscript && (
              <button
                type="button"
                className="text-button preview-transcript-btn"
                onClick={() => onOpenTranscript(target.transcriptExcerpt!)}
              >
                查看实录全文
              </button>
            )}
          </div>
          {target.transcriptExcerpt.quote && (
            <p className="preview-quote-text">“{target.transcriptExcerpt.quote}”</p>
          )}
        </div>
      )}

      {activeQuote.trim().length > 0 && (
        <div className="preview-quote-bar" role="region" aria-label="本次引用摘句">
          <div className="preview-quote-head">
            <span className="preview-quote-label">引用摘句</span>
            {highlightStatus === "found" && (
              <span className="preview-hl-badge preview-hl-found">已高亮定位</span>
            )}
            {highlightStatus === "not-found" && (
              <span className="preview-hl-badge preview-hl-miss">
                未能精确定位摘句，已跳转到对应页
              </span>
            )}
            {highlightStatus === "locating" && (
              <span className="preview-hl-badge preview-hl-loading">定位中…</span>
            )}
            {currentPage !== target.page && (
              <button
                type="button"
                className="text-button"
                onClick={() => jumpToPage(target.page)}
              >
                回到第 {target.page} 页
              </button>
            )}
          </div>
          <p className="preview-quote-text">“{activeQuote}”</p>
          {target.quotes.length > 1 && (
            <div className="preview-quote-switcher">
              {target.quotes.map((_, idx) => (
                <button
                  key={idx}
                  type="button"
                  className={`preview-quote-dot${idx === activeQuoteIndex ? " active" : ""}`}
                  onClick={() => setActiveQuoteIndex(idx)}
                >
                  摘句 {idx + 1}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {isPdf ? (
        <div className="preview-toolbar" aria-label="PDF 预览工具栏">
          <div className="preview-toolbar-row">
            <div className="preview-nav">
              <button
                type="button"
                className="secondary-button preview-tool-btn"
                disabled={!canPrev || loading}
                onClick={() => jumpToPage(currentPage - 1)}
              >
                上一页
              </button>
              <form
                className="preview-page-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  commitPageInput();
                }}
              >
                <input
                  type="text"
                  inputMode="numeric"
                  className="preview-page-input"
                  aria-label="页码"
                  value={pageInput}
                  onChange={(event) => setPageInput(event.target.value)}
                  onBlur={commitPageInput}
                />
                <span className="muted">/ {totalPages ?? "—"}</span>
              </form>
              <button
                type="button"
                className="secondary-button preview-tool-btn"
                disabled={!canNext || loading}
                onClick={() => jumpToPage(currentPage + 1)}
              >
                下一页
              </button>
            </div>
            <div className="preview-zoom">
              <button
                type="button"
                className="secondary-button preview-tool-btn"
                aria-label="缩小"
                disabled={scale <= MIN_SCALE}
                onClick={() =>
                  setScale((prev) => Math.max(MIN_SCALE, Math.round((prev - SCALE_STEP) * 10) / 10))
                }
              >
                −
              </button>
              <button
                type="button"
                className="secondary-button preview-tool-btn"
                title="重置为 100%"
                onClick={() => setScale(1)}
              >
                {Math.round(scale * 100)}%
              </button>
              <button
                type="button"
                className="secondary-button preview-tool-btn"
                aria-label="放大"
                disabled={scale >= MAX_SCALE}
                onClick={() =>
                  setScale((prev) => Math.min(MAX_SCALE, Math.round((prev + SCALE_STEP) * 10) / 10))
                }
              >
                +
              </button>
            </div>
          </div>
          {(onAskPage || (visionEnabled && onEnhanceVisionPage)) && (
            <div className="preview-context-actions" aria-label="本页快捷操作">
              {onAskPage && (
                <>
                  <button
                    type="button"
                    className="preview-action-pill"
                    onClick={() =>
                      onAskPage({
                        documentId: target.documentId,
                        documentTitle: displayTitle,
                        page: currentPage,
                        kind: "pdf",
                        mode: "chat",
                      })
                    }
                  >
                    <MessageSquareIcon size={12} />
                    <span>问本页（p.{currentPage}）</span>
                  </button>
                  <button
                    type="button"
                    className="preview-action-pill preview-action-coach"
                    disabled={isSparsePageForCoach(currentPageTextChars)}
                    title={
                      isSparsePageForCoach(currentPageTextChars)
                        ? "本页内容过少（可能为封面或标题页），暂不支持考我本页"
                        : "在新教练会话中锚定本页内容出题"
                    }
                    onClick={() =>
                      onAskPage({
                        documentId: target.documentId,
                        documentTitle: displayTitle,
                        page: currentPage,
                        kind: "pdf",
                        mode: "coach",
                      })
                    }
                  >
                    <TargetIcon size={12} />
                    <span>考我本页</span>
                  </button>
                </>
              )}
              {visionEnabled && onEnhanceVisionPage && (
                <button
                  type="button"
                  className={`preview-action-pill${isPageVisionEnhanced ? " active" : ""}`}
                  disabled={enhancingVision}
                  title="配置 llm.vision 时，将本页图表/公式加入视觉增强重建索引"
                  onClick={() => void handleVisionEnhance()}
                >
                  <SparklesIcon size={12} />
                  <span>
                    {enhancingVision
                      ? "提交中…"
                      : isPageVisionEnhanced
                        ? `已视觉增强 p.${currentPage}`
                        : "视觉增强本页图表"}
                  </span>
                </button>
              )}
            </div>
          )}
        </div>
      ) : onAskPage && resolvedKind ? (
        <div className="preview-toolbar preview-toolbar-compact" aria-label="原文快捷操作">
          <div className="preview-context-actions">
            <button
              type="button"
              className="preview-action-pill"
              onClick={() =>
                onAskPage({
                  documentId: target.documentId,
                  documentTitle: displayTitle,
                  page: currentPage,
                  kind: resolvedKind,
                  mode: "chat",
                })
              }
            >
              <MessageSquareIcon size={12} />
              <span>问本资料</span>
            </button>
            <button
              type="button"
              className="preview-action-pill preview-action-coach"
              onClick={() =>
                onAskPage({
                  documentId: target.documentId,
                  documentTitle: displayTitle,
                  page: currentPage,
                  kind: resolvedKind,
                  mode: "coach",
                })
              }
            >
              <TargetIcon size={12} />
              <span>考我本资料</span>
            </button>
          </div>
        </div>
      ) : null}

      <div
        className="preview-stage"
        ref={stageRef}
        onMouseUp={captureStageSelection}
        onKeyUp={captureStageSelection}
      >
        {selectionPopover && onAskSelection && (
          <div
            className="selection-floating-bar"
            role="toolbar"
            aria-label="选中文本操作"
            style={{ top: `${selectionPopover.top}px`, left: `${selectionPopover.left}px` }}
            onMouseDown={(event) => event.preventDefault()}
          >
            <button
              type="button"
              className="selection-action-btn"
              onClick={() => triggerSelectionAction("explain")}
            >
              解释选中内容
            </button>
            <button
              type="button"
              className="selection-action-btn"
              onClick={() => triggerSelectionAction("followup")}
            >
              追问…
            </button>
          </div>
        )}
        {error ? (
          <div className="preview-error" role="alert">
            <p>{error}</p>
            <div className="preview-error-actions">
              <button type="button" className="secondary-button" onClick={handleRetry}>
                重试
              </button>
              <a
                className="preview-fallback-link"
                href={fileUrl}
                target="_blank"
                rel="noreferrer"
              >
                新窗口打开原文件
              </a>
            </div>
          </div>
        ) : isPdf ? (
          <div className="pdf-canvas-wrap">
            {loading && <div className="preview-loading-overlay">正在渲染第 {currentPage} 页…</div>}
            <div className="pdf-page-surface">
              <canvas ref={canvasRef} className="pdf-canvas" />
              <div ref={textLayerRef} className="textLayer" />
            </div>
          </div>
        ) : resolvedKind === "transcript" ? (
          <div className="preview-markdown-body preview-transcript-body" ref={markdownContainerRef}>
            {loading ? (
              <p className="muted">正在加载课堂实录…</p>
            ) : pageText !== null ? (
              transcriptSections.length > 1 ? (
                <div className="transcript-segmented-view">
                  <nav className="transcript-timeline-nav" aria-label="课堂实录时间轴分段">
                    {transcriptSections.map((section) => (
                      <button
                        key={section.id}
                        type="button"
                        className={`transcript-timeline-chip${
                          activeTranscriptSectionId === section.id ? " active" : ""
                        }`}
                        title={section.heading}
                        onClick={() => {
                          setActiveTranscriptSectionId(section.id);
                          const node = markdownContainerRef.current?.querySelector<HTMLElement>(
                            `[data-transcript-section="${section.id}"]`,
                          );
                          node?.scrollIntoView?.({ block: "start", behavior: "smooth" });
                        }}
                      >
                        {section.timeLabel ?? `第 ${section.index + 1} 段`}
                      </button>
                    ))}
                  </nav>
                  <div className="transcript-section-list">
                    {transcriptSections.map((section) => (
                      <section
                        key={section.id}
                        data-transcript-section={section.id}
                        className="transcript-section-card"
                      >
                        <header className="transcript-section-head">
                          <span className="transcript-section-time">
                            {section.timeLabel ?? `第 ${section.index + 1} 段`}
                          </span>
                          <span className="transcript-section-heading">{section.heading}</span>
                        </header>
                        <MarkdownContent content={section.text} highlightQuote={activeQuote} />
                      </section>
                    ))}
                  </div>
                </div>
              ) : (
                <MarkdownContent content={pageText} highlightQuote={activeQuote} />
              )
            ) : null}
          </div>
        ) : resolvedKind === "markdown" || resolvedKind === "text" ? (
          <div className="preview-markdown-body" ref={markdownContainerRef}>
            {loading ? (
              <p className="muted">正在加载原文…</p>
            ) : pageText !== null ? (
              <MarkdownContent content={pageText} highlightQuote={activeQuote} />
            ) : null}
          </div>
        ) : (
          <p className="muted">{loading ? "正在加载文档信息…" : "准备预览…"}</p>
        )}
      </div>
    </div>
  );
}
