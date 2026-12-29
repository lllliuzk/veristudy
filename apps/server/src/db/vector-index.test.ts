import { afterEach, describe, expect, it } from "vitest";

import { closeAllTempDatabases, createTempDatabase, makeChunk } from "../test-support/database.js";
import {
  getVersionChunks,
  inspectRetrievalScope,
  replaceVersion,
} from "./repositories/chunk-repo.js";
import { createCourse } from "./repositories/course-repo.js";
import { createDocument, updateDocumentStatus } from "./repositories/document-repo.js";
import { appendMessage, createSession, listMessages } from "./repositories/session-repo.js";
import { VectorIndex } from "./vector-index.js";
import { activateVersion } from "./versioning.js";

afterEach(() => {
  closeAllTempDatabases();
});

describe("VectorIndex (Float32Array + 批量 IN 查询) 与仓储缓存", () => {
  it("多文档向量检索正确排序且对零向量安全", () => {
    const { db } = createTempDatabase();
    const course = createCourse(db, { name: "线性代数" });
    const d1 = createDocument(db, {
      courseId: course.id,
      title: "第一章",
      kind: "pdf",
      sourcePath: "c/d1.pdf",
    });
    const d2 = createDocument(db, {
      courseId: course.id,
      title: "第二章",
      kind: "pdf",
      sourcePath: "c/d2.pdf",
    });
    updateDocumentStatus(db, d1.id, "ready");
    updateDocumentStatus(db, d2.id, "ready");

    replaceVersion(db, {
      documentId: d1.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "c1",
          text: "特征值分解",
          embedding: [1, 0, 0],
          embeddingModel: "mock",
        }),
      ],
    });
    replaceVersion(db, {
      documentId: d2.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "c2",
          text: "奇异值分解",
          embedding: [0.6, 0.8, 0],
          embeddingModel: "mock",
        }),
        makeChunk({
          id: "c3",
          text: "零向量占位",
          embedding: [0, 0, 0],
          embeddingModel: "mock",
        }),
      ],
    });

    const index = new VectorIndex(db);
    const hits = index.search([1, 0, 0], {
      courseId: course.id,
      documentIds: [d1.id, d2.id],
      limit: 5,
    });
    expect(hits.map((h) => h.chunkId)).toEqual(["c1", "c2", "c3"]);
    expect(hits[0]!.score).toBeCloseTo(1, 5);
    expect(hits[1]!.score).toBeCloseTo(0.6, 5);
    expect(hits[2]!.score).toBe(0);
    const zeroQueryHits = index.search([0, 0, 0], { courseId: course.id, limit: 5 });
    expect(zeroQueryHits.every((h) => h.score === 0)).toBe(true);
  });

  it("getVersionChunks({ includeEmbedding: false }) 省略 embedding BLOB", () => {
    const { db } = createTempDatabase();
    const course = createCourse(db, { name: "算法" });
    const doc = createDocument(db, {
      courseId: course.id,
      title: "排序",
      kind: "pdf",
      sourcePath: "c/sort.pdf",
    });
    replaceVersion(db, {
      documentId: doc.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "ch1",
          text: "快速排序平均时间复杂度 O(n log n)",
          embedding: [1, 2, 3],
          embeddingModel: "mock",
        }),
      ],
    });

    const withoutBlob = getVersionChunks(db, doc.id, 1, { includeEmbedding: false });
    expect(withoutBlob).toHaveLength(1);
    expect(withoutBlob[0]!.embedding).toBeNull();

    const withBlob = getVersionChunks(db, doc.id, 1);
    expect(withBlob[0]!.embedding).not.toBeNull();
  });

  it("inspectRetrievalScope 缓存在 replaceVersion 与 activateVersion 后自动失效", () => {
    const { db } = createTempDatabase();
    const course = createCourse(db, { name: "数据库" });
    const doc = createDocument(db, {
      courseId: course.id,
      title: "索引",
      kind: "pdf",
      sourcePath: "c/idx.pdf",
    });
    updateDocumentStatus(db, doc.id, "ready");

    const before = inspectRetrievalScope(db, { courseId: course.id });
    expect(before.hasAnyChunks).toBe(false);

    replaceVersion(db, {
      documentId: doc.id,
      courseId: course.id,
      version: 1,
      chunks: [makeChunk({ id: "ch1", text: "索引叶子节点有序链表" })],
    });
    const afterV1 = inspectRetrievalScope(db, { courseId: course.id });
    expect(afterV1.hasAnyChunks).toBe(true);
    expect(afterV1.hasLatinContent).toBe(false);

    replaceVersion(db, {
      documentId: doc.id,
      courseId: course.id,
      version: 2,
      chunks: [
        makeChunk({
          id: "ch2a",
          text: "B-Tree index structure and multi-version concurrency control",
        }),
      ],
    });
    activateVersion(db, doc.id, 2);
    const afterV2 = inspectRetrievalScope(db, { courseId: course.id });
    expect(afterV2.hasAnyChunks).toBe(true);
    expect(afterV2.hasLatinContent).toBe(true);
  });

  it("listMessages 遇到损坏 JSON 列时安全降级而不崩溃", () => {
    const { db } = createTempDatabase();
    const course = createCourse(db, { name: "编译原理" });
    const session = createSession(db, { courseId: course.id, title: "词法分析" });
    const msgId = appendMessage(db, {
      sessionId: session.id,
      role: "assistant",
      content: "测试回答",
    });

    db.prepare(
      "UPDATE messages SET citations_json = '{bad', evidence_json = '{bad', segments_json = '{bad', coach_meta_json = '{bad' WHERE id = ?",
    ).run(msgId);

    const rows = listMessages(db, session.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.citations).toBeNull();
    expect(rows[0]!.evidenceChunkIds).toBeNull();
    expect(rows[0]!.segments).toBeNull();
    expect(rows[0]!.coachMeta).toBeNull();
  });
});
