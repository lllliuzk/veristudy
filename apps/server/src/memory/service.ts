import type {
  CoachOutcome,
  Concept,
  ConceptEventsResponse,
  ConceptSelfCheckResponse,
  CreateConceptRequest,
  DueReviewItem,
  DueReviewQueueResponse,
  EvidenceTier,
  ExtractConceptsResponse,
  FsrsRating,
  LearnerSnapshot,
  LearnerSnapshotItem,
  MasteryEvent,
  MasteryEventSource,
  MasteryLevel,
  MasteryUpdateEventData,
  SelfCheckRating,
} from "@study-agent/shared";

import type { AppConfig } from "../config/schema.js";
import type { Db } from "../db/connection.js";
import {
  appendMasteryEvent,
  countVerifiedPasses,
  deleteConcept as deleteConceptRow,
  findConceptsByChunkIds,
  getActiveHitMetadata,
  getConcept,
  getConceptBySlug,
  getCourse,
  getDocument,
  listConceptsByCourse,
  listDocumentsByCourse,
  listMasteryEventsByConcept,
  updateConceptFsrsAndMastery,
  upsertConcept,
} from "../db/index.js";
import type { LlmClient } from "../llm/types.js";
import { badRequest, notFound } from "../utils/errors.js";
import type { Logger } from "../utils/logger.js";
import { noopLogger } from "../utils/logger.js";
import { extractConceptsForCourse, slugifyConceptTitle } from "./concept-extractor.js";
import { applyEvidenceToConcept, computeRetrievability } from "./fsrs.js";

const MAX_LEARNER_SNAPSHOT_ITEMS = 5;

const WEAK_LEVEL_RANK: Record<MasteryLevel, number> = {
  exposed: 0,
  claimed: 1,
  developing: 2,
  unseen: 3,
  mastered: 4,
};

export interface MemoryServiceOptions {
  db: Db;
  config: AppConfig;
  fastChat: LlmClient | null;
  logger?: Logger;
}

export interface RecordExposureInput {
  courseId: string;
  chunkIds: readonly string[];
  sessionId?: string | null;
  messageId?: string | null;
  now?: Date;
  note?: string | null;
}

export interface RecordSelfCheckInput {
  conceptId: string;
  rating: SelfCheckRating;
  note?: string;
  now?: Date;
}

export interface RecordCoachOutcomeInput {
  courseId: string;
  conceptId?: string | null;
  anchorChunkIds: readonly string[];
  targetTopic?: string | null;
  outcome: CoachOutcome;
  hintCount: number;
  stuckCount: number;
  stretchCount: number;
  usedEscapeHatch: boolean;
  sessionId?: string | null;
  messageId?: string | null;
  now?: Date;
}

interface PersistedEvidenceResult {
  concept: Concept;
  event: MasteryEvent;
  previousMasteryLevel: MasteryLevel;
}

function isDueAt(dueIso: string | null, nowMs: number): boolean {
  if (!dueIso) return false;
  const dueMs = Date.parse(dueIso);
  return Number.isFinite(dueMs) && dueMs <= nowMs;
}

function compareDueIsoAsc(left: string | null, right: string | null): number {
  const leftMs = left ? Date.parse(left) : Number.POSITIVE_INFINITY;
  const rightMs = right ? Date.parse(right) : Number.POSITIVE_INFINITY;
  const safeLeft = Number.isFinite(leftMs) ? leftMs : Number.POSITIVE_INFINITY;
  const safeRight = Number.isFinite(rightMs) ? rightMs : Number.POSITIVE_INFINITY;
  return safeLeft - safeRight;
}

/**
 * 原子概念、四级证据分层与 FSRS-6 间隔复习业务服务（ADR-022）。
 *
 * 严格遵守模块边界：所有 SQL 均通过 `db/` repository 调用，不直接拼写 SQL。
 */
export class MemoryService {
  private readonly db: Db;
  private readonly config: AppConfig;
  private readonly fastChat: LlmClient | null;
  private readonly logger: Logger;

  constructor(options: MemoryServiceOptions) {
    this.db = options.db;
    this.config = options.config;
    this.fastChat = options.fastChat;
    this.logger = options.logger ?? noopLogger;
  }

