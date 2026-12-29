import type { Citation, Document } from "@study-agent/shared";

import { parseCitationsWithOffsets } from "../chat/citation-parser.js";
import type { AppConfig } from "../config/schema.js";
import { formatEvidenceBlock } from "../context/builder.js";
import type { Db } from "../db/connection.js";
import {
  getDocument,
  getVersionChunks,
  listPendingSummaryDocuments,
  replaceDocumentSummaries,
  updateDocumentSummaryStatus,
  type DocumentSummaryNodeInput,
  type StoredChunk,
} from "../db/index.js";
import type { ChatUsage, LlmClient } from "../llm/types.js";
import type { JsonlLogger } from "../logging/jsonl.js";
import { createNoopJsonlLogger } from "../logging/jsonl.js";
import { validateAnswer, type EvidenceChunk } from "../retrieval/citation.js";
import type { Logger } from "../utils/logger.js";
import { errorMessage, noopLogger } from "../utils/logger.js";
import { SerialKeyedQueue } from "../utils/serial-keyed-queue.js";

/** 参与 W1 摘要树分组的最小 chunk 视图（纯函数入参，便于单测）。 */
export interface SummarySourceChunk {
  id: string;
  ordinal: number;
  pageStart: number;
  pageEnd: number;
  sectionPath: string | null;
  text: string;
}

export interface SummaryChunkGroup {
  ordinal: number;
  title: string;
  pageStart: number;
  pageEnd: number;
  chunks: SummarySourceChunk[];
  /** P1.5（ADR-025 / I-35）：无书签/无命名章节分组，构建时要求 fastChat 提炼语义小节标题。 */
  needsSemanticTitle?: boolean;
}

export interface CleanedSummaryLines {
  text: string;
  keptLines: number;
  rejectedLines: number;
  citations: Citation[];
  chunkIds: string[];
}

export interface SummaryUsageTotals {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  reasoningTokens: number;
}

export interface SummaryBuildResult {
  documentId: string;
  version: number;
  status: "ready" | "failed" | "stale_discarded" | "skipped";
  sectionCount: number;
  hasDocumentOverview: boolean;
  keptLines: number;
  rejectedLines: number;
  llmCalls: number;
  durationMs: number;
  usage: SummaryUsageTotals;
  error?: string;
}

const MAX_GROUP_CHARS = 12_000;
const MAX_OVERVIEW_SOURCE_CHUNKS = 18;

function formatPageLabel(pageStart: number, pageEnd: number): string {
  return pageStart === pageEnd ? `第 ${pageStart} 页` : `第 ${pageStart}–${pageEnd} 页`;
}

function pageBounds(chunks: readonly SummarySourceChunk[]): {
  pageStart: number;
  pageEnd: number;
} {
  let minStart = Number.POSITIVE_INFINITY;
  let maxEnd = 0;
  for (const chunk of chunks) {
    if (chunk.pageStart < minStart) minStart = chunk.pageStart;
    if (chunk.pageEnd > maxEnd) maxEnd = chunk.pageEnd;
  }
  const pageStart = Number.isFinite(minStart) && minStart > 0 ? minStart : 1;
  const pageEnd = Math.max(pageStart, maxEnd);
  return { pageStart, pageEnd };
}

