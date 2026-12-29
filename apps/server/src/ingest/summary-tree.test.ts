import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  activateVersion,
  createCourse,
  createDocument,
  getDocument,
  listActiveDocumentSummaries,
  listActiveSummariesByDocument,
  replaceVersion,
  updateDocumentStatus,
  updateDocumentSummaryStatus,
  VectorIndex,
} from "../db/index.js";
import { MockEmbeddingClient, MockLlmClient } from "../llm/mocks.js";
import type { ChatRequest, ChatResponse, ChatStreamChunk, LlmClient } from "../llm/types.js";
import { closeAllTempDatabases, createTempDatabase, makeChunk } from "../test-support/database.js";
import { createTestConfig } from "../test-support/config.js";
import { IngestService } from "./service.js";
import {
  cleanSummaryLines,
  extractSemanticSectionTitle,
  groupChunksForSummary,
  isSlideNumberBookmark,
  normalizeSectionTitleForGrouping,
  SummaryQueue,
  SummaryTreeService,
  type SummarySourceChunk,
} from "./summary-tree.js";

const fixtureDir = new URL("../../../../fixtures/", import.meta.url);

afterEach(() => {
  closeAllTempDatabases();
});

function makeSourceChunk(
  ordinal: number,
  pageStart: number,
  pageEnd: number,
  sectionPath: string | null,
  text = `第 ${pageStart} 页内容`,
): SummarySourceChunk {
  return {
    id: `ch_${ordinal}`,
    ordinal,
    pageStart,
    pageEnd,
    sectionPath,
    text,
  };
}

function coveredPagesOf(groups: ReturnType<typeof groupChunksForSummary>): number[] {
  const pages = new Set<number>();
  for (const group of groups) {
    for (const chunk of group.chunks) {
      for (let p = chunk.pageStart; p <= chunk.pageEnd; p += 1) {
        pages.add(p);
      }
    }
  }
  return [...pages].sort((a, b) => a - b);
}

