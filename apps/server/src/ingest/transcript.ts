import { createHash } from "node:crypto";

import { estimateTokens } from "@study-agent/shared";

import type { LlmClient } from "../llm/types.js";
import { segmentForFts } from "../utils/segment.js";
import type { ChunkDraft } from "./types.js";

export interface TranscriptSegment {
  index: number;
  text: string;
  timeStartSec: number | null;
  timeEndSec: number | null;
  speaker?: string;
}

export interface ParsedTranscript {
  hasTimestamps: boolean;
  format: "srt_vtt" | "timestamped" | "plain";
  segments: TranscriptSegment[];
}

export interface AlignmentBlock {
  index: number;
  text: string;
  timeStartSec: number | null;
  timeEndSec: number | null;
}

export interface SlidePageAnchor {
  /** 可选所属文档 ID（多 PDF / 自动对齐模式必填，ADR-031）。 */
  documentId?: string;
  page: number;
  text: string;
  title?: string;
  /** 可选已入库页级归一化平均向量（供跨语种对比度融合，ADR-031）。 */
  embedding?: readonly number[];
}

export interface TranscriptAlignmentOptions {
  /** 允许小幅回翻的最大页数（默认 2，ADR-021）。 */
  allowSmallBacktrackPages?: number;
  /** 置信度门控下限（不含先验/转移项，默认 0.12，ADR-021）。 */
  minAlignmentConfidence?: number;
  /** 可选与 `blocks` 一一对应的实录块嵌入向量（ADR-031）。 */
  blockEmbeddings?: readonly (readonly number[] | null)[];
  /** 是否对少量模糊边界调用 fastChat 消歧（默认 false，ADR-021）。 */
  llmDisambiguate?: boolean;
  fastChat?: LlmClient | null;
  /** 单文档模糊边界消歧上限（默认 8，ADR-021）。 */
  maxLlmDisambiguations?: number;
}

export interface AlignedBlockResult {
  block: AlignmentBlock;
  /** 对齐到的主课件 1-based 页码；低置信度/闲聊段严格为 null。 */
  alignedPage: number | null;
  /** 对齐到的目标 PDF 文档 ID（多 PDF / 自动对齐模式使用，ADR-031）。 */
  alignedDocumentId?: string | null;
  /** 不含进度先验与 DP 转移惩罚的纯匹配分（用于置信度门控与诊断）。 */
  rawScore: number;
  reason: "dp" | "sandwich" | "llm" | "unaligned";
}

export interface TranscriptAlignmentSummary {
  blocks: AlignedBlockResult[];
  totalBlocks: number;
  alignedBlocks: number;
  avgConfidence: number;
  llmDisambiguatedCount: number;
  /** 因落后高水位页码超过回退上限且无显式页码而被拦截降级的块数（ADR-031）。 */
  backtrackAnomalies: number;
}

const SRT_ARROW_LINE =
  /^\s*(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)(?:\s+.*)?$/u;