  private enrichConcepts(
    courseId: string,
    concepts: readonly Concept[],
    now: Date,
  ): Concept[] {
    if (concepts.length === 0) return [];
    const allChunkIds = [...new Set(concepts.flatMap((c) => c.chunkIds))];
    const activeChunks =
      allChunkIds.length > 0
        ? getActiveHitMetadata(this.db, allChunkIds, courseId)
        : [];
    const chunkById = new Map(activeChunks.map((row) => [row.chunkId, row]));
    const docs = listDocumentsByCourse(this.db, courseId);
    const docTitleById = new Map(docs.map((doc) => [doc.id, doc.title]));

    return concepts.map((concept) => {
      const retrievability = computeRetrievability(concept.fsrs, now, this.config.memory);
      let pageStart: number | null = null;
      let pageEnd: number | null = null;
      let fallbackDocTitle: string | null = null;

      for (const chunkId of concept.chunkIds) {
        const meta = chunkById.get(chunkId);
        if (!meta) continue;
        if (!fallbackDocTitle) {
          fallbackDocTitle = meta.alignedDocumentTitle ?? meta.documentTitle;
        }
        if (pageStart === null || meta.pageStart < pageStart) {
          pageStart = meta.pageStart;
        }
        if (pageEnd === null || meta.pageEnd > pageEnd) {
          pageEnd = meta.pageEnd;
        }
      }

      const documentTitle =
        (concept.documentId ? (docTitleById.get(concept.documentId) ?? null) : null) ??
        fallbackDocTitle;

      return {
        ...concept,
        retrievability,
        documentTitle,
        pageStart,
        pageEnd,
      };
    });
  }

  private withRetrievability(concept: Concept, now: Date): Concept {
    return this.enrichConcepts(concept.courseId, [concept], now)[0]!;
  }

  private requireCourse(courseId: string): void {
    const course = getCourse(this.db, courseId);
    if (!course) {
      throw notFound("course_not_found", "课程不存在。");
    }
  }

  private requireConcept(conceptId: string): Concept {
    const concept = getConcept(this.db, conceptId);
    if (!concept) {
      throw notFound("concept_not_found", "原子概念不存在。");
    }
    return concept;
  }

  private applyAndPersistEvidence(params: {
    conceptId: string;
    evidenceTier: EvidenceTier;
    sourceKind: MasteryEventSource;
    fsrsRating: FsrsRating | null;
    usedEscapeHatch: boolean;
    sessionId?: string | null;
    messageId?: string | null;
    note?: string | null;
    now: Date;
  }): PersistedEvidenceResult {
    return this.db.transaction(() => {
      const current = this.requireConcept(params.conceptId);
      const verifiedPassCount = countVerifiedPasses(this.db, current.id);
      const transition = applyEvidenceToConcept({
        concept: current,
        evidenceTier: params.evidenceTier,
        fsrsRating: params.fsrsRating,
        verifiedPassCount,
        now: params.now,
        config: this.config.memory,
      });

      const timestamp = params.now.toISOString();
      const updated = updateConceptFsrsAndMastery(this.db, {
        conceptId: current.id,
        masteryLevel: transition.masteryLevel,
        fsrs: transition.fsrs,
        lastEvidenceTier: params.evidenceTier,
        lastEvidenceAt: timestamp,
      });
      if (!updated) {
        throw notFound("concept_not_found", "原子概念不存在。");
      }

      const event = appendMasteryEvent(this.db, {
        courseId: current.courseId,
        conceptId: current.id,
        evidenceTier: params.evidenceTier,
        sourceKind: params.sourceKind,
        fsrsRating: params.fsrsRating,
        sessionId: params.sessionId ?? null,
        messageId: params.messageId ?? null,
        usedEscapeHatch: params.usedEscapeHatch,
        prevStability: transition.prevStability,
        nextStability: transition.nextStability,
        prevDifficulty: transition.prevDifficulty,
        nextDifficulty: transition.nextDifficulty,
        note: params.note ?? null,
        createdAt: timestamp,
      });

      return {
        concept: {
          ...updated,
          retrievability: transition.retrievability,
        },
        event,
        previousMasteryLevel: transition.previousMasteryLevel,
      };
    })();
  }

  /** 列出课程内所有原子概念，并实时附带动态计算的 `retrievability` 与来源文档页码（ADR-022 / ADR-025）。 */
  listConcepts(courseId: string, now: Date = new Date()): Concept[] {
    this.requireCourse(courseId);
    return this.enrichConcepts(courseId, listConceptsByCourse(this.db, courseId), now);
  }

