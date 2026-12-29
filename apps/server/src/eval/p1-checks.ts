import { findQuote } from "@study-agent/shared";

import type { Db } from "../db/connection.js";
import {
  getActiveHitMetadata,
  listActiveDocumentSummaries,
  listActiveTranscriptChunksByCourse,
  listIndexedDocumentsByCourse,
  type ActiveTranscriptChunkRow,
} from "../db/index.js";

export interface DocumentSummaryQuality {
  documentId: string;
  activeVersion: number;
  summaryStatus: string;
  hasDocumentOverview: boolean;
  sectionCount: number;
  totalPages: number;
  coveredPages: number;
  summaryPageCoverage: number;
  totalCitations: number;
  validCitations: number;
  summaryCitationValidity: number;
}

export interface CourseSummaryQualityReport {
  courseId: string;
  totalDocuments: number;
  summarizedDocuments: number;
  avgSummaryPageCoverage: number | null;
  summaryCitationValidity: number | null;
  totalCitations: number;
  validCitations: number;
  documents: DocumentSummaryQuality[];
}

/**
 * 核验指定课程下已生成 W1 摘要树的页码覆盖率与入库引用有效率（P1-1.5 / ADR-014）：
 * 对每条入库摘要节点的每条 citation 重新回查当前 `active_version` 真实 chunk 原文并执行 `findQuote`。
 */
export function evaluateCourseSummaryTree(
  db: Db,
  courseId: string,
): CourseSummaryQualityReport {
  const indexedDocs = listIndexedDocumentsByCourse(db, { courseId });
  const activeNodes = listActiveDocumentSummaries(db, { courseId });
  const nodesByDoc = new Map<string, typeof activeNodes>();
  for (const node of activeNodes) {
    const list = nodesByDoc.get(node.documentId);
    if (list) list.push(node);
    else nodesByDoc.set(node.documentId, [node]);
  }

  const allCitedChunkIds = [
    ...new Set(
      activeNodes.flatMap((node) => node.citations.map((citation) => citation.chunkId)),
    ),
  ];
  const chunkRows = getActiveHitMetadata(db, allCitedChunkIds, courseId);
  const chunkById = new Map(chunkRows.map((row) => [row.chunkId, row]));

  const documents: DocumentSummaryQuality[] = [];
  let totalCitationsAll = 0;
  let validCitationsAll = 0;

  for (const doc of indexedDocs) {
    const nodes = nodesByDoc.get(doc.id) ?? [];
    if (nodes.length === 0) continue;

    const sectionNodes = nodes.filter((node) => node.level === "section");
    const hasDocumentOverview = nodes.some((node) => node.level === "document");

    const maxNodePage = nodes.reduce((acc, node) => Math.max(acc, node.pageEnd), 0);
    const totalPages = Math.max(1, doc.pageCount ?? maxNodePage);
    const coveredSet = new Set<number>();
    for (const node of sectionNodes) {
      const upper = Math.min(totalPages, Math.max(node.pageStart, node.pageEnd));
      for (let page = Math.max(1, node.pageStart); page <= upper; page += 1) {
        coveredSet.add(page);
      }
    }

    let docTotalCitations = 0;
    let docValidCitations = 0;
    for (const node of nodes) {
      for (const citation of node.citations) {
        docTotalCitations += 1;
        const chunk = chunkById.get(citation.chunkId);
        if (chunk && chunk.documentId === doc.id && findQuote(chunk.text, citation.quote)) {
          docValidCitations += 1;
        }
      }
    }

    totalCitationsAll += docTotalCitations;
    validCitationsAll += docValidCitations;

    documents.push({
      documentId: doc.id,
      activeVersion: doc.activeVersion,
      summaryStatus: doc.summaryStatus ?? "none",
      hasDocumentOverview,
      sectionCount: sectionNodes.length,
      totalPages,
      coveredPages: coveredSet.size,
      summaryPageCoverage: Math.min(1, coveredSet.size / totalPages),
      totalCitations: docTotalCitations,
      validCitations: docValidCitations,
      summaryCitationValidity:
        docTotalCitations === 0 ? 1 : docValidCitations / docTotalCitations,
    });
  }

  const avgSummaryPageCoverage =
    documents.length === 0
      ? null
      : documents.reduce((sum, item) => sum + item.summaryPageCoverage, 0) / documents.length;
  const summaryCitationValidity =
    documents.length === 0
      ? null
      : totalCitationsAll === 0
        ? 1
        : validCitationsAll / totalCitationsAll;

  return {
    courseId,
    totalDocuments: indexedDocs.length,
    summarizedDocuments: documents.length,
    avgSummaryPageCoverage,
    summaryCitationValidity,
    totalCitations: totalCitationsAll,
    validCitations: validCitationsAll,
    documents,
  };
}

