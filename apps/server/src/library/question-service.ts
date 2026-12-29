import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, unlink } from "node:fs/promises";
import { relative, sep } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { Question, QuestionMetadata } from "@study-agent/shared";

import type { AppConfig } from "../config/schema.js";
import type { Db } from "../db/connection.js";
import { createQuestion, getCourse, getQuestion } from "../db/index.js";
import { extractPdf } from "../ingest/extract.js";
import type { OcrProvider, VisionImageMimeType } from "../llm/types.js";
import { badRequest, notFound, payloadTooLarge } from "../utils/errors.js";
import { newId } from "../utils/id.js";
import { safeDisplayFilename, safeJoin } from "../utils/paths.js";

export const MAX_QUESTION_TEXT_CHARS = 20_000;
export const MAX_QUESTION_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_QUESTION_PDF_PAGES = 5;

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

export interface QuestionServiceOptions {
  db: Db;
  config: AppConfig;
  ocr?: OcrProvider | null;
}

export interface StageQuestionFileInput {
  filename: string;
  stream: Readable;
  maxPdfBytes?: number;
  maxImageBytes?: number;
}

export interface StagedQuestionFile {
  questionId: string;
  filename: string;
  fileKind: "pdf" | "image";
  tempPath: string;
  cleanup(): Promise<void>;
}

/** 校验常见图片文件头魔数，防伪造扩展名或损坏文件（ADR-021）。 */
export function detectImageMagic(
  bytes: Uint8Array,
): { mimeType: VisionImageMimeType; ext: string } | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mimeType: "image/png", ext: ".png" };
  }
  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: "image/jpeg", ext: ".jpg" };
  }
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mimeType: "image/webp", ext: ".webp" };
  }
  return null;
}

function classifyQuestionFilename(filename: string): "pdf" | "image" | null {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".pdf")) return "pdf";
  for (const ext of IMAGE_EXTENSIONS) {
    if (lower.endsWith(ext)) return "image";
  }
  return null;
}

function normalizeQuestionText(text: string): string {
  return text.replace(/\r\n?/gu, "\n").replace(/\n{3,}/gu, "\n\n").trim();
}

function createByteLimiter(maxBytes: number, errorMessage: string): Transform {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      if (total > maxBytes) {
        callback(payloadTooLarge("file_too_large", errorMessage));
        return;
      }
      callback(null, chunk);
    },
  });
}

/**
 * 题目解析业务层（P1-2.4 / ADR-021）：
 * - SQL 只通过 `question-repo` / `course-repo`；
 * - 图片 OCR 与 PDF 视觉补全只通过 `llm/` `OcrProvider`；
 * - 磁盘落盘全部经 `utils/paths` 安全路径校验。
 */
export class QuestionService {
  constructor(private readonly options: QuestionServiceOptions) {}

  getQuestion(questionId: string): Question {
    const question = getQuestion(this.options.db, questionId);
    if (!question) throw notFound("question_not_found", `题目不存在：${questionId}`);
    return question;
  }

  parseTextQuestion(input: { courseId: string; text: string }): Question {
    const course = getCourse(this.options.db, input.courseId);
    if (!course) throw notFound("course_not_found", `课程不存在：${input.courseId}`);

    const normalized = normalizeQuestionText(input.text);
    if (normalized.length === 0) {
      throw badRequest("empty_question", "题目文本不能为空。");
    }
    if (normalized.length > MAX_QUESTION_TEXT_CHARS) {
      throw badRequest(
        "question_too_long",
        `题目文本不能超过 ${MAX_QUESTION_TEXT_CHARS} 字。`,
      );
    }

    return createQuestion(this.options.db, {
      courseId: input.courseId,
      sourceKind: "text",
      rawText: input.text,
      parsedText: normalized,
      status: "ready",
    });
  }

