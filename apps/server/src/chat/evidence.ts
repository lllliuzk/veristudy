import type {
  ChatMode,
  ChunkHit,
  ContextDocumentSummary,
  DocumentSummaryOverview,
} from "@study-agent/shared";

import type { Db } from "../db/connection.js";
import {
  getActiveHitMetadata,
  listActiveChunksByPage,
  listActiveDocumentSummaries,
} from "../db/index.js";
import type { EvidenceChunk } from "../retrieval/citation.js";
import { needsFollowUpCondense } from "./follow-up.js";

export function mergeChunkHits(
  primary: readonly ChunkHit[],
  secondary: readonly ChunkHit[],
): ChunkHit[] {
  const seen = new Set<string>();
  const merged: ChunkHit[] = [];
  for (const hit of [...primary, ...secondary]) {
    if (seen.has(hit.chunkId)) continue;
    seen.add(hit.chunkId);
    merged.push(hit);
  }
  return merged;
}

export function mergeChunkIds(
  primary: readonly string[],
  secondary: readonly string[],
  limit: number,
): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const id of [...primary, ...secondary]) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    merged.push(id);
    if (merged.length >= limit) break;
  }
  return merged;
}

export function summarizeSessionTitle(message: string): string {
  return message.replace(/\s+/gu, " ").trim().slice(0, 60);
}

/**
 * 从上一轮持久化的 chunkId 列表回查当前 `active_version` 完整原文（ADR-018）：
 * - 已删除或因 reindex 换版本失效的 chunk 自动跳过，不崩溃；
 * - 若本轮显式限定了 `documentIds`，只保留范围以内的 chunk；
 * - 严格按持久化顺序返回（引用优先）。
 */
export function loadActiveEvidenceHits(
  db: Db,
  courseId: string,
  chunkIds: readonly string[],
  documentIds?: readonly string[],
): ChunkHit[] {
  if (chunkIds.length === 0) return [];
  const activeRows = getActiveHitMetadata(db, chunkIds, courseId);
  const byId = new Map(activeRows.map((row) => [row.chunkId, row]));
  const docFilter = documentIds ? new Set(documentIds) : null;
  const hits: ChunkHit[] = [];
  for (const chunkId of chunkIds) {
    const row = byId.get(chunkId);
    if (!row) continue;
    if (docFilter && !docFilter.has(row.documentId)) continue;
    hits.push({
      ...row,
      score: Math.max(1, chunkIds.length - hits.length),
      matchedBy: "rrf",
    });
  }
  return hits;
}

/**
 * 回合级引用校验池（ADR-012）：
 * 收集本轮出现过的全部合法 chunkId（预检索/大纲 ∪ course_search ∪ read_page），
 * 优先从 SQLite active_version 批量回查未截断的完整 chunk 原文；
 * 若单测传入了未落库的纯内存 hit，则按原候选列表保底回退（不覆盖同 chunkId 多节条目）。
 */
export function buildValidationPool(
  db: Db,
  courseId: string,
  base: readonly ChunkHit[],
  extra: readonly ChunkHit[],
  extraChunkIds: readonly string[] = [],
): EvidenceChunk[] {
  const combined = [...base, ...extra];
  if (combined.length === 0 && extraChunkIds.length === 0) return [];
  const allChunkIds = [
    ...new Set([...combined.map((hit) => hit.chunkId), ...extraChunkIds]),
  ];
  const fullChunks = getActiveHitMetadata(db, allChunkIds, courseId);
  const fullById = new Map(fullChunks.map((chunk) => [chunk.chunkId, chunk]));

  const pool: EvidenceChunk[] = [...fullChunks];
  for (const hit of combined) {
    if (!fullById.has(hit.chunkId)) {
      pool.push(hit);
    }
  }
  return pool;
}

const MAX_COMPANION_SLIDE_CHUNKS = 4;

/**
 * 双源对齐联动补拉（ADR-024 / I-45）：
 * 当命中的课堂实录块携带 `alignedDocumentId` 与页码时，自动补拉对应主课件同页的 `slide` 块，
 * 并入本轮上下文与校验池（受用户 `documentIds` 范围与上限约束）。
 */
