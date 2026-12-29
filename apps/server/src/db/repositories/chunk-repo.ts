import type { ChunkHit, ChunkSourceKind } from "@study-agent/shared";

import type { Db } from "../connection.js";
import { encodeVector, decodeVector } from "../../utils/vector.js";
import { deleteChunkFtsRows, prepareChunkFtsInserter } from "../fts.js";

export interface ChunkInput {
  id: string;
  ordinal: number;
  pageStart: number;
  pageEnd: number;
  sectionPath?: string | null;
  text: string;
  tokenCount: number;
  contentHash: string;
  parentChunkId?: string | null;
  embedding?: readonly number[] | null;
  embeddingModel?: string | null;
  sourceKind?: ChunkSourceKind;
  timeStartSec?: number | null;
  timeEndSec?: number | null;
  alignedDocumentId?: string | null;
}

export interface StoredChunk {
  id: string;
  documentId: string;
  courseId: string;
  version: number;
  ordinal: number;
  pageStart: number;
  pageEnd: number;
  sectionPath: string | null;
  text: string;
  tokenCount: number;
  contentHash: string;
  parentChunkId: string | null;
  embedding: number[] | null;
  embeddingModel: string | null;
  embeddingDim: number | null;
  sourceKind: ChunkSourceKind;
  timeStartSec: number | null;
  timeEndSec: number | null;
  alignedDocumentId: string | null;
}

interface ChunkRow {
  id: string;
  documentId: string;
  courseId: string;
  version: number;
  ordinal: number;
  pageStart: number;
  pageEnd: number;
  sectionPath: string | null;
  text: string;
  tokenCount: number;
  contentHash: string;
  parentChunkId: string | null;
  embedding: Buffer | null;
  embeddingModel: string | null;
  embeddingDim: number | null;
  sourceKind: ChunkSourceKind;
  timeStartSec: number | null;
  timeEndSec: number | null;
  alignedDocumentId: string | null;
}

function mapChunk(row: ChunkRow): StoredChunk {
  return {
    ...row,
    embedding: row.embedding ? decodeVector(row.embedding) : null,
  };
}

const SELECT_CHUNK = `
  SELECT
    id,
    document_id AS documentId,
    course_id AS courseId,
    version,
    ordinal,
    page_start AS pageStart,
    page_end AS pageEnd,
    section_path AS sectionPath,
    text,
    token_count AS tokenCount,
    content_hash AS contentHash,
    parent_chunk_id AS parentChunkId,
    embedding,
    embedding_model AS embeddingModel,
    embedding_dim AS embeddingDim,
    source_kind AS sourceKind,
    time_start_sec AS timeStartSec,
    time_end_sec AS timeEndSec,
    aligned_document_id AS alignedDocumentId
  FROM chunks
`;

const SELECT_CHUNK_WITHOUT_EMBEDDING = `
  SELECT
    id,
    document_id AS documentId,
    course_id AS courseId,
    version,
    ordinal,
    page_start AS pageStart,
    page_end AS pageEnd,
    section_path AS sectionPath,
    text,
    token_count AS tokenCount,
    content_hash AS contentHash,
    parent_chunk_id AS parentChunkId,
    NULL AS embedding,
    embedding_model AS embeddingModel,
    embedding_dim AS embeddingDim,
    source_kind AS sourceKind,
    time_start_sec AS timeStartSec,
    time_end_sec AS timeEndSec,
    aligned_document_id AS alignedDocumentId
  FROM chunks
`;

const retrievalScopeCache = new WeakMap<Db, Map<string, RetrievalScopeProfile>>();

/** 文档分块/版本变更时使对应数据库连接实例的检索语料画像缓存失效。 */
export function invalidateRetrievalScopeCache(db: Db): void {
  retrievalScopeCache.delete(db);
}

/**
 * 幂等写入某版本的 chunks：先按旧 rowid 精确清 FTS、删旧行，再整体插入（同一事务）。
 * 版本内重建不会产生重复行，也不会留下孤儿 FTS 行（docs/DESIGN.md §16）。
 */
