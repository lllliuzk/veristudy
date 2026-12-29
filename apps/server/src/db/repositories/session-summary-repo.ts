import type { SessionCognitiveSummary } from "@study-agent/shared";

import { nowIso } from "../../utils/id.js";
import type { Db } from "../connection.js";

interface SessionCognitiveSummaryRow {
  sessionId: string;
  coveredUntilMessageId: string;
  coveredMessageCount: number;
  summaryJson: string;
  updatedAt: string;
}

interface StoredCognitiveSummaryPayload {
  currentGoal: string;
  confirmedMastery: string[];
  exposedMisconceptions: string[];
  openQuestions: string[];
}

function parseStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function parseSummaryPayload(raw: string): StoredCognitiveSummaryPayload {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      currentGoal: typeof parsed.currentGoal === "string" ? parsed.currentGoal : "",
      confirmedMastery: parseStringList(parsed.confirmedMastery),
      exposedMisconceptions: parseStringList(parsed.exposedMisconceptions),
      openQuestions: parseStringList(parsed.openQuestions),
    };
  } catch {
    return {
      currentGoal: "",
      confirmedMastery: [],
      exposedMisconceptions: [],
      openQuestions: [],
    };
  }
}

function mapSessionCognitiveSummary(row: SessionCognitiveSummaryRow): SessionCognitiveSummary {
  const payload = parseSummaryPayload(row.summaryJson);
  return {
    sessionId: row.sessionId,
    coveredUntilMessageId: row.coveredUntilMessageId,
    coveredMessageCount: row.coveredMessageCount,
    currentGoal: payload.currentGoal,
    confirmedMastery: payload.confirmedMastery,
    exposedMisconceptions: payload.exposedMisconceptions,
    openQuestions: payload.openQuestions,
    updatedAt: row.updatedAt,
  };
}

export interface UpsertSessionCognitiveSummaryInput {
  sessionId: string;
  coveredUntilMessageId: string;
  coveredMessageCount: number;
  currentGoal: string;
  confirmedMastery: readonly string[];
  exposedMisconceptions: readonly string[];
  openQuestions: readonly string[];
  updatedAt?: string;
}

/** 读取长会话滑动窗口外的最新结构化认知摘要（ADR-023 第 1 条）。 */
export function getSessionCognitiveSummary(
  db: Db,
  sessionId: string,
): SessionCognitiveSummary | null {
  const row = db
    .prepare(
      `SELECT
         session_id AS sessionId,
         covered_until_message_id AS coveredUntilMessageId,
         covered_message_count AS coveredMessageCount,
         summary_json AS summaryJson,
         updated_at AS updatedAt
       FROM session_cognitive_summaries
       WHERE session_id = ?`,
    )
    .get(sessionId) as SessionCognitiveSummaryRow | undefined;
  return row ? mapSessionCognitiveSummary(row) : null;
}

/** 幂等写入或增量更新会话认知摘要（ADR-023 第 1 条，唯一 SQL 写入入口）。 */
export function upsertSessionCognitiveSummary(
  db: Db,
  input: UpsertSessionCognitiveSummaryInput,
): SessionCognitiveSummary {
  const updatedAt = input.updatedAt ?? nowIso();
  const payload: StoredCognitiveSummaryPayload = {
    currentGoal: input.currentGoal,
    confirmedMastery: input.confirmedMastery.filter((item) => item.trim().length > 0),
    exposedMisconceptions: input.exposedMisconceptions.filter((item) => item.trim().length > 0),
    openQuestions: input.openQuestions.filter((item) => item.trim().length > 0),
  };

  db.prepare(
    `INSERT INTO session_cognitive_summaries (
       session_id, covered_until_message_id, covered_message_count, summary_json, updated_at
     ) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       covered_until_message_id = excluded.covered_until_message_id,
       covered_message_count = excluded.covered_message_count,
       summary_json = excluded.summary_json,
       updated_at = excluded.updated_at`,
  ).run(
    input.sessionId,
    input.coveredUntilMessageId,
    Math.max(0, Math.floor(input.coveredMessageCount)),
    JSON.stringify(payload),
    updatedAt,
  );

  const saved = getSessionCognitiveSummary(db, input.sessionId);
  if (!saved) throw new Error(`会话认知摘要写入后读取失败：${input.sessionId}`);
  return saved;
}
