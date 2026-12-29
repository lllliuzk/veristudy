import type {
  AnswerSegment,
  ChatMode,
  ChatModelRole,
  ChunkHit,
  Grounding,
  GroundingPolicy,
} from "@study-agent/shared";

import type { JsonlLogger } from "../logging/jsonl.js";
import type { ChatIntent } from "./intent.js";

export interface AnswerLogPayload {
  sessionId: string;
  courseId: string;
  messageId: string | null;
  mode: ChatMode;
  questionId?: string;
  chatRole: ChatModelRole;
  model: string;
  intent: ChatIntent;
  intentReason: string;
  groundingPolicy: GroundingPolicy;
  weakRetrieval: boolean;
  courseSearchEnabled: boolean;
  reranked: boolean;
  hitChunkIds: string[];
  toolHitChunkIds: string[];
  citedChunkIds: string[];
  totalCitationClaims: number;
  rejectedCitations: unknown;
  grounding: Grounding;
  refused: boolean;
  notFound: boolean;
  emptyAnswer?: boolean;
  segments?: readonly AnswerSegment[];
  stopReason: string;
  truncated: boolean;
  condensed: boolean;
  condensedQueryHash?: string;
  reusedPreviousEvidence?: boolean;
  outlinePageCoverage?: number;
  usedSummaryTree: boolean;
  coach?: Record<string, unknown>;
  warnings: string[];
  timings: { retrievalMs: number; generationMs: number; validationMs: number; totalMs: number };
  firstTokenMs: number | null;
  usage: unknown;
}

/** 统一写入 `answer.jsonl` 审计日志（ADR-010 / ADR-015 / ADR-016 / ADR-020 / ADR-023），消除 5 处重复拼装。 */
export function writeAnswerAuditLog(jsonl: JsonlLogger, payload: AnswerLogPayload): void {
  const segmentStats = payload.segments
    ? {
        cited: payload.segments.filter((seg) => seg.status === "cited").length,
        uncited: payload.segments.filter((seg) => seg.status === "uncited").length,
        structural: payload.segments.filter((seg) => seg.status === "structural").length,
      }
    : undefined;

  jsonl.write("answer", {
    sessionId: payload.sessionId,
    courseId: payload.courseId,
    messageId: payload.messageId,
    mode: payload.mode,
    ...(payload.questionId ? { questionId: payload.questionId } : {}),
    chatRole: payload.chatRole,
    model: payload.model,
    intent: payload.intent,
    intentReason: payload.intentReason,
    groundingPolicy: payload.groundingPolicy,
    weakRetrieval: payload.weakRetrieval,
    courseSearchEnabled: payload.courseSearchEnabled,
    reranked: payload.reranked,
    hitChunkIds: payload.hitChunkIds,
    toolHitChunkIds: payload.toolHitChunkIds,
    citedChunkIds: payload.citedChunkIds,
    totalCitationClaims: payload.totalCitationClaims,
    rejectedCitations: payload.rejectedCitations,
    grounding: payload.grounding,
    refused: payload.refused,
    notFound: payload.notFound,
    ...(payload.emptyAnswer ? { emptyAnswer: true } : {}),
    ...(segmentStats ? { segmentStats } : {}),
    stopReason: payload.stopReason,
    truncated: payload.truncated,
    condensed: payload.condensed,
    ...(payload.condensedQueryHash ? { condensedQueryHash: payload.condensedQueryHash } : {}),
    ...(payload.reusedPreviousEvidence ? { reusedPreviousEvidence: true } : {}),
    ...(payload.outlinePageCoverage === undefined
      ? {}
      : { outlinePageCoverage: payload.outlinePageCoverage }),
    usedSummaryTree: payload.usedSummaryTree,
    ...(payload.coach ? { coach: payload.coach } : {}),
    warnings: payload.warnings,
    timings: payload.timings,
    firstTokenMs: payload.firstTokenMs,
    usage: payload.usage ?? null,
  });
}

export function mapHitIds(hits: readonly ChunkHit[] | undefined): string[] {
  return (hits ?? []).map((hit) => hit.chunkId);
}
