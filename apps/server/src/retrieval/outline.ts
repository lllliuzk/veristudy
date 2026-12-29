import type { ChunkHit, OutlineSkeleton, OutlineSkeletonPage } from "@study-agent/shared";

import type { Db } from "../db/connection.js";
import {
  listActiveChunksForOutline,
  listFirstActiveChunkPerPage,
  type OutlineChunkRow,
  type OutlinePageChunkRow,
} from "../db/index.js";

const DEFAULT_MAX_SECTIONS = 40;
const DEFAULT_SECTION_CHARS = 160;
const DEFAULT_SKELETON_HEADING_CHARS = 40;

const PURE_PAGE_NUMBER_PATTERN =
  /^(?:[-–—·•]\s*)?(?:p(?:age)?\.?\s*)?\d+(?:\s*[/／]\s*\d+)?(?:\s*[-–—·•])?$/iu;

export interface OutlineOptions {
  /** 最多输出多少个章节条目，默认 40。 */
  maxSections?: number;
  /** 每个条目保留的正文字符数，默认 160。 */
  sectionChars?: number;
}

/** 非负整数收敛；非法值（NaN / Infinity）回退默认值。 */
function toCount(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

/** 超过上限时保留前 sectionChars 个字符，并加省略号标记截断。 */
function truncateText(text: string, sectionChars: number): string {
  if (text.length <= sectionChars) return text;
  return `${text.slice(0, sectionChars)}…`;
}

function normalizeTitle(title: string): string {
  return title.trim().replace(/\s+/gu, " ").toLowerCase();
}

/** 去重键：同一文档同一节只保留首个条目。 */
function sectionKey(documentId: string, sectionPath: string | null): string {
  return `${documentId}\u0000${normalizeTitle(sectionPath ?? "")}`;
}

interface ChunkHeading {
  /** 原始标题（用作 `sectionPath`）。 */
  title: string;
  /** 标题在 chunk 原文中的起始偏移（含 `#` 前缀）。 */
  start: number;
  /** 下一个标题的起始偏移（或 chunk 末尾）。 */
  end: number;
}

/**
 * 从 chunk 原文里抽出 Markdown 标题。
 *
 * 分块是 400–800 字滚动窗口，一个 chunk 里可能包含多个 `##` 小节标题；
 * 只按 `section_path`（chunk 起点所在标题）产出大纲会漏掉后续小节，
 * 所以这里按原文标题补全，仍然只取“标题 + 该节首段”的截断文本。
 */
function chunkHeadings(text: string): ChunkHeading[] {
  const matches = [...text.matchAll(/^#{1,6}[ \t]+(.+)$/gmu)];
  return matches.map((match, index) => ({
    title: (match[1] ?? "").trim(),
    start: match.index ?? 0,
    end: matches[index + 1]?.index ?? text.length,
  }));
}

interface OutlineEntryDraft {
  row: OutlineChunkRow;
  sectionPath: string | null;
  text: string;
}

/** 首、中、尾均匀抽样（保头保尾，保持原顺序）。 */
export function sampleEvenly<T>(items: readonly T[], count: number): T[] {
  if (count <= 0 || items.length === 0) return [];
  if (items.length <= count) return [...items];
  if (count === 1) return [items[0]!];

  const indices: number[] = [];
  const used = new Set<number>();
  for (let slot = 0; slot < count; slot += 1) {
    let target = Math.round((slot * (items.length - 1)) / (count - 1));
    while (used.has(target) && target + 1 < items.length) {
      target += 1;
    }
    while (used.has(target) && target - 1 >= 0) {
      target -= 1;
    }
    if (!used.has(target)) {
      used.add(target);
      indices.push(target);
    }
  }
  indices.sort((left, right) => left - right);
  return indices.map((index) => items[index]!);
}

/**
 * 为多份文档分配大纲槽位（总上限 maxSections）：
 * - 总候选数不超过上限时全量保留；
 * - 超出上限时，每份非空文档保底分配 1–2 槽，剩余槽位按文档候选规模加权分配。
 */
function allocateDocumentQuotas(
  capacities: readonly number[],
  maxSections: number,
): number[] {
  const total = capacities.reduce((sum, count) => sum + count, 0);
  if (total <= maxSections) return [...capacities];

  const quotas = capacities.map(() => 0);
  const nonEmptyIndices = capacities
    .map((count, index) => (count > 0 ? index : -1))
    .filter((index) => index >= 0);
  if (nonEmptyIndices.length === 0) return quotas;

  if (maxSections <= nonEmptyIndices.length) {
    for (let i = 0; i < maxSections; i += 1) {
      const docIndex = nonEmptyIndices[i]!;
      quotas[docIndex] = 1;
    }
    return quotas;
  }

  const floorPerDoc = Math.min(
    2,
    Math.max(1, Math.floor(maxSections / nonEmptyIndices.length)),
  );
  let remaining = maxSections;
  for (const docIndex of nonEmptyIndices) {
    const grant = Math.min(capacities[docIndex]!, floorPerDoc);
    quotas[docIndex] = grant;
    remaining -= grant;
  }

  while (remaining > 0) {
    let bestIndex = -1;
    let bestScore = -1;
    for (const docIndex of nonEmptyIndices) {
      const cap = capacities[docIndex]!;
      const cur = quotas[docIndex]!;
      if (cur >= cap) continue;
      // 按未满足比例优先补齐长文档，使槽位分布与篇幅成正比。
      const ratio = (cap - cur) / cap;
      if (ratio > bestScore) {
        bestScore = ratio;
        bestIndex = docIndex;
      }
    }
    if (bestIndex < 0) break;
    quotas[bestIndex] = quotas[bestIndex]! + 1;
    remaining -= 1;
  }

  return quotas;
}

function buildStructuredEntries(docRows: readonly OutlineChunkRow[]): {
  entries: OutlineEntryDraft[];
  namedSectionCount: number;
} {
  const seen = new Set<string>();
  const namedSections = new Set<string>();
  const entries: OutlineEntryDraft[] = [];

  const push = (row: OutlineChunkRow, sectionPath: string | null, text: string): void => {
    const normalized = sectionPath ? normalizeTitle(sectionPath) : "";
    const effectiveSection = normalized.length > 0 ? sectionPath : null;
    const key = sectionKey(row.documentId, effectiveSection);
    if (seen.has(key)) return;
    seen.add(key);
    if (effectiveSection) namedSections.add(normalized);
    entries.push({ row, sectionPath: effectiveSection, text });
  };

  for (const row of docRows) {
    const headings = chunkHeadings(row.text);
    if (headings.length === 0) {
      push(row, row.sectionPath || null, row.text);
      continue;
    }
    for (const heading of headings) {
      push(
        row,
        heading.title.length > 0 ? heading.title : row.sectionPath || null,
        row.text.slice(heading.start, heading.end).trim(),
      );
    }
  }

  return { entries, namedSectionCount: namedSections.size };
}

/**
 * 无标题 PDF / PPT 课件的候选池构建（ADR-013）：
 * 当块数超出配额且跨多页时，优先提取每页起始块（并保底保留末块）再做均匀采样，
 * 确保有限槽位覆盖首、中、尾不同页面而非挤在同几页。
 */
function sampleUnstructuredEntries(
  docRows: readonly OutlineChunkRow[],
  quota: number,
  spansMultiplePages: boolean,
): OutlineEntryDraft[] {
  if (quota <= 0 || docRows.length === 0) return [];
  let pool: readonly OutlineChunkRow[] = docRows;
  if (docRows.length > quota && spansMultiplePages) {
    const pageStarts: OutlineChunkRow[] = [];
    let lastPage = -1;
    for (const row of docRows) {
      if (row.pageStart > lastPage) {
        pageStarts.push(row);
        lastPage = row.pageStart;
      }
    }
    const tail = docRows.at(-1)!;
    if (pageStarts.at(-1)?.chunkId !== tail.chunkId) {
      pageStarts.push(tail);
    }
    if (pageStarts.length >= quota) {
      pool = pageStarts;
    }
  }
  return sampleEvenly(pool, quota).map((row) => ({
    row,
    sectionPath: row.sectionPath && row.sectionPath.trim().length > 0 ? row.sectionPath : null,
    text: row.text,
  }));
}

/**
 * 章节大纲：供 outline 档直接作为依据（ADR-009 / ADR-013）。
 *
 * - 有 Markdown `#` 标题或 PDF 多节书签的文档：按章节去重取每节首段，超配额时保头保尾均匀采样；
 * - 无标题（或跨多页仅单一根标题）的多块 PDF/讲义：不再坍缩为单条，而是在全书/全章块中首、中、尾均匀采样；
 * - 展示正文截断到 sectionChars（引用校验由 ChatService 回查完整原文，不复用此截断文本）；
 * - 顺序沿用 SQL 的文档创建序 + ordinal；`score` 为递减正整数占位，`matchedBy` 固定为 `outline`。
 */
export function buildOutlineHits(
  db: Db,
  params: { courseId: string; documentIds?: readonly string[] },
  options: OutlineOptions = {},
): ChunkHit[] {
  const maxSections = toCount(options.maxSections, DEFAULT_MAX_SECTIONS);
  if (maxSections === 0) return [];
  const sectionChars = toCount(options.sectionChars, DEFAULT_SECTION_CHARS);

  const rows = listActiveChunksForOutline(db, params);
  if (rows.length === 0) return [];

  const docGroups: OutlineChunkRow[][] = [];
  const groupIndexByDoc = new Map<string, number>();
  for (const row of rows) {
    const existingIndex = groupIndexByDoc.get(row.documentId);
    if (existingIndex === undefined) {
      groupIndexByDoc.set(row.documentId, docGroups.length);
      docGroups.push([row]);
    } else {
      docGroups[existingIndex]!.push(row);
    }
  }

  const docPlans = docGroups.map((docRows) => {
    const { entries, namedSectionCount } = buildStructuredEntries(docRows);
    const first = docRows[0]!;
    const spansMultiplePages = docRows.some(
      (row) => row.pageStart !== first.pageStart || row.pageEnd !== first.pageEnd,
    );
    const unstructured =
      (namedSectionCount === 0 && docRows.length > 1) ||
      (namedSectionCount === 1 && docRows.length >= 3 && spansMultiplePages);
    return {
      docRows,
      structuredEntries: entries,
      unstructured,
      spansMultiplePages,
      capacity: unstructured ? docRows.length : entries.length,
    };
  });

  const quotas = allocateDocumentQuotas(
    docPlans.map((plan) => plan.capacity),
    maxSections,
  );

  const selected: OutlineEntryDraft[] = [];
  for (let index = 0; index < docPlans.length; index += 1) {
    const plan = docPlans[index]!;
    const quota = quotas[index] ?? 0;
    if (quota <= 0) continue;
    if (plan.unstructured) {
      selected.push(
        ...sampleUnstructuredEntries(plan.docRows, quota, plan.spansMultiplePages),
      );
    } else {
      selected.push(...sampleEvenly(plan.structuredEntries, quota));
    }
  }

  return selected.slice(0, maxSections).map((entry, index) => ({
    chunkId: entry.row.chunkId,
    documentId: entry.row.documentId,
    courseId: entry.row.courseId,
    documentTitle: entry.row.documentTitle,
    pageStart: entry.row.pageStart,
    pageEnd: entry.row.pageEnd,
    ...(entry.sectionPath ? { sectionPath: entry.sectionPath } : {}),
    text: truncateText(entry.text, sectionChars),
    score: maxSections - index,
    matchedBy: "outline",
  }));
}

export interface OutlineSkeletonOptions {
  /** 无书签页回退首行时截断的最大字符数，默认 40（ADR-017）。 */
  maxHeadingChars?: number;
}

/**
 * 为单页提取骨架标题（ADR-017）：
 * - 有书签 / section_path 的页优先使用 `sectionPath`；
 * - 否则取首个非空、非纯页码行（去掉 Markdown `#` 前缀并截断到 maxHeadingChars）。
 */
function pickPageHeading(row: OutlinePageChunkRow, maxHeadingChars: number): string {
  const fromSection = row.sectionPath?.trim().replace(/\s+/gu, " ") ?? "";
  if (fromSection.length > 0) {
    return fromSection;
  }

  const lines = row.text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return `第 ${row.pageStart} 页`;
  }
  const preferred =
    lines.find((line) => !PURE_PAGE_NUMBER_PATTERN.test(line)) ?? lines[0]!;
  const cleaned = preferred
    .replace(/^#{1,6}[ \t]+/u, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (cleaned.length === 0) {
    return `第 ${row.pageStart} 页`;
  }
  return truncateText(cleaned, maxHeadingChars);
}

/**
 * 构造 outline 档全页标题骨架（ADR-017）：
 * - 对范围内每份文档的每一页取首个 `page_start = 页码` 的 active chunk；
 * - 书签（`sectionPath`）优先，否则取首行截断至 40 字；
 * - 同一文档内连续相同标题页合并为页段（例如 p12-15），保留首个 chunkId；
 * - 不在 retrieval 层拼接系统提示，交由 ContextBuilder 按预算统一渲染。
 */
export function buildOutlineSkeleton(
  db: Db,
  params: { courseId: string; documentIds?: readonly string[] },
  options: OutlineSkeletonOptions = {},
): OutlineSkeleton[] {
  const maxHeadingChars = Math.max(
    1,
    toCount(options.maxHeadingChars, DEFAULT_SKELETON_HEADING_CHARS),
  );
  const rows = listFirstActiveChunkPerPage(db, params);
  if (rows.length === 0) return [];

  const docGroups: OutlinePageChunkRow[][] = [];
  const groupIndexByDoc = new Map<string, number>();
  for (const row of rows) {
    const existing = groupIndexByDoc.get(row.documentId);
    if (existing === undefined) {
      groupIndexByDoc.set(row.documentId, docGroups.length);
      docGroups.push([row]);
    } else {
      docGroups[existing]!.push(row);
    }
  }

  const skeletons: OutlineSkeleton[] = [];
  for (const docRows of docGroups) {
    const first = docRows[0]!;
    const pages: OutlineSkeletonPage[] = [];
    for (let index = 0; index < docRows.length; index += 1) {
      const row = docRows[index]!;
      const next = docRows[index + 1];
      // 若后续页也有独立首块，则本行只代表到下一页之前，避免跨页块重叠。
      const rowPageEnd =
        next !== undefined && row.pageEnd >= next.pageStart
          ? Math.max(row.pageStart, next.pageStart - 1)
          : Math.max(row.pageStart, row.pageEnd);
      const heading = pickPageHeading(row, maxHeadingChars);
      const normalized = normalizeTitle(heading);
      const prev = pages.at(-1);
      if (
        prev &&
        normalizeTitle(prev.heading) === normalized &&
        row.pageStart <= prev.pageEnd + 1
      ) {
        prev.pageEnd = Math.max(prev.pageEnd, rowPageEnd);
      } else {
        pages.push({
          pageStart: row.pageStart,
          pageEnd: rowPageEnd,
          heading,
          chunkId: row.chunkId,
        });
      }
    }
    skeletons.push({
      documentId: first.documentId,
      title: first.documentTitle,
      pageCount: first.pageCount,
      pages,
    });
  }
  return skeletons;
}

/** 提取骨架中涉及的所有 chunkId（去重），供回合校验池回查完整原文。 */
export function collectSkeletonChunkIds(skeletons: readonly OutlineSkeleton[]): string[] {
  const ids = new Set<string>();
  for (const doc of skeletons) {
    for (const page of doc.pages) {
      ids.add(page.chunkId);
    }
  }
  return [...ids];
}
