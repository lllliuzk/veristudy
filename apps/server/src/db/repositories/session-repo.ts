import type {
  AnswerSegment,
  ChatMode,
  Citation,
  CoachTurnMeta,
  Grounding,
  Message,
  MessageRole,
} from "@study-agent/shared";

import { newId, nowIso } from "../../utils/id.js";
import type { Db } from "../connection.js";
import { safeParseJson } from "./json.js";

export interface SessionRecord {
  id: string;
  courseId: string | null;
  title: string | null;
  procedureId: string | null;
  createdAt: string;
  updatedAt: string;
}

interface SessionRow {
  id: string;
  courseId: string | null;
  title: string | null;
  procedureId: string | null;
  createdAt: string;
  updatedAt: string;
}

interface MessageRow {
  id: string;
  sessionId: string;
  role: MessageRole;
  content: string;
  citationsJson: string | null;
  grounding: Grounding | null;
  segmentsJson: string | null;
  evidenceJson: string | null;
  stopReason: string | null;
  mode: ChatMode | null;
  coachMetaJson: string | null;
  createdAt: string;
}

function parseCoachMetaJson(raw: string | null): CoachTurnMeta | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as CoachTurnMeta) : null;
  } catch {
    return null;
  }
}

export interface StoredMessage extends Message {
  id: string;
  sessionId: string;
  citations: Citation[] | null;
  grounding: Grounding | null;
  /** 段落级 grounding 标注（ADR-015）。 */
  segments: AnswerSegment[] | null;
  /** 本轮校验池 chunkId 列表，上限 60，供下一轮追问/续写沿用（ADR-018）。 */
  evidenceChunkIds: string[] | null;
  stopReason: string | null;
  /** 本条消息的交互模式（Stage 4 / ADR-020），旧记录为 null（等同 "chat"）。 */
  mode: ChatMode | null;
  /** 苏格拉底教练回合元数据（ADR-020，迁移 v9）；非 coach 消息或旧记录为 null。 */
  coachMeta: CoachTurnMeta | null;
  createdAt: string;
}

const SELECT_SESSION = `
  SELECT
    id,
    course_id AS courseId,
    title,
    procedure_id AS procedureId,
    created_at AS createdAt,
    updated_at AS updatedAt
  FROM sessions
`;