export function replaceVersion(
  db: Db,
  params: {
    documentId: string;
    courseId: string;
    version: number;
    chunks: readonly ChunkInput[];
  },
): number {
  const { documentId, courseId, version, chunks } = params;
  const insert = db.prepare(`
    INSERT INTO chunks (
      id, document_id, course_id, version, ordinal, page_start, page_end,
      section_path, text, token_count, content_hash, parent_chunk_id,
      embedding, embedding_model, embedding_dim,
      source_kind, time_start_sec, time_end_sec, aligned_document_id
    ) VALUES (
      @id, @documentId, @courseId, @version, @ordinal, @pageStart, @pageEnd,
      @sectionPath, @text, @tokenCount, @contentHash, @parentChunkId,
      @embedding, @embeddingModel, @embeddingDim,
      @sourceKind, @timeStartSec, @timeEndSec, @alignedDocumentId
    )
  `);
  const insertFts = prepareChunkFtsInserter(db);

  db.transaction(() => {
    const oldRows = db
      .prepare("SELECT rowid AS rowid FROM chunks WHERE document_id = ? AND version = ?")
      .all(documentId, version) as { rowid: number }[];
    deleteChunkFtsRows(
      db,
      oldRows.map((row) => row.rowid),
    );
    db.prepare("DELETE FROM chunks WHERE document_id = ? AND version = ?").run(documentId, version);

    for (const chunk of chunks) {
      const embedding = chunk.embedding ?? null;
      const result = insert.run({
        id: chunk.id,
        documentId,
        courseId,
        version,
        ordinal: chunk.ordinal,
        pageStart: chunk.pageStart,
        pageEnd: chunk.pageEnd,
        sectionPath: chunk.sectionPath ?? null,
        text: chunk.text,
        tokenCount: chunk.tokenCount,
        contentHash: chunk.contentHash,
        parentChunkId: chunk.parentChunkId ?? null,
        embedding: embedding ? encodeVector(embedding) : null,
        embeddingModel: chunk.embeddingModel ?? null,
        embeddingDim: embedding ? embedding.length : null,
        sourceKind: chunk.sourceKind ?? "slide",
        timeStartSec: chunk.timeStartSec ?? null,
        timeEndSec: chunk.timeEndSec ?? null,
        alignedDocumentId: chunk.alignedDocumentId ?? null,
      });
      insertFts(Number(result.lastInsertRowid), chunk.text);
    }
  })();
  invalidateRetrievalScopeCache(db);
  return chunks.length;
}

export function getVersionChunks(
  db: Db,
  documentId: string,
  version: number,
  options: { includeEmbedding?: boolean } = {},
): StoredChunk[] {
  const selectSql = options.includeEmbedding === false ? SELECT_CHUNK_WITHOUT_EMBEDDING : SELECT_CHUNK;
  const rows = db
    .prepare(`${selectSql} WHERE document_id = ? AND version = ? ORDER BY ordinal ASC`)
    .all(documentId, version) as ChunkRow[];
  return rows.map(mapChunk);
}

export function countVersionChunks(db: Db, documentId: string, version: number): number {
  const row = db
    .prepare("SELECT COUNT(*) AS total FROM chunks WHERE document_id = ? AND version = ?")
    .get(documentId, version) as { total: number };
  return row.total;
}

/** 删除某版本：先取 rowid 清 FTS，再删 chunks（docs/DESIGN.md §16）。 */
export function deleteVersion(db: Db, documentId: string, version: number): void {
  db.transaction(() => {
    const rows = db
      .prepare("SELECT rowid AS rowid FROM chunks WHERE document_id = ? AND version = ?")
      .all(documentId, version) as { rowid: number }[];
    deleteChunkFtsRows(
      db,
      rows.map((row) => row.rowid),
    );
    db.prepare("DELETE FROM chunks WHERE document_id = ? AND version = ?").run(documentId, version);
  })();
  invalidateRetrievalScopeCache(db);
}

export function deleteDocumentChunks(db: Db, documentId: string): void {
  db.transaction(() => {
    const rows = db
      .prepare("SELECT rowid AS rowid FROM chunks WHERE document_id = ?")
      .all(documentId) as { rowid: number }[];
    deleteChunkFtsRows(
      db,
      rows.map((row) => row.rowid),
    );
    db.prepare("DELETE FROM chunks WHERE document_id = ?").run(documentId);
  })();
  invalidateRetrievalScopeCache(db);
}

export function nextVersion(db: Db, documentId: string): number {
  const row = db
    .prepare("SELECT COALESCE(MAX(version), 0) + 1 AS next FROM chunks WHERE document_id = ?")
    .get(documentId) as { next: number };
  return row.next;
}