const BRACKET_TS_LINE =
  /^\s*[[(（]\s*(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s*[\])）]\s*(?:([^\s:：，。！？,.!?]{1,20})\s*[:：]\s*)?(.*)$/u;
const SPEAKER_TS_LINE =
  /^\s*([^:：，。！？,.!?]{1,24}?)\s+(\d{1,2}:\d{2}(?::\d{2})?)(?:\s*[:：]?\s*(.*))?$/u;
const BARE_TS_LINE = /^\s*(\d{1,2}:\d{2}(?::\d{2})?)\s+(.+)$/u;

const ENGLISH_TERM_RE = /[A-Za-z][A-Za-z0-9_+-]{1,}/gu;
const EXPLICIT_PAGE_ZH_RE = /第\s*(\d{1,3})\s*页/gu;
const EXPLICIT_PAGE_EN_RE =
  /(?:^|[\s，。；、：:(（])(?:page\s*|p\.?\s*)(\d{1,3})(?=$|[\s，。；、：:)）页])/giu;

const PLAIN_SEGMENT_MIN_CHARS = 150;
const PLAIN_SEGMENT_MAX_CHARS = 350;
const BLOCK_MIN_CHARS = 200;
const BLOCK_MAX_CHARS = 450;
const BLOCK_MAX_GAP_SEC = 20;

const TITLE_WEIGHT = 2.5;
const ENGLISH_TERM_WEIGHT = 2.0;
const BODY_WEIGHT = 1.0;
const EXPLICIT_PAGE_BONUS = 0.45;
const MULTI_DOC_EXPLICIT_PAGE_BONUS = 0.25;
const PROGRESS_TIEBREAK_WEIGHT = 0.03;
const OUT_OF_VOCAB_IDF = 0.7;
const SEMANTIC_COS_FLOOR = 0.45;
const SEMANTIC_COS_RANGE = 0.40;
const SEMANTIC_CONTRAST_SPAN = 0.10;
const MAX_BACKTRACK_TIME_GAP_SEC = 120;

/** 将 `HH:MM:SS(.mmm)` 或 `MM:SS(.mmm)` 解析为非负整数秒；格式非法返回 null。 */
export function parseTimestampToSec(raw: string): number | null {
  const cleaned = raw.trim().replace(/[.,]\d+$/u, "");
  const parts = cleaned.split(":").map((part) => Number(part));
  if (parts.some((n) => !Number.isInteger(n) || n < 0)) return null;
  if (parts.length === 2) {
    const [minutes, seconds] = parts as [number, number];
    if (seconds >= 60) return null;
    return minutes * 60 + seconds;
  }
  if (parts.length === 3) {
    const [hours, minutes, seconds] = parts as [number, number, number];
    if (minutes >= 60 || seconds >= 60) return null;
    return hours * 3600 + minutes * 60 + seconds;
  }
  return null;
}

function cleanLine(text: string): string {
  return text.replace(/<\/?[^>]+>/gu, "").replace(/[ \t]+/gu, " ").trim();
}

function isMonotonicTimestamps(timestamps: readonly number[]): boolean {
  if (timestamps.length < 2) return false;
  let monotonicSteps = 0;
  let backwardsSteps = 0;
  for (let i = 1; i < timestamps.length; i += 1) {
    if (timestamps[i]! >= timestamps[i - 1]!) {
      monotonicSteps += 1;
    } else {
      backwardsSteps += 1;
    }
  }
  // 至少 2 处有效单调递增/非递减时间戳，且整体呈时序单调。
  return monotonicSteps >= 1 && backwardsSteps === 0;
}

function tryParseSrtOrVtt(lines: readonly string[]): TranscriptSegment[] | null {
  const cues: { startSec: number; endSec: number; lines: string[] }[] = [];
  let index = 0;
  while (index < lines.length) {
    const rawLine = lines[index]!.trim();
    if (
      rawLine.length === 0 ||
      rawLine === "WEBVTT" ||
      rawLine.startsWith("WEBVTT ") ||
      rawLine.startsWith("NOTE")
    ) {
      index += 1;
      continue;
    }
    const match = rawLine.match(SRT_ARROW_LINE);
    if (!match) {
      index += 1;
      continue;
    }
    const startSec = parseTimestampToSec(match[1]!);
    const endSec = parseTimestampToSec(match[2]!);
    if (startSec === null || endSec === null || endSec < startSec) {
      index += 1;
      continue;
    }
    index += 1;
    const bodyLines: string[] = [];
    while (index < lines.length) {
      const nextRaw = lines[index]!.trim();
      if (nextRaw.length === 0) break;
      if (SRT_ARROW_LINE.test(nextRaw)) break;
      // 跳过紧邻下一个时间轴前的纯数字 SRT 序号行
      if (
        /^\d+$/u.test(nextRaw) &&
        index + 1 < lines.length &&
        SRT_ARROW_LINE.test(lines[index + 1]!.trim())
      ) {
        break;
      }
      const cleaned = cleanLine(nextRaw);
      if (cleaned.length > 0) bodyLines.push(cleaned);
      index += 1;
    }
    cues.push({ startSec, endSec, lines: bodyLines });
  }

  if (cues.length < 2) return null;
  if (!isMonotonicTimestamps(cues.map((c) => c.startSec))) return null;

  const segments: TranscriptSegment[] = [];
  for (const cue of cues) {
    const text = cue.lines.join(" ").trim();
    if (!text) continue;
    segments.push({
      index: segments.length,
      text,
      timeStartSec: cue.startSec,
      timeEndSec: cue.endSec,
    });
  }
  return segments.length >= 2 ? segments : null;
}

interface RawTimestampEntry {
  sec: number;
  speaker?: string;
  lines: string[];
}

function matchTimestampedHeader(
  line: string,
): { sec: number; speaker?: string; rest: string } | null {
  const bracket = line.match(BRACKET_TS_LINE);
  if (bracket) {
    const sec = parseTimestampToSec(bracket[1]!);
    if (sec !== null) {
      const speaker = bracket[2]?.trim();
      return {
        sec,
        ...(speaker ? { speaker } : {}),
        rest: (bracket[3] ?? "").trim(),
      };
    }
  }

  const bare = line.match(BARE_TS_LINE);
  if (bare) {
    const sec = parseTimestampToSec(bare[1]!);
    if (sec !== null) {
      return { sec, rest: (bare[2] ?? "").trim() };
    }
  }

  const speakerLine = line.match(SPEAKER_TS_LINE);
  if (speakerLine) {
    const sec = parseTimestampToSec(speakerLine[2]!);
    const speaker = speakerLine[1]!.trim();
    // 排除误匹配形如 "第 10 题 12:34" 过长/纯数字前缀
    if (sec !== null && speaker.length > 0 && !/^\d+$/u.test(speaker)) {
      return {
        sec,
        speaker,
        rest: (speakerLine[3] ?? "").trim(),
      };
    }
  }

  return null;
}

function tryParseTimestampedLines(lines: readonly string[]): TranscriptSegment[] | null {
  const entries: RawTimestampEntry[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const matched = matchTimestampedHeader(trimmed);
    if (matched) {
      const entry: RawTimestampEntry = {
        sec: matched.sec,
        ...(matched.speaker ? { speaker: matched.speaker } : {}),
        lines: matched.rest ? [matched.rest] : [],
      };
      entries.push(entry);
    } else if (entries.length > 0) {
      entries.at(-1)!.lines.push(trimmed);
    }
  }

  if (entries.length < 2) return null;
  if (!isMonotonicTimestamps(entries.map((entry) => entry.sec))) return null;

  const segments: TranscriptSegment[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const text = entry.lines.join(" ").replace(/[ \t]+/gu, " ").trim();
    if (!text) continue;
    segments.push({
      index: segments.length,
      text,
      timeStartSec: entry.sec,
      timeEndSec: entry.sec,
      ...(entry.speaker ? { speaker: entry.speaker } : {}),
    });
  }
  return segments.length >= 2 ? segments : null;
}

function splitPlainParagraph(paragraph: string): string[] {
  const cleaned = paragraph.replace(/\s+/gu, " ").trim();
  if (cleaned.length === 0) return [];
  if (cleaned.length <= PLAIN_SEGMENT_MAX_CHARS) return [cleaned];

  const results: string[] = [];
  let cursor = 0;
  while (cursor < cleaned.length) {
    const remaining = cleaned.length - cursor;
    if (remaining <= PLAIN_SEGMENT_MAX_CHARS) {
      const tail = cleaned.slice(cursor).trim();
      if (tail) results.push(tail);
      break;
    }
    const lower = cursor + PLAIN_SEGMENT_MIN_CHARS;
    const upper = Math.min(cleaned.length, cursor + PLAIN_SEGMENT_MAX_CHARS);
    let cut = -1;
    for (let pos = upper - 1; pos >= lower; pos -= 1) {
      const ch = cleaned[pos]!;
      if (ch === "。" || ch === "！" || ch === "？" || ch === "；") {
        cut = pos + 1;
        break;
      }
      if (ch === "." || ch === "!" || ch === "?" || ch === ";") {
        const next = cleaned[pos + 1];
        if (next === undefined || /\s/u.test(next)) {
          cut = pos + 1;
          break;
        }
      }
    }
    if (cut < 0) {
      // 退而求其次找逗号或空格
      for (let pos = upper - 1; pos >= lower; pos -= 1) {
        const ch = cleaned[pos]!;
        if (ch === "，" || ch === "," || ch === " ") {
          cut = pos + 1;
          break;
        }
      }
    }
    if (cut <= cursor) cut = upper;
    const slice = cleaned.slice(cursor, cut).trim();
    if (slice) results.push(slice);
    cursor = cut;
  }
  return results;
}

/**
 * 双格式自动探测解析课堂语音转录稿（P1-2 / ADR-021）：
 * - 优先识别 SRT/VTT 与飞书妙记/通义听悟/方括号带时间戳格式（≥ 2 处单调时间戳）；
 * - 否则按无时间戳纯文本处理，按空行与句界切分为 150–350 字原子语段。
 */
export function parseTranscriptText(rawText: string): ParsedTranscript {
  const normalized = rawText.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n").trim();
  if (normalized.length === 0) {
    return { hasTimestamps: false, format: "plain", segments: [] };
  }
  const lines = normalized.split("\n");

  const srtSegments = tryParseSrtOrVtt(lines);
  if (srtSegments) {
    return { hasTimestamps: true, format: "srt_vtt", segments: srtSegments };
  }

  const tsSegments = tryParseTimestampedLines(lines);
  if (tsSegments) {
    return { hasTimestamps: true, format: "timestamped", segments: tsSegments };
  }

  const paragraphs = normalized
    .split(/\n\s*\n+/u)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const segments: TranscriptSegment[] = [];
  for (const paragraph of paragraphs) {
    for (const part of splitPlainParagraph(paragraph)) {
      segments.push({
        index: segments.length,
        text: part,
        timeStartSec: null,
        timeEndSec: null,
      });
    }
  }
  return { hasTimestamps: false, format: "plain", segments };
}

export interface BuildBlocksOptions {
  minChars?: number;
  maxChars?: number;
  maxTimeGapSec?: number;
}

/**
 * 将过碎的口语语段预聚合成 200–450 字（或时间间隔 > 20s 切分）的对齐单元 `Block[0..M-1]`。
 */
export function buildAlignmentBlocks(
  segments: readonly TranscriptSegment[],
  options: BuildBlocksOptions = {},
): AlignmentBlock[] {
  const minChars = options.minChars ?? BLOCK_MIN_CHARS;
  const maxChars = options.maxChars ?? BLOCK_MAX_CHARS;
  const maxTimeGapSec = options.maxTimeGapSec ?? BLOCK_MAX_GAP_SEC;

  const blocks: AlignmentBlock[] = [];
  let parts: string[] = [];
  let charCount = 0;
  let startSec: number | null = null;
  let endSec: number | null = null;

  const flush = (): void => {
    if (parts.length === 0) return;
    const text = parts.join("\n").trim();
    if (text.length > 0) {
      blocks.push({
        index: blocks.length,
        text,
        timeStartSec: startSec,
        timeEndSec: endSec,
      });
    }
    parts = [];
    charCount = 0;
    startSec = null;
    endSec = null;
  };

  for (const seg of segments) {
    const text = seg.text.trim();
    if (!text) continue;
    const segStart = seg.timeStartSec;
    const segEnd = seg.timeEndSec ?? seg.timeStartSec;

    if (parts.length > 0) {
      const gapExceeded =
        endSec !== null && segStart !== null && segStart - endSec > maxTimeGapSec;
      const wouldExceedMax =
        charCount >= minChars && charCount + 1 + text.length > maxChars;
      const alreadyFull = charCount >= maxChars;
      if (gapExceeded || wouldExceedMax || alreadyFull) {
        flush();
      }
    }

    if (parts.length === 0) {
      startSec = segStart;
      endSec = segEnd;
    } else if (segEnd !== null) {
      endSec = endSec === null ? segEnd : Math.max(endSec, segEnd);
    }
    parts.push(text);
    charCount += (parts.length > 1 ? 1 : 0) + text.length;
  }
  flush();

  return blocks;
}

function extractFtsTokens(text: string): string[] {
  return segmentForFts(text)
    .split(/\s+/u)
    .filter((token) => token.length > 0);
}

function extractEnglishTerms(text: string): string[] {
  const matches = text.match(ENGLISH_TERM_RE);
  if (!matches) return [];
  return matches.map((term) => term.toLowerCase());
}

function extractExplicitPageMentions(text: string): number[] {
  const pages = new Set<number>();
  for (const match of text.matchAll(EXPLICIT_PAGE_ZH_RE)) {
    const n = Number(match[1]);
    if (Number.isInteger(n) && n > 0) pages.add(n);
  }
  for (const match of text.matchAll(EXPLICIT_PAGE_EN_RE)) {
    const n = Number(match[1]);
    if (Number.isInteger(n) && n > 0) pages.add(n);
  }
  return [...pages];
}

function inferSlideTitle(page: SlidePageAnchor): string {
  if (page.title && page.title.trim().length > 0) return page.title.trim();
  const firstLine = page.text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !/^\d+$/u.test(line));
  if (!firstLine) return "";
  return firstLine.length <= 60 ? firstLine : firstLine.slice(0, 60);
}

