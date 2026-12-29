import { z } from "zod";

export const chatProtocols = ["openai"] as const;
export const embeddingProtocols = ["openai", "ollama"] as const;
export const rerankProtocols = ["bge-cross-encoder"] as const;
export const visionProtocols = ["openai"] as const;
export const visionDetailLevels = ["low", "high", "auto", "none"] as const;
export type VisionDetailLevel = (typeof visionDetailLevels)[number];
export const ocrProviders = ["none", "vision", "auto"] as const;
export type OcrProviderMode = (typeof ocrProviders)[number];
export const thinkingModes = ["off", "low", "high", "auto"] as const;
export type ThinkingMode = (typeof thinkingModes)[number];
export const thinkingModeSchema = z.enum(thinkingModes);

export const DEFAULT_CHAT_MAX_TOKENS = 8_192;

const chatProviderSchema = z.object({
  protocol: z.enum(chatProtocols).default("openai"),
  baseUrl: z.url(),
  apiKeyEnv: z.string().min(1).optional(),
  model: z.string().min(1),
  timeoutMs: z.number().int().positive().default(60_000),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
  /** 可选：模型上下文窗口大小（token），用于启动期校验输入上限 + maxTokens（ADR-016）。 */
  contextWindow: z.number().int().positive().optional(),
  /** 可选思考控制模式（ADR-023 第 3 条）：默认 `"auto"` 保持上游默认行为。 */
  thinking: thinkingModeSchema.default("auto"),
});
export type ChatProviderConfig = z.infer<typeof chatProviderSchema>;

/** fastChat / smartChat 部分字段覆盖 schema：所有字段均不设 default，避免误覆盖 `llm.chat` 继承值。 */
const chatProviderOverrideSchema = z.object({
  protocol: z.enum(chatProtocols).optional(),
  baseUrl: z.url().optional(),
  apiKeyEnv: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
  contextWindow: z.number().int().positive().optional(),
  thinking: thinkingModeSchema.optional(),
});
export type ChatProviderOverride = z.infer<typeof chatProviderOverrideSchema>;

const embeddingProviderSchema = z.object({
  protocol: z.enum(embeddingProtocols).default("openai"),
  baseUrl: z.url(),
  apiKeyEnv: z.string().min(1).optional(),
  model: z.string().min(1),
  dim: z.number().int().positive().optional(),
  batchSize: z.number().int().positive().default(32),
  timeoutMs: z.number().int().positive().default(60_000),
});
export type EmbeddingProviderConfig = z.infer<typeof embeddingProviderSchema>;

const rerankProviderSchema = z.object({
  protocol: z.enum(rerankProtocols).default("bge-cross-encoder"),
  baseUrl: z.url(),
  apiKeyEnv: z.string().min(1).optional(),
  model: z.string().min(1),
  topN: z.number().int().positive().optional(),
  timeoutMs: z.number().int().positive().default(30_000),
});
export type RerankProviderConfig = z.infer<typeof rerankProviderSchema>;

/** 云端多模态视觉角色配置（P1-2 / ADR-021）：支持任意 OpenAI 兼容 `/chat/completions` 接口。 */
const visionProviderSchema = z.object({
  protocol: z.enum(visionProtocols).default("openai"),
  baseUrl: z.url(),
  apiKeyEnv: z.string().min(1).optional(),
  model: z.string().min(1),
  timeoutMs: z.number().int().positive().default(60_000),
  maxTokens: z.number().int().positive().default(2048),
  temperature: z.number().min(0).max(2).default(0.1),
  maxImageDimension: z.number().int().min(512).max(3200).default(1600),
  detail: z.enum(visionDetailLevels).default("auto"),
  /** 可选思考控制模式：默认 `"auto"` 保持上游默认；`"off"` 关闭默认思考链（如 `glm-4.6v-flash`）。 */
  thinking: thinkingModeSchema.default("auto"),
});
export type VisionProviderConfig = z.infer<typeof visionProviderSchema>;

export const condenseFollowUpModes = ["rule", "llm", "off"] as const;
export type CondenseFollowUpMode = (typeof condenseFollowUpModes)[number];

export const autoRewriteModes = ["cross-lingual", "always", "off"] as const;
export type AutoRewriteMode = (typeof autoRewriteModes)[number];

export const defaultRetrievalConfig = {
  topK: 6,
  bm25Candidates: 30,
  vectorCandidates: 30,
  rrfK: 60,
  rerankThreshold: null,
  rerankRelativeMargin: 0,
  rerankWeakTopScore: 0.05,
  autoRewrite: "cross-lingual",
  parentChild: false,
  weakHitThreshold: 2,
  condenseFollowUp: "rule",
} as const;