  /** 第一阶段（流式接盘）：立即消费 multipart 文件流并做类型 / 视觉配置 / 字节上限拦截。 */
  async stageQuestionFile(input: StageQuestionFileInput): Promise<StagedQuestionFile> {
    const filename = safeDisplayFilename(input.filename);
    const fileKind = classifyQuestionFilename(filename);
    if (!fileKind) {
      input.stream.resume();
      throw badRequest(
        "unsupported_file_type",
        "题目上传仅支持 .pdf / .png / .jpg / .jpeg / .webp 文件。",
      );
    }

    if (fileKind === "image" && !this.options.ocr) {
      input.stream.resume();
      throw badRequest(
        "vision_not_configured",
        "尚未配置云端视觉模型（llm.vision）或 OCR 已被禁用（ocr.provider=none），无法解析截图题目。请在 config/config.json 中配置 llm.vision 并设置对应环境变量后重试。",
      );
    }

    const questionId = newId("q");
    const coursesDir = this.options.config.paths.coursesDir;
    const stagingDir = safeJoin(coursesDir, ".staging");
    await mkdir(stagingDir, { recursive: true });
    const tempPath = safeJoin(stagingDir, `${questionId}.upload`);

    const maxBytes =
      fileKind === "image"
        ? Math.min(
            input.maxImageBytes ?? MAX_QUESTION_IMAGE_BYTES,
            input.maxPdfBytes ?? Number.POSITIVE_INFINITY,
          )
        : (input.maxPdfBytes ?? Number.POSITIVE_INFINITY);
    const limitMessage =
      fileKind === "image"
        ? "题目图片超过大小限制（上限 10 MB）。"
        : "题目 PDF 超过上传大小限制。";

    try {
      await pipeline(
        input.stream,
        createByteLimiter(maxBytes, limitMessage),
        createWriteStream(tempPath, { flags: "wx" }),
      );
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }

    let cleaned = false;
    return {
      questionId,
      filename,
      fileKind,
      tempPath,
      async cleanup() {
        if (cleaned) return;
        cleaned = true;
        await unlink(tempPath).catch(() => undefined);
      },
    };
  }

  /** 第二阶段（校验课程归属、解析 PDF/截图、正式落盘并写入 questions 表）。 */
  async commitStagedQuestion(input: {
    staged: StagedQuestionFile;
    courseId: string;
    startPage?: number;
    endPage?: number;
  }): Promise<Question> {
    const { staged, courseId } = input;
    const course = getCourse(this.options.db, courseId);
    if (!course) throw notFound("course_not_found", `课程不存在：${courseId}`);

    const coursesDir = this.options.config.paths.coursesDir;
    const questionsDir = safeJoin(coursesDir, courseId, "questions");
    await mkdir(questionsDir, { recursive: true });

    if (staged.fileKind === "image") {
      const ocr = this.options.ocr;
      if (!ocr) {
        throw badRequest(
          "vision_not_configured",
          "尚未配置云端视觉模型（llm.vision）或 OCR 已被禁用，无法解析截图题目。",
        );
      }
      const bytes = await readFile(staged.tempPath);
      const magic = detectImageMagic(bytes);
      if (!magic) {
        throw badRequest(
          "invalid_image_file",
          "上传的图片文件内容无效或已损坏（文件头魔数校验失败），请上传合法的 PNG / JPEG / WebP 图片。",
        );
      }

      const ocrResult = await ocr.transcribeQuestion(
        {
          mimeType: magic.mimeType,
          data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        },
        { filename: staged.filename },
      );

      const targetPath = safeJoin(questionsDir, `${staged.questionId}${magic.ext}`);
      await rename(staged.tempPath, targetPath);

      const parsedText = normalizeQuestionText(ocrResult.text);
      const warning =
        parsedText.length === 0
          ? "视觉模型未识别出清晰题干，请核对图片清晰度或手动补充。"
          : null;
      const metadata: QuestionMetadata = {
        filename: staged.filename,
        mimeType: magic.mimeType,
        ...(ocrResult.model ? { visionModel: ocrResult.model } : {}),
      };

      try {
        return createQuestion(this.options.db, {
          id: staged.questionId,
          courseId,
          sourceKind: "image",
          assetPath: relative(coursesDir, targetPath).split(sep).join("/"),
          parsedText,
          status: "ready",
          warning,
          metadata,
        });
      } catch (error) {
        await unlink(targetPath).catch(() => undefined);
        throw error;
      }
    }

    // PDF 题目解析：维持单次上限 MAX_QUESTION_PDF_PAGES（5 页），支持可选 startPage / endPage 区间（ADR-031）
    const resolvedRange = resolveQuestionPdfPageRange(input.startPage, input.endPage);
    const targetPath = safeJoin(questionsDir, `${staged.questionId}.pdf`);
    await rename(staged.tempPath, targetPath);

    try {
      const ocr = this.options.ocr ?? null;
      const extracted = await extractPdf(targetPath, {
        pageStart: resolvedRange.startPage,
        pageEnd: resolvedRange.endPage,
        ocr,
        vision: {
          ...this.options.config.ingest.vision,
          enabled: ocr !== null,
          maxPagesPerDoc: MAX_QUESTION_PDF_PAGES,
        },
        ...(this.options.config.llm.vision?.maxImageDimension !== undefined
          ? { maxImageDimension: this.options.config.llm.vision.maxImageDimension }
          : {}),
        documentTitle: staged.filename,
      });

      if (resolvedRange.startPage > extracted.pageCount) {
        throw badRequest(
          "page_out_of_range",
          `起始页第 ${resolvedRange.startPage} 页超出 PDF 总页数（共 ${extracted.pageCount} 页）。`,
        );
      }

      const actualEndPage = Math.min(resolvedRange.endPage, extracted.pageCount);
      const parsedText = normalizeQuestionText(
        extracted.pages
          .map((page) => page.text.trim())
          .filter((text) => text.length > 0)
          .join("\n\n"),
      );
      if (parsedText.length === 0) {
        throw badRequest(
          "empty_question_pdf",
          "未能从题目 PDF 指定页码范围内抽取到可识别文本，请检查是否为纯扫描图片并确认视觉模型已配置。",
        );
      }

      const warnings: string[] = [];
      if (extracted.pageCount > MAX_QUESTION_PDF_PAGES && !resolvedRange.explicit) {
        warnings.push(
          `题目 PDF 共 ${extracted.pageCount} 页，已截取前 ${MAX_QUESTION_PDF_PAGES} 页；可在附件条切换页码范围（每次最多 ${MAX_QUESTION_PDF_PAGES} 页）。`,
        );
      } else if (actualEndPage > resolvedRange.startPage) {
        warnings.push(
          `已解析第 ${resolvedRange.startPage}–${actualEndPage} 页（共 ${extracted.pageCount} 页）；单次建议保留 1 道题，可删去多余题干与页眉页脚后再发送。`,
        );
      }
      if (extracted.warning) warnings.push(extracted.warning);

      const metadata: QuestionMetadata = {
        filename: staged.filename,
        mimeType: "application/pdf",
        pageCount: extracted.pageCount,
        pageStart: resolvedRange.startPage,
        pageEnd: actualEndPage,
        ...(ocr ? { visionModel: ocr.model } : {}),
      };

      return createQuestion(this.options.db, {
        id: staged.questionId,
        courseId,
        sourceKind: "pdf",
        assetPath: relative(coursesDir, targetPath).split(sep).join("/"),
        parsedText,
        status: "ready",
        warning: warnings.length > 0 ? warnings.join("；") : null,
        metadata,
      });
    } catch (error) {
      await unlink(targetPath).catch(() => undefined);
      if (error instanceof Error && error.name === "AppError") throw error;
      throw badRequest(
        "invalid_question_pdf",
        error instanceof Error ? error.message : "题目 PDF 解析失败。",
      );
    }
  }

