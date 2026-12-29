import { afterEach, describe, expect, it } from "vitest";

import {
  createCourse,
  createDocument,
  replaceVersion,
  updateDocumentStatus,
  VectorIndex,
  type Db,
} from "../db/index.js";
import { MockEmbeddingClient, MockLlmClient, MockRerankClient } from "../llm/mocks.js";
import type { RoleClients } from "../llm/factory.js";
import { closeAllTempDatabases, createTempDatabase, makeChunk } from "../test-support/database.js";
import { createTestConfig } from "../test-support/config.js";
import { Retriever } from "./retriever.js";

interface Setup {
  db: Db;
  retriever: Retriever;
  courseId: string;
  documentId: string;
  vectorIndex: VectorIndex;
}

afterEach(() => {
  closeAllTempDatabases();
});

function setup(
  options: {
    embedding?: RoleClients["embedding"];
    rerank?: RoleClients["rerank"];
    chat?: RoleClients["chat"];
    margin?: number;
  } = {},
): Setup {
  const { db } = createTempDatabase();
  const course = createCourse(db, { id: "course_1", name: "机器学习" });
  const document = createDocument(db, {
    id: "doc_1",
    courseId: course.id,
    title: "第一讲",
    kind: "markdown",
    sourcePath: `${course.id}/raw/doc_1.md`,
    status: "ready",
  });
  replaceVersion(db, {
    documentId: document.id,
    courseId: course.id,
    version: 1,
    chunks: [
      makeChunk({
        id: "ch_1",
        text: "梯度下降沿着负梯度方向更新参数，学习率决定步长。",
        pageStart: 1,
        embedding: [1, 0],
      }),
      makeChunk({
        id: "ch_2",
        text: "梯度下降容易过拟合，正则化可以降低过拟合风险。",
        pageStart: 2,
        embedding: [0, 1],
      }),
    ],
  });
  updateDocumentStatus(db, document.id, "ready");
  const config = createTestConfig({ withRerank: false });
  config.retrieval.rerankRelativeMargin = options.margin ?? 0;
  const clients: RoleClients = {
    chat: options.chat ?? new MockLlmClient(),
    embedding:
      options.embedding === undefined
        ? new MockEmbeddingClient({
            dim: 2,
            vectors: {
              梯度下降: [1, 0],
              正则化: [0, 1],
            },
          })
        : options.embedding,
    rerank: options.rerank ?? null,
    warnings: [],
  };
  const vectorIndex = new VectorIndex(db);
  const retriever = new Retriever({ db, config, clients, vectorIndex });
  return {
    db,
    retriever,
    courseId: course.id,
    documentId: document.id,
    vectorIndex,
  };
}

