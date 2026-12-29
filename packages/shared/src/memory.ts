import { z } from "zod";

/** 原子概念五档掌握等级（ADR-022 / docs/DESIGN.md §12, §16）。 */
export const masteryLevels = [
  "unseen",
  "exposed",
  "claimed",
  "developing",
  "mastered",
] as const;
export type MasteryLevel = (typeof masteryLevels)[number];
export const masteryLevelSchema = z.enum(masteryLevels);

/** 四级掌握证据来源分层（防虚增不变量，ADR-022）。 */
export const evidenceTiers = [
  "exposure",
  "self_claim",
  "hinted_pass",
  "verified_pass",
] as const;
export type EvidenceTier = (typeof evidenceTiers)[number];
export const evidenceTierSchema = z.enum(evidenceTiers);

/** 掌握度事件触发来源（ADR-022 / docs/DESIGN.md §16）。 */
export const masteryEventSources = [
  "chat_explain",
  "coach_turn",
  "self_review",
  "manual_check",
] as const;
export type MasteryEventSource = (typeof masteryEventSources)[number];
export const masteryEventSourceSchema = z.enum(masteryEventSources);

/** FSRS-6 卡片状态枚举（与 ts-fsrs State 一致：0=New, 1=Learning, 2=Review, 3=Relearning）。 */
export const fsrsCardStateSchema = z.object({
  state: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
  due: z.string().min(1).nullable(),
  stability: z.number().finite().nonnegative(),
  difficulty: z.number().finite().nonnegative(),
  elapsedDays: z.number().int().nonnegative(),
  scheduledDays: z.number().int().nonnegative(),
  learningSteps: z.number().int().nonnegative(),
  reps: z.number().int().nonnegative(),
  lapses: z.number().int().nonnegative(),
  lastReview: z.string().min(1).nullable(),
});
export type FsrsCardState = z.infer<typeof fsrsCardStateSchema>;

/** FSRS-6 评分枚举（与 ts-fsrs Rating 一致：1=Again, 2=Hard, 3=Good, 4=Easy）。 */
export const fsrsRatingSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
]);
export type FsrsRating = z.infer<typeof fsrsRatingSchema>;

