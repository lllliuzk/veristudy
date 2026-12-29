import type { IngestVisionConfig } from "../config/schema.js";
import type { VisionImageInput } from "../llm/types.js";

export type VisionTriggerReason = "manual" | "garbled_formula" | "sparse_visual";

export interface PdfPageVisualStats {
  imageCount: number;
  maxImageAreaRatio: number;
  vectorPathOps: number;
}

export interface PdfPageDiagnostic extends PdfPageVisualStats {
  page: number;
  text: string;
  nonWhitespaceChars: number;
  garbledChars: number;
  garbledRatio: number;
}

export interface VisionCandidatePage {
  page: number;
  reason: VisionTriggerReason;
  diagnostic: PdfPageDiagnostic;
}

export interface SelectVisionPagesOptions {
  config: IngestVisionConfig;
  manualPages?: readonly number[] | null;
  /** 是否允许启发式自动检出（默认随 `config.enabled`）。 */
  autoDetect?: boolean;
}

export interface SelectVisionPagesResult {
  selected: VisionCandidatePage[];
  truncatedCount: number;
}

export interface RenderPdfPageOptions {
  renderScale?: number;
  maxImageDimension?: number;
  /** PNG 字节数超过该上限时自动降级 JPEG 0.85（默认 1.5 MB，ADR-021）。 */
  maxPngBytes?: number;
}

/** 轻量抽象：只依赖 pdfjs-dist PDFPageProxy 公开方法，便于纯单测注入。 */
export interface PdfPageLike {
  getViewport(params: { scale: number }): { width: number; height: number };
  getOperatorList(): Promise<{ fnArray: readonly number[]; argsArray: readonly unknown[] }>;
  render(params: {
    canvas: HTMLCanvasElement | null;
    viewport: { width: number; height: number };
    background?: string;
  }): { promise: Promise<void> };
  cleanup(): void;
}

const DEFAULT_MAX_PNG_BYTES = Math.floor(1.5 * 1024 * 1024);

function isGarbledCodePoint(code: number): boolean {
  // U+FFFD 替换符
  if (code === 0xfffd) return true;
  // PUA 私用区（U+E000..U+F8FF，常见于缺失 ToUnicode 映射的公式/Type3 字体）
  if (code >= 0xe000 && code <= 0xf8ff) return true;
  // 非法控制字符（排除常见空白 \t(9) \n(10) \f(12) \r(13)）与非字符 U+FFFE/U+FFFF
  if (code <= 0x08 || code === 0x0b || (code >= 0x0e && code <= 0x1f)) return true;
  if (code >= 0x7f && code <= 0x9f) return true;
  if (code === 0xfffe || code === 0xffff) return true;
  return false;
}

/** 统计文本非空白字符数与异常乱码字符占比（纯函数可单测）。 */
export function analyzeTextGarbledStats(text: string): {
  nonWhitespaceChars: number;
  garbledChars: number;
  garbledRatio: number;
} {
  let nonWhitespaceChars = 0;
  let garbledChars = 0;
  for (const ch of text) {
    if (/\s/u.test(ch)) continue;
    nonWhitespaceChars += 1;
    const code = ch.codePointAt(0);
    if (code !== undefined && isGarbledCodePoint(code)) {
      garbledChars += 1;
    }
  }
  const garbledRatio = nonWhitespaceChars > 0 ? garbledChars / nonWhitespaceChars : 0;
  return { nonWhitespaceChars, garbledChars, garbledRatio };
}

/** 构造单页完整诊断对象。 */
export function buildPdfPageDiagnostic(
  page: number,
  text: string,
  visuals: PdfPageVisualStats = { imageCount: 0, maxImageAreaRatio: 0, vectorPathOps: 0 },
): PdfPageDiagnostic {
  const stats = analyzeTextGarbledStats(text);
  return {
    page,
    text,
    ...stats,
    ...visuals,
  };
}

/**
 * PDF 单页视觉增强启发式判定（严格按 ADR-021 三条规则，优先级 `manual` > `garbled_formula` > `sparse_visual`）：
 * 1. `manual`：页码在用户显式指定的 `visionPages` 中；
 * 2. `garbled_formula`：`nonWhitespaceChars >= 10` 且 `garbledChars >= 3` 且 `garbledRatio >= garbledRatioThreshold`（默认 0.08）；
 * 3. `sparse_visual`：`nonWhitespaceChars < sparseMaxChars`（默认 80）且满足（`maxImageAreaRatio >= minImageAreaRatio` 默认 0.12，或 `nonWhitespaceChars < 15 && (imageCount >= 1 || vectorPathOps >= 40)`）；
 * 纯空白/极简无图无矢量分隔页明确返回 `null`。
 */
