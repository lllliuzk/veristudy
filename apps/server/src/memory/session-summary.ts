import { z } from "zod";

import type { SessionCognitiveSummary } from "@study-agent/shared";

import type { AppConfig, MemoryConfig } from "../config/schema.js";
import type { Db } from "../db/connection.js";
import {
  getSession,
  getSessionCognitiveSummary,
  listMessages,
  upsertSessionCognitiveSummary,
  type StoredMessage,
} from "../db/index.js";
import type { ChatUsage, LlmClient } from "../llm/types.js";
import type { JsonlLogger } from "../logging/jsonl.js";
import { createNoopJsonlLogger } from "../logging/jsonl.js";
import type { Logger } from "../utils/logger.js";
import { errorMessage, noopLogger } from "../utils/logger.js";
import { parseLlmJson } from "../utils/llm-json.js";

export const MAX_SESSION_GOAL_CHARS = 120;
export const MAX_CONFIRMED_MASTERY_ITEMS = 6;
export const MAX_EXPOSED_MISCONCEPTION_ITEMS = 6;
export const MAX_OPEN_QUESTION_ITEMS = 5;
const MAX_LIST_ITEM_CHARS = 160;
const MAX_MESSAGE_CHARS_IN_PROMPT = 600;

export type MemoryConfigInput = MemoryConfig | Pick<AppConfig, "memory">;

export interface CompressionWindowPlan {
  shouldCompress: boolean;
  startIndex: number;
  cutoffIndex: number;
  deltaMessages: StoredMessage[];
  coveredUntilMessageId: string | null;
}

export interface SessionSummaryPayload {
  currentGoal: string;
  confirmedMastery: string[];
  exposedMisconceptions: string[];
  openQuestions: string[];
}

export interface CompressSessionResult {
  sessionId: string;
  status: "updated" | "skipped";
  reason?: string;
  summary: SessionCognitiveSummary | null;
  deltaMessages: number;
  coveredMessageCount: number;
  fallbackUsed: boolean;
  durationMs: number;
  usage: ChatUsage | null;
}

export interface SessionSummaryServiceOptions {
  db: Db;
  config: AppConfig;
  fastChat: LlmClient | null;
  logger?: Logger;
  jsonl?: JsonlLogger;
}

const llmSessionSummarySchema = z.object({
  currentGoal: z.string().optional().default(""),
  confirmedMastery: z.array(z.string()).optional().default([]),
  exposedMisconceptions: z.array(z.string()).optional().default([]),
  openQuestions: z.array(z.string()).optional().default([]),
});

const MISCONCEPTION_SIGNAL_PATTERN =
  /(?:误以为|以为|混淆|分不清|搞混|搞错|不明白|没理解|理解错|卡住|卡壳|错在哪|不理解|总是错|为什么.*不是|不是.*吗|以为是|记混)/u;

const QUESTION_SIGNAL_PATTERN =
  /[?？]$|(?:为什么|怎么|如何|区别|差异|是不是|能否|是否|哪[里个些]|什么意思|为何)/u;

function resolveMemoryConfig(config: MemoryConfigInput): MemoryConfig {
  return "memory" in config ? config.memory : config;
}

function cleanSingleLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function sanitizeStringList(
  items: readonly string[],
  maxItems: number,
  maxChars = MAX_LIST_ITEM_CHARS,
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of items) {
    if (typeof raw !== "string") continue;
    const cleaned = cleanSingleLine(raw, maxChars);
    if (!cleaned) continue;
    const key = cleaned.normalize("NFKC").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
    if (result.length >= maxItems) break;
  }
  return result;
}

export function sanitizeSummaryPayload(raw: {
  currentGoal?: string;
  confirmedMastery?: readonly string[];
  exposedMisconceptions?: readonly string[];
  openQuestions?: readonly string[];
}): SessionSummaryPayload {
  return {
    currentGoal: cleanSingleLine(raw.currentGoal ?? "", MAX_SESSION_GOAL_CHARS),
    confirmedMastery: sanitizeStringList(
      raw.confirmedMastery ?? [],
      MAX_CONFIRMED_MASTERY_ITEMS,
    ),
    exposedMisconceptions: sanitizeStringList(
      raw.exposedMisconceptions ?? [],
      MAX_EXPOSED_MISCONCEPTION_ITEMS,
    ),
    openQuestions: sanitizeStringList(
      raw.openQuestions ?? [],
      MAX_OPEN_QUESTION_ITEMS,
    ),
  };
}