const CONTINUATION_SUFFIX_RE =
  /(?:\s*(?:[-–—,:：]\s*)?(?:[(（[]\s*(?:cont['’]?d\.?|cont\.?|continued|续)\s*[\])）\]]?|\bcont['’]?d\.?$|\bcontinued$))+$/iu;
const SLIDE_NUMBER_BOOKMARK_RE =
  /^(?:slide|page|p\.?)\s*\d+(?:\s*[:：\-–—/.)]|$)|^第\s*\d+\s*页(?:\s*[:：\-–—/]|$)/iu;

/**
 * 归一化 PDF 书签/章节名用于摘要分组（ADR-031 / I-50）：
 * 剥离末尾 `(Cont'd)` / `(Cont’d)` / `(Cont.)` / `(Continued)` / `(续)` 等续页后缀。
 */
export function normalizeSectionTitleForGrouping(raw: string): string {
  let cleaned = raw.replace(/\s+/gu, " ").trim();
  for (let i = 0; i < 4; i += 1) {
    const next = cleaned.replace(CONTINUATION_SUFFIX_RE, "").trim();
    if (next === cleaned) break;
    cleaned = next;
  }
  return cleaned.length > 0 ? cleaned : raw.replace(/\s+/gu, " ").trim();
}

/** 判定书签标题是否属于 PPT 自动导出的 `Slide N:` / `Page N:` 逐页标题（ADR-031 / I-50）。 */
export function isSlideNumberBookmark(title: string): boolean {
  return SLIDE_NUMBER_BOOKMARK_RE.test(title.trim());
}

function absorbOrphanTailGroup(
  groups: Omit<SummaryChunkGroup, "ordinal">[],
): Omit<SummaryChunkGroup, "ordinal">[] {
  if (groups.length < 2) return groups;
  const last = groups[groups.length - 1]!;
  const prev = groups[groups.length - 2]!;
  const lastIsOrphanPage = last.pageEnd - last.pageStart === 0 && last.chunks.length <= 2;
  if (!lastIsOrphanPage) return groups;

  const mergedChunks = [...prev.chunks, ...last.chunks];
  const bounds = pageBounds(mergedChunks);
  const label = formatPageLabel(bounds.pageStart, bounds.pageEnd);
  const updatedTitle =
    prev.needsSemanticTitle === true
      ? label
      : prev.title.includes("（第 ")
        ? `${prev.title.replace(/（第\s*\d+(?:[–-]\d+)?\s*页）$/u, "")}（${label}）`
        : prev.title;
  const next = groups.slice(0, -2);
  next.push({
    ...prev,
    title: updatedTitle,
    pageStart: bounds.pageStart,
    pageEnd: bounds.pageEnd,
    chunks: mergedChunks,
  });
  return next;
}

function splitChunksByPageWindow(
  chunks: readonly SummarySourceChunk[],
  windowPages: number,
  titlePrefix?: string,
): Omit<SummaryChunkGroup, "ordinal">[] {
  if (chunks.length === 0) return [];
  const { pageStart: anchorPage } = pageBounds(chunks);
  const buckets = new Map<number, SummarySourceChunk[]>();
  for (const chunk of chunks) {
    const relativePage = Math.max(0, chunk.pageStart - anchorPage);
    const bucketIdx = Math.floor(relativePage / windowPages);
    const list = buckets.get(bucketIdx);
    if (list) list.push(chunk);
    else buckets.set(bucketIdx, [chunk]);
  }
  const orderedKeys = [...buckets.keys()].sort((a, b) => a - b);
  const built = orderedKeys.map((key) => {
    const groupChunks = buckets.get(key)!;
    const bounds = pageBounds(groupChunks);
    const label = formatPageLabel(bounds.pageStart, bounds.pageEnd);
    const title =
      titlePrefix && orderedKeys.length === 1
        ? titlePrefix
        : titlePrefix
          ? `${titlePrefix}（${label}）`
          : label;
    return {
      title,
      pageStart: bounds.pageStart,
      pageEnd: bounds.pageEnd,
      chunks: groupChunks,
      ...(!titlePrefix ? { needsSemanticTitle: true } : {}),
    };
  });
  return absorbOrphanTailGroup(built);
}

function mergeDenseRunsToGroups(
  runs: readonly { section: string | null; chunks: SummarySourceChunk[] }[],
  windowPages: number,
): Omit<SummaryChunkGroup, "ordinal">[] {
  const merged: Omit<SummaryChunkGroup, "ordinal">[] = [];
  let bucketChunks: SummarySourceChunk[] = [];
  let bucketChars = 0;
  let bucketFirstPage = 0;

  const flush = (): void => {
    if (bucketChunks.length === 0) return;
    const bounds = pageBounds(bucketChunks);
    merged.push({
      title: formatPageLabel(bounds.pageStart, bounds.pageEnd),
      pageStart: bounds.pageStart,
      pageEnd: bounds.pageEnd,
      chunks: bucketChunks,
      needsSemanticTitle: true,
    });
    bucketChunks = [];
    bucketChars = 0;
    bucketFirstPage = 0;
  };

  for (const run of runs) {
    const runBounds = pageBounds(run.chunks);
    const runChars = run.chunks.reduce((sum, c) => sum + c.text.length, 0);
    if (bucketChunks.length === 0) {
      bucketFirstPage = runBounds.pageStart;
      bucketChunks.push(...run.chunks);
      bucketChars += runChars;
      continue;
    }
    const nextSpan = Math.max(runBounds.pageEnd, pageBounds(bucketChunks).pageEnd) - bucketFirstPage + 1;
    if (nextSpan > windowPages || (bucketChars > 0 && bucketChars + runChars > MAX_GROUP_CHARS)) {
      flush();
      bucketFirstPage = runBounds.pageStart;
    }
    bucketChunks.push(...run.chunks);
    bucketChars += runChars;
  }
  flush();

  return absorbOrphanTailGroup(merged);
}

/**
 * 将文档 active_version chunks 划分为 W1 摘要叶节点分组（纯函数，ADR-014 / ADR-031）：
 * - 预处理剥离 `(Cont'd)` / `(Cont’d)` / `(续)` 等续页后缀后合并连续同名章节；
 * - 若文档含 ≥ 2 个不同的规范化 `sectionPath`：
 *   - 当书签过密（`Slide N:` 占比 ≥ 50%，或总跨页 ≥ 2*windowPages 且节数 ≥ 6 且均跨度 < 2.5 页）时，
 *     按页序贪心聚合至接近 `groupPages` 并开启 `needsSemanticTitle`；
 *   - 否则按连续相同 `sectionPath` 分组，超长章节按 `groupPages` 拆分子组；
 * - 无书签/单节长文档按每 `groupPages`（默认 5）页分组，并吸收末尾孤立 1 页尾组；
 * - 保证 100% 输入 chunk 与页码均被唯一归入某一分组，绝不丢页。
 */
export function groupChunksForSummary(
  chunks: readonly SummarySourceChunk[],
  groupPages = 5,
): SummaryChunkGroup[] {
  if (chunks.length === 0) return [];
  const windowPages = Math.max(2, Math.floor(groupPages));
  const sorted = [...chunks].sort((a, b) => a.ordinal - b.ordinal);

  const distinctSections = new Set<string>();
  const canonicalTitleByKey = new Map<string, string>();
  for (const chunk of sorted) {
    const raw = chunk.sectionPath?.trim();
    if (!raw) continue;
    const normalized = normalizeSectionTitleForGrouping(raw);
    const key = normalized.toLowerCase();
    distinctSections.add(key);
    if (!canonicalTitleByKey.has(key)) {
      canonicalTitleByKey.set(key, normalized);
    }
  }

  const rawGroups: Omit<SummaryChunkGroup, "ordinal">[] = [];

  if (distinctSections.size >= 2) {
    // 按归一化 sectionPath 合并连续同名章节（吸收 Cont'd 续页），无 sectionPath 的片段独立保留。
    const runs: { section: string | null; key: string | null; chunks: SummarySourceChunk[] }[] = [];
    for (const chunk of sorted) {
      const raw = chunk.sectionPath?.trim();
      const key = raw ? normalizeSectionTitleForGrouping(raw).toLowerCase() : null;
      const section = key ? (canonicalTitleByKey.get(key) ?? raw ?? null) : null;
      const last = runs.at(-1);
      if (last && last.key === key) {
        last.chunks.push(chunk);
      } else {
        runs.push({ section, key, chunks: [chunk] });
      }
    }

    const namedRuns = runs.filter((run) => run.section !== null);
    const slideNumberCount = namedRuns.filter(
      (run) => run.section !== null && isSlideNumberBookmark(run.section),
    ).length;
    const allBounds = pageBounds(sorted);
    const totalSpan = allBounds.pageEnd - allBounds.pageStart + 1;
    const isDenseBookmarks =
      (namedRuns.length >= 3 && slideNumberCount / namedRuns.length >= 0.5) ||
      (totalSpan >= windowPages * 2 &&
        namedRuns.length >= 6 &&
        totalSpan / namedRuns.length < 2.5);

    if (isDenseBookmarks) {
      rawGroups.push(...mergeDenseRunsToGroups(runs, windowPages));
    } else {
      for (const run of runs) {
        const bounds = pageBounds(run.chunks);
        const span = bounds.pageEnd - bounds.pageStart + 1;
        if (run.section === null) {
          rawGroups.push(...splitChunksByPageWindow(run.chunks, windowPages));
        } else if (span > windowPages * 2) {
          rawGroups.push(...splitChunksByPageWindow(run.chunks, windowPages, run.section));
        } else {
          rawGroups.push({
            title: run.section,
            pageStart: bounds.pageStart,
            pageEnd: bounds.pageEnd,
            chunks: run.chunks,
          });
        }
      }
    }
  } else {
    const onlyKey = [...distinctSections][0];
    const onlySection = onlyKey ? canonicalTitleByKey.get(onlyKey) : undefined;
    rawGroups.push(...splitChunksByPageWindow(sorted, windowPages, onlySection));
  }

  return rawGroups.map((group, ordinal) => ({
    ordinal,
    ...group,
  }));
}

const LEADING_BULLET_PATTERN = /^(?:[-*•–—]\s+|\d+[.)、]\s+)/u;
const SEMANTIC_TITLE_LINE_PATTERN =
  /^(?:[-*•]\s*)?(?:#{1,6}\s*)?(?:标题|小节标题|主题|section\s*title|title)\s*[:：]\s*(.+)$/iu;
const GENERIC_PAGE_TITLE_PATTERN = /^第\s*\d+(?:\s*[-–—~]\s*\d+)?\s*页$/u;

/**
 * 从无书签分组摘要首行解析语义小节标题（ADR-025 / I-35）：
 * - 识别 `标题：<简短语义主题>` 并剥离该行以免被 `cleanSummaryLines` 计为未通过校验的要点；
 * - 清洗误带的引用标记、Markdown 符号与首尾标点，无效或退回纯页码名时沿用 `fallbackTitle`。
 */
export function extractSemanticSectionTitle(
  rawOutput: string,
  fallbackTitle: string,
  allowOverride = true,
): { title: string; body: string; extracted: boolean } {
  const lines = rawOutput.split(/\r?\n/u);
  const firstNonEmptyIdx = lines.findIndex((line) => line.trim().length > 0);
  if (firstNonEmptyIdx < 0) {
    return { title: fallbackTitle, body: rawOutput, extracted: false };
  }
  const firstLine = lines[firstNonEmptyIdx]!.trim();
  const match = SEMANTIC_TITLE_LINE_PATTERN.exec(firstLine);
  if (!match?.[1]) {
    return { title: fallbackTitle, body: rawOutput, extracted: false };
  }

  const remaining = [
    ...lines.slice(0, firstNonEmptyIdx),
    ...lines.slice(firstNonEmptyIdx + 1),
  ].join("\n");

  if (!allowOverride) {
    return { title: fallbackTitle, body: remaining, extracted: false };
  }

  const stripped = parseCitationsWithOffsets(match[1]).text
    .replace(/\*\*|__|`/gu, "")
    .replace(/^[《「【"']|[》」】"']$/gu, "")
    .replace(/[。；;，,！!？?]+$/u, "")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 64);

  if (stripped.length < 2 || GENERIC_PAGE_TITLE_PATTERN.test(stripped)) {
    return { title: fallbackTitle, body: remaining, extracted: false };
  }

  return { title: stripped, body: remaining, extracted: true };
}

/**
 * 逐行严格校验模型生成的摘要要点（ADR-014 零容忍逐句校验）：
 * - 按行切分，每行独立调用 `validateAnswer(..., { groundingPolicy: "strict", allowClarification: false })`；
 * - 仅保留 `!refused && !emptyAnswer && citations.length > 0` 且去标记后仍有正文的干净行；
 * - 任何无引用、伪造 `chunkId` 或摘句不符的行直接剔除，确保入库引用有效率恒为 100%。
 */
export function cleanSummaryLines(
  rawOutput: string,
  pool: readonly EvidenceChunk[],
  options: { bulletize?: boolean } = {},
): CleanedSummaryLines {
  const bulletize = options.bulletize ?? true;
  const rawLines = rawOutput
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const keptTexts: string[] = [];
  const citations: Citation[] = [];
  const seenCitationKeys = new Set<string>();
  const chunkIdSet = new Set<string>();
  let rejectedLines = 0;

  for (const rawLine of rawLines) {
    const parsed = parseCitationsWithOffsets(rawLine);
    const validation = validateAnswer(
      { answer: parsed.text, citations: parsed.citations },
      pool,
      { groundingPolicy: "strict", allowClarification: false },
    );
    if (
      validation.refused ||
      validation.emptyAnswer ||
      validation.citations.length === 0
    ) {
      rejectedLines += 1;
      continue;
    }

    const body = validation.answer.replace(LEADING_BULLET_PATTERN, "").trim();
    if (body.length === 0) {
      rejectedLines += 1;
      continue;
    }

    keptTexts.push(bulletize ? `- ${body}` : body);
    for (const citation of validation.citations) {
      chunkIdSet.add(citation.chunkId);
      const key = `${citation.chunkId}\u0000${citation.quote}`;
      if (!seenCitationKeys.has(key)) {
        seenCitationKeys.add(key);
        citations.push(citation);
      }
    }
  }

  return {
    text: keptTexts.join("\n"),
    keptLines: keptTexts.length,
    rejectedLines,
    citations,
    chunkIds: [...chunkIdSet],
  };
}

function toEvidenceChunks(
  document: Pick<Document, "id" | "courseId" | "title">,
  chunks: readonly SummarySourceChunk[],
): EvidenceChunk[] {
  return chunks.map((chunk) => ({
    chunkId: chunk.id,
    documentId: document.id,
    courseId: document.courseId,
    documentTitle: document.title,
    pageStart: chunk.pageStart,
    pageEnd: chunk.pageEnd,
    ...(chunk.sectionPath ? { sectionPath: chunk.sectionPath } : {}),
    text: chunk.text,
  }));
}

function formatChunksForPrompt(chunks: readonly EvidenceChunk[], maxChars = MAX_GROUP_CHARS): string {
  const blocks: string[] = [];
  let used = 0;
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index]!;
    const block = formatEvidenceBlock(chunk, index, "原文片段");
    if (used > 0 && used + block.length > maxChars) break;
    blocks.push(block);
    used += block.length;
  }
  return blocks.join("\n\n");
}

function accumulateUsage(target: SummaryUsageTotals, usage: ChatUsage | undefined): void {
  if (!usage) return;
  target.promptTokens += usage.promptTokens ?? 0;
  target.completionTokens += usage.completionTokens ?? 0;
  target.totalTokens += usage.totalTokens ?? 0;
  target.cacheReadTokens += usage.cacheReadTokens ?? 0;
  target.reasoningTokens += usage.reasoningTokens ?? 0;
}

export interface SummaryTreeServiceOptions {
  db: Db;
  config: AppConfig;
  fastChat: LlmClient;
  logger?: Logger;
  jsonl?: JsonlLogger;
}

/**
 * W1 可验证文档摘要树构建器（ADR-014）：
 * - 使用 `fastChat`（默认关闭思考链）为每个节/页组生成 2–5 条带引用的要点，再汇总生成整章概览；
 * - 每条要点经 `validateAnswer(strict)` 逐行清洗，无据或伪造引用的句子直接剔除；
 * - 写入前核对 `documents.active_version === targetVersion`，防止与 `reindex` / 删除竞态写入脏数据。
 */
export class SummaryTreeService {
  private readonly logger: Logger;
  private readonly jsonl: JsonlLogger;

  constructor(private readonly options: SummaryTreeServiceOptions) {
    this.logger = options.logger ?? noopLogger;
    this.jsonl = options.jsonl ?? createNoopJsonlLogger();
  }

  async buildForDocument(
    documentId: string,
    params: { signal?: AbortSignal } = {},
  ): Promise<SummaryBuildResult> {
    const startedAt = Date.now();
    const usage: SummaryUsageTotals = {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
      reasoningTokens: 0,
    };
    const document = getDocument(this.options.db, documentId);
    if (!document) {
      return {
        documentId,
        version: 0,
        status: "skipped",
        sectionCount: 0,
        hasDocumentOverview: false,
        keptLines: 0,
        rejectedLines: 0,
        llmCalls: 0,
        durationMs: Date.now() - startedAt,
        usage,
        error: "文档不存在",
      };
    }

    const targetVersion = document.activeVersion;
    const chunks = getVersionChunks(this.options.db, documentId, targetVersion, {
      includeEmbedding: false,
    });
    if (chunks.length === 0) {
      const error = "文档当前有效版本尚无已索引的文本切片，无法构建摘要。";
      this.markFailedIfCurrentVersion(documentId, targetVersion, error);
      return {
        documentId,
        version: targetVersion,
        status: "failed",
        sectionCount: 0,
        hasDocumentOverview: false,
        keptLines: 0,
        rejectedLines: 0,
        llmCalls: 0,
        durationMs: Date.now() - startedAt,
        usage,
        error,
      };
    }

    updateDocumentSummaryStatus(this.options.db, documentId, "building", null);

    let llmCalls = 0;
    let totalKept = 0;
    let totalRejected = 0;
    try {
      const groups = groupChunksForSummary(
        chunks,
        this.options.config.knowledge.summaryGroupPages,
      );
      const sectionNodes: DocumentSummaryNodeInput[] = [];
      const chunkById = new Map<string, StoredChunk>(chunks.map((chunk) => [chunk.id, chunk]));

      for (const group of groups) {
        params.signal?.throwIfAborted();
        if (!this.isStillCurrentVersion(documentId, targetVersion)) {
          return this.logAndReturnStale(document, targetVersion, startedAt, usage, llmCalls, totalKept, totalRejected);
        }
        const groupPool = toEvidenceChunks(document, group.chunks);
        const evidenceText = formatChunksForPrompt(groupPool);
        const sectionSystemLines = [
          "你是课程资料结构化摘要助手。请严格依据提供的原文片段提炼核心要点。",
          "输出规则：",
          ...(group.needsSemanticTitle
            ? [
                "0. 第一行请先单独输出该页组的简短语义主题标题，格式严格为：标题：<主题名，2–24字，如 LSM-Tree 写放大与 Compaction 策略>（标题行不加引用）。",
              ]
            : []),
          "1. 输出 2 至 5 行要点，每行以 `- ` 开头。",
          "2. 每一行末尾必须附至少一条内联引用：[[cite:chunkId|原文摘句]]，其中 chunkId 必须来自下方片段，原文摘句必须逐字摘自该 chunk 原文。",
          group.needsSemanticTitle
            ? "3. 禁止编造原文未出现的内容，除第一行标题外禁止输出多余解释。"
            : "3. 禁止编造原文未出现的内容，禁止输出标题或多余解释。",
        ];
        const response = await this.options.fastChat.chat({
          messages: [
            {
              role: "system",
              content: sectionSystemLines.join("\n"),
            },
            {
              role: "user",
              content: [
                `文档：《${document.title}》`,
                `当前分组：${group.title}（${formatPageLabel(group.pageStart, group.pageEnd)}）`,
                "",
                evidenceText,
              ].join("\n"),
            },
          ],
          temperature: 0.1,
          ...(params.signal === undefined ? {} : { signal: params.signal }),
        });
        llmCalls += 1;
        accumulateUsage(usage, response.usage);

        const titleParsed = extractSemanticSectionTitle(
          response.content,
          group.title,
          group.needsSemanticTitle === true,
        );
        const cleaned = cleanSummaryLines(titleParsed.body, groupPool, { bulletize: true });
        totalKept += cleaned.keptLines;
        totalRejected += cleaned.rejectedLines;
        if (cleaned.keptLines === 0) {
          this.logger.warn(
            {
              documentId,
              version: targetVersion,
              groupOrdinal: group.ordinal,
              pageStart: group.pageStart,
              pageEnd: group.pageEnd,
              rejectedLines: cleaned.rejectedLines,
            },
            "W1 摘要分组全部要点未通过引用校验，已跳过该组",
          );
          continue;
        }
        sectionNodes.push({
          level: "section",
          ordinal: sectionNodes.length,
          title: titleParsed.title,
          pageStart: group.pageStart,
          pageEnd: group.pageEnd,
          text: cleaned.text,
          citations: cleaned.citations,
          chunkIds: cleaned.chunkIds,
        });
      }

      if (!this.isStillCurrentVersion(documentId, targetVersion)) {
        return this.logAndReturnStale(document, targetVersion, startedAt, usage, llmCalls, totalKept, totalRejected);
      }

      if (sectionNodes.length === 0) {
        const error = "摘要生成结果未通过严格引用校验，未写入无效摘要。";
        this.markFailedIfCurrentVersion(documentId, targetVersion, error);
        const durationMs = Date.now() - startedAt;
        this.jsonl.write("ingest", {
          kind: "summary_tree",
          documentId,
          courseId: document.courseId,
          version: targetVersion,
          status: "failed",
          sectionCount: 0,
          hasDocumentOverview: false,
          keptLines: totalKept,
          rejectedLines: totalRejected,
          llmCalls,
          durationMs,
          usage,
          error,
        });
        return {
          documentId,
          version: targetVersion,
          status: "failed",
          sectionCount: 0,
          hasDocumentOverview: false,
          keptLines: totalKept,
          rejectedLines: totalRejected,
          llmCalls,
          durationMs,
          usage,
          error,
        };
      }

      // 整章核心脉络概览（level = "document"）：校验池严格限定为已校验 section 引用的真实原文 chunks。
      const referencedChunkIds = [...new Set(sectionNodes.flatMap((node) => node.chunkIds))];
      const referencedChunks = referencedChunkIds
        .map((id) => chunkById.get(id))
        .filter((chunk): chunk is StoredChunk => chunk !== undefined);
      const overviewPool = toEvidenceChunks(document, referencedChunks);
      const overviewPromptChunks = overviewPool.slice(0, MAX_OVERVIEW_SOURCE_CHUNKS);
      const sectionOutlineText = sectionNodes
        .map(
          (node) =>
            `[${node.title}（${formatPageLabel(node.pageStart, node.pageEnd)}）]\n${node.text}`,
        )
        .join("\n\n");

      let documentNode: DocumentSummaryNodeInput | null = null;
      if (overviewPool.length > 0) {
        params.signal?.throwIfAborted();
        const overviewRes = await this.options.fastChat.chat({
          messages: [
            {
              role: "system",
              content: [
                "你是课程资料结构化摘要助手。请基于各小节已核验要点与对应原文片段，用 2 至 4 行概括整份文档的核心脉络。",
                "输出规则：",
                "1. 每行一句简洁概括，每行末尾必须附至少一条内联引用：[[cite:chunkId|原文摘句]]。",
                "2. chunkId 与原文摘句必须严格逐字来自下方「关联原文片段」，禁止编造。",
              ].join("\n"),
            },
            {
              role: "user",
              content: [
                `文档：《${document.title}》`,
                "",
                "[已校验小节要点]",
                sectionOutlineText,
                "",
                "[关联原文片段]",
                formatChunksForPrompt(overviewPromptChunks),
              ].join("\n"),
            },
          ],
          temperature: 0.1,
          ...(params.signal === undefined ? {} : { signal: params.signal }),
        });
        llmCalls += 1;
        accumulateUsage(usage, overviewRes.usage);

        const cleanedOverview = cleanSummaryLines(overviewRes.content, overviewPool, {
          bulletize: false,
        });
        totalKept += cleanedOverview.keptLines;
        totalRejected += cleanedOverview.rejectedLines;
        if (cleanedOverview.keptLines > 0) {
          const allBounds = pageBounds(chunks);
          documentNode = {
            level: "document",
            ordinal: 0,
            title: document.title,
            pageStart: allBounds.pageStart,
            pageEnd: allBounds.pageEnd,
            text: cleanedOverview.text,
            citations: cleanedOverview.citations,
            chunkIds: cleanedOverview.chunkIds,
          };
        } else {
          this.logger.warn(
            { documentId, version: targetVersion, rejectedLines: cleanedOverview.rejectedLines },
            "W1 整章概览未通过引用校验，仅保留已校验的小节节点",
          );
        }
      }

      // 落库前最终核对 active_version，防 reindex / 删除竞态写入脏数据。
      if (!this.isStillCurrentVersion(documentId, targetVersion)) {
        return this.logAndReturnStale(document, targetVersion, startedAt, usage, llmCalls, totalKept, totalRejected);
      }

      const nodesToPersist: DocumentSummaryNodeInput[] = [
        ...(documentNode ? [documentNode] : []),
        ...sectionNodes,
      ];
      replaceDocumentSummaries(this.options.db, {
        documentId,
        courseId: document.courseId,
        version: targetVersion,
        nodes: nodesToPersist,
      });
      updateDocumentSummaryStatus(this.options.db, documentId, "ready", null);

      const durationMs = Date.now() - startedAt;
      this.jsonl.write("ingest", {
        kind: "summary_tree",
        documentId,
        courseId: document.courseId,
        version: targetVersion,
        status: "ready",
        sectionCount: sectionNodes.length,
        hasDocumentOverview: documentNode !== null,
        keptLines: totalKept,
        rejectedLines: totalRejected,
        llmCalls,
        durationMs,
        usage,
      });

      return {
        documentId,
        version: targetVersion,
        status: "ready",
        sectionCount: sectionNodes.length,
        hasDocumentOverview: documentNode !== null,
        keptLines: totalKept,
        rejectedLines: totalRejected,
        llmCalls,
        durationMs,
        usage,
      };
    } catch (error) {
      const detail = errorMessage(error).slice(0, 500);
      this.markFailedIfCurrentVersion(documentId, targetVersion, detail);
      const durationMs = Date.now() - startedAt;
      this.jsonl.write("ingest", {
        kind: "summary_tree",
        documentId,
        courseId: document.courseId,
        version: targetVersion,
        status: "failed",
        sectionCount: 0,
        hasDocumentOverview: false,
        keptLines: totalKept,
        rejectedLines: totalRejected,
        llmCalls,
        durationMs,
        usage,
        error: detail,
      });
      this.logger.warn(
        { documentId, version: targetVersion, error: detail },
        "W1 文档摘要树构建失败",
      );
      return {
        documentId,
        version: targetVersion,
        status: "failed",
        sectionCount: 0,
        hasDocumentOverview: false,
        keptLines: totalKept,
        rejectedLines: totalRejected,
        llmCalls,
        durationMs,
        usage,
        error: detail,
      };
    }
  }

  private isStillCurrentVersion(documentId: string, targetVersion: number): boolean {
    const latest = getDocument(this.options.db, documentId);
    return latest !== null && latest.activeVersion === targetVersion;
  }

  private markFailedIfCurrentVersion(
    documentId: string,
    targetVersion: number,
    error: string,
  ): void {
    if (this.isStillCurrentVersion(documentId, targetVersion)) {
      updateDocumentSummaryStatus(this.options.db, documentId, "failed", error);
    }
  }

  private logAndReturnStale(
    document: Document,
    targetVersion: number,
    startedAt: number,
    usage: SummaryUsageTotals,
    llmCalls: number,
    keptLines: number,
    rejectedLines: number,
  ): SummaryBuildResult {
    const durationMs = Date.now() - startedAt;
    this.logger.warn(
      { documentId: document.id, targetVersion },
      "文档版本已切换或已删除，丢弃过期的 W1 摘要树构建结果",
    );
    this.jsonl.write("ingest", {
      kind: "summary_tree",
      documentId: document.id,
      courseId: document.courseId,
      version: targetVersion,
      status: "stale_discarded",
      sectionCount: 0,
      hasDocumentOverview: false,
      keptLines,
      rejectedLines,
      llmCalls,
      durationMs,
      usage,
    });
    return {
      documentId: document.id,
      version: targetVersion,
      status: "stale_discarded",
      sectionCount: 0,
      hasDocumentOverview: false,
      keptLines,
      rejectedLines,
      llmCalls,
      durationMs,
      usage,
    };
  }
}

/**
 * 独立于主摄入队列的 W1 摘要树后台串行队列（ADR-014）：
 * 避免耗时的 LLM 摘要调用阻塞新文档上传进入 `ready` 可检索状态。
 */
export class SummaryQueue {
  private readonly queue: SerialKeyedQueue<string>;

  constructor(
    service: SummaryTreeService,
    private readonly db: Db,
    options: { logger?: Logger } = {},
  ) {
    const logger = options.logger ?? noopLogger;
    this.queue = new SerialKeyedQueue<string>(
      (documentId) => service.buildForDocument(documentId).then(() => undefined),
      (documentId, error) => {
        logger.warn({ documentId, error: errorMessage(error) }, "摘要队列处理文档失败");
      },
    );
  }

  /** 启动时把遗留的 `summary_status IN ('queued', 'building')` 文档重新入队。 */
  start(): void {
    if (this.queue.isStopped) return;
    for (const document of listPendingSummaryDocuments(this.db)) {
      this.enqueue(document.id);
    }
  }

  /** 将文档加入后台摘要队列（同文档已在队列中时不重复排队）。 */
  enqueue(documentId: string): boolean {
    return this.queue.enqueue(documentId);
  }

  whenIdle(): Promise<void> {
    return this.queue.whenIdle();
  }

  remove(documentId: string): void {
    this.queue.remove(documentId);
  }

  stop(): void {
    this.queue.stop();
  }
}
