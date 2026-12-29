import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { evalQuerySchema } from "@study-agent/shared";
import { afterAll, describe, expect, it } from "vitest";

import {
  createCourse,
  createDatabase,
  createDocument,
  getVersionChunks,
  openReadonlyDatabase,
  replaceDocumentSummaries,
  replaceVersion,
  updateDocumentStatus,
  updateDocumentSummaryStatus,
  VectorIndex,
} from "../db/index.js";
import { IngestService } from "../ingest/service.js";
import { MockEmbeddingClient, MockLlmClient, MockRerankClient } from "../llm/mocks.js";
import { makeChunk } from "../test-support/database.js";
import { parseEvalCliArgs } from "./cli.js";
import { collectQueryCandidates, formatCandidatesReport } from "./candidates.js";
import { compareReports, formatComparisonReport, loadBaselineReport } from "./compare.js";
import { loadEvalQueries } from "./dataset.js";
import { computeQuantiles, evaluateQuery, summarize } from "./metrics.js";
import {
  evaluateCourseSummaryTree,
  evaluateCourseTranscriptAlignment,
  formatAlignmentQualityReport,
  formatAnswerLogMetrics,
  formatSummaryQualityReport,
  summarizeAnswerLogMetrics,
} from "./p1-checks.js";
import { evalConfig, redactEvalReport, runEval, runRetrievalMatrix } from "./runner.js";
import type { ChunkHit } from "@study-agent/shared";

function hit(overrides: Partial<ChunkHit> & { chunkId: string }): ChunkHit {
  return {
    documentId: "doc_1",
    courseId: "course_1",
    documentTitle: "第一讲",
    pageStart: 1,
    pageEnd: 1,
    text: "资料",
    score: 1,
    matchedBy: "rrf",
    ...overrides,
  };
}

const query = evalQuerySchema.parse({
  id: "q1",
  courseId: "course_1",
  query: "梯度下降",
  goldChunkIds: ["ch_1"],
  goldPages: [2],
  answerable: true,
});

const tempDirs: string[] = [];

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("eval dataset", () => {
  it("读取 JSONL 并校验 schema", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eval-dataset-"));
    tempDirs.push(dir);
    const path = join(dir, "queries.jsonl");
    await writeFile(path, `${JSON.stringify(query)}\n\n`, "utf8");
    const dataset = await loadEvalQueries(path);
    expect(dataset.queries).toHaveLength(1);
    expect(dataset.queries[0]?.id).toBe("q1");
  });

  it("重复 id / 非法行报错", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eval-dataset-"));
    tempDirs.push(dir);
    const duplicate = join(dir, "duplicate.jsonl");
    await writeFile(
      duplicate,
      `${JSON.stringify(query)}\n${JSON.stringify(query)}\n`,
      "utf8",
    );
    await expect(loadEvalQueries(duplicate)).rejects.toThrow(/重复 id/);

    const invalid = join(dir, "invalid.jsonl");
    await writeFile(invalid, "{not json}\n", "utf8");
    await expect(loadEvalQueries(invalid)).rejects.toThrow(/合法 JSON/);
  });
});

describe("eval metrics", () => {
  it("按 gold chunk 与 gold page 计算命中、召回和 MRR", () => {
    const result = evaluateQuery({
      query,
      hits: [hit({ chunkId: "ch_0" }), hit({ chunkId: "ch_1", pageStart: 2 })],
      citedChunkIds: ["ch_1"],
      refused: false,
      latencyMs: 12,
    });
    expect(result.hitAt5).toBe(true);
    expect(result.recallAt5).toBe(1);
    expect(result.reciprocalRank).toBe(0.5);
    expect(result.citedChunkIds).toEqual(["ch_1"]);
  });

  it("汇总时检索指标只统计 answerable，拒答准确率统计全部", () => {
    const answerable = evaluateQuery({
      query,
      hits: [hit({ chunkId: "ch_1" })],
      citedChunkIds: ["ch_1"],
      refused: false,
      latencyMs: 10,
    });
    const unanswerable = evaluateQuery({
      query: evalQuerySchema.parse({
        ...query,
        id: "q2",
        answerable: false,
        goldChunkIds: [],
        goldPages: [],
      }),
      hits: [],
      citedChunkIds: [],
      refused: true,
      latencyMs: 20,
    });
    const summary = summarize({
      results: [answerable, unanswerable],
      citationValidity: 1,
    });
    expect(summary.hitAt5).toBe(1);
    expect(summary.refusalAccuracy).toBe(1);
    expect(summary.avgLatencyMs).toBe(15);
  });
});