const retrievalConfigSchema = z.object({
  topK: z.number().int().positive().default(6),
  bm25Candidates: z.number().int().positive().default(30),
  vectorCandidates: z.number().int().positive().default(30),
  rrfK: z.number().int().positive().default(60),
  /** 绝对阈值默认关闭；启用必须用评测集校准（docs/DESIGN.md §7.4）。 */
  rerankThreshold: z.number().nullable().default(null),
  /** 相对比例过滤默认关闭（0，ADR-011）；设为正数时仅供单测或实验裁剪。 */
  rerankRelativeMargin: z.number().min(0).default(0),
  /** 重排最高分低于该值时也判弱检索并开放 course_search 兜底（ADR-011 / ADR-024，默认 0.05，支持显式设为 null 关闭）。 */
  rerankWeakTopScore: z.number().finite().nullable().default(0.05),
  /** 按需跨语种 / 弱命中查询扩展策略（ADR-024）：默认 `"cross-lingual"`，支持 `"always"` 与 `"off"`。 */
  autoRewrite: z.enum(autoRewriteModes).default("cross-lingual"),
  parentChild: z.boolean().default(false),
  /**
   * 弱检索阈值（I-03 / D-11）：预检索命中数 < 该值即视为弱检索，
   * 才注册 `course_search` 兜底；与意图判定共用同一份检索结果口径。
   */
  weakHitThreshold: z.number().int().positive().default(2),
  /** 多轮追问检索查询补全策略（ADR-018）：默认规则补全，支持 llm（失败回退 rule）与 off。 */
  condenseFollowUp: z.enum(condenseFollowUpModes).default("rule"),
});
export type RetrievalConfig = z.infer<typeof retrievalConfigSchema>;

const piConfigSchema = z.object({
  /** Pi 内建工具的 cwd（docs/DESIGN.md §4.4），不允许指向仓库根或用户主目录。 */
  cwd: z.string().min(1).default("data/pi-workspace"),
  sessionDir: z.string().min(1).default("data/sessions"),
});
export type PiConfig = z.infer<typeof piConfigSchema>;

const serverConfigSchema = z.object({
  host: z.string().min(1).default("127.0.0.1"),
  port: z.number().int().min(1).max(65535).default(3000),
});
export type ServerConfig = z.infer<typeof serverConfigSchema>;

const pathsConfigSchema = z.object({
  dataDir: z.string().min(1).default("data"),
  coursesDir: z.string().min(1).default("data/courses"),
});
export type PathsConfig = z.infer<typeof pathsConfigSchema>;

const ocrConfigSchema = z.object({
  /** `"auto"` 时配置了 `llm.vision` 即启用；旧配置 `"none"` 保持显式禁用兼容（ADR-021）。 */
  provider: z.enum(ocrProviders).default("auto"),
});
export type OcrConfig = z.infer<typeof ocrConfigSchema>;

export const defaultIngestVisionConfig = {
  enabled: false,
  maxPagesPerDoc: 15,
  sparseMaxChars: 80,
  minImageAreaRatio: 0.12,
  garbledRatioThreshold: 0.08,
  renderScale: 1.5,
} as const;

const ingestVisionConfigSchema = z.object({
  /** 是否在 PDF 摄入时自动对稀疏图表/乱码公式页启用云端视觉增强（ADR-021，默认 false）。 */
  enabled: z.boolean().default(false),
  maxPagesPerDoc: z.number().int().min(1).max(200).default(15),
  sparseMaxChars: z.number().int().min(0).max(2000).default(80),
  minImageAreaRatio: z.number().min(0).max(1).default(0.12),
  garbledRatioThreshold: z.number().min(0).max(1).default(0.08),
  renderScale: z.number().min(0.5).max(4).default(1.5),
});
export type IngestVisionConfig = z.infer<typeof ingestVisionConfigSchema>;

export const defaultIngestTranscriptConfig = {
  llmDisambiguate: false,
  allowSmallBacktrackPages: 2,
  minAlignmentConfidence: 0.12,
} as const;

const ingestTranscriptConfigSchema = z.object({
  /** 是否对少量低分差模糊边界调用 fastChat 消歧（ADR-021，默认 false 零额外成本）。 */
  llmDisambiguate: z.boolean().default(false),
  allowSmallBacktrackPages: z.number().int().min(0).max(10).default(2),
  minAlignmentConfidence: z.number().min(0).max(1).default(0.12),
});
export type IngestTranscriptConfig = z.infer<typeof ingestTranscriptConfigSchema>;

export const defaultIngestConfig = {
  vision: defaultIngestVisionConfig,
  transcript: defaultIngestTranscriptConfig,
} as const;

const ingestConfigSchema = z.object({
  vision: ingestVisionConfigSchema.default(defaultIngestVisionConfig),
  transcript: ingestTranscriptConfigSchema.default(defaultIngestTranscriptConfig),
});
export type IngestConfig = z.infer<typeof ingestConfigSchema>;

