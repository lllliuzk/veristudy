import { z } from "zod";

/** 领域种类：纯粹个人学习平台仅保留课程域（course，ADR-032）。 */
export const domainKinds = ["course"] as const;
export type DomainKind = (typeof domainKinds)[number];
export const domainKindSchema = z.enum(domainKinds);

/** 文档摄入状态机（docs/DESIGN.md §6.2）。 */
export const documentStatuses = [
  "queued",
  "parsing",
  "chunking",
  "embedding",
  "indexing",
  "ready",
  "failed",
] as const;
export type DocumentStatus = (typeof documentStatuses)[number];
export const documentStatusSchema = z.enum(documentStatuses);

/** W1 可验证文档摘要树异步构建状态（ADR-014，独立于文档主 status）。 */
export const summaryStatuses = ["none", "queued", "building", "ready", "failed"] as const;
export type SummaryStatus = (typeof summaryStatuses)[number];
export const summaryStatusSchema = z.enum(summaryStatuses);

export const documentKinds = ["pdf", "markdown", "text", "transcript"] as const;
export type DocumentKind = (typeof documentKinds)[number];
export const documentKindSchema = z.enum(documentKinds);

/** 课堂实录对齐模式（ADR-031，迁移 v13）：无对齐 / 单课件 / 多课件 / 自动对齐课程全部 PDF。 */
export const transcriptAlignmentModes = ["none", "single", "multi", "auto"] as const;
export type TranscriptAlignmentMode = (typeof transcriptAlignmentModes)[number];
export const transcriptAlignmentModeSchema = z.enum(transcriptAlignmentModes);

export const courseSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable(),
  domain: domainKindSchema,
  /** 可选课程默认教学流程 ID（ADR-030，迁移 v12）。 */
  defaultProcedureId: z.string().min(1).nullable().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type Course = z.infer<typeof courseSchema>;

export const documentSchema = z.object({
  id: z.string().min(1),
  courseId: z.string().min(1),
  title: z.string().min(1),
  kind: documentKindSchema,
  sourcePath: z.string().min(1),
  status: documentStatusSchema,
  activeVersion: z.number().int().positive(),
  pageCount: z.number().int().nonnegative().nullable(),
  error: z.string().nullable(),
  /** 非致命告警（例如 embedding 失败后降级为 BM25-only）。 */
  warning: z.string().nullable().default(null),
  /** W1 摘要树构建状态（ADR-014，迁移 v7）；缺省视为 `"none"`。 */
  summaryStatus: summaryStatusSchema.optional(),
  /** W1 摘要树构建失败信息（ADR-014，迁移 v7）。 */
  summaryError: z.string().nullable().optional(),
  /** 可选：仅 `kind === "transcript"` 指向同课程主课件 PDF（ADR-021，迁移 v8）。 */
  linkedDocumentId: z.string().min(1).nullable().optional(),
  /** 可选：课堂实录对齐模式（ADR-031，迁移 v13）。 */
  alignmentMode: transcriptAlignmentModeSchema.nullable().optional(),
  /** 可选：多课件对齐模式下的目标 PDF ID 列表（ADR-031，迁移 v13）。 */
  linkedDocumentIds: z.array(z.string().min(1)).nullable().optional(),
  /** 可选：用户通过重索引显式指定需视觉增强的 1-based 页码列表（ADR-021，迁移 v8）。 */
  visionPages: z.array(z.number().int().positive()).nullable().optional(),
  /** 可选：笔记一键入索引的幂等引用 `"<mountId>:<relativePath>"`（ADR-019 二期，迁移 v9）。 */
  noteRef: z.string().min(1).nullable().optional(),
  /** 可选：上次同步笔记时的 SHA-256 内容哈希（ADR-019 二期，迁移 v9）。 */
  noteContentHash: z.string().min(1).nullable().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type Document = z.infer<typeof documentSchema>;

/** 依据策略（ADR-015）：课程域默认 allow-supplement，可按配置或请求切回 strict。 */
export const groundingPolicies = ["strict", "allow-supplement"] as const;
export type GroundingPolicy = (typeof groundingPolicies)[number];
export const groundingPolicySchema = z.enum(groundingPolicies);

/** 交互模式（Stage 4 / ADR-020）：支持查阅（chat）、分步解题（solve）与苏格拉底教练（coach）。 */
export const chatModes = ["chat", "solve", "coach"] as const;
export type ChatMode = (typeof chatModes)[number];
export const chatModeSchema = z.enum(chatModes);

/** 领域包薄抽象（docs/DESIGN.md §3）。 */
export const domainPackSchema = z.object({
  kind: domainKindSchema,
  contentSchema: z.enum(["pdf-course", "markdown-notes"]),
  groundingPolicy: groundingPolicySchema,
  assessmentPolicy: z.enum(["upload-questions", "self-check"]),
  teachingProcedureId: z.string().min(1).optional(),
});
export type DomainPack = z.infer<typeof domainPackSchema>;

/** 默认领域包：课程域、原文优先并标注课件外补充（ADR-015 / ADR-032）。 */
export const courseDomainPack: DomainPack = {
  kind: "course",
  contentSchema: "pdf-course",
  groundingPolicy: "allow-supplement",
  assessmentPolicy: "upload-questions",
};

/** 获取课程领域包（ADR-032 收敛为单一纯学习课程域）。 */
export function getDomainPack(_kind: DomainKind = "course"): DomainPack {
  return courseDomainPack;
}