describe("outline 题（I-04 / D-9）", () => {
  const outlineQuery = evalQuerySchema.parse({
    id: "outline_q1",
    courseId: "course_eval",
    documentId: "doc_eval_notes",
    query: "这门课的大纲是什么？",
    goldChunkIds: [],
    goldPages: [],
    answerable: true,
    intent: "outline",
    goldSectionPaths: ["第一讲 监督学习", "第四讲 模型评估"],
  });

  it("章节覆盖率替代 Hit@5", () => {
    const covered = evaluateQuery({
      query: outlineQuery,
      hits: [
        hit({ chunkId: "ch_1", sectionPath: "第一讲 监督学习" }),
        hit({ chunkId: "ch_2", sectionPath: "第四讲 模型评估" }),
      ],
      citedChunkIds: [],
      refused: false,
      latencyMs: 5,
    });
    expect(covered.sectionCoverage).toBe(1);
    expect(covered.returnedSectionPaths).toContain("第四讲 模型评估");

    const partial = evaluateQuery({
      query: outlineQuery,
      hits: [hit({ chunkId: "ch_1", sectionPath: "第一讲 监督学习" })],
      citedChunkIds: [],
      refused: false,
      latencyMs: 5,
    });
    expect(partial.sectionCoverage).toBe(0.5);
    expect(partial.hitAt5).toBe(true);

    // 汇总时 outline 题不计入 Hit@5 / Recall / MRR，只进 outlineCoverage。
    const summary = summarize({
      results: [partial],
      citationValidity: 1,
    });
    expect(summary.hitAt5).toBe(0);
    expect(summary.outlineCoverage).toBe(0.5);
  });

  it("真实评测集 fixture 上 outline 覆盖全部标注章节", async () => {
    const report = await runEval({
      queries: [outlineQuery],
      options: { retrieval: "hybrid", topK: 5 },
    });
    expect(report.perQuery[0]?.intent).toBe("outline");
    expect(report.perQuery[0]?.sectionCoverage).toBe(1);
    expect(report.summary.outlineCoverage).toBe(1);
    expect(report.perQuery[0]?.returnedSectionPaths).toContain("第二讲 梯度下降");
    // outline 题不走向量 / 重排，因此不会出现重排分数。
    expect(report.perQuery[0]?.rerankScores).toBeUndefined();
  }, 30_000);

  it("runner 兼容携带 history 的多轮题与带 goldPages 的 outline 题（Stage 1.6）", async () => {
    const multiTurnRetrieve = evalQuerySchema.parse({
      id: "mt_q1",
      courseId: "course_eval",
      documentId: "doc_eval_notes",
      query: "梯度下降如何更新参数？",
      goldChunkIds: ["doc_eval_notes_v1_000"],
      goldPages: [1],
      answerable: true,
      history: [
        { role: "user", content: "什么是监督学习？" },
        { role: "assistant", content: "监督学习使用带标签的数据训练模型。" },
      ],
    });
    const outlineWithGoldPages = evalQuerySchema.parse({
      id: "outline_pages_q1",
      courseId: "course_eval",
      documentId: "doc_eval_storage",
      query: "08节讲了什么？",
      goldChunkIds: [],
      goldPages: [1, 3, 5],
      answerable: true,
      intent: "outline",
      goldSectionPaths: [],
    });
    const report = await runEval({
      queries: [multiTurnRetrieve, outlineWithGoldPages],
      options: { retrieval: "bm25", topK: 5 },
    });
    expect(report.perQuery).toHaveLength(2);
    expect(report.perQuery[0]?.hitAt5).toBe(true);
    expect(report.perQuery[1]?.pageCoverage).toBe(1);
    expect(report.perQuery[1]?.sectionCoverage).toBe(1);
  }, 30_000);

  it("runner 对携带 history 的指代追问题执行查询补全，显著提升召回（Stage 2.2 / ADR-018）", async () => {
    const anaphoricQuery = evalQuerySchema.parse({
      id: "mt_anaphora",
      courseId: "course_eval",
      documentId: "doc_eval_storage",
      query: "它具体是如何保证一致性的？",
      goldChunkIds: ["doc_eval_storage_v1_003"],
      goldPages: [4],
      answerable: true,
      history: [
        { role: "user", content: "什么是写时复制（COW）？" },
        { role: "assistant", content: "写时复制在更新数据时不原地覆写。" },
      ],
    });
    const report = await runEval({
      queries: [anaphoricQuery],
      stage: "retrieval",
      options: { retrieval: "bm25", topK: 5 },
    });
    expect(report.perQuery[0]?.hitAt5).toBe(true);
  }, 30_000);
});

describe("runEval offline", () => {
  it("在 fixture 上生成可复现的评测报告", async () => {
    const evalQuery = evalQuerySchema.parse({
      id: "eval_q1",
      courseId: "course_eval",
      documentId: "doc_eval_notes",
      query: "梯度下降",
      goldChunkIds: ["doc_eval_notes_v1_000"],
      goldPages: [1],
      answerable: true,
    });
    const report = await runEval({
      queries: [evalQuery],
      options: { retrieval: "bm25", topK: 5 },
    });
    expect(report.perQuery).toHaveLength(1);
    expect(report.perQuery[0]?.id).toBe("eval_q1");
    expect(report.summary.hitAt5).toBe(1);
    expect(report.summary.citationValidity).toBe(1);
    expect(report.summary.fabricatedCitationRate).toBe(0);
    expect(report.summary.notFoundAccuracy).toBe(1);
    expect(report.summary.uncitedSegmentRatio).toBe(0);
    expect(report.summary.refusalAccuracy).toBeNull();

    // strict 模式下继续输出 refusalAccuracy（ADR-015 第 8 条）
    const strictReport = await runEval({
      queries: [evalQuery],
      groundingPolicy: "strict",
      options: { retrieval: "bm25", topK: 5 },
    });
    expect(strictReport.summary.refusalAccuracy).toBe(1);
  }, 30_000);

  it("启用重排时报告记录原始 logit 分数", async () => {
    const evalQuery = evalQuerySchema.parse({
      id: "eval_rerank",
      courseId: "course_eval",
      documentId: "doc_eval_notes",
      query: "梯度下降",
      goldChunkIds: ["doc_eval_notes_v1_000"],
      goldPages: [1],
      answerable: true,
    });
    const report = await runEval({
      queries: [evalQuery],
      options: { retrieval: "hybrid", rerank: true, topK: 3 },
    });
    const scores = report.perQuery[0]?.rerankScores;
    expect(scores).toBeDefined();
    expect(Object.keys(scores ?? {}).length).toBeGreaterThan(0);
    for (const chunkId of report.perQuery[0]?.returnedChunkIds ?? []) {
      expect(scores?.[chunkId]).toBeTypeOf("number");
    }
  }, 30_000);
});

