import { copyFile, mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  activateVersion,
  createCourse,
  createDocument,
  getDocument,
  replaceVersion,
  searchFts,
  updateDocumentStatus,
  VectorIndex,
} from "../db/index.js";
import { getVersionChunks } from "../db/repositories/chunk-repo.js";
import { MockEmbeddingClient, MockVisionClient } from "../llm/mocks.js";
import { VisionOcrProvider } from "../llm/openai-vision.js";
import type { OcrProvider } from "../llm/types.js";
import { validateAnswer } from "../retrieval/citation.js";
import { closeAllTempDatabases, createTempDatabase } from "../test-support/database.js";
import { createTestConfig } from "../test-support/config.js";
import type { Logger } from "../utils/logger.js";
import { IngestService } from "./service.js";

const fixtureDir = new URL("../../../../fixtures/", import.meta.url);

afterEach(() => {
  closeAllTempDatabases();
});

interface SetupOptions {
  embedding?: MockEmbeddingClient | null;
  /** 覆盖 embedding 批大小，用于构造多批次场景。 */
  batchSize?: number;
  /** 用较长的 Markdown fixture 代替 lecture.pdf，保证分块数 > 1。 */
  useMarkdownFixture?: boolean;
  embedRetry?: { attempts?: number; backoffMs?: number };
  logger?: Logger;
  ocr?: OcrProvider | null;
  enableVision?: boolean;
}

interface LogRecord {
  obj: unknown;
  message?: string;
}

function createRecordingLogger(): {
  logger: Logger;
  info: LogRecord[];
  warn: LogRecord[];
} {
  const info: LogRecord[] = [];
  const warn: LogRecord[] = [];
  return {
    logger: {
      debug: () => undefined,
      info: (obj, message) => info.push({ obj, message }),
      warn: (obj, message) => warn.push({ obj, message }),
      error: () => undefined,
    },
    info,
    warn,
  };
}

async function setup(options: SetupOptions = {}) {
  const { db, dir } = createTempDatabase();
  const dataDir = join(dir, "data");
  const config = createTestConfig({ dataDir });
  if (options.batchSize !== undefined && config.llm.embedding) {
    config.llm.embedding = { ...config.llm.embedding, batchSize: options.batchSize };
  }
  if (options.enableVision) {
    config.ingest.vision.enabled = true;
  }
  const course = createCourse(db, { name: "机器学习" });
  const useMarkdown = options.useMarkdownFixture === true;
  const documentId = useMarkdown ? "doc_notes" : "doc_fixture";
  const kind = useMarkdown ? "markdown" : "pdf";
  const fileName = `${documentId}.${useMarkdown ? "md" : "pdf"}`;
  await mkdir(join(config.paths.coursesDir, course.id, "raw"), { recursive: true });
  await copyFile(
    new URL(useMarkdown ? "machine-learning.md" : "lecture.pdf", fixtureDir),
    join(config.paths.coursesDir, course.id, "raw", fileName),
  );
  const document = createDocument(db, {
    id: documentId,
    courseId: course.id,
    title: useMarkdown ? "课程笔记" : "第一讲",
    kind,
    sourcePath: `${course.id}/raw/${fileName}`,
  });
  const embedding =
    options.embedding === undefined
      ? new MockEmbeddingClient({ dim: 8 })
      : options.embedding;
  const vectorIndex = new VectorIndex(db);
  const service = new IngestService({
    db,
    config,
    embedding,
    ocr: options.ocr ?? null,
    vectorIndex,
    logger: options.logger,
    // 测试里不退避等待，重试次数仍用生产默认（每批最多 2 次尝试）。
    embedRetry: options.embedRetry ?? { backoffMs: 0 },
  });
  return { db, dir, config, course, document, service, vectorIndex };
}

