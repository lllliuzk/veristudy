import { z } from "zod";

import { chunkHitSchema, citationSchema, groundingSchema, messageSchema } from "./chunk.js";
import { coachActionSchema, coachStateSchema } from "./coach.js";
import {
  chatModeSchema,
  courseSchema,
  documentSchema,
  domainKindSchema,
  groundingPolicySchema,
  summaryStatusSchema,
  transcriptAlignmentModeSchema,
} from "./domain.js";
import {
  conceptSchema,
  masteryEventSchema,
  sessionCognitiveSummarySchema,
} from "./memory.js";
import {
  noteFileResponseSchema,
  noteMountSchema,
  noteProposalSchema,
  noteProposalStatusSchema,
  noteSnapshotSchema,
  noteTreeNodeSchema,
} from "./note.js";
import { documentSummaryNodeSchema } from "./summary.js";

export const healthResponseSchema = z.object({
  ok: z.literal(true),
});
export type HealthResponse = z.infer<typeof healthResponseSchema>;

/** 零密钥引擎健康诊断单角色状态（P1.5 Stage 5 / ADR-027，严禁含 apiKey 或本机绝对路径）。 */
export const diagnosticRoleStatusSchema = z.object({
  configured: z.boolean(),
  reachable: z.boolean(),
  model: z.string().nullable(),
  protocol: z.string().nullable().optional(),
  latencyMs: z.number().int().nonnegative().nullable().optional(),
  warning: z.string().nullable().optional(),
});
export type DiagnosticRoleStatus = z.infer<typeof diagnosticRoleStatusSchema>;

/** GET /api/health/diagnostics 响应体（P1.5 Stage 5 / ADR-027）。 */
export const healthDiagnosticsResponseSchema = z.object({
  ok: z.boolean(),
  checkedAt: z.string().min(1),
  roles: z.object({
    chat: diagnosticRoleStatusSchema,
    embedding: diagnosticRoleStatusSchema,
    rerank: diagnosticRoleStatusSchema,
    vision: diagnosticRoleStatusSchema,
  }),
  warnings: z.array(z.string()),
});
export type HealthDiagnosticsResponse = z.infer<typeof healthDiagnosticsResponseSchema>;

/** POST /api/chunks/lookup 请求体与响应体：用于历史会话/消息依据回显（P1.5 Stage 5 / ADR-027）。 */
export const chunkLookupRequestSchema = z.object({
  courseId: z.string().min(1),
  chunkIds: z.array(z.string().min(1)).min(1).max(60),
});
export type ChunkLookupRequest = z.infer<typeof chunkLookupRequestSchema>;

export const chunkLookupResponseSchema = z.object({
  hits: z.array(chunkHitSchema),
});
export type ChunkLookupResponse = z.infer<typeof chunkLookupResponseSchema>;

export const errorResponseSchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
  }),
});
export type ErrorResponse = z.infer<typeof errorResponseSchema>;

export const createCourseRequestSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  /** 可选领域字段，ADR-032 起仅允许 `"course"` 或省略。 */
  domain: domainKindSchema.optional(),
});
export type CreateCourseRequest = z.infer<typeof createCourseRequestSchema>;

/** PATCH /api/courses/:id 请求体（P1.5 Stage 4 / ADR-027 / ADR-030）。 */
export const updateCourseRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    defaultProcedureId: z.string().trim().min(1).max(64).nullable().optional(),
  })
  .refine(
    (value) =>
      value.name !== undefined ||
      value.description !== undefined ||
      value.defaultProcedureId !== undefined,
    { message: "至少提供 name、description 或 defaultProcedureId 其中一项。" },
  );
export type UpdateCourseRequest = z.infer<typeof updateCourseRequestSchema>;

/** PATCH /api/documents/:id 请求体（P1.5 Stage 4 / ADR-027 / ADR-031）。 */
export const updateDocumentRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    linkedDocumentId: z.string().trim().min(1).nullable().optional(),
    alignmentMode: transcriptAlignmentModeSchema.optional(),
    linkedDocumentIds: z.array(z.string().trim().min(1)).nullable().optional(),
  })
  .refine(
    (value) =>
      value.title !== undefined ||
      value.linkedDocumentId !== undefined ||
      value.alignmentMode !== undefined ||
      value.linkedDocumentIds !== undefined,
    { message: "至少提供 title、linkedDocumentId、alignmentMode 或 linkedDocumentIds 其中一项。" },
  );
