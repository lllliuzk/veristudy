import { describe, expect, it } from "vitest";

import { MockLlmClient } from "../llm/mocks.js";
import {
  alignTranscriptBlocksToPages,
  buildAlignmentBlocks,
  chunkTranscriptBlocks,
  parseTimestampToSec,
  parseTranscriptText,
  scoreTranscriptAgainstSlidePages,
  type SlidePageAnchor,
} from "./transcript.js";

const SAMPLE_SLIDES: SlidePageAnchor[] = [
  {
    page: 1,
    title: "线性回归与最小二乘法",
    text: "线性回归模型 y = wx + b，使用均方误差 MSE 与最小二乘法 OLS 求解闭式解。",
  },
  {
    page: 2,
    title: "梯度下降与学习率",
    text: "梯度下降 Gradient Descent 沿负梯度方向迭代更新参数 theta，学习率 learning rate 过大会震荡发散。",
  },
  {
    page: 3,
    text: "", // 故意留空的过渡页/纯封面页，应被 DP 平滑跳过
  },
  {
    page: 4,
    title: "L2 正则化与岭回归",
    text: "L2 正则化 Ridge Regression 在损失函数中加入权重平方惩罚项 lambda * ||w||^2 防止过拟合。",
  },
  {
    page: 5,
    title: "交叉验证与模型选择",
    text: "K-Fold 交叉验证 Cross Validation 将训练集划分为 K 份轮流做验证集，用于选择超参数。",
  },
  {
    page: 6,
    title: "逻辑回归与交叉熵损失",
    text: "逻辑回归 Logistic Regression 通过 Sigmoid 函数输出概率，采用二元交叉熵 Cross Entropy 损失。",
  },
];

describe("parseTranscriptText & buildAlignmentBlocks（ADR-021）", () => {
  it("解析时间戳辅助函数校验边界", () => {
    expect(parseTimestampToSec("00:00")).toBe(0);
    expect(parseTimestampToSec("12:34")).toBe(754);
    expect(parseTimestampToSec("01:02:03,456")).toBe(3723);
    expect(parseTimestampToSec("00:65")).toBeNull();
    expect(parseTimestampToSec("not-a-time")).toBeNull();
  });

  it("解析飞书妙记 / 通义听悟说话人时间戳格式并保留起止秒数", () => {
    const raw = [
      "说话人 1 00:00:10",
      "今天我们先回顾一下线性回归的最小二乘法闭式解。",
      "说话人 1 00:00:25",
      "接下来看梯度下降如何通过学习率更新参数。",
      "老师 01:05 重点记住学习率太大容易导致发散。",
    ].join("\n");

    const parsed = parseTranscriptText(raw);
    expect(parsed.hasTimestamps).toBe(true);
    expect(parsed.format).toBe("timestamped");
    expect(parsed.segments).toHaveLength(3);
    expect(parsed.segments[0]).toMatchObject({
      timeStartSec: 10,
      timeEndSec: 10,
      speaker: "说话人 1",
    });
    expect(parsed.segments[1]).toMatchObject({
      timeStartSec: 25,
      timeEndSec: 25,
    });
    expect(parsed.segments[2]).toMatchObject({
      timeStartSec: 65,
      timeEndSec: 65,
      speaker: "老师",
    });
  });

  it("解析方括号/圆括号时间戳格式", () => {
    const raw = [
      "[00:05] 大家看第一页的线性回归公式。",
      "(00:18) 下面介绍梯度下降的迭代步骤。",
      "[01:00] 最后来看交叉验证的做法。",
    ].join("\n");

    const parsed = parseTranscriptText(raw);
    expect(parsed.hasTimestamps).toBe(true);
    expect(parsed.segments.map((s) => s.timeStartSec)).toEqual([5, 18, 60]);
  });

  it("解析 SRT / VTT 字幕时间轴并清理标签与序号", () => {
    const srt = [
      "WEBVTT",
      "",
      "1",
      "00:00:05,000 --> 00:00:12,500",
      "<i>首先看线性回归</i>",
      "最小二乘法求解参数。",
      "",
      "2",
      "00:00:13,000 --> 00:00:21,000",
      "接着看梯度下降和学习率。",
    ].join("\n");

    const parsed = parseTranscriptText(srt);
    expect(parsed.hasTimestamps).toBe(true);
    expect(parsed.format).toBe("srt_vtt");
    expect(parsed.segments).toEqual([
      {
        index: 0,
        text: "首先看线性回归 最小二乘法求解参数。",
        timeStartSec: 5,
        timeEndSec: 12,
      },
      {
        index: 1,
        text: "接着看梯度下降和学习率。",
        timeStartSec: 13,
        timeEndSec: 21,
      },
    ]);
  });

  it("解析无时间戳纯文本并按空行与句界切分 150-350 字语段", () => {
    const longPara = Array.from(
      { length: 20 },
      (_, idx) => `第${idx + 1}句讲解梯度下降沿负梯度方向迭代更新模型参数的过程与收敛性质。`,
    ).join("");
    const raw = `${longPara}\n\n第二段介绍正则化如何抑制过拟合。`;

    const parsed = parseTranscriptText(raw);
    expect(parsed.hasTimestamps).toBe(false);
    expect(parsed.format).toBe("plain");
    expect(parsed.segments.length).toBeGreaterThanOrEqual(3);
    expect(parsed.segments.every((s) => s.timeStartSec === null && s.timeEndSec === null)).toBe(true);
    expect(parsed.segments.every((s) => s.text.length <= 360)).toBe(true);
  });

  it("buildAlignmentBlocks 按时间间隔 > 20s 或字符窗口聚合", () => {
    const parsed = parseTranscriptText(
      [
        "[00:00] 短句一讲线性回归。",
        "[00:05] 短句二继续讲最小二乘。",
        "[00:40] 停顿超过二十秒后进入梯度下降。",
      ].join("\n"),
    );
    const blocks = buildAlignmentBlocks(parsed.segments);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ timeStartSec: 0, timeEndSec: 5 });
    expect(blocks[1]).toMatchObject({ timeStartSec: 40, timeEndSec: 40 });
  });
});