interface IndexedSlidePage {
  documentId: string | null;
  docIndex: number;
  page: number;
  title: string;
  preview: string;
  weights: Map<string, number>;
  norm: number;
  isEmpty: boolean;
  embedding?: readonly number[];
}

function buildSlideIndex(slidePages: readonly SlidePageAnchor[]): {
  pages: IndexedSlidePage[];
  idf: Map<string, number>;
  docCount: number;
} {
  const docOrder: string[] = [];
  const docIndexByKey = new Map<string, number>();
  for (const slide of slidePages) {
    const key = slide.documentId ?? "__single__";
    if (!docIndexByKey.has(key)) {
      docIndexByKey.set(key, docOrder.length);
      docOrder.push(key);
    }
  }
  const sorted = [...slidePages].sort((left, right) => {
    const li = docIndexByKey.get(left.documentId ?? "__single__") ?? 0;
    const ri = docIndexByKey.get(right.documentId ?? "__single__") ?? 0;
    if (li !== ri) return li - ri;
    return left.page - right.page;
  });
  const rawPages = sorted.map((slide) => {
    const title = inferSlideTitle(slide);
    const weights = new Map<string, number>();
    const add = (token: string, weight: number): void => {
      const prev = weights.get(token) ?? 0;
      if (weight > prev) weights.set(token, weight);
    };
    for (const token of extractFtsTokens(slide.text)) add(token, BODY_WEIGHT);
    for (const term of extractEnglishTerms(slide.text)) add(term, ENGLISH_TERM_WEIGHT);
    if (title) {
      for (const token of extractFtsTokens(title)) add(token, TITLE_WEIGHT);
      for (const term of extractEnglishTerms(title)) add(term, TITLE_WEIGHT);
    }
    return {
      documentId: slide.documentId ?? null,
      docIndex: docIndexByKey.get(slide.documentId ?? "__single__") ?? 0,
      page: slide.page,
      title,
      preview: slide.text.replace(/\s+/gu, " ").trim().slice(0, 200),
      weights,
      isEmpty: weights.size === 0 && !slide.embedding?.length,
      ...(slide.embedding && slide.embedding.length > 0 ? { embedding: slide.embedding } : {}),
    };
  });

  const df = new Map<string, number>();
  let nonEmptyPages = 0;
  for (const page of rawPages) {
    if (page.isEmpty) continue;
    nonEmptyPages += 1;
    for (const token of page.weights.keys()) {
      df.set(token, (df.get(token) ?? 0) + 1);
    }
  }

  const idf = new Map<string, number>();
  const denomDocs = Math.max(1, nonEmptyPages);
  for (const [token, count] of df.entries()) {
    idf.set(token, Math.log((denomDocs + 1) / (count + 1)) + 1);
  }

  const pages: IndexedSlidePage[] = rawPages.map((page) => {
    let sumSq = 0;
    for (const [token, tierWeight] of page.weights.entries()) {
      const val = tierWeight * (idf.get(token) ?? 1);
      sumSq += val * val;
    }
    return {
      ...page,
      norm: Math.sqrt(sumSq),
    };
  });

  return { pages, idf, docCount: Math.max(1, docOrder.length) };
}

