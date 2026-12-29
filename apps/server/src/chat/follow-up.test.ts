import { describe, expect, it } from "vitest";

import type { Citation } from "@study-agent/shared";

import { MockLlmClient } from "../llm/mocks.js";
import type { EvidenceChunk } from "../retrieval/citation.js";
import {
  buildStoredEvidenceIds,
  condenseFollowUpQuery,
  hashQueryText,
  needsFollowUpCondense,
} from "./follow-up.js";

function makeCitation(chunkId: string): Citation {
  return {
    chunkId,
    documentId: "doc_1",
    courseId: "course_1",
    documentTitle: "第一讲",
    pageStart: 1,
    pageEnd: 1,
    quote: "摘句",
  };
}

function makeEvidence(chunkId: string): EvidenceChunk {
  return {
    chunkId,
    documentId: "doc_1",
    courseId: "course_1",
    documentTitle: "第一讲",
    pageStart: 1,
    pageEnd: 1,
    text: "原文内容",
  };
}

describe("follow-up helpers（ADR-018）", () => {
  it("buildStoredEvidenceIds 引用优先、去重并限制上限 60", () => {
    const citations = [makeCitation("ch_cited_1"), makeCitation("ch_cited_2"), makeCitation("ch_cited_1")];
    const pool = Array.from({ length: 70 }, (_, idx) => makeEvidence(`ch_${idx}`));
    pool.push(makeEvidence("ch_cited_2"));

    const ids = buildStoredEvidenceIds(citations, pool);
    expect(ids).toHaveLength(60);
    expect(ids[0]).toBe("ch_cited_1");
    expect(ids[1]).toBe("ch_cited_2");
    expect(new Set(ids).size).toBe(60);
  });

  it("needsFollowUpCondense 识别中英文指代词与短追问（≤15字），不误触发长独立问题", () => {
    expect(needsFollowUpCondense("那 B+ 树和它比呢？")).toBe(true);
    expect(needsFollowUpCondense("这个算法的时间复杂度是多少？")).toBe(true);
    expect(needsFollowUpCondense("How does it handle packet loss in detail over wireless links?")).toBe(true);
    expect(needsFollowUpCondense("时间复杂度是多少？")).toBe(true);
    expect(needsFollowUpCondense("请详细对比梯度下降和牛顿法在凸优化问题中的收敛速度与计算开销")).toBe(false);
  });

  it("condenseFollowUpQuery 支持 rule / off / llm 模式及 llm 失败回退 rule", async () => {
    const history = [
      { role: "user", content: "什么是写时复制（COW）？" },
      { role: "assistant", content: "写时复制通过分配新块并原子切换根指针保证一致性。" },
    ];

    const ruled = await condenseFollowUpQuery({
      message: "它和日志文件系统比有什么优缺点？",
      history,
      mode: "rule",
    });
    expect(ruled.condensed).toBe(true);
    expect(ruled.query).toBe("它和日志文件系统比有什么优缺点？（什么是写时复制（COW）？）");
    expect(ruled.queryHash).toBe(hashQueryText(ruled.query));

    const off = await condenseFollowUpQuery({
      message: "它和日志文件系统比有什么优缺点？",
      history,
      mode: "off",
    });
    expect(off.condensed).toBe(false);
    expect(off.query).toBe("它和日志文件系统比有什么优缺点？");

    const llmOk = await condenseFollowUpQuery({
      message: "它和日志文件系统比有什么优缺点？",
      history,
      mode: "llm",
      chatClient: new MockLlmClient({
        answers: ["写时复制（COW）与日志文件系统相比有什么优缺点？"],
      }),
    });
    expect(llmOk.condensed).toBe(true);
    expect(llmOk.query).toBe("写时复制（COW）与日志文件系统相比有什么优缺点？");
    expect(llmOk.fallbackToRule).toBeUndefined();

    const failingClient = new MockLlmClient({ error: new Error("network timeout") });
    const llmFallback = await condenseFollowUpQuery({
      message: "它和日志文件系统比有什么优缺点？",
      history,
      mode: "llm",
      chatClient: failingClient,
    });
    expect(llmFallback.condensed).toBe(true);
    expect(llmFallback.fallbackToRule).toBe(true);
    expect(llmFallback.query).toBe(ruled.query);
  });

  it("结构化回指（第 X 部分/点/节）：从上一轮 assistant 提取小节标题、英文术语与目标文档（I-25 / ADR-024）", async () => {
    const longOutline = [
      "《02_Storage_Engine.pdf》共包含以下五个部分：",
      "",
      "### 一、页布局与槽位目录（Slotted Page Layout）",
      "介绍固定长度页头与变长元组槽位数组（tuple slots）以及空闲空间管理。",
      "",
      "### 二、缓冲池管理（Buffer Pool Management）",
      "讲解 LRU-K 替换策略、Pin Count 与脏页刷盘（Dirty Page Flush）。",
      "",
      "### 三、预写日志（Write-Ahead Logging）",
      "保证原子性与持久性的 WAL 原则。",
      "",
      "### 四、LSM-Tree 与写放大（Compaction）",
      "通过 MemTable 与 SSTable 合并降低随机写。",
      "",
      "### 五、崩溃恢复（ARIES Recovery）",
      "Analysis、Redo 与 Undo 三阶段恢复流程。",
    ].join("\n");

    const history = [
      { role: "user", content: "02讲都讲了哪些内容" },
      { role: "assistant", content: longOutline },
    ];
    const docs = [
      { documentId: "doc_01", title: "01_Introduction.pdf" },
      { documentId: "doc_02", title: "02_Storage_Engine.pdf" },
    ];

    // 即使超过 15 字且无“它/这个”，结构化回指也应触发补全
    expect(needsFollowUpCondense("请结合课件详细展开讲解一下第一部分的核心设计")).toBe(true);

    const res1 = await condenseFollowUpQuery({
      message: "展开讲解一下第一部分",
      history,
      mode: "rule",
      documents: docs,
    });
    expect(res1.condensed).toBe(true);
    expect(res1.matchedSectionTitle).toContain("页布局与槽位目录");
    expect(res1.query).toContain("Slotted Page Layout");
    expect(res1.query).toContain("02_Storage_Engine.pdf");
    expect(res1.targetDocumentIds).toEqual(["doc_02"]);

    // 能够定位长概览后半部分的第五部分 / 最后一部分
    const res5 = await condenseFollowUpQuery({
      message: "展开讲讲最后一部分",
      history,
      mode: "rule",
      documents: docs,
    });
    expect(res5.matchedSectionTitle).toContain("崩溃恢复");
    expect(res5.query).toContain("ARIES Recovery");

    // llm 模式应传入完整标题骨架（包含 300 字之后的第四、五部分），而非硬截断 300 字
    const mockChat = new MockLlmClient({
      answers: ["02_Storage_Engine.pdf 第五部分 ARIES Recovery 崩溃恢复流程"],
    });
    const resLlm = await condenseFollowUpQuery({
      message: "详细说说第五部分",
      history,
      mode: "llm",
      chatClient: mockChat,
      documents: docs,
    });
    expect(resLlm.condensed).toBe(true);
    const llmPrompt = mockChat.calls[0]?.messages.map((m) => m.content).join("\n") ?? "";
    expect(llmPrompt).toContain("ARIES Recovery");
    expect(llmPrompt).toContain("LSM-Tree");
  });
});
