import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { Document } from "@study-agent/shared";

import type { AppConfig } from "../config/schema.js";
import type { Db } from "../db/connection.js";
import {
  activateVersion,
  deleteOldDocumentSummaries,
  deleteVersion,
  getDocument,
  getVersionChunks,
  listDocumentsByCourse,
  listActivePageEmbeddings,
  listVersions,
  nextVersion,
  replaceVersion,
  setDocumentPageCount,
  updateDocumentStatus,
  updateDocumentSummaryStatus,
  type VectorIndex,
} from "../db/index.js";
import type { EmbeddingClient, LlmClient, OcrProvider } from "../llm/types.js";
import type { JsonlLogger } from "../logging/jsonl.js";
import { createNoopJsonlLogger } from "../logging/jsonl.js";
import type { Logger } from "../utils/logger.js";
import { errorMessage, noopLogger } from "../utils/logger.js";
import { assertInside, safeJoin } from "../utils/paths.js";
import { chunkPages } from "./chunk.js";
import { extractDocument } from "./extract.js";
import type { SummaryQueue } from "./summary-tree.js";
import {
  alignTranscriptBlocksToPages,
  buildAlignmentBlocks,
  chunkTranscriptBlocks,
  parseTranscriptText,
  scoreTranscriptAgainstSlidePages,
  type AlignedBlockResult,
  type AlignmentBlock,
  type SlidePageAnchor,
} from "./transcript.js";
import type { ChunkDraft, ExtractedDocument, IngestResult } from "./types.js";

/** embedding 批次失败重试策略（不改变 batchSize，只决定单批失败后是否再试）。 */
export interface EmbedRetryOptions {
  /** 每批最多尝试次数（含首次调用）：2 表示失败后退避重试 1 次。 */
  attempts?: number;
  /** 每次重试前的退避等待（毫秒）；测试可传 0 避免真实等待。 */
  backoffMs?: number;
}

export interface IngestServiceOptions {
  db: Db;
  config: AppConfig;
  embedding: EmbeddingClient | null;
  vectorIndex: VectorIndex;
  logger?: Logger;
  jsonl?: JsonlLogger;
  /** embedding 批次失败重试策略；缺省 attempts=2、backoffMs=2000。 */
  embedRetry?: EmbedRetryOptions;
  /** 可选 W1 摘要树后台队列（仅在 `config.knowledge.summaryTree === true` 时自动入队，ADR-014）。 */
  summaryQueue?: SummaryQueue;
  /** 可选快思考客户端（仅在 `config.ingest.transcript.llmDisambiguate === true` 时用于模糊边界消歧，ADR-021）。 */
  fastChat?: LlmClient | null;
  /** 可选云端 OCR / 视觉封装（仅在 `config.ingest.vision.enabled` 或显式 `visionPages` 时触发，ADR-021）。 */
  ocr?: OcrProvider | null;
}

interface TranscriptIngestMetrics {
  transcriptMode: "standalone" | "aligned" | "linked_unready";
  alignmentMode: "none" | "single" | "multi" | "auto";
  totalBlocks: number;
  alignedBlocks: number;
  avgConfidence: number;
  backtrackAnomalies: number;
  alignedDocumentCount: number;
}

function joinWarnings(...items: readonly (string | null | undefined)[]): string | null {
  const valid = items.map((item) => item?.trim()).filter((item): item is string => Boolean(item));
  return valid.length > 0 ? valid.join("；") : null;
}

/** 单批重试耗尽后的失败：携带批次范围，供降级 warning 与日志使用。 */
class EmbedBatchError extends Error {
  constructor(
    readonly batchIndex: number,
    readonly totalBatches: number,
    readonly retries: number,
    readonly detail: string,
  ) {
    super(detail);
    this.name = "EmbedBatchError";
  }
}