export function listVersions(db: Db, documentId: string): number[] {
  const rows = db
    .prepare("SELECT DISTINCT version FROM chunks WHERE document_id = ? ORDER BY version ASC")
    .all(documentId) as { version: number }[];
  return rows.map((row) => row.version);
}

export type ChunkHitMetadata = Omit<ChunkHit, "score" | "matchedBy">;

/** outline 档所需的章节行：文档标题 + 页码 + section_path + 原文。 */
export interface OutlineChunkRow {
  chunkId: string;
  documentId: string;
  courseId: string;
  documentTitle: string;
  pageStart: number;
  pageEnd: number;
  sectionPath: string | null;
  text: string;
  ordinal: number;
}

/**
 * 读取课程（可选限定文档）下所有 active_version 的 chunk，按文档创建序 + ordinal 排序。
 *
 * - 不按 `documents.status` 过滤：重建 / 失败期间旧 active_version 仍需可检索（既有约定）；
 * - `documentIds` 为空数组时返回 `[]`，避免拼出非法的 `IN ()`；
 * - outline 档不走向量 / BM25 / 重排，只按文档顺序取原文（docs/ISSUES.md I-04）。
 */
export function listActiveChunksForOutline(
  db: Db,
  params: { courseId: string; documentIds?: readonly string[] },
  limit = 2000,
): OutlineChunkRow[] {
  const documentIds = params.documentIds;
  if (documentIds !== undefined && documentIds.length === 0) return [];

  // SQLite 的负数 LIMIT 表示"不限制"，这里显式收敛，防止调用方传 0 / 负数时拉全表。
  const effectiveLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 2000;
  if (effectiveLimit === 0) return [];

  const conditions = ["c.course_id = ?", "c.version = d.active_version"];
  const values: (string | number)[] = [params.courseId];
  if (documentIds !== undefined) {
    const placeholders = documentIds.map(() => "?").join(", ");
    conditions.push(`c.document_id IN (${placeholders})`);
    values.push(...documentIds);
  } else {
    // 课程级大纲跳过已关联主 PDF 或多/自动对齐的课堂实录，避免稀释主课件大纲配额或拉低页覆盖率；显式指定文档时仍可查看。
    conditions.push(
      "NOT (d.kind = 'transcript' AND (d.linked_document_id IS NOT NULL OR d.alignment_mode IN ('multi', 'auto')))",
    );
  }
  values.push(effectiveLimit);

  return db
    .prepare(
      `SELECT
         c.id AS chunkId,
         c.document_id AS documentId,
         c.course_id AS courseId,
         d.title AS documentTitle,
         c.page_start AS pageStart,
         c.page_end AS pageEnd,
         c.section_path AS sectionPath,
         c.text AS text,
         c.ordinal AS ordinal
       FROM chunks c
       JOIN documents d ON d.id = c.document_id
       WHERE ${conditions.join(" AND ")}
       ORDER BY d.created_at ASC, c.ordinal ASC
       LIMIT ?`,
    )
    .all(...values) as OutlineChunkRow[];
}

/** outline 全页标题骨架所需的每页首块行（ADR-017）。 */
export interface OutlinePageChunkRow {
  chunkId: string;
  documentId: string;
  courseId: string;
  documentTitle: string;
  pageCount: number | null;
  pageStart: number;
  pageEnd: number;
  sectionPath: string | null;
  text: string;
  ordinal: number;
}

/**
 * 查询每份文档中每一页的第一个 active_version chunk（按 `(document_id, page_start)` 取最小 `ordinal`）。
 *
 * - 供 `retrieval/outline.ts` 构造全页标题骨架（ADR-017）；
 * - 严格按 `chunks.version = documents.active_version` 过滤，不按 `documents.status` 过滤；
 * - 按文档创建序 + 页码升序返回。
 */
