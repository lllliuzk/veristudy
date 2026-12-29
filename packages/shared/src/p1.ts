import { z } from "zod";

import { chatModeSchema } from "./domain.js";

/** P1 预留类型：Inbox / Run / Procedure（P1.6 / ADR-030 正式落地 Procedure 流程记忆）。 */
export const inboxStatuses = ["queued", "running", "done", "cancelled"] as const;
export type InboxStatus = (typeof inboxStatuses)[number];
export const inboxStatusSchema = z.enum(inboxStatuses);

export const runStatuses = ["running", "interrupted", "completed", "failed"] as const;
export type RunStatus = (typeof runStatuses)[number];
export const runStatusSchema = z.enum(runStatuses);

export const runStateSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  status: runStatusSchema,
  step: z.number().int().nonnegative(),
});
export type RunState = z.infer<typeof runStateSchema>;

export const procedureScopes = ["course", "global"] as const;
export type ProcedureScope = (typeof procedureScopes)[number];
export const procedureScopeSchema = z.enum(procedureScopes);

/** 流程文件（docs/DESIGN.md §13 / ADR-030），落地为 `data/procedures/<id>.md`。 */
export const procedureSchema = z.object({
  id: z.string().min(1),
  version: z.number().int().positive(),
  scope: procedureScopeSchema,
  trigger: z.string(),
  steps: z.array(z.string()).min(1),
  successCriteria: z.array(z.string()),
  /** 可选显示标题（ADR-030，向后兼容旧 Procedure）。 */
  title: z.string().min(1).optional(),
  /** 可选适用交互模式限定（隐藏态 coach 必须显式包含 `"coach"`，ADR-030）。 */
  modes: z.array(chatModeSchema).min(1).optional(),
  /** 是否启用（缺省视为 true，ADR-030）。 */
  enabled: z.boolean().optional(),
  /** 可选补充细则正文（Markdown，≤ 4000 字，ADR-030）。 */
  body: z.string().max(4000).optional(),
});
export type Procedure = z.infer<typeof procedureSchema>;

/** Procedure 版本变更来源（ADR-030）。 */
export const procedureVersionSources = [
  "builtin",
  "manual",
  "chat_draft",
  "feedback_evolve",
  "rollback",
] as const;
export type ProcedureVersionSource = (typeof procedureVersionSources)[number];
export const procedureVersionSourceSchema = z.enum(procedureVersionSources);

/** Procedure Diff 提案状态（ADR-030）。 */
export const procedureProposalStatuses = [
  "pending",
  "applied",
  "rejected",
  "stale",
] as const;
export type ProcedureProposalStatus = (typeof procedureProposalStatuses)[number];
export const procedureProposalStatusSchema = z.enum(procedureProposalStatuses);

/** Procedure Diff 提案触发来源（ADR-030）。 */
export const procedureProposalTriggers = [
  "chat_draft",
  "feedback_evolve",
  "manual_ai",
] as const;
export type ProcedureProposalTrigger = (typeof procedureProposalTriggers)[number];
export const procedureProposalTriggerSchema = z.enum(procedureProposalTriggers);

/** 活跃 Procedure 持久化视图（不含任何本机绝对路径，ADR-030）。 */
export const procedureRecordSchema = procedureSchema.extend({
  contentHash: z.string().min(1),
  rawMarkdown: z.string(),
  updatedAt: z.string().min(1),
});
export type ProcedureRecord = z.infer<typeof procedureRecordSchema>;

/** Procedure 不可变历史版本记录（对应 SQLite `procedure_versions`，ADR-030）。 */
export const procedureVersionSchema = z.object({
  id: z.string().min(1),
  procedureId: z.string().min(1),
  version: z.number().int().positive(),
  contentHash: z.string().min(1),
  snapshotPath: z.string().min(1),
  changeSummary: z.string().nullable(),
  source: procedureVersionSourceSchema,
  sessionId: z.string().min(1).nullable(),
  createdAt: z.string().min(1),
});
export type ProcedureVersion = z.infer<typeof procedureVersionSchema>;