function toReadableError(error: unknown): string {
  const message = errorMessage(error);
  if (/ENOENT/.test(message)) return "原始文件不存在，请重新上传";
  if (/EACCES|EPERM/.test(message)) return "没有权限读取原始文件";
  return message.replaceAll(process.cwd(), ".").slice(0, 500);
}

function extractPath(coursesDir: string, document: Document): string {
  return safeJoin(coursesDir, document.courseId, "extracted", `${document.id}.json`);
}

function rawPath(coursesDir: string, document: Document): string {
  const path = resolve(coursesDir, document.sourcePath);
  assertInside(coursesDir, path);
  return path;
}

const MAX_EXTRACTED_CACHE_ENTRIES = 8;

/**
 * 单文档摄入：解析 → 分块 → 批量 embedding → 写新版本 → 原子切换。
 * 任何一步失败都保留旧 active_version，文档标记 failed。
 */
export class IngestService {
  private readonly logger: Logger;
  private readonly jsonl: JsonlLogger;
  private readonly embedRetry: Required<EmbedRetryOptions>;
  private readonly extractedCache = new Map<string, ExtractedDocument>();

  constructor(private readonly options: IngestServiceOptions) {
    this.logger = options.logger ?? noopLogger;
    this.jsonl = options.jsonl ?? createNoopJsonlLogger();
    this.embedRetry = {
      attempts: Math.max(1, Math.floor(options.embedRetry?.attempts ?? 2)),
      backoffMs: Math.max(0, options.embedRetry?.backoffMs ?? 2_000),
    };
  }

  async processDocument(documentId: string): Promise<IngestResult> {
    const startedAt = Date.now();
    const document = getDocument(this.options.db, documentId);
    if (!document) throw new Error(`文档不存在：${documentId}`);

    let builtVersion: number | null = null;
    this.extractedCache.delete(documentId);
    try {
      updateDocumentStatus(this.options.db, documentId, "parsing");
      const extracted = await this.extract(document);
      setDocumentPageCount(this.options.db, documentId, extracted.pageCount);

      updateDocumentStatus(this.options.db, documentId, "chunking");
      let drafts: ChunkDraft[];
      let transcriptWarning: string | null = null;
      let transcriptMetrics: TranscriptIngestMetrics | null = null;
      if (document.kind === "transcript") {
        const transcriptBuilt = await this.buildTranscriptDrafts(document, extracted);
        drafts = transcriptBuilt.drafts;
        transcriptWarning = transcriptBuilt.warning;
        transcriptMetrics = transcriptBuilt.metrics;
      } else {
        drafts = chunkPages(
          extracted.pages,
          extracted.outline ? { outline: extracted.outline } : {},
        );
      }
      if (drafts.length === 0) throw new Error("文档没有可索引的文本");

      updateDocumentStatus(this.options.db, documentId, "embedding");
      const { embeddings, warning: embedWarning } = await this.embed(drafts);
      const warning = joinWarnings(extracted.warning, transcriptWarning, embedWarning);
      const version = nextVersion(this.options.db, documentId);
      builtVersion = version;

      updateDocumentStatus(this.options.db, documentId, "indexing");
      replaceVersion(this.options.db, {
        documentId,
        courseId: document.courseId,
        version,
        chunks: drafts.map((draft, index) => ({
          id: `${documentId}_v${version}_${String(draft.ordinal).padStart(3, "0")}`,
          ordinal: draft.ordinal,
          pageStart: draft.pageStart,
          pageEnd: draft.pageEnd,
          sectionPath: draft.sectionPath,
          text: draft.text,
          tokenCount: draft.tokenCount,
          contentHash: draft.contentHash,
          embedding: embeddings?.[index] ?? null,
          embeddingModel: embeddings ? (this.options.embedding?.model ?? null) : null,
          ...(draft.sourceKind !== undefined ? { sourceKind: draft.sourceKind } : {}),
          ...(draft.timeStartSec !== undefined ? { timeStartSec: draft.timeStartSec } : {}),
          ...(draft.timeEndSec !== undefined ? { timeEndSec: draft.timeEndSec } : {}),
          ...(draft.alignedDocumentId !== undefined
            ? { alignedDocumentId: draft.alignedDocumentId }
            : {}),
        })),
      });
      activateVersion(this.options.db, documentId, version);
      this.options.vectorIndex.invalidate(documentId);
      this.removeOldVersions(documentId, version);
      updateDocumentStatus(this.options.db, documentId, "ready", null, warning);

      // ADR-014：文档 ready 后才考虑异步摘要；默认 knowledge.summaryTree=false 不触发任何摘要 LLM 调用。
      if (this.options.config.knowledge.summaryTree && this.options.summaryQueue) {
        updateDocumentSummaryStatus(this.options.db, documentId, "queued", null);
        this.options.summaryQueue.enqueue(documentId);
      } else if (version > 1) {
        // reindex 切换到新版本且未开启自动摘要时，重置旧版本摘要状态以免误导 UI。
        updateDocumentSummaryStatus(this.options.db, documentId, "none", null);
      }

      const result: IngestResult = {
        version,
        pageCount: extracted.pageCount,
        chunkCount: drafts.length,
        warning,
      };
      this.jsonl.write("ingest", {
        documentId,
        courseId: document.courseId,
        status: "ready",
        version,
        pageCount: extracted.pageCount,
        chunkCount: drafts.length,
        warning,
        ...(transcriptMetrics ?? {}),
        ...(extracted.visionStats ?? {}),
        durationMs: Date.now() - startedAt,
      });
      return result;
    } catch (error) {
      if (builtVersion !== null) {
        try {
          const current = getDocument(this.options.db, documentId);
          if (current && current.activeVersion !== builtVersion) {
            deleteVersion(this.options.db, documentId, builtVersion);
          }
        } catch (cleanupError) {
          this.logger.warn({ cleanupError: errorMessage(cleanupError) }, "清理失败的新版本出错");
        }
      }
      const message = toReadableError(error);
      updateDocumentStatus(this.options.db, documentId, "failed", message);
      this.jsonl.write("ingest", {
        documentId,
        status: "failed",
        error: message,
        durationMs: Date.now() - startedAt,
      });
      this.logger.warn({ documentId, error: message }, "文档摄入失败");
      throw new Error(message);
    }
  }

