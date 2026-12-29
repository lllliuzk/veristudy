import type { CitationClaim } from "../retrieval/citation.js";

const MARKER_START = "[[cite:";
const MARKER_END = "]]";
const BRACKET_SEPARATOR_PATTERN = /^[\s、,，;；/·]$/u;
const MAX_PENDING_BRACKET_LEN = 16;

function isOpenBracket(char: string): boolean {
  return char === "(" || char === "（";
}

function isCloseBracket(char: string): boolean {
  return char === ")" || char === "）";
}

export interface ParsedCitation {
  claim: CitationClaim;
  raw: string;
  /** 标记在剥离标记后的正文中的字符偏移（ADR-015）。 */
  offset: number;
}

export interface CitationParseResult {
  /** 不应进入正文的文本（已剥离完整标记）。 */
  text: string;
  citations: ParsedCitation[];
}

/**
 * 流式引用标记解析器（ADR-007 / ADR-015 / ADR-024）。
 *
 * - 支持 `[[cite:chunkId|quote]]` 及 Markdown 表格转义 `[[cite:chunkId\|quote]]`；
 * - 前缀缓冲保证半截标记绝不泄漏到正文；
 * - 剥离标记后自动清理仅包裹引用标记与顿号/逗号的残留空括号 `（）` / `()` / `（、）`，
 *   并同步平移偏移量使其与最终正文坐标严格一致。
 */
export class CitationStreamParser {
  private buffer = "";
  private emittedLength = 0;
  private pendingBracket = "";
  private bracketStartEmitted = 0;
  private bracketSawCite = false;
  private bracketCitationIndices: number[] = [];
  private readonly citations: ParsedCitation[] = [];
  private readonly malformed: string[] = [];

  feed(chunk: string): CitationParseResult {
    this.buffer += chunk;
    let text = "";
    for (;;) {
      const start = this.buffer.indexOf(MARKER_START);
      if (start < 0) {
        const safe = this.emitSafe(this.buffer, true);
        text += this.emitTextSegment(safe);
        this.buffer = this.holdPartialMarker();
        break;
      }
      const before = this.buffer.slice(0, start);
      text += this.emitTextSegment(before);
      const end = this.buffer.indexOf(MARKER_END, start + MARKER_START.length);
      if (end < 0) {
        this.buffer = this.buffer.slice(start);
        break;
      }
      const raw = this.buffer.slice(start, end + MARKER_END.length);
      const currentOffset = this.emittedLength + this.pendingBracket.length;
      const parsed = this.parseMarker(raw, currentOffset);
      if (parsed) {
        this.citations.push(parsed);
        if (this.pendingBracket.length > 0) {
          this.bracketSawCite = true;
          this.bracketCitationIndices.push(this.citations.length - 1);
        }
      } else {
        this.malformed.push(raw);
        if (this.pendingBracket.length > 0) {
          this.bracketSawCite = true;
        }
      }
      this.buffer = this.buffer.slice(end + MARKER_END.length);
    }
    return { text, citations: [...this.citations] };
  }

  finish(): CitationParseResult {
    let text = "";
    // 未闭合的标记（或标记前缀）不进入正文：宁可丢掉，也不把协议泄漏给用户。
    if (this.buffer.length > 0 && MARKER_START.startsWith(this.buffer)) {
      this.malformed.push(this.buffer);
      this.buffer = "";
    } else if (this.buffer.startsWith(MARKER_START)) {
      this.malformed.push(this.buffer);
      this.buffer = "";
    } else if (this.buffer.length > 0) {
      const tail = this.buffer;
      this.buffer = "";
      text += this.emitTextSegment(tail);
    }
    if (this.pendingBracket.length > 0) {
      text += this.flushPendingBracket();
    }
    return { text, citations: [...this.citations] };
  }

  getMalformed(): string[] {
    return [...this.malformed];
  }

  private flushPendingBracket(): string {
    const flushed = this.pendingBracket;
    this.pendingBracket = "";
    this.bracketSawCite = false;
    this.bracketCitationIndices = [];
    this.emittedLength += flushed.length;
    return flushed;
  }