function vectorCosine(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  const denom = Math.sqrt(normA * normB);
  return denom > 0 ? dot / denom : 0;
}

function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function blendWindowEmbedding(
  blockEmbeddings: readonly (readonly number[] | null)[] | undefined,
  index: number,
): number[] | null {
  if (!blockEmbeddings) return null;
  const center = blockEmbeddings[index];
  if (!center || center.length === 0) return null;
  const dim = center.length;
  const sum = new Array<number>(dim).fill(0);
  const addWeighted = (vec: readonly number[] | null | undefined, weight: number): void => {
    if (!vec || vec.length !== dim) return;
    for (let k = 0; k < dim; k += 1) sum[k] = sum[k]! + vec[k]! * weight;
  };
  addWeighted(center, 1.0);
  if (index > 0) addWeighted(blockEmbeddings[index - 1], 0.25);
  if (index + 1 < blockEmbeddings.length) addWeighted(blockEmbeddings[index + 1], 0.25);
  let normSq = 0;
  for (let k = 0; k < dim; k += 1) normSq += sum[k]! * sum[k]!;
  const norm = Math.sqrt(normSq);
  return norm > 0 ? sum.map((v) => v / norm) : null;
}

function computeSemanticScoresRow(
  queryVec: readonly number[] | null | undefined,
  pages: readonly IndexedSlidePage[],
): number[] {
  const row = new Array<number>(pages.length).fill(0);
  if (!queryVec || queryVec.length === 0) return row;
  const rawCos: (number | null)[] = pages.map((page) =>
    page.embedding && page.embedding.length === queryVec.length
      ? vectorCosine(queryVec, page.embedding)
      : null,
  );
  const validCos = rawCos.filter((v): v is number => v !== null);
  if (validCos.length === 0) return row;
  const baseline = validCos.length >= 3 ? medianOf(validCos) : 0;
  for (let j = 0; j < pages.length; j += 1) {
    const cos = rawCos[j];
    if (cos === null || cos === undefined) continue;
    const absSem = Math.max(0, Math.min(1, (cos - SEMANTIC_COS_FLOOR) / SEMANTIC_COS_RANGE));
    if (absSem <= 0) continue;
    const contrastFactor =
      validCos.length >= 3
        ? Math.max(0, Math.min(1, (cos - baseline) / SEMANTIC_CONTRAST_SPAN))
        : 1;
    row[j] = absSem * contrastFactor;
  }
  return row;
}

