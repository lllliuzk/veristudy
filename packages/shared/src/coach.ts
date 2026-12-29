import { z } from "zod";

/** 苏格拉底教练六阶段状态机（ADR-020 / docs/DESIGN.md §11）。 */
export const coachStages = [
  "diagnose",
  "probe",
  "hint",
  "stretch",
  "resolved",
  "revealed",
] as const;
export type CoachStage = (typeof coachStages)[number];
export const coachStageSchema = z.enum(coachStages);

/** 教练模式回合动作与显式逃生阀（ADR-020）。 */
export const coachActions = ["answer", "hint", "reveal", "reset"] as const;
export type CoachAction = (typeof coachActions)[number];
export const coachActionSchema = z.enum(coachActions);

/** 教练回合通关/揭晓结论（供 P1-4 掌握度四级证据分层消费，ADR-020 / ADR-022）。 */
export const coachOutcomes = ["verified_pass", "hinted_pass", "revealed"] as const;
export type CoachOutcome = (typeof coachOutcomes)[number];
export const coachOutcomeSchema = z.enum(coachOutcomes);

/** Pedagogical Critic 对学生本轮作答的诊断分类（ADR-020）。 */
export const coachStudentAssessments = [
  "incorrect",
  "partial",
  "correct",
  "off_topic",
  "asking_question",
] as const;
export type CoachStudentAssessment = (typeof coachStudentAssessments)[number];
export const coachStudentAssessmentSchema = z.enum(coachStudentAssessments);

/** 持久化在 SQLite `coach_states` 表中的会话教练状态（ADR-020 / docs/DESIGN.md §16）。 */
export const coachStateSchema = z.object({
  sessionId: z.string().min(1),
  courseId: z.string().min(1),
  stage: coachStageSchema,
  targetTopic: z.string().nullable(),
  questionId: z.string().min(1).nullable(),
  /** 可选：绑定的原子概念 ID（P1-4 / ADR-022，用于复习队列一键切入抽查与闭环回写）。 */
  conceptId: z.string().min(1).nullable().optional(),
  anchorChunkIds: z.array(z.string().min(1)),
  stuckCount: z.number().int().nonnegative(),
  hintCount: z.number().int().nonnegative(),
  stretchCount: z.number().int().nonnegative(),
  usedEscapeHatch: z.boolean(),
  lastOutcome: coachOutcomeSchema.nullable(),
  updatedAt: z.string().min(1),
});
export type CoachState = z.infer<typeof coachStateSchema>;

/** 落库于 `messages.coach_meta_json` 并随 SSE `done` 透传的单轮教练元数据（ADR-020）。 */
export const coachTurnMetaSchema = z.object({
  stage: coachStageSchema,
  nextStage: coachStageSchema.optional(),
  action: coachActionSchema,
  revealCitations: z.boolean(),
  stuckCount: z.number().int().nonnegative(),
  hintCount: z.number().int().nonnegative(),
  stretchCount: z.number().int().nonnegative().optional(),
  usedEscapeHatch: z.boolean(),
  outcome: coachOutcomeSchema.nullable().optional(),
  studentAssessment: coachStudentAssessmentSchema.nullable().optional(),
  criticPassedFirstTry: z.boolean().optional(),
  criticRewrites: z.number().int().nonnegative().optional(),
  violations: z.array(z.string().min(1)).optional(),
  fallbackUsed: z.boolean().optional(),
});
export type CoachTurnMeta = z.infer<typeof coachTurnMetaSchema>;

/** 传给 ContextBuilder 的当轮教练上下文参数（docs/DESIGN.md §8.1 / ADR-025）。 */
export const coachContextInputSchema = z.object({
  stage: coachStageSchema,
  revealCitations: z.boolean(),
  stuckCount: z.number().int().nonnegative(),
  hintCount: z.number().int().nonnegative(),
  targetTopic: z.string().min(1).optional(),
  /** P1.5（ADR-025）：关联的历史误区或近期 reveal/hint 薄弱点，用于靶向变式设问。 */
  targetMisconceptions: z.array(z.string().min(1)).optional(),
  /** P1.5（ADR-025）：是否为新题首轮或复习抽查起手轮（直接基于依据抛具体考题）。 */
  isInitialTurn: z.boolean().optional(),
  /** P1.5（ADR-025）：绑定概念的检验要点说明（可选）。 */
  conceptDescription: z.string().min(1).optional(),
});
export type CoachContextInput = z.infer<typeof coachContextInputSchema>;