  /** 手动创建（或按同 slug 幂等更新元信息）一个原子概念。 */
  createManualConcept(
    courseId: string,
    input: CreateConceptRequest,
    now: Date = new Date(),
  ): Concept {
    this.requireCourse(courseId);
    if (input.documentId !== undefined) {
      const doc = getDocument(this.db, input.documentId);
      if (!doc || doc.courseId !== courseId) {
        throw badRequest("invalid_document", "关联文档不存在或不属于当前课程。");
      }
    }

    const slug = slugifyConceptTitle(input.title);
    const result = upsertConcept(this.db, {
      courseId,
      slug,
      title: input.title,
      description: input.description ?? null,
      documentId: input.documentId ?? null,
      chunkIds: input.chunkIds ?? [],
      prerequisites: input.prerequisites ?? [],
    });
    return this.withRetrievability(result.concept, now);
  }

  /** 删除单个原子概念（级联删除其 `mastery_events`）。 */
  deleteConcept(conceptId: string): void {
    const deleted = deleteConceptRow(this.db, conceptId);
    if (!deleted) {
      throw notFound("concept_not_found", "原子概念不存在。");
    }
  }

  /** 从课程的 W1 摘要树或文档标题/大纲按需抽取原子概念（幂等 upsert）。 */
  async extractConcepts(
    courseId: string,
    documentIds?: readonly string[],
    now: Date = new Date(),
  ): Promise<ExtractConceptsResponse> {
    this.requireCourse(courseId);
    if (documentIds !== undefined && documentIds.length > 0) {
      const courseDocIds = new Set(listDocumentsByCourse(this.db, courseId).map((d) => d.id));
      for (const documentId of documentIds) {
        if (!courseDocIds.has(documentId)) {
          throw badRequest("invalid_document", "包含不存在或不属于当前课程的文档。");
        }
      }
    }

    const result = await extractConceptsForCourse({
      db: this.db,
      courseId,
      ...(documentIds !== undefined ? { documentIds } : {}),
      fastChat: this.fastChat,
      logger: this.logger,
    });

    return {
      courseId: result.courseId,
      extracted: result.extracted,
      created: result.created,
      updated: result.updated,
      concepts: this.enrichConcepts(courseId, result.concepts, now),
    };
  }

  /** 查询单个原子概念按时间倒序排列的完整 `mastery_events` 血缘链。 */
  getConceptEvents(conceptId: string, limit = 100): ConceptEventsResponse {
    this.requireConcept(conceptId);
    const events = listMasteryEventsByConcept(this.db, conceptId, limit);
    return { conceptId, events };
  }

  /**
   * 查阅/解题命中关联 chunk 时写入 `exposure` 证据事件（绝不触碰 FSRS 卡片）。
   */
  recordExposure(input: RecordExposureInput): MasteryEvent[] {
    if (input.chunkIds.length === 0) return [];
    const now = input.now ?? new Date();
    const matched = findConceptsByChunkIds(this.db, input.courseId, input.chunkIds);
    const events: MasteryEvent[] = [];

    for (const concept of matched) {
      const persisted = this.applyAndPersistEvidence({
        conceptId: concept.id,
        evidenceTier: "exposure",
        sourceKind: "chat_explain",
        fsrsRating: null,
        usedEscapeHatch: false,
        sessionId: input.sessionId ?? null,
        messageId: input.messageId ?? null,
        note: input.note ?? "查阅/解题命中概念依据",
        now,
      });
      events.push(persisted.event);
    }

    return events;
  }

  /**
   * 记录用户自评：
   * - `known` → `self_claim` + `fsrsRating = null`（最高 `claimed`，不涨 FSRS 稳定性）；
   * - `forgot` → `self_claim` + `Again(1)`（`fsrs.due = now` 立即进入今日复习队列）。
   */
  recordSelfCheck(input: RecordSelfCheckInput): ConceptSelfCheckResponse {
    this.requireConcept(input.conceptId);
    const now = input.now ?? new Date();
    const isForgot = input.rating === "forgot";
    const persisted = this.applyAndPersistEvidence({
      conceptId: input.conceptId,
      evidenceTier: "self_claim",
      sourceKind: "self_review",
      fsrsRating: isForgot ? 1 : null,
      usedEscapeHatch: false,
      note:
        input.note ??
        (isForgot ? "用户自评遗忘，已提前加入今日复习队列" : "用户自评已懂（低置信度）"),
      now,
    });
    return {
      concept: this.withRetrievability(persisted.concept, now),
      event: persisted.event,
    };
  }