export const defaultAnswerConfig = {
  groundingPolicy: "allow-supplement",
  minSegmentChars: 12,
} as const;

const answerConfigSchema = z.object({
  /** 依据策略默认值（ADR-015）：课程域默认 allow-supplement，可切 strict。 */
  groundingPolicy: z.enum(["strict", "allow-supplement"]).default("allow-supplement"),
  /** 非空白字符数少于该值的段落标为 structural，不计入未验证统计（ADR-015）。 */
  minSegmentChars: z.number().int().positive().default(12),
});
export type AnswerConfig = z.infer<typeof answerConfigSchema>;

export const defaultKnowledgeConfig = {
  summaryTree: false,
  summaryGroupPages: 5,
} as const;

const knowledgeConfigSchema = z.object({
  /** 是否在文档 ready 后自动后台构建 W1 摘要树（ADR-014，默认 false 保护 API 成本）。 */
  summaryTree: z.boolean().default(false),
  /** 无命名章节 PDF 分组页数与超长章节拆分页阈值（默认 5，范围 2–15）。 */
  summaryGroupPages: z.number().int().min(2).max(15).default(5),
});
export type KnowledgeConfig = z.infer<typeof knowledgeConfigSchema>;

export const defaultCoachConfig = {
  criticEnabled: true,
  maxRewrites: 2,
  stuckThresholdForHint: 2,
  maxHiddenReplyChars: 360,
  enableStretch: true,
} as const;

/** 苏格拉底教练模式与 Pedagogical Critic 护栏配置（ADR-020）。 */
export const coachConfigSchema = z.object({
  criticEnabled: z.boolean().default(true),
  maxRewrites: z.number().int().min(0).max(5).default(2),
  stuckThresholdForHint: z.number().int().min(1).max(10).default(2),
  maxHiddenReplyChars: z.number().int().min(100).max(2000).default(360),
  enableStretch: z.boolean().default(true),
});
export type CoachConfig = z.infer<typeof coachConfigSchema>;

export const noteWriteGuards = ["confirm-diff", "auto-snapshot"] as const;
export type NoteWriteGuard = (typeof noteWriteGuards)[number];

const NOTE_MOUNT_ID_PATTERN = /^[a-z0-9_-]+$/u;

const noteMountConfigSchema = z.object({
  id: z
    .string()
    .min(1)
    .regex(NOTE_MOUNT_ID_PATTERN, "mount id 仅允许小写字母、数字、下划线或短横线")
    .refine((id) => id !== "default", 'mount id 不能使用保留名 "default"'),
  label: z.string().min(1),
  path: z.string().min(1),
  readOnly: z.boolean().default(false),
});
export type NoteMountConfig = z.infer<typeof noteMountConfigSchema>;

export const defaultNotesConfig = {
  rootDir: "data/notes",
  snapshotsDir: "data/notes-snapshots",
  writeGuard: "confirm-diff",
  maxSnapshotsPerFile: 20,
  mounts: [] as NoteMountConfig[],
} as const;

/** 受保护个人笔记工作区与外部个人笔记目录挂载配置（ADR-019 二期）。 */
export const notesConfigSchema = z
  .object({
    rootDir: z.string().min(1).default("data/notes"),
    snapshotsDir: z.string().min(1).default("data/notes-snapshots"),
    writeGuard: z.enum(noteWriteGuards).default("confirm-diff"),
    maxSnapshotsPerFile: z.number().int().min(1).max(200).default(20),
    mounts: z.array(noteMountConfigSchema).default([]),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const [index, mount] of value.mounts.entries()) {
      if (seen.has(mount.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["mounts", index, "id"],
          message: `notes.mounts[].id 重复：${mount.id}`,
        });
      } else {
        seen.add(mount.id);
      }
    }
  });
export type NotesConfig = z.infer<typeof notesConfigSchema>;

export const defaultMemoryConfig = {
  fsrsRequestRetention: 0.9,
  fsrsMaximumInterval: 365,
  dailyNewLimit: 10,
  sessionSummaryEnabled: true,
  recentWindowTurns: 6,
  summaryTriggerMessages: 4,
  profileExtractEnabled: true,
  profileMinConfidence: 0.7,
  profileAutoAcceptExplicit: false,
} as const;

/** 原子概念 FSRS-6 复习调度、滑动窗口会话认知摘要与全局画像抽取配置（ADR-022 / ADR-023 / ADR-029）。 */
export const memoryConfigSchema = z.object({
  fsrsRequestRetention: z.number().min(0.5).max(0.99).default(0.9),
  fsrsMaximumInterval: z.number().int().min(1).max(36500).default(365),
  dailyNewLimit: z.number().int().min(0).max(200).default(10),
  sessionSummaryEnabled: z.boolean().default(true),
  recentWindowTurns: z.number().int().min(1).max(50).default(6),
  summaryTriggerMessages: z.number().int().min(2).max(50).default(4),
  profileExtractEnabled: z.boolean().default(true),
  profileMinConfidence: z.number().min(0.1).max(1).default(0.7),
  profileAutoAcceptExplicit: z.boolean().default(false),
});
export type MemoryConfig = z.infer<typeof memoryConfigSchema>;