describe("alignTranscriptBlocksToPages（单调 DP 边界测试）", () => {
  it("完整讲次单调推进、自动跳过空页、并保护开场点名/结尾作业闲聊不被强塞页码", async () => {
    const blocks = buildAlignmentBlocks([
      {
        index: 0,
        text: "同学们早上好，今天先点个名，请到教室前排坐，记得扫码签到不要代签。",
        timeStartSec: 0,
        timeEndSec: 30,
      },
      {
        index: 1,
        text: "我们正式开始第一部分：线性回归模型 y=wx+b，用均方误差 MSE 和最小二乘法 OLS 可以直接推出闭式解。",
        timeStartSec: 40,
        timeEndSec: 120,
      },
      {
        index: 2,
        text: "接下来讲梯度下降 Gradient Descent，沿着负梯度方向更新参数 theta，注意学习率 learning rate 不能太大，否则会震荡发散。",
        timeStartSec: 130,
        timeEndSec: 210,
      },
      {
        index: 3,
        text: "为了防止模型过拟合，我们在损失函数里加入 L2 正则化惩罚项 lambda ||w||^2，也就是岭回归 Ridge Regression。",
        timeStartSec: 220,
        timeEndSec: 300,
      },
      {
        index: 4,
        text: "超参数怎么选呢？常用 K-Fold 交叉验证 Cross Validation，把训练集分成 K 份轮流验证。",
        timeStartSec: 310,
        timeEndSec: 390,
      },
      {
        index: 5,
        text: "最后提醒一下，下周三晚上十一点前在教务系统提交第一次纸质报告，千万别迟交，下课吧。",
        timeStartSec: 400,
        timeEndSec: 440,
      },
    ], { minChars: 10, maxChars: 120, maxTimeGapSec: 5 });

    const summary = await alignTranscriptBlocksToPages(blocks, SAMPLE_SLIDES);
    expect(summary.totalBlocks).toBe(6);
    expect(summary.blocks[0]?.alignedPage).toBeNull();
    expect(summary.blocks[0]?.reason).toBe("unaligned");
    expect(summary.blocks[1]?.alignedPage).toBe(1);
    expect(summary.blocks[2]?.alignedPage).toBe(2);
    // 第 3 页为空页，DP 自动跳到第 4 页
    expect(summary.blocks[3]?.alignedPage).toBe(4);
    expect(summary.blocks[4]?.alignedPage).toBe(5);
    expect(summary.blocks[5]?.alignedPage).toBeNull();
    expect(summary.blocks[5]?.reason).toBe("unaligned");
    expect(summary.alignedBlocks).toBe(4);
    expect(summary.avgConfidence).toBeGreaterThan(0.12);
  });

  it("支持只录了半节课：从中间页（第 4 页）起步单调推进到第 6 页", async () => {
    const blocks = [
      {
        index: 0,
        text: "下半节课开始讲 L2 正则化 Ridge Regression，加入权重平方惩罚项防止过拟合。",
        timeStartSec: 0,
        timeEndSec: 60,
      },
      {
        index: 1,
        text: "接着看 K-Fold 交叉验证 Cross Validation 如何把训练集分成 K 份挑选超参数。",
        timeStartSec: 70,
        timeEndSec: 130,
      },
      {
        index: 2,
        text: "最后看逻辑回归 Logistic Regression，通过 Sigmoid 函数输出概率并用二元交叉熵 Cross Entropy 做损失。",
        timeStartSec: 140,
        timeEndSec: 210,
      },
    ];

    const summary = await alignTranscriptBlocksToPages(blocks, SAMPLE_SLIDES);
    expect(summary.blocks.map((b) => b.alignedPage)).toEqual([4, 5, 6]);
  });

  it("允许老师小幅回翻 1-2 页回顾公式，且显式口述页码有效加权", async () => {
    const blocks = [
      {
        index: 0,
        text: "先讲 L2 正则化 Ridge Regression 的权重平方惩罚项，避免过拟合。",
        timeStartSec: 0,
        timeEndSec: 60,
      },
      {
        index: 1,
        text: "我们回翻一下第2页，再强调一遍梯度下降 Gradient Descent 的学习率 learning rate 与震荡发散。",
        timeStartSec: 70,
        timeEndSec: 130,
      },
      {
        index: 2,
        text: "回到第4页，继续看岭回归 Ridge Regression 的惩罚系数 lambda。",
        timeStartSec: 140,
        timeEndSec: 200,
      },
    ];

    const summary = await alignTranscriptBlocksToPages(blocks, SAMPLE_SLIDES, {
      allowSmallBacktrackPages: 2,
    });
    expect(summary.blocks.map((b) => b.alignedPage)).toEqual([4, 2, 4]);
  });

  it("同页高置信段之间的单个过渡口语段通过夹心规则承接该页", async () => {
    const blocks = [
      {
        index: 0,
        text: "这一页讲逻辑回归 Logistic Regression 和 Sigmoid 函数输出分类概率。",
        timeStartSec: 10,
        timeEndSec: 40,
      },
      {
        index: 1,
        text: "大家稍微记一下笔记，我喝口水马上接着往下说。",
        timeStartSec: 41,
        timeEndSec: 55,
      },
      {
        index: 2,
        text: "刚才说的二元交叉熵 Cross Entropy 就是逻辑回归 Logistic Regression 对应的损失函数。",
        timeStartSec: 56,
        timeEndSec: 90,
      },
    ];

    const summary = await alignTranscriptBlocksToPages(blocks, SAMPLE_SLIDES);
    expect(summary.blocks.map((b) => b.alignedPage)).toEqual([6, 6, 6]);
    expect(summary.blocks[1]?.reason).toBe("sandwich");
  });

  it("可选 fastChat 消歧仅在开启时生效，失败时静默回退 DP 原结果", async () => {
    const similarSlides: SlidePageAnchor[] = [
      { page: 1, title: "缓存淘汰策略 LRU", text: "缓存淘汰算法比较：访问频率、局部性与链表结构。" },
      { page: 2, title: "缓存淘汰策略 LFU", text: "缓存淘汰算法比较：访问频率、局部性与最小堆结构。" },
    ];
    const blocks = [
      {
        index: 0,
        text: "刚才讲的缓存淘汰算法在访问频率与局部性上的权衡很关键，工程里常用最小堆维护计数。",
        timeStartSec: 0,
        timeEndSec: 30,
      },
    ];

    const okChat = new MockLlmClient({ answer: "2" });
    const withLlm = await alignTranscriptBlocksToPages(blocks, similarSlides, {
      llmDisambiguate: true,
      fastChat: okChat,
    });
    expect(withLlm.blocks[0]?.alignedPage).toBe(2);

    const brokenChat = new MockLlmClient({ error: new Error("upstream down") });
    const fallback = await alignTranscriptBlocksToPages(blocks, similarSlides, {
      llmDisambiguate: true,
      fastChat: brokenChat,
    });
    expect(fallback.blocks[0]?.alignedPage).not.toBeNull();
  });

  it("ADR-031 / I-46：拦截长间隔回退与高水位异常倒退，避免阶梯漂移", async () => {
    const slides: SlidePageAnchor[] = Array.from({ length: 12 }, (_, idx) => ({
      page: idx + 1,
      title: `Topic${idx + 1}`,
      text: `UniqueTerm${idx + 1} alpha${idx + 1} beta${idx + 1}`,
    }));
    const blocks = [
      { index: 0, text: "UniqueTerm10 alpha10 beta10", timeStartSec: 100, timeEndSec: 120 },
      // 间隔 > 120s 且无显式页码回退到 Topic2，应被禁止或降级 unaligned
      { index: 1, text: "UniqueTerm2 alpha2 beta2", timeStartSec: 600, timeEndSec: 640 },
      { index: 2, text: "UniqueTerm11 alpha11 beta11", timeStartSec: 650, timeEndSec: 700 },
    ];
    const summary = await alignTranscriptBlocksToPages(blocks, slides, {
      allowSmallBacktrackPages: 2,
    });
    expect(summary.blocks[0]?.alignedPage).toBe(10);
    expect(summary.blocks[1]?.alignedPage).toBeNull();
    expect(summary.blocks[2]?.alignedPage).toBe(11);
  });

  it("ADR-031 / I-47：多 PDF 联合单调 DP 与跨语种向量对比度融合（闲聊不误对齐）", async () => {
    // 1. 多 PDF 联合对齐：前半段命中 pdfA，后半段命中 pdfB，切块严格按 (alignedDocumentId, alignedPage) 分界
    const multiSlides: SlidePageAnchor[] = [
      { documentId: "pdf_a", page: 1, title: "Alpha", text: "alpha relational algebra projection" },
      { documentId: "pdf_a", page: 2, title: "Beta", text: "beta join selectivity estimation" },
      { documentId: "pdf_b", page: 1, title: "Gamma", text: "gamma slotted page layout" },
      { documentId: "pdf_b", page: 2, title: "Delta", text: "delta lsm tree compaction" },
    ];
    const multiBlocks = [
      { index: 0, text: "alpha relational algebra projection", timeStartSec: 0, timeEndSec: 30 },
      { index: 1, text: "gamma slotted page layout", timeStartSec: 40, timeEndSec: 80 },
      { index: 2, text: "delta lsm tree compaction", timeStartSec: 90, timeEndSec: 120 },
    ];
    const multiRes = await alignTranscriptBlocksToPages(multiBlocks, multiSlides);
    expect(multiRes.blocks.map((b) => [b.alignedDocumentId, b.alignedPage])).toEqual([
      ["pdf_a", 1],
      ["pdf_b", 1],
      ["pdf_b", 2],
    ]);
    const drafts = chunkTranscriptBlocks(multiRes.blocks, { linkedDocumentId: null });
    expect(drafts.map((d) => [d.alignedDocumentId, d.pageStart])).toEqual([
      ["pdf_a", 1],
      ["pdf_b", 1],
      ["pdf_b", 2],
    ]);

    // 2. 跨语种本地向量对比度融合：英文 PPT 无词法重叠，仅靠高对比度向量对齐中文口述，均匀闲聊保持 unaligned
    const enSlides: SlidePageAnchor[] = [
      { page: 1, text: "Relational Algebra", embedding: [1, 0, 0, 0] },
      { page: 2, text: "B-Tree Indexing", embedding: [0, 1, 0, 0] },
      { page: 3, text: "Write-Ahead Logging", embedding: [0, 0, 1, 0] },
      { page: 4, text: "MVCC Isolation", embedding: [0, 0, 0, 1] },
    ];
    const zhBlocks = [
      { index: 0, text: "先讲关系代数的基本操作", timeStartSec: 0, timeEndSec: 20 },
      { index: 1, text: "大家休息喝口水聊点闲话", timeStartSec: 21, timeEndSec: 40 },
      { index: 2, text: "再讲预写日志如何保障崩溃恢复", timeStartSec: 41, timeEndSec: 60 },
    ];
    const zhVecs = [
      [0.92, 0.22, 0.22, 0.22], // 高对比度命中 p.1
      [0.5, 0.5, 0.5, 0.5],     // 对所有页均匀余弦 0.5 → 对比度为 0，应保持 unaligned
      [0.22, 0.22, 0.92, 0.22], // 高对比度命中 p.3
    ];
    const crossRes = await alignTranscriptBlocksToPages(zhBlocks, enSlides, {
      blockEmbeddings: zhVecs,
    });
    expect(crossRes.blocks.map((b) => b.alignedPage)).toEqual([1, null, 3]);
    expect(scoreTranscriptAgainstSlidePages(zhBlocks, enSlides, zhVecs)).toBeGreaterThan(0.3);
  });
});

