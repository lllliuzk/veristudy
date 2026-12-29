import { afterEach, describe, expect, it } from "vitest";

import {
  createCourse,
  createDocument,
  replaceDocumentSummaries,
  replaceVersion,
  updateConceptFsrsAndMastery,
  updateDocumentStatus,
} from "../db/index.js";
import type { ChatRequest, ChatResponse, ChatStreamChunk, LlmClient } from "../llm/types.js";
import { closeAllTempDatabases, createTempDatabase } from "../test-support/database.js";
import { extractConceptsForCourse, slugifyConceptTitle } from "./concept-extractor.js";
import { createInitialFsrsState } from "./fsrs.js";

function makeStubChat(handler: (req: ChatRequest) => Promise<ChatResponse>): LlmClient {
  return {
    role: "chat",
    model: "mock-fast-chat",
    chat: handler,
    async *chatStream(): AsyncIterable<ChatStreamChunk> {
      yield { type: "done" };
    },
  };
}

afterEach(() => {
  closeAllTempDatabases();
});

describe("memory/concept-extractor: 原子概念抽取与幂等落库", () => {
  it("slugifyConceptTitle 规范化中英文、NFKC 全角字符与标点，并对纯标点给出稳定兜底", () => {
    expect(slugifyConceptTitle("TCP 三次握手")).toBe("tcp-三次握手");
    expect(slugifyConceptTitle("ＴＣＰ／ＩＰ  三次握手（Handshake）!")).toBe(
      "tcp-ip-三次握手-handshake",
    );
    expect(slugifyConceptTitle("  B+树 索引  ")).toBe("b-树-索引");

    const fallbackA = slugifyConceptTitle("???!!!");
    const fallbackB = slugifyConceptTitle("???!!!");
    expect(fallbackA).toMatch(/^concept-[0-9a-f]{8}$/);
    expect(fallbackA).toBe(fallbackB);
  });

  it("优先消费 W1 摘要树 section 节点，并对 fastChat 返回的 chunkIds 做 active_version 白名单过滤", async () => {
    const { db } = createTempDatabase();
    const course = createCourse(db, { name: "计算机网络" });
    const doc = createDocument(db, {
      courseId: course.id,
      title: "第3章 传输层",
      kind: "pdf",
      sourcePath: "ch3.pdf",
    });
    replaceVersion(db, {
      documentId: doc.id,
      courseId: course.id,
      version: 1,
      chunks: [
        {
          id: "ch_tcp_1",
          ordinal: 0,
          pageStart: 1,
          pageEnd: 1,
          sectionPath: "TCP 连接管理",
          text: "TCP 通过三次握手建立全双工连接，通过四次挥手释放连接。",
          tokenCount: 30,
          contentHash: "h1",
        },
        {
          id: "ch_tcp_2",
          ordinal: 1,
          pageStart: 2,
          pageEnd: 2,
          sectionPath: "拥塞控制",
          text: "慢启动、拥塞避免、快重传与快恢复共同组成 TCP 拥塞控制。",
          tokenCount: 30,
          contentHash: "h2",
        },
      ],
    });
    updateDocumentStatus(db, doc.id, "ready");
    replaceDocumentSummaries(db, {
      documentId: doc.id,
      courseId: course.id,
      version: 1,
      nodes: [
        {
          id: "sum_doc",
          level: "document",
          ordinal: 0,
          title: "整章概览",
          pageStart: 1,
          pageEnd: 2,
          text: "本章讲授传输层核心机制。",
          citations: [],
          chunkIds: ["ch_tcp_1", "ch_tcp_2"],
        },
        {
          id: "sum_sec_1",
          level: "section",
          ordinal: 1,
          title: "TCP 连接建立与释放",
          pageStart: 1,
          pageEnd: 1,
          text: "涵盖三次握手与四次挥手状态机。",
          citations: [],
          chunkIds: ["ch_tcp_1"],
        },
        {
          id: "sum_sec_2",
          level: "section",
          ordinal: 2,
          title: "TCP 拥塞控制",
          pageStart: 2,
          pageEnd: 2,
          text: "慢启动与 AIMD 拥塞避免。",
          citations: [],
          chunkIds: ["ch_tcp_2"],
        },
      ],
    });

    let capturedPrompt = "";
    const fastChat = makeStubChat(async (req) => {
      capturedPrompt = req.messages.map((m) => m.content).join("\n");
      return {
        content: JSON.stringify({
          concepts: [
            {
              title: "TCP 三次握手",
              description: "SYN / SYN-ACK / ACK 建立全双工连接与初始序列号同步",
              chunkIds: ["ch_tcp_1", "ch_hallucinated_999"],
              prerequisites: ["传输层端口"],
              sourceSummaryId: "sum_sec_1",
            },
            {
              title: "慢启动与拥塞避免",
              description: "cwnd 指数增长到 ssthresh 后转为线性增长",
              chunkIds: ["ch_tcp_2"],
              prerequisites: ["TCP 三次握手"],
              sourceSummaryId: "sum_sec_2",
            },
          ],
        }),
      };
    });

    const result = await extractConceptsForCourse({
      db,
      courseId: course.id,
      fastChat,
    });

    // 确认模型输入来自 W1 section 节点
    expect(capturedPrompt).toContain("sum_sec_1");
    expect(capturedPrompt).toContain("TCP 连接建立与释放");
    expect(result.extracted).toBe(2);
    expect(result.created).toBe(2);
    expect(result.updated).toBe(0);

    const handshake = result.concepts.find((c) => c.title === "TCP 三次握手");
    expect(handshake).toBeDefined();
    // 伪造 chunkId 已被严格白名单过滤
    expect(handshake!.chunkIds).toEqual(["ch_tcp_1"]);
    expect(handshake!.sourceSummaryId).toBe("sum_sec_1");
    expect(handshake!.prerequisites).toEqual(["传输层端口"]);
  });

  it("无 W1 摘要时从 Markdown # 标题或无标题 PDF 大纲自动抽取，并支持 fastChat 坏 JSON 规则兜底", async () => {
    const { db } = createTempDatabase();
    const course = createCourse(db, { name: "数据库与操作系统" });

    // 文档 1：Markdown 带 # 标题（无 W1 摘要）
    const mdDoc = createDocument(db, {
      courseId: course.id,
      title: "Redis 笔记",
      kind: "markdown",
      sourcePath: "redis.md",
    });
    replaceVersion(db, {
      documentId: mdDoc.id,
      courseId: course.id,
      version: 1,
      chunks: [
        {
          id: "ch_md_1",
          ordinal: 0,
          pageStart: 1,
          pageEnd: 1,
          text: "## 缓存穿透与布隆过滤器\n查询不存在的数据导致请求打到数据库。\n\n## 持久化 RDB 与 AOF\nRDB 是全量快照，AOF 追加写命令日志。",
          tokenCount: 50,
          contentHash: "m1",
        },
      ],
    });
    updateDocumentStatus(db, mdDoc.id, "ready");

    // 文档 2：无标题无书签 PDF（走 buildOutlineHits 兜底）
    const pdfDoc = createDocument(db, {
      courseId: course.id,
      title: "虚拟内存讲义",
      kind: "pdf",
      sourcePath: "vm.pdf",
    });
    replaceVersion(db, {
      documentId: pdfDoc.id,
      courseId: course.id,
      version: 1,
      chunks: [
        {
          id: "ch_vm_1",
          ordinal: 0,
          pageStart: 1,
          pageEnd: 1,
          text: "分页与页表映射机制\n逻辑地址拆分为页号和页内偏移。",
          tokenCount: 30,
          contentHash: "v1",
        },
        {
          id: "ch_vm_2",
          ordinal: 1,
          pageStart: 2,
          pageEnd: 2,
          text: "TLB 快表与缺页中断处理\n利用局部性原理缓存热页表项。",
          tokenCount: 30,
          contentHash: "v2",
        },
      ],
    });
    updateDocumentStatus(db, pdfDoc.id, "ready");

    const brokenChat = makeStubChat(async () => ({
      content: "抱歉，这不是合法 JSON {{{",
    }));

    const result = await extractConceptsForCourse({
      db,
      courseId: course.id,
      fastChat: brokenChat,
    });

    expect(result.extracted).toBe(4);
    expect(result.created).toBe(4);
    const titles = result.concepts.map((c) => c.title);
    expect(titles).toContain("缓存穿透与布隆过滤器");
    expect(titles).toContain("持久化 RDB 与 AOF");
    expect(titles).toContain("分页与页表映射机制");
    expect(titles).toContain("TLB 快表与缺页中断处理");

    const bloom = result.concepts.find((c) => c.title === "缓存穿透与布隆过滤器")!;
    expect(bloom.chunkIds).toEqual(["ch_md_1"]);
    const tlb = result.concepts.find((c) => c.title === "TLB 快表与缺页中断处理")!;
    expect(tlb.chunkIds).toEqual(["ch_vm_2"]);
  });

  it("重复抽取幂等更新元信息，绝不覆盖已有掌握等级与 FSRS-6 参数", async () => {
    const { db } = createTempDatabase();
    const course = createCourse(db, { name: "算法导论" });
    const doc = createDocument(db, {
      courseId: course.id,
      title: "动态规划",
      kind: "markdown",
      sourcePath: "dp.md",
    });
    replaceVersion(db, {
      documentId: doc.id,
      courseId: course.id,
      version: 1,
      chunks: [
        {
          id: "ch_dp_1",
          ordinal: 0,
          pageStart: 1,
          pageEnd: 1,
          text: "## 最优子结构\n原问题的最优解包含子问题的最优解。",
          tokenCount: 25,
          contentHash: "d1",
        },
      ],
    });
    updateDocumentStatus(db, doc.id, "ready");

    const first = await extractConceptsForCourse({
      db,
      courseId: course.id,
      fastChat: null,
    });
    expect(first.created).toBe(1);
    expect(first.updated).toBe(0);
    const conceptId = first.concepts[0]!.id;

    // 模拟该概念已掌握且拥有 FSRS 稳定性
    updateConceptFsrsAndMastery(db, {
      conceptId,
      masteryLevel: "mastered",
      fsrs: {
        ...createInitialFsrsState(),
        state: 2,
        due: "2026-04-01T00:00:00.000Z",
        stability: 12.5,
        difficulty: 3.4,
        scheduledDays: 12,
        reps: 3,
        lapses: 0,
        lastReview: "2026-03-20T00:00:00.000Z",
      },
      lastEvidenceTier: "verified_pass",
      lastEvidenceAt: "2026-03-20T00:00:00.000Z",
    });

    // 第二次重复抽取（含更新后的描述）
    const secondChat = makeStubChat(async () => ({
      content: JSON.stringify({
        concepts: [
          {
            title: "最优子结构",
            description: "更新后的精确定义：子问题独立且最优解可组合",
            chunkIds: ["ch_dp_1"],
          },
        ],
      }),
    }));
    const second = await extractConceptsForCourse({
      db,
      courseId: course.id,
      fastChat: secondChat,
    });

    expect(second.created).toBe(0);
    expect(second.updated).toBe(1);
    const refreshed = second.concepts[0]!;
    expect(refreshed.id).toBe(conceptId);
    expect(refreshed.description).toBe("更新后的精确定义：子问题独立且最优解可组合");
    // 原有掌握度与 FSRS 参数纹丝不动
    expect(refreshed.masteryLevel).toBe("mastered");
    expect(refreshed.fsrs.stability).toBe(12.5);
    expect(refreshed.fsrs.difficulty).toBe(3.4);
    expect(refreshed.fsrs.reps).toBe(3);
    expect(refreshed.fsrs.due).toBe("2026-04-01T00:00:00.000Z");
    expect(refreshed.lastEvidenceTier).toBe("verified_pass");
  });
});