/** Procedure 待审批 Diff 提案（对应 SQLite `procedure_proposals`，ADR-030）。 */
export const procedureProposalSchema = z.object({
  id: z.string().min(1),
  procedureId: z.string().min(1),
  baseVersion: z.number().int().nonnegative(),
  baseHash: z.string().nullable(),
  proposedRawMd: z.string(),
  diffText: z.string(),
  rationale: z.string().nullable(),
  triggerKind: procedureProposalTriggerSchema,
  sessionId: z.string().min(1).nullable(),
  status: procedureProposalStatusSchema,
  createdAt: z.string().min(1),
  resolvedAt: z.string().min(1).nullable(),
});
export type ProcedureProposal = z.infer<typeof procedureProposalSchema>;

/** 课程内高频卡壳/逃生阀反馈提示（仅作非侵入式优化建议提示，ADR-030）。 */
export const procedureFrictionHintSchema = z.object({
  courseId: z.string().min(1),
  escapeCount: z.number().int().nonnegative(),
  message: z.string().min(1),
});
export type ProcedureFrictionHint = z.infer<typeof procedureFrictionHintSchema>;

/** PUT /api/procedures/:id 请求体（支持结构化字段或原始 Markdown，ADR-030）。 */
export const upsertProcedureRequestSchema = z.object({
  rawMarkdown: z.string().min(1).max(16000).optional(),
  title: z.string().trim().min(1).max(120).optional(),
  scope: procedureScopeSchema.optional(),
  modes: z.array(chatModeSchema).min(1).optional(),
  enabled: z.boolean().optional(),
  trigger: z.string().max(400).optional(),
  steps: z.array(z.string().trim().min(1).max(400)).min(1).max(20).optional(),
  successCriteria: z.array(z.string().trim().min(1).max(400)).max(20).optional(),
  body: z.string().max(4000).optional(),
  changeSummary: z.string().trim().max(240).optional(),
});
export type UpsertProcedureRequest = z.infer<typeof upsertProcedureRequestSchema>;

/** POST /api/procedures/draft 请求体（ADR-030）。 */
export const draftProcedureRequestSchema = z.object({
  procedureId: z.string().trim().min(1).max(64).optional(),
  instruction: z.string().trim().min(1).max(2000),
  scope: procedureScopeSchema.optional(),
  modes: z.array(chatModeSchema).min(1).optional(),
  sessionId: z.string().min(1).optional(),
});
export type DraftProcedureRequest = z.infer<typeof draftProcedureRequestSchema>;

/** POST /api/procedures/:id/evolve 请求体（ADR-030）。 */
export const evolveProcedureRequestSchema = z.object({
  feedback: z.string().trim().min(1).max(2000),
  sessionId: z.string().min(1).optional(),
  courseId: z.string().min(1).optional(),
});
export type EvolveProcedureRequest = z.infer<typeof evolveProcedureRequestSchema>;

/** POST /api/procedures/:id/rollback 请求体（ADR-030）。 */
export const rollbackProcedureRequestSchema = z.object({
  targetVersion: z.number().int().positive(),
});
export type RollbackProcedureRequest = z.infer<typeof rollbackProcedureRequestSchema>;

/** GET /api/procedures 响应（ADR-030）。 */
export const procedureListResponseSchema = z.object({
  procedures: z.array(procedureRecordSchema),
  pendingProposalCount: z.number().int().nonnegative(),
});
export type ProcedureListResponse = z.infer<typeof procedureListResponseSchema>;

/** GET /api/procedures/:id 响应（ADR-030）。 */
export const procedureDetailResponseSchema = z.object({
  procedure: procedureRecordSchema,
  versions: z.array(procedureVersionSchema),
  pendingProposals: z.array(procedureProposalSchema),
  frictionHint: procedureFrictionHintSchema.nullable().optional(),
});
export type ProcedureDetailResponse = z.infer<typeof procedureDetailResponseSchema>;

/** GET /api/procedures/proposals 响应（ADR-030）。 */
export const procedureProposalListResponseSchema = z.object({
  proposals: z.array(procedureProposalSchema),
  pendingCount: z.number().int().nonnegative(),
});
export type ProcedureProposalListResponse = z.infer<typeof procedureProposalListResponseSchema>;

/** SSE `procedure_proposal` 事件载荷（ADR-030）。 */
export const procedureProposalEventDataSchema = z.object({
  proposalId: z.string().min(1),
  procedureId: z.string().min(1),
  baseVersion: z.number().int().nonnegative(),
  rationale: z.string().nullable().optional(),
  diffText: z.string(),
});
export type ProcedureProposalEventData = z.infer<typeof procedureProposalEventDataSchema>;
