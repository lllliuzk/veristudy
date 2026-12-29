/**
 * 聊天意图规则分类器（I-04 / D-8）。
 *
 * 纯函数：不调用模型、不读配置、不访问 SQLite 或文件系统。
 * 只决定“这一轮要不要检索、走大纲还是混合检索”，不决定检索范围与结果质量。
 * 判定优先级固定为 direct → outline → retrieve（见 docs/ISSUES.md 的 I-04）。
 */

import type { ChatMode, ChatModelRole } from "@study-agent/shared";

export const chatIntents = ["direct", "outline", "retrieve"] as const;
export type ChatIntent = (typeof chatIntents)[number];

export interface IntentDecision {
  intent: ChatIntent;
  /** 判定依据，短标签，用于日志（不要放用户原文） */
  reason: string;
}

export interface ClassifyIntentOptions {
  /** 当前课程内可用文档的标题列表（纯数据入参，不查库，ADR-013）。 */
  documentTitles?: readonly string[];
  /** 交互模式（Stage 4 / ADR-020）：`solve` 与 `coach` 强制走 `retrieve` 档，不被判为 `direct` / `outline`。 */
  mode?: ChatMode;
}

export interface OutlineDocumentCandidate {
  documentId: string;
  title: string;
}

/** direct 档内部的固定原因标签，便于日志聚合与测试断言。 */
type DirectReason =
  | "greeting"
  | "thanks"
  | "ack"
  | "farewell"
  | "clarification"
  | "continue"
  | "follow_up";

/**
 * 客套短句的长度上限（归一化后的字符数）。
 * 超过上限的一律不判 direct：即使整句由“你好”“谢谢”反复堆叠而成，
 * 也按普通消息走检索，避免长文本被客套词带偏。调参入口。
 */
const DIRECT_COURTESY_MAX_LENGTH = 30;

/**
 * 纯追问的长度上限（字符数，按归一化并去掉首尾标点后的句子计）。
 * “那它呢”这类追问只在短句中成立；长句里出现同样的字样通常是在指代
 * 新内容，需要进入检索。调参入口。
 */
const FOLLOW_UP_MAX_LENGTH = 12;

/**
 * 判定时需要忽略的标点 / 空白字符集合。
 * 覆盖中英文常见标点；NFKC 之后全角问号、逗号等已转成半角，
 * 这里额外保留中文句号、顿号、省略号等不会被 NFKC 折叠的字符。
 */
const PUNCTUATION_CLASS = String.raw`\s.,:;!?~…、。，．；：！？～·—–"'“”‘’()（）\[\]【】《》<>-`;

/** 去掉整句首尾标点 / 空白，避免“为什么？”“那它呢！”因标点漏判。 */
const EDGE_PUNCTUATION_PATTERN = new RegExp(
  `^[${PUNCTUATION_CLASS}]+|[${PUNCTUATION_CLASS}]+$`,
  "gu",
);

/** 判断客套短句时连内部标点 / 空白一起忽略（例如“好的，谢谢！”）。 */
const ALL_PUNCTUATION_PATTERN = new RegExp(`[${PUNCTUATION_CLASS}]`, "gu");

/**
 * 归一化输入：NFKC（全角转半角、兼容字符折叠）→ 小写 → 压缩空白。
 * 导出供测试 / 日志侧复用；不产生任何副作用。
 */
export function normalizeIntentInput(message: string): string {
  return message
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
}

interface CourtesyCategory {
  reason: DirectReason;
  phrases: readonly string[];
}

/**
 * 客套短句表（表驱动）。
 *
 * 判定要求“去掉标点空白后的整句”由这些短语组成（可带少量语气词、可叠用），
 * 因此“你好，请问梯度下降是什么”不会因为开头有“你好”而被判 direct。
 * 各分类按数组顺序参与原因归因（thanks → greeting → farewell → ack），
 * 这样“好的，谢谢”一类混合句的 reason 也能稳定复现。
 */
