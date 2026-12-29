import { createHash } from "node:crypto";

import { estimateTokens } from "@study-agent/shared";

import type {
  ChunkDraft,
  ExtractedOutlineEntry,
  ExtractedPage,
} from "./types.js";

const MIN_CHARS = 400;
const MAX_CHARS = 800;
const TARGET_CHARS = 600;
const OVERLAP_CHARS = 100;
const MIN_OVERLAP_CHARS = 80;
const MAX_OVERLAP_CHARS = 120;

interface PageSpan {
  page: number;
  start: number;
  end: number;
}

interface Heading {
  offset: number;
  text: string;
}

function normalizePageText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function pageAt(spans: readonly PageSpan[], offset: number): number {
  for (const span of spans) {
    if (offset < span.end) return span.page;
  }
  return spans.at(-1)?.page ?? 1;
}

const LATIN_WORD_CHAR = /[A-Za-z0-9_]/;

function isLatinWordChar(char: string | undefined): boolean {
  return char !== undefined && LATIN_WORD_CHAR.test(char);
}

function isSentenceEndAt(text: string, index: number): boolean {
  const char = text[index];
  if (char === "。" || char === "！" || char === "？" || char === "；") {
    return true;
  }
  if (char === "." || char === "!" || char === "?" || char === ";") {
    const next = text[index + 1];
    return next === undefined || /\s/.test(next);
  }
  return false;
}

/**
 * 若切分点恰好落在英文单词或连续数字标识符内部，吸附到 `[minPos, maxPos]` 内最近的词界（ADR-024 / I-27）。
 */
function snapToWordBoundary(
  text: string,
  pos: number,
  minPos: number,
  maxPos: number,
): number {
  if (pos <= minPos || pos >= maxPos) return pos;
  if (!isLatinWordChar(text[pos - 1]) || !isLatinWordChar(text[pos])) {
    return pos;
  }

  let left = pos;
  while (left > minPos && isLatinWordChar(text[left - 1])) {
    left -= 1;
  }
  const leftValid = left > minPos && !isLatinWordChar(text[left - 1]);

  let right = pos;
  while (right < maxPos && isLatinWordChar(text[right])) {
    right += 1;
  }
  const rightValid = right < maxPos && !isLatinWordChar(text[right]);

  if (leftValid && rightValid) {
    return pos - left <= right - pos ? left : right;
  }
  if (leftValid) return left;
  if (rightValid) return right;
  return pos;
}

function skipLeadingWhitespace(text: string, pos: number, limit: number): number {
  let cursor = pos;
  while (cursor < limit && /\s/.test(text[cursor]!)) {
    cursor += 1;
  }
  return cursor;
}

/**
 * 窗口内切块结束边界优先级（ADR-024 / I-27）：
 * 1. 段落/页空行 `\n\n` 或句末标点（`。！？；` 或英文 `.!?;` + 空白），取最贴近上限者保持 400–800 块长稳定；
 * 2. 单换行 `\n`（兼容无句号 PPT 要点）；
 * 3. 空白词界 `/\s/`（防止腰斩英文单词）。
 */
function findBoundary(text: string, lower: number, upper: number): number | null {
  for (let index = upper - 1; index >= lower; index -= 1) {
    if (text[index] === "\n" && text[index - 1] === "\n") {
      return index + 1;
    }
    if (isSentenceEndAt(text, index)) {
      return index + 1;
    }
  }
  for (let index = upper - 1; index >= lower; index -= 1) {
    if (text[index] === "\n") {
      return index + 1;
    }
  }
  for (let index = upper - 1; index >= lower; index -= 1) {
    if (/\s/.test(text[index]!)) {
      return index + 1;
    }
  }
  return null;
}

/**
 * 计算下一块的重叠起点 `next`（ADR-024 / I-27）：
 * 在规范重叠区间 `[end - 120, end - 80]` 内按 `段落/页空行 \n\n → 句末标点 → 换行 \n → 空白词界`
 * 选取距离 `end - OVERLAP_CHARS` 最近的自然边界；无命中时向外吸附到最近的空白/词界，杜绝半截英文残词开头。
 */