describe("groupChunksForSummary（ADR-014）", () => {
  it("多书签章节 PDF 按连续 sectionPath 分组且覆盖 100% 页码", () => {
    const chunks = [
      makeSourceChunk(0, 1, 2, "一、超级块"),
      makeSourceChunk(1, 2, 3, "一、超级块"),
      makeSourceChunk(2, 4, 6, "二、索引节点 inode"),
      makeSourceChunk(3, 7, 8, "三、写时复制"),
    ];
    const groups = groupChunksForSummary(chunks, 5);
    expect(groups.map((g) => g.title)).toEqual([
      "一、超级块",
      "二、索引节点 inode",
      "三、写时复制",
    ]);
    expect(groups.map((g) => [g.pageStart, g.pageEnd])).toEqual([
      [1, 3],
      [4, 6],
      [7, 8],
    ]);
    expect(coveredPagesOf(groups)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("多章节中存在超长单节（跨页 > groupPages * 2）时按页拆分子组，覆盖 100% 页码", () => {
    const chunks: SummarySourceChunk[] = [
      makeSourceChunk(0, 1, 2, "导论"),
      ...Array.from({ length: 12 }, (_, idx) =>
        makeSourceChunk(idx + 1, idx + 3, idx + 3, "文件系统实现"),
      ),
      makeSourceChunk(13, 15, 16, "总结"),
    ];
    const groups = groupChunksForSummary(chunks, 5);
    // "文件系统实现" 跨 12 页（> 10），拆为 3 个 5 页子组：p3-7, p8-12, p13-14
    expect(groups).toHaveLength(5);
    expect(groups[0]?.title).toBe("导论");
    expect(groups[1]?.title).toBe("文件系统实现（第 3–7 页）");
    expect(groups[2]?.title).toBe("文件系统实现（第 8–12 页）");
    expect(groups[3]?.title).toBe("文件系统实现（第 13–14 页）");
    expect(groups[4]?.title).toBe("总结");
    expect(coveredPagesOf(groups)).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));
  });

  it("无标题多页 PDF 与单节长文档按每 groupPages 页分组，覆盖 100% 页码", () => {
    const untitled = Array.from({ length: 12 }, (_, idx) =>
      makeSourceChunk(idx, idx + 1, idx + 1, null),
    );
    const untitledGroups = groupChunksForSummary(untitled, 5);
    expect(untitledGroups.map((g) => g.title)).toEqual([
      "第 1–5 页",
      "第 6–10 页",
      "第 11–12 页",
    ]);
    expect(coveredPagesOf(untitledGroups)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));

    const singleSection = Array.from({ length: 11 }, (_, idx) =>
      makeSourceChunk(idx, idx + 1, idx + 1, "唯一章节"),
    );
    const singleGroups = groupChunksForSummary(singleSection, 5);
    // ADR-031 / I-50：第 11 页孤立尾组并入上一组，避免仅 1 页碎片组
    expect(singleGroups.map((g) => g.title)).toEqual([
      "唯一章节（第 1–5 页）",
      "唯一章节（第 6–11 页）",
    ]);
    expect(coveredPagesOf(singleGroups)).toEqual(Array.from({ length: 11 }, (_, i) => i + 1));
  });

  it("ADR-031 / I-50：归一化剥离 (Cont'd)/(续) 后缀、合并过密 Slide N: 书签并吸收 46 页孤立尾组", () => {
    expect(normalizeSectionTitleForGrouping("Entropy (Cont’d)")).toBe("Entropy");
    expect(normalizeSectionTitleForGrouping("Huffman Coding (Cont'd)")).toBe("Huffman Coding");
    expect(normalizeSectionTitleForGrouping("索引结构（续）")).toBe("索引结构");
    expect(isSlideNumberBookmark("Slide 11: Color Models")).toBe(true);
    expect(isSlideNumberBookmark("Compression Basics")).toBe(false);

    // 1. 连续 Cont'd 续页书签合并为单一章节
    const contdChunks = [
      makeSourceChunk(0, 1, 2, "Introduction"),
      makeSourceChunk(1, 3, 4, "Entropy"),
      makeSourceChunk(2, 4, 5, "Entropy (Cont’d)"),
      makeSourceChunk(3, 6, 7, "Huffman Coding"),
      makeSourceChunk(4, 8, 9, "Huffman Coding (Cont'd)"),
      makeSourceChunk(5, 10, 12, "Summary"),
    ];
    const contdGroups = groupChunksForSummary(contdChunks, 5);
    expect(contdGroups.map((g) => g.title)).toEqual([
      "Introduction",
      "Entropy",
      "Huffman Coding",
      "Summary",
    ]);
    expect(coveredPagesOf(contdGroups)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

    // 2. 40 页 PPT 逐页 Slide N: 书签自动合并至 ~8 组并标记 needsSemanticTitle
    const slideChunks = Array.from({ length: 40 }, (_, idx) =>
      makeSourceChunk(idx, idx + 1, idx + 1, `Slide ${idx + 1}: Topic ${idx + 1}`, `第 ${idx + 1} 页内容`),
    );
    const slideGroups = groupChunksForSummary(slideChunks, 5);
    expect(slideGroups.length).toBeLessThanOrEqual(9);
    expect(slideGroups.length).toBeGreaterThanOrEqual(7);
    expect(slideGroups.every((g) => g.needsSemanticTitle === true)).toBe(true);
    expect(coveredPagesOf(slideGroups)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));

    // 3. 46 页无书签 PDF：孤立 [46-46] 尾组并入前一组成为 [41-46]
    const fortySix = Array.from({ length: 46 }, (_, idx) =>
      makeSourceChunk(idx, idx + 1, idx + 1, null),
    );
    const fsGroups = groupChunksForSummary(fortySix, 5);
    expect(fsGroups).toHaveLength(9);
    expect(fsGroups.at(-1)?.pageStart).toBe(41);
    expect(fsGroups.at(-1)?.pageEnd).toBe(46);
    expect(coveredPagesOf(fsGroups)).toEqual(Array.from({ length: 46 }, (_, i) => i + 1));
  });
});