export function classifyPdfPageForVision(
  diag: PdfPageDiagnostic,
  config: IngestVisionConfig,
  isManual: boolean,
): VisionTriggerReason | null {
  if (isManual) return "manual";

  if (
    diag.nonWhitespaceChars >= 10 &&
    diag.garbledChars >= 3 &&
    diag.garbledRatio >= config.garbledRatioThreshold
  ) {
    return "garbled_formula";
  }

  if (diag.nonWhitespaceChars < config.sparseMaxChars) {
    const hasSignificantImage = diag.maxImageAreaRatio >= config.minImageAreaRatio;
    const isNearlyTextlessVisual =
      diag.nonWhitespaceChars < 15 && (diag.imageCount >= 1 || diag.vectorPathOps >= 40);
    if (hasSignificantImage || isNearlyTextlessVisual) {
      return "sparse_visual";
    }
  }

  return null;
}

const REASON_PRIORITY: Record<VisionTriggerReason, number> = {
  manual: 0,
  garbled_formula: 1,
  sparse_visual: 2,
};

function candidateStrength(candidate: VisionCandidatePage): number {
  if (candidate.reason === "garbled_formula") return candidate.diagnostic.garbledRatio;
  if (candidate.reason === "sparse_visual") {
    return candidate.diagnostic.maxImageAreaRatio + candidate.diagnostic.vectorPathOps / 1000;
  }
  return 1;
}

/**
 * 从全文档页面诊断中筛选待视觉增强页，按优先级（`manual` > `garbled_formula` > `sparse_visual`）
 * 截断至 `maxPagesPerDoc`，最终按页码升序返回供串行渲染（ADR-021）。
 */
export function selectPagesForVision(
  diagnostics: readonly PdfPageDiagnostic[],
  options: SelectVisionPagesOptions,
): SelectVisionPagesResult {
  const manualSet = new Set(
    (options.manualPages ?? []).filter((p) => Number.isInteger(p) && p > 0),
  );
  const autoDetect = options.autoDetect ?? options.config.enabled;

  const candidates: VisionCandidatePage[] = [];
  for (const diag of diagnostics) {
    const isManual = manualSet.has(diag.page);
    if (!isManual && !autoDetect) continue;
    const reason = classifyPdfPageForVision(diag, options.config, isManual);
    if (reason) {
      candidates.push({ page: diag.page, reason, diagnostic: diag });
    }
  }

  const limit = Math.max(1, Math.floor(options.config.maxPagesPerDoc));
  if (candidates.length <= limit) {
    candidates.sort((a, b) => a.page - b.page);
    return { selected: candidates, truncatedCount: 0 };
  }

  const prioritized = [...candidates].sort((a, b) => {
    const prioDiff = REASON_PRIORITY[a.reason] - REASON_PRIORITY[b.reason];
    if (prioDiff !== 0) return prioDiff;
    const strengthDiff = candidateStrength(b) - candidateStrength(a);
    if (Math.abs(strengthDiff) > 1e-9) return strengthDiff;
    return a.page - b.page;
  });

  const selected = prioritized.slice(0, limit).sort((a, b) => a.page - b.page);
  return {
    selected,
    truncatedCount: candidates.length - selected.length,
  };
}

type Matrix2D = [number, number, number, number, number, number];

