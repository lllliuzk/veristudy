import { z } from "zod";

import { chunkHitSchema } from "./chunk.js";

/** 笔记快照触发原因（ADR-019 二期 / docs/DESIGN.md §16）。 */
export const noteSnapshotReasons = [
  "agent_proposal",
  "agent_write",
  "manual_edit",
  "rollback",
] as const;
export type NoteSnapshotReason = (typeof noteSnapshotReasons)[number];
export const noteSnapshotReasonSchema = z.enum(noteSnapshotReasons);

/** Agent 修改已有笔记的 Diff 提案状态（ADR-019 二期 / docs/DESIGN.md §16）。 */
export const noteProposalStatuses = ["pending", "applied", "rejected", "stale"] as const;
export type NoteProposalStatus = (typeof noteProposalStatuses)[number];
export const noteProposalStatusSchema = z.enum(noteProposalStatuses);

/** 对前端与日志可见的受管笔记挂载点元信息（严禁包含本机绝对路径，ADR-019 二期）。 */
export const noteMountSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  readOnly: z.boolean(),
});
export type NoteMount = z.infer<typeof noteMountSchema>;

/** 笔记目录树节点（只暴露 `/` 分隔的相对路径，ADR-019 二期）。 */
export interface NoteTreeNode {
  name: string;
  relativePath: string;
  kind: "file" | "directory";
  sizeBytes?: number;
  updatedAt?: string;
  children?: NoteTreeNode[];
}

export const noteTreeNodeSchema: z.ZodType<NoteTreeNode> = z.lazy(() =>
  z.object({
    name: z.string().min(1),
    relativePath: z.string().min(1),
    kind: z.enum(["file", "directory"]),
    sizeBytes: z.number().int().nonnegative().optional(),
    updatedAt: z.string().min(1).optional(),
    children: z.array(noteTreeNodeSchema).optional(),
  }),
);

/** 读取或保存单篇笔记的响应体（含当前 SHA-256 哈希，ADR-019 二期）。 */
export const noteFileResponseSchema = z.object({
  mountId: z.string().min(1),
  relativePath: z.string().min(1),
  content: z.string(),
  contentHash: z.string().min(1),
  readOnly: z.boolean(),
  updatedAt: z.string().min(1).optional(),
  snapshotId: z.string().min(1).nullable().optional(),
});
export type NoteFileResponse = z.infer<typeof noteFileResponseSchema>;

/** 对外暴露的笔记历史快照元信息（不泄露磁盘路径，ADR-019 二期）。 */
export const noteSnapshotSchema = z.object({
  id: z.string().min(1),
  mountId: z.string().min(1),
  relativePath: z.string().min(1),
  contentHash: z.string().min(1),
  reason: noteSnapshotReasonSchema,
  sessionId: z.string().min(1).nullable(),
  createdAt: z.string().min(1),
});
export type NoteSnapshot = z.infer<typeof noteSnapshotSchema>;

/** Agent 修改已有笔记的 Unified Diff 提案（ADR-019 二期 / docs/DESIGN.md §16）。 */
export const noteProposalSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1).nullable(),
  mountId: z.string().min(1),
  relativePath: z.string().min(1),
  baseHash: z.string().min(1),
  proposedContent: z.string(),
  diffText: z.string(),
  summary: z.string().nullable(),
  status: noteProposalStatusSchema,
  snapshotId: z.string().min(1).nullable(),
  createdAt: z.string().min(1),
  resolvedAt: z.string().min(1).nullable(),
});
export type NoteProposal = z.infer<typeof noteProposalSchema>;

/** POST /api/notes/sync 请求体：按 SHA-256 幂等同步笔记至指定课程索引。 */
export const noteSyncRequestSchema = z.object({
  courseId: z.string().min(1),
  mountId: z.string().min(1).default("default"),
  paths: z.array(z.string().min(1)).optional(),
});
export type NoteSyncRequest = z.infer<typeof noteSyncRequestSchema>;

/** POST /api/notes/sync 响应体。 */
export const noteSyncResponseSchema = z.object({
  courseId: z.string().min(1),
  mountId: z.string().min(1),
  created: z.number().int().nonnegative(),
  reindexed: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
  documentIds: z.array(z.string().min(1)),
});
export type NoteSyncResponse = z.infer<typeof noteSyncResponseSchema>;

/** 笔记选区 AI 协同精修模式（P1.5 Stage 5 / ADR-027）。 */
export const noteRefineModes = ["expand_from_course", "concise", "fact_check"] as const;
export type NoteRefineMode = (typeof noteRefineModes)[number];
export const noteRefineModeSchema = z.enum(noteRefineModes);

/** POST /api/notes/refine 请求体：对划选笔记片段结合课程依据生成局部改写 Diff 提案。 */
export const noteRefineRequestSchema = z.object({
  courseId: z.string().min(1),
  mountId: z.string().min(1).default("default"),
  path: z.string().min(1),
  selectedText: z.string().min(1).max(8_000),
  selectionStart: z.number().int().nonnegative().optional(),
  selectionEnd: z.number().int().nonnegative().optional(),
  mode: noteRefineModeSchema,
  documentIds: z.array(z.string().min(1)).optional(),
  instruction: z.string().trim().max(500).optional(),
  sessionId: z.string().min(1).optional(),
});
export type NoteRefineRequest = z.infer<typeof noteRefineRequestSchema>;

/** POST /api/notes/refine 响应体：统一通过 NotesService.createProposal 产出 Diff 提案与引用依据。 */
export const noteRefineResponseSchema = z.object({
  proposal: noteProposalSchema,
  sources: z.array(chunkHitSchema),
});
export type NoteRefineResponse = z.infer<typeof noteRefineResponseSchema>;
