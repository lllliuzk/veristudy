import type { CoachOutcome, CoachStage, CoachState } from "@study-agent/shared";

import { nowIso } from "../../utils/id.js";
import type { Db } from "../connection.js";

interface CoachStateRow {
  sessionId: string;
  courseId: string;
  stage: CoachStage;
  targetTopic: string | null;
  questionId: string | null;
  conceptId: string | null;
  anchorChunkIdsJson: string | null;
  stuckCount: number;
  hintCount: number;
  stretchCount: number;
  usedEscapeHatch: number;
  lastOutcome: CoachOutcome | null;
  updatedAt: string;
}

function parseAnchorChunkIds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

function serializeAnchorChunkIds(chunkIds: readonly string[] | undefined): string | null {
  if (!chunkIds || chunkIds.length === 0) return null;
  const deduped = [...new Set(chunkIds.filter((id) => id.length > 0))];
  return deduped.length > 0 ? JSON.stringify(deduped) : null;
}

function mapCoachState(row: CoachStateRow): CoachState {
  return {
    sessionId: row.sessionId,
    courseId: row.courseId,
    stage: row.stage,
    targetTopic: row.targetTopic,
    questionId: row.questionId,
    conceptId: row.conceptId,
    anchorChunkIds: parseAnchorChunkIds(row.anchorChunkIdsJson),
    stuckCount: row.stuckCount,
    hintCount: row.hintCount,
    stretchCount: row.stretchCount,
    usedEscapeHatch: row.usedEscapeHatch === 1,
    lastOutcome: row.lastOutcome,
    updatedAt: row.updatedAt,
  };
}

const SELECT_COACH_STATE = `
  SELECT
    session_id AS sessionId,
    course_id AS courseId,
    stage,
    target_topic AS targetTopic,
    question_id AS questionId,
    concept_id AS conceptId,
    anchor_chunk_ids_json AS anchorChunkIdsJson,
    stuck_count AS stuckCount,
    hint_count AS hintCount,
    stretch_count AS stretchCount,
    used_escape_hatch AS usedEscapeHatch,
    last_outcome AS lastOutcome,
    updated_at AS updatedAt
  FROM coach_states
`;

export interface UpsertCoachStateInput {
  sessionId: string;
  courseId: string;
  stage?: CoachStage;
  targetTopic?: string | null;
  questionId?: string | null;
  conceptId?: string | null;
  anchorChunkIds?: readonly string[];
  stuckCount?: number;
  hintCount?: number;
  stretchCount?: number;
  usedEscapeHatch?: boolean;
  lastOutcome?: CoachOutcome | null;
}

/** 读取会话当前的苏格拉底教练状态（ADR-020）。 */
export function getCoachState(db: Db, sessionId: string): CoachState | null {
  const row = db
    .prepare(`${SELECT_COACH_STATE} WHERE session_id = ?`)
    .get(sessionId) as CoachStateRow | undefined;
  return row ? mapCoachState(row) : null;
}

/** 幂等写入或更新会话苏格拉底教练状态（ADR-020，唯一 SQL 写入入口）。 */
export function upsertCoachState(db: Db, input: UpsertCoachStateInput): CoachState {
  const now = nowIso();
  const stage: CoachStage = input.stage ?? "diagnose";
  const anchorChunkIdsJson = serializeAnchorChunkIds(input.anchorChunkIds);
  const stuckCount = Math.max(0, Math.floor(input.stuckCount ?? 0));
  const hintCount = Math.max(0, Math.floor(input.hintCount ?? 0));
  const stretchCount = Math.max(0, Math.floor(input.stretchCount ?? 0));
  const usedEscapeHatch = input.usedEscapeHatch ? 1 : 0;

  db.prepare(
    `INSERT INTO coach_states
       (session_id, course_id, stage, target_topic, question_id, concept_id, anchor_chunk_ids_json,
        stuck_count, hint_count, stretch_count, used_escape_hatch, last_outcome, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       course_id = excluded.course_id,
       stage = excluded.stage,
       target_topic = excluded.target_topic,
       question_id = excluded.question_id,
       concept_id = excluded.concept_id,
       anchor_chunk_ids_json = excluded.anchor_chunk_ids_json,
       stuck_count = excluded.stuck_count,
       hint_count = excluded.hint_count,
       stretch_count = excluded.stretch_count,
       used_escape_hatch = excluded.used_escape_hatch,
       last_outcome = excluded.last_outcome,
       updated_at = excluded.updated_at`,
  ).run(
    input.sessionId,
    input.courseId,
    stage,
    input.targetTopic ?? null,
    input.questionId ?? null,
    input.conceptId ?? null,
    anchorChunkIdsJson,
    stuckCount,
    hintCount,
    stretchCount,
    usedEscapeHatch,
    input.lastOutcome ?? null,
    now,
  );

  const saved = getCoachState(db, input.sessionId);
  if (!saved) throw new Error(`教练状态写入后读取失败：${input.sessionId}`);
  return saved;
}

/**
 * 重置会话教练状态至初始 `diagnose` 阶段（清空卡壳/提示/深挖计数、逃生阀与锚定块）。
 * 若会话尚无教练状态记录则返回 `null`。
 */
export function resetCoachState(db: Db, sessionId: string): CoachState | null {
  const result = db
    .prepare(
      `UPDATE coach_states
       SET stage = 'diagnose',
           target_topic = NULL,
           question_id = NULL,
           concept_id = NULL,
           anchor_chunk_ids_json = NULL,
           stuck_count = 0,
           hint_count = 0,
           stretch_count = 0,
           used_escape_hatch = 0,
           last_outcome = NULL,
           updated_at = ?
       WHERE session_id = ?`,
    )
    .run(nowIso(), sessionId);
  if (result.changes === 0) return null;
  return getCoachState(db, sessionId);
}
