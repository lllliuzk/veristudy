import { z } from "zod";

import {
  answerSegmentSchema,
  citationSchema,
  chunkHitSchema,
  groundingSchema,
} from "./chunk.js";
import { coachOutcomeSchema, coachStageSchema, coachTurnMetaSchema } from "./coach.js";
import { chatModeSchema } from "./domain.js";
import { masteryUpdateEventDataSchema } from "./memory.js";
import { procedureProposalEventDataSchema } from "./p1.js";
import { profileProposalEventDataSchema } from "./profile.js";

/** SSE 事件（docs/DESIGN.md §10.3）。 */
export const sseStatusPhases = [
  "retrieving",
  "reranking",
  "generating",
  "critiquing",
  "validating",
] as const;
export type SseStatusPhase = (typeof sseStatusPhases)[number];

/** SSE 工具实时活动类型（P1.5 Stage 5 / ADR-027）。 */
export const toolActivityNames = [
  "read_page",
  "course_search",
  "note_read",
  "note_write",
] as const;
export type ToolActivityName = (typeof toolActivityNames)[number];

export const toolActivityDataSchema = z.object({
  toolName: z.enum(toolActivityNames),
  label: z.string().min(1),
  documentTitle: z.string().min(1).optional(),
  page: z.number().int().positive().optional(),
});
export type ToolActivityData = z.infer<typeof toolActivityDataSchema>;

export const sseEventSchema = z.discriminatedUnion("event", [
  z.object({
    event: z.literal("status"),
    data: z.object({ phase: z.enum(sseStatusPhases) }),
  }),
  z.object({
    event: z.literal("tool_activity"),
    data: toolActivityDataSchema,
  }),
  z.object({
    event: z.literal("sources"),
    data: z.object({ hits: z.array(chunkHitSchema) }),
  }),
  z.object({
    event: z.literal("coach_state"),
    data: z.object({
      stage: coachStageSchema,
      stuckCount: z.number().int().nonnegative(),
      hintCount: z.number().int().nonnegative(),
      stretchCount: z.number().int().nonnegative().optional(),
      usedEscapeHatch: z.boolean(),
      outcome: coachOutcomeSchema.nullable().optional(),
      revealCitations: z.boolean(),
      conceptId: z.string().min(1).nullable().optional(),
    }),
  }),
  z.object({
    event: z.literal("note_proposal"),
    data: z.object({
      proposalId: z.string().min(1),
      mountId: z.string().min(1),
      relativePath: z.string().min(1),
      summary: z.string().nullable().optional(),
      diffText: z.string(),
    }),
  }),
  z.object({
    event: z.literal("mastery_update"),
    data: masteryUpdateEventDataSchema,
  }),
  z.object({
    event: z.literal("profile_proposal"),
    data: profileProposalEventDataSchema,
  }),
  z.object({
    event: z.literal("procedure_proposal"),
    data: procedureProposalEventDataSchema,
  }),
  z.object({
    event: z.literal("token"),
    data: z.object({ text: z.string() }),
  }),
  z.object({
    event: z.literal("citation"),
    data: z.object({ citation: citationSchema }),
  }),
  z.object({
    event: z.literal("done"),
    data: z.object({
      messageId: z.string().min(1),
      grounding: groundingSchema,
      /** 首次对话尚未指定 sessionId 时，前端用它续聊。 */
      sessionId: z.string().min(1).optional(),
      /**
       * 落库的最终正文（I-02 / D-6）。
       *
       * 生成层流式转发的是模型原始增量；回合结束时正文可能被改写（校验失败替换为
       * 拒答文案、多段 assistant 文本合并），所以 `done` 必须携带权威正文，
       * 前端以它为准覆盖已渲染内容。
       */
      answer: z.string(),
      /** 本轮是否因引用校验失败被替换为拒答文案（I-02 / D-7，仅 strict 触发）。 */
      refused: z.boolean(),
      /** 段落级 grounding 标注（ADR-015）；旧客户端可忽略。 */
      segments: z.array(answerSegmentSchema).optional(),
      /** allow-supplement 下无任何 cited 段时由服务端插入未找到声明（ADR-015）。 */
      notFound: z.boolean().optional(),
      /** 本轮是否因达到单次输出上限而截断（`stopReason === "length"`，ADR-016）。 */
      truncated: z.boolean().optional(),
      /** 本轮生效的交互模式（Stage 4 / ADR-020）。 */
      mode: chatModeSchema.optional(),
      /** 本轮教练模式回合元数据（P1-3 / ADR-020）。 */
      coachMeta: coachTurnMetaSchema.optional(),
    }),
  }),
  z.object({
    event: z.literal("error"),
    data: z.object({ message: z.string() }),
  }),
]);
export type SseEvent = z.infer<typeof sseEventSchema>;
export type SseEventName = SseEvent["event"];