  /** 供 read_page 工具、页码锚定与来源面板读取抽取后的页面文本（带容量 8 的 LRU 缓存）。 */
  async readExtractedPage(documentId: string, page: number): Promise<string | null> {
    const document = getDocument(this.options.db, documentId);
    if (!document || page <= 0) return null;
    const cached = this.extractedCache.get(documentId);
    if (cached) {
      this.extractedCache.delete(documentId);
      this.extractedCache.set(documentId, cached);
      return cached.pages.find((item) => item.page === page)?.text ?? null;
    }
    try {
      const raw = await readFile(extractPath(this.options.config.paths.coursesDir, document), "utf8");
      const parsed = JSON.parse(raw) as ExtractedDocument;
      this.putExtractedCache(documentId, parsed);
      return parsed.pages.find((item) => item.page === page)?.text ?? null;
    } catch {
      return null;
    }
  }

  private putExtractedCache(documentId: string, extracted: ExtractedDocument): void {
    this.extractedCache.delete(documentId);
    this.extractedCache.set(documentId, extracted);
    if (this.extractedCache.size > MAX_EXTRACTED_CACHE_ENTRIES) {
      const oldestKey = this.extractedCache.keys().next().value;
      if (oldestKey !== undefined) this.extractedCache.delete(oldestKey);
    }
  }

