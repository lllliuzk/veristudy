/**
 * 引用归一化与摘句定位纯函数（前后端共用，Stage 3 / ADR-015 / DESIGN §7.6）。
 *
 * - 服务端 `retrieval/citation.ts` 用它做引用校验；
 * - 前端 `DocumentPreviewPanel` / `MarkdownContent` 用它做 PDF 文本层与 Markdown 原文摘句高亮；
 * - 纯函数、零 Node / React / DOM 依赖，保证前后端归一化结果严格一致。
 */

/** docs/DESIGN.md §7.6：带省略号摘句的分段覆盖率阈值。 */
export const CITATION_COVERAGE_THRESHOLD = 0.8;

/** ADR-024 / I-37：长摘句保序词项 / CJK 4-gram 滑窗覆盖匹配阈值与最小归一化长度。 */
export const CITATION_FUZZY_COVERAGE_THRESHOLD = 0.85;
export const CITATION_FUZZY_MIN_LENGTH = 12;

export interface TextRange {
  start: number;
  end: number;
}

export interface RunHighlightRange {
  runIndex: number;
  start: number;
  end: number;
}

/**
 * 引用归一化：NFKC → 小写 → 去掉空白与标点 / 符号。
 * 中文资料里常见的全角空格、换行、引号与连字（如 ﬁ）差异都能对齐。
 */