describe("Track B 只读检索矩阵与分位数（Stage 1.2 / ADR-005）", () => {
  it("以 SQLite readonly 模式运行四组检索对比，拒绝任何写操作且数据库字节完全不变", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eval-track-b-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "study.db");

    const writable = createDatabase(dbPath);
    const course = createCourse(writable, { id: "course_ro", name: "存储系统" });
    const doc = createDocument(writable, {
      id: "doc_ro",
      courseId: course.id,
      title: "08_存储.pdf",
      kind: "pdf",
      sourcePath: "course_ro/raw/doc_ro.pdf",
      status: "ready",
      pageCount: 3,
    });
    replaceVersion(writable, {
      documentId: doc.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "ro_c1",
          ordinal: 0,
          pageStart: 1,
          pageEnd: 1,
          text: "超级块记录文件系统魔数与空闲块计数。",
          embedding: [1, 0],
        }),
        makeChunk({
          id: "ro_c2",
          ordinal: 1,
          pageStart: 2,
          pageEnd: 2,
          text: "写时复制通过分配新空闲块并原子切换根指针保证一致性。",
          embedding: [0, 1],
        }),
      ],
    });
    updateDocumentStatus(writable, doc.id, "ready");
    writable.pragma("wal_checkpoint(TRUNCATE)");
    writable.close();

    const roCheck = openReadonlyDatabase(dbPath);
    expect(roCheck.readonly).toBe(true);
    expect(() =>
      roCheck.prepare("DELETE FROM courses WHERE id = ?").run(course.id),
    ).toThrow(/readonly/i);
    roCheck.close();

    const hashBefore = createHash("sha256")
      .update(await readFile(dbPath))
      .digest("hex");

    const queries = [
      evalQuerySchema.parse({
        id: "tb_q1",
        courseId: course.id,
        query: "超级块记录什么",
        goldChunkIds: ["ro_c1"],
        goldPages: [1],
        answerable: true,
      }),
      evalQuerySchema.parse({
        id: "tb_q2",
        courseId: course.id,
        query: "今天天气如何",
        goldChunkIds: [],
        goldPages: [],
        answerable: false,
      }),
    ];

    const matrix = await runRetrievalMatrix({
      dbPath,
      courseId: course.id,
      queries,
      clients: {
        chat: new MockLlmClient(),
        embedding: new MockEmbeddingClient({
          dim: 2,
          vectors: {
            超级块记录什么: [1, 0],
            今天天气如何: [0.5, 0.5],
          },
        }),
        rerank: new MockRerankClient({
          scores: { ro_c1: 0.91, ro_c2: 0.12 },
        }),
        warnings: [],
      },
    });

    const hashAfter = createHash("sha256")
      .update(await readFile(dbPath))
      .digest("hex");
    expect(hashAfter).toBe(hashBefore);

    expect(matrix.reports.bm25.stage).toBe("retrieval");
    expect(matrix.reports.bm25.summary.citationValidity).toBeNull();
    expect(matrix.reports.bm25.summary.refusalAccuracy).toBeNull();
    expect(matrix.reports.bm25.summary.hitAt5).toBe(1);
    expect(matrix.reports.vector.summary.hitAt5).toBe(1);
    expect(matrix.reports.hybrid.summary.hitAt5).toBe(1);
    expect(matrix.reports.hybridRerank.summary.hitAt5).toBe(1);

    const quantiles = matrix.reports.hybridRerank.summary.rerankQuantiles;
    expect(quantiles?.all?.count).toBeGreaterThan(0);
    expect(quantiles?.answerableTop1?.p50).toBe(0.91);
    expect(quantiles?.relevantHits?.p50).toBe(0.91);
    expect(computeQuantiles([1, 2, 3, 4, 5])).toEqual({
      count: 5,
      min: 1,
      p10: 1.4,
      p50: 3,
      p90: 4.6,
      max: 5,
    });
  });

  it("parseEvalCliArgs 支持空格分隔与等号分隔的 Track B 参数", () => {
    const parsed = parseEvalCliArgs([
      "--db",
      "data/study.db",
      "--course",
      "course_abc",
      "--queries",
      "data/eval/local/queries.jsonl",
      "--stage=retrieval",
    ]);
    expect(parsed.courseId).toBe("course_abc");
    expect(parsed.stage).toBe("retrieval");
    expect(parsed.retrieval).toBe("all");
    expect(parsed.provider).toBe("config");
    expect(parsed.dbPath).toContain("study.db");
  });
});

