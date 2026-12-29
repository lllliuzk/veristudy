import { z } from "zod";

import { domainKindSchema } from "./domain.js";
import { dueReviewItemSchema, masteryEventSchema } from "./memory.js";

/** 学习计划节奏模式（ADR-028）：light=0.6× 减负，normal=1.0× 正常，sprint=1.4× 冲刺。 */
export const studyPlanPaceModes = ["light", "normal", "sprint"] as const;
export type StudyPlanPaceMode = (typeof studyPlanPaceModes)[number];
export const studyPlanPaceModeSchema = z.enum(studyPlanPaceModes);

/** 学习计划生命周期状态（ADR-028）。 */
export const studyPlanStatuses = ["active", "paused", "completed"] as const;
export type StudyPlanStatus = (typeof studyPlanStatuses)[number];
export const studyPlanStatusSchema = z.enum(studyPlanStatuses);

/** 学习计划生成方式（ADR-028）。 */
export const studyPlanGenerationModes = ["ai", "rule"] as const;
export type StudyPlanGenerationMode = (typeof studyPlanGenerationModes)[number];
export const studyPlanGenerationModeSchema = z.enum(studyPlanGenerationModes);

/** 学习计划任务类型（ADR-028）。 */
export const studyPlanTaskKinds = [
  "read_section",
  "review_concept",
  "practice",
  "custom",
] as const;
export type StudyPlanTaskKind = (typeof studyPlanTaskKinds)[number];
export const studyPlanTaskKindSchema = z.enum(studyPlanTaskKinds);

/** 学习计划任务状态（ADR-028）。 */
export const studyPlanTaskStatuses = [
  "pending",
  "in_progress",
  "done",
  "skipped",
] as const;
export type StudyPlanTaskStatus = (typeof studyPlanTaskStatuses)[number];
export const studyPlanTaskStatusSchema = z.enum(studyPlanTaskStatuses);

/** 本地日历日格式 `YYYY-MM-DD`（严禁用 UTC 跨日错位，ADR-028）。 */
export const isoCalendarDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/u, "日期格式必须为 YYYY-MM-DD");

