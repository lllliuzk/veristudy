import type { ChunkHit, ChunkSourceKind, RetrievalMode } from "@study-agent/shared";

import type { AppConfig, AutoRewriteMode } from "../config/schema.js";
import type { Db } from "../db/connection.js";
import {
  getActiveHitMetadata,
  inspectRetrievalScope,
  searchFts,
  type ChunkHitMetadata,
  type VectorIndex,
} from "../db/index.js";
import type { RoleClients } from "../llm/factory.js";
import type { RerankClient } from "../llm/types.js";
import type { JsonlLogger } from "../logging/jsonl.js";
import { createNoopJsonlLogger } from "../logging/jsonl.js";
import type { Logger } from "../utils/logger.js";
import { errorMessage, noopLogger } from "../utils/logger.js";
import { rewriteQuery } from "./rewrite.js";

export interface SearchOptions {
  courseId: string;
  query: string;
  mode?: RetrievalMode;
  documentIds?: readonly string[];
  /** 限定 chunk 来源类型（仅评测对照过滤口，如仅检索 slide）；缺省不限。 */
  sourceKinds?: readonly ChunkSourceKind[];
  topK?: number;
  /** 默认关闭（docs/DECISIONS.md）；由 eval 或调试显式开启。 */
  rewrite?: boolean;
  /** 不传时：配置了 rerank 就启用。 */
  rerank?: boolean;
  parentChild?: boolean;
  signal?: AbortSignal;
  onPhase?: (phase: "retrieving" | "reranking") => void;
  /** 检索入口标记，写入 retrieval.jsonl（I-07）：预检索 / 工具 / 评测。 */
  purpose?: RetrievalPurpose;
}

export type RetrievalPurpose = "pre" | "tool" | "eval";

export interface SearchResult {
  hits: ChunkHit[];
  warnings: string[];
  queryVariants: string[];
  reranked: boolean;
  /** 向量检索失败 / 未配置 embedding，已降级 BM25-only。 */
  degraded: boolean;
  /** 各段耗时（ms），用于 retrieval.jsonl 与 I-01 的三段耗时还原。 */
  timings: { bm25Ms: number; vectorMs: number; rerankMs: number };
  /** 重排后的原始 logit（仅启用重排且成功时），供评测校准阈值。 */
  rerankScores?: Record<string, number>;
}

export interface RetrieverOptions {
  db: Db;
  config: AppConfig;
  clients: RoleClients;
  vectorIndex: VectorIndex;
  logger?: Logger;
  jsonl?: JsonlLogger;
}

interface RankedChunk {
  hit: ChunkHit;
  rrfScore: number;
}

function uniqueQueries(query: string, variants: readonly string[]): string[] {
  const queries = [query];
  for (const variant of variants) {
    if (variant && !queries.includes(variant)) queries.push(variant);
  }
  return queries.slice(0, 3);
}

function rrfScore(rank: number, k: number): number {
  return 1 / (k + rank);
}

const CJK_CHAR_PATTERN = /[\u3400-\u9fff]/u;

function isSlideHit(hit: ChunkHit): boolean {
  return hit.sourceKind !== "transcript";
}

/** ADR-024 / I-45：双源并存时 Top-K 主课件 `slide` 保底席位数。 */
export function computeSlideFloor(topK: number): number {
  if (topK <= 0) return 0;
  return Math.min(topK, Math.min(2, Math.ceil(topK / 3)));
}

/**
 * 双源主辅配额保护（ADR-024 / I-45）：
 * 当候选同时存在主课件 `slide` 与课堂实录 `transcript` 时，保证 Top-K 至少保留 `min(2, ceil(topK / 3))` 条 `slide`，
 * 若 Top-K 中 `slide` 不足，则从后续候选中提拔最高分 `slide` 替换 Top-K 尾部最低分 `transcript`。
 */
export function enforceMultiSourceQuota(
  ranked: readonly ChunkHit[],
  topK: number,
): ChunkHit[] {
  const topSlice = ranked.slice(0, topK);
  if (topK <= 0 || ranked.length <= 1) return topSlice;

  const hasSlide = ranked.some(isSlideHit);
  const hasTranscript = ranked.some((hit) => !isSlideHit(hit));
  if (!hasSlide || !hasTranscript) return topSlice;

  const floor = computeSlideFloor(topK);
  const slideCountInTop = topSlice.filter(isSlideHit).length;
  if (slideCountInTop >= floor) return topSlice;

  const deficit = floor - slideCountInTop;
  const promotedSlides = ranked.slice(topK).filter(isSlideHit).slice(0, deficit);
  if (promotedSlides.length === 0) return topSlice;

  const result = [...topSlice];
  let toDrop = promotedSlides.length;
  for (let index = result.length - 1; index >= 0 && toDrop > 0; index -= 1) {
    if (!isSlideHit(result[index]!)) {
      result.splice(index, 1);
      toDrop -= 1;
    }
  }
  result.push(...promotedSlides);
  return result.slice(0, topK);
}