  private async buildTranscriptDrafts(
    document: Document,
    extracted: ExtractedDocument,
  ): Promise<{
    drafts: ChunkDraft[];
    warning: string | null;
    metrics: TranscriptIngestMetrics;
  }> {
    const rawText = extracted.pages.map((page) => page.text).join("\n\n");
    const parsed = parseTranscriptText(rawText);
    const blocks = buildAlignmentBlocks(parsed.segments);
    const alignmentMode =
      document.alignmentMode ?? (document.linkedDocumentId ? "single" : "none");

    if (blocks.length === 0) {
      return {
        drafts: [],
        warning: null,
        metrics: {
          transcriptMode: alignmentMode === "none" ? "standalone" : "linked_unready",
          alignmentMode,
          totalBlocks: 0,
          alignedBlocks: 0,
          avgConfidence: 0,
          backtrackAnomalies: 0,
          alignedDocumentCount: 0,
        },
      };
    }

    if (alignmentMode === "none") {
      const standalone: AlignedBlockResult[] = blocks.map((block) => ({
        block,
        alignedPage: null,
        alignedDocumentId: null,
        rawScore: 0,
        reason: "unaligned",
      }));
      return {
        drafts: chunkTranscriptBlocks(standalone, { linkedDocumentId: null }),
        warning: null,
        metrics: {
          transcriptMode: "standalone",
          alignmentMode,
          totalBlocks: blocks.length,
          alignedBlocks: 0,
          avgConfidence: 0,
          backtrackAnomalies: 0,
          alignedDocumentCount: 0,
        },
      };
    }

    const courseDocs = listDocumentsByCourse(this.options.db, document.courseId);
    const coursePdfs = courseDocs
      .filter((doc) => doc.kind === "pdf")
      .sort((a, b) =>
        a.title.localeCompare(b.title, "zh-CN", { numeric: true, sensitivity: "base" }),
      );

    let candidatePdfIds: string[] = [];
    if (alignmentMode === "auto") {
      candidatePdfIds = coursePdfs.map((doc) => doc.id);
    } else if (alignmentMode === "multi") {
      const pdfIdSet = new Set(coursePdfs.map((doc) => doc.id));
      candidatePdfIds = (document.linkedDocumentIds ?? []).filter((id) => pdfIdSet.has(id));
    } else if (document.linkedDocumentId) {
      candidatePdfIds = [document.linkedDocumentId];
    }

    const allSlidePages: SlidePageAnchor[] = [];
    const loadedPdfIds: string[] = [];
    for (const pdfId of candidatePdfIds) {
      const pages = await this.loadLinkedSlidePages(pdfId);
      if (pages.length === 0) continue;
      loadedPdfIds.push(pdfId);
      for (const page of pages) {
        allSlidePages.push({ ...page, documentId: pdfId });
      }
    }

    if (allSlidePages.length === 0) {
      const unaligned: AlignedBlockResult[] = blocks.map((block) => ({
        block,
        alignedPage: null,
        alignedDocumentId: null,
        rawScore: 0,
        reason: "unaligned",
      }));
      return {
        drafts: chunkTranscriptBlocks(unaligned, { linkedDocumentId: null }),
        warning:
          alignmentMode === "auto"
            ? "当前课程尚无已解析的 PDF 课件，课堂实录暂按未对齐模式入库；待课件就绪后重建索引即可自动对齐。"
            : "关联的主课件尚未完成解析，当前已按未对齐课堂实录入库；待主课件就绪后重建索引即可完成页码对齐。",
        metrics: {
          transcriptMode: "linked_unready",
          alignmentMode,
          totalBlocks: blocks.length,
          alignedBlocks: 0,
          avgConfidence: 0,
          backtrackAnomalies: 0,
          alignedDocumentCount: 0,
        },
      };
    }

    // ADR-031 / I-47：复用 SQLite 已有 PDF 页级平均向量进行跨语种对齐（异常静默降级纯词法）
    const pageEmbeddings = listActivePageEmbeddings(this.options.db, loadedPdfIds);
    const enrichedSlidePages: SlidePageAnchor[] = allSlidePages.map((slide) => {
      const vec = slide.documentId
        ? pageEmbeddings.get(`${slide.documentId}:${slide.page}`)
        : undefined;
      return vec ? { ...slide, embedding: vec } : slide;
    });
    const hasSlideEmbeddings = enrichedSlidePages.some((slide) => Boolean(slide.embedding));
    const blockEmbeddings = hasSlideEmbeddings
      ? await this.tryEmbedAlignmentBlocks(blocks)
      : undefined;

    const transcriptConfig = this.options.config.ingest.transcript;
    const summary = await alignTranscriptBlocksToPages(blocks, enrichedSlidePages, {
      allowSmallBacktrackPages: transcriptConfig.allowSmallBacktrackPages,
      minAlignmentConfidence: transcriptConfig.minAlignmentConfidence,
      llmDisambiguate: transcriptConfig.llmDisambiguate,
      fastChat: this.options.fastChat ?? null,
      ...(blockEmbeddings ? { blockEmbeddings } : {}),
    });

    const alignedDocIds = new Set(
      summary.blocks
        .map((item) => item.alignedDocumentId)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    );

    const warningParts: string[] = [];
    const alignRatio = summary.totalBlocks > 0 ? summary.alignedBlocks / summary.totalBlocks : 0;
    if (summary.totalBlocks >= 3 && (summary.alignedBlocks === 0 || alignRatio < 0.2)) {
      const pct = Math.round(alignRatio * 100);
      warningParts.push(
        `课堂实录对齐率较低（${summary.alignedBlocks}/${summary.totalBlocks} 段，${pct}%）：可能绑错课件或跨语种词汇重合度低，可核对关联课件或切换「自动对齐全部课件」。`,
      );
      if (alignmentMode === "single" && loadedPdfIds.length === 1) {
        const suggestion = await this.findBetterMatchingPdfSuggestion({
          currentPdfId: loadedPdfIds[0]!,
          currentSlidePages: enrichedSlidePages,
          coursePdfs,
          blocks,
          blockEmbeddings,
        });
        if (suggestion) {
          warningParts.push(suggestion);
        }
      }
    }

    return {
      drafts: chunkTranscriptBlocks(summary.blocks, {
        linkedDocumentId: loadedPdfIds.length === 1 ? loadedPdfIds[0]! : null,
      }),
      warning: warningParts.length > 0 ? warningParts.join(" ") : null,
      metrics: {
        transcriptMode: "aligned",
        alignmentMode,
        totalBlocks: summary.totalBlocks,
        alignedBlocks: summary.alignedBlocks,
        avgConfidence: summary.avgConfidence,
        backtrackAnomalies: summary.backtrackAnomalies,
        alignedDocumentCount: alignedDocIds.size,
      },
    };
  }