export type UpdateDocumentRequest = z.infer<typeof updateDocumentRequestSchema>;

export const courseListResponseSchema = z.object({
  courses: z.array(courseSchema),
});
export type CourseListResponse = z.infer<typeof courseListResponseSchema>;

export const courseResponseSchema = z.object({
  course: courseSchema,
});
export type CourseResponse = z.infer<typeof courseResponseSchema>;

export const courseDetailResponseSchema = z.object({
  course: courseSchema,
  documents: z.array(documentSchema),
});
export type CourseDetailResponse = z.infer<typeof courseDetailResponseSchema>;

export const documentResponseSchema = z.object({
  document: documentSchema,
});
export type DocumentResponse = z.infer<typeof documentResponseSchema>;

export const documentPageResponseSchema = z.object({
  documentId: z.string().min(1),
  page: z.number().int().positive(),
  text: z.string(),
});
export type DocumentPageResponse = z.infer<typeof documentPageResponseSchema>;

/** GET /api/documents/:id/summaries 响应（ADR-014）。 */
export const documentSummariesResponseSchema = z.object({
  documentId: z.string().min(1),
  activeVersion: z.number().int().positive(),
  summaryStatus: summaryStatusSchema,
  summaryError: z.string().nullable(),
  documentOverview: documentSummaryNodeSchema.nullable(),
  sections: z.array(documentSummaryNodeSchema),
});
export type DocumentSummariesResponse = z.infer<typeof documentSummariesResponseSchema>;

/** POST /api/documents/:id/summarize 响应（ADR-014，202 状态快照）。 */
export const summarizeDocumentResponseSchema = z.object({
  documentId: z.string().min(1),
  activeVersion: z.number().int().positive(),
  summaryStatus: summaryStatusSchema,
  summaryError: z.string().nullable(),
  queued: z.boolean(),
});
export type SummarizeDocumentResponse = z.infer<typeof summarizeDocumentResponseSchema>;

export const chatModelRoles = ["fast", "smart"] as const;
export type ChatModelRole = (typeof chatModelRoles)[number];
export const chatModelRoleSchema = z.enum(chatModelRoles);

export const chatStreamRequestSchema = z.object({
  sessionId: z.string().min(1).optional(),
  courseId: z.string().min(1),
  message: z.string().min(1),
  documentIds: z.array(z.string().min(1)).optional(),
  /** 可选按请求覆盖依据策略（ADR-015）；缺省取服务端 `answer.groundingPolicy`。 */
  groundingPolicy: groundingPolicySchema.optional(),
  /** 交互模式（Stage 4 / ADR-020）；缺省 `"chat"`，支持 `"solve"` 与 `"coach"`。 */
  mode: chatModeSchema.optional(),
  /** P1-3（ADR-020）：仅 `mode === "coach"` 生效的显式动作/逃生阀，缺省 `"answer"`。 */
  coachAction: coachActionSchema.optional(),
  /** P1-4（ADR-022）：可选绑定目标原子概念 ID（复习队列一键切入 coach 抽查与闭环回写）。 */
  conceptId: z.string().min(1).optional(),
  /** 可选按请求手动覆盖快/慢思考角色路由（ADR-023 第 3 条）。 */
  thinking: chatModelRoleSchema.optional(),
  /** 可选：显式指定本轮教学流程 ID（传 `"none"` 可禁用课程默认流程，ADR-030）。 */
  procedureId: z.string().trim().min(1).max(64).optional(),
  /** 可选：主动看课「问本页 / 考我本页 / 导读本节 / 考我本节」真实页码锚定（ADR-031）。 */
  pageRange: z
    .object({
      documentId: z.string().min(1),
      pageStart: z.number().int().positive(),
      pageEnd: z.number().int().positive(),
    })
    .refine((v) => v.pageEnd >= v.pageStart, { message: "pageEnd 不能小于 pageStart。" })
    .optional(),
  /** 可选：通过 POST /api/questions/parse 解析入库的题目 ID（P1-2 / ADR-021）。 */
  questionId: z.string().min(1).optional(),
  attachments: z
    .array(
      z.object({
        kind: z.enum(["pdf", "text"]),
        path: z.string().min(1),
      }),
    )
    .optional(),
});
export type ChatStreamRequest = z.infer<typeof chatStreamRequestSchema>;

