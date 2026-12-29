import { describe, expect, it } from "vitest";

import type { ChunkHit } from "@study-agent/shared";

import {
  CITATION_COVERAGE_THRESHOLD,
  NOT_FOUND_NOTICE,
  REFUSAL_COPY,
  TRUNCATED_COPY,
  computeUncitedSegmentRatio,
  findQuote,
  normalizeCitationText,
  validateAnswer,
} from "./citation.js";
import { parseCitationsWithOffsets } from "../chat/citation-parser.js";

const hit: ChunkHit = {
  chunkId: "ch_1",
  documentId: "doc_1",
  courseId: "course_1",
  documentTitle: "第一讲",
  pageStart: 2,
  pageEnd: 2,
  text: "梯度下降沿着负梯度方向更新参数。学习率决定每一步的步长。",
  score: 1,
  matchedBy: "rrf",
};

describe("citation normalization", () => {
  it("全角/半角、空白、标点差异不影响匹配", () => {
    expect(normalizeCitationText("梯度　下降，沿着 负梯度！")).toBe(
      normalizeCitationText("梯度下降沿着负梯度"),
    );
    expect(findQuote(hit.text, "梯度下降，沿着负梯度方向更新参数。")).toBe(true);
  });

  it("省略号摘句按覆盖率校验", () => {
    expect(findQuote(hit.text, "梯度下降……学习率决定每一步的步长")).toBe(true);
    expect(findQuote(hit.text, "梯度下降……完全不存在的内容")).toBe(false);
  });

  it("短摘句必须完整出现在原文中", () => {
    expect(findQuote(hit.text, "学习率")).toBe(true);
    expect(findQuote(hit.text, "学习")).toBe(true);
    expect(findQuote(hit.text, "率学")).toBe(false);
  });
});