describe("cleanSummaryLines 零容忍逐句严格校验（ADR-014）", () => {
  const pool = [
    {
      chunkId: "c1",
      documentId: "d1",
      courseId: "course_1",
      documentTitle: "08_文件系统.pdf",
      pageStart: 1,
      pageEnd: 2,
      text: "超级块记录文件系统魔数、总块数与空闲块计数。",
    },
    {
      chunkId: "c2",
      documentId: "d1",
      courseId: "course_1",
      documentTitle: "08_文件系统.pdf",
      pageStart: 3,
      pageEnd: 4,
      text: "写时复制从不原地覆写旧数据块，而是写入新空闲块后原子切换根指针。",
    },
  ];

  it("逐句剔除伪造 chunkId、篡改摘句、无引用或伪装问句的行，保留全部合法要点且引用有效率 100%", () => {
    const raw = [
      "- 超级块维护文件系统的全局元数据。[[cite:c1|超级块记录文件系统魔数、总块数与空闲块计数]]",
      "- 这是一条伪造 chunkId 的幻觉要点。[[cite:fake_999|超级块记录文件系统魔数]]",
      "- 这是一条篡改摘句的要点。[[cite:c1|完全不存在于原文里的编造摘句]]",
      "- 这是一条完全没有引用的要点。",
      "- 你是指哪一页？",
      "- 写时复制通过原子切换根指针避免原地覆写。[[cite:c2|而是写入新空闲块后原子切换根指针]]",
    ].join("\n");

    const cleaned = cleanSummaryLines(raw, pool, { bulletize: true });
    expect(cleaned.keptLines).toBe(2);
    expect(cleaned.rejectedLines).toBe(4);
    expect(cleaned.text).toBe(
      [
        "- 超级块维护文件系统的全局元数据。",
        "- 写时复制通过原子切换根指针避免原地覆写。",
      ].join("\n"),
    );
    expect(cleaned.chunkIds).toEqual(["c1", "c2"]);
    expect(cleaned.citations).toHaveLength(2);
    expect(cleaned.citations[0]?.chunkId).toBe("c1");
    expect(cleaned.citations[1]?.chunkId).toBe("c2");
  });
});