function selectRerankCandidates(
  fused: readonly ChunkHit[],
  topN: number,
  enforceDualSource: boolean,
  slideFloor: number,
): ChunkHit[] {
  const base = fused.slice(0, topN);
  if (!enforceDualSource || fused.length <= topN) return base;
  const targetSlides = Math.min(topN, Math.max(slideFloor * 2, 4));
  const slideCount = base.filter(isSlideHit).length;
  if (slideCount >= targetSlides) return base;

  const extraSlides = fused
    .slice(topN)
    .filter(isSlideHit)
    .slice(0, targetSlides - slideCount);
  if (extraSlides.length === 0) return base;

  const selected = [...base];
  let toDrop = extraSlides.length;
  for (let index = selected.length - 1; index >= 0 && toDrop > 0; index -= 1) {
    if (!isSlideHit(selected[index]!)) {
      selected.splice(index, 1);
      toDrop -= 1;
    }
  }
  selected.push(...extraSlides);
  return selected;
}

function applyRerankFilter(
  ranked: readonly { hit: ChunkHit; score: number }[],
  threshold: number | null,
  relativeMargin: number,
): { hit: ChunkHit; score: number }[] {
  let filtered: { hit: ChunkHit; score: number }[] = [...ranked];
  const top = ranked[0]?.score;
  if (top !== undefined && Number.isFinite(top) && relativeMargin > 0) {
    // 默认 relativeMargin = 0（ADR-011 关闭比例截断）；仅在实验或单测显式配置 > 0 时按与 top 距离裁剪。
    const floor = top - Math.abs(top) * relativeMargin;
    filtered = filtered.filter((item) => item.score >= floor);
  }
  if (threshold !== null) {
    filtered = filtered.filter((item) => item.score >= threshold);
  }
  return filtered;
}

function validateRerankResult(
  result: readonly { id: string; score: number }[],
  candidateIds: ReadonlySet<string>,
): boolean {
  if (result.length === 0) return false;
  return result.every(
    (item) => candidateIds.has(item.id) && Number.isFinite(item.score),
  );
}

/**
 * 混合检索：query rewrite → BM25 / 向量候选 → RRF 融合去重 → 可选重排 → topK。
 * 约束：只检索指定课程 / 文档；无 embedding 时 hybrid 自动降级 BM25-only。
 */
export class Retriever {
  private readonly logger: Logger;
  private readonly jsonl: JsonlLogger;

  constructor(private readonly options: RetrieverOptions) {
    this.logger = options.logger ?? noopLogger;
    this.jsonl = options.jsonl ?? createNoopJsonlLogger();
  }