describe("validateAnswer（strict 回归）", () => {
  it("有效引用派生 grounded 并保留页码与摘句", () => {
    const result = validateAnswer(
      {
        answer: "梯度下降沿负梯度方向更新参数。",
        citations: [{ chunkId: "ch_1", quote: "沿着负梯度方向更新参数" }],
      },
      [hit],
      { groundingPolicy: "strict" },
    );
    expect(result.refused).toBe(false);
    expect(result.grounding).toBe("grounded");
    expect(result.citations).toHaveLength(1);
    expect(result.citations[0]?.pageStart).toBe(2);
    expect(result.citations[0]?.documentTitle).toBe("第一讲");
  });

  it("伪造 chunkId 被丢弃并拒答", () => {
    const result = validateAnswer(
      {
        answer: "梯度下降是优化算法。",
        citations: [{ chunkId: "ch_forged", quote: "梯度下降" }],
      },
      [hit],
      { groundingPolicy: "strict" },
    );
    expect(result.refused).toBe(true);
    expect(result.answer).toBe(REFUSAL_COPY);
    expect(result.citations).toEqual([]);
    expect(result.grounding).toBe("insufficient");
    expect(result.rejectedCitations[0]?.chunkId).toBe("ch_forged");
  });

  it("摘句不在原文中时丢弃引用并标记 partial", () => {
    const result = validateAnswer(
      {
        answer: "梯度下降沿着负梯度方向更新参数。",
        citations: [
          { chunkId: "ch_1", quote: "沿着负梯度方向更新参数" },
          { chunkId: "ch_1", quote: "这是模型编造的摘句" },
        ],
      },
      [hit],
      { groundingPolicy: "strict" },
    );
    expect(result.refused).toBe(false);
    expect(result.grounding).toBe("partial");
    expect(result.citations).toHaveLength(1);
    expect(result.rejectedCitations).toHaveLength(1);
  });

  it("模型自报 grounding 不被信任", () => {
    const result = validateAnswer(
      { answer: "事实性结论。", citations: [], grounding: "grounded" },
      [hit],
      { groundingPolicy: "strict" },
    );
    expect(result.grounding).toBe("insufficient");
    expect(result.refused).toBe(true);
  });

  it("澄清问题与寒暄不强制拒答", () => {
    const clarifying = validateAnswer(
      { answer: "你是指监督学习还是无监督学习？", citations: [] },
      [hit],
      { groundingPolicy: "strict" },
    );
    expect(clarifying.refused).toBe(false);
    expect(clarifying.grounding).toBe("insufficient");

    const greeting = validateAnswer(
      { answer: "你好，我是课程学习助手。", citations: [] },
      [hit],
      { groundingPolicy: "strict" },
    );
    expect(greeting.refused).toBe(false);
  });

  it("寒暄前缀不能掩盖无引用的事实性回答", () => {
    const result = validateAnswer(
      {
        answer: "好的，梯度下降是一种优化算法，它沿着负梯度方向更新参数。",
        citations: [],
      },
      [hit],
      { groundingPolicy: "strict" },
    );
    expect(result.refused).toBe(true);
    expect(result.answer).toBe(REFUSAL_COPY);
  });

  it("空正文即使带引用也拒答且不保留引用", () => {
    const result = validateAnswer(
      {
        answer: "   ",
        citations: [{ chunkId: "ch_1", quote: "梯度下降" }],
      },
      [hit],
      { groundingPolicy: "strict" },
    );
    expect(result.refused).toBe(true);
    expect(result.citations).toEqual([]);
    expect(result.grounding).toBe("insufficient");
    expect(result.answer).toBe(REFUSAL_COPY);
  });

  it("重复引用去重", () => {
    const result = validateAnswer(
      {
        answer: "梯度下降沿着负梯度方向更新参数。",
        citations: [
          { chunkId: "ch_1", quote: "沿着负梯度方向更新参数" },
          { chunkId: "ch_1", quote: "沿着负梯度方向更新参数。" },
        ],
      },
      [hit],
      { groundingPolicy: "strict" },
    );
    expect(result.citations).toHaveLength(1);
  });

  it("覆盖率阈值是 0.8", () => {
    expect(CITATION_COVERAGE_THRESHOLD).toBe(0.8);
  });

  it("同一 chunkId 的多份证据文本都能用于校验（outline 档）", () => {
    // outline 会把一个 chunk 按章节切成多条，chunkId 相同但 text 不同。
    const second: ChunkHit = {
      ...hit,
      sectionPath: "第一讲 监督学习",
      text: "监督学习使用带标签的训练数据。",
      matchedBy: "outline",
    };
    const result = validateAnswer(
      {
        answer: "第一讲讲监督学习。",
        citations: [{ chunkId: "ch_1", quote: "监督学习使用带标签的训练数据" }],
      },
      [second, hit],
      { groundingPolicy: "strict" },
    );
    expect(result.refused).toBe(false);
    expect(result.citations).toHaveLength(1);
    expect(result.citations[0]?.quote).toBe("监督学习使用带标签的训练数据");
  });

  it("输出截断发生在第一条引用之前时，使用 TRUNCATED_COPY 且不触发拒答（ADR-016）", () => {
    const beforeFirstCitation = validateAnswer(
      {
        answer: "第一节 概述\n本讲首先回顾存储系统的基本层次与",
        citations: [],
      },
      [hit],
      { groundingPolicy: "strict", truncated: true },
    );
    expect(beforeFirstCitation.refused).toBe(false);
    expect(beforeFirstCitation.answer).toBe(TRUNCATED_COPY);
    expect(beforeFirstCitation.answer).not.toBe(REFUSAL_COPY);
    expect(beforeFirstCitation.grounding).toBe("insufficient");
    expect(beforeFirstCitation.citations).toEqual([]);

    const emptyAfterReasoning = validateAnswer(
      { answer: "   ", citations: [] },
      [hit],
      { groundingPolicy: "strict", truncated: true },
    );
    expect(emptyAfterReasoning.refused).toBe(false);
    expect(emptyAfterReasoning.answer).toBe(TRUNCATED_COPY);
    expect(emptyAfterReasoning.answer).not.toBe(REFUSAL_COPY);
  });

  it("输出截断且已有有效引用时，保留半截正文与有效引用，grounding 至多为 partial（ADR-016）", () => {
    const result = validateAnswer(
      {
        answer: "梯度下降沿负梯度方向更新参数。接下来第三节介绍",
        citations: [{ chunkId: "ch_1", quote: "沿着负梯度方向更新参数" }],
      },
      [hit],
      { groundingPolicy: "strict", truncated: true },
    );
    expect(result.refused).toBe(false);
    expect(result.answer).toBe("梯度下降沿负梯度方向更新参数。接下来第三节介绍");
    expect(result.grounding).toBe("partial");
    expect(result.citations).toHaveLength(1);
  });
});

