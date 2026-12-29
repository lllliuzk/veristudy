import { z } from "zod";

import { coachTurnMetaSchema } from "./coach.js";
import { chatModeSchema } from "./domain.js";

/** chunk 来源类型（ADR-021，迁移 v8）：课件/默认块为 "slide"，课堂语音转录稿为 "transcript"。 */
export const chunkSourceKinds = ["slide", "transcript"] as const;
export type ChunkSourceKind = (typeof chunkSourceKinds)[number];
export const chunkSourceKindSchema = z.enum(chunkSourceKinds);

/** 检索命中（docs/DESIGN.md §7.3）。 */
export const chunkHitSchema = z.object({
  chunkId: z.string().min(1),
  parentChunkId: z.string().min(1).optional(),
  documentId: z.string().min(1),
  courseId: z.string().min(1),
  documentTitle: z.string(),
  pageStart: z.number().int().positive(),
  pageEnd: z.number().int().positive(),
  sectionPath: z.string().optional(),
  text: z.string(),
  score: z.number().finite(),
  /** `outline` 是章节大纲档；`read_page` 是翻页工具加载的覆盖块（ADR-009 / ADR-012）。 */
  matchedBy: z.enum(["bm25", "vector", "rrf", "rerank", "outline", "read_page"]),
  /** P1-2（ADR-021）：来源类型，缺省视为 "slide"（向后兼容）。 */
  sourceKind: chunkSourceKindSchema.optional(),
  /** P1-2：已对齐的关联主课件 PDF ID（仅对齐成功的 transcript 块携带）。 */
  alignedDocumentId: z.string().min(1).optional(),
  /** P1-2：已对齐的关联主课件 PDF 标题（仅对齐成功的 transcript 块携带）。 */
  alignedDocumentTitle: z.string().optional(),
  /** P1-2：带时间戳转录稿片段的起始秒数（可选）。 */
  timeStartSec: z.number().int().nonnegative().optional(),
  /** P1-2：带时间戳转录稿片段的结束秒数（可选）。 */
  timeEndSec: z.number().int().nonnegative().optional(),
});
export type ChunkHit = z.infer<typeof chunkHitSchema>;

/** 对前端可见的引用（文档 + 页码 + 摘句；P1-2 扩展双源溯源元数据；P1.5 ADR-026 扩展权威正文偏移）。 */
export const citationSchema = z.object({
  chunkId: z.string().min(1),
  documentId: z.string().min(1),
  courseId: z.string().min(1),
  documentTitle: z.string(),
  pageStart: z.number().int().positive(),
  pageEnd: z.number().int().positive(),
  quote: z.string(),
  /** 引用在权威去标记正文中的字符偏移列表（ADR-026，可选向后兼容），用于正文行内渲染 `[1]` 上标角标。 */
  offsets: z.array(z.number().int().nonnegative()).optional(),
  sourceKind: chunkSourceKindSchema.optional(),
  alignedDocumentId: z.string().min(1).optional(),
  alignedDocumentTitle: z.string().optional(),
  timeStartSec: z.number().int().nonnegative().optional(),
  timeEndSec: z.number().int().nonnegative().optional(),
});
export type Citation = z.infer<typeof citationSchema>;

export const groundingSchema = z.enum(["grounded", "partial", "insufficient"]);
export type Grounding = z.infer<typeof groundingSchema>;

/** 段落级依据标注状态（ADR-015 / docs/DESIGN.md §7.6）。 */
export const answerSegmentStatusSchema = z.enum(["cited", "uncited", "structural"]);
export type AnswerSegmentStatus = z.infer<typeof answerSegmentStatusSchema>;

export const answerSegmentSchema = z.object({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
  status: answerSegmentStatusSchema,
  chunkIds: z.array(z.string().min(1)).optional(),
});
export type AnswerSegment = z.infer<typeof answerSegmentSchema>;

/** 一次问答的最终结果（校验后）。 */
export const answerResultSchema = z.object({
  answer: z.string(),
  citations: z.array(citationSchema),
  grounding: groundingSchema,
  refused: z.boolean(),
  warnings: z.array(z.string()),
  segments: z.array(answerSegmentSchema).optional(),
  notFound: z.boolean().optional(),
});
export type AnswerResult = z.infer<typeof answerResultSchema>;

/** 持久化消息（sessions 下的 messages 表投影）。 */
export const chatRoles = ["system", "user", "assistant", "tool"] as const;
export type ChatRole = (typeof chatRoles)[number];
/** 消息角色别名（DB / API 命名沿用 MessageRole）。 */
export type MessageRole = ChatRole;
export const chatRoleSchema = z.enum(chatRoles);

export const messageSchema = z.object({
  role: chatRoleSchema,
  content: z.string(),
  /** 段落级 grounding 标注（ADR-015）；旧消息、user 消息或纯寒暄 direct 消息可为 null / 缺省。 */
  segments: z.array(answerSegmentSchema).nullable().optional(),
  /** 末条 assistant 消息的结束原因（如 "stop" | "length"，ADR-016）；旧消息或 user 消息可为 null / 缺省。 */
  stopReason: z.string().min(1).nullable().optional(),
  /** 本条消息对应的交互模式（Stage 4 / ADR-020）；缺省视为 "chat"。 */
  mode: chatModeSchema.nullable().optional(),
  /** 本条消息的苏格拉底教练回合元数据（ADR-020，迁移 v9）；非 coach 消息或旧消息可为 null / 缺省。 */
  coachMeta: coachTurnMetaSchema.nullable().optional(),
});
export type Message = z.infer<typeof messageSchema>;
