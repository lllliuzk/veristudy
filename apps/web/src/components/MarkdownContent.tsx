import {
  cloneElement,
  Fragment,
  isValidElement,
  memo,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";

import katex from "katex";

import { locateQuoteInRuns, type RunHighlightRange } from "@study-agent/shared";

import { CheckIcon, CopyIcon } from "./Icons";

/**
 * 校验 Markdown 链接协议安全性：
 * 只放行 http / https 与站内单斜杠相对路径（如 /api/documents/...），
 * 拦截 javascript: / data: / vbscript: / 协议相对路径 //。
 */
export function isSafeHref(rawHref: string): boolean {
  const href = rawHref.trim();
  if (!href) return false;
  if (href.startsWith("/") && !href.startsWith("//")) return true;
  try {
    const parsed = new URL(href);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** 正文行内引用角标元数据（与底部来源芯片和右侧依据解耦，ADR-026）。 */
export interface InlineCitationMarker {
  /** 1-based 展示序号，与底部来源芯片及右侧依据一致。 */
  index: number;
  /** 对应 GroupedCitation.key，用于同位去重与点击回查。 */
  groupKey: string;
  documentTitle: string;
  pageLabel: string;
  quote: string;
  isTranscript?: boolean;
}

export interface InlineCitationPlacement {
  /** 在当前 Markdown 片段中的字符偏移。 */
  offset: number;
  markers: readonly InlineCitationMarker[];
}

const CITE_SENTINEL_PREFIX = "\uE000CITE:";
const CITE_SENTINEL_SUFFIX = "\uE001";
const CITE_SENTINEL_STRIP_RE = /\uE000CITE:\d+\uE001/gu;
const CITE_SENTINEL_MATCH_RE = /\uE000CITE:(\d+)\uE001/gu;

interface TextSpan {
  start: number;
  end: number;
}

/** 扫描不应被插入引用角标打断的代码/数学公式区间。 */
function findProtectedSpans(content: string): TextSpan[] {
  const spans: TextSpan[] = [];
  const length = content.length;
  let i = 0;

  while (i < length) {
    // 1. 行首围栏代码块（``` 或 ~~~）
    const atLineStart = i === 0 || content[i - 1] === "\n";
    if (atLineStart) {
      let ws = i;
      while (ws < length && (content[ws] === " " || content[ws] === "\t")) ws += 1;
      const ch = content[ws];
      if (ch === "`" || ch === "~") {
        let count = 0;
        while (ws + count < length && content[ws + count] === ch) count += 1;
        if (count >= 3) {
          const fence = ch.repeat(count);
          const firstNl = content.indexOf("\n", ws + count);
          if (firstNl < 0) {
            spans.push({ start: i, end: length });
            break;
          }
          let cursor = firstNl + 1;
          let endPos = length;
          while (cursor < length) {
            const nl = content.indexOf("\n", cursor);
            const lineEnd = nl < 0 ? length : nl;
            const lineText = content.slice(cursor, lineEnd).trim();
            if (lineText === fence) {
              endPos = nl < 0 ? length : nl + 1;
              break;
            }
            if (nl < 0) break;
            cursor = nl + 1;
          }
          spans.push({ start: i, end: endPos });
          i = endPos;
          continue;
        }
      }
    }

    // 2. 行内代码 `...`
    if (content[i] === "`") {
      const close = content.indexOf("`", i + 1);
      const nl = content.indexOf("\n", i + 1);
      if (close > i + 1 && (nl < 0 || close < nl)) {
        spans.push({ start: i, end: close + 1 });
        i = close + 1;
        continue;
      }
    }

    // 3. 块级公式 $$...$$
    if (content[i] === "$" && content[i + 1] === "$") {
      const close = content.indexOf("$$", i + 2);
      if (close >= i + 2) {
        spans.push({ start: i, end: close + 2 });
        i = close + 2;
        continue;
      }
    }

    // 4. LaTeX 块级 \[...\] 与行内 \(...\)
    if (content[i] === "\\" && content[i + 1] === "[") {
      const close = content.indexOf("\\]", i + 2);
      if (close >= i + 2) {
        spans.push({ start: i, end: close + 2 });
        i = close + 2;
        continue;
      }
    }
    if (content[i] === "\\" && content[i + 1] === "(") {
      const close = content.indexOf("\\)", i + 2);
      const nl = content.indexOf("\n", i + 2);
      if (close >= i + 2 && (nl < 0 || close < nl)) {
        spans.push({ start: i, end: close + 2 });
        i = close + 2;
        continue;
      }
    }

    // 5. 行内公式 $...$
    if (
      content[i] === "$" &&
      content[i - 1] !== "\\" &&
      content[i + 1] !== "$" &&
      content[i + 1] !== undefined &&
      !/\s/u.test(content[i + 1]!)
    ) {
      let j = i + 1;
      let matchedEnd = -1;
      while (j < length && content[j] !== "\n") {
        if (content[j] === "\\" && j + 1 < length) {
          j += 2;
          continue;
        }
        if (
          content[j] === "$" &&
          content[j - 1] !== undefined &&
          !/\s/u.test(content[j - 1]!) &&
          (content[j + 1] === undefined || !/[0-9$]/u.test(content[j + 1]!))
        ) {
          matchedEnd = j + 1;
          break;
        }
        j += 1;
      }
      if (matchedEnd > i + 1) {
        spans.push({ start: i, end: matchedEnd });
        i = matchedEnd;
        continue;
      }
    }

    i += 1;
  }

  return spans;
}

function snapOffsetOutOfSpans(offset: number, spans: readonly TextSpan[], maxLen: number): number {
  let pos = Math.max(0, Math.min(maxLen, Math.floor(offset)));
  for (const span of spans) {
    if (pos > span.start && pos < span.end) {
      pos = Math.min(maxLen, span.end);
    }
  }
  return pos;
}

/**
 * 在不破坏 Markdown 代码块、行内代码与 KaTeX 公式的前提下，按精确偏移注入私有区引用占位符（ADR-026）。
 */
export function injectCitationSentinels(
  content: string,
  placements: readonly InlineCitationPlacement[] | undefined,
): { text: string; markersBySlot: Map<number, InlineCitationMarker[]> } {
  const markersBySlot = new Map<number, InlineCitationMarker[]>();
  if (!placements || placements.length === 0 || content.length === 0) {
    return { text: content, markersBySlot };
  }

  const protectedSpans = findProtectedSpans(content);
  const byOffset = new Map<number, InlineCitationMarker[]>();

  for (const placement of placements) {
    if (!Number.isFinite(placement.offset) || placement.markers.length === 0) continue;
    const safeOffset = snapOffsetOutOfSpans(placement.offset, protectedSpans, content.length);
    const bucket = byOffset.get(safeOffset) ?? [];
    for (const marker of placement.markers) {
      if (!bucket.some((existing) => existing.groupKey === marker.groupKey)) {
        bucket.push(marker);
      }
    }
    bucket.sort((left, right) => left.index - right.index);
    byOffset.set(safeOffset, bucket);
  }

  if (byOffset.size === 0) {
    return { text: content, markersBySlot };
  }

  const sortedOffsets = [...byOffset.keys()].sort((left, right) => left - right);
  const slotByOffset = new Map<number, number>();
  sortedOffsets.forEach((offset, slot) => {
    slotByOffset.set(offset, slot);
    markersBySlot.set(slot, byOffset.get(offset)!);
  });

  // 从后向前插入，避免平移前置偏移
  let injected = content;
  for (let idx = sortedOffsets.length - 1; idx >= 0; idx -= 1) {
    const offset = sortedOffsets[idx]!;
    const slot = slotByOffset.get(offset)!;
    const sentinel = `${CITE_SENTINEL_PREFIX}${slot}${CITE_SENTINEL_SUFFIX}`;
    injected = `${injected.slice(0, offset)}${sentinel}${injected.slice(offset)}`;
  }

  return { text: injected, markersBySlot };
}

const MAX_MATH_CACHE_ENTRIES = 256;
const mathHtmlCache = new Map<string, string | null>();

/**
 * 本地离线 KaTeX 渲染（MIT 本地打包，零外网请求，trust: false 防注入，异常安全回退源码）。
 * 带 256 条模块级 LRU 缓存，避免高频流式刷新时对同一公式重复同步编译。
 */
export function renderMathToHtml(expression: string, displayMode: boolean): string | null {
  const trimmed = expression.trim();
  if (!trimmed) return null;
  const cacheKey = `${displayMode ? "1" : "0"}:${trimmed}`;
  if (mathHtmlCache.has(cacheKey)) {
    const cached = mathHtmlCache.get(cacheKey) ?? null;
    mathHtmlCache.delete(cacheKey);
    mathHtmlCache.set(cacheKey, cached);
    return cached;
  }
  let html: string | null = null;
  try {
    html = katex.renderToString(trimmed, {
      displayMode,
      throwOnError: false,
      strict: "ignore",
      trust: false,
      output: "htmlAndMathml",
    });
  } catch {
    html = null;
  }
  mathHtmlCache.set(cacheKey, html);
  if (mathHtmlCache.size > MAX_MATH_CACHE_ENTRIES) {
    const oldest = mathHtmlCache.keys().next().value;
    if (oldest !== undefined) mathHtmlCache.delete(oldest);
  }
  return html;
}

function InlineMath({ expression }: { expression: string }) {
  const html = renderMathToHtml(expression, false);
  if (!html) {
    return <code className="md-math-fallback">${expression}$</code>;
  }
  return (
    <span
      className="md-math-inline"
      data-math-mode="inline"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

function DisplayMathBlock({
  expression,
  trailingSlots,
  markersBySlot,
  onOpenCitation,
}: {
  expression: string;
  trailingSlots?: readonly number[];
  markersBySlot: ReadonlyMap<number, InlineCitationMarker[]>;
  onOpenCitation?: (marker: InlineCitationMarker) => void;
}) {
  const html = renderMathToHtml(expression, true);
  const trailingMarkers = (trailingSlots ?? []).flatMap(
    (slot) => markersBySlot.get(slot) ?? [],
  );

  return (
    <div className="md-math-block-wrap">
      {html ? (
        <div
          className="md-math-block"
          data-math-mode="display"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <div className="md-math-block md-math-pending">
          <code>{expression}</code>
        </div>
      )}
      {trailingMarkers.length > 0 && (
        <div className="md-math-block-cites">
          {trailingMarkers.map((marker, idx) => (
            <InlineCitationSup
              key={`dm-${marker.groupKey}-${idx}`}
              marker={marker}
              onOpenCitation={onOpenCitation}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function InlineCitationSup({
  marker,
  onOpenCitation,
}: {
  marker: InlineCitationMarker;
  onOpenCitation?: (marker: InlineCitationMarker) => void;
}) {
  const label = `查看引用 [${marker.index}]：《${marker.documentTitle}》${marker.pageLabel ? ` ${marker.pageLabel}` : ""}`;
  return (
    <span className="inline-cite-wrap">
      <button
        type="button"
        className={`inline-cite-btn${marker.isTranscript ? " inline-cite-btn-transcript" : ""}`}
        aria-label={label}
        data-cite-index={marker.index}
        onClick={(event) => {
          event.stopPropagation();
          onOpenCitation?.(marker);
        }}
      >
        [{marker.index}]
      </button>
      <span className="inline-cite-popover" role="tooltip">
        <span className="inline-cite-popover-head">
          <span className="inline-cite-popover-doc">{marker.documentTitle}</span>
          {marker.pageLabel && (
            <span className="inline-cite-popover-page">{marker.pageLabel}</span>
          )}
        </span>
        {marker.quote && <span className="inline-cite-popover-quote">“{marker.quote}”</span>}
      </span>
    </span>
  );
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy(): Promise<void> {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(code);
        setCopied(true);
        setTimeout(() => setCopied(false), 1_800);
      }
    } catch {
      // 剪贴板权限受限时静默忽略
    }
  }

  return (
    <div className="md-code-wrap">
      <div className="md-code-header">
        <span className="md-code-lang">{lang || "text"}</span>
        <button
          type="button"
          className="md-code-copy-btn"
          aria-label={copied ? "已复制代码" : "复制代码"}
          onClick={() => void handleCopy()}
        >
          {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
          <span>{copied ? "已复制" : "复制代码"}</span>
        </button>
      </div>
      <pre className="md-code-block">
        <code>{code}</code>
      </pre>
    </div>
  );
}

interface RenderInlineContext {
  markersBySlot: ReadonlyMap<number, InlineCitationMarker[]>;
  onOpenCitation?: (marker: InlineCitationMarker) => void;
}

const INLINE_TOKEN_PATTERN =
  /(\uE000CITE:(\d+)\uE001)|(`[^`\n]+`)|(\$\$([^\n]+?)\$\$)|(\\\[([^\n]+?)\\\])|(\\\(([^\n]+?)\\\))|((?<![\\$])\$(?!\s)((?:[^$\n\\]|\\.)+?)(?<!\s)\$(?![0-9$]))|(\[([^\]\n]+)\]\(([^)\s]+)\))|(\*\*\*([^*\n]+)\*\*\*)|(\*\*([^*\n]+)\*\*)|(__(?!\s)([^_\n]+?)(?<!\s)__)|(\*(?!\s)([^*\n]+?)(?<!\s)\*)/gu;

function renderInline(
  text: string,
  keyPrefix: string,
  ctx: RenderInlineContext,
): ReactNode[] {
  if (!text) return [];
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let tokenIndex = 0;

  for (const match of text.matchAll(INLINE_TOKEN_PATTERN)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      nodes.push(text.slice(lastIndex, start));
    }
    const key = `${keyPrefix}-${tokenIndex}`;
    tokenIndex += 1;

    if (match[1] !== undefined) {
      const slot = Number.parseInt(match[2] ?? "", 10);
      const markers = ctx.markersBySlot.get(slot);
      if (markers && markers.length > 0) {
        for (let mIdx = 0; mIdx < markers.length; mIdx += 1) {
          const marker = markers[mIdx]!;
          nodes.push(
            <InlineCitationSup
              key={`${key}-c-${mIdx}`}
              marker={marker}
              onOpenCitation={ctx.onOpenCitation}
            />,
          );
        }
      }
    } else if (match[3] !== undefined) {
      nodes.push(
        <code key={key} className="md-inline-code">
          {match[3].slice(1, -1)}
        </code>,
      );
    } else if (match[4] !== undefined) {
      nodes.push(
        <DisplayMathBlock
          key={key}
          expression={match[5] ?? ""}
          markersBySlot={ctx.markersBySlot}
          onOpenCitation={ctx.onOpenCitation}
        />,
      );
    } else if (match[6] !== undefined) {
      nodes.push(
        <DisplayMathBlock
          key={key}
          expression={match[7] ?? ""}
          markersBySlot={ctx.markersBySlot}
          onOpenCitation={ctx.onOpenCitation}
        />,
      );
    } else if (match[8] !== undefined) {
      nodes.push(<InlineMath key={key} expression={match[9] ?? ""} />);
    } else if (match[10] !== undefined) {
      nodes.push(<InlineMath key={key} expression={match[11] ?? ""} />);
    } else if (match[12] !== undefined) {
      const label = match[13] ?? "";
      const href = match[14] ?? "";
      if (isSafeHref(href)) {
        nodes.push(
          <a key={key} href={href.trim()} target="_blank" rel="noreferrer noopener">
            {renderInline(label, `${key}-l`, ctx)}
          </a>,
        );
      } else {
        nodes.push(match[0]);
      }
    } else if (match[15] !== undefined) {
      nodes.push(
        <strong key={key}>
          <em>{renderInline(match[16] ?? "", `${key}-bi`, ctx)}</em>
        </strong>,
      );
    } else if (match[17] !== undefined) {
      nodes.push(<strong key={key}>{renderInline(match[18] ?? "", `${key}-b`, ctx)}</strong>);
    } else if (match[19] !== undefined) {
      nodes.push(<strong key={key}>{renderInline(match[20] ?? "", `${key}-ub`, ctx)}</strong>);
    } else if (match[21] !== undefined) {
      nodes.push(<em key={key}>{renderInline(match[22] ?? "", `${key}-i`, ctx)}</em>);
    }

    lastIndex = start + match[0].length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function splitTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/u, "").replace(/\|$/u, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const cells = splitTableCells(trimmed);
  return cells.length >= 2 && cells.every((cell) => /^:?-{3,}:?$/u.test(cell));
}

interface ParsedListLine {
  indent: number;
  ordered: boolean;
  start: number;
  content: string;
}

function parseListLine(line: string): ParsedListLine | null {
  const unordered = line.match(/^([ \t]*)[-*+]\s+(.*)$/u);
  if (unordered) {
    const indent = (unordered[1] ?? "").replace(/\t/gu, "  ").length;
    return { indent, ordered: false, start: 1, content: unordered[2] ?? "" };
  }
  const ordered = line.match(/^([ \t]*)(\d+)[.)]\s+(.*)$/u);
  if (ordered) {
    const indent = (ordered[1] ?? "").replace(/\t/gu, "  ").length;
    const start = Number.parseInt(ordered[2] ?? "1", 10);
    return {
      indent,
      ordered: true,
      start: Number.isFinite(start) ? start : 1,
      content: ordered[3] ?? "",
    };
  }
  return null;
}

function measureIndent(line: string): number {
  const match = line.match(/^([ \t]*)/u);
  return (match?.[1] ?? "").replace(/\t/gu, "  ").length;
}

interface ListItemNode {
  lines: string[];
  children: ListBlockNode[];
}

interface ListBlockNode {
  ordered: boolean;
  start: number;
  indent: number;
  items: ListItemNode[];
}

function parseListBlock(
  lines: readonly string[],
  startIndex: number,
  expectedIndent: number,
  expectedOrdered: boolean,
): { node: ListBlockNode; nextIndex: number } {
  const first = parseListLine(lines[startIndex] ?? "");
  const node: ListBlockNode = {
    ordered: expectedOrdered,
    start: first?.start ?? 1,
    indent: expectedIndent,
    items: [],
  };

  let index = startIndex;
  while (index < lines.length) {
    const rawLine = lines[index] ?? "";

    // 跳过单个空行：若下一个非空行仍是同级或更深层级列表项则保持松散列表连续
    if (rawLine.trim().length === 0) {
      let lookahead = index + 1;
      while (lookahead < lines.length && (lines[lookahead] ?? "").trim().length === 0) {
        lookahead += 1;
      }
      const nextParsed = lookahead < lines.length ? parseListLine(lines[lookahead] ?? "") : null;
      if (
        nextParsed &&
        (nextParsed.indent > expectedIndent ||
          (nextParsed.indent === expectedIndent && nextParsed.ordered === expectedOrdered))
      ) {
        index = lookahead;
        continue;
      }
      break;
    }

    const parsed = parseListLine(rawLine);
    if (parsed) {
      if (parsed.indent < expectedIndent) {
        break;
      }
      if (parsed.indent > expectedIndent) {
        const parentItem = node.items[node.items.length - 1];
        if (!parentItem) break;
        const child = parseListBlock(lines, index, parsed.indent, parsed.ordered);
        parentItem.children.push(child.node);
        index = child.nextIndex;
        continue;
      }
      // 同级缩进但有序/无序类型切换：交回外层循环另起列表
      if (parsed.ordered !== expectedOrdered) {
        break;
      }
      node.items.push({ lines: [parsed.content], children: [] });
      index += 1;
      continue;
    }

    // 缩进续行（非新块级元素）归并到当前列表项
    const lineIndent = measureIndent(rawLine);
    const parentItem = node.items[node.items.length - 1];
    if (
      parentItem &&
      lineIndent > expectedIndent &&
      !isBlockStarter(rawLine, lines[index + 1])
    ) {
      parentItem.lines.push(rawLine.trimStart());
      index += 1;
      continue;
    }

    break;
  }

  return { node, nextIndex: index };
}

function renderListNode(
  node: ListBlockNode,
  key: string,
  ctx: RenderInlineContext,
  depth = 0,
): ReactNode {
  const className = depth > 0 ? "md-list md-list-nested" : "md-list";
  const children = node.items.map((item, idx) => (
    <li key={`${key}-li-${idx}`}>
      {item.lines.map((line, lIdx) => (
        <Fragment key={`${key}-li-${idx}-l-${lIdx}`}>
          {lIdx > 0 && <br />}
          {renderInline(line, `${key}-li-${idx}-l-${lIdx}`, ctx)}
        </Fragment>
      ))}
      {item.children.map((subList, subIdx) =>
        renderListNode(subList, `${key}-li-${idx}-sub-${subIdx}`, ctx, depth + 1),
      )}
    </li>
  ));

  if (node.ordered) {
    return (
      <ol key={key} className={className} start={node.start}>
        {children}
      </ol>
    );
  }
  return (
    <ul key={key} className={className}>
      {children}
    </ul>
  );
}

function extractSentinelSlots(text: string): number[] {
  const slots: number[] = [];
  for (const match of text.matchAll(CITE_SENTINEL_MATCH_RE)) {
    const slot = Number.parseInt(match[1] ?? "", 10);
    if (Number.isFinite(slot)) slots.push(slot);
  }
  return slots;
}

function isBlockStarter(line: string, nextLine: string | undefined): boolean {
  const trimmed = line.trimStart();
  if (/^(`{3,}|~{3,})/u.test(trimmed)) return true;
  if (/^\$\$/u.test(trimmed) || /^\\\[/u.test(trimmed)) return true;
  if (/^#{1,6}\s+\S/u.test(trimmed)) return true;
  if (/^(?:-{3,}|\*{3,}|_{3,})\s*$/u.test(trimmed)) return true;
  if (/^>\s?/u.test(trimmed)) return true;
  if (/^[-*+]\s+/u.test(trimmed)) return true;
  if (/^\d+[.)]\s+/u.test(trimmed)) return true;
  if (trimmed.includes("|") && nextLine !== undefined && isTableSeparator(nextLine)) {
    return true;
  }
  return false;
}

function collectTextLeaves(node: ReactNode, leaves: string[]): void {
  if (typeof node === "string") {
    leaves.push(node);
    return;
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      collectTextLeaves(child, leaves);
    }
    return;
  }
  if (isValidElement<{ children?: ReactNode }>(node) && node.props.children !== undefined) {
    collectTextLeaves(node.props.children, leaves);
  }
}

function splitHighlightedText(
  text: string,
  ranges: readonly RunHighlightRange[],
  keyPrefix: string,
): ReactNode[] {
  const parts: ReactNode[] = [];
  let last = 0;
  for (let index = 0; index < ranges.length; index += 1) {
    const range = ranges[index]!;
    const start = Math.max(last, Math.min(text.length, range.start));
    const end = Math.max(start, Math.min(text.length, range.end));
    if (start > last) {
      parts.push(text.slice(last, start));
    }
    if (end > start) {
      parts.push(
        <mark
          key={`${keyPrefix}-m-${index}`}
          className="quote-highlight"
          data-quote-hit="true"
        >
          {text.slice(start, end)}
        </mark>,
      );
    }
    last = end;
  }
  if (last < text.length) {
    parts.push(text.slice(last));
  }
  return parts;
}

function applyHighlightsToNodes(
  node: ReactNode,
  cursor: { index: number },
  rangesByRun: ReadonlyMap<number, RunHighlightRange[]>,
): ReactNode {
  if (typeof node === "string") {
    const runIndex = cursor.index;
    cursor.index += 1;
    const hits = rangesByRun.get(runIndex);
    if (!hits || hits.length === 0) return node;
    return (
      <Fragment key={`hl-run-${runIndex}`}>
        {splitHighlightedText(node, hits, `hl-${runIndex}`)}
      </Fragment>
    );
  }
  if (Array.isArray(node)) {
    return node.map((child) => applyHighlightsToNodes(child, cursor, rangesByRun));
  }
  if (isValidElement<{ children?: ReactNode }>(node) && node.props.children !== undefined) {
    const element = node as ReactElement<{ children?: ReactNode }>;
    return cloneElement(
      element,
      undefined,
      applyHighlightsToNodes(element.props.children, cursor, rangesByRun),
    );
  }
  return node;
}

export interface MarkdownContentProps {
  content: string;
  highlightQuote?: string;
  /** 正文行内 `[1]` 引用角标偏移列表（ADR-026）。 */
  inlineCitations?: readonly InlineCitationPlacement[];
  /** 点击行内引用角标回调。 */
  onOpenCitation?: (marker: InlineCitationMarker) => void;
}

/**
 * 学术级安全 Markdown 渲染器（I-13 / I-42 / ADR-026）：
 * - 纯 React 节点构造（严禁注入用户原始 HTML，阻断 XSS）；
 * - 本地离线 KaTeX 渲染 `$...$` / `\(...\)` 与 `$$...$$` / `\[...\]`（流式半截或非法公式安全回退源码）；
 * - 递归缩进嵌套无序/有序列表、围栏代码块语言头与复制按钮、GFM 表格；
 * - 支持正文行内 `[1]` 引用角标悬浮预览与点击跳页；
 * - 支持 `highlightQuote` 摘句高亮。
 */
export const MarkdownContent = memo(function MarkdownContent({
  content,
  highlightQuote,
  inlineCitations,
  onOpenCitation,
}: MarkdownContentProps) {
  const normalizedContent = content.replace(/\r\n?/gu, "\n");
  const { text: injectedContent, markersBySlot } = injectCitationSentinels(
    normalizedContent,
    inlineCitations,
  );
  const inlineCtx: RenderInlineContext = { markersBySlot, onOpenCitation };

  const lines = injectedContent.split("\n");
  const blocks: ReactNode[] = [];
  let index = 0;
  let blockKey = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";
    const trimmed = line.trimStart();

    if (trimmed.trim().length === 0) {
      index += 1;
      continue;
    }

    // 1. 围栏代码块（``` 或 ~~~，兼容流式未闭合代码块）
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})([^\s`~]*)\s*$/u);
    if (fenceMatch) {
      const fence = fenceMatch[1]!;
      const lang = fenceMatch[2] ?? "";
      const codeLines: string[] = [];
      let trailingSlots: number[] = [];
      index += 1;
      while (index < lines.length) {
        const current = lines[index] ?? "";
        const closeMatch = current
          .trimStart()
          .match(new RegExp(`^${fence.replace(/[-/\\^$*+?.()|[\]{}]/gu, "\\$&")}((?:\\s*\\uE000CITE:\\d+\\uE001)*)\\s*$`, "u"));
        if (closeMatch) {
          trailingSlots = extractSentinelSlots(closeMatch[1] ?? "");
          index += 1;
          break;
        }
        codeLines.push(current.replace(CITE_SENTINEL_STRIP_RE, ""));
        index += 1;
      }
      blocks.push(
        <Fragment key={`b-${blockKey++}`}>
          <CodeBlock lang={lang} code={codeLines.join("\n")} />
          {trailingSlots.length > 0 && (
            <div className="md-math-block-cites">
              {trailingSlots.flatMap((slot) =>
                (markersBySlot.get(slot) ?? []).map((marker, mIdx) => (
                  <InlineCitationSup
                    key={`code-cite-${slot}-${mIdx}`}
                    marker={marker}
                    onOpenCitation={onOpenCitation}
                  />
                )),
              )}
            </div>
          )}
        </Fragment>,
      );
      continue;
    }

    // 2. 块级数学公式（$$ ... $$ 或 \[ ... \]，含单行与多行及流式未闭合兜底）
    const singleDollarMath = trimmed.match(
      /^\$\$(.+?)\$\$((?:\s*\uE000CITE:\d+\uE001)*)\s*$/u,
    );
    if (singleDollarMath) {
      blocks.push(
        <DisplayMathBlock
          key={`b-${blockKey++}`}
          expression={singleDollarMath[1] ?? ""}
          trailingSlots={extractSentinelSlots(singleDollarMath[2] ?? "")}
          markersBySlot={markersBySlot}
          onOpenCitation={onOpenCitation}
        />,
      );
      index += 1;
      continue;
    }

    const singleBracketMath = trimmed.match(
      /^\\\[(.+?)\\\]((?:\s*\uE000CITE:\d+\uE001)*)\s*$/u,
    );
    if (singleBracketMath) {
      blocks.push(
        <DisplayMathBlock
          key={`b-${blockKey++}`}
          expression={singleBracketMath[1] ?? ""}
          trailingSlots={extractSentinelSlots(singleBracketMath[2] ?? "")}
          markersBySlot={markersBySlot}
          onOpenCitation={onOpenCitation}
        />,
      );
      index += 1;
      continue;
    }

    if (trimmed.startsWith("$$") || trimmed.startsWith("\\[")) {
      const isDollar = trimmed.startsWith("$$");
      const openDelim = isDollar ? "$$" : "\\[";
      const closeDelim = isDollar ? "$$" : "\\]";
      const mathLines: string[] = [];
      const firstRest = trimmed.slice(openDelim.length);
      if (firstRest.trim().length > 0) mathLines.push(firstRest);
      index += 1;
      let closed = false;
      let trailingSlots: number[] = [];

      while (index < lines.length) {
        const current = lines[index] ?? "";
        const closeIdx = current.indexOf(closeDelim);
        if (closeIdx >= 0) {
          const beforeClose = current.slice(0, closeIdx);
          if (beforeClose.trim().length > 0) mathLines.push(beforeClose);
          trailingSlots = extractSentinelSlots(current.slice(closeIdx + closeDelim.length));
          closed = true;
          index += 1;
          break;
        }
        mathLines.push(current);
        index += 1;
      }

      const rawExpr = mathLines.join("\n").replace(CITE_SENTINEL_STRIP_RE, "");
      if (closed) {
        blocks.push(
          <DisplayMathBlock
            key={`b-${blockKey++}`}
            expression={rawExpr}
            trailingSlots={trailingSlots}
            markersBySlot={markersBySlot}
            onOpenCitation={onOpenCitation}
          />,
        );
      } else {
        // 流式半截未闭合公式：安全回退原始公式源码不崩溃
        blocks.push(
          <div key={`b-${blockKey++}`} className="md-math-block md-math-pending">
            <code>{`${openDelim}\n${rawExpr}`}</code>
          </div>,
        );
      }
      continue;
    }

    // 3. 水平分隔线
    if (/^(?:-{3,}|\*{3,}|_{3,})\s*$/u.test(trimmed)) {
      blocks.push(<hr key={`b-${blockKey++}`} className="md-hr" />);
      index += 1;
      continue;
    }

    // 4. ATX 标题（# ~ ######）
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/u);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const text = headingMatch[2] ?? "";
      const key = `b-${blockKey++}`;
      const children = renderInline(text, key, inlineCtx);
      if (level <= 2) {
        blocks.push(
          <h3 key={key} className={`md-heading md-h${level}`}>
            {children}
          </h3>,
        );
      } else if (level === 3) {
        blocks.push(
          <h4 key={key} className="md-heading md-h3">
            {children}
          </h4>,
        );
      } else if (level === 4) {
        blocks.push(
          <h5 key={key} className="md-heading md-h4">
            {children}
          </h5>,
        );
      } else {
        blocks.push(
          <h6 key={key} className="md-heading md-h5">
            {children}
          </h6>,
        );
      }
      index += 1;
      continue;
    }

    // 5. 引用块（> ...）
    if (/^>\s?/u.test(trimmed)) {
      const quoteLines: string[] = [];
      while (index < lines.length) {
        const current = (lines[index] ?? "").trimStart();
        if (!/^>\s?/u.test(current)) break;
        quoteLines.push(current.replace(/^>\s?/u, ""));
        index += 1;
      }
      const key = `b-${blockKey++}`;
      blocks.push(
        <blockquote key={key} className="md-quote">
          {quoteLines.map((qLine, qIdx) => (
            <Fragment key={`${key}-${qIdx}`}>
              {qIdx > 0 && <br />}
              {renderInline(qLine, `${key}-${qIdx}`, inlineCtx)}
            </Fragment>
          ))}
        </blockquote>,
      );
      continue;
    }

    // 6. GFM 管道表格
    if (
      trimmed.includes("|") &&
      index + 1 < lines.length &&
      isTableSeparator(lines[index + 1] ?? "")
    ) {
      const headers = splitTableCells(trimmed);
      index += 2;
      const rows: string[][] = [];
      while (index < lines.length) {
        const rowLine = (lines[index] ?? "").trim();
        if (!rowLine || !rowLine.includes("|")) break;
        rows.push(splitTableCells(rowLine));
        index += 1;
      }
      const key = `b-${blockKey++}`;
      blocks.push(
        <div key={key} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {headers.map((header, hIdx) => (
                  <th key={`${key}-th-${hIdx}`}>
                    {renderInline(header, `${key}-th-${hIdx}`, inlineCtx)}
                  </th>
                ))}
              </tr>
            </thead>
            {rows.length > 0 && (
              <tbody>
                {rows.map((row, rIdx) => (
                  <tr key={`${key}-tr-${rIdx}`}>
                    {headers.map((_, cIdx) => (
                      <td key={`${key}-td-${rIdx}-${cIdx}`}>
                        {renderInline(row[cIdx] ?? "", `${key}-td-${rIdx}-${cIdx}`, inlineCtx)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            )}
          </table>
        </div>,
      );
      continue;
    }

    // 7. 递归缩进嵌套无序/有序列表（I-42）
    const listStarter = parseListLine(line);
    if (listStarter) {
      const { node, nextIndex } = parseListBlock(
        lines,
        index,
        listStarter.indent,
        listStarter.ordered,
      );
      blocks.push(renderListNode(node, `b-${blockKey++}`, inlineCtx, 0));
      index = nextIndex;
      continue;
    }

    // 8. 普通段落
    const paraLines: string[] = [line];
    index += 1;
    while (index < lines.length) {
      const next = lines[index] ?? "";
      if (next.trim().length === 0) break;
      if (isBlockStarter(next, lines[index + 1])) break;
      paraLines.push(next);
      index += 1;
    }
    const key = `b-${blockKey++}`;
    blocks.push(
      <p key={key} className="md-p">
        {paraLines.map((pLine, pIdx) => (
          <Fragment key={`${key}-l-${pIdx}`}>
            {pIdx > 0 && <br />}
            {renderInline(pLine, `${key}-l-${pIdx}`, inlineCtx)}
          </Fragment>
        ))}
      </p>,
    );
  }

  const trimmedQuote = highlightQuote?.trim() ?? "";
  if (trimmedQuote.length > 0) {
    const leaves: string[] = [];
    collectTextLeaves(blocks, leaves);
    const ranges = locateQuoteInRuns(leaves, trimmedQuote);
    if (ranges.length > 0) {
      const rangesByRun = new Map<number, RunHighlightRange[]>();
      for (const range of ranges) {
        const list = rangesByRun.get(range.runIndex);
        if (list) list.push(range);
        else rangesByRun.set(range.runIndex, [range]);
      }
      const highlighted = applyHighlightsToNodes(blocks, { index: 0 }, rangesByRun);
      return <div className="md-content">{highlighted}</div>;
    }
  }

  return <div className="md-content">{blocks}</div>;
});
