import type {
  Document,
  DocumentKind,
  DocumentStatus,
  SummaryStatus,
  TranscriptAlignmentMode,
} from "@study-agent/shared";

import { newId, nowIso } from "../../utils/id.js";
import type { Db } from "../connection.js";
import { deleteChunkFtsRows } from "../fts.js";
import { invalidateRetrievalScopeCache } from "./chunk-repo.js";

interface DocumentRow {
  id: string;
  courseId: string;
  title: string;
  kind: DocumentKind;
  sourcePath: string;
  status: DocumentStatus;
  activeVersion: number;
  pageCount: number | null;
  error: string | null;
  warning: string | null;
  summaryStatus: SummaryStatus;
  summaryError: string | null;
  linkedDocumentId: string | null;
  alignmentMode: TranscriptAlignmentMode | null;
  linkedDocumentIdsJson: string | null;
  visionPagesJson: string | null;
  noteRef: string | null;
  noteContentHash: string | null;
  createdAt: string;
  updatedAt: string;
}

function parseVisionPagesJson(raw: string | null): number[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const pages = parsed.filter(
      (item): item is number => typeof item === "number" && Number.isInteger(item) && item > 0,
    );
    return pages.length > 0 ? pages : null;
  } catch {
    return null;
  }
}

function serializeVisionPages(visionPages: readonly number[] | null | undefined): string | null {
  if (!visionPages || visionPages.length === 0) return null;
  const normalized = [
    ...new Set(visionPages.filter((page) => Number.isInteger(page) && page > 0)),
  ].sort((left, right) => left - right);
  return normalized.length > 0 ? JSON.stringify(normalized) : null;
}

function parseLinkedDocumentIdsJson(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const ids = [
      ...new Set(
        parsed
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter((item) => item.length > 0),
      ),
    ];
    return ids.length > 0 ? ids : null;
  } catch {
    return null;
  }
}

function serializeLinkedDocumentIds(
  ids: readonly string[] | null | undefined,
): string | null {
  if (!ids || ids.length === 0) return null;
  const normalized = [
    ...new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0)),
  ];
  return normalized.length > 0 ? JSON.stringify(normalized) : null;
}

function normalizeAlignmentMode(
  raw: string | null,
  kind: DocumentKind,
  linkedDocumentId: string | null,
): TranscriptAlignmentMode | null {
  if (kind !== "transcript") return null;
  if (raw === "none" || raw === "single" || raw === "multi" || raw === "auto") {
    return raw;
  }
  return linkedDocumentId ? "single" : "none";
}