/**
 * 计算长会话滑动窗口的压缩边界与待压缩增量切片（ADR-023 第 1 条）：
 * - 当 `sessionSummaryEnabled` 为真且 `messages.length > recentWindowTurns * 2` 时，
 *   计算 `cutoffIndex = messages.length - recentWindowTurns * 2`；
 * - 定位 `existingSummary.coveredUntilMessageId` 之后到 `cutoffIndex`（左闭右开 `[startIndex, cutoffIndex)`）的未压缩切片；
 * - 若水位线消息在列表中找不到，从索引 0 开始计算；
 * - 切片条数 `>= summaryTriggerMessages`（默认 4）即满足压缩条件。
 */
export function planSessionCompression(
  messages: readonly StoredMessage[],
  existingSummary: SessionCognitiveSummary | null,
  config: MemoryConfigInput,
): CompressionWindowPlan {
  const memoryConfig = resolveMemoryConfig(config);
  const windowMessages = Math.max(2, Math.floor(memoryConfig.recentWindowTurns) * 2);
  if (!memoryConfig.sessionSummaryEnabled || messages.length <= windowMessages) {
    return {
      shouldCompress: false,
      startIndex: 0,
      cutoffIndex: 0,
      deltaMessages: [],
      coveredUntilMessageId: null,
    };
  }

  const cutoffIndex = messages.length - windowMessages;
  let startIndex = 0;
  if (existingSummary?.coveredUntilMessageId) {
    const foundIndex = messages.findIndex(
      (message) => message.id === existingSummary.coveredUntilMessageId,
    );
    startIndex = foundIndex >= 0 ? foundIndex + 1 : 0;
  }

  if (startIndex >= cutoffIndex) {
    return {
      shouldCompress: false,
      startIndex,
      cutoffIndex,
      deltaMessages: [],
      coveredUntilMessageId: null,
    };
  }

  const deltaMessages = messages.slice(startIndex, cutoffIndex);
  const triggerCount = Math.max(1, Math.floor(memoryConfig.summaryTriggerMessages));
  const triggered = deltaMessages.length >= triggerCount;
  const lastCovered = deltaMessages.at(-1)?.id ?? null;

  return {
    shouldCompress: triggered && lastCovered !== null,
    startIndex,
    cutoffIndex,
    deltaMessages,
    coveredUntilMessageId: triggered ? lastCovered : null,
  };
}

/** 判断会话是否达到长会话滑动窗口认知压缩触发阈值（ADR-023 第 1 条）。 */
export function shouldCompress(
  messages: readonly StoredMessage[],
  existingSummary: SessionCognitiveSummary | null,
  config: MemoryConfigInput,
): boolean {
  return planSessionCompression(messages, existingSummary, config).shouldCompress;
}

/**
 * 截取 `sessionSummary.coveredUntilMessageId` 水位线之后的近期历史消息（ADR-023 第 1 条）。
 * 若水位线不存在于当前消息列表，安全回退完整历史并标记 `summaryApplied = false`。
 */
export function sliceHistoryAfterSummary(
  messages: readonly StoredMessage[],
  summary: SessionCognitiveSummary | null,
): { history: StoredMessage[]; summary: SessionCognitiveSummary | null } {
  if (!summary) {
    return { history: [...messages], summary: null };
  }
  const watermarkIndex = messages.findIndex(
    (message) => message.id === summary.coveredUntilMessageId,
  );
  if (watermarkIndex < 0) {
    return { history: [...messages], summary: null };
  }
  return {
    history: messages.slice(watermarkIndex + 1),
    summary,
  };
}

