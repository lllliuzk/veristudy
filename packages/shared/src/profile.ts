import { z } from "zod";

/** 跨课程全局用户长期画像 5 维度分类（ADR-029）。 */
export const profileCategories = [
  "background",
  "goal",
  "style",
  "project",
  "constraint",
] as const;
export type ProfileCategory = (typeof profileCategories)[number];
export const profileCategorySchema = z.enum(profileCategories);

/** 画像条目来源：用户手动录入 或 经人工确认采纳的异步提取项（ADR-029）。 */
export const profileItemSources = ["manual", "extracted_confirmed"] as const;
export type ProfileItemSource = (typeof profileItemSources)[number];
export const profileItemSourceSchema = z.enum(profileItemSources);

/** 画像条目生命周期状态（ADR-029）。 */
export const profileItemStatuses = ["active", "archived"] as const;
export type ProfileItemStatus = (typeof profileItemStatuses)[number];
export const profileItemStatusSchema = z.enum(profileItemStatuses);

/** 画像提案动作类型（ADR-029）。 */
export const profileProposalActions = ["create", "update", "archive"] as const;
export type ProfileProposalAction = (typeof profileProposalActions)[number];
export const profileProposalActionSchema = z.enum(profileProposalActions);

/** 画像提案状态（ADR-029）。 */
export const profileProposalStatuses = [
  "pending",
  "accepted",
  "rejected",
  "superseded",
] as const;
export type ProfileProposalStatus = (typeof profileProposalStatuses)[number];
export const profileProposalStatusSchema = z.enum(profileProposalStatuses);

/** 跨课程全局用户长期画像条目（对应 SQLite `learner_profile_items`，ADR-029）。 */
export const learnerProfileItemSchema = z.object({
  id: z.string().min(1),
  category: profileCategorySchema,
  key: z.string().min(1),
  content: z.string().min(1).max(200),
  source: profileItemSourceSchema,
  status: profileItemStatusSchema,
  pinned: z.boolean(),
  sourceSessionId: z.string().min(1).nullable(),
  sourceMessageId: z.string().min(1).nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type LearnerProfileItem = z.infer<typeof learnerProfileItemSchema>;

/** 后台异步抽取的画像待确认提案（对应 SQLite `learner_profile_proposals`，ADR-029）。 */
export const learnerProfileProposalSchema = z.object({
  id: z.string().min(1),
  action: profileProposalActionSchema,
  targetItemId: z.string().min(1).nullable(),
  category: profileCategorySchema,
  key: z.string().min(1),
  proposedContent: z.string().min(1).max(200),
  rationale: z.string().nullable(),
  evidenceQuote: z.string().max(160).nullable(),
  confidence: z.number().finite().min(0).max(1),
  sourceSessionId: z.string().min(1).nullable(),
  sourceMessageId: z.string().min(1).nullable(),
  status: profileProposalStatusSchema,
  createdAt: z.string().min(1),
  resolvedAt: z.string().min(1).nullable(),
});
export type LearnerProfileProposal = z.infer<typeof learnerProfileProposalSchema>;

/** ContextBuilder 末条 user 前置块注入的精简画像单项（ADR-029）。 */
export const globalProfileSnapshotItemSchema = z.object({
  id: z.string().min(1),
  category: profileCategorySchema,
  key: z.string().min(1),
  content: z.string().min(1).max(200),
  pinned: z.boolean(),
});
export type GlobalProfileSnapshotItem = z.infer<typeof globalProfileSnapshotItemSchema>;

/** ContextBuilder 末条 user 前置全局画像快照（≤ 320 token，严禁入 systemPrompt，ADR-029）。 */
export const globalProfileSnapshotSchema = z.object({
  items: z.array(globalProfileSnapshotItemSchema).max(12),
});
export type GlobalProfileSnapshot = z.infer<typeof globalProfileSnapshotSchema>;

/** GET /api/profile 响应（ADR-029）。 */
export const profileOverviewResponseSchema = z.object({
  items: z.array(learnerProfileItemSchema),
  proposals: z.array(learnerProfileProposalSchema),
  pendingCount: z.number().int().nonnegative(),
});
export type ProfileOverviewResponse = z.infer<typeof profileOverviewResponseSchema>;

/** POST /api/profile/items 请求体（ADR-029）。 */
export const createProfileItemRequestSchema = z.object({
  category: profileCategorySchema,
  key: z.string().trim().min(1).max(80).optional(),
  content: z.string().trim().min(1).max(200),
  pinned: z.boolean().optional(),
});
export type CreateProfileItemRequest = z.infer<typeof createProfileItemRequestSchema>;

/** PATCH /api/profile/items/:id 请求体（ADR-029）。 */
export const updateProfileItemRequestSchema = z
  .object({
    category: profileCategorySchema.optional(),
    key: z.string().trim().min(1).max(80).optional(),
    content: z.string().trim().min(1).max(200).optional(),
    status: profileItemStatusSchema.optional(),
    pinned: z.boolean().optional(),
  })
  .refine(
    (value) =>
      value.category !== undefined ||
      value.key !== undefined ||
      value.content !== undefined ||
      value.status !== undefined ||
      value.pinned !== undefined,
    { message: "至少提供一项待更新字段。" },
  );
export type UpdateProfileItemRequest = z.infer<typeof updateProfileItemRequestSchema>;

/** GET /api/profile/proposals 响应（ADR-029）。 */
export const profileProposalListResponseSchema = z.object({
  proposals: z.array(learnerProfileProposalSchema),
  pendingCount: z.number().int().nonnegative(),
});
export type ProfileProposalListResponse = z.infer<typeof profileProposalListResponseSchema>;

/** POST /api/profile/proposals/:id/accept 请求体（支持采纳前微调文案与置顶，ADR-029）。 */
export const acceptProfileProposalRequestSchema = z.object({
  content: z.string().trim().min(1).max(200).optional(),
  pinned: z.boolean().optional(),
});
export type AcceptProfileProposalRequest = z.infer<typeof acceptProfileProposalRequestSchema>;

/** SSE `profile_proposal` 事件载荷（ADR-029）。 */
export const profileProposalEventDataSchema = z.object({
  proposalId: z.string().min(1),
  action: profileProposalActionSchema,
  category: profileCategorySchema,
  key: z.string().min(1),
  proposedContent: z.string().min(1),
  evidenceQuote: z.string().nullable().optional(),
  confidence: z.number().finite().min(0).max(1),
});
export type ProfileProposalEventData = z.infer<typeof profileProposalEventDataSchema>;