/** 课程级学习计划实体（对应 SQLite `study_plans` 表，ADR-028）。 */
export const studyPlanSchema = z.object({
  id: z.string().min(1),
  courseId: z.string().min(1),
  title: z.string().min(1),
  goal: z.string().min(1),
  startDate: isoCalendarDateSchema,
  targetDate: isoCalendarDateSchema,
  dailyMinutes: z.number().int().min(15).max(480),
  paceMode: studyPlanPaceModeSchema,
  restWeekdays: z.array(z.number().int().min(0).max(6)),
  restDates: z.array(isoCalendarDateSchema),
  status: studyPlanStatusSchema,
  generationMode: studyPlanGenerationModeSchema,
  aiRationale: z.string().nullable(),
  lastRebalancedDate: isoCalendarDateSchema.nullable(),
  lastAdjustmentNote: z.string().nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type StudyPlan = z.infer<typeof studyPlanSchema>;

/** 学习计划任务实体（对应 SQLite `study_plan_tasks` 表，ADR-028）。 */
export const studyPlanTaskSchema = z.object({
  id: z.string().min(1),
  planId: z.string().min(1),
  courseId: z.string().min(1),
  phaseTitle: z.string().nullable(),
  title: z.string().min(1),
  description: z.string().nullable(),
  taskKind: studyPlanTaskKindSchema,
  status: studyPlanTaskStatusSchema,
  scheduledDate: isoCalendarDateSchema,
  originalDate: isoCalendarDateSchema,
  estimatedMinutes: z.number().int().min(5).max(240),
  priority: z.number().int(),
  ordinal: z.number().int().nonnegative(),
  documentId: z.string().min(1).nullable(),
  documentTitle: z.string().min(1).nullable().optional(),
  summaryNodeId: z.string().min(1).nullable(),
  pageStart: z.number().int().positive().nullable(),
  pageEnd: z.number().int().positive().nullable(),
  conceptId: z.string().min(1).nullable(),
  conceptTitle: z.string().min(1).nullable().optional(),
  manualPinned: z.boolean(),
  rolloverCount: z.number().int().nonnegative(),
  autoCompleted: z.boolean(),
  completedAt: z.string().min(1).nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type StudyPlanTask = z.infer<typeof studyPlanTaskSchema>;

/** 容量不足预警（绝不静默丢弃任务，而是给出建议顺延截止日，ADR-028）。 */
export const planCapacityWarningSchema = z.object({
  overloadMinutes: z.number().int().nonnegative(),
  remainingMinutes: z.number().int().nonnegative(),
  availableMinutes: z.number().int().nonnegative(),
  suggestedTargetDate: isoCalendarDateSchema,
  message: z.string().min(1),
});
export type PlanCapacityWarning = z.infer<typeof planCapacityWarningSchema>;

/** 今日 FSRS-6 复习负荷与预算分配（ADR-028）。 */
export const studyPlanFsrsLoadSchema = z.object({
  dueCount: z.number().int().nonnegative(),
  overdueCount: z.number().int().nonnegative(),
  reservedMinutes: z.number().int().nonnegative(),
  effectiveDailyBudget: z.number().int().nonnegative(),
  todayNewLearningBudget: z.number().int().nonnegative(),
});
export type StudyPlanFsrsLoad = z.infer<typeof studyPlanFsrsLoadSchema>;

/** 课程学习计划汇总统计（ADR-028）。 */
export const studyPlanStatsSchema = z.object({
  totalTasks: z.number().int().nonnegative(),
  completedTasks: z.number().int().nonnegative(),
  pendingTasks: z.number().int().nonnegative(),
  inProgressTasks: z.number().int().nonnegative(),
  skippedTasks: z.number().int().nonnegative(),
  todayTasksTotal: z.number().int().nonnegative(),
  todayTasksDone: z.number().int().nonnegative(),
  daysRemaining: z.number().int(),
  completionRate: z.number().min(0).max(1),
  isRestDayToday: z.boolean(),
});
export type StudyPlanStats = z.infer<typeof studyPlanStatsSchema>;

/** GET /api/courses/:id/plan 等接口统一详情响应（ADR-028）。 */
export const studyPlanDetailResponseSchema = z.object({
  courseId: z.string().min(1),
  date: isoCalendarDateSchema,
  plan: studyPlanSchema.nullable(),
  tasks: z.array(studyPlanTaskSchema),
  stats: studyPlanStatsSchema.nullable(),
  fsrsLoad: studyPlanFsrsLoadSchema,
  capacityWarning: planCapacityWarningSchema.nullable(),
  rebalanced: z.boolean(),
  rebalanceNote: z.string().nullable(),
});
export type StudyPlanDetailResponse = z.infer<typeof studyPlanDetailResponseSchema>;

/** POST /api/courses/:id/plan/generate 请求体（ADR-028）。 */
export const generateStudyPlanRequestSchema = z.object({
  goal: z.string().trim().min(1).max(400),
  title: z.string().trim().min(1).max(120).optional(),
  targetDate: isoCalendarDateSchema,
  dailyMinutes: z.number().int().min(15).max(480).default(60),
  paceMode: studyPlanPaceModeSchema.default("normal"),
  restWeekdays: z.array(z.number().int().min(0).max(6)).max(6).default([]),
  restDates: z.array(isoCalendarDateSchema).max(60).default([]),
  useAi: z.boolean().default(true),
  documentIds: z.array(z.string().min(1)).optional(),
  preserveCompleted: z.boolean().default(false),
  date: isoCalendarDateSchema.optional(),
  tzOffset: z.number().int().min(-840).max(840).optional(),
});
export type GenerateStudyPlanRequest = z.infer<typeof generateStudyPlanRequestSchema>;

/** PATCH /api/courses/:id/plan 请求体（ADR-028）。 */
export const updateStudyPlanRequestSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  goal: z.string().trim().min(1).max(400).optional(),
  targetDate: isoCalendarDateSchema.optional(),
  dailyMinutes: z.number().int().min(15).max(480).optional(),
  paceMode: studyPlanPaceModeSchema.optional(),
  restWeekdays: z.array(z.number().int().min(0).max(6)).max(6).optional(),
  restDates: z.array(isoCalendarDateSchema).max(60).optional(),
  status: studyPlanStatusSchema.optional(),
  rebalance: z.boolean().default(true),
  date: isoCalendarDateSchema.optional(),
  tzOffset: z.number().int().min(-840).max(840).optional(),
});
export type UpdateStudyPlanRequest = z.infer<typeof updateStudyPlanRequestSchema>;

/** POST /api/courses/:id/plan/rebalance 请求体（ADR-028）。 */
export const rebalanceStudyPlanRequestSchema = z.object({
  paceMode: studyPlanPaceModeSchema.optional(),
  markTodayRest: z.boolean().optional(),
  unmarkTodayRest: z.boolean().optional(),
  extendToFit: z.boolean().optional(),
  date: isoCalendarDateSchema.optional(),
  tzOffset: z.number().int().min(-840).max(840).optional(),
});
export type RebalanceStudyPlanRequest = z.infer<typeof rebalanceStudyPlanRequestSchema>;

/** POST /api/courses/:id/plan/tasks 请求体（ADR-028）。 */
export const createStudyPlanTaskRequestSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(1000).optional(),
  phaseTitle: z.string().trim().max(80).optional(),
  taskKind: studyPlanTaskKindSchema.default("custom"),
  scheduledDate: isoCalendarDateSchema,
  estimatedMinutes: z.number().int().min(5).max(240).default(25),
  documentId: z.string().min(1).optional(),
  pageStart: z.number().int().positive().optional(),
  pageEnd: z.number().int().positive().optional(),
  conceptId: z.string().min(1).optional(),
});
export type CreateStudyPlanTaskRequest = z.infer<typeof createStudyPlanTaskRequestSchema>;