function mapDocument(row: DocumentRow): Document {
  return {
    id: row.id,
    courseId: row.courseId,
    title: row.title,
    kind: row.kind,
    sourcePath: row.sourcePath,
    status: row.status,
    activeVersion: row.activeVersion,
    pageCount: row.pageCount,
    error: row.error,
    warning: row.warning,
    summaryStatus: row.summaryStatus,
    summaryError: row.summaryError,
    linkedDocumentId: row.linkedDocumentId,
    alignmentMode: normalizeAlignmentMode(row.alignmentMode, row.kind, row.linkedDocumentId),
    linkedDocumentIds: parseLinkedDocumentIdsJson(row.linkedDocumentIdsJson),
    visionPages: parseVisionPagesJson(row.visionPagesJson),
    noteRef: row.noteRef,
    noteContentHash: row.noteContentHash,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const SELECT_DOCUMENT = `
  SELECT
    id,
    course_id AS courseId,
    title,
    kind,
    source_path AS sourcePath,
    status,
    active_version AS activeVersion,
    page_count AS pageCount,
    error,
    warning,
    summary_status AS summaryStatus,
    summary_error AS summaryError,
    linked_document_id AS linkedDocumentId,
    alignment_mode AS alignmentMode,
    linked_document_ids_json AS linkedDocumentIdsJson,
    vision_pages_json AS visionPagesJson,
    note_ref AS noteRef,
    note_content_hash AS noteContentHash,
    created_at AS createdAt,
    updated_at AS updatedAt
  FROM documents
`;

export interface CreateDocumentInput {
  id?: string;
  courseId: string;
  title: string;
  kind: DocumentKind;
  sourcePath: string;
  status?: DocumentStatus;
  pageCount?: number | null;
  linkedDocumentId?: string | null;
  alignmentMode?: TranscriptAlignmentMode | null;
  linkedDocumentIds?: readonly string[] | null;
  visionPages?: readonly number[] | null;
  noteRef?: string | null;
  noteContentHash?: string | null;
}

export function createDocument(db: Db, input: CreateDocumentInput): Document {
  const id = input.id ?? newId("doc");
  const now = nowIso();
  const alignmentMode =
    input.kind === "transcript"
      ? (input.alignmentMode ?? (input.linkedDocumentId ? "single" : "none"))
      : null;
  db.prepare(
    `INSERT INTO documents
       (id, course_id, title, kind, source_path, status, active_version, page_count, error, warning, linked_document_id, alignment_mode, linked_document_ids_json, vision_pages_json, note_ref, note_content_hash, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.courseId,
    input.title,
    input.kind,
    input.sourcePath,
    input.status ?? "queued",
    1,
    input.pageCount ?? null,
    null,
    null,
    input.linkedDocumentId ?? null,
    alignmentMode,
    serializeLinkedDocumentIds(input.linkedDocumentIds),
    serializeVisionPages(input.visionPages),
    input.noteRef ?? null,
    input.noteContentHash ?? null,
    now,
    now,
  );
  const created = getDocument(db, id);
  if (!created) throw new Error(`文档写入后读取失败：${id}`);
  return created;
}

export function getDocument(db: Db, id: string): Document | null {
  const row = db.prepare(`${SELECT_DOCUMENT} WHERE id = ?`).get(id) as DocumentRow | undefined;
  return row ? mapDocument(row) : null;
}

export function listDocumentsByCourse(db: Db, courseId: string): Document[] {
  const rows = db.prepare(`${SELECT_DOCUMENT} WHERE course_id = ? ORDER BY created_at ASC`).all(
    courseId,
  ) as DocumentRow[];
  return rows.map(mapDocument);
}

/**
 * 查询课程（或指定文档子集）中已存在 active_version 索引块的文档（ADR-013）。
 *
 * - 用 EXISTS 关联 chunks，排除刚入队（queued）或首次解析即失败、尚无任何 chunk 的空文档；
 * - 不按 documents.status 过滤：重建索引期间或重建失败后，旧 active_version 仍可检索与翻页。
 */
export function listIndexedDocumentsByCourse(
  db: Db,
  params: { courseId: string; documentIds?: readonly string[] },
): Document[] {
  const { documentIds } = params;
  if (documentIds !== undefined && documentIds.length === 0) return [];
  const conditions = [
    "d.course_id = ?",
    "EXISTS (SELECT 1 FROM chunks c WHERE c.document_id = d.id AND c.version = d.active_version)",
  ];
  const values: string[] = [params.courseId];
  if (documentIds !== undefined) {
    const placeholders = documentIds.map(() => "?").join(", ");
    conditions.push(`d.id IN (${placeholders})`);
    values.push(...documentIds);
  }
  const rows = db
    .prepare(
      `SELECT
         d.id AS id,
         d.course_id AS courseId,
         d.title AS title,
         d.kind AS kind,
         d.source_path AS sourcePath,
         d.status AS status,
         d.active_version AS activeVersion,
         d.page_count AS pageCount,
         d.error AS error,
         d.warning AS warning,
         d.summary_status AS summaryStatus,
         d.summary_error AS summaryError,
         d.linked_document_id AS linkedDocumentId,
         d.alignment_mode AS alignmentMode,
         d.linked_document_ids_json AS linkedDocumentIdsJson,
         d.vision_pages_json AS visionPagesJson,
         d.note_ref AS noteRef,
         d.note_content_hash AS noteContentHash,
         d.created_at AS createdAt,
         d.updated_at AS updatedAt
       FROM documents d
       WHERE ${conditions.join(" AND ")}
       ORDER BY d.created_at ASC`,
    )
    .all(...values) as DocumentRow[];
  return rows.map(mapDocument);
}

export function updateDocumentStatus(
  db: Db,
  id: string,
  status: DocumentStatus,
  error: string | null = null,
  warning: string | null = null,
): void {
  db.prepare(
    "UPDATE documents SET status = ?, error = ?, warning = ?, updated_at = ? WHERE id = ?",
  ).run(status, error, warning, nowIso(), id);
}

/** 更新文档 W1 摘要树异步构建状态（ADR-014，独立于文档主 status）。 */
export function updateDocumentSummaryStatus(
  db: Db,
  id: string,
  summaryStatus: SummaryStatus,
  summaryError: string | null = null,
): void {
  db.prepare(
    "UPDATE documents SET summary_status = ?, summary_error = ?, updated_at = ? WHERE id = ?",
  ).run(summaryStatus, summaryError, nowIso(), id);
}

/** 启动时查询遗留的未完成摘要任务（queued / building），交由后台摘要队列重入队。 */
export function listPendingSummaryDocuments(db: Db): Document[] {
  const rows = db
    .prepare(
      `${SELECT_DOCUMENT} WHERE summary_status IN ('queued', 'building') ORDER BY created_at ASC`,
    )
    .all() as DocumentRow[];
  return rows.map(mapDocument);
}

/** 启动时把非终态文档重新入队（failed 是终态，需显式重试）。 */
export function listNonTerminalDocuments(db: Db): Document[] {
  const rows = db
    .prepare(
      `${SELECT_DOCUMENT} WHERE status NOT IN ('ready', 'failed') ORDER BY created_at ASC`,
    )
    .all() as DocumentRow[];
  return rows.map(mapDocument);
}

/** 持久化用户显式指定的强制视觉增强页码列表（ADR-021，传 null 或空数组则清空）。 */
export function updateDocumentVisionPages(
  db: Db,
  id: string,
  visionPages: readonly number[] | null,
): void {
  db.prepare("UPDATE documents SET vision_pages_json = ?, updated_at = ? WHERE id = ?").run(
    serializeVisionPages(visionPages),
    nowIso(),
    id,
  );
}

/** 查询关联到指定主课件 PDF 的全部课堂转录稿文档（ADR-021）。 */
export function listLinkedTranscripts(db: Db, pdfDocumentId: string): Document[] {
  const rows = db
    .prepare(
      `${SELECT_DOCUMENT} WHERE linked_document_id = ? AND kind = 'transcript' ORDER BY created_at ASC`,
    )
    .all(pdfDocumentId) as DocumentRow[];
  return rows.map(mapDocument);
}

export function setDocumentPageCount(db: Db, id: string, pageCount: number | null): void {
  db.prepare("UPDATE documents SET page_count = ?, updated_at = ? WHERE id = ?").run(
    pageCount,
    nowIso(),
    id,
  );
}

/** 按课程与逻辑笔记引用（`<mountId>:<relativePath>`）查找已同步文档（ADR-019 二期）。 */
export function findDocumentByNoteRef(
  db: Db,
  courseId: string,
  noteRef: string,
): Document | null {
  const row = db
    .prepare(`${SELECT_DOCUMENT} WHERE course_id = ? AND note_ref = ? LIMIT 1`)
    .get(courseId, noteRef) as DocumentRow | undefined;
  return row ? mapDocument(row) : null;
}

/** 更新已同步笔记文档的 SHA-256 内容哈希（ADR-019 二期）。 */
export function updateDocumentNoteHash(db: Db, id: string, hash: string | null): void {
  db.prepare("UPDATE documents SET note_content_hash = ?, updated_at = ? WHERE id = ?").run(
    hash,
    nowIso(),
    id,
  );
}

export interface UpdateDocumentMetaPatch {
  title?: string;
  linkedDocumentId?: string | null;
  alignmentMode?: TranscriptAlignmentMode | null;
  linkedDocumentIds?: readonly string[] | null;
}

/** 更新文档标题或课堂实录对齐配置（P1.5 Stage 4 / ADR-027 / ADR-031）。 */
export function updateDocumentMeta(
  db: Db,
  id: string,
  patch: UpdateDocumentMetaPatch,
): Document | null {
  const fields: string[] = [];
  const values: (string | null)[] = [];
  if (patch.title !== undefined) {
    fields.push("title = ?");
    values.push(patch.title);
  }
  if (patch.linkedDocumentId !== undefined) {
    fields.push("linked_document_id = ?");
    values.push(patch.linkedDocumentId);
  }
  if (patch.alignmentMode !== undefined) {
    fields.push("alignment_mode = ?");
    values.push(patch.alignmentMode);
  }
  if (patch.linkedDocumentIds !== undefined) {
    fields.push("linked_document_ids_json = ?");
    values.push(serializeLinkedDocumentIds(patch.linkedDocumentIds));
  }
  if (fields.length === 0) return getDocument(db, id);
  fields.push("updated_at = ?");
  values.push(nowIso(), id);
  const result = db
    .prepare(`UPDATE documents SET ${fields.join(", ")} WHERE id = ?`)
    .run(...values);
  if (result.changes === 0) return null;
  invalidateRetrievalScopeCache(db);
  return getDocument(db, id);
}

/**
 * 删除文档：FTS 没有 document_id 列，必须先按 rowid 清 FTS，
 * 再删 documents（chunks 由 ON DELETE CASCADE 处理）。
 */
export function deleteDocument(db: Db, id: string): boolean {
  const removed = db.transaction(() => {
    const rows = db
      .prepare("SELECT rowid AS rowid FROM chunks WHERE document_id = ?")
      .all(id) as { rowid: number }[];
    deleteChunkFtsRows(
      db,
      rows.map((row) => row.rowid),
    );
    const result = db.prepare("DELETE FROM documents WHERE id = ?").run(id);
    return result.changes > 0;
  })();
  if (removed) invalidateRetrievalScopeCache(db);
  return removed;
}