/**
 * 零 LLM 成本评估课堂实录与某份 PDF 课件的总体匹配度（ADR-031 / I-46）：
 * 返回各块最高有效匹配分（词法 + 对比度向量融合）的平均值，用于识别疑似绑错课件并推荐改绑。
 */
export function scoreTranscriptAgainstSlidePages(
  blocks: readonly AlignmentBlock[],
  slidePages: readonly SlidePageAnchor[],
  blockEmbeddings?: readonly (readonly number[] | null)[],
): number {
  if (blocks.length === 0 || slidePages.length === 0) return 0;
  const { pages, idf } = buildSlideIndex(slidePages);
  if (pages.every((p) => p.isEmpty)) return 0;

  let totalBest = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    const rawMap = new Map<string, number>();
    for (const token of buildBlockTokenSet(blocks[i]!.text)) rawMap.set(token, 1.0);
    const vec = buildWeightedQueryVector(rawMap, idf);
    const semRow = computeSemanticScoresRow(blockEmbeddings?.[i], pages);
    let best = 0;
    for (let j = 0; j < pages.length; j += 1) {
      const slide = pages[j]!;
      if (slide.isEmpty) continue;
      const lex = computeCosineAgainstSlide(vec.weights, vec.norm, slide, idf);
      const sem = semRow[j]!;
      const fused = sem > 0 ? Math.min(1, Math.max(lex, sem * 0.85 + lex * 0.35)) : lex;
      if (fused > best) best = fused;
    }
    totalBest += best;
  }
  return Math.round((totalBest / blocks.length) * 10_000) / 10_000;
}

function buildBlockTokenSet(text: string): Set<string> {
  const set = new Set<string>();
  for (const token of extractFtsTokens(text)) set.add(token);
  for (const term of extractEnglishTerms(text)) set.add(term);
  return set;
}

function computeCosineAgainstSlide(
  queryWeights: ReadonlyMap<string, number>,
  queryNorm: number,
  slide: IndexedSlidePage,
  idf: ReadonlyMap<string, number>,
): number {
  if (slide.isEmpty || slide.norm === 0 || queryNorm === 0) return 0;
  let dot = 0;
  for (const [token, qVal] of queryWeights.entries()) {
    const slideTier = slide.weights.get(token);
    if (slideTier === undefined) continue;
    const dVal = slideTier * (idf.get(token) ?? 1);
    dot += qVal * dVal;
  }
  if (dot <= 0) return 0;
  return Math.min(1, dot / (queryNorm * slide.norm));
}

function buildWeightedQueryVector(
  tokenWeights: ReadonlyMap<string, number>,
  idf: ReadonlyMap<string, number>,
): { weights: Map<string, number>; norm: number } {
  const weighted = new Map<string, number>();
  let sumSq = 0;
  for (const [token, rawW] of tokenWeights.entries()) {
    const idfVal = idf.get(token) ?? OUT_OF_VOCAB_IDF;
    const val = rawW * idfVal;
    weighted.set(token, val);
    sumSq += val * val;
  }
  return { weights: weighted, norm: Math.sqrt(sumSq) };
}

function transitionPenalty(pageDelta: number, allowSmallBacktrackPages: number): number {
  if (pageDelta === 0) return 0;
  if (pageDelta === 1) return -0.01;
  if (pageDelta > 1) {
    return -0.015 * Math.min(pageDelta, 8) - 0.03 * Math.max(0, pageDelta - 8);
  }
  const back = -pageDelta;
  if (back <= allowSmallBacktrackPages) {
    return -0.12 * back;
  }
  return Number.NEGATIVE_INFINITY;
}

function transitionPenaltyMultiDoc(
  prev: IndexedSlidePage,
  cur: IndexedSlidePage,
  allowSmallBacktrackPages: number,
  options: { targetSelfScore: number; minConfidence: number; timeGapSec: number | null; hasExplicitPage: boolean },
): number {
  const docDelta = cur.docIndex - prev.docIndex;
  if (docDelta < 0) return Number.NEGATIVE_INFINITY;
  if (docDelta > 0) {
    // 跨文档仅允许向前切换；跳过多份 PDF 给予递增惩罚
    const docSwitchPenalty = docDelta === 1 ? -0.08 : -0.08 - 0.06 - 0.02 * (docDelta - 2);
    const startOffsetPenalty = -0.015 * Math.min(Math.max(0, cur.page - 1), 8);
    return docSwitchPenalty + startOffsetPenalty;
  }
  const pageDelta = cur.page - prev.page;
  if (pageDelta < 0 && !options.hasExplicitPage) {
    // ADR-031 / I-46：堵死低分填充块借 allowSmallBacktrackPages 阶梯倒退漂移
    if (options.targetSelfScore < options.minConfidence) {
      return Number.NEGATIVE_INFINITY;
    }
    if (options.timeGapSec !== null && options.timeGapSec > MAX_BACKTRACK_TIME_GAP_SEC) {
      return Number.NEGATIVE_INFINITY;
    }
  }
  return transitionPenalty(pageDelta, allowSmallBacktrackPages);
}

async function disambiguateWithFastChat(
  fastChat: LlmClient,
  blockText: string,
  candA: IndexedSlidePage,
  candB: IndexedSlidePage,
): Promise<number | null> {
  try {
    const response = await fastChat.chat({
      messages: [
        {
          role: "system",
          content:
            "你是课件页码对齐辅助判别器。请判断给定的课堂口述片段更对应哪一页 PPT，只输出对应页码数字（不要输出任何解释）。",
        },
        {
          role: "user",
          content: [
            `[课堂口述片段]\n${blockText.slice(0, 500)}`,
            `[候选页 ${candA.page}] ${candA.title ? `标题：${candA.title}｜` : ""}${candA.preview}`,
            `[候选页 ${candB.page}] ${candB.title ? `标题：${candB.title}｜` : ""}${candB.preview}`,
            `请只回复 ${candA.page} 或 ${candB.page}：`,
          ].join("\n\n"),
        },
      ],
      temperature: 0,
      maxTokens: 16,
    });
    const matched = response.content.match(/\d+/u);
    if (!matched) return null;
    const chosen = Number(matched[0]);
    if (chosen === candA.page || chosen === candB.page) return chosen;
    return null;
  } catch {
    return null;
  }
}