describe("Retriever", () => {
  it("BM25 模式返回课程内命中的 chunk 与页码", async () => {
    const { retriever, courseId } = setup();
    const result = await retriever.search({
      courseId,
      query: "学习率",
      mode: "bm25",
    });
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits[0]?.chunkId).toBe("ch_1");
    expect(result.hits[0]?.pageStart).toBe(1);
    expect(result.queryVariants).toEqual(["学习率"]);
  });

  it("向量模式使用 embedding 并返回向量来源", async () => {
    const { retriever, courseId } = setup();
    const result = await retriever.search({
      courseId,
      query: "梯度下降",
      mode: "vector",
    });
    expect(result.hits[0]?.chunkId).toBe("ch_1");
    expect(result.hits[0]?.matchedBy).toBe("vector");
  });

  it("混合模式用 RRF 融合去重且按相关度排序", async () => {
    const { retriever, courseId } = setup();
    const result = await retriever.search({
      courseId,
      query: "梯度下降",
      mode: "hybrid",
      topK: 5,
    });
    expect(result.hits[0]?.chunkId).toBe("ch_1");
    expect(new Set(result.hits.map((hit) => hit.chunkId)).size).toBe(
      result.hits.length,
    );
    expect(result.hits.every((hit) => hit.matchedBy === "rrf")).toBe(true);
  });

  it("无 embedding 时 hybrid 降级 BM25-only 并提示", async () => {
    const { retriever, courseId } = setup({ embedding: null });
    const result = await retriever.search({
      courseId,
      query: "梯度下降",
      mode: "hybrid",
    });
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.warnings.join(" ")).toMatch(/BM25-only/);
  });

  it("无 embedding 时 vector 模式也回退 BM25 而不是空结果", async () => {
    const { retriever, courseId } = setup({ embedding: null });
    const result = await retriever.search({
      courseId,
      query: "梯度下降",
      mode: "vector",
    });
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits[0]?.matchedBy).toBe("bm25");
    expect(result.warnings.join(" ")).toMatch(/BM25-only/);
  });

  it("重排使用原始分数，并按相对 margin 过滤低分候选", async () => {
    const rerank = new MockRerankClient({
      scores: { ch_1: 1, ch_2: 2 },
    });
    const { retriever, courseId } = setup({ rerank, margin: 0.15 });
    const result = await retriever.search({
      courseId,
      query: "梯度下降",
      mode: "bm25",
      rerank: true,
      topK: 5,
    });
    expect(result.reranked).toBe(true);
    expect(result.hits.map((hit) => hit.chunkId)).toEqual(["ch_2"]);
    expect(result.hits[0]?.score).toBe(2);
    expect(result.hits[0]?.matchedBy).toBe("rerank");
  });

  it("重排负分时仍应用相对 margin", async () => {
    const rerank = new MockRerankClient({
      scores: { ch_1: -2, ch_2: -10 },
    });
    const { retriever, courseId } = setup({ rerank, margin: 0.15 });
    const result = await retriever.search({
      courseId,
      query: "梯度下降",
      mode: "bm25",
      rerank: true,
      topK: 5,
    });
    expect(result.hits.map((hit) => hit.chunkId)).toEqual(["ch_1"]);
    expect(result.hits[0]?.score).toBe(-2);
  });

  it("默认 rerankRelativeMargin=0 时保留全部相关候选，不因 top1 领先而误砍（I-18 / ADR-011）", async () => {
    const { db } = createTempDatabase();
    const course = createCourse(db, { id: "course_i18", name: "操作系统" });
    const doc = createDocument(db, {
      id: "doc_i18",
      courseId: course.id,
      title: "文件系统",
      kind: "pdf",
      sourcePath: "course_i18/raw/doc_i18.pdf",
      status: "ready",
    });
    replaceVersion(db, {
      documentId: doc.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({ id: "c1", ordinal: 0, text: "超级块记录文件系统元数据。", embedding: [1, 0] }),
        makeChunk({ id: "c2", ordinal: 1, text: "超级块备份用于损坏恢复。", embedding: [0.9, 0.1] }),
        makeChunk({ id: "c3", ordinal: 2, text: "挂载文件系统时先读取超级块。", embedding: [0.8, 0.2] }),
      ],
    });
    const config = createTestConfig({ withRerank: true });
    expect(config.retrieval.rerankRelativeMargin).toBe(0);
    const rerank = new MockRerankClient({
      scores: { c1: 0.764, c2: 0.451, c3: 0.382 },
    });
    const clients: RoleClients = {
      chat: new MockLlmClient(),
      embedding: new MockEmbeddingClient({ dim: 2, vectors: { 超级块: [1, 0] } }),
      rerank,
      warnings: [],
    };
    const retriever = new Retriever({
      db,
      config,
      clients,
      vectorIndex: new VectorIndex(db),
    });
    const result = await retriever.search({
      courseId: course.id,
      query: "超级块",
      rerank: true,
      topK: 6,
    });
    expect(result.reranked).toBe(true);
    expect(result.hits.map((hit) => hit.chunkId)).toEqual(["c1", "c2", "c3"]);
  });

  it("重建失败时旧 active_version 的向量结果仍可检索", async () => {
    const { db, retriever, courseId, documentId, vectorIndex } = setup();
    updateDocumentStatus(db, documentId, "failed");
    vectorIndex.invalidate(documentId);

    const result = await retriever.search({
      courseId,
      query: "梯度下降",
      mode: "vector",
    });
    expect(result.hits[0]?.chunkId).toBe("ch_1");
    expect(result.hits[0]?.pageStart).toBe(1);
  });

  it("重排失败时回退 RRF / 原始顺序并记录警告", async () => {    const rerank = new MockRerankClient({ error: new Error("rerank offline") });
    const { retriever, courseId } = setup({ rerank });
    const result = await retriever.search({
      courseId,
      query: "梯度下降",
      mode: "bm25",
      rerank: true,
    });
    expect(result.reranked).toBe(false);
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.warnings.join(" ")).toMatch(/回退 RRF/);
  });

  it("重排返回未知 chunkId 时视为失败", async () => {
    const rerank = {
      role: "rerank" as const,
      model: "bad-rerank",
      rerank: async () => [{ id: "ch_unknown", score: 1 }],
    };
    const { retriever, courseId } = setup({ rerank });
    const result = await retriever.search({
      courseId,
      query: "梯度下降",
      mode: "bm25",
      rerank: true,
    });
    expect(result.reranked).toBe(false);
    expect(result.warnings.join(" ")).toMatch(/回退 RRF/);
  });

  it("query rewrite 生成变体并保持原始查询在内", async () => {
    const chat = new MockLlmClient({ answer: '["梯度下降 参数", "学习率"]' });
    const { retriever, courseId } = setup({ chat });
    const result = await retriever.search({
      courseId,
      query: "梯度下降",
      rewrite: true,
    });
    expect(result.queryVariants).toEqual(["梯度下降", "梯度下降 参数", "学习率"]);
    expect(chat.calls).toHaveLength(1);
  });

  it("不跨课程检索", async () => {
    const { db, retriever, courseId } = setup();
    const other = createCourse(db, { id: "course_2", name: "其他课程" });
    const otherDocument = createDocument(db, {
      id: "doc_2",
      courseId: other.id,
      title: "其他资料",
      kind: "markdown",
      sourcePath: `${other.id}/raw/doc_2.md`,
      status: "ready",
    });
    replaceVersion(db, {
      documentId: otherDocument.id,
      courseId: other.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "ch_other",
          text: "梯度下降 只属于其他课程的内容",
          embedding: [1, 0],
        }),
      ],
    });
    updateDocumentStatus(db, otherDocument.id, "ready");

    const result = await retriever.search({
      courseId,
      query: "梯度下降",
      mode: "hybrid",
      topK: 10,
    });
    expect(result.hits.every((hit) => hit.courseId === courseId)).toBe(true);
    expect(result.hits.some((hit) => hit.chunkId === "ch_other")).toBe(false);
  });

  it("文档范围过滤只返回指定 documentIds", async () => {
    const { db, retriever, courseId, documentId } = setup();
    const second = createDocument(db, {
      id: "doc_2",
      courseId,
      title: "第二讲",
      kind: "markdown",
      sourcePath: `${courseId}/raw/doc_2.md`,
      status: "ready",
    });
    replaceVersion(db, {
      documentId: second.id,
      courseId,
      version: 1,
      chunks: [
        makeChunk({ id: "ch_3", text: "梯度下降 另一份文档", embedding: [1, 0] }),
      ],
    });
    updateDocumentStatus(db, second.id, "ready");

    const result = await retriever.search({
      courseId,
      query: "梯度下降",
      mode: "bm25",
      documentIds: [documentId],
      topK: 10,
    });
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.every((hit) => hit.documentId === documentId)).toBe(true);
  });

  it("autoRewrite=cross-lingual：中文问英文课件自动调 fastChat 生成英文术语变体并激活 FTS5 bm25Hits > 0（I-36 / ADR-024）", async () => {
    const { db } = createTempDatabase();
    const course = createCourse(db, { id: "course_en", name: "Database Systems" });
    const doc = createDocument(db, {
      id: "doc_en",
      courseId: course.id,
      title: "02_Storage_Engine.pdf",
      kind: "pdf",
      sourcePath: "course_en/raw/doc_en.pdf",
      status: "ready",
    });
    replaceVersion(db, {
      documentId: doc.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "en_1",
          ordinal: 0,
          pageStart: 3,
          text: "Write amplification in LSM-Tree occurs during background compaction across multiple levels.",
          embedding: [1, 0],
        }),
        makeChunk({
          id: "en_2",
          ordinal: 1,
          pageStart: 8,
          text: "Buffer pool manager uses LRU eviction policy to cache hot pages in memory.",
          embedding: [0, 1],
        }),
      ],
    });
    updateDocumentStatus(db, doc.id, "ready");

    const fastChat = new MockLlmClient({
      answer: '["write amplification LSM-Tree compaction"]',
    });
    const config = createTestConfig({ withRerank: false });
    expect(config.retrieval.autoRewrite).toBe("cross-lingual");

    const records: Array<{ channel: string; record: Record<string, unknown> }> = [];
    const retriever = new Retriever({
      db,
      config,
      clients: {
        chat: new MockLlmClient(),
        fastChat,
        embedding: null,
        rerank: null,
        warnings: [],
      },
      vectorIndex: new VectorIndex(db),
      jsonl: { write: (channel, record) => records.push({ channel, record }) },
    });

    const result = await retriever.search({
      courseId: course.id,
      query: "什么是写放大？",
      mode: "hybrid",
    });

    expect(fastChat.calls).toHaveLength(1);
    expect(fastChat.calls[0]?.maxTokens).toBe(96);
    expect(result.queryVariants).toEqual([
      "什么是写放大？",
      "write amplification LSM-Tree compaction",
    ]);
    expect(result.hits[0]?.chunkId).toBe("en_1");
    const retrievalLog = records.find((r) => r.channel === "retrieval");
    expect(Number(retrievalLog?.record.bm25Hits)).toBeGreaterThan(0);

    // 显式 autoRewrite=off 时不调用改写模型
    config.retrieval.autoRewrite = "off";
    const offRes = await retriever.search({
      courseId: course.id,
      query: "什么是写放大？",
      mode: "bm25",
    });
    expect(fastChat.calls).toHaveLength(1);
    expect(offRes.hits).toHaveLength(0);
  });

  it("同语种且 BM25 命中充足时 autoRewrite=cross-lingual 零额外 LLM 调用（ADR-024）", async () => {
    const fastChat = new MockLlmClient({ answer: '["unused"]' });
    const { retriever, courseId } = setup({ chat: fastChat });
    const result = await retriever.search({
      courseId,
      query: "梯度下降",
      mode: "hybrid",
    });
    expect(result.hits.length).toBeGreaterThan(0);
    expect(fastChat.calls).toHaveLength(0);
    expect(result.queryVariants).toEqual(["梯度下降"]);
  });

  it("双源并存（slide + transcript）：Top-K 保底保留至少 min(2, ceil(topK/3)) 条主课件 slide（I-45 / ADR-024）", async () => {
    const { db } = createTempDatabase();
    const course = createCourse(db, { id: "course_dual", name: "数据库系统" });
    const slideDoc = createDocument(db, {
      id: "doc_slide",
      courseId: course.id,
      title: "02_存储引擎.pdf",
      kind: "pdf",
      sourcePath: "course_dual/raw/doc_slide.pdf",
      status: "ready",
    });
    const transcriptDoc = createDocument(db, {
      id: "doc_tr",
      courseId: course.id,
      title: "第二讲课堂实录.txt",
      kind: "transcript",
      linkedDocumentId: slideDoc.id,
      sourcePath: "course_dual/raw/doc_tr.txt",
      status: "ready",
    });

    replaceVersion(db, {
      documentId: slideDoc.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "slide_1",
          ordinal: 0,
          pageStart: 1,
          text: "存储引擎页布局与槽位目录结构定义。",
          sourceKind: "slide",
          embedding: [0.8, 0.2],
        }),
        makeChunk({
          id: "slide_2",
          ordinal: 1,
          pageStart: 2,
          text: "存储引擎缓冲池替换策略与脏页刷盘。",
          sourceKind: "slide",
          embedding: [0.75, 0.25],
        }),
      ],
    });
    replaceVersion(db, {
      documentId: transcriptDoc.id,
      courseId: course.id,
      version: 1,
      chunks: Array.from({ length: 8 }, (_, idx) =>
        makeChunk({
          id: `tr_${idx + 1}`,
          ordinal: idx,
          pageStart: 1,
          text: `老师口述讲解存储引擎细节第 ${idx + 1} 段，重复强调存储引擎原理。`,
          sourceKind: "transcript",
          alignedDocumentId: slideDoc.id,
          embedding: [1, 0],
        }),
      ),
    });

    const config = createTestConfig({ withRerank: true });
    config.retrieval.autoRewrite = "off";
    const rerank = new MockRerankClient({
      scores: {
        tr_1: 0.99,
        tr_2: 0.98,
        tr_3: 0.97,
        tr_4: 0.96,
        tr_5: 0.95,
        tr_6: 0.94,
        tr_7: 0.93,
        tr_8: 0.92,
        slide_1: 0.55,
        slide_2: 0.5,
      },
    });
    const retriever = new Retriever({
      db,
      config,
      clients: {
        chat: new MockLlmClient(),
        embedding: new MockEmbeddingClient({
          dim: 2,
          vectors: { 存储引擎: [1, 0] },
        }),
        rerank,
        warnings: [],
      },
      vectorIndex: new VectorIndex(db),
    });

    const result = await retriever.search({
      courseId: course.id,
      query: "存储引擎",
      topK: 6,
      rerank: true,
    });

    expect(result.hits).toHaveLength(6);
    const slideHits = result.hits.filter((h) => h.sourceKind !== "transcript");
    expect(slideHits.length).toBeGreaterThanOrEqual(2);
    expect(slideHits.map((h) => h.chunkId)).toContain("slide_1");
    expect(slideHits.map((h) => h.chunkId)).toContain("slide_2");
  });
});
