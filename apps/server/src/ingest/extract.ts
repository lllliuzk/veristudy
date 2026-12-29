import { readFile } from "node:fs/promises";

import type { DocumentKind } from "@study-agent/shared";

import { defaultIngestVisionConfig, type IngestVisionConfig } from "../config/schema.js";
import type { OcrProvider } from "../llm/types.js";
import {
  buildPdfPageDiagnostic,
  inspectPdfPageVisuals,
  renderPdfPageToImage,
  selectPagesForVision,
  type PdfPageDiagnostic,
  type PdfPageLike,
} from "./pdf-vision.js";
import type {
  ExtractedDocument,
  ExtractedOutlineEntry,
  ExtractedPage,
  PdfVisionStats,
} from "./types.js";

export interface ExtractPdfOptions {
  /** PDF 启发式视觉增强配置（默认 `enabled: false` 不产生任何额外开销）。 */
  vision?: IngestVisionConfig;
  /** 用户通过重索引显式指定的 1-based 强制视觉增强页码。 */
  visionPages?: readonly number[] | null;
  /** 渲染最大边长像素上限（与 `llm.vision.maxImageDimension` 对齐，默认 1600）。 */
  maxImageDimension?: number;
  /** 可选：限制最多抽取前 N 页（供题目 PDF 解析截断，不修改返回的 `pageCount` 总页数）。 */
  maxPages?: number;
  /** 可选：抽取 1-based 闭区间起始页（ADR-031）。 */
  pageStart?: number;
  /** 可选：抽取 1-based 闭区间结束页（ADR-031）。 */
  pageEnd?: number;
  /** 统一云端 OCR / 视觉封装（缺省时不执行视觉增强）。 */
  ocr?: OcrProvider | null;
  documentTitle?: string;
  /** 单测注入用：覆盖页面视觉特征采样或渲染器。 */
  inspectVisuals?: typeof inspectPdfPageVisuals;
  renderPage?: typeof renderPdfPageToImage;
}

interface PdfTextItem {
  str?: string;
  hasEOL?: boolean;
}

interface PdfOutlineNode {
  title?: string;
  dest?: string | unknown[] | null;
  items?: PdfOutlineNode[];
}

interface PdfOutlineReader {
  numPages: number;
  getOutline(): Promise<PdfOutlineNode[] | null>;
  getDestination(id: string): Promise<unknown[] | null>;
  getPageIndex(ref: never): Promise<number>;
}

/**
 * 文本清洗。
 *
 * `pdf: true` 时只去掉中文之间被 PDF 排版插入的水平空白（`[ \t]+`），
 * 完整保留 `hasEOL` 还原的行边界，避免 PPT 每页标题与正文粘连（ADR-013）。
 * Markdown / 纯文本保留原始空格与换行，避免标题与正文粘连。
 */
export function cleanText(text: string, options: { pdf?: boolean } = {}): string {
  const normalized = text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ");
  const collapsed = options.pdf
    ? normalized.replace(/(?<=[\u3400-\u9fff])[ \t]+(?=[\u3400-\u9fff])/gu, "")
    : normalized;
  return collapsed.replace(/\n{3,}/g, "\n\n").trim();
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 300);
  return String(error).slice(0, 300);
}

async function resolveOutlinePage(
  pdf: PdfOutlineReader,
  dest: string | unknown[] | null | undefined,
): Promise<number | null> {
  if (!dest) return null;
  const resolved = typeof dest === "string" ? await pdf.getDestination(dest) : dest;
  if (!Array.isArray(resolved) || resolved.length === 0) return null;
  const target = resolved[0];
  let pageIndex: number | null = null;
  if (typeof target === "number" && Number.isFinite(target)) {
    pageIndex = Math.floor(target);
  } else if (target !== null && typeof target === "object") {
    pageIndex = await pdf.getPageIndex(target as never);
  }
  if (pageIndex === null || !Number.isFinite(pageIndex)) return null;
  const page = pageIndex + 1;
  return page >= 1 && page <= pdf.numPages ? page : null;
}

/**
 * 提取 PDF 内置书签（Outline / Bookmarks）；任何异常静默降级为空数组，不阻塞解析。
 */
