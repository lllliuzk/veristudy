import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { defaultIngestVisionConfig, type IngestVisionConfig } from "../config/schema.js";
import {
  analyzeTextGarbledStats,
  buildPdfPageDiagnostic,
  classifyPdfPageForVision,
  inspectPdfPageVisuals,
  renderPdfPageToImage,
  selectPagesForVision,
  type PdfPageLike,
} from "./pdf-vision.js";

const FIXTURES = fileURLToPath(new URL("../../../../fixtures/", import.meta.url));

const BASE_CONFIG: IngestVisionConfig = {
  ...defaultIngestVisionConfig,
  enabled: true,
};

describe("PDF 视觉增强启发式判定与优先级截断（ADR-021）", () => {
  it("准确识别手动页、稀疏大图页、纯矢量图页、PUA/U+FFFD 乱码页，并排除纯空白分隔页", () => {
    const richText = buildPdfPageDiagnostic(
      1,
      "这是普通的高密度文本页，包含超过一百个正常汉字与清晰表述，不需要额外触发云端视觉模型解析。".repeat(3),
      { imageCount: 0, maxImageAreaRatio: 0, vectorPathOps: 5 },
    );
    expect(classifyPdfPageForVision(richText, BASE_CONFIG, false)).toBeNull();
    // 手动页强制优先（即使该页文本充足）
    expect(classifyPdfPageForVision(richText, BASE_CONFIG, true)).toBe("manual");

    // 稀疏大图页（nonWhitespaceChars < 80 且 maxImageAreaRatio >= 0.12）
    const sparseImage = buildPdfPageDiagnostic(2, "图 3.1 Transformer 整体架构", {
      imageCount: 1,
      maxImageAreaRatio: 0.42,
      vectorPathOps: 0,
    });
    expect(classifyPdfPageForVision(sparseImage, BASE_CONFIG, false)).toBe("sparse_visual");

    // 极少文字纯矢量图页（nonWhitespaceChars < 15 且 vectorPathOps >= 40）
    const vectorDiagram = buildPdfPageDiagnostic(3, "网络拓扑", {
      imageCount: 0,
      maxImageAreaRatio: 0,
      vectorPathOps: 68,
    });
    expect(classifyPdfPageForVision(vectorDiagram, BASE_CONFIG, false)).toBe("sparse_visual");

    // 纯空白 / 极简无图无矢量分隔页必须排除
    const blankDivider = buildPdfPageDiagnostic(4, "第三章", {
      imageCount: 0,
      maxImageAreaRatio: 0,
      vectorPathOps: 2,
    });
    expect(classifyPdfPageForVision(blankDivider, BASE_CONFIG, false)).toBeNull();

    const emptyPage = buildPdfPageDiagnostic(5, "   \n  ", {
      imageCount: 0,
      maxImageAreaRatio: 0,
      vectorPathOps: 0,
    });
    expect(classifyPdfPageForVision(emptyPage, BASE_CONFIG, false)).toBeNull();

    // PUA（U+E000..U+F8FF）与 U+FFFD 乱码公式页
    const garbledText = "公式推导：\uE001\uE002\uFFFD\uE010 + x = y 满足收敛条件与边界约束。";
    const garbledStats = analyzeTextGarbledStats(garbledText);
    expect(garbledStats.garbledChars).toBe(4);
    expect(garbledStats.garbledRatio).toBeGreaterThanOrEqual(0.08);
    const garbledPage = buildPdfPageDiagnostic(6, garbledText);
    expect(classifyPdfPageForVision(garbledPage, BASE_CONFIG, false)).toBe("garbled_formula");
  });

  it("selectPagesForVision 按 manual > garbled_formula > sparse_visual 截断至 maxPagesPerDoc 且结果按页升序", () => {
    const diagnostics = [
      buildPdfPageDiagnostic(1, "图 1", { imageCount: 1, maxImageAreaRatio: 0.3, vectorPathOps: 0 }),
      buildPdfPageDiagnostic(2, "图 2", { imageCount: 1, maxImageAreaRatio: 0.5, vectorPathOps: 0 }),
      buildPdfPageDiagnostic(3, "公式：\uE001\uE002\uE003\uFFFD 推导过程非常清晰完整", {
        imageCount: 0,
        maxImageAreaRatio: 0,
        vectorPathOps: 0,
      }),
      buildPdfPageDiagnostic(4, "普通纯文本页".repeat(30)),
      buildPdfPageDiagnostic(5, "图 5", { imageCount: 1, maxImageAreaRatio: 0.8, vectorPathOps: 0 }),
    ];

    const result = selectPagesForVision(diagnostics, {
      config: { ...BASE_CONFIG, maxPagesPerDoc: 3 },
      manualPages: [4],
      autoDetect: true,
    });

    // 共命中 5 页（manual:4, garbled:3, sparse:5/2/1），保留前 3：4(manual), 3(garbled), 5(最高占比 sparse)
    expect(result.truncatedCount).toBe(2);
    expect(result.selected.map((c) => ({ page: c.page, reason: c.reason }))).toEqual([
      { page: 3, reason: "garbled_formula" },
      { page: 4, reason: "manual" },
      { page: 5, reason: "sparse_visual" },
    ]);

    // autoDetect=false 时仅保留手动页
    const manualOnly = selectPagesForVision(diagnostics, {
      config: { ...BASE_CONFIG, enabled: false },
      manualPages: [4],
      autoDetect: false,
    });
    expect(manualOnly.truncatedCount).toBe(0);
    expect(manualOnly.selected.map((c) => c.page)).toEqual([4]);
  });

  it("inspectPdfPageVisuals 通过 CTM 仿射矩阵栈准确估算图像面积比与矢量路径数", async () => {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const { OPS } = pdfjs;
    const fakePage: Pick<PdfPageLike, "getViewport" | "getOperatorList"> = {
      getViewport: () => ({ width: 500, height: 400 }), // area = 200,000
      getOperatorList: async () => ({
        fnArray: [
          OPS.save,
          OPS.transform,
          OPS.paintImageXObject,
          OPS.restore,
          OPS.constructPath,
          OPS.constructPath,
        ],
        argsArray: [
          [],
          [200, 0, 0, 250, 10, 10], // det = 50,000 -> ratio = 0.25
          ["img_1"],
          [],
          [[13, 14, 15, 16]], // 4 sub-ops
          [[13, 14]], // 2 sub-ops
        ],
      }),
    };

    const stats = await inspectPdfPageVisuals(fakePage);
    expect(stats.imageCount).toBe(1);
    expect(stats.maxImageAreaRatio).toBeCloseTo(0.25, 5);
    expect(stats.vectorPathOps).toBe(6);
  });

  it("真实集成（Windows + Node 24）：对 fixtures/lecture.pdf 渲染单页产出合法 PNG（并验证超限转 JPEG）", async () => {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const bytes = await readFile(join(FIXTURES, "lecture.pdf"));
    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(bytes),
      useSystemFonts: true,
    });

    try {
      const pdf = await loadingTask.promise;
      const page = await pdf.getPage(1);
      try {
        const png = await renderPdfPageToImage(page as unknown as PdfPageLike, {
          renderScale: 1.5,
          maxImageDimension: 1200,
        });
        expect(png.mimeType).toBe("image/png");
        // PNG 文件头魔数：89 50 4E 47
        expect(Array.from(png.data.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
        expect(png.width).toBeGreaterThan(0);
        expect(png.height).toBeGreaterThan(0);
        expect(png.width!).toBeLessThanOrEqual(1200);
        expect(png.height!).toBeLessThanOrEqual(1200);

        // 触发 PNG 体积超限降级 JPEG 0.85
        const jpeg = await renderPdfPageToImage(page as unknown as PdfPageLike, {
          renderScale: 1.5,
          maxImageDimension: 1200,
          maxPngBytes: 1024,
        });
        expect(jpeg.mimeType).toBe("image/jpeg");
        // JPEG 文件头魔数：FF D8 FF
        expect(Array.from(jpeg.data.slice(0, 3))).toEqual([0xff, 0xd8, 0xff]);
      } finally {
        page.cleanup();
      }
    } finally {
      await loadingTask.destroy().catch(() => undefined);
    }
  });
});