export const retrievalModes = ["bm25", "vector", "hybrid"] as const;
export type RetrievalMode = (typeof retrievalModes)[number];
export const retrievalModeSchema = z.enum(retrievalModes);

export const searchQuerySchema = z.object({
  courseId: z.string().min(1),
  q: z.string().min(1),
  mode: retrievalModeSchema.optional(),
  documentIds: z.string().optional(),
  topK: z.coerce.number().int().min(1).max(50).optional(),
});
export type SearchQuery = z.infer<typeof searchQuerySchema>;

export const searchResponseSchema = z.object({
  hits: z.array(chunkHitSchema),
  warnings: z.array(z.string()).optional(),
  queryVariants: z.array(z.string()).optional(),
});
export type SearchResponse = z.infer<typeof searchResponseSchema>;

/** 会话列表 / 详情（P0-14 / P0-16）。 */
export const sessionSchema = z.object({
  id: z.string().min(1),
  courseId: z.string().nullable(),
  title: z.string().nullable(),
  /** 可选会话绑定教学流程 ID（ADR-030，迁移 v12）。 */
  procedureId: z.string().min(1).nullable().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type Session = z.infer<typeof sessionSchema>;

export const sessionMessageSchema = messageSchema.extend({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  citations: z.array(citationSchema).nullable(),
  grounding: groundingSchema.nullable(),
  /** 本轮校验池 chunkId 列表，用于历史会话依据回显（ADR-018 / ADR-027）。 */
  evidenceChunkIds: z.array(z.string().min(1)).nullable().optional(),
  createdAt: z.string().min(1),
});
export type SessionMessage = z.infer<typeof sessionMessageSchema>;

export const createSessionRequestSchema = z.object({
  courseId: z.string().min(1).optional(),
  title: z.string().min(1).max(200).optional(),
  procedureId: z.string().trim().min(1).max(64).nullable().optional(),
});
export type CreateSessionRequest = z.infer<typeof createSessionRequestSchema>;

export const updateSessionRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    procedureId: z.string().trim().min(1).max(64).nullable().optional(),
  })
  .refine(
    (value) => value.title !== undefined || value.procedureId !== undefined,
    { message: "至少提供 title 或 procedureId 其中一项。" },
  );
export type UpdateSessionRequest = z.infer<typeof updateSessionRequestSchema>;

export const sessionListResponseSchema = z.object({
  sessions: z.array(sessionSchema),
});
export type SessionListResponse = z.infer<typeof sessionListResponseSchema>;

export const sessionResponseSchema = z.object({
  session: sessionSchema,
});
export type SessionResponse = z.infer<typeof sessionResponseSchema>;

export const sessionDetailResponseSchema = z.object({
  session: sessionSchema,
  messages: z.array(sessionMessageSchema),
});
export type SessionDetailResponse = z.infer<typeof sessionDetailResponseSchema>;

/** GET /api/sessions/:id/coach 响应（P1-3 / ADR-020）。 */
export const sessionCoachResponseSchema = z.object({
  coachState: coachStateSchema.nullable(),
});
export type SessionCoachResponse = z.infer<typeof sessionCoachResponseSchema>;

/** GET /api/sessions/:id/memory 响应（P1-4 / ADR-023 第 1 条）。 */
export const sessionMemoryResponseSchema = z.object({
  sessionId: z.string().min(1),
  summary: sessionCognitiveSummarySchema.nullable(),
});
export type SessionMemoryResponse = z.infer<typeof sessionMemoryResponseSchema>;

/** GET /api/courses/:id/concepts 响应（P1-4 / ADR-022）。 */
export const conceptListResponseSchema = z.object({
  concepts: z.array(conceptSchema),
});
export type ConceptListResponse = z.infer<typeof conceptListResponseSchema>;

/** POST /api/courses/:id/concepts 手动创建原子概念请求体（P1-4 / ADR-022）。 */
export const createConceptRequestSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).optional(),
  documentId: z.string().min(1).optional(),
  chunkIds: z.array(z.string().min(1)).max(50).optional(),
  prerequisites: z.array(z.string().min(1)).max(20).optional(),
});
export type CreateConceptRequest = z.infer<typeof createConceptRequestSchema>;