describe("chunkTranscriptBlocks", () => {
  it("同页连续块合并、不跨页码或对齐/未对齐边界，且保留时间戳与来源标记", () => {
    const aligned = [
      {
        block: { index: 0, text: "闲聊开场白，今天天气不错。", timeStartSec: 0, timeEndSec: 15 },
        alignedPage: null,
        rawScore: 0.01,
        reason: "unaligned" as const,
      },
      {
        block: { index: 1, text: "第一页讲解线性回归定义。", timeStartSec: 20, timeEndSec: 50 },
        alignedPage: 1,
        rawScore: 0.5,
        reason: "dp" as const,
      },
      {
        block: { index: 2, text: "继续第一页最小二乘法推导。", timeStartSec: 51, timeEndSec: 90 },
        alignedPage: 1,
        rawScore: 0.45,
        reason: "dp" as const,
      },
      {
        block: { index: 3, text: "翻到第二页讲梯度下降。", timeStartSec: 95, timeEndSec: 140 },
        alignedPage: 2,
        rawScore: 0.55,
        reason: "dp" as const,
      },
    ];

    const drafts = chunkTranscriptBlocks(aligned, { linkedDocumentId: "doc_pdf_1" });
    expect(drafts).toHaveLength(3);
    expect(drafts[0]).toMatchObject({
      ordinal: 0,
      pageStart: 1,
      pageEnd: 1,
      sourceKind: "transcript",
      alignedDocumentId: null,
      timeStartSec: 0,
      timeEndSec: 15,
    });
    expect(drafts[1]).toMatchObject({
      ordinal: 1,
      pageStart: 1,
      pageEnd: 1,
      sourceKind: "transcript",
      alignedDocumentId: "doc_pdf_1",
      timeStartSec: 20,
      timeEndSec: 90,
    });
    expect(drafts[2]).toMatchObject({
      ordinal: 2,
      pageStart: 2,
      pageEnd: 2,
      sourceKind: "transcript",
      alignedDocumentId: "doc_pdf_1",
      timeStartSec: 95,
      timeEndSec: 140,
    });
  });
});