export function normalizeCitationText(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

/** 将带省略号的摘句拆分为归一化后的连续片段。 */
export function splitQuoteSegments(quote: string): string[] {
  return quote
    .split(/(?:\.{3,}|…+|。{2,}|；{2,})/u)
    .map((segment) => normalizeCitationText(segment))
    .filter((segment) => segment.length > 0);
}

interface FuzzyUnit {
  text: string;
  qStart: number;
  qEnd: number;
}

interface FuzzyMatchResult {
  coverage: number;
  spans: Array<{ start: number; end: number }>;
}

const FUZZY_RUN_PATTERN = /[\u3400-\u9fff]+|[^\s\p{P}\p{S}\u3400-\u9fff]+/gu;
const CJK_RUN_PATTERN = /^[\u3400-\u9fff]+$/u;

function tokenizeFuzzyQuote(rawQuote: string): FuzzyUnit[] {
  const lowered = rawQuote.normalize("NFKC").toLowerCase();
  const units: FuzzyUnit[] = [];
  let qOffset = 0;

  for (const match of lowered.matchAll(FUZZY_RUN_PATTERN)) {
    const run = match[0];
    if (!run) continue;
    const len = run.length;
    if (CJK_RUN_PATTERN.test(run)) {
      if (len >= 4) {
        for (let i = 0; i <= len - 4; i += 1) {
          units.push({
            text: run.slice(i, i + 4),
            qStart: qOffset + i,
            qEnd: qOffset + i + 4,
          });
        }
      } else {
        units.push({ text: run, qStart: qOffset, qEnd: qOffset + len });
      }
    } else if (len > 16) {
      for (let i = 0; i <= len - 4; i += 2) {
        units.push({
          text: run.slice(i, i + 4),
          qStart: qOffset + i,
          qEnd: qOffset + i + 4,
        });
      }
    } else {
      units.push({ text: run, qStart: qOffset, qEnd: qOffset + len });
    }
    qOffset += len;
  }

  return units;
}

function collectOccurrences(haystack: string, needle: string, limit = 20): number[] {
  const positions: number[] = [];
  let cursor = 0;
  while (positions.length < limit) {
    const found = haystack.indexOf(needle, cursor);
    if (found < 0) break;
    positions.push(found);
    cursor = found + 1;
  }
  return positions;
}

/**
 * 保序词项 / CJK 4-gram 滑窗覆盖匹配（ADR-024 / I-37，前后端同构）：
 * - 仅对归一化长度 ≥ 12 的摘句生效；
 * - 严格要求顺序一致、紧凑窗口、首尾锚点命中且字符覆盖率 ≥ 0.85，
 *   容忍口语虚词省略与 PDF 断词微差，同时对胡编乱造保持零放行。
 */
function findOrderedFuzzyMatch(
  normalizedChunk: string,
  rawQuote: string,
  normalizedQuote: string,
  fuzzyThreshold = CITATION_FUZZY_COVERAGE_THRESHOLD,
): FuzzyMatchResult | null {
  if (normalizedQuote.length < CITATION_FUZZY_MIN_LENGTH) return null;
  const units = tokenizeFuzzyQuote(rawQuote);
  if (units.length < 2) return null;

  const anchorLimitQ = Math.floor(normalizedQuote.length * 0.35);
  const anchorUnits: FuzzyUnit[] = [];
  for (const unit of units) {
    if (unit.text.length < 3) continue;
    if (unit.qStart > anchorLimitQ && anchorUnits.length > 0) break;
    if (!anchorUnits.some((existing) => existing.text === unit.text && existing.qStart === unit.qStart)) {
      anchorUnits.push(unit);
    }
    if (anchorUnits.length >= 3) break;
  }
  if (anchorUnits.length === 0) return null;

  const maxSpan = Math.max(
    Math.ceil(normalizedQuote.length * 2.2),
    normalizedQuote.length + 60,
  );
  const maxHeadStartQ = Math.floor(normalizedQuote.length * 0.25);
  const minTailEndQ = Math.ceil(normalizedQuote.length * 0.75) - 1;

  let best: FuzzyMatchResult | null = null;
  const triedWinStarts = new Set<number>();

  for (const anchor of anchorUnits) {
    const occurrences = collectOccurrences(normalizedChunk, anchor.text, 20);
    for (const anchorPos of occurrences) {
      const winStart = Math.max(0, anchorPos - anchor.qStart - 28);
      if (triedWinStarts.has(winStart)) continue;
      triedWinStarts.add(winStart);
      const winEnd = Math.min(
        normalizedChunk.length,
        anchorPos + Math.ceil((normalizedQuote.length - anchor.qStart) * 1.8) + 40,
      );

      const covered = new Uint8Array(normalizedQuote.length);
      const spans: Array<{ start: number; end: number }> = [];
      let lastStart = -1;
      let lastEnd = -1;
      let lastQEnd = -1;
      let minChunkStart = Number.POSITIVE_INFINITY;
      let maxChunkEnd = -1;

      for (const unit of units) {
        let minSearchPos: number;
        let maxSearchPos: number;
        if (lastStart < 0) {
          minSearchPos = winStart;
          maxSearchPos = Math.min(winEnd, winStart + unit.qStart + 40 + unit.text.length);
        } else if (unit.qStart < lastQEnd) {
          // 重叠 4-gram：允许紧邻上一匹配位置 +1 滑动匹配
          minSearchPos = lastStart + 1;
          maxSearchPos = Math.min(winEnd, lastStart + 8 + unit.text.length);
        } else {
          minSearchPos = lastEnd;
          const gapQ = unit.qStart - lastQEnd;
          const jumpAllowance =
            unit.text.length <= 2 ? 12 : Math.max(40, gapQ * 3 + 28);
          maxSearchPos = Math.min(winEnd, minSearchPos + jumpAllowance + unit.text.length);
        }
        if (minSearchPos >= winEnd) break;

        const found = normalizedChunk.indexOf(unit.text, minSearchPos);
        if (found < 0 || found + unit.text.length > maxSearchPos) continue;

        lastStart = found;
        lastEnd = found + unit.text.length;
        lastQEnd = unit.qEnd;
        if (found < minChunkStart) minChunkStart = found;
        if (lastEnd > maxChunkEnd) maxChunkEnd = lastEnd;
        spans.push({ start: found, end: lastEnd });
        for (let q = unit.qStart; q < unit.qEnd && q < covered.length; q += 1) {
          covered[q] = 1;
        }
      }

      if (spans.length === 0) continue;
      if (maxChunkEnd - minChunkStart > maxSpan) continue;

      let coveredCount = 0;
      let firstCoveredQ = -1;
      let lastCoveredQ = -1;
      for (let q = 0; q < covered.length; q += 1) {
        if (covered[q] === 1) {
          coveredCount += 1;
          if (firstCoveredQ < 0) firstCoveredQ = q;
          lastCoveredQ = q;
        }
      }

      if (firstCoveredQ < 0 || firstCoveredQ > maxHeadStartQ || lastCoveredQ < minTailEndQ) {
        continue;
      }

      const coverage = coveredCount / normalizedQuote.length;
      if (coverage >= fuzzyThreshold && (!best || coverage > best.coverage)) {
        best = { coverage, spans };
      }
    }
  }

  return best;
}

/**
 * 计算摘句在原文块中的匹配置信分（0 表示未命中，1.0 表示精确连续子串命中）：
 * - 精确子串 → `1.0`；
 * - 省略号分段覆盖率 ≥ `coverageThreshold`（默认 0.8）→ 分段覆盖率；
 * - 归一化长度 ≥ 12 的保序词项 / CJK 4-gram 滑窗覆盖率 ≥ 0.85 → `coverage * 0.95`（低于精确命中以便校准排序）。
 */
export function scoreQuoteMatch(
  chunkText: string,
  quote: string,
  coverageThreshold = CITATION_COVERAGE_THRESHOLD,
): number {
  const normalizedChunk = normalizeCitationText(chunkText);
  const normalizedQuote = normalizeCitationText(quote);
  if (normalizedQuote.length === 0) return 0;
  if (normalizedChunk.includes(normalizedQuote)) return 1;
  if (normalizedQuote.length <= 4) return 0;

  const segments = splitQuoteSegments(quote);
  if (segments.length >= 2) {
    let matched = 0;
    let total = 0;
    for (const segment of segments) {
      total += segment.length;
      if (normalizedChunk.includes(segment)) matched += segment.length;
    }
    if (total > 0 && matched / total >= coverageThreshold) {
      return matched / total;
    }
  }

  const fuzzy = findOrderedFuzzyMatch(
    normalizedChunk,
    quote,
    normalizedQuote,
    CITATION_FUZZY_COVERAGE_THRESHOLD,
  );
  return fuzzy ? fuzzy.coverage * 0.95 : 0;
}

/**
 * 校验摘句是否能在原文中找到（ADR-015 / ADR-024）。
 * 短句要求完整包含；带省略号的摘句按分段匹配（≥0.8）；长摘句（归一化 ≥12 字）支持保序词项 / 4-gram 滑窗覆盖（≥0.85）。
 */
export function findQuote(
  chunkText: string,
  quote: string,
  coverageThreshold = CITATION_COVERAGE_THRESHOLD,
): boolean {
  return scoreQuoteMatch(chunkText, quote, coverageThreshold) > 0;
}

interface IndexedChar {
  runIndex: number;
  start: number;
  end: number;
}

function buildNormalizedIndex(runs: readonly string[]): {
  normalized: string;
  map: IndexedChar[];
} {
  const chars: string[] = [];
  const map: IndexedChar[] = [];
  for (let runIndex = 0; runIndex < runs.length; runIndex += 1) {
    const run = runs[runIndex] ?? "";
    let offset = 0;
    for (const ch of run) {
      const nextOffset = offset + ch.length;
      const norm = normalizeCitationText(ch);
      for (const normCh of norm) {
        chars.push(normCh);
        map.push({ runIndex, start: offset, end: nextOffset });
      }
      offset = nextOffset;
    }
  }
  return { normalized: chars.join(""), map };
}

function collectRunRanges(
  map: readonly IndexedChar[],
  normStart: number,
  normEnd: number,
): RunHighlightRange[] {
  if (normStart < 0 || normEnd <= normStart || normEnd > map.length) return [];
  const grouped = new Map<number, { start: number; end: number }>();
  for (let index = normStart; index < normEnd; index += 1) {
    const entry = map[index]!;
    const existing = grouped.get(entry.runIndex);
    if (!existing) {
      grouped.set(entry.runIndex, { start: entry.start, end: entry.end });
    } else {
      if (entry.start < existing.start) existing.start = entry.start;
      if (entry.end > existing.end) existing.end = entry.end;
    }
  }
  return [...grouped.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([runIndex, span]) => ({
      runIndex,
      start: span.start,
      end: span.end,
    }));
}

function mergeRunRanges(ranges: readonly RunHighlightRange[]): RunHighlightRange[] {
  if (ranges.length <= 1) return [...ranges];
  const sorted = [...ranges].sort((a, b) =>
    a.runIndex !== b.runIndex ? a.runIndex - b.runIndex : a.start - b.start,
  );
  const merged: RunHighlightRange[] = [sorted[0]!];
  for (let index = 1; index < sorted.length; index += 1) {
    const current = sorted[index]!;
    const prev = merged.at(-1)!;
    if (prev.runIndex === current.runIndex && current.start <= prev.end) {
      prev.end = Math.max(prev.end, current.end);
    } else {
      merged.push({ ...current });
    }
  }
  return merged;
}

/**
 * 在多段文本 run（如 PDF textLayer 的 span 序列或 Markdown 渲染后的文本叶子序列）中，
 * 使用与服务端完全一致的归一化规则定位摘句，返回每个命中 run 内的字符偏移 `[start, end)`。
 */
export function locateQuoteInRuns(
  runs: readonly string[],
  quote: string,
  coverageThreshold = CITATION_COVERAGE_THRESHOLD,
): RunHighlightRange[] {
  const normalizedQuote = normalizeCitationText(quote);
  if (normalizedQuote.length === 0 || runs.length === 0) return [];

  const { normalized, map } = buildNormalizedIndex(runs);
  if (normalized.length === 0) return [];

  const exactIndex = normalized.indexOf(normalizedQuote);
  if (exactIndex >= 0) {
    return collectRunRanges(map, exactIndex, exactIndex + normalizedQuote.length);
  }
  if (normalizedQuote.length <= 4) return [];

  const segments = splitQuoteSegments(quote);
  if (segments.length >= 2) {
    let matchedLen = 0;
    let totalLen = 0;
    let searchCursor = 0;
    const spans: Array<{ start: number; end: number }> = [];
    for (const segment of segments) {
      totalLen += segment.length;
      let found = normalized.indexOf(segment, searchCursor);
      if (found < 0) found = normalized.indexOf(segment);
      if (found >= 0) {
        matchedLen += segment.length;
        spans.push({ start: found, end: found + segment.length });
        searchCursor = found + segment.length;
      }
    }
    if (totalLen > 0 && matchedLen / totalLen >= coverageThreshold) {
      const allRanges: RunHighlightRange[] = [];
      for (const span of spans) {
        allRanges.push(...collectRunRanges(map, span.start, span.end));
      }
      return mergeRunRanges(allRanges);
    }
  }

  const fuzzy = findOrderedFuzzyMatch(
    normalized,
    quote,
    normalizedQuote,
    CITATION_FUZZY_COVERAGE_THRESHOLD,
  );
  if (!fuzzy) return [];

  const fuzzyRanges: RunHighlightRange[] = [];
  for (const span of fuzzy.spans) {
    fuzzyRanges.push(...collectRunRanges(map, span.start, span.end));
  }
  return mergeRunRanges(fuzzyRanges);
}

/** 在单段原始文本中定位摘句的精确字符范围 `[start, end)`。 */
export function locateQuoteRanges(
  sourceText: string,
  quote: string,
  coverageThreshold = CITATION_COVERAGE_THRESHOLD,
): TextRange[] {
  return locateQuoteInRuns([sourceText], quote, coverageThreshold).map(
    ({ start, end }) => ({ start, end }),
  );
}
