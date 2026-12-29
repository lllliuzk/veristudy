import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  evalQuerySchema,
  type EvalOptions,
  type EvalQuery,
  type EvalReport,
  type EvalStage,
  type GroundingPolicy,
  type ScoreQuantiles,
} from "@study-agent/shared";

import { loadConfig } from "../config/load.js";
import { resolveChatRoleConfig } from "../config/schema.js";
import { listCourses, openReadonlyDatabase } from "../db/index.js";
import { createClients, createMockClients } from "../llm/factory.js";
import { collectQueryCandidates, formatCandidatesReport } from "./candidates.js";
import {
  formatCoachEvalReport,
  hasCoachEvalGateFailure,
  loadCoachEvalCases,
  runCoachEval,
} from "./coach-eval.js";
import { compareReports, formatComparisonReport, loadBaselineReport } from "./compare.js";
import { loadEvalQueries } from "./dataset.js";
import {
  formatMemoryEvalReport,
  hasMemoryEvalGateFailure,
  runMemoryEval,
} from "./memory-eval.js";
import {
  evaluateCourseSummaryTree,
  evaluateCourseTranscriptAlignment,
  formatAlignmentQualityReport,
  formatAnswerLogMetrics,
  formatSummaryQualityReport,
  summarizeAnswerLogMetrics,
} from "./p1-checks.js";
import {
  redactEvalReport,
  runEval,
  runRetrievalMatrix,
  type EvalSourceFilter,
} from "./runner.js";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

const BOOLEAN_FLAGS = new Set([
  "rerank",
  "no-rerank",
  "parent-child",
  "show-candidates",
  "summary-check",
  "alignment-check",
  "coach-eval",
  "memory-eval",
  "live",
  "fail-on-regression",
  "redact",
]);

export interface CliOptions {
  queriesPath: string;
  queriesExplicit: boolean;
  singleQuery: string | null;
  retrieval: EvalOptions["retrieval"] | "all";
  retrievalExplicit: boolean;
  rerank: boolean;
  rerankExplicit: boolean;
  noRerank: boolean;
  parentChild: boolean;
  parentChildExplicit: boolean;
  showCandidates: boolean;
  summaryCheck: boolean;
  alignmentCheck: boolean;
  coachEval: boolean;
  memoryEval: boolean;
  live: boolean;
  sourceFilter: EvalSourceFilter;
  answerLogPath: string | null;
  comparePath: string | null;
  failOnRegression: boolean;
  redact: boolean;
  provider: "mock" | "config";
  providerExplicit: boolean;
  stage: EvalStage;
  stageExplicit: boolean;
  groundingPolicy: GroundingPolicy | null;
  limit: number | null;
  dbPath: string | null;
  courseId: string | null;
  out: string | null;
}