describe("标注辅助 --show-candidates（Stage 1.3）", () => {
  it("打印每题最多 Top-20 候选（文档标题、页码、chunkId 与前 80 字预览）", async () => {
    const cli = parseEvalCliArgs([
      "--stage=retrieval",
      "--show-candidates",
      "--q",
      "超级块记录了什么",
    ]);
    expect(cli.showCandidates).toBe(true);
    expect(cli.singleQuery).toBe("超级块记录了什么");

    const { groups } = await collectQueryCandidates({
      queries: [
        evalQuerySchema.parse({
          id: "cand_q1",
          courseId: "course_eval",
          query: "超级块记录了哪些元数据",
          goldChunkIds: [],
          goldPages: [],
          answerable: true,
        }),
      ],
      topK: 20,
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.candidates.length).toBeGreaterThan(0);
    expect(groups[0]?.candidates.length).toBeLessThanOrEqual(20);

    const formatted = formatCandidatesReport(groups);
    expect(formatted).toContain("=== [cand_q1] (retrieve) 超级块记录了哪些元数据 ===");
    expect(formatted).toContain("chunkId=doc_eval_storage_v1_000");
    expect(formatted).toContain("《08_文件系统.pdf》 p.1");
    expect(formatted).toContain("超级块");
  }, 30_000);
});

describe("基线对比与回归门禁 --compare / --fail-on-regression（Stage 1.4）", () => {
  it("逐项输出指标 diff，检出退化项与退化题号，忽略延迟波动与检索档空回答指标", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eval-compare-"));
    tempDirs.push(dir);
    const basePath = join(dir, "baseline.json");

    const baseReport = {
      version: 1,
      createdAt: "2026-12-01T00:00:00.000Z",
      options: { retrieval: "hybrid" as const, rerank: false, parentChild: false, topK: 5 },
      summary: {
        hitAt5: 0.9,
        recallAt5: 0.85,
        mrr: 0.8,
        outlineCoverage: 0.75,
        citationValidity: 1,
        refusalAccuracy: 0.9,
        avgLatencyMs: 10,
      },
      perQuery: [
        {
          id: "q01",
          query: "问题1",
          answerable: true,
          intent: "retrieve" as const,
          hitAt5: true,
          recallAt5: 1,
          reciprocalRank: 1,
          returnedChunkIds: ["c1"],
          returnedSectionPaths: [],
          sectionCoverage: null,
          citedChunkIds: ["c1"],
          refused: false,
          latencyMs: 10,
        },
        {
          id: "q02",
          query: "问题2",
          answerable: true,
          intent: "retrieve" as const,
          hitAt5: false,
          recallAt5: 0,
          reciprocalRank: 0,
          returnedChunkIds: [],
          returnedSectionPaths: [],
          sectionCoverage: null,
          citedChunkIds: [],
          refused: true,
          latencyMs: 10,
        },
      ],
    };
    await writeFile(basePath, JSON.stringify(baseReport), "utf8");
    const loaded = await loadBaselineReport(basePath);

    // 无退化（即使 avgLatencyMs 变慢也不算质量退化）
    const improved = {
      ...loaded,
      summary: { ...loaded.summary, mrr: 0.85, avgLatencyMs: 25 },
      perQuery: [
        loaded.perQuery[0]!,
        { ...loaded.perQuery[1]!, hitAt5: true, recallAt5: 1, reciprocalRank: 0.5 },
      ],
    };
    const okDiff = compareReports(improved, loaded);
    expect(okDiff.hasRegression).toBe(false);
    expect(okDiff.improvedQueryIds).toEqual(["q02"]);
    expect(formatComparisonReport(okDiff, "baseline.json")).toContain("对比结论：无退化");

    // 发生退化（Hit@5 与 q01 下降）
    const degraded = {
      ...loaded,
      summary: { ...loaded.summary, hitAt5: 0.75, recallAt5: 0.7 },
      perQuery: [
        { ...loaded.perQuery[0]!, hitAt5: false, recallAt5: 0, reciprocalRank: 0 },
        loaded.perQuery[1]!,
      ],
    };
    const badDiff = compareReports(degraded, loaded);
    expect(badDiff.hasRegression).toBe(true);
    expect(badDiff.regressedMetrics.map((m) => m.key)).toEqual(["hitAt5", "recallAt5"]);
    expect(badDiff.regressedQueryIds).toEqual(["q01"]);
    const rendered = formatComparisonReport(badDiff, "baseline.json");
    expect(rendered).toContain("[退化]");
    expect(rendered).toContain("退化题号（1）：q01");

    const cli = parseEvalCliArgs([
      "--compare",
      "data/eval/results/baseline-hybrid.json",
      "--fail-on-regression",
    ]);
    expect(cli.comparePath).toContain("baseline-hybrid.json");
    expect(cli.failOnRegression).toBe(true);
  });
});