export function createSession(
  db: Db,
  input: { id?: string; courseId?: string | null; title?: string | null; procedureId?: string | null } = {},
): SessionRecord {
  const id = input.id ?? newId("session");
  const now = nowIso();
  db.prepare(
    "INSERT INTO sessions (id, course_id, title, procedure_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(id, input.courseId ?? null, input.title ?? null, input.procedureId ?? null, now, now);
  const created = getSession(db, id);
  if (!created) throw new Error(`会话写入后读取失败：${id}`);
  return created;
}

export function getSession(db: Db, id: string): SessionRecord | null {
  const row = db.prepare(`${SELECT_SESSION} WHERE id = ?`).get(id) as SessionRow | undefined;
  return row ?? null;
}

export function listSessions(db: Db, courseId?: string): SessionRecord[] {
  if (courseId) {
    return db
      .prepare(`${SELECT_SESSION} WHERE course_id = ? ORDER BY updated_at DESC`)
      .all(courseId) as SessionRow[];
  }
  return db.prepare(`${SELECT_SESSION} ORDER BY updated_at DESC`).all() as SessionRow[];
}

/** 删除课程下的全部会话；消息由 `messages.session_id` 的 ON DELETE CASCADE 连带删除。 */
export function deleteSessionsByCourse(db: Db, courseId: string): number {
  const result = db.prepare("DELETE FROM sessions WHERE course_id = ?").run(courseId);
  return result.changes;
}

export interface UpdateSessionPatch {
  title?: string;
  procedureId?: string | null;
}

/** 更新会话标题与/或绑定教学流程 ID（ADR-030）。 */
export function updateSession(
  db: Db,
  id: string,
  patch: UpdateSessionPatch,
): SessionRecord | null {
  const fields: string[] = [];
  const values: (string | null)[] = [];
  if (patch.title !== undefined) {
    fields.push("title = ?");
    values.push(patch.title);
  }
  if (patch.procedureId !== undefined) {
    fields.push("procedure_id = ?");
    values.push(patch.procedureId);
  }
  if (fields.length === 0) return getSession(db, id);
  fields.push("updated_at = ?");
  values.push(nowIso(), id);
  const result = db
    .prepare(`UPDATE sessions SET ${fields.join(", ")} WHERE id = ?`)
    .run(...values);
  if (result.changes === 0) return null;
  return getSession(db, id);
}

/** 更新会话标题与活跃时间（I-17：首条消息自动回填标题 & 手动重命名）。 */
export function updateSessionTitle(
  db: Db,
  id: string,
  title: string,
): SessionRecord | null {
  return updateSession(db, id, { title });
}

export function clearSessionProcedure(db: Db, procedureId: string): number {
  const result = db
    .prepare("UPDATE sessions SET procedure_id = NULL, updated_at = ? WHERE procedure_id = ?")
    .run(nowIso(), procedureId);
  return result.changes;
}

/** 删除单个会话；消息由 `messages.session_id` 的 ON DELETE CASCADE 自动级联删除（I-17）。 */
export function deleteSession(db: Db, id: string): boolean {
  const result = db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  return result.changes > 0;
}

export function appendMessage(
  db: Db,
  input: {
    id?: string;
    sessionId: string;
    role: MessageRole;
    content: string;
    citations?: Citation[] | null;
    grounding?: Grounding | null;
    segments?: readonly AnswerSegment[] | null;
    evidenceChunkIds?: readonly string[] | null;
    stopReason?: string | null;
    mode?: ChatMode | null;
    coachMeta?: CoachTurnMeta | null;
  },
): string {
  const id = input.id ?? newId("msg");
  db.transaction(() => {
    db.prepare(
      `INSERT INTO messages (id, session_id, role, content, citations_json, grounding, segments_json, evidence_json, stop_reason, mode, coach_meta_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.sessionId,
      input.role,
      input.content,
      input.citations ? JSON.stringify(input.citations) : null,
      input.grounding ?? null,
      input.segments ? JSON.stringify(input.segments) : null,
      input.evidenceChunkIds ? JSON.stringify(input.evidenceChunkIds) : null,
      input.stopReason ?? null,
      input.mode ?? null,
      input.coachMeta ? JSON.stringify(input.coachMeta) : null,
      nowIso(),
    );
    db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(nowIso(), input.sessionId);
  })();
  return id;
}

export function listMessages(db: Db, sessionId: string): StoredMessage[] {
  const rows = db
    .prepare(
      `SELECT id, session_id AS sessionId, role, content,
              citations_json AS citationsJson, grounding,
              segments_json AS segmentsJson,
              evidence_json AS evidenceJson,
              stop_reason AS stopReason, mode,
              coach_meta_json AS coachMetaJson,
              created_at AS createdAt
       FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC`,
    )
    .all(sessionId) as MessageRow[];
  return rows.map((row) => {
    const message: StoredMessage = {
      id: row.id,
      sessionId: row.sessionId,
      role: row.role,
      content: row.content,
      citations: safeParseJson<Citation[] | null>(row.citationsJson, null),
      grounding: row.grounding,
      segments: safeParseJson<AnswerSegment[] | null>(row.segmentsJson, null),
      evidenceChunkIds: safeParseJson<string[] | null>(row.evidenceJson, null),
      stopReason: row.stopReason ?? null,
      mode: row.mode ?? null,
      coachMeta: parseCoachMetaJson(row.coachMetaJson),
      createdAt: row.createdAt,
    };
    return message;
  });
}

export interface SessionActivitySummaryRow {
  sessionId: string;
  courseId: string;
  title: string;
  todayMessageCount: number;
  lastMessageAt: string;
}

export interface CitedDocumentActivityRow {
  courseId: string;
  documentId: string;
  documentTitle: string;
  pages: number[];
}

export interface SessionActivityInRange {
  sessions: SessionActivitySummaryRow[];
  citedDocuments: CitedDocumentActivityRow[];
}

/**
 * 查询时间窗 `[startIso, endIso)` 内的活跃会话与助手消息引用过的课件页码（ADR-028）。
 * 即使课程尚未抽取任何概念，今日对话与查阅记录仍完整可见。
 */
export function listSessionActivityInRange(
  db: Db,
  params: { startIso: string; endIso: string; courseId?: string },
): SessionActivityInRange {
  const sessionSql = `
    SELECT
      s.id AS sessionId,
      s.course_id AS courseId,
      COALESCE(NULLIF(TRIM(s.title), ''), '未命名对话') AS title,
      COUNT(m.id) AS todayMessageCount,
      MAX(m.created_at) AS lastMessageAt
    FROM messages m
    JOIN sessions s ON s.id = m.session_id
    WHERE m.created_at >= ?
      AND m.created_at < ?
      AND s.course_id IS NOT NULL
      ${params.courseId ? "AND s.course_id = ?" : ""}
    GROUP BY s.id
    ORDER BY lastMessageAt DESC
  `;

  const sessions = (
    params.courseId
      ? db.prepare(sessionSql).all(params.startIso, params.endIso, params.courseId)
      : db.prepare(sessionSql).all(params.startIso, params.endIso)
  ) as SessionActivitySummaryRow[];

  const citationSql = `
    SELECT
      s.course_id AS courseId,
      m.citations_json AS citationsJson
    FROM messages m
    JOIN sessions s ON s.id = m.session_id
    WHERE m.created_at >= ?
      AND m.created_at < ?
      AND m.role = 'assistant'
      AND m.citations_json IS NOT NULL
      AND s.course_id IS NOT NULL
      ${params.courseId ? "AND s.course_id = ?" : ""}
  `;
  const citationRows = (
    params.courseId
      ? db.prepare(citationSql).all(params.startIso, params.endIso, params.courseId)
      : db.prepare(citationSql).all(params.startIso, params.endIso)
  ) as { courseId: string; citationsJson: string }[];

  const docMap = new Map<
    string,
    { courseId: string; documentId: string; documentTitle: string; pageSet: Set<number> }
  >();

  for (const row of citationRows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.citationsJson);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const citation = item as Partial<Citation>;
      const targetDocId = citation.alignedDocumentId ?? citation.documentId;
      const targetTitle = citation.alignedDocumentTitle ?? citation.documentTitle;
      if (!targetDocId || !targetTitle) continue;
      const key = `${row.courseId}::${targetDocId}`;
      let entry = docMap.get(key);
      if (!entry) {
        entry = {
          courseId: row.courseId,
          documentId: targetDocId,
          documentTitle: targetTitle,
          pageSet: new Set<number>(),
        };
        docMap.set(key, entry);
      }
      const start =
        typeof citation.pageStart === "number" && citation.pageStart > 0
          ? Math.floor(citation.pageStart)
          : null;
      const end =
        typeof citation.pageEnd === "number" && citation.pageEnd > 0
          ? Math.floor(citation.pageEnd)
          : start;
      if (start !== null) {
        const cappedEnd = end !== null ? Math.min(end, start + 20) : start;
        for (let p = start; p <= cappedEnd; p += 1) {
          entry.pageSet.add(p);
        }
      }
    }
  }

  const citedDocuments: CitedDocumentActivityRow[] = [...docMap.values()].map((entry) => ({
    courseId: entry.courseId,
    documentId: entry.documentId,
    documentTitle: entry.documentTitle,
    pages: [...entry.pageSet].sort((a, b) => a - b),
  }));

  return { sessions, citedDocuments };
}