const COURTESY_CATEGORIES: readonly CourtesyCategory[] = [
  {
    reason: "thanks",
    phrases: [
      "谢谢你",
      "谢谢您",
      "谢谢大家",
      "感谢你",
      "感谢您",
      "感谢",
      "谢谢",
      "多谢",
      "辛苦了",
      "麻烦你了",
      "麻烦您了",
      "thankyouverymuch",
      "thankyousomuch",
      "thanksalot",
      "thankyou",
      "thanks",
      "thx",
      "appreciateit",
      "appreciate",
    ],
  },
  {
    reason: "greeting",
    phrases: [
      "你们好",
      "大家好",
      "早上好",
      "上午好",
      "中午好",
      "下午好",
      "晚上好",
      "hellothere",
      "hithere",
      "heythere",
      "howareyoudoing",
      "howareyou",
      "goodmorning",
      "goodafternoon",
      "goodevening",
      "goodnight",
      "你好",
      "您好",
      "嗨",
      "哈喽",
      "哈啰",
      "嘿",
      "早安",
      "晚安",
      "在吗",
      "在不在",
      "hello",
      "hi",
      "hey",
      "morning",
      "evening",
    ],
  },
  {
    reason: "farewell",
    phrases: [
      "seeyoulater",
      "goodbye",
      "seeyou",
      "seeya",
      "再见",
      "拜拜",
      "回见",
      "bye",
      "later",
    ],
  },
  {
    reason: "ack",
    phrases: [
      "明白了",
      "知道了",
      "没问题",
      "soundsgood",
      "alright",
      "allright",
      "好的",
      "好滴",
      "收到",
      "明白",
      "知道",
      "懂了",
      "了解",
      "可以",
      "是的",
      "没错",
      "嗯嗯",
      "嗯呐",
      "嗯",
      "好",
      "行",
      "对",
      "okay",
      "ok",
      "gotit",
      "isee",
      "great",
      "nice",
      "cool",
      "perfect",
      "sure",
      "yes",
      "yeah",
      "yep",
    ],
  },
];

/** 客套短语允许带的语气词后缀（“谢谢啦”“你好呀”）。 */
const COURTESY_PARTICLE_PATTERN =
  "(?:呀|啊|哇|啦|哦|喔|哈|呢|吧|嘛|哟|噢|欸|诶)";

/** 展平后的客套短语，参与“整句由客套构成”的匹配。 */
const COURTESY_PHRASES = COURTESY_CATEGORIES.flatMap(
  (category) => category.phrases,
);

/**
 * 整句客套匹配：短语可叠用（“好的，谢谢”），每个短语后可带语气词。
 * 只对不超过 DIRECT_COURTESY_MAX_LENGTH 的句子调用，避免长句上的回溯。
 */
const COURTESY_PATTERN = new RegExp(
  `^(?:(?:${COURTESY_PHRASES.join("|")})${COURTESY_PARTICLE_PATTERN}*)+$`,
  "u",
);

/**
 * 澄清 / 能力询问正则表。
 * 尽量用整句或强特征匹配，避免把普通事实问题（“梯度下降是什么”）
 * 误判成澄清。
 */
