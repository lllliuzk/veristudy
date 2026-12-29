import { z } from "zod";

import { citationSchema, chunkHitSchema, messageSchema } from "./chunk.js";
import { coachContextInputSchema } from "./coach.js";
import {
  chatModeSchema,
  documentKindSchema,
  domainPackSchema,
  groundingPolicySchema,
} from "./domain.js";
import { learnerSnapshotSchema, sessionCognitiveSummarySchema } from "./memory.js";
import { noteMountSchema } from "./note.js";
import { procedureSchema } from "./p1.js";
import { studyPlanContextSnapshotSchema } from "./plan.js";
import { globalProfileSnapshotSchema } from "./profile.js";

/** 课程内已索引文档的轻量摘要，供 ContextBuilder 渲染目录清单（ADR-013）。 */
export const contextDocumentSummarySchema = z.object({
  documentId: z.string().min(1),
  title: z.string(),
  pageCount: z.number().int().nonnegative().nullable(),
  kind: documentKindSchema,
  /** P1-2（ADR-021）：仅 `kind === "transcript"` 可选携带关联主课件 ID。 */
  linkedDocumentId: z.string().min(1).nullable().optional(),
});
export type ContextDocumentSummary = z.infer<typeof contextDocumentSummarySchema>;

/** 全页标题骨架的单行页段（ADR-017）。 */
export const outlineSkeletonPageSchema = z.object({
  pageStart: z.number().int().positive(),
  pageEnd: z.number().int().positive(),
  heading: z.string(),
  chunkId: z.string().min(1),
});
export type OutlineSkeletonPage = z.infer<typeof outlineSkeletonPageSchema>;

/** 单文档的全页标题骨架（ADR-017 / docs/DESIGN.md §8.1）。 */
export const outlineSkeletonSchema = z.object({
  documentId: z.string().min(1),
  title: z.string(),
  pageCount: z.number().int().nonnegative().nullable(),
  pages: z.array(outlineSkeletonPageSchema),
  omittedPages: z.number().int().nonnegative().optional(),
});
export type OutlineSkeleton = z.infer<typeof outlineSkeletonSchema>;

/** W1 派生摘要树中单节的导航视图（仅导航，不作引用依据，ADR-014）。 */
export const documentSummaryOverviewSectionSchema = z.object({
  title: z.string().min(1),
  pageStart: z.number().int().positive(),
  pageEnd: z.number().int().positive(),
  text: z.string().min(1),
  chunkIds: z.array(z.string().min(1)),
});
export type DocumentSummaryOverviewSection = z.infer<typeof documentSummaryOverviewSectionSchema>;

/** 单份文档的 W1 派生摘要导航视图（ADR-014 / docs/DESIGN.md §8.1）。 */
export const documentSummaryOverviewSchema = z.object({
  documentId: z.string().min(1),
  title: z.string(),
  documentOverview: z.string().min(1).optional(),
  sections: z.array(documentSummaryOverviewSectionSchema),
});
export type DocumentSummaryOverview = z.infer<typeof documentSummaryOverviewSchema>;

/** 注入末条 user 动态块的受管笔记工作区提示（严禁泄露绝对路径，也不写入静态 systemPrompt，ADR-025）。 */
export const notesWorkspaceContextSchema = z.object({
  recommendedSubdir: z.string().min(1).optional(),
  mounts: z.array(noteMountSchema).optional(),
  relatedPaths: z.array(z.string().min(1)).optional(),
});
export type NotesWorkspaceContext = z.infer<typeof notesWorkspaceContextSchema>;

/** 主动看课单页/页段聚焦锚定上下文（ADR-031：仅注入末条 user 前置块，绝不写入静态 systemPrompt）。 */
export const pageFocusContextSchema = z.object({
  documentTitle: z.string().min(1),
  pageStart: z.number().int().positive(),
  pageEnd: z.number().int().positive(),
  exactPageText: z.string().nullable().optional(),
  sparsePage: z.boolean().optional(),
});
export type PageFocusContext = z.infer<typeof pageFocusContextSchema>;