  /**
   * 记录苏格拉底教练回合通关或逃生阀揭晓结论（严格执行 ADR-022 四级证据映射）：
   * - 若绑定 `conceptId` 直接更新该概念，否则按 `anchorChunkIds` 重合度匹配最相关概念；
   * - 返回更新后的 `MasteryUpdateEventData`（供 P1-4.3 SSE `mastery_update` 推送）；若课程内无匹配概念则返回 `null`。
   */
  recordCoachOutcome(input: RecordCoachOutcomeInput): MasteryUpdateEventData | null {
    const now = input.now ?? new Date();
    let target: Concept | null = null;

    if (input.conceptId) {
      const explicit = getConcept(this.db, input.conceptId);
      if (explicit && explicit.courseId === input.courseId) {
        target = explicit;
      }
    }
    if (!target && input.anchorChunkIds.length > 0) {
      target = findConceptsByChunkIds(this.db, input.courseId, input.anchorChunkIds)[0] ?? null;
    }
    if (!target && input.targetTopic && input.targetTopic.trim().length > 0) {
      target = getConceptBySlug(
        this.db,
        input.courseId,
        slugifyConceptTitle(input.targetTopic),
      );
    }
    if (!target) return null;

    let evidenceTier: EvidenceTier;
    let fsrsRating: FsrsRating;
    let usedEscapeHatch: boolean;
    let note: string;

    if (input.usedEscapeHatch || input.outcome === "revealed") {
      evidenceTier = "exposure";
      fsrsRating = 1;
      usedEscapeHatch = true;
      note = "coach 逃生阀揭晓解析";
    } else if (input.outcome === "hinted_pass" || input.hintCount > 0) {
      evidenceTier = "hinted_pass";
      fsrsRating = 2;
      usedEscapeHatch = false;
      note = `coach 借助提示通关（提示 ${input.hintCount} 次）`;
    } else {
      evidenceTier = "verified_pass";
      fsrsRating = input.stuckCount === 0 && input.stretchCount > 0 ? 4 : 3;
      usedEscapeHatch = false;
      note =
        fsrsRating === 4
          ? "coach 零卡壳独立通关并通过边界追问"
          : "coach 无提示独立通关";
    }

    const persisted = this.applyAndPersistEvidence({
      conceptId: target.id,
      evidenceTier,
      sourceKind: "coach_turn",
      fsrsRating,
      usedEscapeHatch,
      sessionId: input.sessionId ?? null,
      messageId: input.messageId ?? null,
      note,
      now,
    });

    return {
      conceptId: persisted.concept.id,
      conceptTitle: persisted.concept.title,
      evidenceTier,
      masteryLevel: persisted.concept.masteryLevel,
      previousMasteryLevel: persisted.previousMasteryLevel,
      fsrsDue: persisted.concept.fsrs.due,
      scheduledDays: persisted.concept.fsrs.scheduledDays,
      retrievability: persisted.concept.retrievability ?? null,
      usedEscapeHatch,
    };
  }

  /**
   * 构造课程每日抗遗忘复习队列（ADR-022）：
   * 排序规则：已到期且可提取性 $R$ 最低 → 未排期薄弱概念（`exposed / claimed / developing`）→ 每日新学配额 `dailyNewLimit` 内 `unseen`。
   */
  getDueReviewQueue(courseId: string, now: Date = new Date()): DueReviewQueueResponse {
    this.requireCourse(courseId);
    const nowMs = now.getTime();
    const concepts = this.enrichConcepts(courseId, listConceptsByCourse(this.db, courseId), now);

    let masteredCount = 0;
    let developingCount = 0;
    let unseenCount = 0;

    const overdueItems: DueReviewItem[] = [];
    const weakItems: DueReviewItem[] = [];
    const newCandidates: DueReviewItem[] = [];

    for (const concept of concepts) {
      if (concept.masteryLevel === "mastered") masteredCount += 1;
      else if (concept.masteryLevel === "developing") developingCount += 1;
      else if (concept.masteryLevel === "unseen") unseenCount += 1;

      const retrievability = concept.retrievability ?? null;
      const overdue = isDueAt(concept.fsrs.due, nowMs);

      if (overdue) {
        overdueItems.push({
          concept,
          reason: "overdue",
          overdue: true,
          retrievability,
          dueAt: concept.fsrs.due,
        });
      } else if (concept.fsrs.due === null && concept.masteryLevel === "unseen") {
        newCandidates.push({
          concept,
          reason: "new",
          overdue: false,
          retrievability,
          dueAt: null,
        });
      } else if (concept.fsrs.due === null && concept.masteryLevel !== "mastered") {
        weakItems.push({
          concept,
          reason: "weak",
          overdue: false,
          retrievability,
          dueAt: null,
        });
      }
    }

    overdueItems.sort((left, right) => {
      const leftR = left.retrievability ?? 0;
      const rightR = right.retrievability ?? 0;
      if (leftR !== rightR) return leftR - rightR;
      const dueDiff = compareDueIsoAsc(left.dueAt, right.dueAt);
      if (dueDiff !== 0) return dueDiff;
      return left.concept.createdAt.localeCompare(right.concept.createdAt);
    });

    weakItems.sort((left, right) => {
      const rankDiff =
        WEAK_LEVEL_RANK[left.concept.masteryLevel] - WEAK_LEVEL_RANK[right.concept.masteryLevel];
      if (rankDiff !== 0) return rankDiff;
      return left.concept.createdAt.localeCompare(right.concept.createdAt);
    });

    const newLimit = Math.max(0, Math.floor(this.config.memory.dailyNewLimit));
    const newItems = newCandidates.slice(0, newLimit);
    const items = [...overdueItems, ...weakItems, ...newItems];

    return {
      courseId,
      generatedAt: now.toISOString(),
      stats: {
        totalConcepts: concepts.length,
        dueCount: items.length,
        overdueCount: overdueItems.length,
        masteredCount,
        developingCount,
        unseenCount,
      },
      items,
    };
  }