  private async tryEmbedAlignmentBlocks(
    blocks: readonly AlignmentBlock[],
  ): Promise<(number[] | null)[] | undefined> {
    const client = this.options.embedding;
    if (!client || blocks.length === 0) return undefined;
    const batchSize = this.options.config.llm.embedding?.batchSize ?? 32;
    const result: (number[] | null)[] = [];
    try {
      for (let start = 0; start < blocks.length; start += batchSize) {
        const batch = blocks.slice(start, start + batchSize);
        const vectors = await client.embed(batch.map((block) => block.text));
        if (vectors.length !== batch.length) return undefined;
        result.push(...vectors);
      }
      return result;
    } catch (error) {
      this.logger.warn(
        { error: errorMessage(error).slice(0, 200) },
        "课堂实录块向量化失败，已降级纯词法对齐",
      );
      return undefined;
    }
  }

  private async findBetterMatchingPdfSuggestion(params: {
    currentPdfId: string;
    currentSlidePages: readonly SlidePageAnchor[];
    coursePdfs: readonly Document[];
    blocks: readonly AlignmentBlock[];
    blockEmbeddings?: readonly (readonly number[] | null)[];
  }): Promise<string | null> {
    const others = params.coursePdfs
      .filter((doc) => doc.id !== params.currentPdfId)
      .slice(0, 12);
    if (others.length === 0) return null;

    const currentScore = scoreTranscriptAgainstSlidePages(
      params.blocks,
      params.currentSlidePages,
      params.blockEmbeddings,
    );
    const otherEmbeddings = listActivePageEmbeddings(
      this.options.db,
      others.map((doc) => doc.id),
    );
    let bestDoc: Document | null = null;
    let bestScore = currentScore;

    for (const candidate of others) {
      const pages = await this.loadLinkedSlidePages(candidate.id);
      if (pages.length === 0) continue;
      const enriched = pages.map((page) => {
        const vec = otherEmbeddings.get(`${candidate.id}:${page.page}`);
        return vec ? { ...page, documentId: candidate.id, embedding: vec } : { ...page, documentId: candidate.id };
      });
      const score = scoreTranscriptAgainstSlidePages(
        params.blocks,
        enriched,
        params.blockEmbeddings,
      );
      if (score >= currentScore + 0.08 && score >= 0.15 && score > bestScore) {
        bestScore = score;
        bestDoc = candidate;
      }
    }

    return bestDoc
      ? `同课程中《${bestDoc.title}》与本实录匹配度更高，建议改绑。`
      : null;
  }

