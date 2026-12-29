import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { defaultIngestVisionConfig } from "../config/schema.js";
import { MockVisionClient } from "../llm/mocks.js";
import { VisionOcrProvider } from "../llm/openai-vision.js";
import { cleanText, extractPdf, extractPdfOutline, extractPlainText } from "./extract.js";

const fixture = fileURLToPath(new URL("../../../../fixtures/", import.meta.url));

describe("extractPdf", () => {
  it("逐页抽取并保留页码", async () => {
    const result = await extractPdf(join(fixture, "lecture.pdf"));
    expect(result.pageCount).toBe(3);
    expect(result.pages.map((page) => page.page)).toEqual([1, 2, 3]);
    expect(result.pages[0]?.text).toContain("Machine Learning Lecture 1");
    expect(result.pages[1]?.text).toContain(
      "Gradient descent updates parameters in the direction of the negative gradient.",
    );
    expect(result.pages[2]?.text).toContain("Regularization reduces overfitting");
  });

  it("损坏 PDF 返回可读错误", async () => {
    const dir = await mkdtemp(join(tmpdir(), "study-agent-pdf-"));
    const path = join(dir, "broken.pdf");
    await writeFile(path, "not a pdf", "utf8");
    try {
      await expect(extractPdf(path)).rejects.toThrow(/PDF 解析失败/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("Markdown 作为单页抽取并保留中文", async () => {
    const dir = await mkdtemp(join(tmpdir(), "study-agent-md-"));
    const path = join(dir, "notes.md");
    await mkdir(dir, { recursive: true });
    await writeFile(path, "# 标题\n\n梯度下降沿着负梯度更新参数。", "utf8");
    try {
      const result = await extractPlainText(path, "markdown");
      expect(result.pageCount).toBe(1);
      expect(result.pages[0]?.text).toContain("梯度下降");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("Markdown 保留标题行与中文之间的空格（章节结构不被压缩）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "study-agent-md-"));
    const path = join(dir, "sections.md");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path,
      "# 课程笔记\n\n## 第一讲 监督学习\n\n监督学习使用带标签的数据。\n\n## 第二讲 梯度下降\n\n梯度下降更新参数。\n",
      "utf8",
    );
    try {
      const text = (await extractPlainText(path, "markdown")).pages[0]?.text ?? "";
      // 标题必须独占一行，否则 chunk 的 section_path 与章节大纲都会失真。
      expect(text).toContain("## 第一讲 监督学习\n");
      expect(text).toContain("## 第二讲 梯度下降\n");
      expect(text).toContain("监督学习使用带标签的数据。");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("PDF 清洗去掉中文间水平排版空格，但保留换行边界（ADR-013）", () => {
    const cleaned = cleanText("第 八 节\t文 件 系 统\n超 级 块 记录 元 数 据。", { pdf: true });
    expect(cleaned).toBe("第八节文件系统\n超级块记录元数据。");
  });

  it("多页中文 PDF 保留每页首行标题换行", async () => {
    const result = await extractPdf(join(fixture, "08_storage.pdf"));
    expect(result.pageCount).toBe(5);
    const firstPageLines = (result.pages[0]?.text ?? "").split("\n");
    expect(firstPageLines.length).toBeGreaterThan(3);
    expect(firstPageLines[0]).toBe("第八节文件系统与磁盘组织");
    expect(result.outline).toBeUndefined();
  });

  it("PDF 书签抽取支持嵌套目录与异常降级（ADR-013）", async () => {
    const fakePdf = {
      numPages: 12,
      getOutline: async () => [
        {
          title: "  第一章   导论 ",
          dest: "dest_ch1",
          items: [
            { title: "1.1 背景", dest: [{ num: 2 }, "XYZ"] },
            { title: "损坏书签", dest: "broken_dest" },
          ],
        },
        { title: "越界书签", dest: [99] },
      ],
      getDestination: async (id: string) => {
        if (id === "dest_ch1") return [0, "XYZ"];
        throw new Error("bad destination");
      },
      getPageIndex: async () => 2,
    };
    const outline = await extractPdfOutline(fakePdf);
    expect(outline).toEqual([
      { page: 1, title: "第一章 导论" },
      { page: 3, title: "1.1 背景" },
    ]);

    const brokenPdf = {
      numPages: 5,
      getOutline: async () => {
        throw new Error("corrupt outline tree");
      },
      getDestination: async () => null,
      getPageIndex: async () => 0,
    };
    expect(await extractPdfOutline(brokenPdf)).toEqual([]);
  });

  it("extractPdf 默认 vision.enabled=false 零视觉调用与零 getOperatorList 开销；开启或指定页时合并视觉文本并容错降级（ADR-021）", async () => {
    const lecturePath = join(fixture, "lecture.pdf");
    const mockVision = new MockVisionClient({
      answer: "[图表语义说明]\n反向传播计算图展示梯度回传路径与公式 $\\nabla L = 2Wx$。",
      usage: { promptTokens: 200, completionTokens: 40, totalTokens: 240 },
    });
    const ocr = new VisionOcrProvider(mockVision);

    let inspectCalls = 0;
    const disabled = await extractPdf(lecturePath, {
      vision: { ...defaultIngestVisionConfig, enabled: false },
      ocr,
      inspectVisuals: async () => {
        inspectCalls += 1;
        return { imageCount: 1, maxImageAreaRatio: 0.5, vectorPathOps: 0 };
      },
    });
    expect(inspectCalls).toBe(0);
    expect(mockVision.calls).toHaveLength(0);
    expect(disabled.visionStats).toBeUndefined();

    // 手动指定第 1 页视觉增强（无需开启全局 autoDetect）
    const manual = await extractPdf(lecturePath, {
      vision: { ...defaultIngestVisionConfig, enabled: false },
      visionPages: [1],
      ocr,
      documentTitle: "第一讲",
      inspectVisuals: async () => {
        inspectCalls += 1;
        return { imageCount: 0, maxImageAreaRatio: 0, vectorPathOps: 0 };
      },
    });
    expect(inspectCalls).toBe(0);
    expect(mockVision.calls).toHaveLength(1);
    expect(manual.pages[0]?.visionEnhanced).toBe(true);
    expect(manual.pages[0]?.visionReason).toBe("manual");
    expect(manual.pages[0]?.text).toContain("[页面视觉增强（第 1 页）]");
    expect(manual.pages[0]?.text).toContain("反向传播计算图展示梯度回传路径");
    expect(manual.pages[1]?.visionEnhanced).toBeUndefined();
    expect(manual.visionStats).toEqual({
      visionCandidatePages: 1,
      visionEnhancedPages: 1,
      visionFailedPages: 0,
      visionTruncatedPages: 0,
      visionTokens: 240,
    });

    // 单页视觉 API 报错时保留原文本、记录非致命 warning 且不抛错
    const failingOcr = new VisionOcrProvider(
      new MockVisionClient({ error: new Error("vision timeout") }),
    );
    const degraded = await extractPdf(lecturePath, {
      vision: { ...defaultIngestVisionConfig, enabled: false },
      visionPages: [2],
      ocr: failingOcr,
    });
    expect(degraded.pages[1]?.text).toContain("Gradient descent updates parameters");
    expect(degraded.pages[1]?.visionEnhanced).toBeUndefined();
    expect(degraded.warning).toContain("第 2 页视觉增强失败");
    expect(degraded.visionStats?.visionFailedPages).toBe(1);
  });
});