function findOverlapStart(text: string, start: number, end: number): number {
  const target = Math.max(start + 1, end - OVERLAP_CHARS);

  const searchInWindow = (minPos: number, maxPos: number): number | null => {
    const pickClosest = (candidates: readonly number[]): number | null => {
      let best: number | null = null;
      let bestDist = Number.POSITIVE_INFINITY;
      for (const rawPos of candidates) {
        const aligned = skipLeadingWhitespace(text, rawPos, end);
        if (aligned <= start || aligned >= end) continue;
        const dist = Math.abs(aligned - target);
        if (dist < bestDist) {
          bestDist = dist;
          best = aligned;
        }
      }
      return best;
    };

    const paragraphStarts: number[] = [];
    const sentenceStarts: number[] = [];
    const lineStarts: number[] = [];
    const wordStarts: number[] = [];

    for (let index = minPos; index <= maxPos; index += 1) {
      if (text[index] === "\n" && text[index - 1] === "\n") {
        paragraphStarts.push(index + 1);
      } else if (isSentenceEndAt(text, index)) {
        sentenceStarts.push(index + 1);
      } else if (text[index] === "\n") {
        lineStarts.push(index + 1);
      } else if (/\s/.test(text[index]!)) {
        wordStarts.push(index + 1);
      }
    }

    return (
      pickClosest(paragraphStarts) ??
      pickClosest(sentenceStarts) ??
      pickClosest(lineStarts) ??
      pickClosest(wordStarts)
    );
  };

  const primary = searchInWindow(
    Math.max(start + 1, end - MAX_OVERLAP_CHARS),
    Math.max(start + 1, end - MIN_OVERLAP_CHARS),
  );
  if (primary !== null) return primary;

  const wider = searchInWindow(
    Math.max(start + 1, end - 140),
    Math.max(start + 1, end - 60),
  );
  if (wider !== null) return wider;

  const snapped = snapToWordBoundary(
    text,
    target,
    Math.max(start + 1, end - 160),
    Math.max(start + 1, end - 1),
  );
  const aligned = skipLeadingWhitespace(text, snapped, end);
  return aligned > start && aligned < end ? aligned : end;
}

function sectionPathAt(headings: readonly Heading[], offset: number): string | null {
  let current: string | null = null;
  for (const heading of headings) {
    if (heading.offset > offset) break;
    current = heading.text;
  }
  return current;
}

/**
 * 计算区间 [start, end) 归属的章节路径：
 * 滚动重叠（OVERLAP_CHARS）会使新章节起始块携带上一页末尾 ~100 字，导致 start 落在标题之前；
 * 若块内出现新标题且位于重叠窗口内（或新节覆盖了该块至少一半篇幅），归入该新标题。
 */
function sectionPathForSpan(
  headings: readonly Heading[],
  start: number,
  end: number,
): string | null {
  let candidate: Heading | null = null;
  for (const heading of headings) {
    if (heading.offset < start) continue;
    if (heading.offset >= end) break;
    const beforeLen = heading.offset - start;
    const afterLen = end - heading.offset;
    if (beforeLen <= OVERLAP_CHARS + 30 || afterLen >= beforeLen) {
      candidate = heading;
    }
  }
  return candidate ? candidate.text : sectionPathAt(headings, start);
}

function hashText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 24);
}

export interface ChunkPagesOptions {
  /** PDF 内置书签（按页码映射 section_path；Markdown `#` 标题存在时优先用 `#` 标题）。 */
  outline?: readonly ExtractedOutlineEntry[];
}

/**
 * 按 400–800 字符、80–120 重叠切块；记录 chunk 覆盖的页码范围。
 * 输入为 PDF / Markdown 抽取后的页面数组，不跨文档。
 */