  /**
   * 构造供 `ContextBuilder` 注入末条 user 前置块的精简学习者薄弱点快照（最多 5 条，无概念或无薄弱/到期概念返回 `undefined`）。
   */
  buildLearnerSnapshot(
    courseId: string,
    documentIds?: readonly string[],
    now: Date = new Date(),
  ): LearnerSnapshot | undefined {
    const allConcepts = listConceptsByCourse(this.db, courseId);
    if (allConcepts.length === 0) return undefined;

    const nowMs = now.getTime();
    const docFilter =
      documentIds && documentIds.length > 0 ? new Set(documentIds) : null;

    let dueCount = 0;
    const candidates: {
      concept: Concept;
      retrievability: number | null;
      due: boolean;
      priorityGroup: number;
    }[] = [];

    for (const raw of allConcepts) {
      const retrievability = computeRetrievability(raw.fsrs, now, this.config.memory);
      const concept: Concept = { ...raw, retrievability };
      const due = isDueAt(concept.fsrs.due, nowMs);
      if (due) dueCount += 1;

      if (docFilter && concept.documentId !== null && !docFilter.has(concept.documentId)) {
        continue;
      }

      // 非到期且已掌握的概念属于健康记忆，不占用薄弱点快照槽位
      if (concept.masteryLevel === "mastered" && !due) {
        continue;
      }

      let priorityGroup: number;
      if (due) {
        priorityGroup = 0;
      } else if (concept.fsrs.due === null && concept.masteryLevel !== "unseen") {
        priorityGroup = 1;
      } else if (concept.masteryLevel !== "unseen") {
        priorityGroup = 2;
      } else {
        priorityGroup = 3;
      }

      candidates.push({
        concept,
        retrievability: concept.retrievability ?? null,
        due,
        priorityGroup,
      });
    }

    if (candidates.length === 0) return undefined;

    candidates.sort((left, right) => {
      if (left.priorityGroup !== right.priorityGroup) {
        return left.priorityGroup - right.priorityGroup;
      }
      const leftR = left.retrievability ?? 0;
      const rightR = right.retrievability ?? 0;
      if (leftR !== rightR) return leftR - rightR;
      const rankDiff =
        WEAK_LEVEL_RANK[left.concept.masteryLevel] - WEAK_LEVEL_RANK[right.concept.masteryLevel];
      if (rankDiff !== 0) return rankDiff;
      return left.concept.createdAt.localeCompare(right.concept.createdAt);
    });

    const weakConcepts: LearnerSnapshotItem[] = candidates
      .slice(0, MAX_LEARNER_SNAPSHOT_ITEMS)
      .map((entry) => {
        const latestEvent = listMasteryEventsByConcept(this.db, entry.concept.id, 1)[0];
        const lastNote = latestEvent?.note?.trim();
        return {
          conceptId: entry.concept.id,
          title: entry.concept.title,
          masteryLevel: entry.concept.masteryLevel,
          retrievability: entry.retrievability,
          due: entry.due,
          ...(lastNote ? { lastNote } : {}),
        };
      });

    return {
      courseId,
      dueCount,
      weakConcepts,
    };
  }
}