  async search(options: SearchOptions): Promise<SearchResult> {
    const startedAt = Date.now();
    const query = options.query.trim();
    const warnings: string[] = [];
    const timings = { bm25Ms: 0, vectorMs: 0, rerankMs: 0 };
    if (query.length === 0) {
      return {
        hits: [],
        warnings: ["查询为空。"],
        queryVariants: [],
        reranked: false,
        degraded: false,
        timings,
      };
    }

    const mode: RetrievalMode = options.mode ?? "hybrid";
    const topK = options.topK ?? this.options.config.retrieval.topK;
    const rrfK = this.options.config.retrieval.rrfK;
    const rerankClient = this.options.clients.rerank;
    const shouldRerank =
      (options.rerank ?? rerankClient !== null) && rerankClient !== null;
    options.onPhase?.("retrieving");

    const scopeProfile = inspectRetrievalScope(this.options.db, {
      courseId: options.courseId,
      ...(options.documentIds === undefined ? {} : { documentIds: options.documentIds }),
      ...(options.sourceKinds === undefined ? {} : { sourceKinds: options.sourceKinds }),
    });
    const enforceDualSource =
      options.sourceKinds === undefined &&
      scopeProfile.hasSlide &&
      scopeProfile.hasTranscript;
    const slideFloor = computeSlideFloor(topK);

    const rewriteStrategy: AutoRewriteMode =
      options.rewrite === true
        ? "always"
        : options.rewrite === false
          ? "off"
          : this.options.config.retrieval.autoRewrite;
    const rewriteClient = this.options.clients.fastChat ?? this.options.clients.chat;
    const queryHasCjk = CJK_CHAR_PATTERN.test(query);

    const runBm25ForQuery = (
      variant: string,
      overrideSourceKinds?: readonly ChunkSourceKind[],
      limitOverride?: number,
    ): ChunkHit[] => {
      const effectiveSourceKinds = overrideSourceKinds ?? options.sourceKinds;
      return searchFts(this.options.db, {
        query: variant,
        courseId: options.courseId,
        documentIds: options.documentIds,
        ...(effectiveSourceKinds === undefined ? {} : { sourceKinds: effectiveSourceKinds }),
        limit: limitOverride ?? this.options.config.retrieval.bm25Candidates,
      });
    };

    const bm25Lists: ChunkHit[][] = [];
    let variants: string[] = [];
    const bm25Started = Date.now();

    if (rewriteStrategy === "always") {
      const rewritten = await rewriteQuery(rewriteClient, query, {
        logger: this.logger,
        signal: options.signal,
        crossLingual: queryHasCjk && scopeProfile.hasLatinContent,
      });
      variants = rewritten.variants;
      if (rewritten.warning) warnings.push(rewritten.warning);
      if (mode !== "vector") {
        for (const variant of uniqueQueries(query, variants)) {
          bm25Lists.push(runBm25ForQuery(variant));
        }
      }
    } else if (rewriteStrategy === "cross-lingual" && scopeProfile.hasAnyChunks) {
      let initialBm25Count = 0;
      if (mode !== "vector") {
        const initialHits = runBm25ForQuery(query);
        initialBm25Count = initialHits.length;
        bm25Lists.push(initialHits);
      }
      const needsCrossLingual = queryHasCjk && scopeProfile.hasLatinContent;
      const zeroBm25 = mode !== "vector" && initialBm25Count === 0;
      if (needsCrossLingual || zeroBm25) {
        const rewritten = await rewriteQuery(rewriteClient, query, {
          logger: this.logger,
          signal: options.signal,
          crossLingual: needsCrossLingual || queryHasCjk,
          maxVariants: 2,
          maxTokens: 96,
        });
        variants = rewritten.variants;
        if (rewritten.warning) warnings.push(rewritten.warning);
        if (mode !== "vector") {
          for (const variant of uniqueQueries(query, variants).slice(1)) {
            bm25Lists.push(runBm25ForQuery(variant));
          }
        }
      }
    } else if (mode !== "vector") {
      bm25Lists.push(runBm25ForQuery(query));
    }

    const queries = uniqueQueries(query, variants);
    timings.bm25Ms = Date.now() - bm25Started;

    if (options.parentChild) {
      warnings.push("父子块在 P0 默认关闭，本次检索按原始 chunk 处理。");
    }

    const vectorLists: ChunkHit[][] = [];
    let queryVectors: number[][] = [];
    let vectorFailed = false;
    const vectorStarted = Date.now();
    const runVectorSearchFor = (
      vectors: readonly number[][],
      overrideSourceKinds?: readonly ChunkSourceKind[],
      limitOverride?: number,
    ): ChunkHit[][] => {
      const effectiveSourceKinds = overrideSourceKinds ?? options.sourceKinds;
      const lists: ChunkHit[][] = [];
      for (const vector of vectors) {
        if (!vector) continue;
        const vectorHits = this.options.vectorIndex.search(vector, {
          courseId: options.courseId,
          documentIds: options.documentIds,
          ...(effectiveSourceKinds === undefined ? {} : { sourceKinds: effectiveSourceKinds }),
          limit: limitOverride ?? this.options.config.retrieval.vectorCandidates,
        });
        const metadata = this.metadataFor(
          vectorHits.map((hit) => hit.chunkId),
          options.courseId,
        );
        const list: ChunkHit[] = [];
        for (const hit of vectorHits) {
          const meta = metadata.get(hit.chunkId);
          if (!meta) continue;
          list.push({ ...meta, score: hit.score, matchedBy: "vector" });
        }
        lists.push(list);
      }
      return lists;
    };

    if (mode !== "bm25") {
      const embedding = this.options.clients.embedding;
      if (!embedding) {
        vectorFailed = true;
        warnings.push("未配置 embedding provider：检索降级为 BM25-only。");
      } else {
        try {
          const vectors = await embedding.embed(queries, { signal: options.signal });
          if (vectors.length !== queries.length) throw new Error("查询向量数量不一致");
          queryVectors = vectors;
          vectorLists.push(...runVectorSearchFor(vectors));
        } catch (error) {
          vectorFailed = true;
          const detail = errorMessage(error).slice(0, 200);
          this.logger.warn(
            {
              courseId: options.courseId,
              purpose: options.purpose ?? "pre",
              error: detail,
            },
            "向量检索失败，快速降级 BM25-only（不重试以免阻塞问答）",
          );
          warnings.push("向量检索失败，已降级为 BM25-only。");
        }
      }
    }
    timings.vectorMs = Date.now() - vectorStarted;

    // ADR-024 / I-45：双源并存时若初召回被课堂实录淹没导致主课件 `slide` 不足保底席位，复用查询向量定向补拉 slide 候选。
    if (enforceDualSource && slideFloor > 0) {
      const seenSlideIds = new Set<string>();
      for (const list of [...bm25Lists, ...vectorLists]) {
        for (const hit of list) {
          if (isSlideHit(hit)) seenSlideIds.add(hit.chunkId);
        }
      }
      if (seenSlideIds.size < slideFloor) {
        const supplementLimit = Math.max(slideFloor * 3, 6);
        if (mode !== "vector") {
          const supBm25Start = Date.now();
          for (const variant of queries) {
            const supHits = runBm25ForQuery(variant, ["slide"], supplementLimit);
            if (supHits.length > 0) bm25Lists.push(supHits);
          }
          timings.bm25Ms += Date.now() - supBm25Start;
        }
        if (mode !== "bm25" && !vectorFailed && queryVectors.length > 0) {
          const supVecStart = Date.now();
          for (const list of runVectorSearchFor(queryVectors, ["slide"], supplementLimit)) {
            if (list.length > 0) vectorLists.push(list);
          }
          timings.vectorMs += Date.now() - supVecStart;
        }
      }
    }

    const candidatePoolLimit = Math.max(topK, this.options.config.llm.rerank?.topN ?? 20);
    let fused: ChunkHit[];
    if (mode === "bm25") {
      if (bm25Lists.length > 1) {
        fused = this.fuse(bm25Lists, [], rrfK, candidatePoolLimit, enforceDualSource, slideFloor).map(
          (hit) => ({ ...hit, matchedBy: "bm25" as const }),
        );
      } else {
        fused = bm25Lists[0]?.slice(0, candidatePoolLimit) ?? [];
      }
    } else if (mode === "vector") {
      if (vectorFailed) {
        const fallbackStarted = Date.now();
        const fallbackLists = queries.map((variant) => runBm25ForQuery(variant));
        timings.bm25Ms += Date.now() - fallbackStarted;
        fused =
          fallbackLists.length > 1
            ? this.fuse(fallbackLists, [], rrfK, candidatePoolLimit, enforceDualSource, slideFloor).map(
                (hit) => ({ ...hit, matchedBy: "bm25" as const }),
              )
            : (fallbackLists[0]?.slice(0, candidatePoolLimit) ?? []);
      } else if (vectorLists.length > 1) {
        fused = this.fuse([], vectorLists, rrfK, candidatePoolLimit, enforceDualSource, slideFloor).map(
          (hit) => ({ ...hit, matchedBy: "vector" as const }),
        );
      } else {
        fused = vectorLists[0]?.slice(0, candidatePoolLimit) ?? [];
      }
    } else {
      fused = this.fuse(bm25Lists, vectorLists, rrfK, candidatePoolLimit, enforceDualSource, slideFloor);
    }

    let reranked = false;
    let rerankScores: Record<string, number> | undefined;
    let rerankCandidates = 0;
    if (shouldRerank && fused.length > 0 && rerankClient) {
      options.onPhase?.("reranking");
      const rerankStarted = Date.now();
      const topN = this.options.config.llm.rerank?.topN ?? 20;
      const candidatesForRerank = selectRerankCandidates(
        fused,
        topN,
        enforceDualSource,
        slideFloor,
      );
      rerankCandidates = candidatesForRerank.length;
      const outcome = await this.rerank(
        rerankClient,
        query,
        candidatesForRerank,
        options.signal,
        warnings,
      );
      timings.rerankMs = Date.now() - rerankStarted;
      if (outcome) {
        fused = outcome.hits;
        rerankScores = outcome.scores;
        reranked = true;
      }
    }

    const finalHits = enforceDualSource
      ? enforceMultiSourceQuota(fused, topK)
      : fused.slice(0, topK);
    // I-07 / D-10：不吃明文 query（AGENTS.md 隐私约束），用 hash + 长度定位同一条提问。
    this.jsonl.write("retrieval", {
      purpose: options.purpose ?? "pre",
      mode,
      queryHash: hashQuery(query),
      queryLength: query.length,
      variants: queries.length,
      bm25Hits: bm25Lists.reduce((sum, list) => sum + list.length, 0),
      vectorHits: vectorLists.reduce((sum, list) => sum + list.length, 0),
      fusedCount: fused.length,
      topChunkIds: finalHits.map((hit) => hit.chunkId),
      reranked,
      rerankCandidates,
      rerankScores: rerankScores ?? null,
      degraded: vectorFailed,
      timings,
      warnings,
      durationMs: Date.now() - startedAt,
    });
    return {
      hits: finalHits,
      warnings,
      queryVariants: queries,
      reranked,
      degraded: vectorFailed,
      timings,
      ...(rerankScores === undefined ? {} : { rerankScores }),
    };
  }