export function chunkPages(
  pages: readonly ExtractedPage[],
  options: ChunkPagesOptions = {},
): ChunkDraft[] {
  const spans: PageSpan[] = [];
  const headings: Heading[] = [];
  let fullText = "";

  for (const page of pages) {
    const text = normalizePageText(page.text);
    if (text.length === 0) {
      spans.push({ page: page.page, start: fullText.length, end: fullText.length });
      continue;
    }
    if (fullText.length > 0) fullText += "\n\n";
    const start = fullText.length;
    for (const match of text.matchAll(/^#{1,6}\s+(.+)$/gm)) {
      const offset = start + (match.index ?? 0);
      headings.push({ offset, text: (match[1] ?? "").trim() });
    }
    fullText += text;
    spans.push({ page: page.page, start, end: fullText.length });
  }

  if (headings.length === 0 && options.outline && options.outline.length > 0) {
    for (const entry of options.outline) {
      const title = entry.title.trim();
      if (!title) continue;
      const span =
        spans.find((item) => item.page === entry.page) ??
        spans.find((item) => item.page >= entry.page);
      if (span) {
        headings.push({ offset: span.start, text: title });
      }
    }
    headings.sort((left, right) => left.offset - right.offset);
  }

  if (fullText.trim().length === 0) return [];
  if (spans.length === 0) spans.push({ page: 1, start: 0, end: fullText.length });

  const drafts: ChunkDraft[] = [];
  let start = 0;
  let ordinal = 0;
  const total = fullText.length;

  while (start < total) {
    const remaining = total - start;
    let end: number;

    if (remaining <= MAX_CHARS) {
      end = total;
    } else if (remaining < MIN_CHARS + OVERLAP_CHARS) {
      const midLower = Math.max(start + 200, Math.floor(start + remaining * 0.35));
      const midUpper = Math.min(total, Math.ceil(start + remaining * 0.65));
      const midNatural = findBoundary(fullText, midLower, midUpper);
      end =
        midNatural ??
        snapToWordBoundary(
          fullText,
          start + Math.floor(remaining / 2),
          start + 1,
          total - 1,
        );
    } else {
      const lower = start + MIN_CHARS;
      const upper = Math.min(start + MAX_CHARS, total);
      const natural = findBoundary(fullText, lower, upper);
      end =
        natural ??
        snapToWordBoundary(
          fullText,
          Math.min(start + TARGET_CHARS, total),
          lower,
          upper,
        );
      if (end - start < MIN_CHARS) {
        end = snapToWordBoundary(
          fullText,
          Math.min(start + MIN_CHARS, total),
          start + 1,
          upper,
        );
      }
      if (end - start > MAX_CHARS) {
        end = snapToWordBoundary(
          fullText,
          start + MAX_CHARS,
          lower,
          start + MAX_CHARS,
        );
      }
    }

    if (end <= start) break;
    const rawText = fullText.slice(start, end).trim();
    if (rawText.length > 0) {
      drafts.push({
        ordinal,
        pageStart: pageAt(spans, start),
        pageEnd: pageAt(spans, Math.max(start, end - 1)),
        sectionPath: sectionPathForSpan(headings, start, end),
        text: rawText,
        tokenCount: estimateTokens(rawText),
        contentHash: hashText(rawText),
      });
      ordinal += 1;
    }

    if (end >= total) break;
    let next = findOverlapStart(fullText, start, end);
    if (next <= start) next = skipLeadingWhitespace(fullText, end, total);
    // 避免留下一个不足 400 字的尾块：能在 800 内一次收完就收完。
    if (total - next < MIN_CHARS && total - start <= MAX_CHARS) {
      const tail = fullText.slice(start).trim();
      if (tail.length > 0) {
        if (drafts.length > 0 && drafts.at(-1)?.text === tail) break;
        drafts.push({
          ordinal,
          pageStart: pageAt(spans, start),
          pageEnd: pageAt(spans, total - 1),
          sectionPath: sectionPathForSpan(headings, start, total),
          text: tail,
          tokenCount: estimateTokens(tail),
          contentHash: hashText(tail),
        });
      }
      break;
    }
    start = next;
  }

  return drafts;
}
