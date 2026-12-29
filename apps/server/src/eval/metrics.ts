import type {
  ChunkHit,
  EvalQuery,
  EvalQueryResult,
  EvalSummary,
  GroundingPolicy,
  OutlineSkeleton,
  RerankScoreDistribution,
  ScoreQuantiles,
} from "@study-agent/shared";

/** 一个结果是否命中标注的 gold chunk / gold page（任一满足即可）。 */
export function isRelevant(query: EvalQuery, hit: ChunkHit): boolean {
  if (query.goldChunkIds.length > 0 && query.goldChunkIds.includes(hit.chunkId)) {
    return true;
  }
  if (query.goldPages.length === 0) return false;
  return query.goldPages.some(
    (page) => page >= hit.pageStart && page <= hit.pageEnd,
  );
}

export interface QueryOutcomeInput {
  query: EvalQuery;
  hits: readonly ChunkHit[];
  /** outline 题进入上下文的全页标题骨架（ADR-017）。 */
  outlineSkeleton?: readonly OutlineSkeleton[];
  /** outline 题实际进入上下文的页覆盖率（进入上下文页数 / 范围内总页数，ADR-017）。 */
  contextPageCoverage?: number;
  citedChunkIds: readonly string[];
  refused: boolean;
  /** allow-supplement 下是否触发未找到声明（ADR-015）。 */
  notFound?: boolean;
  totalCitationClaims?: number;
  rejectedCitationCount?: number;
  uncitedSegmentRatio?: number | null;
  usedSummaryTree?: boolean;
  promptTokens?: number;
  cacheReadTokens?: number;
  reasoningTokens?: number;
  latencyMs: number;
}

function normalizeSection(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toLowerCase();
}

/**
 * 章节覆盖率（D-9 / ADR-017）：标注章节里有多少能在返回条目或全页骨架标题中找到。
 * 比较用归一化后的字符串包含关系，容忍“第二讲 梯度下降”与“第二讲：梯度下降”这类写法差异。
 */
export function sectionCoverage(
  goldSectionPaths: readonly string[],
  hits: readonly ChunkHit[],
  outlineSkeleton?: readonly OutlineSkeleton[],
): { coverage: number; returned: string[]; covered: string[] } {
  const skeletonHeadings = (outlineSkeleton ?? []).flatMap((doc) =>
    doc.pages.map((page) => page.heading),
  );
  const returned = [
    ...new Set([
      ...hits
        .map((hit) => hit.sectionPath)
        .filter((value): value is string => Boolean(value)),
      ...skeletonHeadings.filter((value) => value.trim().length > 0),
    ]),
  ];
  const normalizedReturned = returned.map(normalizeSection);
  const covered = goldSectionPaths.filter((gold) => {
    const expected = normalizeSection(gold);
    if (expected.length === 0) return false;
    return normalizedReturned.some(
      (actual) => actual.includes(expected) || expected.includes(actual),
    );
  });
  return {
    coverage: goldSectionPaths.length === 0 ? 0 : covered.length / goldSectionPaths.length,
    returned,
    covered,
  };
}

function pageCoverage(
  goldPages: readonly number[],
  hits: readonly ChunkHit[],
  outlineSkeleton?: readonly OutlineSkeleton[],
): number {
  if (goldPages.length === 0) return 0;
  const skeletonRanges = (outlineSkeleton ?? []).flatMap((doc) => doc.pages);
  const covered = goldPages.filter(
    (page) =>
      hits.some((hit) => page >= hit.pageStart && page <= hit.pageEnd) ||
      skeletonRanges.some((entry) => page >= entry.pageStart && page <= entry.pageEnd),
  );
  return covered.length / goldPages.length;
}

