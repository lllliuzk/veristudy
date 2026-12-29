import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  courseDomainPack,
  evalOptionsSchema,
  type ChunkHit,
  type ContextDocumentSummary,
  type DocumentSummaryOverview,
  type EvalOptions,
  type EvalQuery,
  type EvalReport,
  type EvalStage,
  type GroundingPolicy,
  type OutlineSkeleton,
} from "@study-agent/shared";

import { parseCitationsWithOffsets } from "../chat/citation-parser.js";
import { condenseFollowUpQuery } from "../chat/follow-up.js";
import { matchOutlineDocumentIds } from "../chat/intent.js";
import { appConfigSchema, type AppConfig } from "../config/schema.js";
import { ContextBuilder } from "../context/builder.js";
import {
  createCourse,
  createDatabase,
  createDocument,
  getActiveHitMetadata,
  getCourse,
  listActiveDocumentSummaries,
  listCourses,
  listIndexedDocumentsByCourse,
  openReadonlyDatabase,
  type Db,
} from "../db/index.js";
import { VectorIndex } from "../db/vector-index.js";
import { IngestService } from "../ingest/service.js";
import type { RoleClients } from "../llm/factory.js";
import { createMockClients } from "../llm/factory.js";
import { MockRerankClient } from "../llm/mocks.js";
import type { ChatMessage } from "../llm/types.js";
import {
  computeUncitedSegmentRatio,
  validateAnswer,
  type EvidenceChunk,
} from "../retrieval/citation.js";
import {
  buildOutlineHits,
  buildOutlineSkeleton,
  collectSkeletonChunkIds,
} from "../retrieval/outline.js";
import { Retriever } from "../retrieval/retriever.js";
import { computeRerankDistribution, evaluateQuery, summarize } from "./metrics.js";

export const EVAL_COURSE_ID = "course_eval";
export const EVAL_NOTES_DOCUMENT_ID = "doc_eval_notes";
export const EVAL_PDF_DOCUMENT_ID = "doc_eval_pdf";
export const EVAL_STORAGE_PDF_DOCUMENT_ID = "doc_eval_storage";

export type EvalSourceFilter = "all" | "slide";

export interface RunEvalOptions {
  queries: readonly EvalQuery[];
  options?: Partial<EvalOptions>;
  /** 运行阶段（ADR-005）：retrieval 只评检索与大纲，end2end 含回答与引用校验。默认 end2end。 */
  stage?: EvalStage;
  /** P1-2.5 多源对照过滤口：all 包含全部来源；slide 仅检索课件（屏蔽 transcript chunk）。默认 all。 */
  sourceFilter?: EvalSourceFilter;
  /** Track B：只读挂载本地 SQLite 数据库路径。 */
  dbPath?: string;
  /** Track B：指定目标课程 ID（覆盖评测集行内的 courseId）。 */
  courseId?: string;
  /** 复用已打开的工作区（例如四组对比矩阵共享连接与内存向量索引）。 */
  workspace?: EvalWorkspace;
  /** 可选配置（用于检索参数与模型配置）。 */
  config?: AppConfig;
  /** fixtures 目录，默认仓库根 fixtures。 */
  fixturesDir?: string;
  reportVersion?: number;
  /** 传入后使用真实 chat/embedding/rerank；缺省全部使用 mock。 */
  clients?: RoleClients;
  /** 真实 provider 模式：让 chat 基于检索结果生成带引用标记的回答。 */
  useLlm?: boolean;
  /** 回答依据策略（ADR-015）：默认 `"allow-supplement"`，可传 `"strict"` 回归拒答准确率。 */
  groundingPolicy?: GroundingPolicy;
}

export interface EvalWorkspace {
  db: Db;
  config: AppConfig;
  retriever: Retriever;
  cleanup: () => Promise<void>;
}

export interface RetrievalMatrixResult {
  courseId: string;
  reports: {
    bm25: EvalReport;
    vector: EvalReport;
    hybrid: EvalReport;
    hybridRerank: EvalReport;
  };
}

export function evalConfig(dataDir: string): AppConfig {
  return appConfigSchema.parse({
    server: { host: "127.0.0.1", port: 3000 },
    paths: { dataDir, coursesDir: join(dataDir, "courses") },
    pi: { cwd: join(dataDir, "pi-workspace"), sessionDir: join(dataDir, "sessions") },
    llm: {
      chat: {
        protocol: "openai",
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "eval-mock-chat",
        timeoutMs: 5_000,
      },
    },
    retrieval: {
      topK: 6,
      bm25Candidates: 30,
      vectorCandidates: 30,
      rrfK: 60,
      rerankThreshold: null,
      rerankRelativeMargin: 0,
      rerankWeakTopScore: 0.05,
      autoRewrite: "off",
      parentChild: false,
    },
    ocr: { provider: "none" },
  });
}