describe("IngestService", () => {
  it("PDF → ready，页码、chunk 与 FTS 行一致", async () => {
    const { db, course, document, service } = await setup();
    const result = await service.processDocument(document.id);
    expect(result.pageCount).toBe(3);
    expect(result.chunkCount).toBeGreaterThan(0);
    const stored = getDocument(db, document.id);
    expect(stored?.status).toBe("ready");
    expect(stored?.pageCount).toBe(3);

    const chunks = getVersionChunks(db, document.id, 1);
    expect(chunks).toHaveLength(result.chunkCount);
    const fts = db.prepare("SELECT COUNT(*) AS total FROM chunks_fts").get() as {
      total: number;
    };
    expect(fts.total).toBe(result.chunkCount);

    const hits = searchFts(db, {
      query: "gradient descent",
      courseId: course.id,
      limit: 5,
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.pageEnd).toBeGreaterThanOrEqual(2);
    expect(hits[0]?.text).toContain("negative gradient");

    const page = await service.readExtractedPage(document.id, 2);
    expect(page).toContain("Gradient descent updates parameters");
  });

  it("重复索引生成新版本并原子切换，FTS 无孤儿行", async () => {
    const { db, course, document, service } = await setup();
    await service.processDocument(document.id);
    await service.processDocument(document.id);
    const stored = getDocument(db, document.id);
    expect(stored?.activeVersion).toBe(2);
    expect(getVersionChunks(db, document.id, 1)).toHaveLength(0);
    expect(getVersionChunks(db, document.id, 2).length).toBeGreaterThan(0);

    const orphans = db
      .prepare(
        "SELECT COUNT(*) AS total FROM chunks_fts f LEFT JOIN chunks c ON c.rowid = f.rowid WHERE c.rowid IS NULL",
      )
      .get() as { total: number };
    expect(orphans.total).toBe(0);
    expect(
      searchFts(db, { query: "regularization", courseId: course.id, limit: 5 }).length,
    ).toBeGreaterThan(0);
  });

  it("embedding 失败降级 BM25-only，文档仍 ready", async () => {
    const { db, course, document, service } = await setup({
      embedding: new MockEmbeddingClient({ dim: 8, error: new Error("model offline") }),
    });
    const result = await service.processDocument(document.id);
    expect(result.warning).toMatch(/BM25-only/);
    expect(getDocument(db, document.id)?.status).toBe("ready");
    const chunks = getVersionChunks(db, document.id, 1);
    expect(chunks.every((chunk) => chunk.embedding === null)).toBe(true);
    expect(
      searchFts(db, { query: "learning rate", courseId: course.id, limit: 5 }).length,
    ).toBeGreaterThan(0);
  });

  it("首批 embedding 失败后重试成功，不产生 warning 且 chunks 全部有向量", async () => {
    const recording = createRecordingLogger();
    const embedding = new MockEmbeddingClient({
      dim: 8,
      error: new Error("wsarecv 连接被强制关闭"),
      failures: 1,
    });
    // batchSize 大于 chunk 数，确保只有一批，便于精确断言重试日志。
    const { db, document, service } = await setup({
      embedding,
      batchSize: 1_000,
      logger: recording.logger,
    });
    const result = await service.processDocument(document.id);
    expect(result.warning).toBeNull();
    expect(getDocument(db, document.id)?.status).toBe("ready");
    expect(getDocument(db, document.id)?.warning).toBeNull();
    expect(embedding.calls).toHaveLength(2);
    const chunks = getVersionChunks(db, document.id, 1);
    expect(chunks).toHaveLength(result.chunkCount);
    expect(chunks.every((chunk) => chunk.embedding !== null)).toBe(true);
    expect(
      recording.info.some((entry) => entry.message?.includes("首次失败、重试成功")),
    ).toBe(true);
    expect(recording.warn.some((entry) => entry.message?.includes("降级"))).toBe(false);
  });

  it("重试仍失败时降级，warning 同时带批次范围与原始错误", async () => {
    const embedding = new MockEmbeddingClient({
      dim: 8,
      error: new Error("wsarecv 连接被强制关闭"),
    });
    const { db, document, service } = await setup({ embedding });
    const result = await service.processDocument(document.id);
    expect(result.warning).toMatch(/第 1\/\d+ 批/);
    expect(result.warning).toMatch(/wsarecv 连接被强制关闭/);
    expect(embedding.calls).toHaveLength(2);
    expect(getDocument(db, document.id)?.status).toBe("ready");
    expect(getDocument(db, document.id)?.warning).toMatch(/第 1\/\d+ 批/);
    const chunks = getVersionChunks(db, document.id, 1);
    expect(chunks.every((chunk) => chunk.embedding === null)).toBe(true);
  });

  it("多批次时 warning 的批次位置来自真实批次序号", async () => {
    const embedding = new MockEmbeddingClient({
      dim: 8,
      error: new Error("第二批连接被重置"),
      failOnCalls: [2, 3],
    });
    // 较长的 Markdown fixture 配合 batchSize=1，确保第 2 批真实存在。
    const { db, document, service } = await setup({
      embedding,
      batchSize: 1,
      useMarkdownFixture: true,
    });
    const result = await service.processDocument(document.id);
    const totalBatches = result.chunkCount;
    expect(totalBatches).toBeGreaterThan(1);
    expect(embedding.calls).toHaveLength(3);
    expect(result.warning).toMatch(
      new RegExp(`第 2/${totalBatches} 批失败（重试 1 次后）`),
    );
    expect(result.warning).toMatch(/第二批连接被重置/);
    expect(getDocument(db, document.id)?.status).toBe("ready");
    const chunks = getVersionChunks(db, document.id, 1);
    expect(chunks.every((chunk) => chunk.embedding === null)).toBe(true);
  });

  it("文件缺失时 failed 且错误可读", async () => {
    const { db, course, service } = await setup();
    const missing = createDocument(db, {
      id: "doc_missing",
      courseId: course.id,
      title: "缺失",
      kind: "pdf",
      sourcePath: `${course.id}/raw/missing.pdf`,
    });
    await expect(service.processDocument(missing.id)).rejects.toThrow(/原始文件不存在/);
    const stored = getDocument(db, missing.id);
    expect(stored?.status).toBe("failed");
    expect(stored?.error).toMatch(/原始文件不存在/);
  });

  it("重建失败时旧 active_version 仍可检索", async () => {
    const { db, config, course, document, service } = await setup();
    await service.processDocument(document.id);
    await unlink(join(config.paths.coursesDir, document.sourcePath));
    await expect(service.processDocument(document.id)).rejects.toThrow();
    expect(getDocument(db, document.id)?.status).toBe("failed");
    expect(
      searchFts(db, { query: "negative gradient", courseId: course.id, limit: 5 })
        .length,
    ).toBeGreaterThan(0);
  });

  it("Markdown 单页摄入并可检索中文", async () => {
    const { db, config, course, service } = await setup();
    const documentId = "doc_notes";
    await copyFile(
      new URL("machine-learning.md", fixtureDir),
      join(config.paths.coursesDir, course.id, "raw", `${documentId}.md`),
    );
    const document = createDocument(db, {
      id: documentId,
      courseId: course.id,
      title: "课程笔记",
      kind: "markdown",
      sourcePath: `${course.id}/raw/${documentId}.md`,
    });
    const result = await service.processDocument(document.id);
    expect(result.pageCount).toBe(1);
    expect(
      searchFts(db, { query: "梯度下降", courseId: course.id, limit: 5 }).length,
    ).toBeGreaterThan(0);
    expect((await service.readExtractedPage(document.id, 1))?.length).toBeGreaterThan(
      100,
    );
  });

  it("课堂转录稿三态摄入：关联主 PDF 对齐、主 PDF 未就绪降级告警、以及独立转录稿（ADR-021）", async () => {
    const { db, config, course, document: pdfDoc, service } = await setup();

    // 1. 关联主 PDF 但主 PDF 尚未解析 → 降级未对齐入库并记录可读 warning，不阻塞 ready
    const unreadyId = "doc_tr_unready";
    const unreadyPath = join(config.paths.coursesDir, course.id, "raw", `${unreadyId}.txt`);
    await writeFile(
      unreadyPath,
      "[00:05] 老师讲解 gradient descent 和 learning rate。\n[00:35] 接着讲解 regularization 防止过拟合。",
      "utf8",
    );
    createDocument(db, {
      id: unreadyId,
      courseId: course.id,
      title: "提前上传的课堂实录",
      kind: "transcript",
      sourcePath: `${course.id}/raw/${unreadyId}.txt`,
      linkedDocumentId: pdfDoc.id,
    });
    const unreadyResult = await service.processDocument(unreadyId);
    expect(unreadyResult.warning).toContain("关联的主课件尚未完成解析");
    const unreadyChunks = getVersionChunks(db, unreadyId, unreadyResult.version);
    expect(unreadyChunks.every((c) => c.sourceKind === "transcript" && c.alignedDocumentId === null)).toBe(
      true,
    );

    // 2. 先解析主 PDF，再重新摄入关联转录稿 → 完成单调页码对齐并透传时间戳与 alignedDocumentId
    await service.processDocument(pdfDoc.id);
    const alignedId = "doc_tr_aligned";
    const alignedPath = join(config.paths.coursesDir, course.id, "raw", `${alignedId}.txt`);
    await writeFile(
      alignedPath,
      [
        "[00:00] 同学们好，今天先点个名，记得课后交作业。",
        "[00:40] 第一部分看梯度下降，gradient descent updates parameters along the negative gradient with learning rate。",
        "[01:20] 下面看正则化，L2 regularization adds a penalty term to reduce overfitting。",
      ].join("\n"),
      "utf8",
    );
    createDocument(db, {
      id: alignedId,
      courseId: course.id,
      title: "第一讲课堂实录",
      kind: "transcript",
      sourcePath: `${course.id}/raw/${alignedId}.txt`,
      linkedDocumentId: pdfDoc.id,
    });
    const alignedResult = await service.processDocument(alignedId);
    expect(alignedResult.warning).toBeNull();
    const alignedChunks = getVersionChunks(db, alignedId, alignedResult.version);
    expect(alignedChunks.some((c) => c.alignedDocumentId === pdfDoc.id)).toBe(true);
    expect(alignedChunks.every((c) => c.sourceKind === "transcript")).toBe(true);

    const hits = searchFts(db, { query: "negative gradient", courseId: course.id, limit: 10 });
    const trHit = hits.find((h) => h.documentId === alignedId);
    expect(trHit).toMatchObject({
      sourceKind: "transcript",
      alignedDocumentId: pdfDoc.id,
      alignedDocumentTitle: "第一讲",
    });

    // 3. 独立转录稿（无 linkedDocumentId）→ 正常分块入库、无告警、alignedDocumentId 保持 null
    const standaloneId = "doc_tr_standalone";
    const standalonePath = join(config.paths.coursesDir, course.id, "raw", `${standaloneId}.txt`);
    await writeFile(
      standalonePath,
      "独立学术讲座分享如何设计大规模分布式 KV 存储系统与共识协议。",
      "utf8",
    );
    createDocument(db, {
      id: standaloneId,
      courseId: course.id,
      title: "独立讲座实录",
      kind: "transcript",
      sourcePath: `${course.id}/raw/${standaloneId}.txt`,
    });
    const standaloneResult = await service.processDocument(standaloneId);
    expect(standaloneResult.warning).toBeNull();
    const standaloneChunks = getVersionChunks(db, standaloneId, standaloneResult.version);
    expect(standaloneChunks).toHaveLength(1);
    expect(standaloneChunks[0]).toMatchObject({
      sourceKind: "transcript",
      alignedDocumentId: null,
      pageStart: 1,
      pageEnd: 1,
    });
  });

  it("PDF 按页视觉增强并入 chunk 后可被 BM25 命中并通过引用校验，单页失败降级仍 ready（ADR-021）", async () => {
    const mockVision = new MockVisionClient({
      answer: "[图表语义说明]\n多头自注意力机制通过 QKV 矩阵投影并行计算权重。",
    });
    const ocr = new VisionOcrProvider(mockVision);

    // 1. 默认 ingest.vision.enabled=false 且无 visionPages → 零视觉调用
    const baseline = await setup({ ocr, enableVision: false });
    await baseline.service.processDocument(baseline.document.id);
    expect(mockVision.calls).toHaveLength(0);

    // 2. 指定 visionPages=[1] → 视觉说明并入第 1 页 chunk，BM25 命中且引用校验通过
    const { db, course, document, service } = await setup({ ocr, enableVision: false });
    const manualDoc = createDocument(db, {
      id: "doc_vision_ok",
      courseId: course.id,
      title: "第一讲视觉增强",
      kind: "pdf",
      sourcePath: document.sourcePath,
      visionPages: [1],
    });
    const okResult = await service.processDocument(manualDoc.id);
    expect(okResult.warning).toBeNull();
    expect(getDocument(db, manualDoc.id)?.status).toBe("ready");
    expect(mockVision.calls).toHaveLength(1);

    const hits = searchFts(db, { query: "多头自注意力机制", courseId: course.id, limit: 5 });
    expect(hits.some((h) => h.documentId === manualDoc.id)).toBe(true);
    const targetHit = hits.find((h) => h.documentId === manualDoc.id)!;
    const validated = validateAnswer(
      {
        answer: "多头自注意力机制通过 QKV 矩阵投影并行计算权重。",
        citations: [{ chunkId: targetHit.chunkId, quote: "多头自注意力机制通过 QKV 矩阵投影并行计算权重" }],
      },
      [targetHit],
    );
    expect(validated.grounding).toBe("grounded");
    expect(validated.citations).toHaveLength(1);

    // 3. 单页视觉报错时文档仍降级 ready 并携带可读 warning
    const failing = await setup({
      ocr: new VisionOcrProvider(new MockVisionClient({ error: new Error("503 upstream") })),
      enableVision: false,
    });
    const degradedDoc = createDocument(failing.db, {
      id: "doc_vision_fail",
      courseId: failing.course.id,
      title: "第一讲视觉降级",
      kind: "pdf",
      sourcePath: failing.document.sourcePath,
      visionPages: [1],
    });
    const degradedResult = await failing.service.processDocument(degradedDoc.id);
    expect(getDocument(failing.db, degradedDoc.id)?.status).toBe("ready");
    expect(degradedResult.warning).toContain("第 1 页视觉增强失败");
  });

  it("ADR-031 / I-46 & I-47：绑错课件触发低对齐率告警与零 LLM 改绑建议；auto 模式跨多份 PDF 对齐", async () => {
    const { db, config, course, service } = await setup({ embedding: null });

    const seedPdf = (id: string, title: string, pages: readonly string[]) => {
      createDocument(db, {
        id,
        courseId: course.id,
        title,
        kind: "pdf",
        sourcePath: `${course.id}/raw/${id}.pdf`,
      });
      replaceVersion(db, {
        documentId: id,
        courseId: course.id,
        version: 1,
        chunks: pages.map((text, idx) => ({
          id: `${id}_v1_${String(idx).padStart(3, "0")}`,
          ordinal: idx,
          pageStart: idx + 1,
          pageEnd: idx + 1,
          sectionPath: null,
          text,
          tokenCount: 24,
          contentHash: `${id}_h_${idx}`,
          embedding: null,
          embeddingModel: null,
        })),
      });
      activateVersion(db, id, 1);
      updateDocumentStatus(db, id, "ready", null, null);
    };

    seedPdf("doc_pdf_os", "01_操作系统进程.pdf", [
      "process scheduling preemptive context switch thread ready queue quantum cpu dispatcher",
      "deadlock mutual exclusion hold wait circular wait semaphore mutex condition variable",
    ]);
    seedPdf("doc_pdf_db", "02_数据库存储.pdf", [
      "slotted page header tuple offset buffer pool eviction clock lru frame replacement",
      "lsm tree memtable sstable compaction write amplification wal redo log checkpoint",
    ]);

    // 1. 错误绑定到操作系统 PDF，但实录内容讲的是数据库存储
    const wrongId = "doc_tr_wrong";
    await writeFile(
      join(config.paths.coursesDir, course.id, "raw", `${wrongId}.txt`),
      [
        "[00:05] today we discuss slotted page header tuple offset and buffer pool eviction clock lru frame replacement",
        "[00:45] next we cover lsm tree memtable sstable compaction write amplification in storage engine",
        "[01:25] finally wal redo log checkpoint ensures durability across buffer pool crashes",
      ].join("\n"),
      "utf8",
    );
    createDocument(db, {
      id: wrongId,
      courseId: course.id,
      title: "数据库课堂实录（错绑）",
      kind: "transcript",
      sourcePath: `${course.id}/raw/${wrongId}.txt`,
      linkedDocumentId: "doc_pdf_os",
      alignmentMode: "single",
    });
    const wrongResult = await service.processDocument(wrongId);
    expect(wrongResult.warning).toContain("课堂实录对齐率较低");
    expect(wrongResult.warning).toContain("同课程中《02_数据库存储.pdf》与本实录匹配度更高，建议改绑。");

    // 2. auto 模式在同一门课内跨两份 PDF 顺序对齐
    const autoId = "doc_tr_auto";
    await writeFile(
      join(config.paths.coursesDir, course.id, "raw", `${autoId}.txt`),
      [
        "[00:05] process scheduling preemptive context switch thread ready queue quantum cpu dispatcher",
        "[00:45] deadlock mutual exclusion hold wait circular wait semaphore mutex condition variable",
        "[01:25] slotted page header tuple offset buffer pool eviction clock lru frame replacement",
        "[02:05] lsm tree memtable sstable compaction write amplification wal redo log checkpoint",
      ].join("\n"),
      "utf8",
    );
    createDocument(db, {
      id: autoId,
      courseId: course.id,
      title: "跨章节汇总实录",
      kind: "transcript",
      sourcePath: `${course.id}/raw/${autoId}.txt`,
      alignmentMode: "auto",
    });
    const autoResult = await service.processDocument(autoId);
    expect(autoResult.warning).not.toContain("课堂实录对齐率较低");
    const autoChunks = getVersionChunks(db, autoId, autoResult.version);
    const alignedDocIds = new Set(
      autoChunks.map((c) => c.alignedDocumentId).filter((id): id is string => Boolean(id)),
    );
    expect(alignedDocIds.has("doc_pdf_os")).toBe(true);
    expect(alignedDocIds.has("doc_pdf_db")).toBe(true);
  });
});