/** 计算单条查询的 Hit@5 / Recall@5 / MRR；outline 题额外算章节覆盖率与页覆盖率（ADR-017）。 */
export function evaluateQuery(input: QueryOutcomeInput): EvalQueryResult {
  const top = input.hits.slice(0, 5);
  const outline = input.query.intent === "outline";
  const outlinePageCov = !outline
    ? null
    : input.query.goldPages.length > 0
      ? pageCoverage(input.query.goldPages, input.hits, input.outlineSkeleton)
      : input.contextPageCoverage !== undefined
        ? input.contextPageCoverage
        : null;
  let sections: { coverage: number | null; returned: string[] };
  if (!outline) {
    sections = { coverage: null, returned: [] };
  } else if (input.query.goldSectionPaths.length > 0) {
    const computed = sectionCoverage(
      input.query.goldSectionPaths,
      input.hits,
      input.outlineSkeleton,
    );
    sections = { coverage: computed.coverage, returned: computed.returned };
  } else if (outlinePageCov !== null) {
    const computed = sectionCoverage([], input.hits, input.outlineSkeleton);
    sections = {
      coverage: outlinePageCov,
      returned: computed.returned,
    };
  } else {
    sections = { coverage: 0, returned: [] };
  }

  const relevant = top.filter((hit) => isRelevant(input.query, hit));
  const hitAt5 = outline ? sections.coverage !== null && sections.coverage > 0 : relevant.length > 0;

  let recallAt5: number;
  if (outline) {
    recallAt5 = sections.coverage ?? 0;
  } else if (input.query.goldChunkIds.length > 0) {
    const returnedIds = new Set(top.map((hit) => hit.chunkId));
    const matched = input.query.goldChunkIds.filter((id) => returnedIds.has(id));
    recallAt5 = matched.length / input.query.goldChunkIds.length;
  } else {
    recallAt5 = hitAt5 ? 1 : 0;
  }

  const firstRank = top.findIndex((hit) => isRelevant(input.query, hit));
  const reciprocalRank = outline
    ? recallAt5 > 0
      ? 1
      : 0
    : firstRank >= 0
      ? 1 / (firstRank + 1)
      : 0;

  return {
    id: input.query.id,
    query: input.query.query,
    answerable: input.query.answerable,
    intent: input.query.intent,
    hitAt5,
    recallAt5,
    reciprocalRank,
    returnedChunkIds: input.hits.map((hit) => hit.chunkId),
    returnedSectionPaths: sections.returned,
    sectionCoverage: sections.coverage,
    ...(outlinePageCov === null ? {} : { pageCoverage: outlinePageCov }),
    citedChunkIds: [...input.citedChunkIds],
    refused: input.refused,
    ...(input.notFound === undefined ? {} : { notFound: input.notFound }),
    ...(input.totalCitationClaims === undefined
      ? {}
      : { totalCitationClaims: input.totalCitationClaims }),
    ...(input.rejectedCitationCount === undefined
      ? {}
      : { rejectedCitationCount: input.rejectedCitationCount }),
    ...(input.uncitedSegmentRatio === undefined
      ? {}
      : { uncitedSegmentRatio: input.uncitedSegmentRatio }),
    ...(input.usedSummaryTree === undefined
      ? {}
      : { usedSummaryTree: input.usedSummaryTree }),
    ...(input.promptTokens === undefined ? {} : { promptTokens: input.promptTokens }),
    ...(input.cacheReadTokens === undefined
      ? {}
      : { cacheReadTokens: input.cacheReadTokens }),
    ...(input.reasoningTokens === undefined
      ? {}
      : { reasoningTokens: input.reasoningTokens }),
    latencyMs: input.latencyMs,
  };
}