export function listFirstActiveChunkPerPage(
  db: Db,
  params: { courseId: string; documentIds?: readonly string[] },
): OutlinePageChunkRow[] {
  const documentIds = params.documentIds;
  if (documentIds !== undefined && documentIds.length === 0) return [];

  const conditions = [
    "c.course_id = ?",
    "c.version = d.active_version",
    // ADR-021 / ADR-031：已关联主 PDF 或多/自动对齐的课堂实录在大纲骨架中跳过，避免与主课件重复列页；独立转录稿照常保留。
    "NOT (d.kind = 'transcript' AND (d.linked_document_id IS NOT NULL OR d.alignment_mode IN ('multi', 'auto')))",
  ];
  const values: (string | number)[] = [params.courseId];
  if (documentIds !== undefined) {
    const placeholders = documentIds.map(() => "?").join(", ");
    conditions.push(`c.document_id IN (${placeholders})`);
    values.push(...documentIds);
  }

  return db
    .prepare(
      `WITH ranked AS (
         SELECT
           c.id AS chunkId,
           c.document_id AS documentId,
           c.course_id AS courseId,
           d.title AS documentTitle,
           d.page_count AS pageCount,
           d.created_at AS docCreatedAt,
           c.page_start AS pageStart,
           c.page_end AS pageEnd,
           c.section_path AS sectionPath,
           c.text AS text,
           c.ordinal AS ordinal,
           ROW_NUMBER() OVER (
             PARTITION BY c.document_id, c.page_start
             ORDER BY c.ordinal ASC
           ) AS rn
         FROM chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE ${conditions.join(" AND ")}
       )
       SELECT
         chunkId,
         documentId,
         courseId,
         documentTitle,
         pageCount,
         pageStart,
         pageEnd,
         sectionPath,
         text,
         ordinal
       FROM ranked
       WHERE rn = 1
       ORDER BY docCreatedAt ASC, documentId ASC, pageStart ASC, ordinal ASC`,
    )
    .all(...values) as OutlinePageChunkRow[];
}

interface RawChunkHitMetadataRow {
  chunkId: string;
  parentChunkId: string | null;
  documentId: string;
  courseId: string;
  documentTitle: string;
  pageStart: number;
  pageEnd: number;
  sectionPath: string | null;
  text: string;
  sourceKind: ChunkSourceKind;
  alignedDocumentId: string | null;
  alignedDocumentTitle: string | null;
  timeStartSec: number | null;
  timeEndSec: number | null;
}

function mapHitMetadata(row: RawChunkHitMetadataRow): ChunkHitMetadata {
  return {
    chunkId: row.chunkId,
    ...(row.parentChunkId ? { parentChunkId: row.parentChunkId } : {}),
    documentId: row.documentId,
    courseId: row.courseId,
    documentTitle: row.documentTitle,
    pageStart: row.pageStart,
    pageEnd: row.pageEnd,
    ...(row.sectionPath ? { sectionPath: row.sectionPath } : {}),
    text: row.text,
    sourceKind: row.sourceKind,
    ...(row.alignedDocumentId ? { alignedDocumentId: row.alignedDocumentId } : {}),
    ...(row.alignedDocumentTitle !== null ? { alignedDocumentTitle: row.alignedDocumentTitle } : {}),
    ...(row.timeStartSec !== null ? { timeStartSec: row.timeStartSec } : {}),
    ...(row.timeEndSec !== null ? { timeEndSec: row.timeEndSec } : {}),
  };
}

/**
 * 向量检索 / 引用校验池补齐完整 chunk 原文与展示元数据。
 * 限定 active_version，但不按 status 过滤：重建期间 / 失败后旧版本仍可检索。
 */
export function getActiveHitMetadata(
  db: Db,
  chunkIds: readonly string[],
  courseId: string,
): ChunkHitMetadata[] {
  if (chunkIds.length === 0) return [];
  const uniqueIds = [...new Set(chunkIds)];
  const placeholders = uniqueIds.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `SELECT
         c.id AS chunkId,
         c.parent_chunk_id AS parentChunkId,
         c.document_id AS documentId,
         c.course_id AS courseId,
         d.title AS documentTitle,
         c.page_start AS pageStart,
         c.page_end AS pageEnd,
         c.section_path AS sectionPath,
         c.text AS text,
         c.source_kind AS sourceKind,
         c.aligned_document_id AS alignedDocumentId,
         ld.title AS alignedDocumentTitle,
         c.time_start_sec AS timeStartSec,
         c.time_end_sec AS timeEndSec
       FROM chunks c
       JOIN documents d ON d.id = c.document_id
       LEFT JOIN documents ld ON ld.id = c.aligned_document_id
       WHERE c.id IN (${placeholders})
         AND c.course_id = ?
         AND c.version = d.active_version`,
    )
    .all(...uniqueIds, courseId) as RawChunkHitMetadataRow[];
  return rows.map(mapHitMetadata);
}