  async parseFileQuestion(input: {
    courseId: string;
    filename: string;
    stream: Readable;
    startPage?: number;
    endPage?: number;
    maxPdfBytes?: number;
    maxImageBytes?: number;
  }): Promise<Question> {
    const staged = await this.stageQuestionFile(input);
    try {
      const question = await this.commitStagedQuestion({
        staged,
        courseId: input.courseId,
        ...(input.startPage !== undefined ? { startPage: input.startPage } : {}),
        ...(input.endPage !== undefined ? { endPage: input.endPage } : {}),
      });
      return question;
    } finally {
      await staged.cleanup();
    }
  }
}

function resolveQuestionPdfPageRange(
  rawStart?: number,
  rawEnd?: number,
): { startPage: number; endPage: number; explicit: boolean } {
  const hasStart = rawStart !== undefined;
  const hasEnd = rawEnd !== undefined;
  if (!hasStart && !hasEnd) {
    return { startPage: 1, endPage: MAX_QUESTION_PDF_PAGES, explicit: false };
  }
  if (hasStart && (!Number.isInteger(rawStart) || rawStart <= 0)) {
    throw badRequest("invalid_page_range", "起始页码 startPage 必须是正整数。");
  }
  if (hasEnd && (!Number.isInteger(rawEnd) || rawEnd <= 0)) {
    throw badRequest("invalid_page_range", "结束页码 endPage 必须是正整数。");
  }
  const startPage = hasStart
    ? rawStart
    : Math.max(1, rawEnd! - MAX_QUESTION_PDF_PAGES + 1);
  const endPage = hasEnd ? rawEnd : startPage + MAX_QUESTION_PDF_PAGES - 1;
  if (endPage < startPage) {
    throw badRequest("invalid_page_range", "结束页码不能小于起始页码。");
  }
  if (endPage - startPage + 1 > MAX_QUESTION_PDF_PAGES) {
    throw badRequest(
      "page_range_too_large",
      `单次最多解析 ${MAX_QUESTION_PDF_PAGES} 页，请缩小页码范围后重试。`,
    );
  }
  return { startPage, endPage, explicit: true };
}