export function parseEvalCliArgs(argv: readonly string[]): CliOptions {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) continue;
    const separator = arg.indexOf("=");
    if (separator >= 0) {
      values.set(arg.slice(2, separator), arg.slice(separator + 1));
      continue;
    }
    const key = arg.slice(2);
    const next = argv[index + 1];
    if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith("--")) {
      values.set(key, next);
      index += 1;
    } else {
      flags.add(key);
    }
  }

  const dbRaw = values.get("db") ?? null;
  const dbPath = dbRaw === null ? null : resolve(process.cwd(), dbRaw);

  const retrievalExplicit = values.has("retrieval");
  const retrievalRaw = values.get("retrieval") ?? (dbPath !== null ? "all" : "hybrid");
  if (!["bm25", "vector", "hybrid", "all"].includes(retrievalRaw)) {
    throw new Error(`--retrieval 只能是 bm25 / vector / hybrid / all，收到 ${retrievalRaw}`);
  }

  const providerExplicit = values.has("provider");
  const provider = values.get("provider") ?? (dbPath !== null ? "config" : "mock");
  if (provider !== "mock" && provider !== "config") {
    throw new Error(`--provider 只能是 mock / config，收到 ${provider}`);
  }

  const stageRaw = values.get("stage") ?? (dbPath !== null ? "retrieval" : "end2end");
  if (stageRaw !== "retrieval" && stageRaw !== "end2end") {
    throw new Error(`--stage 只能是 retrieval / end2end，收到 ${stageRaw}`);
  }

  const policyRaw = values.get("grounding-policy") ?? null;
  if (policyRaw !== null && policyRaw !== "allow-supplement" && policyRaw !== "strict") {
    throw new Error(`--grounding-policy 只能是 allow-supplement / strict，收到 ${policyRaw}`);
  }

  const sourceFilterRaw = values.get("source-filter") ?? "all";
  if (sourceFilterRaw !== "all" && sourceFilterRaw !== "slide") {
    throw new Error(`--source-filter 只能是 all / slide，收到 ${sourceFilterRaw}`);
  }

  const limitRaw = values.get("limit");
  const limit = limitRaw !== undefined ? Number.parseInt(limitRaw, 10) : null;
  if (limit !== null && (!Number.isFinite(limit) || limit <= 0)) {
    throw new Error(`--limit 必须是正整数，收到 ${limitRaw}`);
  }

  const coachEval = flags.has("coach-eval");
  const defaultQueries = coachEval
    ? join(REPO_ROOT, "data/eval/coach-queries.jsonl")
    : dbPath !== null
      ? join(REPO_ROOT, "data/eval/local/queries.jsonl")
      : join(REPO_ROOT, "data/eval/queries.jsonl");
  const queriesExplicit = values.has("queries");
  const queriesPath = queriesExplicit
    ? resolve(process.cwd(), values.get("queries")!)
    : defaultQueries;

  return {
    queriesPath,
    queriesExplicit,
    singleQuery: values.get("q") ?? null,
    retrieval: retrievalRaw as CliOptions["retrieval"],
    retrievalExplicit,
    rerank: flags.has("rerank") && !flags.has("no-rerank"),
    rerankExplicit: flags.has("rerank") || flags.has("no-rerank"),
    noRerank: flags.has("no-rerank"),
    parentChild: flags.has("parent-child"),
    parentChildExplicit: flags.has("parent-child"),
    showCandidates: flags.has("show-candidates"),
    summaryCheck: flags.has("summary-check"),
    alignmentCheck: flags.has("alignment-check"),
    coachEval,
    memoryEval: flags.has("memory-eval"),
    live: flags.has("live"),
    sourceFilter: sourceFilterRaw,
    answerLogPath: values.has("answer-log")
      ? resolve(process.cwd(), values.get("answer-log")!)
      : null,
    comparePath: values.has("compare") ? resolve(process.cwd(), values.get("compare")!) : null,
    failOnRegression: flags.has("fail-on-regression"),
    redact: flags.has("redact"),
    provider,
    providerExplicit,
    stage: stageRaw,
    stageExplicit: values.has("stage"),
    groundingPolicy: policyRaw,
    limit,
    dbPath,
    courseId: values.get("course") ?? null,
    out: values.has("out") ? resolve(process.cwd(), values.get("out")!) : null,
  };
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/gu, "-");
}

function formatQuantileRow(label: string, q: ScoreQuantiles | null): string {
  if (!q) return `  ${label.padEnd(18)} n=0   —`;
  return `  ${label.padEnd(18)} n=${String(q.count).padEnd(4)} min=${q.min.toFixed(3)} P10=${q.p10.toFixed(3)} P50=${q.p50.toFixed(3)} P90=${q.p90.toFixed(3)} max=${q.max.toFixed(3)}`;
}

export function formatRerankQuantiles(report: EvalReport): string {
  const dist = report.summary.rerankQuantiles;
  if (!dist) return "";
  return [
    "重排分数分位数（原始分数）：",
    formatQuantileRow("全部候选", dist.all),
    formatQuantileRow("可答题 Top-1", dist.answerableTop1),
    formatQuantileRow("不可答题 Top-1", dist.unanswerableTop1),
    formatQuantileRow("命中真值块", dist.relevantHits),
    formatQuantileRow("非真值块", dist.irrelevantHits),
  ].join("\n");
}