  private metadataFor(
    chunkIds: readonly string[],
    courseId: string,
  ): Map<string, ChunkHitMetadata> {
    const map = new Map<string, ChunkHitMetadata>();
    for (const meta of getActiveHitMetadata(this.options.db, chunkIds, courseId)) {
      map.set(meta.chunkId, meta);
    }
    return map;
  }

  private fuse(
    bm25Lists: readonly ChunkHit[][],
    vectorLists: readonly ChunkHit[][],
    k: number,
    poolLimit: number,
    enforceDualSource = false,
    slideFloor = 0,
  ): ChunkHit[] {
    const ranked = new Map<string, RankedChunk>();
    const addList = (list: readonly ChunkHit[]): void => {
      list.forEach((hit, index) => {
        const existing = ranked.get(hit.chunkId);
        const score = rrfScore(index + 1, k);
        if (existing) {
          existing.rrfScore += score;
          if (hit.text.length > existing.hit.text.length) existing.hit = hit;
        } else {
          ranked.set(hit.chunkId, { hit, rrfScore: score });
        }
      });
    };
    for (const list of bm25Lists) addList(list);
    for (const list of vectorLists) addList(list);
    const ordered = [...ranked.values()]
      .sort((left, right) => right.rrfScore - left.rrfScore)
      .map((item) => ({
        ...item.hit,
        score: item.rrfScore,
        matchedBy: "rrf" as const,
      }));
    const limit = Math.max(poolLimit, 20);
    return selectRerankCandidates(ordered, limit, enforceDualSource, slideFloor);
  }