/**
 * 滑窗匹配 + 单调 DP 页码对齐（P1-2 / ADR-021 / ADR-031）：
 * - 支持单 PDF 与多 PDF 联合对齐（仅允许向前跨文档切换）；
 * - 支持本地嵌入向量对比度融合（改善中文实录 ↔ 英文 PPT，避免闲聊误对齐）；
 * - 任意有效页起步（支持半节课局部录音）；
 * - 顺翻轻惩罚、允许小幅回翻（默认 ≤ 2 页，拦截弱块阶梯漂移与长间隔回退）；
 * - 回溯后按高水位页码拦截落后超过回退上限且无显式页码的异常跳变；
 * - 可选 `llmDisambiguate` 仅对少量低分差模糊边界调 `fastChat` 消歧，异常静默回退。
 */
export async function alignTranscriptBlocksToPages(
  blocks: readonly AlignmentBlock[],
  slidePages: readonly SlidePageAnchor[],
  options: TranscriptAlignmentOptions = {},
): Promise<TranscriptAlignmentSummary> {
  if (blocks.length === 0) {
    return {
      blocks: [],
      totalBlocks: 0,
      alignedBlocks: 0,
      avgConfidence: 0,
      llmDisambiguatedCount: 0,
      backtrackAnomalies: 0,
    };
  }
  const { pages, idf, docCount } = buildSlideIndex(slidePages);
  const hasAnyContentPage = pages.some((p) => !p.isEmpty);
  if (pages.length === 0 || !hasAnyContentPage) {
    return {
      blocks: blocks.map((block) => ({
        block,
        alignedPage: null,
        alignedDocumentId: null,
        rawScore: 0,
        reason: "unaligned",
      })),
      totalBlocks: blocks.length,
      alignedBlocks: 0,
      avgConfidence: 0,
      llmDisambiguatedCount: 0,
      backtrackAnomalies: 0,
    };
  }

  const isMultiDoc = docCount > 1;
  const allowBacktrack = Math.max(0, Math.floor(options.allowSmallBacktrackPages ?? 2));
  const minConfidence = options.minAlignmentConfidence ?? 0.12;
  const maxLlmDisambig = Math.max(0, Math.floor(options.maxLlmDisambiguations ?? 8));

  const M = blocks.length;
  const P = pages.length;

  const blockTokens = blocks.map((block) => buildBlockTokenSet(block.text));
  const explicitPagesByBlock = blocks.map((block) => new Set(extractExplicitPageMentions(block.text)));

  // 预计算每个块自身（用于门控）与滑窗 [i-1, i, i+1]（用于 DP 发射分）对各页的匹配分
  const selfScores: number[][] = [];
  const windowScores: number[][] = [];
  const emissions: number[][] = [];

  for (let i = 0; i < M; i += 1) {
    const selfRawMap = new Map<string, number>();
    for (const token of blockTokens[i]!) selfRawMap.set(token, 1.0);
    const selfVec = buildWeightedQueryVector(selfRawMap, idf);
    const selfSemRow = computeSemanticScoresRow(options.blockEmbeddings?.[i], pages);

    const winRawMap = new Map<string, number>();
    if (i > 0) {
      for (const token of blockTokens[i - 1]!) winRawMap.set(token, 0.25);
    }
    if (i + 1 < M) {
      for (const token of blockTokens[i + 1]!) {
        if (!winRawMap.has(token)) winRawMap.set(token, 0.25);
      }
    }
    for (const token of blockTokens[i]!) winRawMap.set(token, 1.0);
    const winVec = buildWeightedQueryVector(winRawMap, idf);
    const winBlendedVec = blendWindowEmbedding(options.blockEmbeddings, i);
    const winSemRow = computeSemanticScoresRow(winBlendedVec, pages);

    const explicitSet = explicitPagesByBlock[i]!;
    const selfRow = new Array<number>(P);
    const winRow = new Array<number>(P);
    const emitRow = new Array<number>(P);

    for (let j = 0; j < P; j += 1) {
      const slide = pages[j]!;
      const selfLex = computeCosineAgainstSlide(selfVec.weights, selfVec.norm, slide, idf);
      const winLex = computeCosineAgainstSlide(winVec.weights, winVec.norm, slide, idf);
      const selfSem = selfSemRow[j]!;
      const winSem = winSemRow[j]!;
      const selfFused =
        selfSem > 0 ? Math.min(1, Math.max(selfLex, selfSem * 0.85 + selfLex * 0.35)) : selfLex;
      const winFused =
        winSem > 0 ? Math.min(1, Math.max(winLex, winSem * 0.85 + winLex * 0.35)) : winLex;
      const hasExplicitMention = explicitSet.has(slide.page);
      const explicitBonus = !hasExplicitMention
        ? 0
        : isMultiDoc
          ? selfFused > 0.03 || winFused > 0.03
            ? MULTI_DOC_EXPLICIT_PAGE_BONUS
            : 0
          : EXPLICIT_PAGE_BONUS;
      const rawSelf = slide.isEmpty ? 0 : Math.min(1, selfFused + explicitBonus);
      const rawWin = slide.isEmpty ? 0 : Math.min(1, winFused + explicitBonus);
      const tieBreak =
        M > 1 && P > 1
          ? -PROGRESS_TIEBREAK_WEIGHT * Math.abs(i / (M - 1) - j / (P - 1))
          : 0;
      selfRow[j] = rawSelf;
      winRow[j] = rawWin;
      emitRow[j] = rawWin + tieBreak;
    }

    selfScores.push(selfRow);
    windowScores.push(winRow);
    emissions.push(emitRow);
  }

  // 单调 DP：任意有效页起步
  const dp: number[][] = Array.from({ length: M }, () => new Array<number>(P).fill(Number.NEGATIVE_INFINITY));
  const backptr: number[][] = Array.from({ length: M }, () => new Array<number>(P).fill(-1));

  for (let j = 0; j < P; j += 1) {
    dp[0]![j] = emissions[0]![j]!;
  }

  for (let i = 1; i < M; i += 1) {
    const prevDp = dp[i - 1]!;
    const curDp = dp[i]!;
    const curBack = backptr[i]!;
    const curEmit = emissions[i]!;
    const prevBlock = blocks[i - 1]!;
    const curBlock = blocks[i]!;
    const prevEnd = prevBlock.timeEndSec ?? prevBlock.timeStartSec;
    const timeGapSec =
      prevEnd !== null && curBlock.timeStartSec !== null
        ? Math.max(0, curBlock.timeStartSec - prevEnd)
        : null;
    const explicitSet = explicitPagesByBlock[i]!;

    for (let j = 0; j < P; j += 1) {
      const curSlide = pages[j]!;
      const targetSelfScore = selfScores[i]![j]!;
      const hasExplicitPage = explicitSet.has(curSlide.page);
      let bestVal = Number.NEGATIVE_INFINITY;
      let bestPrev = -1;
      for (let prev = 0; prev < P; prev += 1) {
        const prevVal = prevDp[prev]!;
        if (prevVal === Number.NEGATIVE_INFINITY) continue;
        const pen = transitionPenaltyMultiDoc(pages[prev]!, curSlide, allowBacktrack, {
          targetSelfScore,
          minConfidence,
          timeGapSec,
          hasExplicitPage,
        });
        if (pen === Number.NEGATIVE_INFINITY) continue;
        const candidate = prevVal + pen + curEmit[j]!;
        if (candidate > bestVal) {
          bestVal = candidate;
          bestPrev = prev;
        }
      }
      curDp[j] = bestVal;
      curBack[j] = bestPrev;
    }
  }

  // 回溯最优路径
  let bestEnd = 0;
  let bestEndScore = dp[M - 1]![0]!;
  for (let j = 1; j < P; j += 1) {
    if (dp[M - 1]![j]! > bestEndScore) {
      bestEndScore = dp[M - 1]![j]!;
      bestEnd = j;
    }
  }

  const path = new Array<number>(M);
  let cursor = bestEnd;
  for (let i = M - 1; i >= 0; i -= 1) {
    path[i] = cursor;
    const prev = backptr[i]![cursor]!;
    cursor = prev >= 0 ? prev : cursor;
  }

  // 第一轮置信度门控：以不含先验/转移项的纯匹配分 rawScore 判定
  const results: AlignedBlockResult[] = blocks.map((block, i) => {
    const pageIdx = path[i]!;
    const slide = pages[pageIdx]!;
    const rawScore = selfScores[i]![pageIdx]!;
    if (rawScore >= minConfidence) {
      return {
        block,
        alignedPage: slide.page,
        alignedDocumentId: slide.documentId,
        rawScore,
        reason: "dp",
      };
    }
    return {
      block,
      alignedPage: null,
      alignedDocumentId: null,
      rawScore,
      reason: "unaligned",
    };
  });

  // 高水位漂移防护（ADR-031 / I-46）：同文档无显式口述页码时，落后高水位超回退上限则降级 unaligned
  let backtrackAnomalies = 0;
  const highWaterByDoc = new Map<string, number>();
  for (let i = 0; i < M; i += 1) {
    const entry = results[i]!;
    if (entry.reason !== "dp" || entry.alignedPage === null) continue;
    const docKey = entry.alignedDocumentId ?? "__single__";
    const highWater = highWaterByDoc.get(docKey) ?? 0;
    const hasExplicitPage = explicitPagesByBlock[i]!.has(entry.alignedPage);
    if (highWater > 0 && !hasExplicitPage && highWater - entry.alignedPage > allowBacktrack) {
      results[i] = {
        ...entry,
        alignedPage: null,
        alignedDocumentId: null,
        reason: "unaligned",
      };
      backtrackAnomalies += 1;
      continue;
    }
    if (entry.alignedPage > highWater) {
      highWaterByDoc.set(docKey, entry.alignedPage);
    }
  }

  // 第二轮夹心规则：间距 ≤ 2 块且被同文档同页高置信段夹住的低置信块承接该页
  for (let i = 0; i < M; i += 1) {
    if (results[i]!.alignedPage !== null) continue;
    let left = i - 1;
    while (left >= 0 && results[left]!.reason !== "dp") left -= 1;
    let right = i + 1;
    while (right < M && results[right]!.reason !== "dp") right += 1;
    if (
      left >= 0 &&
      right < M &&
      right - left - 1 <= 2 &&
      results[left]!.alignedPage !== null &&
      results[left]!.alignedPage === results[right]!.alignedPage &&
      (results[left]!.alignedDocumentId ?? null) === (results[right]!.alignedDocumentId ?? null)
    ) {
      results[i] = {
        ...results[i]!,
        alignedPage: results[left]!.alignedPage,
        alignedDocumentId: results[left]!.alignedDocumentId ?? null,
        reason: "sandwich",
      };
    }
  }

  // 可选 fastChat 模糊边界消歧（单文档上限 8 处，异常静默回退 DP 原结果）
  let llmDisambiguatedCount = 0;
  if (options.llmDisambiguate && options.fastChat && P >= 2 && maxLlmDisambig > 0) {
    const pageIndexByKey = new Map(
      pages.map((p, idx) => [`${p.documentId ?? "__single__"}:${p.page}`, idx]),
    );
    for (let i = 0; i < M && llmDisambiguatedCount < maxLlmDisambig; i += 1) {
      const entry = results[i]!;
      if (entry.reason !== "dp" || entry.alignedPage === null) continue;
      if (entry.rawScore < minConfidence || entry.rawScore >= 0.25) continue;

      const winRow = windowScores[i]!;
      const targetDocKey = entry.alignedDocumentId ?? "__single__";
      const ranked = pages
        .map((page, idx) => ({ idx, page, score: winRow[idx]! }))
        .filter((item) => !item.page.isEmpty && (item.page.documentId ?? "__single__") === targetDocKey)
        .sort((a, b) => b.score - a.score);
      if (ranked.length < 2) continue;
      const top1 = ranked[0]!;
      const top2 = ranked[1]!;
      if (top1.score - top2.score >= 0.04) continue;

      const chosenPage = await disambiguateWithFastChat(
        options.fastChat,
        entry.block.text,
        top1.page,
        top2.page,
      );
      const chosenKey = chosenPage !== null ? `${targetDocKey}:${chosenPage}` : "";
      if (chosenPage !== null && pageIndexByKey.has(chosenKey)) {
        const chosenIdx = pageIndexByKey.get(chosenKey)!;
        results[i] = {
          ...entry,
          alignedPage: chosenPage,
          alignedDocumentId: pages[chosenIdx]!.documentId,
          rawScore: Math.max(entry.rawScore, selfScores[i]![chosenIdx]!),
          reason: "llm",
        };
        llmDisambiguatedCount += 1;
      }
    }
  }

  const aligned = results.filter((item) => item.alignedPage !== null);
  const avgConfidence =
    aligned.length > 0
      ? Math.round(
          (aligned.reduce((sum, item) => sum + item.rawScore, 0) / aligned.length) * 10_000,
        ) / 10_000
      : 0;

  return {
    blocks: results,
    totalBlocks: blocks.length,
    alignedBlocks: aligned.length,
    avgConfidence,
    llmDisambiguatedCount,
    backtrackAnomalies,
  };
}