function formatMessageForSummaryPrompt(message: StoredMessage, index: number): string {
  const roleLabel = message.role === "user" ? "学生" : message.role === "assistant" ? "助手" : message.role;
  const modeTag = message.mode && message.mode !== "chat" ? ` [${message.mode}]` : "";
  const coachTags: string[] = [];
  if (message.coachMeta) {
    coachTags.push(`stage=${message.coachMeta.stage}->${message.coachMeta.nextStage}`);
    if (message.coachMeta.studentAssessment) {
      coachTags.push(`assessment=${message.coachMeta.studentAssessment}`);
    }
    if (message.coachMeta.outcome) {
      coachTags.push(`outcome=${message.coachMeta.outcome}`);
    }
    if (message.coachMeta.usedEscapeHatch) {
      coachTags.push("escape_hatch=true");
    }
    if (message.coachMeta.stuckCount > 0) {
      coachTags.push(`stuck=${message.coachMeta.stuckCount}`);
    }
  }
  const coachSuffix = coachTags.length > 0 ? ` (${coachTags.join(", ")})` : "";
  const body = cleanSingleLine(message.content, MAX_MESSAGE_CHARS_IN_PROMPT);
  return `${index + 1}. ${roleLabel}${modeTag}${coachSuffix}: ${body}`;
}