describe("SummaryTreeService / SummaryQueue / 版本隔离（ADR-014）", () => {
  it("构建两层摘要树、清洗伪造行、记录 ingest.jsonl，且 reindex 升版本后绝不读出旧版本摘要", async () => {
    const { db, dir } = createTempDatabase();
    const config = createTestConfig({ dataDir: join(dir, "data"), withRerank: false });
    const course = createCourse(db, { id: "course_os", name: "操作系统" });
    const doc = createDocument(db, {
      id: "doc_fs",
      courseId: course.id,
      title: "08_文件系统.pdf",
      kind: "pdf",
      sourcePath: `${course.id}/raw/doc_fs.pdf`,
      status: "ready",
      pageCount: 6,
    });
    replaceVersion(db, {
      documentId: doc.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "fs_v1_0",
          ordinal: 0,
          pageStart: 1,
          pageEnd: 3,
          sectionPath: "一、超级块",
          text: "超级块记录文件系统魔数、逻辑块大小与空闲块计数。",
        }),
        makeChunk({
          id: "fs_v1_1",
          ordinal: 1,
          pageStart: 4,
          pageEnd: 6,
          sectionPath: "二、写时复制",
          text: "写时复制写入新空闲块后原子切换根指针以保证崩溃一致性。",
        }),
      ],
    });
    updateDocumentStatus(db, doc.id, "ready");

    const fastChat = new MockLlmClient({
      answers: [
        [
          "- 超级块保存文件系统核心全局参数。[[cite:fs_v1_0|超级块记录文件系统魔数、逻辑块大小与空闲块计数]]",
          "- 幻觉内容应当被严格过滤掉。[[cite:nonexistent|虚假引用]]",
        ].join("\n"),
        "- 写时复制依靠原子切换根指针确保一致性。[[cite:fs_v1_1|写时复制写入新空闲块后原子切换根指针以保证崩溃一致性]]",
        [
          "本章先介绍超级块对全局元数据的管理。[[cite:fs_v1_0|超级块记录文件系统魔数]]",
          "这是一句没有引用的废话应当被剔除。",
          "随后讲解写时复制保障崩溃一致性的机制。[[cite:fs_v1_1|原子切换根指针以保证崩溃一致性]]",
        ].join("\n"),
      ],
    });

    const jsonlRecords: { channel: string; record: Record<string, unknown> }[] = [];
    const service = new SummaryTreeService({
      db,
      config,
      fastChat,
      jsonl: { write: (channel, record) => jsonlRecords.push({ channel, record }) },
    });

    const result = await service.buildForDocument(doc.id);
    expect(result.status).toBe("ready");
    expect(result.version).toBe(1);
    expect(result.sectionCount).toBe(2);
    expect(result.hasDocumentOverview).toBe(true);
    expect(result.keptLines).toBe(4);
    expect(result.rejectedLines).toBe(2);
    expect(result.llmCalls).toBe(3);

    const updatedDoc = getDocument(db, doc.id);
    expect(updatedDoc?.summaryStatus).toBe("ready");
    expect(updatedDoc?.summaryError).toBeNull();

    const active = listActiveDocumentSummaries(db, { courseId: course.id });
    expect(active).toHaveLength(3);
    expect(active[0]?.level).toBe("document");
    expect(active[0]?.text).not.toContain("废话");
    expect(active[1]?.level).toBe("section");
    expect(active[1]?.text).not.toContain("幻觉内容");
    expect(active[2]?.level).toBe("section");
    // 入库节点的全部引用均有效且来自 v1 chunks
    for (const node of active) {
      expect(node.version).toBe(1);
      expect(node.citations.length).toBeGreaterThan(0);
      expect(node.chunkIds.length).toBeGreaterThan(0);
    }

    const summaryLog = jsonlRecords.find((r) => r.record.kind === "summary_tree");
    expect(summaryLog?.channel).toBe("ingest");
    expect(summaryLog?.record.status).toBe("ready");
    expect(summaryLog?.record.version).toBe(1);

    // reindex 升至 version = 2 后，listActiveDocumentSummaries / listActiveSummariesByDocument 绝不返回 v1 旧摘要
    replaceVersion(db, {
      documentId: doc.id,
      courseId: course.id,
      version: 2,
      chunks: [
        makeChunk({
          id: "fs_v2_0",
          ordinal: 0,
          pageStart: 1,
          pageEnd: 2,
          text: "新版课件内容。",
        }),
      ],
    });
    activateVersion(db, doc.id, 2);
    expect(listActiveDocumentSummaries(db, { courseId: course.id })).toEqual([]);
    expect(listActiveSummariesByDocument(db, doc.id)).toEqual([]);
  });

  it("构建期间文档被 reindex 切至新版本时丢弃过期结果，不写入脏摘要也不覆写状态", async () => {
    const { db, dir } = createTempDatabase();
    const config = createTestConfig({ dataDir: join(dir, "data"), withRerank: false });
    const course = createCourse(db, { id: "course_race", name: "分布式系统" });
    const doc = createDocument(db, {
      id: "doc_race",
      courseId: course.id,
      title: "01_共识.pdf",
      kind: "pdf",
      sourcePath: `${course.id}/raw/doc_race.pdf`,
      status: "ready",
      pageCount: 2,
    });
    replaceVersion(db, {
      documentId: doc.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "race_v1_0",
          ordinal: 0,
          pageStart: 1,
          pageEnd: 2,
          text: "Raft 通过任期号和日志匹配保证一致性。",
        }),
      ],
    });

    const raceChat: LlmClient = {
      role: "chat",
      model: "mock-fast",
      async chat(_request: ChatRequest): Promise<ChatResponse> {
        // 模拟 LLM 调用期间文档已 reindex 切到 version 2
        replaceVersion(db, {
          documentId: doc.id,
          courseId: course.id,
          version: 2,
          chunks: [
            makeChunk({
              id: "race_v2_0",
              ordinal: 0,
              pageStart: 1,
              pageEnd: 2,
              text: "Raft V2 更新内容。",
            }),
          ],
        });
        activateVersion(db, doc.id, 2);
        updateDocumentSummaryStatus(db, doc.id, "none", null);
        return {
          content: "- Raft 通过任期号保证一致性。[[cite:race_v1_0|Raft 通过任期号和日志匹配保证一致性]]",
        };
      },
      async *chatStream(): AsyncIterable<ChatStreamChunk> {
        yield { type: "done" };
      },
    };

    const service = new SummaryTreeService({ db, config, fastChat: raceChat });
    const result = await service.buildForDocument(doc.id);
    expect(result.status).toBe("stale_discarded");
    expect(getDocument(db, doc.id)?.summaryStatus).toBe("none");
    expect(listActiveSummariesByDocument(db, doc.id)).toEqual([]);
  });

  it("knowledge.summaryTree=false（默认）时上传文档不触发摘要 LLM 调用；开启时后台异步构建且支持启动恢复", async () => {
    const { db, dir } = createTempDatabase();
    const dataDir = join(dir, "data");
    const config = createTestConfig({ dataDir, withRerank: false });
    expect(config.knowledge.summaryTree).toBe(false);

    const course = createCourse(db, { name: "机器学习" });
    await mkdir(join(config.paths.coursesDir, course.id, "raw"), { recursive: true });
    await copyFile(
      new URL("lecture.pdf", fixtureDir),
      join(config.paths.coursesDir, course.id, "raw", "doc_1.pdf"),
    );
    const doc = createDocument(db, {
      id: "doc_1",
      courseId: course.id,
      title: "第一讲",
      kind: "pdf",
      sourcePath: `${course.id}/raw/doc_1.pdf`,
    });

    const fastChat = new MockLlmClient({
      answer: "- 梯度下降沿负梯度更新。[[cite:doc_1_v1_000|Gradient descent]]",
    });
    const summaryService = new SummaryTreeService({ db, config, fastChat });
    const summaryQueue = new SummaryQueue(summaryService, db);
    const vectorIndex = new VectorIndex(db);
    const ingest = new IngestService({
      db,
      config,
      embedding: new MockEmbeddingClient({ dim: 8 }),
      vectorIndex,
      summaryQueue,
      embedRetry: { backoffMs: 0 },
    });

    await ingest.processDocument(doc.id);
    await summaryQueue.whenIdle();
    expect(getDocument(db, doc.id)?.status).toBe("ready");
    expect(getDocument(db, doc.id)?.summaryStatus).toBe("none");
    expect(fastChat.calls).toHaveLength(0);

    // 模拟进程重启恢复：将文档 summary_status 置为 building 后调用 summaryQueue.start()
    updateDocumentSummaryStatus(db, doc.id, "building", null);
    summaryQueue.start();
    await summaryQueue.whenIdle();
    expect(fastChat.calls.length).toBeGreaterThan(0);
    expect(getDocument(db, doc.id)?.summaryStatus).toBe("ready");
    expect(listActiveSummariesByDocument(db, doc.id).length).toBeGreaterThan(0);
  });

  it("P1.5 Stage 2（I-35 / ADR-025）：无书签 PDF 构建 W1 摘要产出语义小节标题，缺失或纯页码名时安全回退页码标签", async () => {
    expect(
      extractSemanticSectionTitle(
        "标题：LSM-Tree 写放大与 Compaction 策略\n- 要点 1[[cite:c1|原文]]",
        "第 1–5 页",
      ),
    ).toEqual({
      title: "LSM-Tree 写放大与 Compaction 策略",
      body: "- 要点 1[[cite:c1|原文]]",
      extracted: true,
    });
    expect(
      extractSemanticSectionTitle("标题：第 1-5 页\n- 要点 1", "第 1–5 页"),
    ).toMatchObject({
      title: "第 1–5 页",
      extracted: false,
    });

    const { db, dir } = createTempDatabase();
    const config = createTestConfig({ dataDir: join(dir, "data"), withRerank: false });
    const course = createCourse(db, { id: "course_db", name: "数据库内核" });
    const doc = createDocument(db, {
      id: "doc_lsm",
      courseId: course.id,
      title: "04_Storage.pdf",
      kind: "pdf",
      sourcePath: `${course.id}/raw/doc_lsm.pdf`,
      status: "ready",
      pageCount: 10,
    });
    // 无 sectionPath 的 10 页 PDF → 拆成 2 个 5 页分组（均 needsSemanticTitle = true）
    replaceVersion(db, {
      documentId: doc.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "lsm_v1_0",
          ordinal: 0,
          pageStart: 1,
          pageEnd: 5,
          sectionPath: null,
          text: "LSM-Tree 先将随机写入追加至 MemTable 与 WAL，再批量刷盘形成不可变 SSTable。",
        }),
        makeChunk({
          id: "lsm_v1_1",
          ordinal: 1,
          pageStart: 6,
          pageEnd: 10,
          sectionPath: null,
          text: "后台 Compaction 合并多层 SSTable 以清理过期键并控制空间放大与读放大。",
        }),
      ],
    });
    updateDocumentStatus(db, doc.id, "ready");

    const fastChat = new MockLlmClient({
      answers: [
        [
          "标题：MemTable 与 WAL 顺序写入机制",
          "- 随机写先落入 MemTable 与 WAL 再刷盘为 SSTable。[[cite:lsm_v1_0|LSM-Tree 先将随机写入追加至 MemTable 与 WAL，再批量刷盘形成不可变 SSTable]]",
        ].join("\n"),
        // 第 2 组故意不给标题行，验证安全回退“第 6–10 页”
        "- Compaction 合并多层 SSTable 控制空间与读放大。[[cite:lsm_v1_1|后台 Compaction 合并多层 SSTable 以清理过期键并控制空间放大与读放大]]",
        "本章涵盖顺序写入与后台 Compaction 权衡。[[cite:lsm_v1_0|再批量刷盘形成不可变 SSTable]]",
      ],
    });

    const service = new SummaryTreeService({ db, config, fastChat });
    const res = await service.buildForDocument(doc.id);
    expect(res.status).toBe("ready");
    expect(res.sectionCount).toBe(2);
    // 标题行不会被误判为未通过校验的要点行
    expect(res.rejectedLines).toBe(0);

    const nodes = listActiveSummariesByDocument(db, doc.id);
    const sections = nodes.filter((n) => n.level === "section");
    expect(sections[0]?.title).toBe("MemTable 与 WAL 顺序写入机制");
    expect(sections[1]?.title).toBe("第 6–10 页");
  });
});
