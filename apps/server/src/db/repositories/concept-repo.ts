import type {
  Concept,
  EvidenceTier,
  FsrsCardState,
  FsrsRating,
  MasteryEvent,
  MasteryEventSource,
  MasteryLevel,
} from "@study-agent/shared";

import { newId, nowIso } from "../../utils/id.js";
import type { Db } from "../connection.js";
import { parseStringArray } from "./json.js";

interface ConceptRow {
  id: string;
  courseId: string;
  slug: string;
  title: string;
  description: string | null;
  documentId: string | null;
  sourceSummaryId: string | null;
  chunkIdsJson: string;
  prerequisitesJson: string;
  masteryLevel: MasteryLevel;
  fsrsState: 0 | 1 | 2 | 3;
  fsrsDue: string | null;
  fsrsStability: number;
  fsrsDifficulty: number;
  fsrsElapsedDays: number;
  fsrsScheduledDays: number;
  fsrsLearningSteps: number;
  fsrsReps: number;
  fsrsLapses: number;
  fsrsLastReview: string | null;
  lastEvidenceTier: EvidenceTier | null;
  lastEvidenceAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface MasteryEventRow {
  id: string;
  courseId: string;
  conceptId: string;
  evidenceTier: EvidenceTier;
  sourceKind: MasteryEventSource;
  fsrsRating: FsrsRating | null;
  sessionId: string | null;
  messageId: string | null;
  usedEscapeHatch: number;
  prevStability: number | null;
  nextStability: number | null;
  prevDifficulty: number | null;
  nextDifficulty: number | null;
  note: string | null;
  createdAt: string;
}

function serializeStringArray(items: readonly string[] | undefined): string {
  if (!items || items.length === 0) return "[]";
  const deduped = [...new Set(items.filter((item) => item.length > 0))];
  return JSON.stringify(deduped);
}

function toFsrsState(value: number): 0 | 1 | 2 | 3 {
  if (value === 1 || value === 2 || value === 3) return value;
  return 0;
}

function mapConcept(row: ConceptRow): Concept {
  return {
    id: row.id,
    courseId: row.courseId,
    slug: row.slug,
    title: row.title,
    description: row.description,
    documentId: row.documentId,
    sourceSummaryId: row.sourceSummaryId,
    chunkIds: parseStringArray(row.chunkIdsJson),
    prerequisites: parseStringArray(row.prerequisitesJson),
    masteryLevel: row.masteryLevel,
    fsrs: {
      state: toFsrsState(row.fsrsState),
      due: row.fsrsDue,
      stability: row.fsrsStability,
      difficulty: row.fsrsDifficulty,
      elapsedDays: row.fsrsElapsedDays,
      scheduledDays: row.fsrsScheduledDays,
      learningSteps: row.fsrsLearningSteps,
      reps: row.fsrsReps,
      lapses: row.fsrsLapses,
      lastReview: row.fsrsLastReview,
    },
    lastEvidenceTier: row.lastEvidenceTier,
    lastEvidenceAt: row.lastEvidenceAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapMasteryEvent(row: MasteryEventRow): MasteryEvent {
  return {
    id: row.id,
    courseId: row.courseId,
    conceptId: row.conceptId,
    evidenceTier: row.evidenceTier,
    sourceKind: row.sourceKind,
    fsrsRating: row.fsrsRating,
    sessionId: row.sessionId,
    messageId: row.messageId,
    usedEscapeHatch: row.usedEscapeHatch === 1,
    prevStability: row.prevStability,
    nextStability: row.nextStability,
    prevDifficulty: row.prevDifficulty,
    nextDifficulty: row.nextDifficulty,
    note: row.note,
    createdAt: row.createdAt,
  };
}

const SELECT_CONCEPT = `
  SELECT
    id,
    course_id AS courseId,
    slug,
    title,
    description,
    document_id AS documentId,
    source_summary_id AS sourceSummaryId,
    chunk_ids_json AS chunkIdsJson,
    prerequisites_json AS prerequisitesJson,
    mastery_level AS masteryLevel,
    fsrs_state AS fsrsState,
    fsrs_due AS fsrsDue,
    fsrs_stability AS fsrsStability,
    fsrs_difficulty AS fsrsDifficulty,
    fsrs_elapsed_days AS fsrsElapsedDays,
    fsrs_scheduled_days AS fsrsScheduledDays,
    fsrs_learning_steps AS fsrsLearningSteps,
    fsrs_reps AS fsrsReps,
    fsrs_lapses AS fsrsLapses,
    fsrs_last_review AS fsrsLastReview,
    last_evidence_tier AS lastEvidenceTier,
    last_evidence_at AS lastEvidenceAt,
    created_at AS createdAt,
    updated_at AS updatedAt
  FROM concepts
`;

const SELECT_MASTERY_EVENT = `
  SELECT
    id,
    course_id AS courseId,
    concept_id AS conceptId,
    evidence_tier AS evidenceTier,
    source_kind AS sourceKind,
    fsrs_rating AS fsrsRating,
    session_id AS sessionId,
    message_id AS messageId,
    used_escape_hatch AS usedEscapeHatch,
    prev_stability AS prevStability,
    next_stability AS nextStability,
    prev_difficulty AS prevDifficulty,
    next_difficulty AS nextDifficulty,
    note,
    created_at AS createdAt
  FROM mastery_events
`;

export interface UpsertConceptInput {
  id?: string;
  courseId: string;
  slug: string;
  title: string;
  description?: string | null;
  documentId?: string | null;
  sourceSummaryId?: string | null;
  chunkIds?: readonly string[];
  prerequisites?: readonly string[];
}

export interface UpsertConceptResult {
  concept: Concept;
  created: boolean;
}

/**
 * 按 `(course_id, slug)` 幂等创建或更新原子概念元信息（ADR-022）。
 *
 * 冲突更新时仅刷新 `title / description / document_id / source_summary_id / chunk_ids_json /
 * prerequisites_json / updated_at`，**绝不覆盖已有 `mastery_level`、FSRS-6 参数与证据血缘**。
 */
export function upsertConcept(db: Db, input: UpsertConceptInput): UpsertConceptResult {
  return db.transaction(() => {
    const existing = getConceptBySlug(db, input.courseId, input.slug);
    const now = nowIso();

    if (!existing) {
      const id = input.id ?? newId("con");
      db.prepare(
        `INSERT INTO concepts (
           id, course_id, slug, title, description, document_id, source_summary_id,
           chunk_ids_json, prerequisites_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        input.courseId,
        input.slug,
        input.title,
        input.description ?? null,
        input.documentId ?? null,
        input.sourceSummaryId ?? null,
        serializeStringArray(input.chunkIds),
        serializeStringArray(input.prerequisites),
        now,
        now,
      );
      const concept = getConcept(db, id);
      if (!concept) throw new Error(`原子概念写入后读取失败：${id}`);
      return { concept, created: true };
    }

    const description =
      input.description !== undefined ? input.description : existing.description;
    const documentId =
      input.documentId !== undefined ? input.documentId : existing.documentId;
    const sourceSummaryId =
      input.sourceSummaryId !== undefined ? input.sourceSummaryId : existing.sourceSummaryId;
    const chunkIdsJson =
      input.chunkIds !== undefined
        ? serializeStringArray(input.chunkIds)
        : serializeStringArray(existing.chunkIds);
    const prerequisitesJson =
      input.prerequisites !== undefined
        ? serializeStringArray(input.prerequisites)
        : serializeStringArray(existing.prerequisites);

    db.prepare(
      `UPDATE concepts
       SET title = ?,
           description = ?,
           document_id = ?,
           source_summary_id = ?,
           chunk_ids_json = ?,
           prerequisites_json = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      input.title,
      description,
      documentId,
      sourceSummaryId,
      chunkIdsJson,
      prerequisitesJson,
      now,
      existing.id,
    );

    const concept = getConcept(db, existing.id);
    if (!concept) throw new Error(`原子概念更新后读取失败：${existing.id}`);
    return { concept, created: false };
  })();
}

export function getConcept(db: Db, id: string): Concept | null {
  const row = db
    .prepare(`${SELECT_CONCEPT} WHERE id = ?`)
    .get(id) as ConceptRow | undefined;
  return row ? mapConcept(row) : null;
}

export function getConceptBySlug(
  db: Db,
  courseId: string,
  slug: string,
): Concept | null {
  const row = db
    .prepare(`${SELECT_CONCEPT} WHERE course_id = ? AND slug = ?`)
    .get(courseId, slug) as ConceptRow | undefined;
  return row ? mapConcept(row) : null;
}

export function listConceptsByCourse(db: Db, courseId: string): Concept[] {
  const rows = db
    .prepare(`${SELECT_CONCEPT} WHERE course_id = ? ORDER BY created_at ASC, rowid ASC`)
    .all(courseId) as ConceptRow[];
  return rows.map(mapConcept);
}

/**
 * 按命中 `chunkIds` 在指定课程内查找关联原子概念，按重合块数降序返回（ADR-022）。
 */
export function findConceptsByChunkIds(
  db: Db,
  courseId: string,
  chunkIds: readonly string[],
): Concept[] {
  const target = new Set(chunkIds.filter((id) => id.length > 0));
  if (target.size === 0) return [];

  const concepts = listConceptsByCourse(db, courseId);
  const scored: { concept: Concept; overlap: number }[] = [];
  for (const concept of concepts) {
    let overlap = 0;
    for (const chunkId of concept.chunkIds) {
      if (target.has(chunkId)) overlap += 1;
    }
    if (overlap > 0) {
      scored.push({ concept, overlap });
    }
  }
  scored.sort((a, b) => b.overlap - a.overlap);
  return scored.map((item) => item.concept);
}

export function deleteConcept(db: Db, id: string): boolean {
  const result = db.prepare("DELETE FROM concepts WHERE id = ?").run(id);
  return result.changes > 0;
}

export interface UpdateConceptFsrsAndMasteryInput {
  conceptId: string;
  masteryLevel: MasteryLevel;
  fsrs: FsrsCardState;
  lastEvidenceTier: EvidenceTier;
  lastEvidenceAt?: string;
}

/** 唯一更新原子概念掌握等级与 FSRS-6 卡片状态的 SQL 写入入口（ADR-022）。 */
export function updateConceptFsrsAndMastery(
  db: Db,
  input: UpdateConceptFsrsAndMasteryInput,
): Concept | null {
  const now = nowIso();
  const lastEvidenceAt = input.lastEvidenceAt ?? now;
  const result = db
    .prepare(
      `UPDATE concepts
       SET mastery_level = ?,
           fsrs_state = ?,
           fsrs_due = ?,
           fsrs_stability = ?,
           fsrs_difficulty = ?,
           fsrs_elapsed_days = ?,
           fsrs_scheduled_days = ?,
           fsrs_learning_steps = ?,
           fsrs_reps = ?,
           fsrs_lapses = ?,
           fsrs_last_review = ?,
           last_evidence_tier = ?,
           last_evidence_at = ?,
           updated_at = ?
       WHERE id = ?`,
    )
    .run(
      input.masteryLevel,
      input.fsrs.state,
      input.fsrs.due,
      input.fsrs.stability,
      input.fsrs.difficulty,
      Math.max(0, Math.floor(input.fsrs.elapsedDays)),
      Math.max(0, Math.floor(input.fsrs.scheduledDays)),
      Math.max(0, Math.floor(input.fsrs.learningSteps)),
      Math.max(0, Math.floor(input.fsrs.reps)),
      Math.max(0, Math.floor(input.fsrs.lapses)),
      input.fsrs.lastReview,
      input.lastEvidenceTier,
      lastEvidenceAt,
      now,
      input.conceptId,
    );
  if (result.changes === 0) return null;
  return getConcept(db, input.conceptId);
}

export interface AppendMasteryEventInput {
  id?: string;
  courseId: string;
  conceptId: string;
  evidenceTier: EvidenceTier;
  sourceKind: MasteryEventSource;
  fsrsRating?: FsrsRating | null;
  sessionId?: string | null;
  messageId?: string | null;
  usedEscapeHatch?: boolean;
  prevStability?: number | null;
  nextStability?: number | null;
  prevDifficulty?: number | null;
  nextDifficulty?: number | null;
  note?: string | null;
  createdAt?: string;
}

/** 追加一条不可变掌握度证据事件，保留 session / message / stability 血缘（ADR-022）。 */
export function appendMasteryEvent(db: Db, input: AppendMasteryEventInput): MasteryEvent {
  const id = input.id ?? newId("mev");
  const createdAt = input.createdAt ?? nowIso();
  db.prepare(
    `INSERT INTO mastery_events (
       id, course_id, concept_id, evidence_tier, source_kind, fsrs_rating,
       session_id, message_id, used_escape_hatch,
       prev_stability, next_stability, prev_difficulty, next_difficulty,
       note, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.courseId,
    input.conceptId,
    input.evidenceTier,
    input.sourceKind,
    input.fsrsRating ?? null,
    input.sessionId ?? null,
    input.messageId ?? null,
    input.usedEscapeHatch ? 1 : 0,
    input.prevStability ?? null,
    input.nextStability ?? null,
    input.prevDifficulty ?? null,
    input.nextDifficulty ?? null,
    input.note ?? null,
    createdAt,
  );
  const row = db
    .prepare(`${SELECT_MASTERY_EVENT} WHERE id = ?`)
    .get(id) as MasteryEventRow | undefined;
  if (!row) throw new Error(`掌握度事件写入后读取失败：${id}`);
  return mapMasteryEvent(row);
}

export function listMasteryEventsByConcept(
  db: Db,
  conceptId: string,
  limit = 100,
): MasteryEvent[] {
  const safeLimit = Math.max(0, Math.floor(limit));
  if (safeLimit === 0) return [];
  const rows = db
    .prepare(
      `${SELECT_MASTERY_EVENT}
       WHERE concept_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
    )
    .all(conceptId, safeLimit) as MasteryEventRow[];
  return rows.map(mapMasteryEvent);
}

/** 查询课程内最近的掌握度事件（供 ADR-030 高频逃生阀反馈提示使用）。 */
export function listMasteryEventsByCourse(
  db: Db,
  courseId: string,
  limit = 50,
): MasteryEvent[] {
  const safeLimit = Math.max(0, Math.floor(limit));
  if (safeLimit === 0) return [];
  const rows = db
    .prepare(
      `${SELECT_MASTERY_EVENT}
       WHERE course_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
    )
    .all(courseId, safeLimit) as MasteryEventRow[];
  return rows.map(mapMasteryEvent);
}

/** 统计概念历史无逃生阀 `verified_pass` 实证通关次数（ADR-022 晋升 `mastered` 判定依据）。 */
export function countVerifiedPasses(db: Db, conceptId: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total
       FROM mastery_events
       WHERE concept_id = ?
         AND evidence_tier = 'verified_pass'
         AND used_escape_hatch = 0`,
    )
    .get(conceptId) as { total: number } | undefined;
  return row?.total ?? 0;
}

export interface MasteryEventInRangeItem {
  event: MasteryEvent;
  conceptTitle: string;
  documentId: string | null;
}

/**
 * 查询时间窗 `[startIso, endIso)` 内的掌握度证据事件（可选限定课程，按时间倒序，ADR-028）。
 */
export function listMasteryEventsInRange(
  db: Db,
  params: { startIso: string; endIso: string; courseId?: string; limit?: number },
): MasteryEventInRangeItem[] {
  const safeLimit = Math.max(1, Math.floor(params.limit ?? 200));
  const selectSql = `
    SELECT
      e.id,
      e.course_id AS courseId,
      e.concept_id AS conceptId,
      e.evidence_tier AS evidenceTier,
      e.source_kind AS sourceKind,
      e.fsrs_rating AS fsrsRating,
      e.session_id AS sessionId,
      e.message_id AS messageId,
      e.used_escape_hatch AS usedEscapeHatch,
      e.prev_stability AS prevStability,
      e.next_stability AS nextStability,
      e.prev_difficulty AS prevDifficulty,
      e.next_difficulty AS nextDifficulty,
      e.note,
      e.created_at AS createdAt,
      c.title AS conceptTitle,
      c.document_id AS documentId
    FROM mastery_events e
    JOIN concepts c ON c.id = e.concept_id
    WHERE e.created_at >= ? AND e.created_at < ?
    ${params.courseId ? "AND e.course_id = ?" : ""}
    ORDER BY e.created_at DESC, e.rowid DESC
    LIMIT ?
  `;
  const rows = (
    params.courseId
      ? db.prepare(selectSql).all(params.startIso, params.endIso, params.courseId, safeLimit)
      : db.prepare(selectSql).all(params.startIso, params.endIso, safeLimit)
  ) as (MasteryEventRow & { conceptTitle: string; documentId: string | null })[];

  return rows.map((row) => ({
    event: mapMasteryEvent(row),
    conceptTitle: row.conceptTitle,
    documentId: row.documentId,
  }));
}
