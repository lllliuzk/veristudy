import {
  CITATION_COVERAGE_THRESHOLD,
  CITATION_FUZZY_COVERAGE_THRESHOLD,
  findQuote,
  normalizeCitationText,
  scoreQuoteMatch,
  type AnswerResult,
  type AnswerSegment,
  type ChunkHit,
  type Citation,
  type Grounding,
  type GroundingPolicy,
} from "@study-agent/shared";

export {
  CITATION_COVERAGE_THRESHOLD,
  CITATION_FUZZY_COVERAGE_THRESHOLD,
  findQuote,
  normalizeCitationText,
  scoreQuoteMatch,
};

/** ADR-015：默认最小统计段落非空白字符数；短于该值的无引用段标为 structural。 */
export const DEFAULT_MIN_SEGMENT_CHARS = 12;

/** ADR-015：`allow-supplement` 模式下无任何 `cited` 段时由服务端确定性插在正文最前的声明。 */
export const NOT_FOUND_NOTICE =
  "课件中未找到与该问题直接相关的内容。以下为课件外的通用解释，未经课件验证：";

/** ADR-015 / DESIGN §7.7：仅 `strict` 模式下无有效引用且非澄清时使用。 */
export const REFUSAL_COPY =
  "我在当前课件中没有找到足够依据来回答这个问题。你可以：① 指定相关章节 / 文档；② 上传补充资料；③ 切换到“允许课件外解释”模式（会明确标注）。";

/** ADR-016：`strict` 模式下回答在给出有效引用前因输出上限截断时的提示文案（不得使用拒答文案）。 */
export const TRUNCATED_COPY =
  "回答在给出课件依据前达到了单次输出上限。可回复“继续”，或把问题缩小到某一节。";

/** ADR-015 第 7 条：空正文时的统一错误提示文案（不落库为事实）。 */
export const EMPTY_ANSWER_COPY =
  "模型未返回有效回答，请稍后重试或换一种问法。";

/** 模型给出的引用声明（尚未校验）。 */
export interface CitationClaim {
  chunkId: string;
  quote: string;
  /** 标记在去标记正文（trimmed）中的字符偏移，供段落级 grounding 归属（ADR-015）。 */
  offset?: number;
}

export interface RawAnswer {
  answer: string;
  citations: readonly CitationClaim[];
  grounding?: Grounding;
  refused?: boolean;
  warnings?: readonly string[];
}

export interface ValidationOptions {
  /** 依据策略（ADR-015）：默认 `"allow-supplement"`；`"strict"` 保留原拒答逻辑。 */
  groundingPolicy?: GroundingPolicy;
  /** 段落最小统计非空白字符数，默认 12（ADR-015）。 */
  minSegmentChars?: number;
  /** 无有效引用时，澄清式回答不强制拒答 / 不插入未找到声明。 */
  allowClarification?: boolean;
  /**
   * 允许“无引用但不拒答 / 不插入未找到声明”（I-04 `direct` 档：寒暄 / 澄清 / 无证据追问）。
   * 依据不足仍然标 `insufficient`，只是不替换正文、不插声明。
   */
  allowUncited?: boolean;
  /**
   * 本轮输出是否因达到单次上限而截断（`stopReason === "length"`，ADR-016）。
   * 截断不等于没有依据：
   * - `allow-supplement`：正常做段落标注，不插入 `NOT_FOUND_NOTICE`，grounding 至多为 `partial`；
   * - `strict`：无有效引用时使用 `TRUNCATED_COPY` 而非拒答；有引用时 grounding 至多为 `partial`。
   */
  truncated?: boolean;
}

export interface ValidationResult extends AnswerResult {
  /** 段落级依据标注（ADR-015）。 */
  segments: AnswerSegment[];
  /** `allow-supplement` 下服务端是否插入了 `NOT_FOUND_NOTICE`。 */
  notFound: boolean;
  /** 正文为空标记（供调用方避免把空回答落库为事实）。 */
  emptyAnswer?: boolean;
  /** 被丢弃的引用声明及原因，便于日志 / 评测。 */
  rejectedCitations: { chunkId: string; reason: string }[];
}