/** 原子概念实体（对应 SQLite `concepts` 表，并可选附带实时动态计算的 `retrievability`，ADR-022）。 */
export const conceptSchema = z.object({
  id: z.string().min(1),
  courseId: z.string().min(1),
  slug: z.string().min(1),
  title: z.string().min(1),
  description: z.string().nullable(),
  documentId: z.string().min(1).nullable(),
  sourceSummaryId: z.string().min(1).nullable(),
  chunkIds: z.array(z.string().min(1)),
  prerequisites: z.array(z.string().min(1)),
  /** P1.5（ADR-025 / I-39）：来源文档标题（由 documentId / chunkIds 推导）。 */
  documentTitle: z.string().min(1).nullable().optional(),
  /** P1.5（ADR-025 / I-39）：关联原文起始页码（由 chunkIds 推导）。 */
  pageStart: z.number().int().positive().nullable().optional(),
  /** P1.5（ADR-025 / I-39）：关联原文结束页码（由 chunkIds 推导）。 */
  pageEnd: z.number().int().positive().nullable().optional(),
  masteryLevel: masteryLevelSchema,
  fsrs: fsrsCardStateSchema,
  /** 实时由 ts-fsrs 计算的可提取性 R(t) ∈ [0, 1]；未复习过的新卡为 null，不持久化陈旧值。 */
  retrievability: z.number().finite().min(0).max(1).nullable().optional(),
  lastEvidenceTier: evidenceTierSchema.nullable(),
  lastEvidenceAt: z.string().min(1).nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type Concept = z.infer<typeof conceptSchema>;

/** 不可变掌握度证据事件（对应 SQLite `mastery_events` 表，提供可审计血缘，ADR-022）。 */
export const masteryEventSchema = z.object({
  id: z.string().min(1),
  courseId: z.string().min(1),
  conceptId: z.string().min(1),
  evidenceTier: evidenceTierSchema,
  sourceKind: masteryEventSourceSchema,
  fsrsRating: fsrsRatingSchema.nullable(),
  sessionId: z.string().min(1).nullable(),
  messageId: z.string().min(1).nullable(),
  usedEscapeHatch: z.boolean(),
  prevStability: z.number().finite().nonnegative().nullable(),
  nextStability: z.number().finite().nonnegative().nullable(),
  prevDifficulty: z.number().finite().nonnegative().nullable(),
  nextDifficulty: z.number().finite().nonnegative().nullable(),
  note: z.string().nullable(),
  createdAt: z.string().min(1),
});
export type MasteryEvent = z.infer<typeof masteryEventSchema>;

/** 每日到期复习队列条目入队原因（ADR-022）。 */
export const dueReviewReasons = ["overdue", "weak", "new"] as const;
export type DueReviewReason = (typeof dueReviewReasons)[number];
export const dueReviewReasonSchema = z.enum(dueReviewReasons);

/** 每日复习队列单项（ADR-022）。 */
export const dueReviewItemSchema = z.object({
  concept: conceptSchema,
  reason: dueReviewReasonSchema,
  overdue: z.boolean(),
  retrievability: z.number().finite().min(0).max(1).nullable(),
  dueAt: z.string().min(1).nullable(),
});
export type DueReviewItem = z.infer<typeof dueReviewItemSchema>;

/** GET /api/courses/:id/reviews/due 响应（ADR-022）。 */
export const dueReviewQueueResponseSchema = z.object({
  courseId: z.string().min(1),
  generatedAt: z.string().min(1),
  stats: z.object({
    totalConcepts: z.number().int().nonnegative(),
    dueCount: z.number().int().nonnegative(),
    overdueCount: z.number().int().nonnegative(),
    masteredCount: z.number().int().nonnegative(),
    developingCount: z.number().int().nonnegative(),
    unseenCount: z.number().int().nonnegative(),
  }),
  items: z.array(dueReviewItemSchema),
});
export type DueReviewQueueResponse = z.infer<typeof dueReviewQueueResponseSchema>;

/** ContextBuilder 末条 user 前置学习者画像快照单条概念（ADR-022 / docs/DESIGN.md §8.1）。 */
export const learnerSnapshotItemSchema = z.object({
  conceptId: z.string().min(1),
  title: z.string().min(1),
  masteryLevel: masteryLevelSchema,
  retrievability: z.number().finite().min(0).max(1).nullable(),
  due: z.boolean(),
  lastNote: z.string().min(1).optional(),
});
export type LearnerSnapshotItem = z.infer<typeof learnerSnapshotItemSchema>;

/** ContextBuilder 末条 user 前置学习者薄弱点快照（最多 5 条，严禁写入 systemPrompt，ADR-022）。 */
export const learnerSnapshotSchema = z.object({
  courseId: z.string().min(1),
  dueCount: z.number().int().nonnegative(),
  weakConcepts: z.array(learnerSnapshotItemSchema).max(5),
});
export type LearnerSnapshot = z.infer<typeof learnerSnapshotSchema>;

/** 长会话滑动窗口外结构化认知摘要（ADR-023 第 1 条 / docs/DESIGN.md §8.1, §16）。 */
export const sessionCognitiveSummarySchema = z.object({
  sessionId: z.string().min(1),
  coveredUntilMessageId: z.string().min(1),
  coveredMessageCount: z.number().int().nonnegative(),
  currentGoal: z.string(),
  confirmedMastery: z.array(z.string().min(1)),
  exposedMisconceptions: z.array(z.string().min(1)),
  openQuestions: z.array(z.string().min(1)),
  updatedAt: z.string().min(1),
});
export type SessionCognitiveSummary = z.infer<typeof sessionCognitiveSummarySchema>;

/** SSE `mastery_update` 事件载荷（ADR-022 / docs/DESIGN.md §10.3）。 */
export const masteryUpdateEventDataSchema = z.object({
  conceptId: z.string().min(1),
  conceptTitle: z.string().min(1),
  evidenceTier: evidenceTierSchema,
  masteryLevel: masteryLevelSchema,
  previousMasteryLevel: masteryLevelSchema.optional(),
  fsrsDue: z.string().min(1).nullable(),
  scheduledDays: z.number().int().nonnegative().optional(),
  retrievability: z.number().finite().min(0).max(1).nullable(),
  usedEscapeHatch: z.boolean(),
});
export type MasteryUpdateEventData = z.infer<typeof masteryUpdateEventDataSchema>;