  private async rerank(
    client: RerankClient,
    query: string,
    hits: readonly ChunkHit[],
    signal: AbortSignal | undefined,
    warnings: string[],
  ): Promise<{ hits: ChunkHit[]; scores: Record<string, number> } | null> {
    const topN = this.options.config.llm.rerank?.topN ?? 20;
    const candidates = hits.slice(0, topN);
    const candidateIds = new Set(candidates.map((hit) => hit.chunkId));
    try {
      const result = await client.rerank(
        query,
        candidates.map((hit) => ({ id: hit.chunkId, text: hit.text })),
        { topN, signal },
      );
      if (!validateRerankResult(result, candidateIds)) {
        throw new Error("rerank 返回非法分数或未知 chunkId");
      }
      const scores = new Map(result.map((item) => [item.id, item.score]));
      const ranked = candidates
        .filter((hit) => scores.has(hit.chunkId))
        .map((hit) => ({
          hit: { ...hit, matchedBy: "rerank" as const },
          score: scores.get(hit.chunkId) ?? 0,
        }))
        .sort((left, right) => right.score - left.score)
        .map((item) => ({ hit: { ...item.hit, score: item.score }, score: item.score }));
      const filtered = applyRerankFilter(
        ranked,
        this.options.config.retrieval.rerankThreshold,
        this.options.config.retrieval.rerankRelativeMargin,
      );
      if (filtered.length === 0) {
        warnings.push("重排过滤后没有候选，已回退 RRF 顺序。");
        return null;
      }
      return {
        hits: filtered.map((item) => item.hit),
        scores: Object.fromEntries(filtered.map((item) => [item.hit.chunkId, item.score])),
      };
    } catch (error) {
      const detail = errorMessage(error).slice(0, 200);
      this.logger.warn({ error: detail }, "重排失败，回退 RRF 顺序");
      warnings.push("重排失败，已回退 RRF 顺序。");
      return null;
    }
  }
}

function hashQuery(query: string): string {
  let hash = 0;
  for (let index = 0; index < query.length; index += 1) {
    hash = (hash * 31 + query.charCodeAt(index)) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}