function formatMatrixTable(entries: Array<{ label: string; report: EvalReport }>): string {
  const header =
    "模式             | Hit@5 | Recall@5 | MRR   | Outline | PageCov | Latency";
  const divider =
    "-----------------|-------|----------|-------|---------|---------|--------";
  const rows = entries.map(({ label, report }) => {
    const s = report.summary;
    const pageCov =
      s.outlinePageCoverage === undefined ? "—" : s.outlinePageCoverage.toFixed(3);
    return [
      label.padEnd(16),
      s.hitAt5.toFixed(3).padEnd(5),
      s.recallAt5.toFixed(3).padEnd(8),
      s.mrr.toFixed(3).padEnd(5),
      s.outlineCoverage.toFixed(3).padEnd(7),
      pageCov.padEnd(7),
      `${s.avgLatencyMs.toFixed(0)}ms`,
    ].join(" | ");
  });
  return [header, divider, ...rows].join("\n");
}

function formatSingleSummary(
  report: EvalReport,
  meta: { count: number; modeLabel: string; outputPath: string },
): string {
  const summary = report.summary;
  const outlineCount = report.perQuery.filter((item) => item.intent === "outline").length;
  const pageCovPart =
    summary.outlinePageCoverage === undefined
      ? ""
      : ` PageCov=${summary.outlinePageCoverage.toFixed(3)}`;
  const lines = [
    `评测完成：${meta.count} 条查询（${meta.modeLabel}）`,
    `Hit@5=${summary.hitAt5.toFixed(3)} Recall@5=${summary.recallAt5.toFixed(3)} MRR=${summary.mrr.toFixed(3)}`,
    outlineCount > 0
      ? `Outline=${summary.outlineCoverage.toFixed(3)}${pageCovPart}（${outlineCount} 条 outline 题，章节/页覆盖率）`
      : "Outline=—（评测集没有 outline 题）",
    `Citation=${summary.citationValidity === null ? "—" : summary.citationValidity.toFixed(3)} Fabricated=${summary.fabricatedCitationRate === null || summary.fabricatedCitationRate === undefined ? "—" : summary.fabricatedCitationRate.toFixed(3)} NotFoundAcc=${summary.notFoundAccuracy === null || summary.notFoundAccuracy === undefined ? "—" : summary.notFoundAccuracy.toFixed(3)} UncitedSeg=${summary.uncitedSegmentRatio === null || summary.uncitedSegmentRatio === undefined ? "—" : summary.uncitedSegmentRatio.toFixed(3)} Refusal=${summary.refusalAccuracy === null ? "—" : summary.refusalAccuracy.toFixed(3)} Latency=${summary.avgLatencyMs.toFixed(0)}ms`,
  ];
  if (
    summary.cacheReadRatio !== undefined ||
    summary.avgReasoningTokens !== undefined ||
    summary.usedSummaryTreeCount !== undefined
  ) {
    const cacheText =
      summary.cacheReadRatio === null || summary.cacheReadRatio === undefined
        ? "—"
        : `${(summary.cacheReadRatio * 100).toFixed(1)}%`;
    const reasonText =
      summary.avgReasoningTokens === null || summary.avgReasoningTokens === undefined
        ? "—"
        : summary.avgReasoningTokens.toFixed(1);
    lines.push(
      `P1-1: CacheReadRatio=${cacheText} AvgReasoningTokens=${reasonText} UsedSummaryTree=${summary.usedSummaryTreeCount ?? 0}`,
    );
  }
  const quantiles = formatRerankQuantiles(report);
  if (quantiles) lines.push(quantiles);
  lines.push(`报告：${meta.outputPath}`);
  return lines.join("\n");
}