/** POST /api/courses/:id/concepts 响应（P1-4 / ADR-022）。 */
export const conceptResponseSchema = z.object({
  concept: conceptSchema,
});
export type ConceptResponse = z.infer<typeof conceptResponseSchema>;

/** POST /api/courses/:id/concepts/extract 可选请求体（P1-4 / ADR-022）。 */
export const extractConceptsRequestSchema = z.object({
  documentIds: z.array(z.string().min(1)).optional(),
});
export type ExtractConceptsRequest = z.infer<typeof extractConceptsRequestSchema>;

/** POST /api/courses/:id/concepts/extract 响应（P1-4 / ADR-022）。 */
export const extractConceptsResponseSchema = z.object({
  courseId: z.string().min(1),
  extracted: z.number().int().nonnegative(),
  created: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  concepts: z.array(conceptSchema),
});
export type ExtractConceptsResponse = z.infer<typeof extractConceptsResponseSchema>;

/** GET /api/concepts/:id/events 响应（P1-4 / ADR-022）。 */
export const conceptEventsResponseSchema = z.object({
  conceptId: z.string().min(1),
  events: z.array(masteryEventSchema),
});
export type ConceptEventsResponse = z.infer<typeof conceptEventsResponseSchema>;

/** 用户自评取值：known 仅写 self_claim（不升 mastered）；forgot 触发 Again 提前入复习队列（ADR-022）。 */
export const selfCheckRatings = ["known", "forgot"] as const;
export type SelfCheckRating = (typeof selfCheckRatings)[number];
export const selfCheckRatingSchema = z.enum(selfCheckRatings);

/** POST /api/concepts/:id/self-check 请求体（P1-4 / ADR-022）。 */
export const conceptSelfCheckRequestSchema = z.object({
  rating: selfCheckRatingSchema,
  note: z.string().trim().max(500).optional(),
});
export type ConceptSelfCheckRequest = z.infer<typeof conceptSelfCheckRequestSchema>;

/** POST /api/concepts/:id/self-check 响应（P1-4 / ADR-022）。 */
export const conceptSelfCheckResponseSchema = z.object({
  concept: conceptSchema,
  event: masteryEventSchema,
});
export type ConceptSelfCheckResponse = z.infer<typeof conceptSelfCheckResponseSchema>;

/** GET /api/notes/mounts 响应（P1-3 / ADR-019 二期，只含逻辑 mount 元信息，不含绝对路径）。 */
export const noteMountsResponseSchema = z.object({
  mounts: z.array(noteMountSchema),
});
export type NoteMountsResponse = z.infer<typeof noteMountsResponseSchema>;

/** GET /api/notes/tree 查询参数与响应（P1-3 / ADR-019 二期）。 */
export const noteTreeQuerySchema = z.object({
  mountId: z.string().min(1).default("default"),
});
export type NoteTreeQuery = z.infer<typeof noteTreeQuerySchema>;

export const noteTreeResponseSchema = z.object({
  mountId: z.string().min(1),
  nodes: z.array(noteTreeNodeSchema),
});
export type NoteTreeResponse = z.infer<typeof noteTreeResponseSchema>;

/** GET /api/notes/file 查询参数（P1-3 / ADR-019 二期）。 */
export const noteFileQuerySchema = z.object({
  mountId: z.string().min(1).default("default"),
  path: z.string().min(1),
});
export type NoteFileQuery = z.infer<typeof noteFileQuerySchema>;

/** PUT /api/notes/file 请求体（P1-3 / ADR-019 二期）。 */
export const saveNoteFileRequestSchema = z.object({
  mountId: z.string().min(1).default("default"),
  path: z.string().min(1),
  content: z.string(),
  /** 可选乐观锁哈希（编辑已有文件时校验防止并发覆写）。 */
  baseHash: z.string().min(1).optional(),
});
export type SaveNoteFileRequest = z.infer<typeof saveNoteFileRequestSchema>;

/** GET /api/notes/snapshots 查询参数与响应（P1-3 / ADR-019 二期）。 */
export const noteSnapshotsQuerySchema = z.object({
  mountId: z.string().min(1).default("default"),
  path: z.string().min(1),
});
export type NoteSnapshotsQuery = z.infer<typeof noteSnapshotsQuerySchema>;