/** PATCH /api/plan-tasks/:id 请求体（ADR-028）。 */
export const updateStudyPlanTaskRequestSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(1000).nullable().optional(),
  phaseTitle: z.string().trim().max(80).nullable().optional(),
  scheduledDate: isoCalendarDateSchema.optional(),
  estimatedMinutes: z.number().int().min(5).max(240).optional(),
  status: studyPlanTaskStatusSchema.optional(),
  manualPinned: z.boolean().optional(),
});
export type UpdateStudyPlanTaskRequest = z.infer<typeof updateStudyPlanTaskRequestSchema>;

export const studyPlanTaskResponseSchema = z.object({
  task: studyPlanTaskSchema,
});
export type StudyPlanTaskResponse = z.infer<typeof studyPlanTaskResponseSchema>;

/** 今日活动：单条掌握事件 + 概念标题（ADR-028）。 */
export const todayActivityEventSchema = z.object({
  event: masteryEventSchema,
  conceptTitle: z.string().min(1),
});
export type TodayActivityEvent = z.infer<typeof todayActivityEventSchema>;

/** 今日活动：单条活跃对话（ADR-028）。 */
export const todayActivitySessionSchema = z.object({
  sessionId: z.string().min(1),
  courseId: z.string().min(1),
  title: z.string().min(1),
  todayMessageCount: z.number().int().nonnegative(),
  lastMessageAt: z.string().min(1),
});
export type TodayActivitySession = z.infer<typeof todayActivitySessionSchema>;

/** 今日活动：今日引用/查阅过的课件与页码集合（ADR-028）。 */
export const todayStudiedDocumentSchema = z.object({
  documentId: z.string().min(1),
  documentTitle: z.string().min(1),
  pages: z.array(z.number().int().positive()),
});
export type TodayStudiedDocument = z.infer<typeof todayStudiedDocumentSchema>;

/** 今日总览单课计划摘要（ADR-028）。 */
export const todayCoursePlanBriefSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  goal: z.string().min(1),
  targetDate: isoCalendarDateSchema,
  daysRemaining: z.number().int(),
  paceMode: studyPlanPaceModeSchema,
  dailyMinutes: z.number().int().min(15).max(480),
  totalTasks: z.number().int().nonnegative(),
  completedTasks: z.number().int().nonnegative(),
  isRestDayToday: z.boolean(),
  lastAdjustmentNote: z.string().nullable(),
  capacityWarning: planCapacityWarningSchema.nullable(),
});
export type TodayCoursePlanBrief = z.infer<typeof todayCoursePlanBriefSchema>;

/** 今日总览单课分区（ADR-028）。 */
export const todayCourseSectionSchema = z.object({
  courseId: z.string().min(1),
  courseName: z.string().min(1),
  domain: domainKindSchema,
  plan: todayCoursePlanBriefSchema.nullable(),
  todayTasks: z.array(studyPlanTaskSchema),
  dueReviews: z.array(dueReviewItemSchema),
  dueReviewCount: z.number().int().nonnegative(),
  overdueReviewCount: z.number().int().nonnegative(),
  fsrsLoad: studyPlanFsrsLoadSchema,
  todayActivity: z.object({
    events: z.array(todayActivityEventSchema),
    sessions: z.array(todayActivitySessionSchema),
    studiedDocuments: z.array(todayStudiedDocumentSchema),
  }),
});
export type TodayCourseSection = z.infer<typeof todayCourseSectionSchema>;

/** GET /api/today 跨课程今日总览响应（ADR-028）。 */
export const todayOverviewResponseSchema = z.object({
  date: isoCalendarDateSchema,
  generatedAt: z.string().min(1),
  summary: z.object({
    plannedTasksTotal: z.number().int().nonnegative(),
    plannedTasksDone: z.number().int().nonnegative(),
    plannedMinutesTotal: z.number().int().nonnegative(),
    plannedMinutesDone: z.number().int().nonnegative(),
    dueReviewsCount: z.number().int().nonnegative(),
    overdueReviewsCount: z.number().int().nonnegative(),
    studiedEventsCount: z.number().int().nonnegative(),
    verifiedPassCount: z.number().int().nonnegative(),
    hintedPassCount: z.number().int().nonnegative(),
    exposureCount: z.number().int().nonnegative(),
    activeSessionsCount: z.number().int().nonnegative(),
    studiedDocumentsCount: z.number().int().nonnegative(),
  }),
  courses: z.array(todayCourseSectionSchema),
});
export type TodayOverviewResponse = z.infer<typeof todayOverviewResponseSchema>;

/** ContextBuilder 末条 user 前置学习计划轻量快照（≤240 token，严禁入 systemPrompt 或校验池，ADR-028）。 */
export const studyPlanContextSnapshotSchema = z.object({
  goal: z.string().min(1),
  targetDate: isoCalendarDateSchema,
  daysRemaining: z.number().int(),
  paceMode: studyPlanPaceModeSchema,
  todayTasks: z.array(z.string().min(1)).max(5),
  completedTodayCount: z.number().int().nonnegative(),
});
export type StudyPlanContextSnapshot = z.infer<typeof studyPlanContextSnapshotSchema>;