/**
 * ContextBuilder 的唯一输入 / 输出（docs/DESIGN.md §8.1）。
 * 所有系统提示、检索依据、工具结果都由这里组装，禁止各模块自行拼字符串。
 */
export const contextInputSchema = z.object({
  domainPack: domainPackSchema,
  courseId: z.string().min(1).optional(),
  documents: z.array(contextDocumentSummarySchema).optional(),
  focusedDocumentTitles: z.array(z.string()).optional(),
  outlineSkeleton: z.array(outlineSkeletonSchema).optional(),
  /** W1 派生文档摘要树导航（ADR-014 / ADR-025，仅作全局脉络导航，绝不入校验池）。 */
  documentSummaries: z.array(documentSummaryOverviewSchema).optional(),
  /** P1.5（ADR-025）：retrieve 档轻量模式（≤500 token 预算，仅展示整章概览 + 小节页码目录）。 */
  documentSummariesCompact: z.boolean().optional(),
  /** 本轮生效的依据策略，缺省取 `domainPack.groundingPolicy`（ADR-015）。 */
  groundingPolicy: groundingPolicySchema.optional(),
  /** 本轮交互模式（Stage 4 / ADR-020），缺省 `"chat"`。 */
  mode: chatModeSchema.optional(),
  /** P1.5（ADR-025 / I-38）：`mode === "solve"` 下是否为针对上一步解答的步骤追问回合。 */
  solveFollowUp: z.boolean().optional(),
  /** P1-3（ADR-020 / ADR-025）：仅 `mode === "coach"` 传入的当轮教练阶段与 Hidden Grounding 参数。 */
  coachContext: coachContextInputSchema.optional(),
  /** P1.5（ADR-025 / I-34）：受管笔记工作区动态上下文（推荐目录、挂载点与关联笔记路径）。 */
  notesContext: notesWorkspaceContextSchema.optional(),
  /** P1-4（ADR-022）：末条 user 前置薄弱点快照（≤600 token，严禁写入 systemPrompt）。 */
  learnerSnapshot: learnerSnapshotSchema.optional(),
  /** ADR-028：末条 user 前置学习计划轻量快照（≤240 token，严禁写入 systemPrompt）。 */
  studyPlanSnapshot: studyPlanContextSnapshotSchema.optional(),
  /** P1.6（ADR-029）：末条 user 前置跨课程全局用户长期画像（≤320 token，严禁写入 systemPrompt）。 */
  globalProfile: globalProfileSnapshotSchema.optional(),
  /** P1-4（ADR-023 第 1 条）：滑出窗口历史结构化认知摘要（≤600 token，严禁写入 systemPrompt）。 */
  sessionSummary: sessionCognitiveSummarySchema.optional(),
  /** P1.6（ADR-030）：末条 user 前置教学流程记忆（≤360 token，严禁写入 systemPrompt）。 */
  procedure: procedureSchema.optional(),
  /** ADR-031：主动看课单页/页段真实页码锚定与精确页文本防护（严禁写入 systemPrompt）。 */
  pageFocus: pageFocusContextSchema.optional(),
  retrieved: z.array(chunkHitSchema),
  toolResults: z.array(z.unknown()).optional(),
  history: z.array(messageSchema),
  userMessage: z.string(),
});
export type ContextInput = z.infer<typeof contextInputSchema>;

export const contextBundleSchema = z.object({
  systemPrompt: z.string(),
  messages: z.array(messageSchema),
  sources: z.array(citationSchema),
  budget: z.object({
    used: z.number().int().nonnegative(),
    limit: z.number().int().positive(),
  }),
  warnings: z.array(z.string()),
  /** outline 档实际进入上下文（骨架或片段）的页覆盖率（ADR-017）。 */
  outlinePageCoverage: z.number().min(0).max(1).optional(),
});
export type ContextBundle = z.infer<typeof contextBundleSchema>;
