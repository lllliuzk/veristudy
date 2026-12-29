import type {
  Question,
  QuestionMetadata,
  QuestionSourceKind,
  QuestionStatus,
} from "@study-agent/shared";

import { newId, nowIso } from "../../utils/id.js";
import type { Db } from "../connection.js";

interface QuestionRow {
  id: string;
  courseId: string;
  sourceKind: QuestionSourceKind;
  rawText: string | null;
  assetPath: string | null;
  parsedText: string | null;
  status: QuestionStatus;
  warning: string | null;
  metadataJson: string | null;
  createdAt: string;
}

function parseMetadata(raw: string | null): QuestionMetadata | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as QuestionMetadata) : null;
  } catch {
    return null;
  }
}

function mapQuestion(row: QuestionRow): Question {
  return {
    id: row.id,
    courseId: row.courseId,
    sourceKind: row.sourceKind,
    rawText: row.rawText,
    assetPath: row.assetPath,
    parsedText: row.parsedText,
    status: row.status,
    warning: row.warning,
    metadata: parseMetadata(row.metadataJson),
    createdAt: row.createdAt,
  };
}

const SELECT_QUESTION = `
  SELECT
    id,
    course_id AS courseId,
    source_kind AS sourceKind,
    raw_text AS rawText,
    asset_path AS assetPath,
    parsed_text AS parsedText,
    status,
    warning,
    metadata_json AS metadataJson,
    created_at AS createdAt
  FROM questions
`;

export interface CreateQuestionInput {
  id?: string;
  courseId: string;
  sourceKind: QuestionSourceKind;
  rawText?: string | null;
  assetPath?: string | null;
  parsedText?: string | null;
  status?: QuestionStatus;
  warning?: string | null;
  metadata?: QuestionMetadata | null;
}

/** 写入已解析题目记录（ADR-021，唯一 SQL 写入入口）。 */
export function createQuestion(db: Db, input: CreateQuestionInput): Question {
  const id = input.id ?? newId("q");
  const now = nowIso();
  const metadataJson = input.metadata ? JSON.stringify(input.metadata) : null;
  db.prepare(
    `INSERT INTO questions
       (id, course_id, source_kind, raw_text, asset_path, parsed_text, status, warning, metadata_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.courseId,
    input.sourceKind,
    input.rawText ?? null,
    input.assetPath ?? null,
    input.parsedText ?? null,
    input.status ?? "ready",
    input.warning ?? null,
    metadataJson,
    now,
  );
  const created = getQuestion(db, id);
  if (!created) throw new Error(`题目写入后读取失败：${id}`);
  return created;
}

export function getQuestion(db: Db, id: string): Question | null {
  const row = db.prepare(`${SELECT_QUESTION} WHERE id = ?`).get(id) as QuestionRow | undefined;
  return row ? mapQuestion(row) : null;
}

export function listQuestionsByCourse(db: Db, courseId: string, limit = 50): Question[] {
  const effectiveLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 50;
  if (effectiveLimit === 0) return [];
  const rows = db
    .prepare(
      `${SELECT_QUESTION} WHERE course_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(courseId, effectiveLimit) as QuestionRow[];
  return rows.map(mapQuestion);
}