function average(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export interface SummaryInput {
  results: readonly EvalQueryResult[];
  /** 有效引用数 / 声明引用数；无引用声明时为 1，仅检索档为 null。 */
  citationValidity: number | null;
  /** 依据策略（ADR-015）：allow-supplement 输出 notFoundAccuracy 等，strict 保留 refusalAccuracy。 */
  groundingPolicy?: GroundingPolicy;
  /** 是否跳过回答指标（`--stage=retrieval` 时回答类指标均为 null）。 */
  includeAnswerMetrics?: boolean;
  /** 可选重排分数分位数统计（启用 --rerank 时填充）。 */
  rerankQuantiles?: RerankScoreDistribution;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/** 计算确定性分位数（线性插值，保留 4 位小数）；空集返回 null。 */
export function computeQuantiles(values: readonly number[]): ScoreQuantiles | null {
  const finite = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (finite.length === 0) return null;
  const pick = (q: number): number => {
    if (finite.length === 1) return round4(finite[0]!);
    const pos = q * (finite.length - 1);
    const lower = Math.floor(pos);
    const upper = Math.ceil(pos);
    const weight = pos - lower;
    return round4(finite[lower]! * (1 - weight) + finite[upper]! * weight);
  };
  return {
    count: finite.length,
    min: round4(finite[0]!),
    p10: pick(0.1),
    p50: pick(0.5),
    p90: pick(0.9),
    max: round4(finite[finite.length - 1]!),
  };
}

/**
 * 汇总重排分数分布（ADR-005 / Stage 1.2）：
 * 拆分全量候选、可答题 Top-1、不可答题 Top-1、命中真值候选与非真值候选，
 * 用于标定 `rerankThreshold` 与 `rerankWeakTopScore`。
 */
export function computeRerankDistribution(
  queries: readonly EvalQuery[],
  results: readonly EvalQueryResult[],
  hitsByQueryId?: ReadonlyMap<string, readonly ChunkHit[]>,
): RerankScoreDistribution {
  const queryById = new Map(queries.map((query) => [query.id, query]));
  const allScores: number[] = [];
  const answerableTop1: number[] = [];
  const unanswerableTop1: number[] = [];
  const relevantScores: number[] = [];
  const irrelevantScores: number[] = [];

  for (const result of results) {
    if (result.intent === "outline" || !result.rerankScores) continue;
    const entries = Object.entries(result.rerankScores);
    if (entries.length === 0) continue;
    const query = queryById.get(result.id);
    const hits = hitsByQueryId?.get(result.id) ?? [];
    const hitById = new Map(hits.map((hit) => [hit.chunkId, hit]));

    let topScore = Number.NEGATIVE_INFINITY;
    for (const [chunkId, score] of entries) {
      if (!Number.isFinite(score)) continue;
      allScores.push(score);
      if (score > topScore) topScore = score;
      if (query) {
        const hitObj = hitById.get(chunkId);
        const matched = hitObj
          ? isRelevant(query, hitObj)
          : query.goldChunkIds.includes(chunkId);
        if (matched) relevantScores.push(score);
        else irrelevantScores.push(score);
      }
    }
    if (Number.isFinite(topScore)) {
      if (result.answerable) answerableTop1.push(topScore);
      else unanswerableTop1.push(topScore);
    }
  }

  return {
    all: computeQuantiles(allScores),
    answerableTop1: computeQuantiles(answerableTop1),
    unanswerableTop1: computeQuantiles(unanswerableTop1),
    relevantHits: computeQuantiles(relevantScores),
    irrelevantHits: computeQuantiles(irrelevantScores),
  };
}

/** 汇总报告；检索指标只统计 answerable 的 retrieve 题，outline 题单列章节覆盖率。 */
export function summarize(input: SummaryInput): EvalSummary {
  const answerable = input.results.filter(
    (result) => result.answerable && result.intent !== "outline",
  );
  const outline = input.results.filter((result) => result.intent === "outline");
  const outlinePageValues = outline
    .map((result) => result.pageCoverage)
    .filter((value): value is number => typeof value === "number");
  const withAnswer = input.includeAnswerMetrics !== false && input.citationValidity !== null;
  const totalClaims = input.results.reduce(
    (sum, result) => sum + (result.totalCitationClaims ?? 0),
    0,
  );
  const totalRejected = input.results.reduce(
    (sum, result) => sum + (result.rejectedCitationCount ?? 0),
    0,
  );
  const fabricatedCitationRate = !withAnswer
    ? null
    : totalClaims === 0
      ? 0
      : totalRejected / totalClaims;
  const computeNotFound = withAnswer && input.groundingPolicy !== "strict";
  const notFoundAccuracy = !computeNotFound
    ? null
    : average(
        input.results.map((result) => {
          const isNotFound = result.notFound === true;
          if (result.answerable) return isNotFound ? 0 : 1;
          return isNotFound && result.citedChunkIds.length === 0 ? 1 : 0;
        }),
      );
  const answerableUncitedRatios = input.results
    .filter((result) => result.answerable && typeof result.uncitedSegmentRatio === "number")
    .map((result) => result.uncitedSegmentRatio as number);
  const uncitedSegmentRatio = !withAnswer
    ? null
    : answerableUncitedRatios.length === 0
      ? null
      : average(answerableUncitedRatios);
  const computeRefusal = withAnswer && input.groundingPolicy !== "allow-supplement";
  const totalPromptTokens = input.results.reduce(
    (sum, result) => sum + (result.promptTokens ?? 0),
    0,
  );
  const totalCacheReadTokens = input.results.reduce(
    (sum, result) => sum + (result.cacheReadTokens ?? 0),
    0,
  );
  const cacheReadRatio =
    totalPromptTokens > 0 ? Math.min(1, totalCacheReadTokens / totalPromptTokens) : undefined;
  const reasoningValues = input.results
    .map((result) => result.reasoningTokens)
    .filter((value): value is number => typeof value === "number");
  const avgReasoningTokens =
    reasoningValues.length > 0 ? average(reasoningValues) : undefined;
  const usedSummaryTreeCount = input.results.filter(
    (result) => result.usedSummaryTree === true,
  ).length;

  return {
    hitAt5: average(answerable.map((result) => (result.hitAt5 ? 1 : 0))),
    recallAt5: average(answerable.map((result) => result.recallAt5)),
    mrr: average(answerable.map((result) => result.reciprocalRank)),
    outlineCoverage: average(
      outline.map((result) => result.sectionCoverage ?? 0),
    ),
    ...(outlinePageValues.length > 0
      ? { outlinePageCoverage: average(outlinePageValues) }
      : {}),
    citationValidity: withAnswer ? input.citationValidity : null,
    fabricatedCitationRate,
    notFoundAccuracy,
    uncitedSegmentRatio,
    refusalAccuracy: computeRefusal
      ? average(
          input.results.map((result) =>
            result.answerable ? (result.refused ? 0 : 1) : result.refused ? 1 : 0,
          ),
        )
      : null,
    avgLatencyMs: average(input.results.map((result) => result.latencyMs)),
    ...(cacheReadRatio === undefined ? {} : { cacheReadRatio }),
    ...(avgReasoningTokens === undefined ? {} : { avgReasoningTokens }),
    ...(usedSummaryTreeCount > 0 ? { usedSummaryTreeCount } : {}),
    ...(input.rerankQuantiles === undefined
      ? {}
      : { rerankQuantiles: input.rerankQuantiles }),
  };
}