  private async loadLinkedSlidePages(pdfDocumentId: string): Promise<SlidePageAnchor[]> {
    const linkedDoc = getDocument(this.options.db, pdfDocumentId);
    if (!linkedDoc) return [];

    // 优先读取主 PDF 抽取缓存 extracted/<pdfId>.json（含书签与完整页文本）
    try {
      const raw = await readFile(
        extractPath(this.options.config.paths.coursesDir, linkedDoc),
        "utf8",
      );
      const parsed = JSON.parse(raw) as ExtractedDocument;
      if (Array.isArray(parsed.pages) && parsed.pages.length > 0) {
        const outlineTitleByPage = new Map<number, string>();
        for (const entry of parsed.outline ?? []) {
          if (entry.title.trim() && !outlineTitleByPage.has(entry.page)) {
            outlineTitleByPage.set(entry.page, entry.title.trim());
          }
        }
        return parsed.pages.map((page) => {
          const title = outlineTitleByPage.get(page.page);
          return {
            page: page.page,
            text: page.text,
            ...(title ? { title } : {}),
          };
        });
      }
    } catch {
      // 抽取缓存尚未落盘或被移除时回退读取 active_version chunks
    }

    const chunks = getVersionChunks(this.options.db, linkedDoc.id, linkedDoc.activeVersion, {
      includeEmbedding: false,
    });
    if (chunks.length === 0) return [];
    const byPage = new Map<number, { texts: string[]; title?: string }>();
    for (const chunk of chunks) {
      let bucket = byPage.get(chunk.pageStart);
      if (!bucket) {
        bucket = { texts: [] };
        byPage.set(chunk.pageStart, bucket);
      }
      bucket.texts.push(chunk.text);
      if (!bucket.title && chunk.sectionPath) {
        bucket.title = chunk.sectionPath;
      }
    }
    return [...byPage.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([page, bucket]) => ({
        page,
        text: bucket.texts.join("\n"),
        ...(bucket.title ? { title: bucket.title } : {}),
      }));
  }

  private async extract(document: Document): Promise<ExtractedDocument> {
    const coursesDir = this.options.config.paths.coursesDir;
    const path = rawPath(coursesDir, document);
    const extracted =
      document.kind === "pdf"
        ? await extractDocument(path, "pdf", {
            vision: this.options.config.ingest.vision,
            visionPages: document.visionPages ?? null,
            ...(this.options.config.llm.vision?.maxImageDimension !== undefined
              ? { maxImageDimension: this.options.config.llm.vision.maxImageDimension }
              : {}),
            ocr: this.options.ocr ?? null,
            documentTitle: document.title,
          })
        : await extractDocument(path, document.kind);
    const target = extractPath(coursesDir, document);
    await mkdir(dirname(target), { recursive: true });
    const persisted = {
      pageCount: extracted.pageCount,
      pages: extracted.pages,
      ...(extracted.outline ? { outline: extracted.outline } : {}),
    };
    await writeFile(target, JSON.stringify(persisted), "utf8");
    this.putExtractedCache(document.id, persisted);
    return extracted;
  }