describe("Track A 去失真与报告脱敏（Stage 1.5）", () => {
  it("mockAnswer 不再偷看 answerable 真值：不可答题一旦误召回片段便会引用而非假装拒答，且 redactEvalReport 剥离明文", async () => {
    const falsePositive = evalQuerySchema.parse({
      id: "unans_hit",
      courseId: "course_eval",
      // 含“这门课”词元会命中课件，但本身是不可答行政问题
      query: "这门课最终成绩什么时候公布？",
      goldChunkIds: [],
      goldPages: [],
      answerable: false,
    });
    const report = await runEval({
      queries: [falsePositive],
      groundingPolicy: "strict",
      options: { retrieval: "vector", topK: 5 },
    });
    // vector 模式总是返回候选，去失真后的 mockAnswer 会引用第 1 条而非偷看 answerable=false 拒答
    expect(report.perQuery[0]?.refused).toBe(false);
    expect(report.summary.refusalAccuracy).toBe(0);

    const supplementReport = await runEval({
      queries: [falsePositive],
      groundingPolicy: "allow-supplement",
      options: { retrieval: "vector", topK: 5 },
    });
    expect(supplementReport.perQuery[0]?.notFound).toBe(false);
    expect(supplementReport.summary.notFoundAccuracy).toBe(0);

    const redacted = redactEvalReport(report);
    expect(redacted.perQuery[0]?.query).toBe("[REDACTED]");
    expect(redacted.perQuery[0]?.id).toBe("unans_hit");
  }, 30_000);
});

describe("P1-1.5 摘要树质量核验与缓存/思考指标统计", () => {
  it("evaluateCourseSummaryTree 计算 summaryPageCoverage 并针对真实 chunk 复核入库引用有效率", () => {
    const db = createDatabase(":memory:");
    try {
      const course = createCourse(db, { id: "course_sum_eval", name: "操作系统" });
      const doc = createDocument(db, {
        id: "doc_sum_eval",
        courseId: course.id,
        title: "08_存储.pdf",
        kind: "pdf",
        sourcePath: `${course.id}/raw/doc_sum_eval.pdf`,
        status: "ready",
        pageCount: 4,
      });
      replaceVersion(db, {
        documentId: doc.id,
        courseId: course.id,
        version: 1,
        chunks: [
          makeChunk({
            id: "se_1",
            ordinal: 0,
            pageStart: 1,
            pageEnd: 2,
            text: "超级块记录文件系统魔数与空闲块计数。",
          }),
          makeChunk({
            id: "se_2",
            ordinal: 1,
            pageStart: 3,
            pageEnd: 4,
            text: "写时复制通过原子切换根指针保证一致性。",
          }),
        ],
      });
      replaceDocumentSummaries(db, {
        documentId: doc.id,
        courseId: course.id,
        version: 1,
        nodes: [
          {
            level: "document",
            ordinal: 0,
            title: doc.title,
            pageStart: 1,
            pageEnd: 4,
            text: "整章概览。",
            citations: [
              {
                chunkId: "se_1",
                documentId: doc.id,
                courseId: course.id,
                documentTitle: doc.title,
                pageStart: 1,
                pageEnd: 2,
                quote: "超级块记录文件系统魔数与空闲块计数",
              },
            ],
            chunkIds: ["se_1"],
          },
          {
            level: "section",
            ordinal: 0,
            title: "第 1–2 页",
            pageStart: 1,
            pageEnd: 2,
            text: "- 超级块元数据。",
            citations: [
              {
                chunkId: "se_1",
                documentId: doc.id,
                courseId: course.id,
                documentTitle: doc.title,
                pageStart: 1,
                pageEnd: 2,
                quote: "超级块记录文件系统魔数",
              },
            ],
            chunkIds: ["se_1"],
          },
          {
            level: "section",
            ordinal: 1,
            title: "第 3–4 页",
            pageStart: 3,
            pageEnd: 4,
            text: "- 写时复制机制。",
            citations: [
              {
                chunkId: "se_2",
                documentId: doc.id,
                courseId: course.id,
                documentTitle: doc.title,
                pageStart: 3,
                pageEnd: 4,
                quote: "写时复制通过原子切换根指针保证一致性",
              },
            ],
            chunkIds: ["se_2"],
          },
        ],
      });
      updateDocumentSummaryStatus(db, doc.id, "ready", null);

      const report = evaluateCourseSummaryTree(db, course.id);
      expect(report.summarizedDocuments).toBe(1);
      expect(report.avgSummaryPageCoverage).toBe(1);
      expect(report.summaryCitationValidity).toBe(1);
      expect(report.validCitations).toBe(3);
      expect(report.totalCitations).toBe(3);
      expect(formatSummaryQualityReport(report)).toContain("summaryPageCoverage=100.0%");
      expect(formatSummaryQualityReport(report)).toContain("summaryCitationValidity=100.0%");
    } finally {
      db.close();
    }
  });

  it("summarizeAnswerLogMetrics 与 summarize 正确汇总缓存命中率、思考 token 与 usedSummaryTree", () => {
    const logMetrics = summarizeAnswerLogMetrics([
      {
        chatRole: "fast",
        usedSummaryTree: true,
        firstTokenMs: 420,
        usage: { inputTokens: 200, cacheReadTokens: 800, reasoningTokens: 0 },
      },
      {
        chatRole: "fast",
        usedSummaryTree: false,
        firstTokenMs: 380,
        usage: { inputTokens: 100, cacheReadTokens: 900, reasoningTokens: 0 },
      },
      {
        chatRole: "smart",
        usedSummaryTree: false,
        firstTokenMs: 2400,
        usage: { inputTokens: 500, cacheReadTokens: 500, reasoningTokens: 1200 },
      },
    ]);
    expect(logMetrics.totalTurns).toBe(3);
    expect(logMetrics.usedSummaryTreeCount).toBe(1);
    expect(logMetrics.cacheReadRatio).toBeCloseTo(2200 / 3000, 4);
    expect(logMetrics.avgReasoningTokens).toBe(400);
    expect(logMetrics.byRole.fast).toEqual({
      turns: 2,
      avgFirstTokenMs: 400,
      avgReasoningTokens: 0,
    });
    expect(logMetrics.byRole.smart).toEqual({
      turns: 1,
      avgFirstTokenMs: 2400,
      avgReasoningTokens: 1200,
    });
    expect(formatAnswerLogMetrics(logMetrics)).toContain("Prefix Cache 命中率=73.3%");

    const cli = parseEvalCliArgs([
      "--summary-check",
      "--db",
      "data/study.db",
      "--course",
      "c1",
      "--answer-log",
      "data/logs/answer.jsonl",
    ]);
    expect(cli.summaryCheck).toBe(true);
    expect(cli.answerLogPath).toContain("answer.jsonl");

    const q = evalQuerySchema.parse({
      id: "q_p1",
      courseId: "c1",
      query: "测试",
      goldChunkIds: ["ch_1"],
      goldPages: [1],
      answerable: true,
    });
    const res = evaluateQuery({
      query: q,
      hits: [],
      citedChunkIds: [],
      refused: false,
      usedSummaryTree: true,
      promptTokens: 1000,
      cacheReadTokens: 750,
      reasoningTokens: 120,
      latencyMs: 50,
    });
    const sum = summarize({ results: [res], citationValidity: 1 });
    expect(sum.cacheReadRatio).toBe(0.75);
    expect(sum.avgReasoningTokens).toBe(120);
    expect(sum.usedSummaryTreeCount).toBe(1);
  });
});

