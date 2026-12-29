import { createHash } from "node:crypto";

import type { Citation } from "@study-agent/shared";

import type { CondenseFollowUpMode } from "../config/schema.js";
import type { LlmClient } from "../llm/types.js";
import type { EvidenceChunk } from "../retrieval/citation.js";
import {
  matchOutlineDocumentIds,
  normalizeIntentInput,
  type OutlineDocumentCandidate,
} from "./intent.js";

/** 单条 assistant 消息落库 `evidence_json` 的 chunkId 上限（ADR-018）。 */
export const MAX_STORED_EVIDENCE_CHUNKS = 60;

/** 追问长度阈值：有历史且当前问题不超过该字符数时触发检索查询补全（ADR-018）。 */
const CONDENSE_SHORT_LENGTH = 15;

/**
 * 追问指代词正则：覆盖 ADR-018 列举的中文指代词及常见英文回指代词（用于双语课件提问）。
 */
const FOLLOW_UP_REFERENCE_PATTERN =
  /(?:它|这个|那个|这些|那些|这种|那种|上面|上述|刚才|前者|后者|其)|\b(?:it|its|they|them|their|this|that|these|those|former|latter)\b/iu;

/**
 * 结构化条目回指正则（ADR-024 / I-25）：识别“第 X 部分/点/节/个/章/条/步/项”及英文 Part/Section X。
 */
const STRUCTURED_ZH_REF_PATTERN =
  /第\s*([0-9]{1,2}|[一二三四五六七八九十两]+)\s*(?:部分|点|节|个|章|条|步|块|项)/u;
const STRUCTURED_EN_NUM_REF_PATTERN =
  /\b(?:part|section|point|step|item|chapter)\s*(\d{1,2})\b/iu;
const STRUCTURED_EN_ORD_REF_PATTERN =
  /\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\s+(?:part|section|point|step|item|chapter)\b/iu;
const STRUCTURED_LAST_REF_PATTERN =
  /最后\s*一?\s*(?:部分|点|节|个|章|条|步|项)/u;

const EDGE_PUNCTUATION = /^[\s.,:;!?~…、。，．；：！？～·—–"'“”‘’()（）[\]【】《》<>-]+|[\s.,:;!?~…、。，．；：！？～·—–"'“”‘’()（）[\]【】《》<>-]+$/gu;

const CHINESE_NUMERAL_MAP: Readonly<Record<string, number>> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

const ENGLISH_ORDINAL_MAP: Readonly<Record<string, number>> = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
  seventh: 7,
  eighth: 8,
  ninth: 9,
  tenth: 10,
};

const ENGLISH_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "are",
  "was",
  "were",
  "have",
  "has",
  "into",
  "about",
  "which",
  "their",
  "when",
  "what",
  "how",
  "part",
  "section",
  "chapter",
  "lecture",
  "page",
  "pages",
  "pdf",
]);

export interface HistoryMessageLike {
  role: string;
  content: string;
  evidenceChunkIds?: readonly string[] | null;
}

export interface AssistantSectionReference {
  ordinal: number;
  heading: string;
  englishTerms: string[];
  referencedDocTitle?: string;
}

export interface CondenseFollowUpResult {
  query: string;
  condensed: boolean;
  queryHash: string;
  fallbackToRule?: boolean;
  /** 若识别出结构化回指并唯一定位到目标文档（ADR-024 / I-25），供检索层聚焦。 */
  targetDocumentIds?: string[];
  /** 匹配到的上一轮助手小节标题（供调试与测试核验）。 */
  matchedSectionTitle?: string;
}

function parseSimpleOrdinal(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (/^\d{1,2}$/u.test(trimmed)) {
    const num = Number.parseInt(trimmed, 10);
    return num > 0 ? num : null;
  }
  const en = ENGLISH_ORDINAL_MAP[trimmed];
  if (en !== undefined) return en;
  if (trimmed === "十") return 10;
  if (trimmed.includes("十")) {
    const [tensRaw, onesRaw] = trimmed.split("十");
    const tens = tensRaw ? (CHINESE_NUMERAL_MAP[tensRaw] ?? 0) : 1;
    const ones = onesRaw ? (CHINESE_NUMERAL_MAP[onesRaw] ?? 0) : 0;
    const value = tens * 10 + ones;
    return value > 0 ? value : null;
  }
  return CHINESE_NUMERAL_MAP[trimmed] ?? null;
}