  private emitTextSegment(segment: string): string {
    if (segment.length === 0) return "";
    // 快速路径：无挂起括号且本段不含左括号时直接透传
    if (this.pendingBracket.length === 0 && !segment.includes("(") && !segment.includes("（")) {
      this.emittedLength += segment.length;
      return segment;
    }

    let out = "";
    for (let index = 0; index < segment.length; index += 1) {
      const char = segment[index]!;
      if (this.pendingBracket.length === 0) {
        if (isOpenBracket(char)) {
          this.pendingBracket = char;
          this.bracketStartEmitted = this.emittedLength;
          this.bracketSawCite = false;
          this.bracketCitationIndices = [];
        } else {
          out += char;
          this.emittedLength += 1;
        }
        continue;
      }

      if (isCloseBracket(char)) {
        if (this.bracketSawCite) {
          // 仅包裹引用标记与分隔顿号/逗号的残留空括号：整组丢弃并同步平移相关引用偏移。
          for (const citeIdx of this.bracketCitationIndices) {
            const item = this.citations[citeIdx];
            if (item) {
              item.offset = this.bracketStartEmitted;
              item.claim.offset = this.bracketStartEmitted;
            }
          }
          this.pendingBracket = "";
          this.bracketSawCite = false;
          this.bracketCitationIndices = [];
        } else {
          out += this.flushPendingBracket();
          out += char;
          this.emittedLength += 1;
        }
        continue;
      }

      if (
        BRACKET_SEPARATOR_PATTERN.test(char) &&
        this.pendingBracket.length < MAX_PENDING_BRACKET_LEN
      ) {
        this.pendingBracket += char;
        continue;
      }

      // 括号内出现实质正文：原样刷出挂起括号，当前字符继续按常态处理
      out += this.flushPendingBracket();
      if (isOpenBracket(char)) {
        this.pendingBracket = char;
        this.bracketStartEmitted = this.emittedLength;
        this.bracketSawCite = false;
        this.bracketCitationIndices = [];
      } else {
        out += char;
        this.emittedLength += 1;
      }
    }
    return out;
  }

  private emitSafe(text: string, holdPartial: boolean): string {
    if (!holdPartial) return text;
    // 末尾可能是 MARKER_START 的前缀，保留等待下一个 token。
    for (let length = Math.min(MARKER_START.length - 1, text.length); length > 0; length -= 1) {
      const suffix = text.slice(text.length - length);
      if (MARKER_START.startsWith(suffix)) {
        this.buffer = suffix;
        return text.slice(0, text.length - length);
      }
    }
    this.buffer = "";
    return text;
  }

  private holdPartialMarker(): string {
    return this.buffer;
  }

  private parseMarker(raw: string, offset: number): ParsedCitation | null {
    const inner = raw.slice(MARKER_START.length, -MARKER_END.length);
    const separator = inner.indexOf("|");
    if (separator <= 0) return null;
    // ADR-024 / I-30：还原 Markdown 表格单元格内转义的 `\|`（如 `[[cite:doc_x_v1_001\|摘句]]`）
    const chunkId = inner.slice(0, separator).replace(/\\+$/u, "").trim();
    const quote = inner.slice(separator + 1).replace(/\\\|/gu, "|").trim();
    if (chunkId.length === 0 || quote.length === 0) return null;
    return { claim: { chunkId, quote, offset }, raw, offset };
  }
}

/**
 * 一次性解析权威正文：剥离引用标记、trim 首尾空白，并同步平移引用偏移量使其与最终正文坐标严格对齐（ADR-015）。
 */
export function parseCitationsWithOffsets(raw: string): {
  text: string;
  citations: CitationClaim[];
  malformed: string[];
} {
  const parser = new CitationStreamParser();
  const head = parser.feed(raw).text;
  const tail = parser.finish();
  const full = `${head}${tail.text}`;
  const leadingTrim = full.length - full.trimStart().length;
  const trimmed = full.trim();
  const citations: CitationClaim[] = tail.citations.map((item) => {
    const adjusted = Math.max(0, Math.min(trimmed.length, item.offset - leadingTrim));
    return {
      chunkId: item.claim.chunkId,
      quote: item.claim.quote,
      offset: adjusted,
    };
  });
  return {
    text: trimmed,
    citations,
    malformed: parser.getMalformed(),
  };
}