const CLARIFICATION_PATTERNS: readonly RegExp[] = [
  // “你能再说清楚一点吗 / 说得具体些”：整句只是要求解释上一轮。
  /^(?:(?:请|你|您|能不能|可以|能|再)\s*)*(?:说|讲|解释)(?:得|的)?(?:更)?(?:清楚|明白|具体|详细)(?:一?点|一些)?(?:吗|呢|吧)?$/u,
  // “再说一遍 / 解释一下”：要求重复或补充，不引入新实体。
  /^(?:(?:请|你|您|能不能|可以|能|再)\s*)*(?:说|讲|解释)(?:一?遍|一下)(?:吗|呢|吧)?$/u,
  // “你能详细说说吗 / 请展开讲讲”：必须带请求前缀，避免抢走纯追问“展开讲讲”。
  /^(?:(?:请|你|您|能不能|可以|能|再)\s*)+(?:详细|具体|展开)(?:说说|讲讲|讲一下|说一下|解释一下|说明一下)(?:吗|呢|吧)?$/u,
  // “你是什么意思 / 你这是什么意思”：针对上一轮的澄清。
  /(?:你|您)(?:说的|讲的|这句话|刚才(?:那句|的话))?(?:这|那)?(?:是)?(?:什么|啥)意思/u,
  // 单独一句“什么意思 / 啥意思”。
  /^(?:这|那)?(?:是|到底)?(?:什么|啥)意思(?:啊|呢)?$/u,
  // 能力询问：“你能做什么 / 你可以帮我做什么”。
  /(?:你|您)(?:都|到底|究竟)?(?:能|会|可以)(?:做|干|帮(?:我)?(?:做)?)(?:些|点)?(?:什么|啥)/u,
  // 身份询问：“你是谁 / 你叫什么名字”。
  /^(?:你|您)(?:到底|究竟)?(?:是谁|是什么|叫(?:什么|啥)(?:名字)?)$/u,
  // 能力询问的简写：“你会什么 / 能做什么”。
  /^(?:你|您|都|到底)?(?:能|会|可以)(?:些|点)?(?:什么|啥)(?:呢|啊)?$/u,
  // “怎么用 / 如何使用”：短句且没有具体对象时按能力询问处理。
  /^(?:你|您|这个|它)?(?:该)?(?:怎么|如何)(?:用|使用|操作)(?:呢|啊)?$/u,
  // “没听懂 / 不明白”：请求复述，不是新的检索问题。
  /^(?:我)?(?:还是|有点)?(?:没|不)(?:有)?(?:听)?(?:懂|明白|理解)(?:你(?:的)?意思)?(?:啊|呢)?$/u,
  // 英文澄清 / 能力询问（只匹配整句，避免普通疑问句被误分流）。
  /^(?:what do you mean(?: by (?:that|it))?|what does (?:that|it) mean)$/u,
  /^(?:who are you|what are you|what can you do|what are you able to do)$/u,
  /^how (?:do|can|should) i (?:use|operate) (?:you|this|it)$/u,
  /^(?:can|could|would) you (?:please )?(?:clarify|explain|rephrase)(?: (?:that|it|this))?(?: again| more clearly| in more detail| a bit more)?$/u,
  /^(?:i (?:don'?t|do not) (?:understand|get it)|i didn'?t (?:understand|get) (?:that|it)|(?:that|it) (?:doesn'?t|does not) make sense)$/u,
];

/**
 * 续写短句正则表（ADR-018 / ADR-016 第 5 条）：
 * “继续 / 接着说 / 继续写 / 往下讲 / continue” 等明确要求续写上一轮内容的短句，
 * 归入 `direct/continue`，沿用上一轮证据池而不重新检索。
 */
const CONTINUE_PATTERNS: readonly RegExp[] = [
  /^(?:请)?(?:继续(?:说|讲|写)?|接着(?:说|讲|写)?|往下(?:说|讲|写)?|说下去|讲下去|写下去)(?:吧|呢)?$/u,
  /^(?:please\s+)?(?:continue|go on|keep going|carry on)(?:\s+(?:please|writing|explaining))?$/u,
];

/**
 * 纯追问正则表：整句就是追问（可带“那/然后”等衔接词），
 * 且只有句子长度不超过 FOLLOW_UP_MAX_LENGTH 时才生效。
 */
const FOLLOW_UP_PATTERNS: readonly RegExp[] = [
  // “那它呢 / 这个呢”：指代上一轮的追问。
  /^(?:那|那么)?(?:它|这个|那个|这些|那些)(?:呢|啊|怎么样|怎么办)?$/u,
  // “然后呢 / 接下来呢”。
  /^(?:然后|接下来|之后|下面)(?:呢|怎么办|怎么样|干嘛)?$/u,
  // “还有呢 / 还有别的吗”。
  /^(?:还|另外)(?:有|是)?(?:呢|吗|什么|别的|其他的|其他)?$/u,
  // “为什么 / 为啥”。
  /^(?:为什么|为啥|为何)(?:呢|啊)?$/u,
  // “举个例子 / 给我举个例子”。
  /^(?:能|可以|你|您)?(?:给)?(?:我)?(?:举|说|来)?(?:个|一个)?例子(?:吗|呢|吧)?$/u,
  // “再说说 / 详细说说”。
  /^(?:再|多|详细)(?:说|讲)(?:说|讲)?(?:吧|呢)?$/u,
  // “展开讲讲 / 详细讲一下 / 具体说说”。
  /^(?:展开|详细|具体)(?:讲讲|说说|讲一下|说一下|解释一下)?(?:吧|呢)?$/u,
  // “具体点 / 再具体一点”。
  /^(?:再|说得|说|讲得|讲)?(?:具体|详细)(?:一?点|一些|点|些)?(?:吧|呢)?$/u,
  // 英文的简短追问。
  /^(?:why|why so|how so)$/u,
  /^(?:for example|example|e\.g\.)$/u,
  /^(?:more|tell me more|elaborate|expand|go deeper)$/u,
  /^(?:then what|what else|anything else|and then)$/u,
];

/**
 * outline 的第一条件：概述类动词 / 名词（ADR-009 / ADR-024）。
 * 命中只是必要条件，还必须同时命中下面的范围名词或课程文档标题。
 */
const OUTLINE_OVERVIEW_PATTERN =
  /\b(?:overview|summary|summarize|outline|table of contents|key points|main points)\b|讲了什么|讲什么|讲的是什么|讲了哪些|讲哪些|有哪些内容|包含哪些|涵盖哪些|涵盖了什么|主要讲|概述|总结|大纲|目录|重点|主要内容|内容概要|梳理|框架|介绍了什么|都包括什么/u;

/**
 * outline 的第二条件：范围名词或文档 / 章号标识。
 * 覆盖“这门课 / 第二章 / 08节 / 8章 / 01Introduction / Lec 08 / Section 3”等写法；
 * 对省略“第”字的数字章号限定量词为 `[章节讲篇课]` 且排除“节点/字节”等普通名词（ADR-013）。
 */
const OUTLINE_SCOPE_PATTERN =
  /这门课|这门课程|本课程|整门课|课程|课件|讲义|资料|文档|章节|这一章|这一讲|这一节|整章|全书|全部|每(?:个|一)?章节|(?<![0-9a-z图例表题式步页行])(?:第\s*)?[0-9一二三四五六七八九十百零〇两]+\s*(?:[章节篇课](?!点|省|能|流|奏|约)|讲(?!了|的是|什么))|\b\d{2,3}\s?[a-z][a-z0-9_-]*|\b(?:chapter|ch|lecture|lec|section|sec|unit|lesson|week|part)\s*\.?\s*[0-9ivxlcdm]+\b|\b(?:this|the)\s+(?:course|chapter|document|lecture|section|handout|slides|notes|syllabus)\b/u;

/** 明确询问整门课全局范围的词：未出现具体章号时不自动缩窄到单份文档。 */
const GLOBAL_OUTLINE_SCOPE_PATTERN =
  /这门课|这门课程|本课程|整门课|全书|全部课件|所有课件|全部文档|所有文档|每(?:个|一)?章节|全部章节|这套[^\s]{0,8}课件|\b(?:this|the|entire|whole)\s+course\b/u;

const GENERIC_DOC_STEMS = new Set([
  "课件",
  "讲义",
  "笔记",
  "课程",
  "文档",
  "资料",
  "章节",
  "大纲",
  "总结",
  "概述",
  "course",
  "lecture",
  "lectures",
  "chapter",
  "chapters",
  "section",
  "slides",
  "notes",
  "document",
  "handout",
  "syllabus",
]);

const CHINESE_DIGITS: Readonly<Record<string, number>> = {
  零: 0,
  〇: 0,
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

function parseChapterNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (/^\d+$/u.test(trimmed)) {
    const value = Number.parseInt(trimmed, 10);
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  let total = 0;
  let current = 0;
  let seen = false;
  for (const char of trimmed) {
    if (char === "百") {
      seen = true;
      total += (current === 0 ? 1 : current) * 100;
      current = 0;
    } else if (char === "十") {
      seen = true;
      total += (current === 0 ? 1 : current) * 10;
      current = 0;
    } else {
      const digit = CHINESE_DIGITS[char];
      if (digit === undefined) return null;
      seen = true;
      current = digit;
    }
  }
  const value = total + current;
  return seen && value > 0 ? value : null;
}

function extractQualifiedNumbers(sentence: string, allowLeadingZeroToken: boolean): Set<number> {
  const numbers = new Set<number>();
  const zhPattern =
    /(?<![0-9a-z图例表题式步页行])(?:第\s*)?([0-9]{1,3}|[一二三四五六七八九十百零〇两]+)\s*(?:[章节篇课](?!点|省|能|流|奏|约)|讲(?!了|的是|什么))/gu;
  for (const match of sentence.matchAll(zhPattern)) {
    const parsed = parseChapterNumber(match[1] ?? "");
    if (parsed !== null) numbers.add(parsed);
  }
  const enPattern =
    /\b(?:chapter|ch|lecture|lec|section|sec|unit|lesson|week|part)\s*\.?\s*(\d{1,3})\b/gu;
  for (const match of sentence.matchAll(enPattern)) {
    const parsed = parseChapterNumber(match[1] ?? "");
    if (parsed !== null) numbers.add(parsed);
  }
  if (allowLeadingZeroToken) {
    // 仅带前导 0 的编号（如“08讲了什么”）视作明确课件序号；裸单位数字（如“3个重点”）不触发，防止误撞 03_xxx.pdf。
    for (const match of sentence.matchAll(/(?<![0-9a-z])(0\d{1,2})(?![0-9a-z])/gu)) {
      const parsed = parseChapterNumber(match[1] ?? "");
      if (parsed !== null) numbers.add(parsed);
    }
  }
  return numbers;
}

function extractDocumentNumbers(normalizedTitle: string): Set<number> {
  const stem = normalizedTitle.replace(/\.(?:pdf|md|markdown|txt)$/u, "").trim();
  const numbers = extractQualifiedNumbers(stem, false);
  const leading = stem.match(/^0*(\d{1,3})(?=[^0-9]|$)/u);
  if (leading?.[1]) {
    const parsed = parseChapterNumber(leading[1]);
    if (parsed !== null) numbers.add(parsed);
  }
  return numbers;
}

function extractDocumentStems(normalizedTitle: string): string[] {
  const withoutExt = normalizedTitle.replace(/\.(?:pdf|md|markdown|txt)$/u, "").trim();
  if (!withoutExt) return [];
  const strippedPrefix = withoutExt
    .replace(
      /^(?:(?:第\s*)?[0-9一二三四五六七八九十百零〇两]+\s*[章节讲篇课][\s_.:：·-]*|(?:chapter|ch|lecture|lec|section|sec|unit|lesson|week|part)\s*\.?\s*\d+[\s_.:：·-]*|\d{1,3}[\s_.:：·-]+|\d{2,3}(?=[a-z\u3400-\u9fff]))/u,
      "",
    )
    .trim();
  const candidates = [withoutExt, strippedPrefix];
  const stems: string[] = [];
  for (const candidate of candidates) {
    const compact = candidate.replace(ALL_PUNCTUATION_PATTERN, "").replace(/_/gu, "");
    if (!compact || GENERIC_DOC_STEMS.has(compact)) continue;
    const hasCjk = /[\u3400-\u9fff]/u.test(compact);
    if ((hasCjk && compact.length >= 2) || (!hasCjk && compact.length >= 4)) {
      if (!stems.includes(compact)) stems.push(compact);
    }
  }
  return stems;
}

/**
 * 根据用户消息在课程文档列表中匹配明确提及的目标文档（ADR-013）：
 * - 支持带章节量词的编号（如“08节”“第八讲”“Lec 8”）或前导零编号（“08”）匹配文档序号；
 * - 支持文档标题核心词干（如《08_文件系统.pdf》中的“文件系统”）匹配；
 * - 若提问属于“这门课讲了什么”等全局范围且未指明具体章号/标题词干，返回 `[]`（保持全课程范围）。
 */
export function matchOutlineDocumentIds(
  message: string,
  documents: readonly OutlineDocumentCandidate[],
): string[] {
  if (documents.length === 0) return [];
  const sentence = stripEdgePunctuation(normalizeIntentInput(message));
  if (sentence.length === 0) return [];

  const compactSentence = sentence
    .replace(ALL_PUNCTUATION_PATTERN, "")
    .replace(/_/gu, "");
  const queryNumbers = extractQualifiedNumbers(sentence, true);
  const isGlobalScope = GLOBAL_OUTLINE_SCOPE_PATTERN.test(sentence);

  const matchedIds: string[] = [];
  for (const doc of documents) {
    const normalizedTitle = normalizeIntentInput(doc.title);
    const docNumbers = extractDocumentNumbers(normalizedTitle);
    let matched = false;
    if (queryNumbers.size > 0) {
      for (const num of queryNumbers) {
        if (docNumbers.has(num)) {
          matched = true;
          break;
        }
      }
    }
    if (!matched && !isGlobalScope) {
      const stems = extractDocumentStems(normalizedTitle);
      if (stems.some((stem) => compactSentence.includes(stem))) {
        matched = true;
      }
    }
    if (matched) matchedIds.push(doc.documentId);
  }
  return matchedIds;
}

/** 去掉句子首尾的标点 / 空白；内部标点保留。 */
function stripEdgePunctuation(text: string): string {
  return text.replace(EDGE_PUNCTUATION_PATTERN, "");
}

/** 匹配整句客套短句；命中时返回固定原因标签。 */
function matchCourtesy(sentence: string): DirectReason | null {
  if (sentence.length > DIRECT_COURTESY_MAX_LENGTH) return null;
  const compact = sentence.replace(ALL_PUNCTUATION_PATTERN, "");
  if (compact.length === 0 || !COURTESY_PATTERN.test(compact)) return null;
  // “好的，谢谢”可能同时命中多类，按固定优先级归因，保证 reason 可复现。
  for (const category of COURTESY_CATEGORIES) {
    if (category.phrases.some((phrase) => compact.includes(phrase))) {
      return category.reason;
    }
  }
  return "ack";
}

/**
 * outline 判定：概述词与（范围词 **或** 课程文档标题匹配）同时出现（AND）。
 * 因此“总结一下梯度下降的步骤”没有范围名词且未命中文档标题 → retrieve，
 * “这门课怎么考试”没有概述词 → retrieve。
 */
function matchOutlineReason(
  sentence: string,
  documentTitles: readonly string[] | undefined,
): "outline_keyword" | "outline_document_title" | null {
  if (!OUTLINE_OVERVIEW_PATTERN.test(sentence)) return null;
  if (OUTLINE_SCOPE_PATTERN.test(sentence)) return "outline_keyword";
  if (documentTitles && documentTitles.length > 0) {
    const candidates = documentTitles.map((title, index) => ({
      documentId: String(index),
      title,
    }));
    if (matchOutlineDocumentIds(sentence, candidates).length > 0) {
      return "outline_document_title";
    }
  }
  return null;
}

/** 纯规则意图判定：只决定“查不查/怎么查”，不调用任何模型或 IO。 */
export function classifyIntent(
  message: string,
  options?: ClassifyIntentOptions,
): IntentDecision {
  // Stage 4 / ADR-020：解题与苏格拉底教练模式强制走 retrieve 档，避免被判成 direct 或 outline。
  if (options?.mode === "solve") {
    return { intent: "retrieve", reason: "solve_mode" };
  }
  if (options?.mode === "coach") {
    return { intent: "retrieve", reason: "coach_mode" };
  }

  const sentence = stripEdgePunctuation(normalizeIntentInput(message));
  if (sentence.length === 0) {
    return { intent: "retrieve", reason: "default" };
  }

  const courtesy = matchCourtesy(sentence);
  if (courtesy !== null) {
    return { intent: "direct", reason: courtesy };
  }

  if (CLARIFICATION_PATTERNS.some((pattern) => pattern.test(sentence))) {
    return { intent: "direct", reason: "clarification" };
  }

const CONTINUE_MAX_LENGTH = 20;

  if (
    sentence.length <= CONTINUE_MAX_LENGTH &&
    CONTINUE_PATTERNS.some((pattern) => pattern.test(sentence))
  ) {
    return { intent: "direct", reason: "continue" };
  }

  if (
    sentence.length <= FOLLOW_UP_MAX_LENGTH &&
    FOLLOW_UP_PATTERNS.some((pattern) => pattern.test(sentence))
  ) {
    return { intent: "direct", reason: "follow_up" };
  }

  const outlineReason = matchOutlineReason(sentence, options?.documentTitles);
  if (outlineReason !== null) {
    return { intent: "outline", reason: outlineReason };
  }

  return { intent: "retrieve", reason: "default" };
}

export interface SelectChatRoleInput {
  intent: ChatIntent;
  mode?: ChatMode;
  requestedThinking?: ChatModelRole;
  /** P1.5（ADR-025 / I-33）：coach 隐藏引导短回复默认使用低思考开销角色（fast），揭晓/通关复盘保持 smart。 */
  coachHiddenTurn?: boolean;
}

/**
 * 确定性快/慢思考角色路由（ADR-023 第 3 条 / ADR-020 / ADR-025，零额外 LLM 路由调用）：
 * 1. 请求显式传入 `requestedThinking` 时按显式值；
 * 2. `mode === "coach"` 且为隐藏引导短回合（`coachHiddenTurn === true`）时路由至 `"fast"` 压降首字延迟；
 * 3. `mode === "solve"` 或 `mode === "coach"`（揭晓/通关深度复盘）路由至 `"smart"`；
 * 4. 其余（`direct`、`outline`、常规 `chat` 模式的 `retrieve`）路由至 `"fast"`。
 */
export function selectChatRole(input: SelectChatRoleInput): ChatModelRole {
  if (input.requestedThinking !== undefined) return input.requestedThinking;
  if (input.mode === "coach" && input.coachHiddenTurn === true) return "fast";
  if (input.mode === "solve" || input.mode === "coach") return "smart";
  return "fast";
}