/**
 * Track A 离线评测工作区：临时 SQLite + 固定 ID 的合成 fixture。
 * 每次运行都从原始文件重建，保证结果可复现、不污染 data/study.db。
 */
export async function createEvalWorkspace(options: {
  fixturesDir?: string;
  rerank?: boolean;
  clients?: RoleClients;
} = {}): Promise<EvalWorkspace> {
  const fixturesDir = options.fixturesDir ?? join(process.cwd(), "fixtures");
  const dir = await mkdtemp(join(tmpdir(), "study-agent-eval-"));
  const config = evalConfig(dir);
  const db = createDatabase(join(dir, "eval.db"));
  try {
    const course = createCourse(db, {
      id: EVAL_COURSE_ID,
      name: "机器学习（评测固定课程）",
    });
    const documents: {
      id: string;
      filename: string;
      title: string;
      kind: "markdown" | "pdf";
    }[] = [
      {
        id: EVAL_NOTES_DOCUMENT_ID,
        filename: "machine-learning.md",
        title: "machine-learning.md",
        kind: "markdown",
      },
      {
        id: EVAL_PDF_DOCUMENT_ID,
        filename: "lecture.pdf",
        title: "lecture.pdf",
        kind: "pdf",
      },
      {
        id: EVAL_STORAGE_PDF_DOCUMENT_ID,
        filename: "08_storage.pdf",
        title: "08_文件系统.pdf",
        kind: "pdf",
      },
    ];
    const baseClients = options.clients ?? createMockClients({ embeddingDim: 8 });
    const clients: RoleClients = {
      ...baseClients,
      rerank:
        baseClients.rerank ?? (options.rerank ? new MockRerankClient() : null),
    };
    const vectorIndex = new VectorIndex(db);
    const ingest = new IngestService({
      db,
      config,
      embedding: clients.embedding,
      vectorIndex,
    });
    const rawDir = join(config.paths.coursesDir, course.id, "raw");
    await mkdir(rawDir, { recursive: true });
    for (const document of documents) {
      const extension = document.kind === "pdf" ? "pdf" : "md";
      await copyFile(
        join(fixturesDir, document.filename),
        join(rawDir, `${document.id}.${extension}`),
      );
      createDocument(db, {
        id: document.id,
        courseId: course.id,
        title: document.title,
        kind: document.kind,
        sourcePath: `${course.id}/raw/${document.id}.${extension}`,
      });
      await ingest.processDocument(document.id);
    }
    const retriever = new Retriever({ db, config, clients, vectorIndex });
    return {
      db,
      config,
      retriever,
      cleanup: async () => {
        db.close();
        await rm(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    db.close();
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Track B 只读评测工作区（ADR-005 / Stage 1.2）：
 * 以 SQLite `readonly: true` 打开本地数据库，复用已入库的块与向量，绝不写入任何数据。
 */
export function openReadonlyEvalWorkspace(options: {
  dbPath: string;
  config?: AppConfig;
  clients: RoleClients;
}): EvalWorkspace {
  const db = openReadonlyDatabase(options.dbPath);
  try {
    const config = options.config ?? evalConfig(join(tmpdir(), "study-agent-eval-ro"));
    const vectorIndex = new VectorIndex(db);
    const retriever = new Retriever({
      db,
      config,
      clients: options.clients,
      vectorIndex,
    });
    return {
      db,
      config,
      retriever,
      cleanup: async () => {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

function resolveTargetCourseId(
  db: Db,
  options: {
    explicitCourseId?: string;
    queries: readonly EvalQuery[];
    isExternalDb: boolean;
  },
): string {
  const candidate =
    options.explicitCourseId ??
    (options.isExternalDb ? options.queries[0]?.courseId : EVAL_COURSE_ID);
  if (!candidate) {
    throw new Error("未指定评测目标课程（请传 --course <courseId>）。");
  }
  const found = getCourse(db, candidate);
  if (!found) {
    const available = listCourses(db).map((course) => course.id);
    const hint =
      available.length > 0 ? `当前库内可用课程 ID：${available.join(", ")}` : "当前库内没有任何课程。";
    throw new Error(`评测目标课程不存在：${candidate}。${hint}`);
  }
  return candidate;
}

interface AnswerOutcome {
  refused: boolean;
  notFound: boolean;
  citedChunkIds: string[];
  totalClaims: number;
  validCitations: number;
  rejectedCount: number;
  uncitedSegmentRatio: number | null;
  promptTokens?: number;
  cacheReadTokens?: number;
  reasoningTokens?: number;
}

function validateRawAnswer(
  raw: string,
  hits: readonly EvidenceChunk[],
  groundingPolicy: GroundingPolicy,
  truncated = false,
): AnswerOutcome {
  const parsed = parseCitationsWithOffsets(raw);
  const validation = validateAnswer(
    { answer: parsed.text, citations: parsed.citations },
    hits,
    { groundingPolicy, ...(truncated ? { truncated: true } : {}) },
  );
  return {
    refused: validation.refused,
    notFound: validation.notFound,
    citedChunkIds: validation.citations.map((citation) => citation.chunkId),
    totalClaims: parsed.citations.length,
    validCitations: validation.citations.length,
    rejectedCount: validation.rejectedCitations.length,
    uncitedSegmentRatio: computeUncitedSegmentRatio(validation.segments),
  };
}

function mockAnswer(
  hits: Awaited<ReturnType<Retriever["search"]>>["hits"],
  validationPool: readonly EvidenceChunk[],
  groundingPolicy: GroundingPolicy,
): AnswerOutcome {
  const first = hits[0];
  if (!first) {
    // Stage 1.5：不再偷看 query.answerable 真值；仅当检索无结果时返回无引用文本。
    return validateRawAnswer("课程资料没有覆盖这个问题，以下为通用背景解释。", validationPool, groundingPolicy);
  }
  const quote = first.text.replace(/…$/u, "").replace(/\s+/gu, " ").slice(0, 60).trim();
  return validateRawAnswer(
    `根据课程资料，相关内容如下。[[cite:${first.chunkId}|${quote}]]`,
    validationPool,
    groundingPolicy,
  );
}

/** 真实 provider 模式：使用 ContextBuilder 同源指令让 chat 基于检索片段作答。 */
async function llmAnswer(
  clients: RoleClients,
  contextBuilder: ContextBuilder,
  courseId: string,
  query: EvalQuery,
  hits: Awaited<ReturnType<Retriever["search"]>>["hits"],
  validationPool: readonly EvidenceChunk[],
  groundingPolicy: GroundingPolicy,
  outlineSkeleton: readonly OutlineSkeleton[],
  documents: readonly ContextDocumentSummary[],
  documentSummaries: readonly DocumentSummaryOverview[] = [],
  signal?: AbortSignal,
): Promise<AnswerOutcome> {
  const bundle = contextBuilder.build({
    domainPack: courseDomainPack,
    courseId,
    groundingPolicy,
    ...(documents.length > 0 ? { documents: [...documents] } : {}),
    ...(documentSummaries.length > 0 ? { documentSummaries: [...documentSummaries] } : {}),
    ...(outlineSkeleton.length > 0 ? { outlineSkeleton: [...outlineSkeleton] } : {}),
    retrieved: hits,
    history: (query.history ?? []).map((turn) => ({
      role: turn.role,
      content: turn.content,
    })),
    userMessage: query.query,
  });
  const messages: ChatMessage[] = [
    { role: "system", content: bundle.systemPrompt },
    ...bundle.messages.map((msg) => ({
      role: msg.role as ChatMessage["role"],
      content: msg.content,
    })),
  ];
  const client = clients.fastChat ?? clients.chat;
  const response = await client.chat(
    signal === undefined ? { messages } : { messages, signal },
  );
  const outcome = validateRawAnswer(
    response.content,
    validationPool,
    groundingPolicy,
    response.finishReason === "length",
  );
  return {
    ...outcome,
    ...(response.usage?.promptTokens === undefined
      ? {}
      : { promptTokens: response.usage.promptTokens }),
    ...(response.usage?.cacheReadTokens === undefined
      ? {}
      : { cacheReadTokens: response.usage.cacheReadTokens }),
    ...(response.usage?.reasoningTokens === undefined
      ? {}
      : { reasoningTokens: response.usage.reasoningTokens }),
  };
}

/** 运行一次评测；支持 Track A 临时夹具与 Track B 本地只读库，以及 retrieval / end2end 两档。 */
export async function runEval(options: RunEvalOptions): Promise<EvalReport> {
  const parsedOptions = evalOptionsSchema.parse(options.options ?? {});
  const stage: EvalStage = options.stage ?? "end2end";
  const sourceFilter: EvalSourceFilter = options.sourceFilter ?? "all";
  const sourceKinds = sourceFilter === "slide" ? (["slide"] as const) : undefined;
  const groundingPolicy: GroundingPolicy =
    options.groundingPolicy ??
    options.config?.answer.groundingPolicy ??
    "allow-supplement";
  const ownsWorkspace = options.workspace === undefined;
  const isExternalDb = options.dbPath !== undefined || options.workspace !== undefined;
  const workspace =
    options.workspace ??
    (options.dbPath !== undefined
      ? openReadonlyEvalWorkspace({
          dbPath: options.dbPath,
          ...(options.config === undefined ? {} : { config: options.config }),
          clients: options.clients ?? createMockClients({ embeddingDim: 8 }),
        })
      : await createEvalWorkspace({
          fixturesDir: options.fixturesDir,
          rerank: parsedOptions.rerank,
          ...(options.clients === undefined ? {} : { clients: options.clients }),
        }));

  try {
    const courseId = resolveTargetCourseId(workspace.db, {
      ...(options.courseId === undefined ? {} : { explicitCourseId: options.courseId }),
      queries: options.queries,
      isExternalDb,
    });
    const allIndexedDocRecords = listIndexedDocumentsByCourse(workspace.db, {
      courseId,
    });
    const indexedDocRecords =
      sourceFilter === "slide"
        ? allIndexedDocRecords.filter((doc) => doc.kind !== "transcript")
        : allIndexedDocRecords;
    const allowedSlideDocIds =
      sourceFilter === "slide" ? new Set(indexedDocRecords.map((doc) => doc.id)) : null;
    const indexedDocs = indexedDocRecords.map((doc) => ({
      documentId: doc.id,
      title: doc.title,
    }));
    const documentSummaries: ContextDocumentSummary[] = indexedDocRecords.map((doc) => ({
      documentId: doc.id,
      title: doc.title,
      pageCount: doc.pageCount,
      kind: doc.kind,
      ...(doc.linkedDocumentId ? { linkedDocumentId: doc.linkedDocumentId } : {}),
    }));
    const contextBuilder = new ContextBuilder();

    const results = [];
    const hitsByQueryId = new Map<string, readonly ChunkHit[]>();
    let totalClaims = 0;
    let validCitations = 0;

    for (const query of options.queries) {
      const startedAt = performance.now();
      const explicitDocIds =
        query.documentId === undefined ? undefined : [query.documentId];
      const outline = query.intent === "outline";
      let outlineDocIds = explicitDocIds;
      if (outline && outlineDocIds === undefined && indexedDocs.length > 1) {
        const matched = matchOutlineDocumentIds(query.query, indexedDocs);
        if (matched.length > 0 && matched.length < indexedDocs.length) {
          outlineDocIds = matched;
        }
      }
      let searchQuery = query.query;
      if (!outline && query.history && query.history.length > 0) {
        const condensed = await condenseFollowUpQuery({
          message: query.query,
          history: query.history,
          mode: workspace.config.retrieval.condenseFollowUp,
          ...(options.clients?.chat === undefined
            ? {}
            : { chatClient: options.clients.chat }),
        });
        searchQuery = condensed.query;
      }
      const retrieval = outline
        ? null
        : await workspace.retriever.search({
            courseId,
            query: searchQuery,
            mode: parsedOptions.retrieval,
            ...(explicitDocIds === undefined ? {} : { documentIds: explicitDocIds }),
            ...(sourceKinds === undefined ? {} : { sourceKinds }),
            topK: parsedOptions.topK,
            rerank: parsedOptions.rerank,
            parentChild: parsedOptions.parentChild,
            purpose: "eval",
          });
      let outlineSkeleton: OutlineSkeleton[] = [];
      let outlineSummaries: DocumentSummaryOverview[] = [];
      let contextPageCoverage: number | undefined;
      let hits: ChunkHit[];
      if (outline) {
        const effectiveOutlineDocIds =
          allowedSlideDocIds === null
            ? outlineDocIds
            : outlineDocIds === undefined
              ? [...allowedSlideDocIds]
              : outlineDocIds.filter((id) => allowedSlideDocIds.has(id));
        const outlineScope = {
          courseId,
          ...(effectiveOutlineDocIds === undefined
            ? {}
            : { documentIds: effectiveOutlineDocIds }),
        };
        const singleFocused =
          (effectiveOutlineDocIds !== undefined && effectiveOutlineDocIds.length <= 2) ||
          documentSummaries.length === 1;
        outlineSkeleton = buildOutlineSkeleton(workspace.db, outlineScope);
        hits = buildOutlineHits(
          workspace.db,
          outlineScope,
          singleFocused ? { sectionChars: 240 } : {},
        );
        const activeSummaryNodes = listActiveDocumentSummaries(workspace.db, outlineScope);
        if (activeSummaryNodes.length > 0) {
          const titleByDoc = new Map(documentSummaries.map((d) => [d.documentId, d.title]));
          const byDoc = new Map<string, DocumentSummaryOverview>();
          for (const node of activeSummaryNodes) {
            let group = byDoc.get(node.documentId);
            if (!group) {
              group = {
                documentId: node.documentId,
                title: titleByDoc.get(node.documentId) ?? node.title,
                sections: [],
              };
              byDoc.set(node.documentId, group);
            }
            if (node.level === "document") group.documentOverview = node.text;
            else {
              group.sections.push({
                title: node.title,
                pageStart: node.pageStart,
                pageEnd: node.pageEnd,
                text: node.text,
                chunkIds: node.chunkIds,
              });
            }
          }
          outlineSummaries = [...byDoc.values()];
        }
        // 与线上保持同一 ContextBuilder 预算口径，统计真实进入上下文的页覆盖率（ADR-017）。
        const bundle = contextBuilder.build({
          domainPack: courseDomainPack,
          courseId,
          ...(documentSummaries.length > 0 ? { documents: documentSummaries } : {}),
          ...(outlineSummaries.length > 0 ? { documentSummaries: outlineSummaries } : {}),
          ...(outlineSkeleton.length > 0 ? { outlineSkeleton } : {}),
          retrieved: hits,
          history: [],
          userMessage: query.query,
        });
        contextPageCoverage = bundle.outlinePageCoverage;
      } else {
        hits = retrieval?.hits ?? [];
      }
      hitsByQueryId.set(query.id, hits);

      let citedChunkIds: string[] = [];
      let refused = false;
      let notFound: boolean | undefined;
      let queryTotalClaims: number | undefined;
      let queryRejectedCount: number | undefined;
      let queryUncitedRatio: number | null | undefined;
      let queryPromptTokens: number | undefined;
      let queryCacheReadTokens: number | undefined;
      let queryReasoningTokens: number | undefined;
      const usedSummaryTree = outlineSummaries.length > 0;
      if (stage === "end2end") {
        const chunkIds = [
          ...new Set([
            ...hits.map((hit) => hit.chunkId),
            ...collectSkeletonChunkIds(outlineSkeleton),
          ]),
        ];
        const fullChunks = getActiveHitMetadata(workspace.db, chunkIds, courseId);
        const validationPool: readonly EvidenceChunk[] =
          fullChunks.length > 0 ? fullChunks : hits;
        const simulated =
          options.useLlm && options.clients
            ? await llmAnswer(
                options.clients,
                contextBuilder,
                courseId,
                query,
                hits,
                validationPool,
                groundingPolicy,
                outlineSkeleton,
                documentSummaries,
                outlineSummaries,
              )
            : mockAnswer(hits, validationPool, groundingPolicy);
        totalClaims += simulated.totalClaims;
        validCitations += simulated.validCitations;
        citedChunkIds = simulated.citedChunkIds;
        refused = simulated.refused;
        notFound = simulated.notFound;
        queryTotalClaims = simulated.totalClaims;
        queryRejectedCount = simulated.rejectedCount;
        queryUncitedRatio = simulated.uncitedSegmentRatio;
        queryPromptTokens = simulated.promptTokens;
        queryCacheReadTokens = simulated.cacheReadTokens;
        queryReasoningTokens = simulated.reasoningTokens;
      }

      const queryResult = evaluateQuery({
        query,
        hits,
        ...(outlineSkeleton.length > 0 ? { outlineSkeleton } : {}),
        ...(contextPageCoverage === undefined ? {} : { contextPageCoverage }),
        citedChunkIds,
        refused,
        ...(notFound === undefined ? {} : { notFound }),
        ...(queryTotalClaims === undefined ? {} : { totalCitationClaims: queryTotalClaims }),
        ...(queryRejectedCount === undefined ? {} : { rejectedCitationCount: queryRejectedCount }),
        ...(queryUncitedRatio === undefined ? {} : { uncitedSegmentRatio: queryUncitedRatio }),
        ...(usedSummaryTree ? { usedSummaryTree: true } : {}),
        ...(queryPromptTokens === undefined ? {} : { promptTokens: queryPromptTokens }),
        ...(queryCacheReadTokens === undefined ? {} : { cacheReadTokens: queryCacheReadTokens }),
        ...(queryReasoningTokens === undefined ? {} : { reasoningTokens: queryReasoningTokens }),
        latencyMs: performance.now() - startedAt,
      });
      results.push(
        retrieval?.rerankScores === undefined
          ? queryResult
          : { ...queryResult, rerankScores: retrieval.rerankScores },
      );
    }

    const rerankQuantiles = parsedOptions.rerank
      ? computeRerankDistribution(options.queries, results, hitsByQueryId)
      : undefined;
    const summary = summarize({
      results,
      groundingPolicy,
      citationValidity:
        stage === "retrieval"
          ? null
          : totalClaims === 0
            ? 1
            : validCitations / totalClaims,
      includeAnswerMetrics: stage === "end2end",
      ...(rerankQuantiles === undefined ? {} : { rerankQuantiles }),
    });

    return {
      version: options.reportVersion ?? 1,
      createdAt: new Date().toISOString(),
      ...(stage === "retrieval" ? { stage } : {}),
      options: parsedOptions,
      summary,
      perQuery: results,
    };
  } finally {
    if (ownsWorkspace) {
      await workspace.cleanup();
    }
  }
}

/**
 * Track B 检索四组矩阵对比（Stage 1.2 / ADR-005）：
 * 在同一个只读 SQLite 连接与 VectorIndex 缓存上依次跑
 * `bm25 / vector / hybrid / hybrid+rerank` 四组，输出可横向对比的报告。
 */
export async function runRetrievalMatrix(options: {
  dbPath: string;
  courseId?: string;
  queries: readonly EvalQuery[];
  config?: AppConfig;
  clients: RoleClients;
  parentChild?: boolean;
  topK?: number;
  sourceFilter?: EvalSourceFilter;
}): Promise<RetrievalMatrixResult> {
  const workspace = openReadonlyEvalWorkspace({
    dbPath: options.dbPath,
    ...(options.config === undefined ? {} : { config: options.config }),
    clients: options.clients,
  });
  try {
    const courseId = resolveTargetCourseId(workspace.db, {
      ...(options.courseId === undefined ? {} : { explicitCourseId: options.courseId }),
      queries: options.queries,
      isExternalDb: true,
    });
    const topK = options.topK ?? 5;
    const parentChild = options.parentChild ?? false;
    const sourceFilterOption =
      options.sourceFilter === undefined ? {} : { sourceFilter: options.sourceFilter };

    const bm25 = await runEval({
      workspace,
      courseId,
      queries: options.queries,
      stage: "retrieval",
      ...sourceFilterOption,
      options: { retrieval: "bm25", rerank: false, parentChild, topK },
    });
    const vector = await runEval({
      workspace,
      courseId,
      queries: options.queries,
      stage: "retrieval",
      ...sourceFilterOption,
      options: { retrieval: "vector", rerank: false, parentChild, topK },
    });
    const hybrid = await runEval({
      workspace,
      courseId,
      queries: options.queries,
      stage: "retrieval",
      ...sourceFilterOption,
      options: { retrieval: "hybrid", rerank: false, parentChild, topK },
    });
    const hybridRerank = await runEval({
      workspace,
      courseId,
      queries: options.queries,
      stage: "retrieval",
      ...sourceFilterOption,
      options: { retrieval: "hybrid", rerank: true, parentChild, topK },
    });

    return {
      courseId,
      reports: { bm25, vector, hybrid, hybridRerank },
    };
  } finally {
    await workspace.cleanup();
  }
}

/**
 * 脱敏导出评测报告（Stage 1.5 / AGENTS.md 隐私规范）：
 * 保留汇总指标、参数配置、匿名题号与重排数值分布，剥离题干明文与章节标题。
 */
export function redactEvalReport(report: EvalReport): EvalReport {
  return {
    ...report,
    perQuery: report.perQuery.map((item) => ({
      ...item,
      query: "[REDACTED]",
      returnedSectionPaths: item.returnedSectionPaths.map((_, idx) => `section_${idx + 1}`),
    })),
  };
}
