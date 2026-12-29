import { createHash } from "node:crypto";

import { z } from "zod";

import type {
  LearnerProfileItem,
  LearnerProfileProposal,
  ProfileCategory,
  ProfileProposalAction,
} from "@study-agent/shared";
import { profileCategories } from "@study-agent/shared";

import type { AppConfig, MemoryConfig } from "../config/schema.js";
import type { Db } from "../db/connection.js";
import {
  createProfileProposal,
  getProfileItemByCategoryKey,
  listProfileItems,
} from "../db/index.js";
import type { LlmClient } from "../llm/types.js";
import type { JsonlLogger } from "../logging/jsonl.js";
import { createNoopJsonlLogger } from "../logging/jsonl.js";
import type { Logger } from "../utils/logger.js";
import { errorMessage, noopLogger } from "../utils/logger.js";
import { parseLlmJson } from "../utils/llm-json.js";

const MAX_KEY_LENGTH = 64;
const MAX_CONTENT_CHARS = 200;
const MAX_QUOTE_CHARS = 160;
const MAX_PROPOSALS_PER_TURN = 3;

const HYPOTHETICAL_OR_PROBLEM_PREFIX =
  /^\s*(?:假设|设某|已知某|题目|若某系统|假如我是一个|举例来说|比如某|题干)/u;

const PERSONAL_SIGNAL_PATTERNS = [
  /我是(?:大[一二三四]|研[一二三]|博[一二三]|本科|研究生|学生|后端|前端|算法|全栈)/u,
  /我(?:大[一二三四]|研[一二三]|博[一二三])/u,
  /我(?:目前|现在|平时|通常)(?:在|学|用|做|准备|习惯|偏好|只有)/u,
  /我正在(?:做|准备|迭代|学习|复习|写)/u,
  /我在(?:准备|做|学|找|冲刺)/u,
  /我的(?:目标|背景|专业|方向|习惯|偏好|项目|时间|计划)/u,
  /以后(?:讲解|回答|解释|教我|写例子|回复|出题).*?(?:请|先|尽量|多用|少用|偏|按|用)/u,
  /我(?:习惯|偏好|更喜欢|希望你|想让你)/u,
  /记住我/u,
  /(?:工作日|每天|每晚|周末)(?:晚上|早上|下午|能学|有|大概|只有|约)/u,
  /(?:考研|保研|竞赛|期末考|期中考|毕业设计|论文|课程设计)/u,
];

const MASTERY_POLLUTION_PATTERN =
  /^(?:已掌握|掌握了|不会|没学会|忘记了|熟悉\s*[A-Za-z0-9\u4e00-\u9fff]{1,20}\s*概念|刚听过)/u;

const llmProposalCandidateSchema = z.object({
  action: z.enum(["create", "update", "archive"]).optional().default("create"),
  category: z.enum(profileCategories),
  key: z.string().min(1),
  content: z.string().min(1),
  rationale: z.string().nullable().optional(),
  evidenceQuote: z.string().nullable().optional(),
  confidence: z.number().finite().min(0).max(1),
});

const llmProfileExtractPayloadSchema = z.object({
  candidates: z.array(llmProposalCandidateSchema).default([]),
});

export interface ProfileExtractTask {
  sessionId: string;
  messageId: string | null;
  userMessage: string;
  onCreated?: (proposals: LearnerProfileProposal[]) => void;
}

export interface ProfileExtractResult {
  triggered: boolean;
  created: LearnerProfileProposal[];
  skippedReason?: string;
  durationMs: number;
}

/** 规范化画像条目去重键（支持中英文，确定性且非空，ADR-029）。 */
export function slugifyProfileKey(raw: string): string {
  const normalized = raw.normalize("NFKC").trim().toLowerCase();
  const cleaned = normalized
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  if (cleaned.length > 0) {
    const truncated = cleaned.slice(0, MAX_KEY_LENGTH).replace(/-+$/u, "");
    if (truncated.length > 0) return truncated;
  }
  const hash = createHash("sha256")
    .update(normalized || raw)
    .digest("hex")
    .slice(0, 8);
  return `item-${hash}`;
}

/**
 * 纯规则预筛（ADR-029 防污染 + 省 Token 第一道门）：
 * - 普通课程答疑直接返回 false，零 LLM 开销；
 * - 明显假设句 / 题干条件且无显式“记住我/以后讲解请”声明时返回 false；
 * - 仅命中第一人称长期背景/目标/偏好/项目/约束信号时返回 true。
 */