/**
 * 按页查询覆盖指定页码的 active_version chunks（ADR-012：供 read_page 工具对齐 chunkId 坐标系）。
 * 按 ordinal 升序返回，保证跨页滚动块阅读顺序自然。
 */
export function listActiveChunksByPage(
  db: Db,
  params: { courseId: string; documentId: string; page: number },
): ChunkHitMetadata[] {
  if (!Number.isFinite(params.page) || params.page <= 0) return [];
  const page = Math.floor(params.page);
  const rows = db
    .prepare(
      `SELECT
         c.id AS chunkId,
         c.parent_chunk_id AS parentChunkId,
         c.document_id AS documentId,
         c.course_id AS courseId,
         d.title AS documentTitle,
         c.page_start AS pageStart,
         c.page_end AS pageEnd,
         c.section_path AS sectionPath,
         c.text AS text,
         c.source_kind AS sourceKind,
         c.aligned_document_id AS alignedDocumentId,
         ld.title AS alignedDocumentTitle,
         c.time_start_sec AS timeStartSec,
         c.time_end_sec AS timeEndSec
       FROM chunks c
       JOIN documents d ON d.id = c.document_id
       LEFT JOIN documents ld ON ld.id = c.aligned_document_id
       WHERE c.course_id = ?
         AND c.document_id = ?
         AND c.version = d.active_version
         AND c.page_start <= ?
         AND c.page_end >= ?
       ORDER BY c.ordinal ASC`,
    )
    .all(params.courseId, params.documentId, page, page) as RawChunkHitMetadataRow[];
  return rows.map(mapHitMetadata);
}

/**
 * 按页码范围查询覆盖 `[pageStart, pageEnd]` 的 active_version chunks（ADR-031）：
 * - 优先返回主文档自身页码重叠的 chunks；
 * - 可选一并附加 `aligned_document_id = documentId` 且页码重叠的课堂实录 chunks；
 * - 严格过滤 `chunks.version = documents.active_version`，供主动看课「问本页 / 考我本页 / 导读本节」锚定。
 */
export function listActiveChunksByPageRange(
  db: Db,
  params: {
    courseId: string;
    documentId: string;
    pageStart: number;
    pageEnd: number;
    includeAlignedTranscripts?: boolean;
    limit?: number;
  },
): ChunkHitMetadata[] {
  if (!Number.isFinite(params.pageStart) || !Number.isFinite(params.pageEnd)) return [];
  const start = Math.max(1, Math.floor(params.pageStart));
  const end = Math.max(start, Math.floor(params.pageEnd));
  const limit = Math.max(1, Math.min(50, Math.floor(params.limit ?? 12)));

  const selectCols = `
    SELECT
      c.id AS chunkId,
      c.parent_chunk_id AS parentChunkId,
      c.document_id AS documentId,
      c.course_id AS courseId,
      d.title AS documentTitle,
      c.page_start AS pageStart,
      c.page_end AS pageEnd,
      c.section_path AS sectionPath,
      c.text AS text,
      c.source_kind AS sourceKind,
      c.aligned_document_id AS alignedDocumentId,
      ld.title AS alignedDocumentTitle,
      c.time_start_sec AS timeStartSec,
      c.time_end_sec AS timeEndSec
    FROM chunks c
    JOIN documents d ON d.id = c.document_id
    LEFT JOIN documents ld ON ld.id = c.aligned_document_id
  `;

  const mainRows = db
    .prepare(
      `${selectCols}
       WHERE c.course_id = ?
         AND c.document_id = ?
         AND c.version = d.active_version
         AND c.page_start <= ?
         AND c.page_end >= ?
       ORDER BY c.ordinal ASC
       LIMIT ?`,
    )
    .all(params.courseId, params.documentId, end, start, limit) as RawChunkHitMetadataRow[];

  if (params.includeAlignedTranscripts === false || mainRows.length >= limit) {
    return mainRows.map(mapHitMetadata);
  }

  const remaining = limit - mainRows.length;
  const transcriptRows = db
    .prepare(
      `${selectCols}
       WHERE c.course_id = ?
         AND c.aligned_document_id = ?
         AND c.source_kind = 'transcript'
         AND c.version = d.active_version
         AND c.page_start <= ?
         AND c.page_end >= ?
       ORDER BY c.ordinal ASC
       LIMIT ?`,
    )
    .all(params.courseId, params.documentId, end, start, remaining) as RawChunkHitMetadataRow[];

  return [...mainRows, ...transcriptRows].map(mapHitMetadata);
}