/** 识别用户追问中的结构化序号回指（如“第一部分”“第 2 点”“Part 3”“最后一部分” → 正整数或 -1 表示最后一项）。 */
export function parseStructuredItemOrdinal(message: string): number | null {
  if (STRUCTURED_LAST_REF_PATTERN.test(message)) return -1;
  const zh = message.match(STRUCTURED_ZH_REF_PATTERN);
  if (zh?.[1]) return parseSimpleOrdinal(zh[1]);
  const enNum = message.match(STRUCTURED_EN_NUM_REF_PATTERN);
  if (enNum?.[1]) return parseSimpleOrdinal(enNum[1]);
  const enOrd = message.match(STRUCTURED_EN_ORD_REF_PATTERN);
  if (enOrd?.[1]) return parseSimpleOrdinal(enOrd[1]);
  return null;
}

interface ParsedAssistantSection {
  ordinal: number;
  priority: number;
  heading: string;
  bodyText: string;
}

function cleanMarkdownHeading(raw: string): string {
  return raw
    .replace(/\*\*|__|`/gu, "")
    .replace(/^[\s:：、.．)\]-]+/u, "")
    .replace(/\s+/gu, " ")
    .trim();
}

function extractEnglishTerms(text: string): string[] {
  const matches = text.match(/[A-Za-z][A-Za-z0-9_+/#-]{1,}(?:\s+[A-Za-z][A-Za-z0-9_+/#-]{1,}){0,2}/gu) ?? [];
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,:;!?]+$/u, "").trim();
    if (cleaned.length < 2) continue;
    const lower = cleaned.toLowerCase();
    if (ENGLISH_STOPWORDS.has(lower)) continue;
    if (/^p\.?\d+$/iu.test(lower)) continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    terms.push(cleaned);
    if (terms.length >= 6) break;
  }
  return terms;
}

function extractMentionedDocumentTitles(text: string): string[] {
  const titles: string[] = [];
  const seen = new Set<string>();
  const push = (title: string): void => {
    const cleaned = title.trim();
    if (cleaned.length < 2 || seen.has(cleaned)) return;
    seen.add(cleaned);
    titles.push(cleaned);
  };
  for (const match of text.matchAll(/《([^《》\n]{2,100})》/gu)) {
    if (match[1]) push(match[1]);
  }
  for (const match of text.matchAll(/([A-Za-z0-9_\u3400-\u9fff-]{2,80}\.(?:pdf|md|markdown|txt))/giu)) {
    if (match[1]) push(match[1]);
  }
  return titles;
}

function parseAssistantOutlineSections(assistantText: string): ParsedAssistantSection[] {
  const lines = assistantText.split(/\r?\n/u);
  const sections: ParsedAssistantSection[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? "";
    const leadingSpaces = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;

    // 剥离行首 Markdown 标题与列表符号，保留层级权重
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/u);
    const isHeading = headingMatch !== null;
    const body = (headingMatch ? headingMatch[2]! : trimmed)
      .replace(/^[-*•]\s+/u, "")
      .replace(/^\*{1,2}/u, "")
      .trim();

    let ordinal: number | null = null;
    let rest = "";
    let priority = 1;

    const explicitPart = body.match(
      /^第\s*([0-9]{1,2}|[一二三四五六七八九十两]+)\s*(?:部分|章|节|点|条|个|步|块|项)[\s:：、.．)\]*-]*(.*)$/u,
    );
    const enPart = !explicitPart
      ? body.match(/^(?:part|section|chapter|step)\s*(\d{1,2})[\s:：.．)\]*-]*(.*)$/iu)
      : null;
    const zhEnum =
      !explicitPart && !enPart
        ? body.match(/^(?:[（(]([一二三四五六七八九十]+)[）)]|([一二三四五六七八九十]+)\s*[、.．:：])\s*(.*)$/u)
        : null;
    const numEnum =
      !explicitPart && !enPart && !zhEnum
        ? body.match(/^(?:[（(](\d{1,2})[）)]|(\d{1,2})\s*[.、．):：])\s*(.+)$/u)
        : null;

    if (explicitPart?.[1]) {
      ordinal = parseSimpleOrdinal(explicitPart[1]);
      rest = explicitPart[2] ?? "";
      priority = isHeading ? 5 : 4;
    } else if (enPart?.[1]) {
      ordinal = parseSimpleOrdinal(enPart[1]);
      rest = enPart[2] ?? "";
      priority = isHeading ? 5 : 4;
    } else if (zhEnum) {
      const token = zhEnum[1] ?? zhEnum[2] ?? "";
      ordinal = parseSimpleOrdinal(token);
      rest = zhEnum[3] ?? "";
      priority = isHeading ? 4 : leadingSpaces === 0 ? 3 : 1;
    } else if (numEnum) {
      const token = numEnum[1] ?? numEnum[2] ?? "";
      ordinal = parseSimpleOrdinal(token);
      rest = numEnum[3] ?? "";
      const isBold = /^\*\*/u.test(trimmed.replace(/^[-*•]\s+/u, ""));
      priority = isHeading ? 4 : leadingSpaces === 0 ? (isBold ? 3 : 2) : 1;
    }

    if (ordinal === null || ordinal <= 0) continue;
    const heading = cleanMarkdownHeading(rest);
    if (heading.length === 0) continue;

    // 收集该小节紧随其后的最多 3 行预览，用于提取关键英文术语与文档名
    const bodyLines: string[] = [heading];
    for (let j = i + 1; j < Math.min(lines.length, i + 4); j += 1) {
      const nextTrimmed = (lines[j] ?? "").trim();
      if (nextTrimmed.length === 0) continue;
      if (/^(?:#{1,6}\s+|第\s*[0-9一二三四五六七八九十两]+\s*(?:部分|章|节)|[一二三四五六七八九十]+\s*[、.．:：])/u.test(nextTrimmed)) {
        break;
      }
      bodyLines.push(cleanMarkdownHeading(nextTrimmed));
    }

    sections.push({
      ordinal,
      priority,
      heading: heading.slice(0, 100),
      bodyText: bodyLines.join(" ").slice(0, 260),
    });
  }

  return sections;
}

/**
 * 从上一条 `assistant` 回复中解析用户回指的结构化条目（ADR-024 / I-25）：
 * 优先选择最高层级/主标题风格中序号匹配的条目，提取小节标题、英文关键词与关联文档名。
 */
export function extractAssistantOutlineReference(
  assistantText: string,
  message: string,
): AssistantSectionReference | null {
  const targetOrdinal = parseStructuredItemOrdinal(message);
  if (targetOrdinal === null) return null;

  const sections = parseAssistantOutlineSections(assistantText);
  if (sections.length === 0) return null;

  const maxPriority = Math.max(...sections.map((item) => item.priority));
  const primarySections = sections.filter((item) => item.priority === maxPriority);
  const effectiveList = primarySections.length >= 2 ? primarySections : sections;

  const matched =
    targetOrdinal === -1
      ? effectiveList.at(-1)
      : effectiveList.find((item) => item.ordinal === targetOrdinal) ??
        sections.find((item) => item.ordinal === targetOrdinal);

  if (!matched) return null;

  const sectionDocs = extractMentionedDocumentTitles(matched.bodyText);
  const allDocs = extractMentionedDocumentTitles(assistantText);
  const referencedDocTitle =
    sectionDocs.length === 1
      ? sectionDocs[0]
      : allDocs.length === 1
        ? allDocs[0]
        : undefined;

  return {
    ordinal: matched.ordinal,
    heading: matched.heading,
    englishTerms: extractEnglishTerms(matched.bodyText),
    ...(referencedDocTitle !== undefined ? { referencedDocTitle } : {}),
  };
}

/**
 * 为 `llm` 追问改写模式提取上一轮 `assistant` 回复的完整标题骨架（ADR-024 / I-25），
 * 避免硬截断 300 字导致长概览后半部分（如第四、五部分）丢失。
 */
export function summarizeAssistantForCondense(content: string): string {
  const trimmed = content.trim();
  if (trimmed.length <= 400) return trimmed;

  const sections = parseAssistantOutlineSections(trimmed);
  if (sections.length === 0) {
    return trimmed.slice(0, 600);
  }
  const introLine = trimmed
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith("#"));
  const outlineLines = sections
    .slice(0, 20)
    .map((sec) => `${sec.ordinal}. ${sec.heading}`);
  const parts = [
    ...(introLine ? [introLine.slice(0, 160)] : []),
    ...outlineLines,
  ];
  return parts.join("\n").slice(0, 1_200);
}

/** 隐私安全的查询哈希：用于 answer.jsonl / retrieval.jsonl，不落明文 query。 */
export function hashQueryText(text: string): string {
  return createHash("sha256").update(text.trim()).digest("hex").slice(0, 16);
}

/**
 * 构造持久化写入 `messages.evidence_json` 的 chunkId 列表（ADR-018）：
 * 引用过的 chunk 优先，其次按本轮校验池顺序去重追加，上限 60 条。
 */
export function buildStoredEvidenceIds(
  citations: readonly Citation[],
  turnHits: readonly EvidenceChunk[],
  limit = MAX_STORED_EVIDENCE_CHUNKS,
): string[] {
  const max = Math.max(0, Math.floor(limit));
  if (max === 0) return [];
  const ordered: string[] = [];
  const seen = new Set<string>();
  const push = (chunkId: string): void => {
    if (ordered.length >= max) return;
    if (!chunkId || seen.has(chunkId)) return;
    seen.add(chunkId);
    ordered.push(chunkId);
  };
  for (const citation of citations) {
    push(citation.chunkId);
  }
  for (const hit of turnHits) {
    push(hit.chunkId);
  }
  return ordered;
}

/** 取会话历史中最近一条 assistant 消息持久化的 evidence chunkId 列表。 */
export function findLastAssistantEvidenceIds(
  history: readonly HistoryMessageLike[],
): string[] {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index];
    if (!message || message.role !== "assistant") continue;
    const ids = message.evidenceChunkIds;
    return ids && ids.length > 0 ? [...ids] : [];
  }
  return [];
}

/** 取会话历史中最近一条 assistant 消息正文（用于结构化回指补全，ADR-024）。 */
export function findLastAssistantMessage(
  history: readonly HistoryMessageLike[],
): string | null {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index];
    if (!message || message.role !== "assistant") continue;
    const trimmed = message.content.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return null;
}

/** 取会话历史中最近一条 user 消息文本（用于规则补全查询）。 */
export function findLastUserQuestion(
  history: readonly HistoryMessageLike[],
): string | null {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index];
    if (!message || message.role !== "user") continue;
    const trimmed = message.content.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return null;
}

/** 判断当前 retrieve 问题是否含指代词、结构化条目回指或过短（≤15 字），需要结合上文补全检索 query。 */
export function needsFollowUpCondense(message: string): boolean {
  const normalized = normalizeIntentInput(message).replace(EDGE_PUNCTUATION, "").trim();
  if (normalized.length === 0) return false;
  if (normalized.length <= CONDENSE_SHORT_LENGTH) return true;
  if (parseStructuredItemOrdinal(message) !== null) return true;
  return FOLLOW_UP_REFERENCE_PATTERN.test(normalized);
}

function resolveTargetDocumentIds(
  ref: AssistantSectionReference | null,
  previousUser: string | null,
  documents: readonly OutlineDocumentCandidate[] | undefined,
): string[] | undefined {
  if (!ref || !documents || documents.length <= 1) return undefined;
  if (ref.referencedDocTitle) {
    const matched = matchOutlineDocumentIds(ref.referencedDocTitle, documents);
    if (matched.length > 0 && matched.length < documents.length) {
      return matched;
    }
  }
  if (previousUser) {
    const matchedPrev = matchOutlineDocumentIds(previousUser, documents);
    if (matchedPrev.length > 0 && matchedPrev.length < documents.length) {
      return matchedPrev;
    }
  }
  return undefined;
}

/**
 * 多轮 retrieve 追问的检索查询补全（ADR-018 / ADR-024）：
 * - `off`：关闭，原样返回；
 * - `rule`（默认）：若命中“第 X 部分/点/节/个/章”等结构化回指，从上一条 `assistant` 回复提取对应小节标题、英文术语与文档名拼入检索 query；否则沿用 `当前问题（上一条用户问题）`；
 * - `llm`：传入上一轮助手完整标题骨架并调用 chatClient 改写，失败或空输出自动回退 `rule`。
 */
export async function condenseFollowUpQuery(params: {
  message: string;
  history: readonly HistoryMessageLike[];
  mode: CondenseFollowUpMode;
  chatClient?: LlmClient;
  documents?: readonly OutlineDocumentCandidate[];
  signal?: AbortSignal;
}): Promise<CondenseFollowUpResult> {
  const raw = params.message.trim();
  if (params.mode === "off" || params.history.length === 0) {
    return { query: raw, condensed: false, queryHash: hashQueryText(raw) };
  }
  const previousUser = findLastUserQuestion(params.history);
  const previousAssistant = findLastAssistantMessage(params.history);
  if ((!previousUser && !previousAssistant) || !needsFollowUpCondense(raw)) {
    return { query: raw, condensed: false, queryHash: hashQueryText(raw) };
  }

  const assistantRef = previousAssistant
    ? extractAssistantOutlineReference(previousAssistant, raw)
    : null;
  const targetDocumentIds = resolveTargetDocumentIds(
    assistantRef,
    previousUser,
    params.documents,
  );

  let ruleQuery: string;
  if (assistantRef) {
    const parts: string[] = [raw, assistantRef.heading];
    const extraTerms = assistantRef.englishTerms.filter(
      (term) => !assistantRef.heading.toLowerCase().includes(term.toLowerCase()),
    );
    if (extraTerms.length > 0) {
      parts.push(extraTerms.join(" "));
    }
    if (assistantRef.referencedDocTitle) {
      parts.push(assistantRef.referencedDocTitle);
    } else if (previousUser) {
      parts.push(`（${previousUser.replace(/\s+/gu, " ").slice(0, 120).trim()}）`);
    }
    ruleQuery = parts.join(" ").replace(/\s+/gu, " ").slice(0, 300).trim();
  } else if (previousUser) {
    const prevCompact = previousUser.replace(/\s+/gu, " ").slice(0, 300).trim();
    // 当前问题置前、上一轮问题作上下文背景附后，避免重排器把上一轮主题排在当前追问之前。
    ruleQuery = `${raw}（${prevCompact}）`.trim();
  } else {
    return { query: raw, condensed: false, queryHash: hashQueryText(raw) };
  }

  const extraMeta = {
    ...(targetDocumentIds !== undefined ? { targetDocumentIds } : {}),
    ...(assistantRef !== null ? { matchedSectionTitle: assistantRef.heading } : {}),
  };

  if (params.mode === "rule" || !params.chatClient) {
    return {
      query: ruleQuery,
      condensed: true,
      queryHash: hashQueryText(ruleQuery),
      ...extraMeta,
    };
  }

  try {
    const recentHistory = params.history
      .slice(-4)
      .filter((item) => item.role === "user" || item.role === "assistant")
      .map((item) => {
        const label = item.role === "user" ? "用户" : "助手";
        const body =
          item.role === "assistant"
            ? summarizeAssistantForCondense(item.content)
            : item.content.slice(0, 300);
        return `${label}：${body}`;
      })
      .join("\n");
    const response = await params.chatClient.chat({
      messages: [
        {
          role: "system",
          content:
            "你是课程检索查询改写助手。结合对话上下文（尤其是助手列出的大纲标题、英文术语与课件文档名），将用户的最新追问改写为一条包含完整指代对象的独立检索问题。保留关键英文专业术语与文档名，只输出改写后的一行问题，不要解释、不要加引号。",
        },
        {
          role: "user",
          content: `近期对话：\n${recentHistory}\n\n最新追问：${raw}\n\n独立检索问题：`,
        },
      ],
      temperature: 0,
      maxTokens: 120,
      ...(params.signal === undefined ? {} : { signal: params.signal }),
    });
    const rewritten = response.content.replace(/\s+/gu, " ").trim();
    if (rewritten.length > 0 && rewritten.length <= 300) {
      return {
        query: rewritten,
        condensed: true,
        queryHash: hashQueryText(rewritten),
        ...extraMeta,
      };
    }
  } catch {
    // LLM 改写失败时按 ADR-018 静默回退 rule 模式，不阻塞检索。
  }

  return {
    query: ruleQuery,
    condensed: true,
    queryHash: hashQueryText(ruleQuery),
    fallbackToRule: true,
    ...extraMeta,
  };
}