export const noteSnapshotsResponseSchema = z.object({
  snapshots: z.array(noteSnapshotSchema),
});
export type NoteSnapshotsResponse = z.infer<typeof noteSnapshotsResponseSchema>;

/** POST /api/notes/snapshots/:id/rollback 响应（P1-3 / ADR-019 二期）。 */
export const rollbackNoteSnapshotResponseSchema = z.object({
  file: noteFileResponseSchema,
  backupSnapshotId: z.string().min(1).nullable(),
});
export type RollbackNoteSnapshotResponse = z.infer<typeof rollbackNoteSnapshotResponseSchema>;

/** GET /api/notes/proposals 查询参数与响应（P1-3 / ADR-019 二期）。 */
export const noteProposalsQuerySchema = z.object({
  status: noteProposalStatusSchema.optional(),
  sessionId: z.string().min(1).optional(),
});
export type NoteProposalsQuery = z.infer<typeof noteProposalsQuerySchema>;

export const noteProposalsResponseSchema = z.object({
  proposals: z.array(noteProposalSchema),
});
export type NoteProposalsResponse = z.infer<typeof noteProposalsResponseSchema>;

/** POST /api/notes/proposals/:id/apply 响应（P1-3 / ADR-019 二期）。 */
export const applyNoteProposalResponseSchema = z.object({
  proposal: noteProposalSchema,
  file: noteFileResponseSchema,
});
export type ApplyNoteProposalResponse = z.infer<typeof applyNoteProposalResponseSchema>;

/** POST /api/notes/proposals/:id/reject 响应（P1-3 / ADR-019 二期）。 */
export const rejectNoteProposalResponseSchema = z.object({
  proposal: noteProposalSchema,
});
export type RejectNoteProposalResponse = z.infer<typeof rejectNoteProposalResponseSchema>;

/** POST /api/documents/:id/reindex 可选请求体（P1-2 / ADR-021）。 */
export const reindexDocumentRequestSchema = z.object({
  visionPages: z.array(z.number().int().positive()).max(200).optional(),
});
export type ReindexDocumentRequest = z.infer<typeof reindexDocumentRequestSchema>;

/** 题目来源类型（P1-2 / ADR-021，迁移 v8）：文本 / PDF / 截图图片。 */
export const questionSourceKinds = ["text", "pdf", "image"] as const;
export type QuestionSourceKind = (typeof questionSourceKinds)[number];
export const questionSourceKindSchema = z.enum(questionSourceKinds);

export const questionStatuses = ["ready", "failed"] as const;
export type QuestionStatus = (typeof questionStatuses)[number];
export const questionStatusSchema = z.enum(questionStatuses);

export const questionMetadataSchema = z.object({
  filename: z.string().min(1).optional(),
  mimeType: z.string().min(1).optional(),
  pageCount: z.number().int().nonnegative().optional(),
  pageStart: z.number().int().positive().optional(),
  pageEnd: z.number().int().positive().optional(),
  visionModel: z.string().min(1).optional(),
});
export type QuestionMetadata = z.infer<typeof questionMetadataSchema>;

/** 已解析入库的题目记录（P1-2 / ADR-021 / docs/DESIGN.md §11, §16）。 */
export const questionSchema = z.object({
  id: z.string().min(1),
  courseId: z.string().min(1),
  sourceKind: questionSourceKindSchema,
  rawText: z.string().nullable(),
  assetPath: z.string().nullable(),
  parsedText: z.string().nullable(),
  status: questionStatusSchema,
  warning: z.string().nullable(),
  metadata: questionMetadataSchema.nullable().optional(),
  createdAt: z.string().min(1),
});
export type Question = z.infer<typeof questionSchema>;

/** POST /api/questions/parse（JSON 文本题请求体，P1-2 / ADR-021）。 */
export const parseQuestionJsonRequestSchema = z.object({
  courseId: z.string().min(1),
  text: z.string().trim().min(1).max(20_000),
});
export type ParseQuestionJsonRequest = z.infer<typeof parseQuestionJsonRequestSchema>;

/** POST /api/questions/parse 与 GET /api/questions/:id 响应（P1-2 / ADR-021）。 */
export const parseQuestionResponseSchema = z.object({
  question: questionSchema,
});
export type ParseQuestionResponse = z.infer<typeof parseQuestionResponseSchema>;