function multiplyMatrix(m1: Matrix2D, m2: Matrix2D): Matrix2D {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function isMatrix6(value: unknown): value is Matrix2D {
  return (
    Array.isArray(value) &&
    value.length >= 6 &&
    value.slice(0, 6).every((n) => typeof n === "number" && Number.isFinite(n))
  );
}

/**
 * 仅在启用自动视觉检测时调用 `page.getOperatorList()`，
 * 维护 2D 仿射矩阵栈估算图像占页面积比与矢量路径绘制操作数（ADR-021）。
 */
export async function inspectPdfPageVisuals(
  page: Pick<PdfPageLike, "getViewport" | "getOperatorList">,
): Promise<PdfPageVisualStats> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const { OPS } = pdfjs;
  const viewport = page.getViewport({ scale: 1 });
  const pageArea = Math.max(1, viewport.width * viewport.height);
  const opList = await page.getOperatorList();

  let current: Matrix2D = [1, 0, 0, 1, 0, 0];
  const stack: Matrix2D[] = [];
  let imageCount = 0;
  let maxImageAreaRatio = 0;
  let vectorPathOps = 0;

  const imageOps = new Set<number>([
    OPS.paintImageXObject,
    OPS.paintInlineImageXObject,
    OPS.paintImageXObjectRepeat,
    OPS.paintImageMaskXObject,
  ]);

  const len = opList.fnArray.length;
  for (let index = 0; index < len; index += 1) {
    const fn = opList.fnArray[index]!;
    const args = opList.argsArray[index];

    if (fn === OPS.save) {
      stack.push([...current] as Matrix2D);
    } else if (fn === OPS.restore) {
      const restored = stack.pop();
      if (restored) current = restored;
    } else if (fn === OPS.transform && isMatrix6(args)) {
      current = multiplyMatrix(current, args);
    } else if (imageOps.has(fn)) {
      imageCount += 1;
      // PDF 图像默认绘制在单位正方形 [0,1]x[0,1]，经当前 CTM 变换后的面积即 |det|。
      const area = Math.abs(current[0] * current[3] - current[1] * current[2]);
      const ratio = Math.min(1, area / pageArea);
      if (ratio > maxImageAreaRatio) maxImageAreaRatio = ratio;
    } else if (fn === OPS.constructPath) {
      // pdfjs v6 可能把多个路径操作批处理在 args[0] 数组中，展开计数避免漏判复杂矢量架构图。
      if (Array.isArray(args) && Array.isArray(args[0])) {
        vectorPathOps += Math.max(1, args[0].length);
      } else {
        vectorPathOps += 1;
      }
    }
  }

  return {
    imageCount,
    maxImageAreaRatio,
    vectorPathOps,
  };
}

/**
 * 动态按需导入 `@napi-rs/canvas` 并将 PDF 单页白底渲染为 PNG（超过 1.5 MB 自动转 JPEG 0.85）。
 * 严禁引入需 GTK/Cairo 编译链的 `node-canvas`（ADR-021）。
 */
export async function renderPdfPageToImage(
  page: Pick<PdfPageLike, "getViewport" | "render">,
  options: RenderPdfPageOptions = {},
): Promise<VisionImageInput> {
  const renderScale = Math.max(0.5, options.renderScale ?? 1.5);
  const maxImageDimension = Math.max(512, Math.floor(options.maxImageDimension ?? 1600));
  const maxPngBytes = Math.max(1024, Math.floor(options.maxPngBytes ?? DEFAULT_MAX_PNG_BYTES));

  let createCanvas: (width: number, height: number) => {
    width: number;
    height: number;
    getContext(type: "2d"): {
      fillStyle: string;
      fillRect(x: number, y: number, w: number, h: number): void;
    };
    toBuffer(mime: "image/png"): Buffer;
    toBuffer(mime: "image/jpeg", quality?: number): Buffer;
  };
  try {
    const mod = await import("@napi-rs/canvas");
    createCanvas = mod.createCanvas as unknown as typeof createCanvas;
  } catch (error) {
    throw new Error(
      `未加载 @napi-rs/canvas，跳过 PDF 单页渲染：${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const baseViewport = page.getViewport({ scale: 1 });
  const longestSide = Math.max(baseViewport.width, baseViewport.height, 1);
  const effectiveScale = Math.min(renderScale, maxImageDimension / longestSide);
  const viewport = page.getViewport({ scale: effectiveScale });
  const width = Math.max(1, Math.min(maxImageDimension, Math.ceil(viewport.width)));
  const height = Math.max(1, Math.min(maxImageDimension, Math.ceil(viewport.height)));

  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(0, 0, width, height);

  await page.render({
    canvas: canvas as unknown as HTMLCanvasElement,
    viewport,
    background: "#FFFFFF",
  }).promise;

  const pngBuffer = canvas.toBuffer("image/png");
  if (pngBuffer.byteLength <= maxPngBytes) {
    return {
      mimeType: "image/png",
      data: new Uint8Array(pngBuffer.buffer, pngBuffer.byteOffset, pngBuffer.byteLength),
      width,
      height,
    };
  }

  const jpegBuffer = canvas.toBuffer("image/jpeg", 85);
  return {
    mimeType: "image/jpeg",
    data: new Uint8Array(jpegBuffer.buffer, jpegBuffer.byteOffset, jpegBuffer.byteLength),
    width,
    height,
  };
}