/**
 * 读取指定文档列表当前 `active_version` 的页级归一化平均向量（ADR-031）：
 * - 键为 `${documentId}:${pageStart}`；
 * - 供课堂实录跨语种对齐复用已有 PDF 嵌入向量（零额外嵌入 API 成本）。
 */
export function listActivePageEmbeddings(
  db: Db,
  documentIds: readonly string[],
): Map<string, number[]> {
  const result = new Map<string, number[]>();
  const uniqueIds = [...new Set(documentIds.filter((id) => id.trim().length > 0))];
  if (uniqueIds.length === 0) return result;
  const placeholders = uniqueIds.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `SELECT
         c.document_id AS documentId,
         c.page_start AS pageStart,
         c.embedding AS embedding
       FROM chunks c
       JOIN documents d ON d.id = c.document_id
       WHERE c.document_id IN (${placeholders})
         AND c.version = d.active_version
         AND c.embedding IS NOT NULL
       ORDER BY c.document_id ASC, c.page_start ASC, c.ordinal ASC`,
    )
    .all(...uniqueIds) as { documentId: string; pageStart: number; embedding: Buffer }[];

  const accumulators = new Map<string, { sum: number[]; count: number }>();
  for (const row of rows) {
    const vec = decodeVector(row.embedding);
    if (vec.length === 0) continue;
    const key = `${row.documentId}:${row.pageStart}`;
    const existing = accumulators.get(key);
    if (!existing) {
      accumulators.set(key, { sum: [...vec], count: 1 });
    } else if (existing.sum.length === vec.length) {
      for (let i = 0; i < vec.length; i += 1) {
        existing.sum[i] = existing.sum[i]! + vec[i]!;
      }
      existing.count += 1;
    }
  }

  for (const [key, acc] of accumulators.entries()) {
    let normSq = 0;
    for (let i = 0; i < acc.sum.length; i += 1) {
      const avg = acc.sum[i]! / acc.count;
      acc.sum[i] = avg;
      normSq += avg * avg;
    }
    const norm = Math.sqrt(normSq);
    if (norm > 0) {
      result.set(
        key,
        acc.sum.map((v) => v / norm),
      );
    }
  }

  return result;
}

/** 课堂实录对齐诊断所需的活跃 chunk 行（P1-2.5 只读核验用）。 */
export interface ActiveTranscriptChunkRow {
  chunkId: string;
  documentId: string;
  documentTitle: string;
  linkedDocumentId: string | null;
  pageStart: number;
  pageEnd: number;
  sourceKind: ChunkSourceKind;
  alignedDocumentId: string | null;
  timeStartSec: number | null;
  timeEndSec: number | null;
}

/**
 * 查询指定课程下所有活跃转录稿 chunk（`chunks.version = documents.active_version`），
 * 供 `--alignment-check` 只读统计对齐块占比、覆盖主课件页数与时间戳覆盖率。
 */
export function listActiveTranscriptChunksByCourse(
  db: Db,
  courseId: string,
): ActiveTranscriptChunkRow[] {
  return db
    .prepare(
      `SELECT
         c.id AS chunkId,
         c.document_id AS documentId,
         d.title AS documentTitle,
         d.linked_document_id AS linkedDocumentId,
         c.page_start AS pageStart,
         c.page_end AS pageEnd,
         c.source_kind AS sourceKind,
         c.aligned_document_id AS alignedDocumentId,
         c.time_start_sec AS timeStartSec,
         c.time_end_sec AS timeEndSec
       FROM chunks c
       JOIN documents d ON d.id = c.document_id
       WHERE c.course_id = ?
         AND c.version = d.active_version
         AND (d.kind = 'transcript' OR c.source_kind = 'transcript')
       ORDER BY d.created_at ASC, c.ordinal ASC`,
    )
    .all(courseId) as ActiveTranscriptChunkRow[];
}