export const defaultProceduresConfig = {
  rootDir: "data/procedures",
  historyDir: "data/procedures-history",
  seedBuiltins: true,
  maxHistoryVersionsPerProcedure: 30,
} as const;

/** 可版本化演进的 Procedure 流程记忆配置（ADR-030）。 */
export const proceduresConfigSchema = z.object({
  rootDir: z.string().min(1).default("data/procedures"),
  historyDir: z.string().min(1).default("data/procedures-history"),
  seedBuiltins: z.boolean().default(true),
  maxHistoryVersionsPerProcedure: z.number().int().min(1).max(200).default(30),
});
export type ProceduresConfig = z.infer<typeof proceduresConfigSchema>;

export const appConfigSchema = z.object({
  server: serverConfigSchema.default({
    host: "127.0.0.1",
    port: 3000,
  }),
  paths: pathsConfigSchema.default({
    dataDir: "data",
    coursesDir: "data/courses",
  }),
  pi: piConfigSchema.default({
    cwd: "data/pi-workspace",
    sessionDir: "data/sessions",
  }),
  llm: z.object({
    chat: chatProviderSchema,
    /** 可选快思考角色配置（缺省字段继承 `chat`；未显式指定 `thinking` 时默认 `"off"`，ADR-023）。 */
    fastChat: chatProviderOverrideSchema.optional(),
    /** 可选慢思考角色配置（缺省字段继承 `chat`，含 `thinking`，ADR-023）。 */
    smartChat: chatProviderOverrideSchema.optional(),
    embedding: embeddingProviderSchema.optional(),
    rerank: rerankProviderSchema.optional(),
    /** 可选云端多模态视觉角色配置（P1-2 / ADR-021）。 */
    vision: visionProviderSchema.optional(),
  }),
  retrieval: retrievalConfigSchema.default(defaultRetrievalConfig),
  answer: answerConfigSchema.default(defaultAnswerConfig),
  knowledge: knowledgeConfigSchema.default(defaultKnowledgeConfig),
  ingest: ingestConfigSchema.default(defaultIngestConfig),
  coach: coachConfigSchema.default(defaultCoachConfig),
  notes: notesConfigSchema.default(() => ({
    rootDir: defaultNotesConfig.rootDir,
    snapshotsDir: defaultNotesConfig.snapshotsDir,
    writeGuard: defaultNotesConfig.writeGuard,
    maxSnapshotsPerFile: defaultNotesConfig.maxSnapshotsPerFile,
    mounts: [],
  })),
  memory: memoryConfigSchema.default(defaultMemoryConfig),
  procedures: proceduresConfigSchema.default(defaultProceduresConfig),
  ocr: ocrConfigSchema.default({ provider: "auto" }),
});
export type AppConfig = z.infer<typeof appConfigSchema>;
export type LlmConfig = AppConfig["llm"];

/**
 * 解析 `fast` / `smart` 角色对应的完整 chat 配置（ADR-023 第 3 条）：
 * - 缺省字段自动继承 `llm.chat`；
 * - `fast` 未显式指定 `thinking` 时默认取 `"off"`；
 * - `smart` 未显式指定 `thinking` 时继承 `llm.chat.thinking`。
 */
export function resolveChatRoleConfig(
  llmConfig: LlmConfig,
  role: "fast" | "smart",
): ChatProviderConfig {
  const override = role === "fast" ? llmConfig.fastChat : llmConfig.smartChat;
  const merged: ChatProviderConfig = { ...llmConfig.chat };
  if (override) {
    if (override.protocol !== undefined) merged.protocol = override.protocol;
    if (override.baseUrl !== undefined) merged.baseUrl = override.baseUrl;
    if (override.apiKeyEnv !== undefined) merged.apiKeyEnv = override.apiKeyEnv;
    if (override.model !== undefined) merged.model = override.model;
    if (override.timeoutMs !== undefined) merged.timeoutMs = override.timeoutMs;
    if (override.temperature !== undefined) merged.temperature = override.temperature;
    if (override.maxTokens !== undefined) merged.maxTokens = override.maxTokens;
    if (override.contextWindow !== undefined) merged.contextWindow = override.contextWindow;
    if (override.thinking !== undefined) merged.thinking = override.thinking;
  }
  if (role === "fast" && override?.thinking === undefined) {
    merged.thinking = "off";
  }
  return merged;
}