  private async embed(
    drafts: readonly ChunkDraft[],
  ): Promise<{ embeddings: number[][] | null; warning: string | null }> {
    const client = this.options.embedding;
    if (!client) {
      return { embeddings: null, warning: "未配置 embedding provider：检索降级为 BM25-only。" };
    }
    const batchSize = this.options.config.llm.embedding?.batchSize ?? 32;
    const totalBatches = Math.ceil(drafts.length / batchSize);
    const vectors: number[][] = [];
    try {
      for (let start = 0; start < drafts.length; start += batchSize) {
        const batchIndex = Math.floor(start / batchSize) + 1;
        const batch = drafts.slice(start, start + batchSize);
        const result = await this.embedBatch(client, batch, batchIndex, totalBatches);
        vectors.push(...result);
      }
      const dim = vectors[0]?.length ?? 0;
      if (dim === 0 || vectors.some((vector) => vector.length !== dim)) {
        throw new Error("embedding 维度不一致");
      }
      const expected = this.options.config.llm.embedding?.dim;
      if (expected !== undefined && expected !== dim) {
        throw new Error(`embedding 维度 ${dim} 与配置 ${expected} 不一致`);
      }
      return { embeddings: vectors, warning: null };
    } catch (error) {
      if (error instanceof EmbedBatchError) {
        this.logger.warn(
          {
            batchIndex: error.batchIndex,
            totalBatches: error.totalBatches,
            retries: error.retries,
            error: error.detail,
          },
          "embedding 批次重试后仍失败，降级为 BM25-only",
        );
        return {
          embeddings: null,
          warning: `embedding 失败，已降级为 BM25-only：第 ${error.batchIndex}/${error.totalBatches} 批失败（重试 ${error.retries} 次后）：${error.detail}`,
        };
      }
      const detail = errorMessage(error).slice(0, 200);
      this.logger.warn({ error: detail }, "embedding 失败，降级为 BM25-only");
      return {
        embeddings: null,
        warning: `embedding 失败，已降级为 BM25-only：${detail}`,
      };
    }
  }

  /** 单批最多尝试 attempts 次：失败后退避等待再试，重试成功记 info 日志。 */
  private async embedBatch(
    client: EmbeddingClient,
    batch: readonly ChunkDraft[],
    batchIndex: number,
    totalBatches: number,
  ): Promise<number[][]> {
    const { attempts, backoffMs } = this.embedRetry;
    const texts = batch.map((draft) => draft.text);
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const result = await client.embed(texts);
        if (result.length !== batch.length) throw new Error("embedding 返回数量与输入不一致");
        if (attempt > 1) {
          this.logger.info(
            { batchIndex, totalBatches, retries: attempt - 1 },
            `第 ${batchIndex}/${totalBatches} 批 embedding 首次失败、重试成功`,
          );
        }
        return result;
      } catch (error) {
        lastError = error;
        const detail = errorMessage(error).slice(0, 200);
        if (attempt < attempts) {
          this.logger.warn(
            { batchIndex, totalBatches, attempt, backoffMs, error: detail },
            `第 ${batchIndex}/${totalBatches} 批 embedding 失败，将退避重试`,
          );
          await delay(backoffMs);
        }
      }
    }
    throw new EmbedBatchError(
      batchIndex,
      totalBatches,
      attempts - 1,
      errorMessage(lastError).slice(0, 200),
    );
  }

  private removeOldVersions(documentId: string, activeVersion: number): void {
    for (const version of listVersions(this.options.db, documentId)) {
      if (version === activeVersion) continue;
      deleteVersion(this.options.db, documentId, version);
    }
    deleteOldDocumentSummaries(this.options.db, documentId, [activeVersion]);
  }
}
