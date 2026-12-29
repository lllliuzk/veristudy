import type { LlmClient } from "../llm/types.js";
import type { Logger } from "../utils/logger.js";
import { errorMessage, noopLogger } from "../utils/logger.js";

const REWRITE_SYSTEM_PROMPT = [
  "你是检索查询改写器。",
  "把用户问题改写成 2-3 个语义等价、适合课程资料检索的短查询。",
  "若问题涉及英文专业术语，请保留或补充对应英文术语。",
  "只输出 JSON 字符串数组，例如 [\"查询一\",\"查询二\"]。",
  "不要回答用户问题，不要添加解释。",
].join("\n");

const CROSS_LINGUAL_REWRITE_PROMPT = [
  "你是课程双语检索查询扩展器。",
  "根据用户的中文问题，生成 1-2 条包含精确英文专业术语或核心关键词的短检索查询（适配英文课件与 BM25/向量检索）。",
  "每条尽量精炼（3-10 个词），保留已有英文缩写或章号。",
  "只输出 JSON 字符串数组，例如 [\"write amplification LSM-tree compaction\",\"LSM-tree storage engine\"]。",
  "不要回答用户问题，不要添加任何解释。",
].join("\n");

function parseVariants(raw: string, maxVariants: number): string[] {
  const trimmed = raw.trim();
  const start = trimmed.indexOf("[");
  const end = trimmed.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const variants: string[] = [];
  for (const value of parsed) {
    if (typeof value !== "string") continue;
    const query = value.trim();
    if (query.length === 0 || query.length > 200) continue;
    if (!variants.includes(query)) variants.push(query);
    if (variants.length >= maxVariants) break;
  }
  return variants;
}

export interface RewriteQueryOptions {
  logger?: Logger;
  signal?: AbortSignal;
  /** 跨语种扩展模式（ADR-024 / I-36）：中文问英文课件时生成 1-2 条英文专业术语短查询。 */
  crossLingual?: boolean;
  maxVariants?: number;
  maxTokens?: number;
}

/**
 * 查询改写与按需跨语种术语扩展（ADR-024 / I-36）；
 * 失败时静默退回原查询，不允许改写拖垮整个检索链路。
 */
export async function rewriteQuery(
  client: LlmClient,
  query: string,
  options: RewriteQueryOptions = {},
): Promise<{ variants: string[]; warning: string | null }> {
  const logger = options.logger ?? noopLogger;
  const crossLingual = options.crossLingual === true;
  const maxVariants = options.maxVariants ?? (crossLingual ? 2 : 3);
  const maxTokens = options.maxTokens ?? (crossLingual ? 96 : 300);
  try {
    const response = await client.chat({
      messages: [
        {
          role: "system",
          content: crossLingual ? CROSS_LINGUAL_REWRITE_PROMPT : REWRITE_SYSTEM_PROMPT,
        },
        { role: "user", content: query },
      ],
      temperature: 0,
      maxTokens,
      signal: options.signal,
    });
    const variants = parseVariants(response.content, maxVariants);
    if (variants.length === 0) {
      return { variants: [], warning: "查询改写未返回可用变体，已使用原查询。" };
    }
    return { variants, warning: null };
  } catch (error) {
    const detail = errorMessage(error).slice(0, 200);
    logger.warn({ error: detail }, "查询改写失败，使用原查询");
    return { variants: [], warning: "查询改写失败，已使用原查询。" };
  }
}
