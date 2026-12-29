import type {
  Citation,
  DocumentSummaryLevel,
  DocumentSummaryNode,
} from "@study-agent/shared";

import { newId, nowIso } from "../../utils/id.js";
import type { Db } from "../connection.js";
import { parseJsonArray } from "./json.js";

export interface DocumentSummaryNodeInput {
  id?: string;
  level: DocumentSummaryLevel;
  ordinal: number;
  title: string;
  pageStart: number;
  pageEnd: number;
  text: string;
  citations: readonly Citation[];
  chunkIds: readonly string[];
}

interface RawDocumentSummaryRow {
  id: string;
  documentId: string;
  courseId: string;
  version: number;
  level: DocumentSummaryLevel;
  ordinal: number;
  title: string;
  pageStart: number;
  pageEnd: number;
  text: string;
  citationsJson: string;
  chunkIdsJson: string;
  createdAt: string;
}

function mapSummaryRow(row: RawDocumentSummaryRow): DocumentSummaryNode {
  return {
    id: row.id,
    documentId: row.documentId,
    courseId: row.courseId,
    version: row.version,
    level: row.level,
    ordinal: row.ordinal,
    title: row.title,
    pageStart: row.pageStart,
    pageEnd: row.pageEnd,
    text: row.text,
    citations: parseJsonArray<Citation>(row.citationsJson),
    chunkIds: parseJsonArray<string>(row.chunkIdsJson),
    createdAt: row.createdAt,
  };
}

/**
 * 事务内按 `(document_id, version)` 幂等替换写入 W1 摘要树节点（ADR-014）。
 */
export function replaceDocumentSummaries(
  db: Db,
  params: {
    documentId: string;
    courseId: string;
    version: number;
    nodes: readonly DocumentSummaryNodeInput[];
  },
): number {
  const { documentId, courseId, version, nodes } = params;
  const createdAt = nowIso();
  const insert = db.prepare(`
    INSERT INTO document_summaries (
      id, document_id, course_id, version, level, ordinal,
      title, page_start, page_end, text, citations_json, chunk_ids_json, created_at
    ) VALUES (
      @id, @documentId, @courseId, @version, @level, @ordinal,
      @title, @pageStart, @pageEnd, @text, @citationsJson, @chunkIdsJson, @createdAt
    )
  `);

  db.transaction(() => {
    db.prepare("DELETE FROM document_summaries WHERE document_id = ? AND version = ?").run(
      documentId,
      version,
    );
    for (const node of nodes) {
      insert.run({
        id: node.id ?? newId("sum"),
        documentId,
        courseId,
        version,
        level: node.level,
        ordinal: node.ordinal,
        title: node.title,
        pageStart: node.pageStart,
        pageEnd: node.pageEnd,
        text: node.text,
        citationsJson: JSON.stringify(node.citations),
        chunkIdsJson: JSON.stringify(node.chunkIds),
        createdAt,
      });
    }
  })();
  return nodes.length;
}

/**
 * 查询课程（或指定文档范围）下当前 `active_version` 的 W1 摘要树节点（ADR-014）。
 *
 * 严格 `JOIN documents` 过滤 `document_summaries.version = documents.active_version`，
 * 绝不返回已被 `reindex` 淘汰的旧版本摘要。
 */
export function listActiveDocumentSummaries(
  db: Db,
  params: { courseId: string; documentIds?: readonly string[] },
): DocumentSummaryNode[] {
  const { documentIds } = params;
  if (documentIds !== undefined && documentIds.length === 0) return [];

  const conditions = ["s.course_id = ?", "s.version = d.active_version"];
  const values: string[] = [params.courseId];
  if (documentIds !== undefined) {
    const placeholders = documentIds.map(() => "?").join(", ");
    conditions.push(`s.document_id IN (${placeholders})`);
    values.push(...documentIds);
  }

  const rows = db
    .prepare(
      `SELECT
         s.id AS id,
         s.document_id AS documentId,
         s.course_id AS courseId,
         s.version AS version,
         s.level AS level,
         s.ordinal AS ordinal,
         s.title AS title,
         s.page_start AS pageStart,
         s.page_end AS pageEnd,
         s.text AS text,
         s.citations_json AS citationsJson,
         s.chunk_ids_json AS chunkIdsJson,
         s.created_at AS createdAt
       FROM document_summaries s
       JOIN documents d ON d.id = s.document_id
       WHERE ${conditions.join(" AND ")}
       ORDER BY d.created_at ASC, CASE s.level WHEN 'document' THEN 0 ELSE 1 END, s.ordinal ASC`,
    )
    .all(...values) as RawDocumentSummaryRow[];
  return rows.map(mapSummaryRow);
}

/** 查询单份文档当前 `active_version` 的 W1 摘要树节点。 */
export function listActiveSummariesByDocument(
  db: Db,
  documentId: string,
): DocumentSummaryNode[] {
  const rows = db
    .prepare(
      `SELECT
         s.id AS id,
         s.document_id AS documentId,
         s.course_id AS courseId,
         s.version AS version,
         s.level AS level,
         s.ordinal AS ordinal,
         s.title AS title,
         s.page_start AS pageStart,
         s.page_end AS pageEnd,
         s.text AS text,
         s.citations_json AS citationsJson,
         s.chunk_ids_json AS chunkIdsJson,
         s.created_at AS createdAt
       FROM document_summaries s
       JOIN documents d ON d.id = s.document_id
       WHERE s.document_id = ?
         AND s.version = d.active_version
       ORDER BY CASE s.level WHEN 'document' THEN 0 ELSE 1 END, s.ordinal ASC`,
    )
    .all(documentId) as RawDocumentSummaryRow[];
  return rows.map(mapSummaryRow);
}

/** 随版本清理删除不再保留的旧版本摘要节点。 */
export function deleteOldDocumentSummaries(
  db: Db,
  documentId: string,
  keepVersions: readonly number[],
): number {
  if (keepVersions.length === 0) {
    const result = db
      .prepare("DELETE FROM document_summaries WHERE document_id = ?")
      .run(documentId);
    return result.changes;
  }
  const unique = [...new Set(keepVersions)];
  const placeholders = unique.map(() => "?").join(", ");
  const result = db
    .prepare(
      `DELETE FROM document_summaries WHERE document_id = ? AND version NOT IN (${placeholders})`,
    )
    .run(documentId, ...unique);
  return result.changes;
}