describe("P1-2.5 多源对照过滤、实录对齐诊断与双源混合召回", () => {
  it("parseEvalCliArgs 解析 --source-filter 与 --alignment-check 并拒绝非法来源过滤", () => {
    const slideCli = parseEvalCliArgs([
      "--db",
      "data/study.db",
      "--course",
      "course_1",
      "--source-filter=slide",
      "--alignment-check",
    ]);
    expect(slideCli.sourceFilter).toBe("slide");
    expect(slideCli.alignmentCheck).toBe(true);

    const defaultCli = parseEvalCliArgs(["--stage=retrieval"]);
    expect(defaultCli.sourceFilter).toBe("all");
    expect(defaultCli.alignmentCheck).toBe(false);

    expect(() => parseEvalCliArgs(["--source-filter=invalid"])).toThrow(
      /--source-filter 只能是 all \/ slide/,
    );
  });

  it("evaluateCourseTranscriptAlignment 在只读 SQLite 上准确统计关联对齐占比、覆盖页数、独立实录块与时间戳比例", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eval-align-check-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "align.db");

    const writable = createDatabase(dbPath);
    const course = createCourse(writable, { id: "course_align", name: "文件系统" });
    const emptyCourse = createCourse(writable, { id: "course_empty", name: "空课程" });
    const pdfDoc = createDocument(writable, {
      id: "doc_pdf",
      courseId: course.id,
      title: "08_存储.pdf",
      kind: "pdf",
      sourcePath: `${course.id}/raw/doc_pdf.pdf`,
      status: "ready",
      pageCount: 5,
    });
    replaceVersion(writable, {
      documentId: pdfDoc.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "pdf_c1",
          ordinal: 0,
          pageStart: 1,
          pageEnd: 1,
          text: "超级块记录文件系统魔数。",
        }),
      ],
    });
    updateDocumentStatus(writable, pdfDoc.id, "ready");

    const linkedDoc = createDocument(writable, {
      id: "doc_tr_linked",
      courseId: course.id,
      title: "第8讲实录.txt",
      kind: "transcript",
      linkedDocumentId: pdfDoc.id,
      sourcePath: `${course.id}/raw/doc_tr_linked.txt`,
      status: "ready",
      pageCount: 1,
    });
    replaceVersion(writable, {
      documentId: linkedDoc.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "tr_l1",
          ordinal: 0,
          pageStart: 1,
          pageEnd: 2,
          text: "关于超级块，考试常考元数据字段。",
          sourceKind: "transcript",
          alignedDocumentId: pdfDoc.id,
          timeStartSec: 30,
          timeEndSec: 75,
        }),
        makeChunk({
          id: "tr_l2",
          ordinal: 1,
          pageStart: 4,
          pageEnd: 4,
          text: "写时复制的工程案例讲解。",
          sourceKind: "transcript",
          alignedDocumentId: pdfDoc.id,
          timeStartSec: 180,
          timeEndSec: 230,
        }),
        makeChunk({
          id: "tr_l3",
          ordinal: 2,
          pageStart: 1,
          pageEnd: 1,
          text: "下周停课一次，大家注意通知。",
          sourceKind: "transcript",
          alignedDocumentId: null,
          timeStartSec: 250,
          timeEndSec: 265,
        }),
      ],
    });
    updateDocumentStatus(writable, linkedDoc.id, "ready");

    const standaloneDoc = createDocument(writable, {
      id: "doc_tr_solo",
      courseId: course.id,
      title: "期末串讲.txt",
      kind: "transcript",
      linkedDocumentId: null,
      sourcePath: `${course.id}/raw/doc_tr_solo.txt`,
      status: "ready",
      pageCount: 1,
    });
    replaceVersion(writable, {
      documentId: standaloneDoc.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "tr_s1",
          ordinal: 0,
          pageStart: 1,
          pageEnd: 1,
          text: "无时间戳独立串讲段一。",
          sourceKind: "transcript",
          alignedDocumentId: null,
          timeStartSec: null,
          timeEndSec: null,
        }),
        makeChunk({
          id: "tr_s2",
          ordinal: 1,
          pageStart: 1,
          pageEnd: 1,
          text: "带时间戳独立串讲段二。",
          sourceKind: "transcript",
          alignedDocumentId: null,
          timeStartSec: 600,
          timeEndSec: 650,
        }),
      ],
    });
    updateDocumentStatus(writable, standaloneDoc.id, "ready");
    writable.pragma("wal_checkpoint(TRUNCATE)");
    writable.close();

    const roDb = openReadonlyDatabase(dbPath);
    try {
      const report = evaluateCourseTranscriptAlignment(roDb, course.id);
      expect(report.linkedTranscriptDocuments).toBe(1);
      expect(report.standaloneTranscriptDocuments).toBe(1);
      expect(report.linkedTotalChunks).toBe(3);
      expect(report.linkedAlignedChunks).toBe(2);
      expect(report.alignedChunkRatio).toBeCloseTo(2 / 3, 4);
      // 覆盖页 1, 2, 4 共 3 页
      expect(report.coveredMainSlidePages).toBe(3);
      expect(report.standaloneTranscriptChunks).toBe(2);
      expect(report.totalTranscriptChunks).toBe(5);
      expect(report.timestampedChunks).toBe(4);
      expect(report.timestampCoverageRatio).toBeCloseTo(4 / 5, 4);
      expect(report.linkedDocuments[0]).toMatchObject({
        documentId: linkedDoc.id,
        linkedDocumentId: pdfDoc.id,
        linkedDocumentPageCount: 5,
        totalChunks: 3,
        alignedChunks: 2,
        unalignedChunks: 1,
        coveredPages: 3,
        timestampedChunks: 3,
      });

      const formatted = formatAlignmentQualityReport(report);
      expect(formatted).toContain("alignedChunkRatio=66.7%");
      expect(formatted).toContain("coveredMainSlidePages=3");
      expect(formatted).toContain("standaloneTranscriptChunks=2");
      expect(formatted).toContain("timestampCoverage=80.0%");
      expect(formatted).toContain("coveredPages=3/5");

      const emptyReport = evaluateCourseTranscriptAlignment(roDb, emptyCourse.id);
      expect(emptyReport.linkedTranscriptDocuments).toBe(0);
      expect(emptyReport.standaloneTranscriptDocuments).toBe(0);
      expect(emptyReport.alignedChunkRatio).toBeNull();
      expect(emptyReport.timestampCoverageRatio).toBeNull();
      expect(formatAlignmentQualityReport(emptyReport)).toContain("alignedChunkRatio=—");
    } finally {
      roDb.close();
    }
  });

  it("双源夹具（PDF + 带时间戳关联实录）：--source-filter=slide 准确屏蔽 transcript，all 提升双源混合召回", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eval-dual-source-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "dual.db");
    const fixturesDir = fileURLToPath(new URL("../../../../fixtures", import.meta.url));
    const config = evalConfig(dir);
    const db = createDatabase(dbPath);
    const embedding = new MockEmbeddingClient({ dim: 8 });
    const vectorIndex = new VectorIndex(db);
    const ingest = new IngestService({ db, config, embedding, vectorIndex });

    const course = createCourse(db, { id: "course_dual", name: "操作系统存储" });
    const rawDir = join(config.paths.coursesDir, course.id, "raw");
    await mkdir(rawDir, { recursive: true });

    const pdfId = "doc_dual_pdf";
    await copyFile(join(fixturesDir, "08_storage.pdf"), join(rawDir, `${pdfId}.pdf`));
    createDocument(db, {
      id: pdfId,
      courseId: course.id,
      title: "08_文件系统.pdf",
      kind: "pdf",
      sourcePath: `${course.id}/raw/${pdfId}.pdf`,
    });
    await ingest.processDocument(pdfId);

    const transcriptId = "doc_dual_transcript";
    const transcriptContent = [
      "[00:01:10] 我们先看第一页超级块 superblock 和元数据布局。老师这里补充一个课件上没写的口诀：银杏叶归档法用来类比超级块检查点备份，考试特别爱追问这个工程类比。",
      "[00:04:20] 接着看写时复制 COW 与日志机制，更新数据时不原地覆写，而是写到新空闲块再原子切换根指针。实际工程里 ZFS 的事务组提交还会做青铜铃铛双缓冲刷盘演练来防止断电撕裂。",
    ].join("\n");
    await writeFile(join(rawDir, `${transcriptId}.txt`), transcriptContent, "utf8");
    createDocument(db, {
      id: transcriptId,
      courseId: course.id,
      title: "08_文件系统_课堂实录.txt",
      kind: "transcript",
      linkedDocumentId: pdfId,
      sourcePath: `${course.id}/raw/${transcriptId}.txt`,
    });
    await ingest.processDocument(transcriptId);

    const pdfChunks = getVersionChunks(db, pdfId, 1);
    const transcriptChunks = getVersionChunks(db, transcriptId, 1);
    expect(pdfChunks.length).toBeGreaterThan(0);
    expect(transcriptChunks.length).toBeGreaterThan(0);
    const oralChunk = transcriptChunks.find((c) => c.text.includes("银杏叶归档法"));
    expect(oralChunk).toBeDefined();
    expect(oralChunk?.sourceKind).toBe("transcript");
    expect(oralChunk?.timeStartSec).toBe(70);

    const alignStats = evaluateCourseTranscriptAlignment(db, course.id);
    expect(alignStats.linkedTranscriptDocuments).toBe(1);
    expect(alignStats.linkedAlignedChunks).toBeGreaterThan(0);
    expect(alignStats.timestampCoverageRatio).toBe(1);

    db.pragma("wal_checkpoint(TRUNCATE)");
    db.close();

    const transcriptChunkIdSet = new Set(transcriptChunks.map((c) => c.id));
    const queries = [
      evalQuerySchema.parse({
        id: "dual_q_slide",
        courseId: course.id,
        query: "超级块记录哪些文件系统元数据？",
        goldChunkIds: [pdfChunks[0]!.id],
        goldPages: [1],
        answerable: true,
      }),
      evalQuerySchema.parse({
        id: "dual_q_oral",
        courseId: course.id,
        query: "老师课堂补充的银杏叶归档法类比什么概念？",
        goldChunkIds: [oralChunk!.id],
        // 该口语补充仅存在于课堂实录中（主课件对应页未写），因此不标 goldPages，避免纯课件按页误计命中
        goldPages: [],
        answerable: true,
      }),
    ];

    const clients = {
      chat: new MockLlmClient(),
      embedding,
      rerank: new MockRerankClient(),
      warnings: [],
    };

    const slideMatrix = await runRetrievalMatrix({
      dbPath,
      courseId: course.id,
      queries,
      config,
      clients,
      sourceFilter: "slide",
      topK: 5,
    });
    const allMatrix = await runRetrievalMatrix({
      dbPath,
      courseId: course.id,
      queries,
      config,
      clients,
      sourceFilter: "all",
      topK: 5,
    });

    // slide 模式下四组检索（bm25 / vector / hybrid / hybridRerank）均不得返回任何 transcript chunk
    for (const report of [
      slideMatrix.reports.bm25,
      slideMatrix.reports.vector,
      slideMatrix.reports.hybrid,
      slideMatrix.reports.hybridRerank,
    ]) {
      for (const item of report.perQuery) {
        for (const returnedId of item.returnedChunkIds) {
          expect(transcriptChunkIdSet.has(returnedId)).toBe(false);
        }
      }
      const oralRes = report.perQuery.find((item) => item.id === "dual_q_oral");
      expect(oralRes?.hitAt5).toBe(false);
    }

    // all 模式下双源混合召回命中口语补充 chunk，Hit@5 / Recall@5 高于仅 slide
    const allOral = allMatrix.reports.hybridRerank.perQuery.find(
      (item) => item.id === "dual_q_oral",
    );
    expect(allOral?.hitAt5).toBe(true);
    expect(allOral?.returnedChunkIds).toContain(oralChunk!.id);
    expect(allMatrix.reports.hybridRerank.summary.hitAt5).toBeGreaterThan(
      slideMatrix.reports.hybridRerank.summary.hitAt5,
    );
    expect(allMatrix.reports.hybridRerank.summary.recallAt5).toBeGreaterThan(
      slideMatrix.reports.hybridRerank.summary.recallAt5,
    );

    // collectQueryCandidates 同样透传 sourceFilter=slide 屏蔽 transcript
    const slideCandidates = await collectQueryCandidates({
      dbPath,
      courseId: course.id,
      queries: [queries[1]!],
      config,
      clients,
      sourceFilter: "slide",
      topK: 10,
    });
    for (const hitItem of slideCandidates.groups[0]?.candidates ?? []) {
      expect(hitItem.sourceKind).not.toBe("transcript");
    }
  }, 30_000);
});