export function shouldExtractProfileFromMessage(message: string): boolean {
  const text = message.trim();
  if (text.length < 4) return false;
  if (
    HYPOTHETICAL_OR_PROBLEM_PREFIX.test(text) &&
    !/记住我|以后(?:讲解|回答|解释|教我)/u.test(text)
  ) {
    return false;
  }
  return PERSONAL_SIGNAL_PATTERNS.some((pattern) => pattern.test(text));
}

function cleanSingleLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function buildExtractMessages(
  userMessage: string,
  existingItems: readonly LearnerProfileItem[],
): { role: "system" | "user"; content: string }[] {
  const system = [
    "你是学习者跨课程长期画像提取助手。请判断用户发言是否包含低频稳定的个人元信息，并输出候选 JSON。",
    "仅允许以下 5 类 category：",
    "- background：专业/年级/已有技术栈背景（如“大三，熟悉 Java/Spring”）",
    "- goal：长期学习目标（如“夯实操作系统与数据库原理，冲刺期末高分”）",
    "- style：讲解与互动偏好（如“先讲直觉再推公式，示例偏 Java”）",
    "- project：正在做的课程项目、实验或研究课题",
    "- constraint：固定时间预算或学习节奏约束（如“工作日晚上 1.5 小时”）",
    "严格防污染规则：",
    "1. 排除假设句、题目条件、单次临时问题、寒暄及课程具体知识点掌握状态（知识点归 FSRS 管理）。",
    "2. 若无值得长期记忆的个人信息，必须返回 {\"candidates\":[]}。",
    "3. 只输出合法 JSON：{\"candidates\":[{\"action\":\"create|update|archive\",\"category\":\"...\",\"key\":\"简短规范键\",\"content\":\"<=200字\",\"rationale\":\"为什么值得记住\",\"evidenceQuote\":\"原文摘录\",\"confidence\":0.0~1.0}]}。",
    `4. 最多输出 ${MAX_PROPOSALS_PER_TURN} 条；content 不得编造原话未表达的信息。`,
  ].join("\n");

  const existingSummary =
    existingItems.length > 0
      ? existingItems
          .map((item) => `- [${item.category}/${item.key}] ${item.content}`)
          .join("\n")
      : "（暂无活跃画像）";

  const user = [
    "[当前已有活跃画像]",
    existingSummary,
    "",
    "[本轮用户发言]",
    userMessage.slice(0, 1200),
  ].join("\n");

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

function isDuplicateContent(existing: LearnerProfileItem | null, proposed: string): boolean {
  if (!existing || existing.status !== "active") return false;
  const a = existing.content.normalize("NFKC").replace(/\s+/gu, "").toLowerCase();
  const b = proposed.normalize("NFKC").replace(/\s+/gu, "").toLowerCase();
  return a === b;
}

export async function extractProfileCandidates(params: {
  db: Db;
  config: Pick<AppConfig, "memory"> | MemoryConfig;
  fastChat: LlmClient | null;
  sessionId: string;
  messageId: string | null;
  userMessage: string;
  logger?: Logger;
  signal?: AbortSignal;
}): Promise<ProfileExtractResult> {
  const startedAt = Date.now();
  const memoryConfig = "memory" in params.config ? params.config.memory : params.config;
  const logger = params.logger ?? noopLogger;

  if (!memoryConfig.profileExtractEnabled) {
    return {
      triggered: false,
      created: [],
      skippedReason: "disabled",
      durationMs: Date.now() - startedAt,
    };
  }
  if (!shouldExtractProfileFromMessage(params.userMessage)) {
    return {
      triggered: false,
      created: [],
      skippedReason: "rule_filtered",
      durationMs: Date.now() - startedAt,
    };
  }
  if (!params.fastChat) {
    return {
      triggered: false,
      created: [],
      skippedReason: "no_fast_chat",
      durationMs: Date.now() - startedAt,
    };
  }

  const existingActive = listProfileItems(params.db, { status: "active", limit: 30 });
  let candidates: z.infer<typeof llmProposalCandidateSchema>[] = [];
  try {
    const response = await params.fastChat.chat({
      messages: buildExtractMessages(params.userMessage, existingActive),
      temperature: 0.1,
      maxTokens: 600,
      ...(params.signal === undefined ? {} : { signal: params.signal }),
    });
    const parsed = llmProfileExtractPayloadSchema.safeParse(parseLlmJson(response.content));
    if (!parsed.success) {
      logger.warn(
        { sessionId: params.sessionId, issue: parsed.error.issues[0]?.message },
        "全局画像提取 JSON 校验失败，已跳过",
      );
      return {
        triggered: true,
        created: [],
        skippedReason: "invalid_json",
        durationMs: Date.now() - startedAt,
      };
    }
    candidates = parsed.data.candidates.slice(0, MAX_PROPOSALS_PER_TURN);
  } catch (error) {
    logger.warn(
      { sessionId: params.sessionId, error: errorMessage(error) },
      "全局画像后台提取失败，已静默跳过",
    );
    return {
      triggered: true,
      created: [],
      skippedReason: "llm_error",
      durationMs: Date.now() - startedAt,
    };
  }

  const created: LearnerProfileProposal[] = [];
  const minConfidence = memoryConfig.profileMinConfidence;

  for (const cand of candidates) {
    if (cand.confidence < minConfidence) continue;
    const category: ProfileCategory = cand.category;
    const key = slugifyProfileKey(cand.key);
    const content = cleanSingleLine(cand.content, MAX_CONTENT_CHARS);
    if (!content) continue;
    if (HYPOTHETICAL_OR_PROBLEM_PREFIX.test(content)) continue;
    if (MASTERY_POLLUTION_PATTERN.test(content)) continue;

    const existing = getProfileItemByCategoryKey(params.db, category, key);
    let action: ProfileProposalAction = cand.action;
    if (action === "create" && existing) {
      action = "update";
    }
    if (action === "update" && isDuplicateContent(existing, content)) {
      continue;
    }
    if (action === "archive" && (!existing || existing.status === "archived")) {
      continue;
    }

    const quoteRaw = cand.evidenceQuote?.trim() || params.userMessage.trim();
    const evidenceQuote = cleanSingleLine(quoteRaw, MAX_QUOTE_CHARS) || null;
    const rationale = cand.rationale ? cleanSingleLine(cand.rationale, 200) : null;

    const proposal = createProfileProposal(params.db, {
      action,
      targetItemId: existing?.id ?? null,
      category,
      key,
      proposedContent: content,
      rationale,
      evidenceQuote,
      confidence: cand.confidence,
      sourceSessionId: params.sessionId,
      sourceMessageId: params.messageId,
    });
    created.push(proposal);
  }

  return {
    triggered: true,
    created,
    durationMs: Date.now() - startedAt,
  };
}

/**
 * 独立串行后台队列（同 `SessionSummaryQueue` 模式，ADR-029）：
 * 主回答完成后异步检查预筛并抽取画像候选，绝不阻塞 SSE 输出。
 */
export class ProfileExtractQueue {
  private readonly pending: ProfileExtractTask[] = [];
  private running: Promise<void> | null = null;
  private stopped = false;
  private readonly logger: Logger;
  private readonly jsonl: JsonlLogger;

  constructor(
    private readonly options: {
      db: Db;
      config: AppConfig;
      fastChat: LlmClient | null;
      logger?: Logger;
      jsonl?: JsonlLogger;
    },
  ) {
    this.logger = options.logger ?? noopLogger;
    this.jsonl = options.jsonl ?? createNoopJsonlLogger();
  }

  maybeEnqueue(task: ProfileExtractTask): boolean {
    if (this.stopped) return false;
    if (!this.options.config.memory.profileExtractEnabled) return false;
    if (!shouldExtractProfileFromMessage(task.userMessage)) return false;
    this.pending.push(task);
    this.ensureRunning();
    return true;
  }

  whenIdle(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  stop(): void {
    this.stopped = true;
    this.pending.length = 0;
  }

  private ensureRunning(): void {
    if (this.running) return;
    this.running = this.drain().finally(() => {
      this.running = null;
    });
  }

  private async drain(): Promise<void> {
    while (this.pending.length > 0 && !this.stopped) {
      const task = this.pending.shift();
      if (!task) break;
      try {
        const result = await extractProfileCandidates({
          db: this.options.db,
          config: this.options.config,
          fastChat: this.options.fastChat,
          sessionId: task.sessionId,
          messageId: task.messageId,
          userMessage: task.userMessage,
          logger: this.logger,
        });
        this.jsonl.write("ingest", {
          kind: "profile_extract",
          sessionId: task.sessionId,
          triggered: result.triggered,
          createdCount: result.created.length,
          skippedReason: result.skippedReason ?? null,
          durationMs: result.durationMs,
        });
        if (result.created.length > 0) {
          task.onCreated?.(result.created);
        }
      } catch (error) {
        this.logger.warn(
          { sessionId: task.sessionId, error: errorMessage(error) },
          "全局画像提取队列任务失败",
        );
      }
    }
    if (this.pending.length > 0 && !this.stopped) return this.drain();
  }
}
