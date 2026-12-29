import { z } from "zod";

/** 多轮追问题的前置对话轮次（ADR-018 / Stage 1.6）。 */
export const evalHistoryTurnSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().min(1),
});
export type EvalHistoryTurn = z.infer<typeof evalHistoryTurnSchema>;

/** 评测运行深度（ADR-005）：retrieval 只评检索/大纲，end2end 含回答与引用校验。 */
export const evalStageSchema = z.enum(["retrieval", "end2end"]);
export type EvalStage = z.infer<typeof evalStageSchema>;

/** 评测集一行（data/eval/queries.jsonl），docs/DESIGN.md §9.1。 */
export const evalQuerySchema = z.object({
  id: z.string().min(1),
  courseId: z.string().min(1),
  documentId: z.string().min(1).optional(),
  query: z.string().min(1),
  goldChunkIds: z.array(z.string().min(1)),
  /** retrieve 题为标准答案所在页；outline 题可用于计算页覆盖率（ADR-017 / Stage 1.6）。 */
  goldPages: z.array(z.number().int().positive()),
  answerable: z.boolean(),
  /**
   * 该题走哪条链路（I-04 / D-9）：`outline` 题不走向量/重排，
   * 用“章节覆盖率 / 页覆盖率”而不是 Hit@5 评估。
   */
  intent: z.enum(["retrieve", "outline"]).default("retrieve"),
  /** outline 题标注的期望章节（与 chunk 的 sectionPath 比对）。 */
  goldSectionPaths: z.array(z.string().min(1)).default([]),
  /** 可选多轮对话历史（ADR-018）；runner 兼容读取，Stage 2 落地历史重放与查询补全。 */
  history: z.array(evalHistoryTurnSchema).optional(),
});
export type EvalQuery = z.infer<typeof evalQuerySchema>;

export const evalOptionsSchema = z.object({
  retrieval: z.enum(["bm25", "vector", "hybrid"]).default("hybrid"),
  rerank: z.boolean().default(false),
  parentChild: z.boolean().default(false),
  topK: z.number().int().positive().default(5),
});
export type EvalOptions = z.infer<typeof evalOptionsSchema>;

export const scoreQuantilesSchema = z.object({
  count: z.number().int().nonnegative(),
  min: z.number().finite(),
  p10: z.number().finite(),
  p50: z.number().finite(),
  p90: z.number().finite(),
  max: z.number().finite(),
});
export type ScoreQuantiles = z.infer<typeof scoreQuantilesSchema>;

export const rerankScoreDistributionSchema = z.object({
  all: scoreQuantilesSchema.nullable(),
  answerableTop1: scoreQuantilesSchema.nullable(),
  unanswerableTop1: scoreQuantilesSchema.nullable(),
  relevantHits: scoreQuantilesSchema.nullable(),
  irrelevantHits: scoreQuantilesSchema.nullable(),
});
export type RerankScoreDistribution = z.infer<typeof rerankScoreDistributionSchema>;

export const evalQueryResultSchema = z.object({
  id: z.string().min(1),
  query: z.string(),
  answerable: z.boolean(),
  intent: z.enum(["retrieve", "outline"]).default("retrieve"),
  hitAt5: z.boolean(),
  recallAt5: z.number().min(0).max(1),
  reciprocalRank: z.number().min(0).max(1),
  returnedChunkIds: z.array(z.string()),
  /** outline 题：返回条目覆盖的章节路径。 */
  returnedSectionPaths: z.array(z.string()).default([]),
  /** outline 题的章节覆盖率；retrieve 题为 null。 */
  sectionCoverage: z.number().min(0).max(1).nullable().default(null),
  /** outline 题标注了 goldPages 时的页覆盖率（Stage 1.6 兼容字段）。 */
  pageCoverage: z.number().min(0).max(1).nullable().optional(),
  citedChunkIds: z.array(z.string()),
  refused: z.boolean(),
  /** allow-supplement 下是否插入了未找到声明（ADR-015）。 */
  notFound: z.boolean().optional(),
  /** 本题模型声明的引用总数（含被丢弃的无效引用，ADR-015）。 */
  totalCitationClaims: z.number().int().nonnegative().optional(),
  /** 本题被丢弃的伪造 / 无效引用数（ADR-015）。 */
  rejectedCitationCount: z.number().int().nonnegative().optional(),
  /** 本题未验证段落占比（uncited / (cited + uncited)，无非结构段时为 null，ADR-015）。 */
  uncitedSegmentRatio: z.number().min(0).max(1).nullable().optional(),
  latencyMs: z.number().nonnegative(),
  /** outline 题是否使用了 W1 派生摘要树导航（P1-1.5 / ADR-014）。 */
  usedSummaryTree: z.boolean().optional(),
  /** 生成阶段的 prompt / 缓存命中 / 思考 token 计数（P1-1.5 / ADR-023）。 */
  promptTokens: z.number().int().nonnegative().optional(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  /** 重排原始分数（仅 --rerank 时记录），用于校准阈值。 */
  rerankScores: z.record(z.string(), z.number()).optional(),
});
export type EvalQueryResult = z.infer<typeof evalQueryResultSchema>;

export const evalSummarySchema = z.object({
  hitAt5: z.number().min(0).max(1),
  recallAt5: z.number().min(0).max(1),
  mrr: z.number().min(0).max(1),
  /** outline 题的平均章节覆盖率（D-9）；没有 outline 题时为 0。 */
  outlineCoverage: z.number().min(0).max(1).default(0),
  /** outline 题的平均页覆盖率（ADR-017）；兼容旧报告故可选。 */
  outlinePageCoverage: z.number().min(0).max(1).optional(),
  /** `--stage=retrieval` 不运行回答生成时为 null。 */
  citationValidity: z.number().min(0).max(1).nullable(),
  /** 伪造引用率 = 被丢弃引用数 / 引用声明总数（ADR-015）；仅检索档为 null。 */
  fabricatedCitationRate: z.number().min(0).max(1).nullable().optional(),
  /** 未找到声明准确率（ADR-015）；仅检索档为 null。 */
  notFoundAccuracy: z.number().min(0).max(1).nullable().optional(),
  /** 可答题上的未验证段落占比均值（ADR-015）；仅检索档为 null。 */
  uncitedSegmentRatio: z.number().min(0).max(1).nullable().optional(),
  /** `--stage=retrieval` 不运行回答生成时为 null。 */
  refusalAccuracy: z.number().min(0).max(1).nullable(),
  avgLatencyMs: z.number().nonnegative(),
  /** 前缀缓存读取占比 = Σ cacheReadTokens / Σ promptTokens（P1-1.5 / ADR-023）。 */
  cacheReadRatio: z.number().min(0).max(1).nullable().optional(),
  /** 思考链 token 均值（P1-1.5 / ADR-023）。 */
  avgReasoningTokens: z.number().nonnegative().nullable().optional(),
  /** 使用了 W1 摘要树导航的查询条数（P1-1.5 / ADR-014）。 */
  usedSummaryTreeCount: z.number().int().nonnegative().optional(),
  /** 启用重排时的分数分位数分布（ADR-005 / Stage 1.2）。 */
  rerankQuantiles: rerankScoreDistributionSchema.optional(),
});
export type EvalSummary = z.infer<typeof evalSummarySchema>;

export const evalReportSchema = z.object({
  version: z.number().int().positive(),
  createdAt: z.string().min(1),
  stage: evalStageSchema.optional(),
  options: evalOptionsSchema,
  summary: evalSummarySchema,
  perQuery: z.array(evalQueryResultSchema),
});
export type EvalReport = z.infer<typeof evalReportSchema>;