/** 检索范围的轻量语料画像：用于按需跨语种查询扩展与多源主辅保底配额（ADR-024 / I-36 / I-45）。 */
export interface RetrievalScopeProfile {
  hasAnyChunks: boolean;
  hasLatinContent: boolean;
  hasSlide: boolean;
  hasTranscript: boolean;
}

function textHasSubstantialLatin(text: string): boolean {
  const words = text.match(/[A-Za-z]{3,}/gu);
  if (words && words.length >= 4) return true;
  const latinLetters = (text.match(/[A-Za-z]/gu) ?? []).length;
  if (latinLetters < 12) return false;
  const cjkChars = (text.match(/[\u3400-\u9fff]/gu) ?? []).length;
  return latinLetters / (latinLetters + cjkChars) >= 0.3;
}

/**
 * 探测当前检索范围的 active_version 语料特征（所有 SQLite 查询统一收口在 db/）：
 * - 是否存在任何活跃块；
 * - 是否同时包含 `slide` 与 `transcript` 双源；
 * - 采样检查是否包含英文/拉丁课件内容（用于中文提问按需触发双语术语扩展）。
 */
export function inspectRetrievalScope(
  db: Db,
  params: {
    courseId: string;
    documentIds?: readonly string[];
    sourceKinds?: readonly ChunkSourceKind[];
  },
): RetrievalScopeProfile {
  if (params.documentIds !== undefined && params.documentIds.length === 0) {
    return { hasAnyChunks: false, hasLatinContent: false, hasSlide: false, hasTranscript: false };
  }
  if (params.sourceKinds !== undefined && params.sourceKinds.length === 0) {
    return { hasAnyChunks: false, hasLatinContent: false, hasSlide: false, hasTranscript: false };
  }

  const cacheKey = `${params.courseId}|${
    params.documentIds ? [...new Set(params.documentIds)].sort().join(",") : "*"
  }|${params.sourceKinds ? [...new Set(params.sourceKinds)].sort().join(",") : "*"}`;
  let dbCache = retrievalScopeCache.get(db);
  const cached = dbCache?.get(cacheKey);
  if (cached) return cached;

  const conditions = ["c.course_id = ?", "c.version = d.active_version"];
  const values: string[] = [params.courseId];
  if (params.documentIds !== undefined) {
    const placeholders = params.documentIds.map(() => "?").join(", ");
    conditions.push(`c.document_id IN (${placeholders})`);
    values.push(...params.documentIds);
  }
  if (params.sourceKinds !== undefined) {
    const placeholders = params.sourceKinds.map(() => "?").join(", ");
    conditions.push(`c.source_kind IN (${placeholders})`);
    values.push(...params.sourceKinds);
  }
  const whereClause = conditions.join(" AND ");

  const kindRows = db
    .prepare(
      `SELECT DISTINCT c.source_kind AS sourceKind
       FROM chunks c
       JOIN documents d ON d.id = c.document_id
       WHERE ${whereClause}`,
    )
    .all(...values) as { sourceKind: ChunkSourceKind }[];

  if (kindRows.length === 0) {
    const empty: RetrievalScopeProfile = {
      hasAnyChunks: false,
      hasLatinContent: false,
      hasSlide: false,
      hasTranscript: false,
    };
    if (!dbCache) {
      dbCache = new Map();
      retrievalScopeCache.set(db, dbCache);
    }
    dbCache.set(cacheKey, empty);
    return empty;
  }

  const hasSlide = kindRows.some((row) => row.sourceKind !== "transcript");
  const hasTranscript = kindRows.some((row) => row.sourceKind === "transcript");

  const samples = db
    .prepare(
      `SELECT c.text AS text, d.title AS title
       FROM chunks c
       JOIN documents d ON d.id = c.document_id
       WHERE ${whereClause}
       LIMIT 24`,
    )
    .all(...values) as { text: string; title: string }[];

  const hasLatinContent = samples.some(
    (row) => textHasSubstantialLatin(row.text) || textHasSubstantialLatin(row.title),
  );

  const profile: RetrievalScopeProfile = {
    hasAnyChunks: true,
    hasLatinContent,
    hasSlide,
    hasTranscript,
  };
  if (!dbCache) {
    dbCache = new Map();
    retrievalScopeCache.set(db, dbCache);
  }
  dbCache.set(cacheKey, profile);
  return profile;
}
