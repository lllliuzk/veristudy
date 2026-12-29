import { readFile } from "node:fs/promises";

import { evalReportSchema, type EvalReport } from "@study-agent/shared";

export type MetricKey =
  | "hitAt5"
  | "recallAt5"
  | "mrr"
  | "outlineCoverage"
  | "outlinePageCoverage"
  | "citationValidity"
  | "fabricatedCitationRate"
  | "notFoundAccuracy"
  | "uncitedSegmentRatio"
  | "refusalAccuracy"
  | "avgLatencyMs";

export type DiffStatus = "improved" | "same" | "regressed" | "info" | "skipped";

export interface MetricDiff {
  key: MetricKey;
  label: string;
  baseline: number | null;
  current: number | null;
  delta: number | null;
  status: DiffStatus;
}

export interface ComparisonResult {
  metrics: MetricDiff[];
  regressedMetrics: MetricDiff[];
  regressedQueryIds: string[];
  improvedQueryIds: string[];
  optionsMismatch: string[];
  hasRegression: boolean;
}

const QUALITY_METRICS: ReadonlyArray<{
  key: Exclude<MetricKey, "avgLatencyMs">;
  label: string;
  lowerIsBetter?: boolean;
}> = [
  { key: "hitAt5", label: "Hit@5" },
  { key: "recallAt5", label: "Recall@5" },
  { key: "mrr", label: "MRR" },
  { key: "outlineCoverage", label: "Outline" },
  { key: "outlinePageCoverage", label: "OutlinePage" },
  { key: "citationValidity", label: "Citation" },
  { key: "fabricatedCitationRate", label: "Fabricated", lowerIsBetter: true },
  { key: "notFoundAccuracy", label: "NotFoundAcc" },
  { key: "uncitedSegmentRatio", label: "UncitedSeg", lowerIsBetter: true },
  { key: "refusalAccuracy", label: "Refusal" },
];