export function attachAlignedCompanionSlides(
  db: Db,
  courseId: string,
  hits: readonly ChunkHit[],
  documentIds?: readonly string[],
): ChunkHit[] {
  const docFilter = documentIds && documentIds.length > 0 ? new Set(documentIds) : null;
  const seenChunkIds = new Set(hits.map((hit) => hit.chunkId));
  const queriedPages = new Set<string>();
  const companions: ChunkHit[] = [];

  for (const hit of hits) {
    if (companions.length >= MAX_COMPANION_SLIDE_CHUNKS) break;
    if (hit.sourceKind !== "transcript" || !hit.alignedDocumentId) continue;
    if (docFilter && !docFilter.has(hit.alignedDocumentId)) continue;

    const startPage = Math.max(1, hit.pageStart);
    const endPage = Math.max(startPage, Math.min(hit.pageEnd, startPage + 1));
    for (let page = startPage; page <= endPage; page += 1) {
      if (companions.length >= MAX_COMPANION_SLIDE_CHUNKS) break;
      const key = `${hit.alignedDocumentId}:${page}`;
      if (queriedPages.has(key)) continue;
      queriedPages.add(key);

      const slideChunks = listActiveChunksByPage(db, {
        courseId,
        documentId: hit.alignedDocumentId,
        page,
      }).filter((meta) => meta.sourceKind !== "transcript");

      for (const meta of slideChunks.slice(0, 2)) {
        if (companions.length >= MAX_COMPANION_SLIDE_CHUNKS) break;
        if (seenChunkIds.has(meta.chunkId)) continue;
        seenChunkIds.add(meta.chunkId);
        companions.push({
          ...meta,
          score: Number.isFinite(hit.score) ? Math.max(0.01, hit.score * 0.95) : 0.5,
          matchedBy: "rrf",
        });
      }
    }
  }

  return companions.length > 0 ? [...hits, ...companions] : [...hits];
}

const SOLVE_NEW_PROBLEM_PREFIX =
  /^(?:已知|设|求证|证明|计算|求解|题目|例题|问|Problem|Given|Prove|Find|Compute|Solve)\b/iu;
const SOLVE_FOLLOW_UP_CUE_PATTERN =
  /(?:第\s*[0-9一二三四五六七八九十两]+\s*[步点行段节个条式]|这一步|那一步|上一步|下一步|这里|此处|为什么|为何|为啥|怎么来的|怎么推|怎么算|能再解释|没看懂|看不懂|不太懂|换种|再讲|\bstep\s*\d+\b|\bwhy\b)/iu;

/**
 * 判定 `mode === "solve"` 下当前输入是「针对上一步解答的步骤追问」还是「提交新题」（ADR-025 / I-38）。
 */
export function isSolveFollowUpTurn(params: {
  mode: ChatMode;
  history: readonly { role: string; mode?: ChatMode | null; content: string }[];
  message: string;
  questionId?: string;
}): boolean {
  if (params.mode !== "solve") return false;
  if (params.questionId !== undefined) return false;
  const trimmed = params.message.trim();
  if (!trimmed) return false;

  let lastAssistant: { role: string; mode?: ChatMode | null } | undefined;
  for (let i = params.history.length - 1; i >= 0; i -= 1) {
    const item = params.history[i];
    if (item?.role === "assistant") {
      lastAssistant = item;
      break;
    }
  }
  if (!lastAssistant || lastAssistant.mode !== "solve") return false;

  if (trimmed.length > 90) return false;
  if (trimmed.length > 45 && SOLVE_NEW_PROBLEM_PREFIX.test(trimmed)) return false;

  return needsFollowUpCondense(trimmed) || SOLVE_FOLLOW_UP_CUE_PATTERN.test(trimmed);
}

/**
 * 查询课程/文档范围下当前 `active_version` 的 W1 文档摘要树导航视图（ADR-014 / ADR-025）：
 * 仅作派生导航地图，绝不并入 `hits` 或引用校验池。
 */
export function loadDocumentSummaryOverviews(
  db: Db,
  courseId: string,
  documentSummaries: readonly ContextDocumentSummary[],
  documentIds?: readonly string[],
): DocumentSummaryOverview[] {
  const activeSummaries = listActiveDocumentSummaries(db, {
    courseId,
    ...(documentIds === undefined ? {} : { documentIds }),
  });
  if (activeSummaries.length === 0) return [];
  const titleByDocId = new Map(
    documentSummaries.map((doc) => [doc.documentId, doc.title]),
  );
  const byDoc = new Map<string, DocumentSummaryOverview>();
  for (const node of activeSummaries) {
    let group = byDoc.get(node.documentId);
    if (!group) {
      group = {
        documentId: node.documentId,
        title: titleByDocId.get(node.documentId) ?? node.title,
        sections: [],
      };
      byDoc.set(node.documentId, group);
    }
    if (node.level === "document") {
      group.documentOverview = node.text;
    } else {
      group.sections.push({
        title: node.title,
        pageStart: node.pageStart,
        pageEnd: node.pageEnd,
        text: node.text,
        chunkIds: node.chunkIds,
      });
    }
  }
  return [...byDoc.values()];
}