export interface RoleTurnStats {
  turns: number;
  avgFirstTokenMs: number | null;
  avgReasoningTokens: number | null;
}

export interface AnswerLogP1Metrics {
  totalTurns: number;
  usedSummaryTreeCount: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  /** `cacheReadTokens / (inputTokens + cacheReadTokens)`，无 token 统计时为 null。 */
  cacheReadRatio: number | null;
  avgReasoningTokens: number | null;
  byRole: {
    fast: RoleTurnStats;
    smart: RoleTurnStats;
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

function avgOrNull(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

/**
 * 汇总 `data/logs/answer.jsonl` 的 P1-1 工程指标（快/慢角色 TTFT 与思考 token、Prefix Cache 命中率、摘要树使用次数）。
 */
export function summarizeAnswerLogMetrics(
  records: readonly Record<string, unknown>[],
): AnswerLogP1Metrics {
  let usedSummaryTreeCount = 0;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  const allReasoning: number[] = [];

  const buckets = {
    fast: { turns: 0, ttft: [] as number[], reasoning: [] as number[] },
    smart: { turns: 0, ttft: [] as number[], reasoning: [] as number[] },
  };

  for (const rec of records) {
    if (rec.usedSummaryTree === true) usedSummaryTreeCount += 1;
    const role = rec.chatRole === "smart" ? "smart" : rec.chatRole === "fast" ? "fast" : null;
    if (role) buckets[role].turns += 1;
    if (role && typeof rec.firstTokenMs === "number" && Number.isFinite(rec.firstTokenMs)) {
      buckets[role].ttft.push(rec.firstTokenMs);
    }

    const usage = asRecord(rec.usage);
    if (usage) {
      const input = typeof usage.inputTokens === "number" ? usage.inputTokens : 0;
      const cacheRead = typeof usage.cacheReadTokens === "number" ? usage.cacheReadTokens : 0;
      const reasoning =
        typeof usage.reasoningTokens === "number" ? usage.reasoningTokens : 0;
      totalInputTokens += input;
      totalCacheReadTokens += cacheRead;
      allReasoning.push(reasoning);
      if (role) buckets[role].reasoning.push(reasoning);
    }
  }

  const promptDenominator = totalInputTokens + totalCacheReadTokens;
  return {
    totalTurns: records.length,
    usedSummaryTreeCount,
    totalInputTokens,
    totalCacheReadTokens,
    cacheReadRatio: promptDenominator > 0 ? totalCacheReadTokens / promptDenominator : null,
    avgReasoningTokens: avgOrNull(allReasoning),
    byRole: {
      fast: {
        turns: buckets.fast.turns,
        avgFirstTokenMs: avgOrNull(buckets.fast.ttft),
        avgReasoningTokens: avgOrNull(buckets.fast.reasoning),
      },
      smart: {
        turns: buckets.smart.turns,
        avgFirstTokenMs: avgOrNull(buckets.smart.ttft),
        avgReasoningTokens: avgOrNull(buckets.smart.reasoning),
      },
    },
  };
}

export function formatSummaryQualityReport(report: CourseSummaryQualityReport): string {
  const pageCov =
    report.avgSummaryPageCoverage === null
      ? "—"
      : `${(report.avgSummaryPageCoverage * 100).toFixed(1)}%`;
  const citeVal =
    report.summaryCitationValidity === null
      ? "—"
      : `${(report.summaryCitationValidity * 100).toFixed(1)}%`;
  const lines = [
    `W1 摘要树质量核验（course=${report.courseId}）：已建概览 ${report.summarizedDocuments}/${report.totalDocuments} 份文档`,
    `summaryPageCoverage=${pageCov} summaryCitationValidity=${citeVal}（有效引用 ${report.validCitations}/${report.totalCitations}）`,
  ];
  for (const doc of report.documents) {
    lines.push(
      `  - ${doc.documentId} v${doc.activeVersion} [${doc.summaryStatus}] sections=${doc.sectionCount} overview=${doc.hasDocumentOverview ? "yes" : "no"} pageCov=${(doc.summaryPageCoverage * 100).toFixed(1)}% (${doc.coveredPages}/${doc.totalPages}) citeVal=${(doc.summaryCitationValidity * 100).toFixed(1)}% (${doc.validCitations}/${doc.totalCitations})`,
    );
  }
  return lines.join("\n");
}

export function formatAnswerLogMetrics(metrics: AnswerLogP1Metrics): string {
  const cachePct =
    metrics.cacheReadRatio === null ? "—" : `${(metrics.cacheReadRatio * 100).toFixed(1)}%`;
  const avgReason =
    metrics.avgReasoningTokens === null ? "—" : metrics.avgReasoningTokens.toFixed(1);
  const fmtRole = (label: string, stats: RoleTurnStats): string =>
    `  ${label}: turns=${stats.turns} avgTTFT=${stats.avgFirstTokenMs === null ? "—" : `${stats.avgFirstTokenMs.toFixed(0)}ms`} avgReasoningTokens=${stats.avgReasoningTokens === null ? "—" : stats.avgReasoningTokens.toFixed(1)}`;
  return [
    `answer.jsonl P1-1 统计（共 ${metrics.totalTurns} 轮）：`,
    `  Prefix Cache 命中率=${cachePct}（cacheRead=${metrics.totalCacheReadTokens} / prompt=${metrics.totalInputTokens + metrics.totalCacheReadTokens}）`,
    `  avgReasoningTokens=${avgReason} usedSummaryTreeCount=${metrics.usedSummaryTreeCount}`,
    fmtRole("fastChat", metrics.byRole.fast),
    fmtRole("smartChat", metrics.byRole.smart),
  ].join("\n");
}

export interface LinkedTranscriptAlignmentStats {
  documentId: string;
  title: string;
  linkedDocumentId: string;
  linkedDocumentTitle: string | null;
  linkedDocumentPageCount: number | null;
  totalChunks: number;
  alignedChunks: number;
  unalignedChunks: number;
  alignedChunkRatio: number | null;
  coveredPages: number;
  timestampedChunks: number;
  timestampCoverageRatio: number | null;
}

export interface CourseAlignmentQualityReport {
  courseId: string;
  linkedTranscriptDocuments: number;
  standaloneTranscriptDocuments: number;
  linkedTotalChunks: number;
  linkedAlignedChunks: number;
  alignedChunkRatio: number | null;
  coveredMainSlidePages: number;
  standaloneTranscriptChunks: number;
  totalTranscriptChunks: number;
  timestampedChunks: number;
  timestampCoverageRatio: number | null;
  linkedDocuments: LinkedTranscriptAlignmentStats[];
}

/**
 * 只读核验指定课程课堂转录稿的对齐质量与时间戳覆盖率（P1-2.5 / ADR-021）：
 * 统计关联转录稿的对齐块占比、覆盖主课件页数、独立转录稿块数与全部转录稿含时间戳比例。
 */
export function evaluateCourseTranscriptAlignment(
  db: Db,
  courseId: string,
): CourseAlignmentQualityReport {
  const indexedDocs = listIndexedDocumentsByCourse(db, { courseId });
  const docById = new Map(indexedDocs.map((doc) => [doc.id, doc]));
  const transcriptChunks = listActiveTranscriptChunksByCourse(db, courseId);

  const chunksByDoc = new Map<string, ActiveTranscriptChunkRow[]>();
  for (const row of transcriptChunks) {
    const list = chunksByDoc.get(row.documentId);
    if (list) list.push(row);
    else chunksByDoc.set(row.documentId, [row]);
  }

  const transcriptDocIds = new Set<string>();
  for (const doc of indexedDocs) {
    if (doc.kind === "transcript") transcriptDocIds.add(doc.id);
  }
  for (const documentId of chunksByDoc.keys()) {
    transcriptDocIds.add(documentId);
  }

  const linkedDocuments: LinkedTranscriptAlignmentStats[] = [];
  const globalCoveredMainPages = new Set<string>();
  let standaloneTranscriptDocuments = 0;
  let linkedTotalChunks = 0;
  let linkedAlignedChunks = 0;
  let standaloneTranscriptChunks = 0;
  let totalTranscriptChunks = 0;
  let timestampedChunks = 0;

  for (const documentId of transcriptDocIds) {
    const doc = docById.get(documentId);
    const rows = chunksByDoc.get(documentId) ?? [];
    const linkedDocumentId = doc?.linkedDocumentId ?? rows[0]?.linkedDocumentId ?? null;
    const title = doc?.title ?? rows[0]?.documentTitle ?? documentId;
    const docTimestamped = rows.filter((row) => row.timeStartSec !== null).length;

    totalTranscriptChunks += rows.length;
    timestampedChunks += docTimestamped;

    if (
      linkedDocumentId !== null ||
      doc?.alignmentMode === "multi" ||
      doc?.alignmentMode === "auto"
    ) {
      const linkedDoc = linkedDocumentId !== null ? docById.get(linkedDocumentId) : undefined;
      const docCoveredPages = new Set<number>();
      let docAligned = 0;
      for (const row of rows) {
        if (row.alignedDocumentId === null) continue;
        docAligned += 1;
        const start = Math.max(1, row.pageStart);
        const end = Math.max(start, row.pageEnd);
        for (let page = start; page <= end; page += 1) {
          docCoveredPages.add(page);
          globalCoveredMainPages.add(`${row.alignedDocumentId}:${page}`);
        }
      }
      linkedTotalChunks += rows.length;
      linkedAlignedChunks += docAligned;

      linkedDocuments.push({
        documentId,
        title,
        linkedDocumentId: linkedDocumentId ?? doc?.alignmentMode ?? "multi",
        linkedDocumentTitle: linkedDoc?.title ?? null,
        linkedDocumentPageCount: linkedDoc?.pageCount ?? null,
        totalChunks: rows.length,
        alignedChunks: docAligned,
        unalignedChunks: rows.length - docAligned,
        alignedChunkRatio: rows.length === 0 ? null : docAligned / rows.length,
        coveredPages: docCoveredPages.size,
        timestampedChunks: docTimestamped,
        timestampCoverageRatio: rows.length === 0 ? null : docTimestamped / rows.length,
      });
    } else {
      standaloneTranscriptDocuments += 1;
      standaloneTranscriptChunks += rows.length;
    }
  }

  return {
    courseId,
    linkedTranscriptDocuments: linkedDocuments.length,
    standaloneTranscriptDocuments,
    linkedTotalChunks,
    linkedAlignedChunks,
    alignedChunkRatio:
      linkedTotalChunks === 0 ? null : linkedAlignedChunks / linkedTotalChunks,
    coveredMainSlidePages: globalCoveredMainPages.size,
    standaloneTranscriptChunks,
    totalTranscriptChunks,
    timestampedChunks,
    timestampCoverageRatio:
      totalTranscriptChunks === 0 ? null : timestampedChunks / totalTranscriptChunks,
    linkedDocuments,
  };
}

export function formatAlignmentQualityReport(
  report: CourseAlignmentQualityReport,
): string {
  const alignedPct =
    report.alignedChunkRatio === null
      ? "—"
      : `${(report.alignedChunkRatio * 100).toFixed(1)}%`;
  const tsPct =
    report.timestampCoverageRatio === null
      ? "—"
      : `${(report.timestampCoverageRatio * 100).toFixed(1)}%`;
  const lines = [
    `课堂实录对齐质量核验（course=${report.courseId}）：关联实录 ${report.linkedTranscriptDocuments} 份 / 独立实录 ${report.standaloneTranscriptDocuments} 份`,
    `alignedChunkRatio=${alignedPct}（${report.linkedAlignedChunks}/${report.linkedTotalChunks} 块） coveredMainSlidePages=${report.coveredMainSlidePages} standaloneTranscriptChunks=${report.standaloneTranscriptChunks} timestampCoverage=${tsPct}（${report.timestampedChunks}/${report.totalTranscriptChunks} 块）`,
  ];
  for (const doc of report.linkedDocuments) {
    const docAlignedPct =
      doc.alignedChunkRatio === null ? "—" : `${(doc.alignedChunkRatio * 100).toFixed(1)}%`;
    const docTsPct =
      doc.timestampCoverageRatio === null
        ? "—"
        : `${(doc.timestampCoverageRatio * 100).toFixed(1)}%`;
    const pageDenominator =
      doc.linkedDocumentPageCount === null ? "" : `/${doc.linkedDocumentPageCount}`;
    lines.push(
      `  - ${doc.documentId} → ${doc.linkedDocumentId} aligned=${docAlignedPct} (${doc.alignedChunks}/${doc.totalChunks}) coveredPages=${doc.coveredPages}${pageDenominator} timestamped=${docTsPct} (${doc.timestampedChunks}/${doc.totalChunks})`,
    );
  }
  return lines.join("\n");
}