export async function loadBaselineReport(path: string): Promise<EvalReport> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    throw new Error(
      `无法读取基线报告 ${path}：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(`基线报告 ${path} 不是合法 JSON。`);
  }
  const parsed = evalReportSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(
      `基线报告 ${path} 格式不合法：${parsed.error.issues[0]?.message ?? "未知错误"}`,
    );
  }
  return parsed.data;
}

function queryScore(item: EvalReport["perQuery"][number]): number {
  if (item.intent === "outline") return item.sectionCoverage ?? 0;
  if (!item.answerable) return item.refused ? 1 : 0;
  return (item.hitAt5 ? 1 : 0) * 0.5 + item.recallAt5 * 0.3 + item.reciprocalRank * 0.2;
}

/**
 * 对比当前评测报告与基线报告（Stage 1.4 / ADR-005）：
 * 逐项计算质量指标差值并标出退化项，同时定位退化题号（仅输出匿名题号，保护隐私）。
 */
export function compareReports(
  current: EvalReport,
  baseline: EvalReport,
  tolerance = 1e-6,
): ComparisonResult {
  const metrics: MetricDiff[] = [];

  for (const spec of QUALITY_METRICS) {
    const baseVal = baseline.summary[spec.key] ?? null;
    const currVal = current.summary[spec.key] ?? null;
    if (baseVal === null || currVal === null) {
      metrics.push({
        key: spec.key,
        label: spec.label,
        baseline: baseVal,
        current: currVal,
        delta: null,
        status: "skipped",
      });
      continue;
    }
    const delta = currVal - baseVal;
    let status: DiffStatus = "same";
    if (spec.lowerIsBetter) {
      if (delta > tolerance) status = "regressed";
      else if (delta < -tolerance) status = "improved";
    } else {
      if (delta < -tolerance) status = "regressed";
      else if (delta > tolerance) status = "improved";
    }
    metrics.push({
      key: spec.key,
      label: spec.label,
      baseline: baseVal,
      current: currVal,
      delta,
      status,
    });
  }

  const baseLat = baseline.summary.avgLatencyMs;
  const currLat = current.summary.avgLatencyMs;
  metrics.push({
    key: "avgLatencyMs",
    label: "Latency(ms)",
    baseline: baseLat,
    current: currLat,
    delta: currLat - baseLat,
    status: "info",
  });

  const optionsMismatch: string[] = [];
  if (current.options.retrieval !== baseline.options.retrieval) {
    optionsMismatch.push(
      `retrieval: baseline=${baseline.options.retrieval}, current=${current.options.retrieval}`,
    );
  }
  if (current.options.rerank !== baseline.options.rerank) {
    optionsMismatch.push(
      `rerank: baseline=${String(baseline.options.rerank)}, current=${String(current.options.rerank)}`,
    );
  }
  if (current.options.parentChild !== baseline.options.parentChild) {
    optionsMismatch.push(
      `parentChild: baseline=${String(baseline.options.parentChild)}, current=${String(current.options.parentChild)}`,
    );
  }
  if (current.options.topK !== baseline.options.topK) {
    optionsMismatch.push(
      `topK: baseline=${baseline.options.topK}, current=${current.options.topK}`,
    );
  }

  const baseById = new Map(baseline.perQuery.map((item) => [item.id, item]));
  const regressedQueryIds: string[] = [];
  const improvedQueryIds: string[] = [];
  for (const currItem of current.perQuery) {
    const baseItem = baseById.get(currItem.id);
    if (!baseItem) continue;
    const diff = queryScore(currItem) - queryScore(baseItem);
    if (diff < -tolerance) regressedQueryIds.push(currItem.id);
    else if (diff > tolerance) improvedQueryIds.push(currItem.id);
  }

  const regressedMetrics = metrics.filter((item) => item.status === "regressed");
  return {
    metrics,
    regressedMetrics,
    regressedQueryIds,
    improvedQueryIds,
    optionsMismatch,
    hasRegression: regressedMetrics.length > 0,
  };
}

function formatMetricNum(key: MetricKey, value: number | null): string {
  if (value === null) return "—";
  return key === "avgLatencyMs" ? `${value.toFixed(1)}ms` : value.toFixed(3);
}

function formatDeltaNum(key: MetricKey, delta: number | null): string {
  if (delta === null) return "—";
  const sign = delta > 0 ? "+" : "";
  return key === "avgLatencyMs" ? `${sign}${delta.toFixed(1)}ms` : `${sign}${delta.toFixed(3)}`;
}

const STATUS_BADGE: Record<DiffStatus, string> = {
  improved: "[提升]",
  same: "[持平]",
  regressed: "[退化]",
  info: "[参考]",
  skipped: "[跳过]",
};

export function formatComparisonReport(
  comparison: ComparisonResult,
  baselineLabel: string,
): string {
  const lines = [
    `--- 基线对比（vs ${baselineLabel}） ---`,
    "指标         | 基线    | 当前    | 差值     | 状态",
    "-------------|---------|---------|----------|------",
  ];
  for (const item of comparison.metrics) {
    lines.push(
      [
        item.label.padEnd(12),
        formatMetricNum(item.key, item.baseline).padEnd(7),
        formatMetricNum(item.key, item.current).padEnd(7),
        formatDeltaNum(item.key, item.delta).padEnd(8),
        STATUS_BADGE[item.status],
      ].join(" | "),
    );
  }
  if (comparison.optionsMismatch.length > 0) {
    lines.push(`配置差异提示：${comparison.optionsMismatch.join("；")}`);
  }
  if (comparison.improvedQueryIds.length > 0) {
    lines.push(`提升题号（${comparison.improvedQueryIds.length}）：${comparison.improvedQueryIds.join(", ")}`);
  }
  if (comparison.regressedQueryIds.length > 0) {
    lines.push(`退化题号（${comparison.regressedQueryIds.length}）：${comparison.regressedQueryIds.join(", ")}`);
  }
  if (comparison.hasRegression) {
    const names = comparison.regressedMetrics.map((m) => m.label).join(", ");
    lines.push(`对比结论：检测到 ${comparison.regressedMetrics.length} 项质量指标退化（${names}）`);
  } else {
    lines.push("对比结论：无退化");
  }
  return lines.join("\n");
}