async function main(): Promise<void> {
  const cli = parseEvalCliArgs(process.argv.slice(2));

  // P1-3.5：教学防泄漏对照评测（Baseline vs Coach + Critic 护栏）
  if (cli.coachEval) {
    const loadedCases = await loadCoachEvalCases(cli.queriesPath);
    const cases = cli.limit !== null ? loadedCases.slice(0, cli.limit) : loadedCases;

    let smartChat;
    let fastChat;
    let coachConfig;
    let modelInfo;
    if (cli.live) {
      const liveConfig = loadConfig();
      const liveClients = createClients(liveConfig, { env: process.env });
      for (const warning of liveClients.warnings) {
        process.stderr.write(`${warning}\n`);
      }
      smartChat = liveClients.smartChat ?? liveClients.chat;
      fastChat = liveClients.fastChat ?? liveClients.chat;
      coachConfig = liveConfig.coach;
      modelInfo = {
        smartModel: resolveChatRoleConfig(liveConfig.llm, "smart").model,
        fastModel: resolveChatRoleConfig(liveConfig.llm, "fast").model,
      };
    }

    const report = await runCoachEval({
      cases,
      mode: cli.live ? "live" : "offline",
      ...(coachConfig === undefined ? {} : { coachConfig }),
      ...(smartChat === undefined ? {} : { smartChat }),
      ...(fastChat === undefined ? {} : { fastChat }),
      ...(modelInfo === undefined ? {} : { modelInfo }),
    });

    const outDir = join(REPO_ROOT, "data/eval/local");
    const outputPath =
      cli.out ?? join(outDir, `coach-eval-${cli.live ? "live" : "offline"}-${timestamp()}.json`);
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");

    process.stdout.write(`${formatCoachEvalReport(report, outputPath)}\n`);
    if (!cli.live && hasCoachEvalGateFailure(report)) {
      process.exitCode = 1;
    }
    return;
  }

  // P1-4.5：认知记忆防虚增与长会话防 Context Rot 离线确定性评测门禁（ADR-022 / ADR-023）
  if (cli.memoryEval) {
    const report = await runMemoryEval();
    const outDir = join(REPO_ROOT, "data/eval/local");
    const outputPath = cli.out ?? join(outDir, `memory-eval-${timestamp()}.json`);
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");

    process.stdout.write(`${formatMemoryEvalReport(report, outputPath)}\n`);
    if (hasMemoryEvalGateFailure(report)) {
      process.exitCode = 1;
    }
    return;
  }

  // P1-1.5：只读核验指定课程已生成 W1 摘要树的页码覆盖率与入库引用有效率
  if (cli.summaryCheck) {
    const targetDb = cli.dbPath ?? join(REPO_ROOT, "data/study.db");
    const db = openReadonlyDatabase(targetDb);
    try {
      const targetCourseId = cli.courseId ?? listCourses(db)[0]?.id;
      if (!targetCourseId) {
        throw new Error("数据库中没有课程，无法执行摘要树核验；请用 --course 指定课程 ID。");
      }
      const quality = evaluateCourseSummaryTree(db, targetCourseId);
      const formatted = formatSummaryQualityReport(quality);
      if (cli.out !== null) {
        await mkdir(dirname(cli.out), { recursive: true });
        await writeFile(cli.out, `${JSON.stringify(quality, null, 2)}\n`, "utf8");
      }
      process.stdout.write(`${formatted}\n`);
    } finally {
      db.close();
    }
    return;
  }

  // P1-2.5：只读核验指定课程课堂转录稿的对齐块占比、覆盖主课件页数、独立转录稿块数与时间戳覆盖率
  if (cli.alignmentCheck) {
    const targetDb = cli.dbPath ?? join(REPO_ROOT, "data/study.db");
    const db = openReadonlyDatabase(targetDb);
    try {
      const targetCourseId = cli.courseId ?? listCourses(db)[0]?.id;
      if (!targetCourseId) {
        throw new Error("数据库中没有课程，无法执行实录对齐核验；请用 --course 指定课程 ID。");
      }
      const report = evaluateCourseTranscriptAlignment(db, targetCourseId);
      const formatted = formatAlignmentQualityReport(report);
      if (cli.out !== null) {
        await mkdir(dirname(cli.out), { recursive: true });
        await writeFile(cli.out, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      }
      process.stdout.write(`${formatted}\n`);
    } finally {
      db.close();
    }
    return;
  }

  // P1-1.5：汇总本地 answer.jsonl 的缓存命中率、快/慢角色 TTFT 与思考 token 均值
  if (cli.answerLogPath !== null) {
    const raw = await readFile(cli.answerLogPath, "utf8");
    const records: Record<string, unknown>[] = [];
    for (const line of raw.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object") {
          records.push(parsed as Record<string, unknown>);
        }
      } catch {
        // 忽略损坏行
      }
    }
    const metrics = summarizeAnswerLogMetrics(records);
    const formatted = formatAnswerLogMetrics(metrics);
    if (cli.out !== null) {
      await mkdir(dirname(cli.out), { recursive: true });
      await writeFile(cli.out, `${JSON.stringify(metrics, null, 2)}\n`, "utf8");
    }
    process.stdout.write(`${formatted}\n`);
    return;
  }

  const loadedQueries: EvalQuery[] =
    cli.singleQuery !== null
      ? [
          evalQuerySchema.parse({
            id: "q_adhoc",
            courseId: cli.courseId ?? "course_eval",
            query: cli.singleQuery,
            goldChunkIds: [],
            goldPages: [],
            answerable: true,
          }),
        ]
      : (await loadEvalQueries(cli.queriesPath)).queries;
  const queries = cli.limit !== null ? loadedQueries.slice(0, cli.limit) : loadedQueries;

  const config = cli.provider === "config" ? loadConfig() : undefined;
  const clients =
    cli.provider === "config" && config
      ? createClients(config, { env: process.env })
      : createMockClients({ embeddingDim: 8 });
  if (cli.provider === "config") {
    for (const warning of clients.warnings) {
      // retrieval 档不调用 chat，跳过缺 chat apiKey 的噪声提示
      if (cli.stage === "retrieval" && warning.startsWith("chat provider 缺少环境变量")) {
        continue;
      }
      process.stderr.write(`${warning}\n`);
    }
  }

  // Stage 1.3：标注辅助（只输出每题 Top-20 候选，不生成评分报告）
  if (cli.showCandidates) {
    const candidateMode: EvalOptions["retrieval"] =
      cli.retrieval === "all" ? "hybrid" : cli.retrieval;
    const candidateRerank = cli.noRerank
      ? false
      : cli.rerank || clients.rerank !== null;
    const fixturesDir = join(REPO_ROOT, "fixtures");
    const collected = await collectQueryCandidates({
      queries,
      ...(cli.dbPath === null ? { fixturesDir } : { dbPath: cli.dbPath }),
      ...(cli.courseId === null ? {} : { courseId: cli.courseId }),
      ...(config === undefined ? {} : { config }),
      clients,
      retrieval: candidateMode,
      rerank: candidateRerank,
      sourceFilter: cli.sourceFilter,
      topK: 20,
    });
    const formatted = formatCandidatesReport(collected.groups);
    if (cli.out !== null) {
      await mkdir(dirname(cli.out), { recursive: true });
      await writeFile(cli.out, `${formatted}\n`, "utf8");
    }
    process.stdout.write(`${formatted}\n`);
    return;
  }

  const baseline =
    cli.comparePath !== null ? await loadBaselineReport(cli.comparePath) : null;

  // Track B 四组检索对比矩阵（--db + --stage=retrieval + 未指定 --compare + 未锁定单一 retrieval）
  if (
    cli.dbPath !== null &&
    cli.stage === "retrieval" &&
    cli.retrieval === "all" &&
    baseline === null
  ) {
    const matrix = await runRetrievalMatrix({
      dbPath: cli.dbPath,
      ...(cli.courseId === null ? {} : { courseId: cli.courseId }),
      queries,
      ...(config === undefined ? {} : { config }),
      clients,
      parentChild: cli.parentChild,
      sourceFilter: cli.sourceFilter,
      topK: 5,
    });
    const ts = timestamp();
    const outDir =
      cli.out !== null && cli.out.endsWith(".json")
        ? dirname(cli.out)
        : (cli.out ?? join(REPO_ROOT, "data/eval/local"));
    await mkdir(outDir, { recursive: true });
    const basePrefix =
      cli.out !== null && cli.out.endsWith(".json")
        ? cli.out.replace(/\.json$/iu, "")
        : join(outDir, `track-b-${ts}`);

    const groups: Array<{ slug: string; label: string; report: EvalReport }> = [
      { slug: "bm25", label: "bm25", report: matrix.reports.bm25 },
      { slug: "vector", label: "vector", report: matrix.reports.vector },
      { slug: "hybrid", label: "hybrid", report: matrix.reports.hybrid },
      { slug: "hybrid-rerank", label: "hybrid + rerank", report: matrix.reports.hybridRerank },
    ];
    for (const group of groups) {
      const toSave = cli.redact ? redactEvalReport(group.report) : group.report;
      await writeFile(
        `${basePrefix}-${group.slug}.json`,
        `${JSON.stringify(toSave, null, 2)}\n`,
        "utf8",
      );
    }
    const matrixSummaryPath = `${basePrefix}-summary.json`;
    await writeFile(
      matrixSummaryPath,
      `${JSON.stringify(
        {
          createdAt: new Date().toISOString(),
          courseId: matrix.courseId,
          sourceFilter: cli.sourceFilter,
          queryCount: queries.length,
          summaries: Object.fromEntries(
            groups.map((group) => [group.slug, group.report.summary]),
          ),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const sourceTag = cli.sourceFilter === "all" ? "" : `, source=${cli.sourceFilter}`;
    const outputLines = [
      `Track B 只读检索评测完成：${queries.length} 条查询（course=${matrix.courseId}${sourceTag}）`,
      formatMatrixTable(groups.map(({ label, report }) => ({ label, report }))),
    ];
    const quantiles = formatRerankQuantiles(matrix.reports.hybridRerank);
    if (quantiles) outputLines.push(quantiles);
    outputLines.push(`报告前缀：${basePrefix}-{bm25,vector,hybrid,hybrid-rerank,summary}.json`);
    process.stdout.write(`${outputLines.join("\n")}\n`);
    return;
  }

  const singleRetrieval: EvalOptions["retrieval"] =
    !cli.retrievalExplicit && baseline !== null
      ? baseline.options.retrieval
      : cli.retrieval === "all"
        ? "hybrid"
        : cli.retrieval;
  const effectiveRerank =
    !cli.rerankExplicit && baseline !== null ? baseline.options.rerank : cli.rerank;
  const effectiveParentChild =
    !cli.parentChildExplicit && baseline !== null
      ? baseline.options.parentChild
      : cli.parentChild;
  const effectiveTopK = baseline?.options.topK ?? 5;
  const effectiveStage: EvalStage =
    !cli.stageExplicit && baseline?.stage !== undefined ? baseline.stage : cli.stage;

  const options: Partial<EvalOptions> = {
    retrieval: singleRetrieval,
    rerank: effectiveRerank,
    parentChild: effectiveParentChild,
    topK: effectiveTopK,
  };
  const fixturesDir = join(REPO_ROOT, "fixtures");
  const report = await runEval({
    queries,
    options,
    stage: effectiveStage,
    sourceFilter: cli.sourceFilter,
    ...(cli.groundingPolicy === null ? {} : { groundingPolicy: cli.groundingPolicy }),
    ...(cli.dbPath === null ? { fixturesDir } : { dbPath: cli.dbPath }),
    ...(cli.courseId === null ? {} : { courseId: cli.courseId }),
    ...(config === undefined ? {} : { config }),
    clients,
    useLlm: cli.provider === "config" && effectiveStage === "end2end",
  });

  const defaultOutDir =
    cli.dbPath !== null
      ? join(REPO_ROOT, "data/eval/local")
      : join(REPO_ROOT, "data/eval/results");
  const outputPath = cli.out ?? join(defaultOutDir, `${timestamp()}.json`);
  const toSave = cli.redact ? redactEvalReport(report) : report;
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(toSave, null, 2)}\n`, "utf8");

  const sourceSuffix = cli.sourceFilter === "all" ? "" : ` / source=${cli.sourceFilter}`;
  const modeLabel = `${cli.dbPath ? "track-b" : cli.provider} / ${effectiveStage} / ${singleRetrieval}${effectiveRerank ? " + rerank" : ""}${sourceSuffix}`;
  process.stdout.write(
    `${formatSingleSummary(report, {
      count: queries.length,
      modeLabel,
      outputPath,
    })}\n`,
  );

  if (baseline !== null && cli.comparePath !== null) {
    const comparison = compareReports(report, baseline);
    process.stdout.write(
      `\n${formatComparisonReport(comparison, basename(cli.comparePath))}\n`,
    );
    if (cli.failOnRegression && comparison.hasRegression) {
      process.exitCode = 1;
    }
  }
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`评测失败：${message}\n`);
    process.exitCode = 1;
  });
}
