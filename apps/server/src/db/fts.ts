import type { ChunkHit, ChunkSourceKind } from "@study-agent/shared";

import { segmentForFts } from "../utils/segment.js";
import type { Db } from "./connection.js";

export interface FtsSearchOptions {
  query: string;
  courseId: string;
  /** 限定文档范围；缺省表示该课程内有 active_version 的全部文档。 */
  documentIds?: readonly string[];
  /** 限定 chunk 来源类型（评测对照过滤口，如仅检索 slide）；缺省不限。 */
  sourceKinds?: readonly ChunkSourceKind[];
  limit: number;
}

interface FtsRow {
  chunkId: string;
  documentId: string;
  courseId: string;
  documentTitle: string;
  pageStart: number;
  pageEnd: number;
  sectionPath: string | null;
  text: string;
  parentChunkId: string | null;
  sourceKind: ChunkSourceKind;
  alignedDocumentId: string | null;
  alignedDocumentTitle: string | null;
  timeStartSec: number | null;
  timeEndSec: number | null;
  rank: number;
}

export function insertChunkFts(db: Db, rowid: number, text: string): void {
  db.prepare("INSERT INTO chunks_fts(rowid, tokens) VALUES (?, ?)").run(rowid, segmentForFts(text));
}

/** 事务内批量写入 FTS 时复用单条预编译语句，避免每 chunk 重复 prepare SQL。 */
export function prepareChunkFtsInserter(db: Db): (rowid: number, text: string) => void {
  const statement = db.prepare("INSERT INTO chunks_fts(rowid, tokens) VALUES (?, ?)");
  return (rowid: number, text: string): void => {
    statement.run(rowid, segmentForFts(text));
  };
}

/** 按 rowid 精确删除：chunks_fts 没有 document_id 列（docs/DESIGN.md §16）。 */
export function deleteChunkFtsRows(db: Db, rowids: readonly number[]): void {
  if (rowids.length === 0) return;
  const statement = db.prepare("DELETE FROM chunks_fts WHERE rowid = ?");
  for (const rowid of rowids) statement.run(rowid);
}

/** 查询与索引共用 segmentForFts；OR 连接保证任意 bigram 命中即可召回。 */
export function buildFtsMatchQuery(text: string): string | null {
  const tokens = segmentForFts(text)
    .split(" ")
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return null;
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" OR ");
}

/**
 * FTS5 检索：rowid join chunks，限定 active_version。
 * 不按 documents.status 过滤，保证重建期间 / 重建失败后旧版本仍可检索；
 * 没有 chunk 的 queued/failed 文档自然不会命中。
 * 返回 score = -bm25（越大越相关）。
 */
export function searchFts(db: Db, options: FtsSearchOptions): ChunkHit[] {
  const match = buildFtsMatchQuery(options.query);
  if (!match) return [];
  if (options.sourceKinds !== undefined && options.sourceKinds.length === 0) return [];

  const params: (string | number)[] = [match, options.courseId];
  let documentFilter = "";
  if (options.documentIds && options.documentIds.length > 0) {
    const placeholders = options.documentIds.map(() => "?").join(", ");
    documentFilter = ` AND c.document_id IN (${placeholders})`;
    params.push(...options.documentIds);
  }
  let sourceKindFilter = "";
  if (options.sourceKinds && options.sourceKinds.length > 0) {
    const placeholders = options.sourceKinds.map(() => "?").join(", ");
    sourceKindFilter = ` AND c.source_kind IN (${placeholders})`;
    params.push(...options.sourceKinds);
  }
  params.push(options.limit);

  const rows = db
    .prepare(
      `
      SELECT
        c.id AS chunkId,
        c.document_id AS documentId,
        c.course_id AS courseId,
        d.title AS documentTitle,
        c.page_start AS pageStart,
        c.page_end AS pageEnd,
        c.section_path AS sectionPath,
        c.text AS text,
        c.parent_chunk_id AS parentChunkId,
        c.source_kind AS sourceKind,
        c.aligned_document_id AS alignedDocumentId,
        ld.title AS alignedDocumentTitle,
        c.time_start_sec AS timeStartSec,
        c.time_end_sec AS timeEndSec,
        bm25(chunks_fts) AS rank
      FROM chunks_fts
      JOIN chunks c ON c.rowid = chunks_fts.rowid
      JOIN documents d ON d.id = c.document_id
      LEFT JOIN documents ld ON ld.id = c.aligned_document_id
      WHERE chunks_fts MATCH ?
        AND c.course_id = ?
        AND c.version = d.active_version
        ${documentFilter}
        ${sourceKindFilter}
      ORDER BY rank
      LIMIT ?
      `,
    )
    .all(...params) as FtsRow[];

  return rows.map((row) => {
    const hit: ChunkHit = {
      chunkId: row.chunkId,
      documentId: row.documentId,
      courseId: row.courseId,
      documentTitle: row.documentTitle,
      pageStart: row.pageStart,
      pageEnd: row.pageEnd,
      text: row.text,
      score: -row.rank,
      matchedBy: "bm25",
      sourceKind: row.sourceKind,
    };
    if (row.sectionPath !== null) hit.sectionPath = row.sectionPath;
    if (row.parentChunkId !== null) hit.parentChunkId = row.parentChunkId;
    if (row.alignedDocumentId !== null) hit.alignedDocumentId = row.alignedDocumentId;
    if (row.alignedDocumentTitle !== null) hit.alignedDocumentTitle = row.alignedDocumentTitle;
    if (row.timeStartSec !== null) hit.timeStartSec = row.timeStartSec;
    if (row.timeEndSec !== null) hit.timeEndSec = row.timeEndSec;
    return hit;
  });
}