describe("validateAnswer（allow-supplement 与段落级 grounding，ADR-015 / ADR-016）", () => {
  it("无有效引用时确定性插入 NOT_FOUND_NOTICE、保留正文、平移偏移量且 notFound=true", () => {
    const rawText = "这是关于量子计算退相干的课件外通用背景解释。\n\n下面介绍常见抑制方法与直观理解。";
    const result = validateAnswer(
      { answer: rawText, citations: [] },
      [hit],
      { groundingPolicy: "allow-supplement" },
    );

    expect(result.refused).toBe(false);
    expect(result.notFound).toBe(true);
    expect(result.grounding).toBe("insufficient");
    expect(result.answer.startsWith(`${NOT_FOUND_NOTICE}\n\n`)).toBe(true);
    expect(result.answer).toContain(rawText);

    // 段落偏移平移后精确对齐最终正文
    expect(result.segments).toHaveLength(3);
    expect(result.segments[0]?.status).toBe("structural");
    expect(result.answer.slice(result.segments[0]!.start, result.segments[0]!.end)).toBe(
      NOT_FOUND_NOTICE,
    );
    expect(result.segments[1]?.status).toBe("uncited");
    expect(result.answer.slice(result.segments[1]!.start, result.segments[1]!.end)).toBe(
      "这是关于量子计算退相干的课件外通用背景解释。",
    );
    expect(result.segments[2]?.status).toBe("uncited");
    expect(result.answer.slice(result.segments[2]!.start, result.segments[2]!.end)).toBe(
      "下面介绍常见抑制方法与直观理解。",
    );
  });

  it("部分段落有引用 → partial，每段状态正确；标题、短句为 structural，围栏代码块整体为一段", () => {
    const raw = [
      "## 核心原理",
      "",
      "梯度下降沿着负梯度方向更新参数，学习率控制步长。[[cite:ch_1|沿着负梯度方向更新参数]]",
      "",
      "举个例子：",
      "",
      "## 课件外补充",
      "",
      "在工程实践中还常配合动量项与余弦退火来加速收敛并减少震荡。",
      "",
      "```python",
      "def step(w, grad, lr):",
      "",
      "    return w - lr * grad",
      "```",
    ].join("\n");
    const parsed = parseCitationsWithOffsets(raw);
    const result = validateAnswer(
      { answer: parsed.text, citations: parsed.citations },
      [hit],
      { groundingPolicy: "allow-supplement", minSegmentChars: 12 },
    );

    expect(result.refused).toBe(false);
    expect(result.notFound).toBe(false);
    expect(result.grounding).toBe("partial");
    expect(result.segments.map((seg) => seg.status)).toEqual([
      "structural", // ## 核心原理
      "cited", // 梯度下降...
      "structural", // 举个例子：（5 字 < 12）
      "structural", // ## 课件外补充
      "uncited", // 在工程实践中...
      "uncited", // 围栏代码块（内部有空行但整体为一段）
    ]);
    expect(result.segments[1]?.chunkIds).toEqual(["ch_1"]);
    const codeSlice = result.answer.slice(result.segments[5]!.start, result.segments[5]!.end);
    expect(codeSlice).toContain("def step");
    expect(codeSlice).toContain("return w - lr * grad");
    expect(computeUncitedSegmentRatio(result.segments)).toBeCloseTo(2 / 3);
  });

  it("伪造 chunkId 与摘句不符在 allow-supplement 下仍被丢弃，且该段降为 uncited", () => {
    const raw = [
      "第一段有真实课件依据。[[cite:ch_1|学习率决定每一步的步长]]",
      "",
      "第二段试图伪造引用来源和不存在的摘句。[[cite:ch_forged|伪造摘句]][[cite:ch_1|根本不在原文里]]",
    ].join("\n");
    const parsed = parseCitationsWithOffsets(raw);
    const result = validateAnswer(
      { answer: parsed.text, citations: parsed.citations },
      [hit],
      { groundingPolicy: "allow-supplement" },
    );

    expect(result.refused).toBe(false);
    expect(result.notFound).toBe(false);
    expect(result.citations).toHaveLength(1);
    expect(result.rejectedCitations).toHaveLength(2);
    expect(result.grounding).toBe("partial");
    expect(result.segments.map((seg) => seg.status)).toEqual(["cited", "uncited"]);
  });

  it("截断 + allow-supplement：不插入未找到声明，保留半截正文，grounding 至多 partial（ADR-016 第 4 条）", () => {
    // 首引前截断：不插 NOT_FOUND_NOTICE、不替换正文
    const beforeCitation = validateAnswer(
      { answer: "第一节 概述\n\n本讲首先介绍梯度下降的背景与收敛条件，具体推导如下", citations: [] },
      [hit],
      { groundingPolicy: "allow-supplement", truncated: true },
    );
    expect(beforeCitation.refused).toBe(false);
    expect(beforeCitation.notFound).toBe(false);
    expect(beforeCitation.answer).not.toContain(NOT_FOUND_NOTICE);
    expect(beforeCitation.answer).toContain("本讲首先介绍梯度下降的背景");
    expect(beforeCitation.grounding).toBe("insufficient");

    // 已有引用后截断：即使全部非结构段都有引用，grounding 至多 partial
    const afterCitationRaw = "梯度下降沿着负梯度方向更新参数。[[cite:ch_1|沿着负梯度方向更新参数]]";
    const parsed = parseCitationsWithOffsets(afterCitationRaw);
    const afterCitation = validateAnswer(
      { answer: parsed.text, citations: parsed.citations },
      [hit],
      { groundingPolicy: "allow-supplement", truncated: true },
    );
    expect(afterCitation.notFound).toBe(false);
    expect(afterCitation.grounding).toBe("partial");
  });

  it("引用校验透传课堂实录双源溯源元数据（ADR-021）", () => {
    const transcriptHit = {
      chunkId: "ch_tr_1",
      documentId: "doc_tr_1",
      courseId: "c1",
      documentTitle: "第一讲课堂实录",
      pageStart: 4,
      pageEnd: 4,
      text: "老师特别强调：学习率过大时梯度下降会在谷底来回震荡甚至发散。",
      score: 0.85,
      matchedBy: "rrf" as const,
      sourceKind: "transcript" as const,
      alignedDocumentId: "doc_pdf_1",
      alignedDocumentTitle: "01_梯度下降.pdf",
      timeStartSec: 75,
      timeEndSec: 120,
    };

    const result = validateAnswer(
      {
        answer: "学习率过大时梯度下降容易震荡发散。",
        citations: [{ chunkId: "ch_tr_1", quote: "学习率过大时梯度下降会在谷底来回震荡甚至发散" }],
      },
      [transcriptHit],
    );

    expect(result.grounding).toBe("grounded");
    expect(result.citations).toEqual([
      {
        chunkId: "ch_tr_1",
        documentId: "doc_tr_1",
        courseId: "c1",
        documentTitle: "第一讲课堂实录",
        pageStart: 4,
        pageEnd: 4,
        quote: "学习率过大时梯度下降会在谷底来回震荡甚至发散",
        sourceKind: "transcript",
        alignedDocumentId: "doc_pdf_1",
        alignedDocumentTitle: "01_梯度下降.pdf",
        timeStartSec: 75,
        timeEndSec: 120,
      },
    ]);
  });

  it("同池相邻块校准：模型误标紧邻 chunkId 时在本轮 turnHits 内校准归属块与页码，伪造 chunkId 仍 100% 拦截（I-37 / ADR-024）", () => {
    const ch12: ChunkHit = {
      ...hit,
      chunkId: "doc_1_v1_012",
      pageStart: 5,
      pageEnd: 5,
      text: "缓冲池采用固定大小页框缓存热点磁盘页。",
    };
    const ch13: ChunkHit = {
      ...hit,
      chunkId: "doc_1_v1_013",
      pageStart: 5,
      pageEnd: 6,
      text: "当缓冲池已满时，LRU-K 替换策略优先淘汰最近第 K 次访问最久远的未固定页。",
    };

    // 模型把 ch13 的原文错标成同页相邻块 ch12 → 在 turnHits 内自动校准为 ch13 并修正页码
    const calibrated = validateAnswer(
      {
        answer: "缓冲池满时按 LRU-K 策略淘汰未固定页。",
        citations: [
          {
            chunkId: "doc_1_v1_012",
            quote: "LRU-K 替换策略优先淘汰最近第 K 次访问最久远的未固定页",
          },
        ],
      },
      [ch12, ch13],
    );
    expect(calibrated.grounding).toBe("grounded");
    expect(calibrated.rejectedCitations).toEqual([]);
    expect(calibrated.citations).toHaveLength(1);
    expect(calibrated.citations[0]?.chunkId).toBe("doc_1_v1_013");
    expect(calibrated.citations[0]?.pageEnd).toBe(6);

    // 伪造不在 turnHits 中的 chunkId，即使摘句在原文里，也必须 100% 拦截
    const forged = validateAnswer(
      {
        answer: "缓冲池满时按 LRU-K 策略淘汰未固定页。",
        citations: [
          {
            chunkId: "doc_1_v1_999",
            quote: "LRU-K 替换策略优先淘汰最近第 K 次访问最久远的未固定页",
          },
        ],
      },
      [ch12, ch13],
      { groundingPolicy: "strict" },
    );
    expect(forged.refused).toBe(true);
    expect(forged.citations).toEqual([]);
    expect(forged.rejectedCitations[0]?.chunkId).toBe("doc_1_v1_999");
  });

  it("多行分点澄清确认反问不插入 NOT_FOUND_NOTICE，长篇无引用事实解释仍正常插入（I-32 / ADR-024）", () => {
    const clarifyingReply = [
      "请问你希望我继续讲解哪一份课件的「第二部分」？当前课程中有以下三份资料都包含第二部分内容：",
      "1. 《01_导论与系统架构.pdf》的第二部分：数据库系统架构演进、数据独立性与核心设计目标",
      "2. 《02_存储引擎与页布局.pdf》的第二部分：缓冲池管理、页框固定计数与 LRU-K 替换策略",
      "3. 《03_索引结构与查询执行.pdf》的第二部分：B+Tree 节点分裂合并与范围扫描优化",
      "请告诉我你想优先展开哪一份文档，我马上为你结合对应页码详细讲解。",
    ].join("\n");
    expect(clarifyingReply.length).toBeGreaterThan(160);

    const clarified = validateAnswer(
      { answer: clarifyingReply, citations: [] },
      [hit],
      { groundingPolicy: "allow-supplement" },
    );
    expect(clarified.notFound).toBe(false);
    expect(clarified.answer).not.toContain(NOT_FOUND_NOTICE);

    // 反例：长篇无引用的课件外事实解释（即使末尾带一句礼貌反问）仍必须插入 NOT_FOUND_NOTICE
    const longFactualUncited = [
      "量子计算中的退相干是指量子系统与外部环境发生不可控纠缠后导致相位信息迅速流失的物理过程，这是当前大规模容错量子计算机实现的主要工程瓶颈之一。",
      "",
      "为了抑制退相干，工程界通常采用表面码量子纠错、超导低温屏蔽以及动态解耦脉冲序列等多种物理与编码手段来延长相干时间。",
    ].join("\n");
    const factual = validateAnswer(
      { answer: longFactualUncited, citations: [] },
      [hit],
      { groundingPolicy: "allow-supplement" },
    );
    expect(factual.notFound).toBe(true);
    expect(factual.answer.startsWith(`${NOT_FOUND_NOTICE}\n\n`)).toBe(true);
  });

  it("validateAnswer 为通过校验的引用保留权威正文 offsets，同引用多处出现时去重并升序合并（ADR-026）", () => {
    const raw = [
      "梯度下降沿着负梯度方向更新参数。[[cite:ch_1|沿着负梯度方向更新参数]]",
      "",
      "步长由学习率控制，[[cite:ch_1|学习率决定每一步的步长]] 并且再次强调沿负梯度更新。[[cite:ch_1|沿着负梯度方向更新参数]]",
    ].join("\n");
    const parsed = parseCitationsWithOffsets(raw);
    const result = validateAnswer(
      { answer: parsed.text, citations: parsed.citations },
      [hit],
      { groundingPolicy: "allow-supplement" },
    );

    expect(result.grounding).toBe("grounded");
    expect(result.citations).toHaveLength(2);

    const firstCite = result.citations[0]!;
    const secondCite = result.citations[1]!;
    expect(firstCite.quote).toBe("沿着负梯度方向更新参数");
    expect(firstCite.offsets).toHaveLength(2);
    expect(firstCite.offsets![0]).toBeLessThan(firstCite.offsets![1]!);
    expect(result.answer.slice(0, firstCite.offsets![0])).toBe("梯度下降沿着负梯度方向更新参数。");
    expect(firstCite.offsets![1]).toBe(result.answer.length);

    expect(secondCite.quote).toBe("学习率决定每一步的步长");
    expect(secondCite.offsets).toHaveLength(1);
    expect(result.answer.slice(0, secondCite.offsets![0]).endsWith("步长由学习率控制，")).toBe(
      true,
    );
  });

  it("同池相邻块校准时同步保留权威正文 offsets（ADR-024 + ADR-026）", () => {
    const ch12: ChunkHit = {
      ...hit,
      chunkId: "doc_1_v1_012",
      pageStart: 5,
      pageEnd: 5,
      text: "缓冲池采用固定大小页框缓存热点磁盘页。",
    };
    const ch13: ChunkHit = {
      ...hit,
      chunkId: "doc_1_v1_013",
      pageStart: 5,
      pageEnd: 6,
      text: "当缓冲池已满时，LRU-K 替换策略优先淘汰最近第 K 次访问最久远的未固定页。",
    };
    const raw = "缓冲池满时按 LRU-K 策略淘汰未固定页。[[cite:doc_1_v1_012|LRU-K 替换策略优先淘汰最近第 K 次访问最久远的未固定页]]";
    const parsed = parseCitationsWithOffsets(raw);
    const result = validateAnswer(
      { answer: parsed.text, citations: parsed.citations },
      [ch12, ch13],
    );

    expect(result.citations).toHaveLength(1);
    expect(result.citations[0]?.chunkId).toBe("doc_1_v1_013");
    expect(result.citations[0]?.offsets).toEqual([parsed.text.length]);
  });
});