function buildSummaryMessages(
  existingSummary: SessionCognitiveSummary | null,
  deltaMessages: readonly StoredMessage[],
): { role: "system" | "user"; content: string }[] {
  const system = [
    "你是学习会话认知记忆压缩助手。请将「已有认知摘要」与「新滑出窗口的对话记录」增量合并为结构化 JSON。",
    "严格要求：",
    "1. 只输出合法 JSON，不要输出 Markdown 解释或多余文本。",
    '2. JSON 结构必须严格为：{"currentGoal":"...","confirmedMastery":["..."],"exposedMisconceptions":["..."],"openQuestions":["..."]}。',
    `3. 字段上限：currentGoal 不超过 ${MAX_SESSION_GOAL_CHARS} 字；confirmedMastery 最多 ${MAX_CONFIRMED_MASTERY_ITEMS} 条；exposedMisconceptions 最多 ${MAX_EXPOSED_MISCONCEPTION_ITEMS} 条；openQuestions 最多 ${MAX_OPEN_QUESTION_ITEMS} 条。`,
    "4. 重点保留早期暴露的知识误区/卡点与学习目标，除非后续明确已纠偏掌握；绝不编造对话中未出现的信息。",
  ].join("\n");

  const existingBlock = existingSummary
    ? JSON.stringify(
        {
          currentGoal: existingSummary.currentGoal,
          confirmedMastery: existingSummary.confirmedMastery,
          exposedMisconceptions: existingSummary.exposedMisconceptions,
          openQuestions: existingSummary.openQuestions,
        },
        null,
        2,
      )
    : "（无，首次压缩）";

  const transcript = deltaMessages
    .map((message, index) => formatMessageForSummaryPrompt(message, index))
    .join("\n");

  const user = [
    "[已有认知摘要]",
    existingBlock,
    "",
    `[新滑出窗口的早期对话（共 ${deltaMessages.length} 条）]`,
    transcript,
  ].join("\n");

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

/**
 * 确定性规则兜底摘要（当 `fastChat` 缺失、异常或返回非法 JSON 时使用，ADR-023 第 1 条）：
 * 保留已有目标与误区，并从新滑出消息的用户提问及 `coachMeta` 提取学习目标、卡点误区、通关要点与未决问题。
 */
export function buildDeterministicSummary(
  existingSummary: SessionCognitiveSummary | null,
  deltaMessages: readonly StoredMessage[],
): SessionSummaryPayload {
  let currentGoal = existingSummary?.currentGoal?.trim() ?? "";
  const confirmedMastery: string[] = [...(existingSummary?.confirmedMastery ?? [])];
  const exposedMisconceptions: string[] = [...(existingSummary?.exposedMisconceptions ?? [])];
  const openQuestions: string[] = [...(existingSummary?.openQuestions ?? [])];

  let lastUserContent = "";

  for (const message of deltaMessages) {
    const compact = cleanSingleLine(message.content, MAX_LIST_ITEM_CHARS);
    if (!compact) continue;

    if (message.role === "user") {
      lastUserContent = compact;
      if (!currentGoal) {
        currentGoal = cleanSingleLine(message.content, MAX_SESSION_GOAL_CHARS);
      }
      if (MISCONCEPTION_SIGNAL_PATTERN.test(compact)) {
        exposedMisconceptions.push(compact);
      }
      if (QUESTION_SIGNAL_PATTERN.test(compact)) {
        openQuestions.push(compact);
      }
      continue;
    }

    if (message.role === "assistant" && message.coachMeta) {
      const meta = message.coachMeta;
      const contextSnippet = lastUserContent || cleanSingleLine(message.content, 80);

      if (meta.outcome === "verified_pass" || meta.nextStage === "resolved") {
        confirmedMastery.push(
          meta.outcome === "hinted_pass"
            ? `借助提示完成：${contextSnippet}`
            : `教练独立通关：${contextSnippet}`,
        );
      } else if (meta.studentAssessment === "correct") {
        confirmedMastery.push(`正确理解：${contextSnippet}`);
      }

      if (
        meta.usedEscapeHatch ||
        meta.outcome === "revealed" ||
        meta.studentAssessment === "incorrect" ||
        meta.studentAssessment === "partial" ||
        meta.stuckCount > 0
      ) {
        const prefix =
          meta.usedEscapeHatch || meta.outcome === "revealed"
            ? "依赖逃生阀看解析："
            : "教练作答卡壳/偏差：";
        exposedMisconceptions.push(`${prefix}${contextSnippet}`);
      }
    }
  }

  return sanitizeSummaryPayload({
    currentGoal,
    confirmedMastery,
    exposedMisconceptions,
    openQuestions,
  });
}

/**
 * 长会话滑动窗口认知摘要服务（ADR-023 第 1 条）：
 * - 使用 `fastChat`（默认 `thinking: "off"`）将已有摘要与滑出窗口消息增量合并为 4 槽位 JSON；
 * - 任何上游异常或坏 JSON 自动降级至确定性规则兜底并记 `warn`，绝不阻塞或中断主问答；
 * - 落库 `session_cognitive_summaries` 并将脱敏指标写入 `ingest.jsonl`。
 */
export class SessionSummaryService {
  private readonly logger: Logger;
  private readonly jsonl: JsonlLogger;

  constructor(private readonly options: SessionSummaryServiceOptions) {
    this.logger = options.logger ?? noopLogger;
    this.jsonl = options.jsonl ?? createNoopJsonlLogger();
  }

  async compressSession(
    sessionId: string,
    params: { signal?: AbortSignal } = {},
  ): Promise<CompressSessionResult> {
    const startedAt = Date.now();
    const session = getSession(this.options.db, sessionId);
    if (!session) {
      return {
        sessionId,
        status: "skipped",
        reason: "session_not_found",
        summary: null,
        deltaMessages: 0,
        coveredMessageCount: 0,
        fallbackUsed: false,
        durationMs: Date.now() - startedAt,
        usage: null,
      };
    }

    const messages = listMessages(this.options.db, sessionId);
    const existingSummary = getSessionCognitiveSummary(this.options.db, sessionId);
    const plan = planSessionCompression(messages, existingSummary, this.options.config);
    if (!plan.shouldCompress || !plan.coveredUntilMessageId) {
      return {
        sessionId,
        status: "skipped",
        reason: "threshold_not_met",
        summary: existingSummary,
        deltaMessages: plan.deltaMessages.length,
        coveredMessageCount: existingSummary?.coveredMessageCount ?? 0,
        fallbackUsed: false,
        durationMs: Date.now() - startedAt,
        usage: null,
      };
    }

    let payload: SessionSummaryPayload;
    let fallbackUsed = false;
    let usage: ChatUsage | null = null;

    if (!this.options.fastChat) {
      fallbackUsed = true;
      this.logger.warn(
        { sessionId, deltaMessages: plan.deltaMessages.length },
        "未配置 fastChat，长会话认知摘要降级为确定性规则提取",
      );
      payload = buildDeterministicSummary(existingSummary, plan.deltaMessages);
    } else {
      try {
        const response = await this.options.fastChat.chat({
          messages: buildSummaryMessages(existingSummary, plan.deltaMessages),
          temperature: 0.1,
          maxTokens: 1024,
          ...(params.signal === undefined ? {} : { signal: params.signal }),
        });
        usage = response.usage ?? null;
        const parsedJson = parseLlmJson(response.content);
        const validated = llmSessionSummarySchema.safeParse(parsedJson);
        if (!validated.success) {
          throw new Error(
            `认知摘要 JSON 校验失败：${validated.error.issues[0]?.message ?? "格式不符"}`,
          );
        }
        payload = sanitizeSummaryPayload(validated.data);
      } catch (error) {
        fallbackUsed = true;
        this.logger.warn(
          {
            sessionId,
            deltaMessages: plan.deltaMessages.length,
            error: errorMessage(error),
          },
          "fastChat 生成会话认知摘要失败，已降级为确定性规则提取",
        );
        payload = buildDeterministicSummary(existingSummary, plan.deltaMessages);
      }
    }

    // 异步执行期间会话可能被用户删除，落库前二次确认避免外键异常。
    if (!getSession(this.options.db, sessionId)) {
      return {
        sessionId,
        status: "skipped",
        reason: "session_deleted",
        summary: null,
        deltaMessages: plan.deltaMessages.length,
        coveredMessageCount: 0,
        fallbackUsed,
        durationMs: Date.now() - startedAt,
        usage,
      };
    }

    const saved = upsertSessionCognitiveSummary(this.options.db, {
      sessionId,
      coveredUntilMessageId: plan.coveredUntilMessageId,
      coveredMessageCount: plan.cutoffIndex,
      currentGoal: payload.currentGoal,
      confirmedMastery: payload.confirmedMastery,
      exposedMisconceptions: payload.exposedMisconceptions,
      openQuestions: payload.openQuestions,
    });

    const durationMs = Date.now() - startedAt;
    this.jsonl.write("ingest", {
      kind: "session_summary",
      sessionId,
      coveredMessageCount: saved.coveredMessageCount,
      deltaMessages: plan.deltaMessages.length,
      durationMs,
      fallbackUsed,
      usage,
    });

    return {
      sessionId,
      status: "updated",
      summary: saved,
      deltaMessages: plan.deltaMessages.length,
      coveredMessageCount: saved.coveredMessageCount,
      fallbackUsed,
      durationMs,
      usage,
    };
  }
}

/**
 * 独立于问答主路径的长会话认知摘要异步串行队列（同 `SummaryQueue` 模式，ADR-023 第 1 条）：
 * 回合落库后调用 `maybeEnqueue(sessionId)` 检查触发，绝不阻塞 SSE 主回答。
 */
export class SessionSummaryQueue {
  private readonly pending: string[] = [];
  private readonly known = new Set<string>();
  private running: Promise<void> | null = null;
  private stopped = false;
  private readonly logger: Logger;

  constructor(
    private readonly service: SessionSummaryService,
    private readonly db: Db,
    private readonly config: AppConfig,
    options: { logger?: Logger } = {},
  ) {
    this.logger = options.logger ?? noopLogger;
  }

  /**
   * 仅当会话满足压缩触发条件且未在队列中时入队，返回是否成功入队。
   */
  maybeEnqueue(sessionId: string): boolean {
    if (this.stopped || this.known.has(sessionId)) return false;
    if (!this.config.memory.sessionSummaryEnabled) return false;
    const messages = listMessages(this.db, sessionId);
    const existing = getSessionCognitiveSummary(this.db, sessionId);
    if (!shouldCompress(messages, existing, this.config)) {
      return false;
    }
    return this.enqueue(sessionId);
  }

  enqueue(sessionId: string): boolean {
    if (this.stopped || this.known.has(sessionId)) return false;
    this.known.add(sessionId);
    this.pending.push(sessionId);
    this.ensureRunning();
    return true;
  }

  whenIdle(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  remove(sessionId: string): void {
    const index = this.pending.indexOf(sessionId);
    if (index !== -1) this.pending.splice(index, 1);
    this.known.delete(sessionId);
  }

  stop(): void {
    this.stopped = true;
    this.pending.length = 0;
    this.known.clear();
  }

  private ensureRunning(): void {
    if (this.running) return;
    this.running = this.drain().finally(() => {
      this.running = null;
    });
  }

  private async drain(): Promise<void> {
    while (this.pending.length > 0 && !this.stopped) {
      const sessionId = this.pending.shift();
      if (!sessionId) break;
      try {
        await this.service.compressSession(sessionId);
      } catch (error) {
        this.logger.warn(
          { sessionId, error: errorMessage(error) },
          "会话认知摘要队列处理失败",
        );
      } finally {
        this.known.delete(sessionId);
      }
    }
    if (this.pending.length > 0 && !this.stopped) return this.drain();
  }
}