export async function extractPdfOutline(
  pdf: PdfOutlineReader,
): Promise<ExtractedOutlineEntry[]> {
  try {
    const nodes = await pdf.getOutline();
    if (!nodes || nodes.length === 0) return [];
    const entries: ExtractedOutlineEntry[] = [];
    const seen = new Set<string>();
    const walk = async (items: readonly PdfOutlineNode[]): Promise<void> => {
      for (const node of items) {
        const title = (node.title ?? "").replace(/\s+/gu, " ").trim();
        if (title.length > 0) {
          try {
            const page = await resolveOutlinePage(pdf, node.dest);
            if (page !== null) {
              const key = `${page}\u0000${title.toLowerCase()}`;
              if (!seen.has(key)) {
                seen.add(key);
                entries.push({ page, title });
              }
            }
          } catch {
            // 单条损坏书签跳过，继续提取其余书签。
          }
        }
        if (Array.isArray(node.items) && node.items.length > 0) {
          await walk(node.items);
        }
      }
    };
    await walk(nodes);
    return entries.sort((left, right) => left.page - right.page);
  } catch {
    return [];
  }
}

/** PDF 逐页抽取；按需对稀疏图表/乱码公式/手动指定页串行视觉增强（ADR-021）。 */
export async function extractPdf(
  filePath: string,
  options?: ExtractPdfOptions,
): Promise<ExtractedDocument> {
  const buffer = await readFile(filePath);
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
  });

  const visionConfig: IngestVisionConfig = options?.vision ?? { ...defaultIngestVisionConfig };
  const manualPages = (options?.visionPages ?? []).filter((p) => Number.isInteger(p) && p > 0);
  const autoDetect = visionConfig.enabled === true;
  const ocr = options?.ocr ?? null;
  const shouldRunVision = ocr !== null && (autoDetect || manualPages.length > 0);
  const inspectVisuals = options?.inspectVisuals ?? inspectPdfPageVisuals;
  const renderPage = options?.renderPage ?? renderPdfPageToImage;

  let pdf: Awaited<typeof loadingTask.promise> | null = null;
  try {
    pdf = await loadingTask.promise;
    const pages: ExtractedPage[] = [];
    const diagnostics: PdfPageDiagnostic[] = [];
    const startPage =
      options?.pageStart !== undefined && Number.isFinite(options.pageStart) && options.pageStart > 0
        ? Math.floor(options.pageStart)
        : 1;
    const rawEndPage =
      options?.pageEnd !== undefined && Number.isFinite(options.pageEnd) && options.pageEnd > 0
        ? Math.floor(options.pageEnd)
        : options?.maxPages !== undefined && Number.isFinite(options.maxPages) && options.maxPages > 0
          ? startPage + Math.floor(options.maxPages) - 1
          : pdf.numPages;
    const endPage = Math.min(pdf.numPages, rawEndPage);

    for (let pageNumber = startPage; pageNumber <= endPage; pageNumber += 1) {
      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent();
      let text = "";
      for (const raw of content.items) {
        const item = raw as PdfTextItem;
        if (typeof item.str !== "string" || item.str.length === 0) continue;
        text += item.str;
        text += item.hasEOL ? "\n" : " ";
      }
      const cleaned = cleanText(text, { pdf: true });
      pages.push({ page: pageNumber, text: cleaned });

      if (shouldRunVision) {
        let visuals = { imageCount: 0, maxImageAreaRatio: 0, vectorPathOps: 0 };
        if (autoDetect) {
          try {
            visuals = await inspectVisuals(page as unknown as PdfPageLike);
          } catch {
            // 操作符列表异常静默降级，不阻塞普通文本抽取。
          }
        }
        diagnostics.push(buildPdfPageDiagnostic(pageNumber, cleaned, visuals));
      }

      page.cleanup();
    }

    let visionStats: PdfVisionStats | undefined;
    const warningParts: string[] = [];

    if (shouldRunVision && ocr) {
      const { selected, truncatedCount } = selectPagesForVision(diagnostics, {
        config: visionConfig,
        manualPages,
        autoDetect,
      });

      if (selected.length > 0 || truncatedCount > 0) {
        let enhancedPages = 0;
        let failedPages = 0;
        let totalVisionTokens = 0;
        const failedPageNumbers: number[] = [];

        // 串行逐页渲染 + 视觉增强，单页完毕立刻 cleanup 控制内存峰值（ADR-021）。
        for (const candidate of selected) {
          const targetPage = pages.find((item) => item.page === candidate.page);
          if (!targetPage) continue;
          const page = await pdf.getPage(candidate.page);
          try {
            const image = await renderPage(page as unknown as PdfPageLike, {
              renderScale: visionConfig.renderScale,
              ...(options?.maxImageDimension !== undefined
                ? { maxImageDimension: options.maxImageDimension }
                : {}),
            });
            const ocrResult = await ocr.transcribePage(image, {
              pageNumber: candidate.page,
              ...(options?.documentTitle ? { documentTitle: options.documentTitle } : {}),
              ...(targetPage.text ? { existingText: targetPage.text } : {}),
            });
            const visualText = ocrResult.text.trim();
            if (visualText.length > 0) {
              const block = `[页面视觉增强（第 ${candidate.page} 页）]\n${visualText}`;
              targetPage.text = targetPage.text ? `${targetPage.text}\n\n${block}` : block;
              targetPage.visionEnhanced = true;
              targetPage.visionReason = candidate.reason;
              enhancedPages += 1;
            }
            if (ocrResult.usage?.totalTokens !== undefined) {
              totalVisionTokens += ocrResult.usage.totalTokens;
            }
          } catch {
            failedPages += 1;
            failedPageNumbers.push(candidate.page);
          } finally {
            page.cleanup();
          }
        }

        if (truncatedCount > 0) {
          warningParts.push(
            `视觉增强命中页数超过上限（maxPagesPerDoc=${visionConfig.maxPagesPerDoc}），已按优先级处理 ${selected.length} 页并跳过 ${truncatedCount} 页`,
          );
        }
        if (failedPages > 0) {
          const pageList = failedPageNumbers.slice(0, 5).join("、");
          const suffix = failedPageNumbers.length > 5 ? " 等" : "";
          warningParts.push(
            `第 ${pageList}${suffix} 页视觉增强失败（共 ${failedPages} 页），已保留原 PDF 文本继续入库`,
          );
        }

        visionStats = {
          visionCandidatePages: selected.length + truncatedCount,
          visionEnhancedPages: enhancedPages,
          visionFailedPages: failedPages,
          visionTruncatedPages: truncatedCount,
          ...(totalVisionTokens > 0 ? { visionTokens: totalVisionTokens } : {}),
        };
      }
    }

    const outline = await extractPdfOutline(pdf as unknown as PdfOutlineReader);
    return {
      pageCount: pdf.numPages,
      pages,
      ...(outline.length > 0 ? { outline } : {}),
      ...(visionStats ? { visionStats } : {}),
      ...(warningParts.length > 0 ? { warning: warningParts.join("；") } : {}),
    };
  } catch (error) {
    throw new Error(`PDF 解析失败：${messageOf(error)}`);
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }
}

/** Markdown / 纯文本按单页处理（P0-09）。 */
export async function extractPlainText(
  filePath: string,
  kind: Extract<DocumentKind, "markdown" | "text" | "transcript">,
): Promise<ExtractedDocument> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    throw new Error(`${kind === "markdown" ? "Markdown" : "文本"}读取失败：${messageOf(error)}`);
  }
  return { pageCount: 1, pages: [{ page: 1, text: cleanText(text) }] };
}

export async function extractDocument(
  filePath: string,
  kind: DocumentKind,
  pdfOptions?: ExtractPdfOptions,
): Promise<ExtractedDocument> {
  switch (kind) {
    case "pdf":
      return extractPdf(filePath, pdfOptions);
    case "markdown":
      return extractPlainText(filePath, "markdown");
    case "text":
      return extractPlainText(filePath, "text");
    case "transcript":
      return extractPlainText(filePath, "transcript");
  }
}