function hashText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 24);
}

export interface ChunkTranscriptOptions {
  linkedDocumentId: string | null;
  minChars?: number;
  maxChars?: number;
}

/**
 * 将对齐后的转录块合并为 350–750 字 chunk：
 * - 不跨对齐页码边界，也不跨对齐/未对齐状态边界；
 * - 未对齐块严格保持 `alignedDocumentId = null`、`pageStart = 1, pageEnd = 1`；
 * - 保留首尾时间戳 `timeStartSec` / `timeEndSec`。
 */
export function chunkTranscriptBlocks(
  alignedBlocks: readonly AlignedBlockResult[],
  options: ChunkTranscriptOptions,
): ChunkDraft[] {
  const minChars = options.minChars ?? 350;
  const maxChars = options.maxChars ?? 750;
  const drafts: ChunkDraft[] = [];

  let buffer: AlignedBlockResult[] = [];
  let charCount = 0;

  const flush = (): void => {
    if (buffer.length === 0) return;
    const text = buffer
      .map((item) => item.block.text.trim())
      .filter((t) => t.length > 0)
      .join("\n");
    if (text.length === 0) {
      buffer = [];
      charCount = 0;
      return;
    }
    const alignedPage = buffer[0]!.alignedPage;
    const alignedDocId =
      alignedPage !== null
        ? (buffer[0]!.alignedDocumentId !== undefined
            ? buffer[0]!.alignedDocumentId
            : options.linkedDocumentId)
        : null;
    let timeStartSec: number | null = null;
    let timeEndSec: number | null = null;
    for (const item of buffer) {
      if (item.block.timeStartSec !== null) {
        if (timeStartSec === null) timeStartSec = item.block.timeStartSec;
      }
      const candidateEnd = item.block.timeEndSec ?? item.block.timeStartSec;
      if (candidateEnd !== null) {
        timeEndSec = timeEndSec === null ? candidateEnd : Math.max(timeEndSec, candidateEnd);
      }
    }

    const page = alignedPage ?? 1;
    drafts.push({
      ordinal: drafts.length,
      pageStart: page,
      pageEnd: page,
      sectionPath: null,
      text,
      tokenCount: estimateTokens(text),
      contentHash: hashText(text),
      sourceKind: "transcript",
      timeStartSec,
      timeEndSec,
      alignedDocumentId: alignedDocId,
    });
    buffer = [];
    charCount = 0;
  };

  for (const item of alignedBlocks) {
    const piece = item.block.text.trim();
    if (!piece) continue;
    if (buffer.length > 0) {
      const prevDocId =
        buffer[0]!.alignedPage !== null
          ? (buffer[0]!.alignedDocumentId !== undefined
              ? buffer[0]!.alignedDocumentId
              : options.linkedDocumentId)
          : null;
      const curDocId =
        item.alignedPage !== null
          ? (item.alignedDocumentId !== undefined
              ? item.alignedDocumentId
              : options.linkedDocumentId)
          : null;
      const sameTarget = buffer[0]!.alignedPage === item.alignedPage && prevDocId === curDocId;
      const wouldExceed = charCount >= minChars && charCount + 1 + piece.length > maxChars;
      const alreadyFull = charCount >= maxChars;
      if (!sameTarget || wouldExceed || alreadyFull) {
        flush();
      }
    }
    buffer.push(item);
    charCount += (buffer.length > 1 ? 1 : 0) + piece.length;
  }
  flush();

  return drafts;
}