const CLARIFYING_CUE_PATTERN =
  /(你是指|你指的是|请问|请确认|请告诉我|能否说明|能否明确|哪一个|哪一份|哪一页|哪一章|哪一讲|哪一部分|具体想|具体指|希望我.*哪|想了解哪|还是指)/u;
const BULLET_OPTION_LINE_PATTERN = /^\s*(?:[-*•]|\d+[.、)）]|[①②③④⑤])\s+\S/u;

/**
 * 识别助手主动发起的澄清确认反问（ADR-015 / ADR-024 / I-32）：
 * - 短反问（≤ 160 字）：以问号结尾或含澄清引导词；
 * - 多行分点澄清确认（161–500 字）：须同时含澄清引导词、问号或明确确认请求，且无代码块/表格/长段事实阐述，
 *   防止误插 `NOT_FOUND_NOTICE` 且不放行无引用的长篇事实回答。
 */
function isClarifyingAnswer(answer: string): boolean {
  const text = answer.trim();
  if (text.length === 0) return false;
  if (text.length <= 160) {
    if (/[？?]\s*$/u.test(text)) return true;
    return CLARIFYING_CUE_PATTERN.test(text);
  }
  if (text.length > 500) return false;
  if (/```|~~~|##\s*课件外补充|\|\s*---/u.test(text)) return false;
  if (!CLARIFYING_CUE_PATTERN.test(text)) return false;

  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const bulletCount = lines.filter((line) => BULLET_OPTION_LINE_PATTERN.test(line)).length;
  const hasLongProseLine = lines.some(
    (line) => !BULLET_OPTION_LINE_PATTERN.test(line) && line.length > 140,
  );
  if (hasLongProseLine) return false;

  const hasQuestion = /[？?]/u.test(text);
  const hasConfirmClose = /(请告诉我|请确认|请指定|你是想|你更想|希望我先)/u.test(text);
  return (bulletCount >= 2 && (hasQuestion || hasConfirmClose)) || (/[？?]\s*$/u.test(text) && hasConfirmClose);
}

/** 寒暄 / 致谢 / 能力说明不需要引用，也不应触发拒答或未找到声明。 */
function isConversationalAnswer(answer: string): boolean {
  const text = answer.trim();
  if (text.length === 0 || text.length > 120) return false;
  if (/^(你好|您好|嗨|hi|hello|谢谢|感谢|好的|我明白了|收到)[！!。,.，\s]*$/iu.test(text)) {
    return true;
  }
  if (
    text.length <= 60 &&
    /^(你好|您好|嗨|hi|hello)/iu.test(text) &&
    /(我是课程学习助手|有什么可以帮你|请告诉我你想)/u.test(text)
  ) {
    return true;
  }
  return (
    text.length <= 120 &&
    /^我是课程学习助手/u.test(text) &&
    /(我可以|我能|有什么可以帮你|请告诉我)/u.test(text)
  );
}

export type EvidenceChunk = Omit<ChunkHit, "score" | "matchedBy"> &
  Partial<Pick<ChunkHit, "score" | "matchedBy">>;

function isAdjacentToAny(
  candidate: EvidenceChunk,
  declaredList: readonly EvidenceChunk[],
): boolean {
  for (const declared of declaredList) {
    if (candidate.documentId !== declared.documentId) continue;
    const minPage = Math.min(declared.pageStart, declared.pageEnd) - 1;
    const maxPage = Math.max(declared.pageStart, declared.pageEnd) + 1;
    if (candidate.pageEnd >= minPage && candidate.pageStart <= maxPage) {
      return true;
    }
  }
  return false;
}

/**
 * 本轮合法校验池内同源/相邻块校准（ADR-024 / I-37）：
 * - 严格限定在当前回合已入池的 `hits`（绝不查全库），且仅对声明 `chunkId` 已在池内的引用生效（伪造 chunkId 零容忍）；
 * - 优先在同文档相邻/同页重叠块内查找唯一高置信匹配；若摘句足够长（归一化 ≥ 12）且全池唯一高置信命中，也允许校准。
 */
function calibrateClaimInPool(
  declaredChunkId: string,
  declaredCandidates: readonly EvidenceChunk[],
  quote: string,
  allHits: readonly EvidenceChunk[],
): EvidenceChunk | null {
  const normalizedQuote = normalizeCitationText(quote);
  if (normalizedQuote.length < 6) return null;

  const bestByChunkId = new Map<string, { hit: EvidenceChunk; score: number }>();
  for (const hit of allHits) {
    if (hit.chunkId === declaredChunkId) continue;
    const score = scoreQuoteMatch(hit.text, quote);
    if (score <= 0) continue;
    const existing = bestByChunkId.get(hit.chunkId);
    if (!existing || score > existing.score) {
      bestByChunkId.set(hit.chunkId, { hit, score });
    }
  }
  if (bestByChunkId.size === 0) return null;

  const pickUniqueHighConfidence = (
    items: readonly { hit: EvidenceChunk; score: number }[],
    minScore: number,
  ): EvidenceChunk | null => {
    const qualified = items
      .filter((item) => item.score >= minScore)
      .sort((left, right) => right.score - left.score);
    if (qualified.length === 0) return null;
    if (qualified.length === 1) return qualified[0]!.hit;
    const top = qualified[0]!;
    const second = qualified[1]!;
    if (top.score >= 0.9 && top.score - second.score >= 0.05) {
      return top.hit;
    }
    return null;
  };

  const adjacentMatches = [...bestByChunkId.values()].filter((item) =>
    isAdjacentToAny(item.hit, declaredCandidates),
  );
  const adjacentWinner = pickUniqueHighConfidence(adjacentMatches, 0.8);
  if (adjacentWinner) return adjacentWinner;

  if (normalizedQuote.length >= 12 && bestByChunkId.size === 1) {
    const [only] = bestByChunkId.values();
    if (only && only.score >= 0.9) {
      return only.hit;
    }
  }

  return null;
}

function toCitation(claim: CitationClaim, hit: EvidenceChunk, offset?: number): Citation {
  return {
    chunkId: hit.chunkId,
    documentId: hit.documentId,
    courseId: hit.courseId,
    documentTitle: hit.documentTitle,
    pageStart: hit.pageStart,
    pageEnd: hit.pageEnd,
    quote: claim.quote.trim(),
    ...(offset !== undefined ? { offsets: [offset] } : {}),
    ...(hit.sourceKind !== undefined ? { sourceKind: hit.sourceKind } : {}),
    ...(hit.alignedDocumentId !== undefined ? { alignedDocumentId: hit.alignedDocumentId } : {}),
    ...(hit.alignedDocumentTitle !== undefined
      ? { alignedDocumentTitle: hit.alignedDocumentTitle }
      : {}),
    ...(hit.timeStartSec !== undefined ? { timeStartSec: hit.timeStartSec } : {}),
    ...(hit.timeEndSec !== undefined ? { timeEndSec: hit.timeEndSec } : {}),
  };
}

interface RawBlock {
  start: number;
  end: number;
  text: string;
}

const FENCE_OPEN_PATTERN = /^\s*(`{3,}|~{3,})/u;
const HEADING_LINE_PATTERN = /^\s*#{1,6}[ \t]+\S/u;
const HR_LINE_PATTERN = /^\s*(?:[-*_]\s*){3,}$/u;

/**
 * 将去标记正文按块切分（ADR-015）：
 * - 默认按空行分隔；
 * - 围栏代码块（``` 或 ~~~）整体作为一段，内部空行不拆分；
 * - 精确保留每块在原文中的 `[start, end)` 字符偏移。
 */
export function splitAnswerBlocks(body: string): RawBlock[] {
  if (body.length === 0) return [];
  const blocks: RawBlock[] = [];
  let fenceChar = "";
  let fenceLen = 0;
  let blockStart: number | null = null;
  let blockEnd = 0;

  const flush = (): void => {
    if (blockStart === null) return;
    let start = blockStart;
    let end = blockEnd;
    while (start < end && /\s/u.test(body[start]!)) start += 1;
    while (end > start && /\s/u.test(body[end - 1]!)) end -= 1;
    if (end > start) {
      blocks.push({ start, end, text: body.slice(start, end) });
    }
    blockStart = null;
    blockEnd = 0;
  };

  let cursor = 0;
  while (cursor < body.length) {
    const nl = body.indexOf("\n", cursor);
    const lineEnd = nl === -1 ? body.length : nl;
    const nextCursor = nl === -1 ? body.length : nl + 1;
    const rawLine =
      lineEnd > cursor && body[lineEnd - 1] === "\r"
        ? body.slice(cursor, lineEnd - 1)
        : body.slice(cursor, lineEnd);

    if (fenceChar) {
      if (blockStart === null) blockStart = cursor;
      blockEnd = lineEnd;
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`, "u");
      if (closeRe.test(rawLine)) {
        fenceChar = "";
        fenceLen = 0;
        flush();
      }
      cursor = nextCursor;
      continue;
    }

    const fenceMatch = rawLine.match(FENCE_OPEN_PATTERN);
    if (fenceMatch) {
      flush();
      const marker = fenceMatch[1]!;
      fenceChar = marker[0]!;
      fenceLen = marker.length;
      blockStart = cursor;
      blockEnd = lineEnd;
      cursor = nextCursor;
      continue;
    }

    if (rawLine.trim().length === 0) {
      flush();
      cursor = nextCursor;
      continue;
    }

    if (blockStart === null) blockStart = cursor;
    blockEnd = lineEnd;
    cursor = nextCursor;
  }

  flush();
  return blocks;
}

function isStructuralBlock(text: string, minSegmentChars: number): boolean {
  const nonEmptyLines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (nonEmptyLines.length === 0) return true;
  if (
    nonEmptyLines.every(
      (line) => HEADING_LINE_PATTERN.test(line) || HR_LINE_PATTERN.test(line),
    )
  ) {
    return true;
  }
  const nonWhitespaceLen = text.replace(/\s+/gu, "").length;
  return nonWhitespaceLen < minSegmentChars;
}

interface VerifiedClaimRef {
  chunkId: string;
  quote: string;
  offset?: number;
}

/**
 * 段落级 grounding 推导（ADR-015）：
 * - 每个通过校验的引用按 `offset` 归属到对应段落（最后一个 `start <= offset` 的块）；
 * - 缺省 `offset` 的手工测试输入按摘句命中或回退首个非结构段归属；
 * - 含至少一条有效引用的段标 `cited`，仅标题或少于 `minSegmentChars` 非空白字符且无引用的块标 `structural`，其余标 `uncited`。
 */
export function annotateAnswerSegments(
  body: string,
  verifiedClaims: readonly VerifiedClaimRef[],
  minSegmentChars = DEFAULT_MIN_SEGMENT_CHARS,
): AnswerSegment[] {
  const blocks = splitAnswerBlocks(body);
  if (blocks.length === 0) return [];

  const chunkIdsByBlock = blocks.map(() => new Set<string>());

  const firstContentIndex = blocks.findIndex(
    (block) => !isStructuralBlock(block.text, minSegmentChars),
  );
  const fallbackIndex = firstContentIndex >= 0 ? firstContentIndex : 0;

  for (const claim of verifiedClaims) {
    let targetIndex = -1;
    if (typeof claim.offset === "number" && Number.isFinite(claim.offset)) {
      for (let index = 0; index < blocks.length; index += 1) {
        if (blocks[index]!.start <= claim.offset) {
          targetIndex = index;
        } else {
          break;
        }
      }
      if (targetIndex < 0) targetIndex = 0;
    } else {
      // 无偏移量时（如单测直接构造 RawAnswer）：优先匹配包含摘句的段，否则落到首个正文段。
      const normQuote = normalizeCitationText(claim.quote);
      if (normQuote.length > 0) {
        targetIndex = blocks.findIndex((block) =>
          normalizeCitationText(block.text).includes(normQuote),
        );
      }
      if (targetIndex < 0) targetIndex = fallbackIndex;
    }
    chunkIdsByBlock[targetIndex]!.add(claim.chunkId);
  }

  return blocks.map((block, index) => {
    const chunkIds = [...chunkIdsByBlock[index]!];
    if (chunkIds.length > 0) {
      return {
        start: block.start,
        end: block.end,
        status: "cited",
        chunkIds,
      };
    }
    if (isStructuralBlock(block.text, minSegmentChars)) {
      return {
        start: block.start,
        end: block.end,
        status: "structural",
      };
    }
    return {
      start: block.start,
      end: block.end,
      status: "uncited",
    };
  });
}

/** 计算单条回答的未验证段落占比（uncited / (cited + uncited)）；无非结构段返回 null。 */
export function computeUncitedSegmentRatio(
  segments: readonly AnswerSegment[],
): number | null {
  let cited = 0;
  let uncited = 0;
  for (const seg of segments) {
    if (seg.status === "cited") cited += 1;
    else if (seg.status === "uncited") uncited += 1;
  }
  const total = cited + uncited;
  if (total === 0) return null;
  return uncited / total;
}

/**
 * 引用可信链：模型声明 → chunkId 存在 → 摘句能在原文中定位 → 段落级标注 → 派生 grounding。
 * 模型自报的 grounding 一律不信任（ADR-015 / ADR-016）。
 */
export function validateAnswer(
  raw: RawAnswer,
  hits: readonly EvidenceChunk[],
  options: ValidationOptions = {},
): ValidationResult {
  const policy: GroundingPolicy = options.groundingPolicy ?? "allow-supplement";
  const minSegmentChars = Math.max(
    1,
    Math.floor(options.minSegmentChars ?? DEFAULT_MIN_SEGMENT_CHARS),
  );

  // 同一 chunk 可能带多份证据文本（例如单测中未入库的切节条目）。
  // 因此按 chunkId 分组成候选列表，摘句命中任意一份即视为有效。
  const hitsById = new Map<string, EvidenceChunk[]>();
  for (const hit of hits) {
    const list = hitsById.get(hit.chunkId);
    if (list) list.push(hit);
    else hitsById.set(hit.chunkId, [hit]);
  }
  const body = raw.answer.trim();
  const warnings = [...(raw.warnings ?? [])];
  const rejectedCitations: { chunkId: string; reason: string }[] = [];
  const citations: Citation[] = [];
  const verifiedClaims: VerifiedClaimRef[] = [];
  const citationsByKey = new Map<string, Citation>();

  for (const claim of raw.citations) {
    const chunkId = claim.chunkId.trim();
    const candidates = hitsById.get(chunkId);
    if (!candidates || candidates.length === 0) {
      rejectedCitations.push({ chunkId, reason: "chunkId 不在本次上下文" });
      warnings.push(`已丢弃无效引用：chunkId ${chunkId} 不在本次上下文。`);
      continue;
    }
    const quote = claim.quote.trim();
    if (quote.length === 0) {
      rejectedCitations.push({ chunkId, reason: "摘句为空" });
      warnings.push(`已丢弃无效引用：${chunkId} 的摘句为空。`);
      continue;
    }
    let matched = candidates.find((hit) => findQuote(hit.text, quote));
    let resolvedChunkId = chunkId;
    if (!matched) {
      const calibrated = calibrateClaimInPool(chunkId, candidates, quote, hits);
      if (calibrated) {
        matched = calibrated;
        resolvedChunkId = calibrated.chunkId;
      }
    }
    if (!matched) {
      rejectedCitations.push({ chunkId, reason: "摘句在原文中找不到" });
      warnings.push(`已丢弃无效引用：${chunkId} 的摘句在原文中找不到。`);
      continue;
    }
    const clampedOffset =
      typeof claim.offset === "number" && Number.isFinite(claim.offset)
        ? Math.max(0, Math.min(body.length, Math.floor(claim.offset)))
        : undefined;
    // 即使重复引同一段原文，也保留每次出现的 offset 供各段落归属与行内角标定位（ADR-015 / ADR-026）。
    verifiedClaims.push({
      chunkId: resolvedChunkId,
      quote,
      ...(clampedOffset === undefined ? {} : { offset: clampedOffset }),
    });
    const key = `${resolvedChunkId}\u0000${normalizeCitationText(quote)}`;
    const existing = citationsByKey.get(key);
    if (existing) {
      if (clampedOffset !== undefined) {
        if (!existing.offsets) {
          existing.offsets = [clampedOffset];
        } else if (!existing.offsets.includes(clampedOffset)) {
          existing.offsets.push(clampedOffset);
        }
      }
      continue;
    }
    const citation = toCitation(claim, matched, clampedOffset);
    citationsByKey.set(key, citation);
    citations.push(citation);
  }

  for (const citation of citations) {
    if (citation.offsets && citation.offsets.length > 1) {
      citation.offsets.sort((left, right) => left - right);
    }
  }

  const truncated = options.truncated === true;
  if (body.length === 0) {
    if (truncated) {
      warnings.push("回答在输出正文前达到单次输出上限，已替换为截断提示。");
      return {
        answer: TRUNCATED_COPY,
        citations: [],
        grounding: "insufficient",
        refused: false,
        notFound: false,
        segments: [],
        warnings,
        rejectedCitations,
      };
    }
    if (policy === "strict") {
      warnings.push("模型未返回回答正文，已替换为拒答文案。");
      return {
        answer: REFUSAL_COPY,
        citations: [],
        grounding: "insufficient",
        refused: true,
        notFound: false,
        emptyAnswer: true,
        segments: [],
        warnings,
        rejectedCitations,
      };
    }
    warnings.push("模型未返回回答正文，已替换为错误提示。");
    return {
      answer: EMPTY_ANSWER_COPY,
      citations: [],
      grounding: "insufficient",
      refused: false,
      notFound: false,
      emptyAnswer: true,
      segments: [],
      warnings,
      rejectedCitations,
    };
  }

  const clarifying =
    options.allowUncited === true ||
    (options.allowClarification !== false &&
      (isClarifyingAnswer(body) || isConversationalAnswer(body)));

  const segments = annotateAnswerSegments(body, verifiedClaims, minSegmentChars);
  const citedCount = segments.filter((seg) => seg.status === "cited").length;
  const uncitedCount = segments.filter((seg) => seg.status === "uncited").length;

  let grounding: Grounding;
  if (citedCount === 0) {
    grounding = "insufficient";
  } else if (uncitedCount === 0 && rejectedCitations.length === 0 && !truncated) {
    grounding = "grounded";
  } else {
    grounding = "partial";
  }

  // strict 模式：保持 ADR-015 之前的拒答与 ADR-016 截断文案逻辑。
  if (policy === "strict") {
    if (truncated && citations.length === 0 && !clarifying) {
      warnings.push("回答在给出有效引用前达到单次输出上限，已替换为截断提示。");
      return {
        answer: TRUNCATED_COPY,
        citations: [],
        grounding: "insufficient",
        refused: false,
        notFound: false,
        segments: [],
        warnings,
        rejectedCitations,
      };
    }

    const mustRefuse = !truncated && citations.length === 0 && !clarifying;
    if (mustRefuse) {
      warnings.push("回答缺少有效引用，已替换为拒答文案。");
    }

    return {
      answer: mustRefuse ? REFUSAL_COPY : body,
      citations: mustRefuse ? [] : citations,
      grounding,
      refused: mustRefuse,
      notFound: false,
      segments: mustRefuse ? [] : segments,
      warnings,
      rejectedCitations,
    };
  }

  // allow-supplement 模式（ADR-015 + ADR-016 第 4 条）：
  // 不因缺少引用而替换正文；非截断且非澄清/direct 且无任何 cited 段时，确定性插入未找到声明并平移偏移量。
  if (!truncated && !clarifying && citedCount === 0) {
    const prefix = `${NOT_FOUND_NOTICE}\n\n`;
    const shiftedSegments: AnswerSegment[] = [
      { start: 0, end: NOT_FOUND_NOTICE.length, status: "structural" },
      ...segments.map((seg) => ({
        ...seg,
        start: seg.start + prefix.length,
        end: seg.end + prefix.length,
      })),
    ];
    warnings.push("课件中未找到直接依据，已插入未找到声明并标注课件外内容。");
    return {
      answer: `${prefix}${body}`,
      citations,
      grounding: "insufficient",
      refused: false,
      notFound: true,
      segments: shiftedSegments,
      warnings,
      rejectedCitations,
    };
  }

  return {
    answer: body,
    citations,
    grounding,
    refused: false,
    notFound: false,
    segments,
    warnings,
    rejectedCitations,
  };
}
