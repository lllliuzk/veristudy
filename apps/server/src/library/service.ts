import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat, unlink } from "node:fs/promises";
import { basename, extname, relative, resolve, sep } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import type {
  Course,
  Document,
  DocumentKind,
  DocumentSummariesResponse,
  DomainKind,
  SummarizeDocumentResponse,
  TranscriptAlignmentMode,
  UpdateCourseRequest,
  UpdateDocumentRequest,
} from "@study-agent/shared";

import type { AppConfig } from "../config/schema.js";
import type { Db } from "../db/connection.js";
import {
  countVersionChunks,
  createCourse,
  createDocument,
  deleteCourse as deleteCourseRow,
  deleteDocument,
  deleteSessionsByCourse,
  getCourse,
  getDocument,
  listActiveSummariesByDocument,
  listCourses,
  listDocumentsByCourse,
  updateCourse as updateCourseRow,
  updateDocumentMeta,
  updateDocumentStatus,
  updateDocumentSummaryStatus,
  updateDocumentVisionPages,
  type VectorIndex,
} from "../db/index.js";
import type { IngestQueue } from "../ingest/queue.js";
import type { IngestService } from "../ingest/service.js";
import type { SummaryQueue } from "../ingest/summary-tree.js";
import type { OcrProvider } from "../llm/types.js";
import { newId } from "../utils/id.js";
import { badRequest, conflict, notFound, payloadTooLarge } from "../utils/errors.js";
import type { Logger } from "../utils/logger.js";
import { errorMessage } from "../utils/logger.js";
import {
  assertInside,
  extensionForKind,
  isTranscriptFilename,
  kindFromFilename,
  safeDisplayFilename,
  safeJoin,
} from "../utils/paths.js";

/** P0 上传上限默认 50MB（docs/P0-TASKS.md P0-05）。 */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

export interface LibraryServiceOptions {
  db: Db;
  config: AppConfig;
  queue: IngestQueue;
  summaryQueue?: SummaryQueue;
  ingest: IngestService;
  vectorIndex: VectorIndex;
  ocr?: OcrProvider | null;
  logger?: Logger;
}

export interface UploadDocumentInput {
  courseId: string;
  filename: string;
  stream: Readable;
  title?: string;
  /** 可选显式文档种类（P1-2 支持 `"transcript"`）。 */
  kind?: string;
  /** 可选关联主课件 PDF ID（仅 `kind === "transcript"` 允许）。 */
  linkedDocumentId?: string | null;
  /** 可选实录对齐模式（ADR-031）。 */
  alignmentMode?: TranscriptAlignmentMode;
  /** 可选多课件对齐目标 PDF ID 列表（ADR-031）。 */
  linkedDocumentIds?: readonly string[];
  /** 字节上限；缺少时由调用方保证（HTTP 路由会传入配置值）。 */
  maxBytes?: number;
}

export interface StageUploadInput {
  courseId: string;
  filename: string;
  stream: Readable;
  maxBytes?: number;
}

export interface StagedUpload {
  documentId: string;
  courseId: string;
  filename: string;
  tempPath: string;
  cleanup(): Promise<void>;
}

export interface CommitStagedUploadInput {
  staged: StagedUpload;
  title?: string;
  kind?: string;
  linkedDocumentId?: string | null;
  alignmentMode?: string;
  linkedDocumentIds?: readonly string[];
}

export interface CreateCourseInput {
  name: string;
  description?: string;
  domain?: DomainKind;
}

/**
 * 课程 / 文档的业务层：唯一负责上传落盘与文档记录创建。
 * 路由只做 HTTP 协议转换（docs/AGENTS.md）。
 */
export class LibraryService {
  constructor(private readonly options: LibraryServiceOptions) {}

  listCourses(): Course[] {
    return listCourses(this.options.db);
  }

  createCourse(input: CreateCourseInput): Course {
    const name = input.name.trim();
    if (!name) throw badRequest("empty_course_name", "课程名不能为空。");
    return createCourse(this.options.db, {
      name,
      description: input.description?.trim() || null,
      ...(input.domain === undefined ? {} : { domain: input.domain }),
    });
  }

  getCourseDetail(courseId: string): { course: Course; documents: Document[] } {
    const course = getCourse(this.options.db, courseId);
    if (!course) throw notFound("course_not_found", `课程不存在：${courseId}`);
    return { course, documents: listDocumentsByCourse(this.options.db, courseId) };
  }

  updateCourse(courseId: string, input: UpdateCourseRequest): Course {
    const existing = getCourse(this.options.db, courseId);
    if (!existing) throw notFound("course_not_found", `课程不存在：${courseId}`);
    const patch: {
      name?: string;
      description?: string | null;
      defaultProcedureId?: string | null;
    } = {};
    if (input.name !== undefined) {
      const name = input.name.trim();
      if (!name) throw badRequest("empty_course_name", "课程名不能为空。");
      patch.name = name;
    }
    if (input.description !== undefined) {
      const trimmed = input.description?.trim() ?? "";
      patch.description = trimmed.length > 0 ? trimmed : null;
    }
    if (input.defaultProcedureId !== undefined) {
      const trimmed = input.defaultProcedureId?.trim() ?? "";
      patch.defaultProcedureId = trimmed.length > 0 ? trimmed : null;
    }
    const updated = updateCourseRow(this.options.db, courseId, patch);
    if (!updated) throw notFound("course_not_found", `课程不存在：${courseId}`);
    return updated;
  }

  getDocument(documentId: string): Document {
    const document = getDocument(this.options.db, documentId);
    if (!document) throw notFound("document_not_found", `文档不存在：${documentId}`);
    return document;
  }

  /**
   * 更新文档元信息（P1.5 Stage 4 / ADR-027 / ADR-031）：
   * - 重命名标题（所有文档类型）；
   * - 为课堂实录（kind=transcript）更新对齐模式（none/single/multi/auto）、单课件或多课件关联；
   * - 若对齐配置发生变化，自动重新入队对齐重索引（旧 active_version 仍保持可检索）。
   */
  updateDocument(documentId: string, input: UpdateDocumentRequest): Document {
    const existing = this.getDocument(documentId);
    const patch: {
      title?: string;
      linkedDocumentId?: string | null;
      alignmentMode?: TranscriptAlignmentMode | null;
      linkedDocumentIds?: readonly string[] | null;
    } = {};
    if (input.title !== undefined) {
      const title = input.title.trim();
      if (!title) throw badRequest("empty_document_title", "文档标题不能为空。");
      patch.title = title;
    }

    let alignmentChanged = false;
    const touchesAlignment =
      input.linkedDocumentId !== undefined ||
      input.alignmentMode !== undefined ||
      input.linkedDocumentIds !== undefined;

    if (touchesAlignment) {
      if (existing.kind !== "transcript") {
        throw badRequest(
          "invalid_linked_document",
          "只有课堂实录（kind=transcript）才支持关联或对齐主课件 PDF。",
        );
      }
      const resolved = this.resolveTranscriptAlignment(existing.courseId, existing.id, {
        requestedMode: input.alignmentMode,
        linkedDocumentId:
          input.linkedDocumentId !== undefined
            ? input.linkedDocumentId
            : input.alignmentMode === undefined
              ? existing.linkedDocumentId
              : null,
        linkedDocumentIds:
          input.linkedDocumentIds !== undefined
            ? input.linkedDocumentIds
            : input.alignmentMode === "multi"
              ? existing.linkedDocumentIds
              : null,
      });

      const prevMode = existing.alignmentMode ?? (existing.linkedDocumentId ? "single" : "none");
      const prevSingle = existing.linkedDocumentId ?? null;
      const prevMultiKey = [...new Set(existing.linkedDocumentIds ?? [])].sort().join(",");
      const nextMultiKey = [...new Set(resolved.linkedDocumentIds ?? [])].sort().join(",");

      alignmentChanged =
        prevMode !== resolved.alignmentMode ||
        prevSingle !== resolved.linkedDocumentId ||
        prevMultiKey !== nextMultiKey;

      patch.alignmentMode = resolved.alignmentMode;
      patch.linkedDocumentId = resolved.linkedDocumentId;
      patch.linkedDocumentIds = resolved.linkedDocumentIds;
    }

    const updated = updateDocumentMeta(this.options.db, documentId, patch);
    if (!updated) throw notFound("document_not_found", `文档不存在：${documentId}`);

    if (alignmentChanged) {
      updateDocumentStatus(this.options.db, updated.id, "queued");
      this.options.queue.enqueue(updated.id);
      return this.getDocument(updated.id);
    }
    return updated;
  }

  /**
   * 第一阶段（流式接盘）：立即把 multipart 文件流经字节限流写入临时文件，
   * 避免 `@fastify/multipart` 在读取后续文本字段（如 `kind` / `linkedDocumentId`）时发生流阻塞。
   */
  async stageUploadFile(input: StageUploadInput): Promise<StagedUpload> {
    const course = getCourse(this.options.db, input.courseId);
    if (!course) {
      input.stream.resume();
      throw notFound("course_not_found", `课程不存在：${input.courseId}`);
    }

    const filename = safeDisplayFilename(input.filename);
    const documentId = newId("doc");
    const coursesDir = this.options.config.paths.coursesDir;
    const rawDir = safeJoin(coursesDir, input.courseId, "raw");
    await mkdir(rawDir, { recursive: true });
    const tempPath = safeJoin(rawDir, `${documentId}.upload`);

    try {
      await pipeline(
        input.stream,
        createByteLimiter(input.maxBytes ?? Number.POSITIVE_INFINITY),
        createWriteStream(tempPath, { flags: "wx" }),
      );
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }

    let cleaned = false;
    return {
      documentId,
      courseId: input.courseId,
      filename,
      tempPath,
      async cleanup() {
        if (cleaned) return;
        cleaned = true;
        await unlink(tempPath).catch(() => undefined);
      },
    };
  }

  /** 第二阶段（校验字段、原子改名并入队摄入）：兼容任意 multipart 字段顺序。 */
  async commitStagedUpload(input: CommitStagedUploadInput): Promise<Document> {
    const { staged } = input;
    const { kind, linkedDocumentId, alignmentMode, linkedDocumentIds } =
      this.resolveUploadKindAndLink({
        courseId: staged.courseId,
        filename: staged.filename,
        requestedKind: input.kind,
        linkedDocumentId: input.linkedDocumentId,
        alignmentMode: input.alignmentMode,
        linkedDocumentIds: input.linkedDocumentIds,
      });

    const coursesDir = this.options.config.paths.coursesDir;
    const rawDir = safeJoin(coursesDir, staged.courseId, "raw");
    const target = safeJoin(rawDir, `${staged.documentId}${extensionForKind(kind, staged.filename)}`);
    await rename(staged.tempPath, target);

    try {
      const document = createDocument(this.options.db, {
        id: staged.documentId,
        courseId: staged.courseId,
        title: input.title?.trim() || defaultTitle(staged.filename, kind),
        kind,
        sourcePath: relative(coursesDir, target).split(sep).join("/"),
        status: "queued",
        linkedDocumentId,
        alignmentMode,
        linkedDocumentIds,
      });
      this.options.queue.enqueue(document.id);
      return document;
    } catch (error) {
      await unlink(target).catch(() => undefined);
      throw error;
    }
  }

  async uploadDocument(input: UploadDocumentInput): Promise<Document> {
    const staged = await this.stageUploadFile({
      courseId: input.courseId,
      filename: input.filename,
      stream: input.stream,
      ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
    });
    try {
      return await this.commitStagedUpload({
        staged,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.kind === undefined ? {} : { kind: input.kind }),
        ...(input.linkedDocumentId === undefined
          ? {}
          : { linkedDocumentId: input.linkedDocumentId }),
        ...(input.alignmentMode === undefined ? {} : { alignmentMode: input.alignmentMode }),
        ...(input.linkedDocumentIds === undefined
          ? {}
          : { linkedDocumentIds: input.linkedDocumentIds }),
      });
    } catch (error) {
      await staged.cleanup();
      throw error;
    }
  }

  private assertValidLinkedPdf(courseId: string, selfId: string | null, pdfId: string): void {
    if (selfId !== null && pdfId === selfId) {
      throw badRequest("invalid_linked_document", "文档不能关联自身。");
    }
    const target = getDocument(this.options.db, pdfId);
    if (!target || target.courseId !== courseId) {
      throw badRequest("invalid_linked_document", "关联的主课件不存在或不属于当前课程。");
    }
    if (target.kind !== "pdf") {
      throw badRequest("invalid_linked_document", "课堂实录只能关联 PDF 主课件。");
    }
  }

  private resolveTranscriptAlignment(
    courseId: string,
    selfId: string | null,
    params: {
      requestedMode?: string;
      linkedDocumentId?: string | null;
      linkedDocumentIds?: readonly string[] | null;
    },
  ): {
    alignmentMode: TranscriptAlignmentMode;
    linkedDocumentId: string | null;
    linkedDocumentIds: string[] | null;
  } {
    const rawMode = params.requestedMode?.trim();
    const single = params.linkedDocumentId?.trim() || null;
    const multi = [
      ...new Set(
        (params.linkedDocumentIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0),
      ),
    ];

    let mode: TranscriptAlignmentMode;
    if (rawMode === "none" || rawMode === "single" || rawMode === "multi" || rawMode === "auto") {
      mode = rawMode;
    } else if (rawMode && rawMode.length > 0) {
      throw badRequest(
        "invalid_alignment_mode",
        `不支持的对齐模式：${rawMode}（仅支持 none / single / multi / auto）。`,
      );
    } else if (multi.length > 0) {
      mode = "multi";
    } else if (single) {
      mode = "single";
    } else {
      mode = "none";
    }

    if (mode === "none" || mode === "auto") {
      return { alignmentMode: mode, linkedDocumentId: null, linkedDocumentIds: null };
    }
    if (mode === "single") {
      if (!single) {
        return { alignmentMode: "none", linkedDocumentId: null, linkedDocumentIds: null };
      }
      this.assertValidLinkedPdf(courseId, selfId, single);
      return { alignmentMode: "single", linkedDocumentId: single, linkedDocumentIds: null };
    }
    // multi
    if (multi.length === 0) {
      if (single) {
        this.assertValidLinkedPdf(courseId, selfId, single);
        return { alignmentMode: "single", linkedDocumentId: single, linkedDocumentIds: null };
      }
      throw badRequest("invalid_linked_document", "多课件对齐模式请至少选择一份 PDF 主课件。");
    }
    for (const id of multi) {
      this.assertValidLinkedPdf(courseId, selfId, id);
    }
    return {
      alignmentMode: "multi",
      linkedDocumentId: multi.length === 1 ? multi[0]! : null,
      linkedDocumentIds: multi,
    };
  }

  private resolveUploadKindAndLink(params: {
    courseId: string;
    filename: string;
    requestedKind?: string;
    linkedDocumentId?: string | null;
    alignmentMode?: string;
    linkedDocumentIds?: readonly string[];
  }): {
    kind: DocumentKind;
    linkedDocumentId: string | null;
    alignmentMode: TranscriptAlignmentMode | null;
    linkedDocumentIds: string[] | null;
  } {
    const requested = params.requestedKind?.trim();
    const linked = params.linkedDocumentId?.trim() || null;

    let kind: DocumentKind;
    if (requested === "transcript") {
      if (!isTranscriptFilename(params.filename)) {
        throw badRequest(
          "unsupported_file_type",
          "课堂实录只支持 .txt / .md / .srt / .vtt 文本或字幕文件。",
        );
      }
      kind = "transcript";
    } else if (requested !== undefined && requested.length > 0) {
      const inferred = kindFromFilename(params.filename);
      if (!inferred || inferred !== requested) {
        throw badRequest(
          "invalid_document_kind",
          `文档类型 ${requested} 非法或与文件扩展名不匹配。`,
        );
      }
      kind = inferred;
    } else {
      const inferred = kindFromFilename(params.filename);
      if (!inferred) {
        throw badRequest(
          "unsupported_file_type",
          "只支持 .pdf / .md / .txt 文件。",
        );
      }
      kind = inferred;
    }

    if (kind !== "transcript") {
      if (linked !== null || params.alignmentMode || (params.linkedDocumentIds?.length ?? 0) > 0) {
        throw badRequest(
          "invalid_linked_document",
          "只有课堂实录（kind=transcript）才支持关联或对齐主课件 PDF。",
        );
      }
      return {
        kind,
        linkedDocumentId: null,
        alignmentMode: null,
        linkedDocumentIds: null,
      };
    }

    const resolved = this.resolveTranscriptAlignment(params.courseId, null, {
      requestedMode: params.alignmentMode,
      linkedDocumentId: linked,
      linkedDocumentIds: params.linkedDocumentIds,
    });
    return {
      kind,
      linkedDocumentId: resolved.linkedDocumentId,
      alignmentMode: resolved.alignmentMode,
      linkedDocumentIds: resolved.linkedDocumentIds,
    };
  }

  reindex(documentId: string, options?: { visionPages?: readonly number[] }): Document {
    const document = this.getDocument(documentId);
    if (options?.visionPages !== undefined) {
      if (options.visionPages.length > 0) {
        if (document.kind !== "pdf") {
          throw badRequest("invalid_vision_pages", "只有 PDF 课件支持指定视觉增强页。");
        }
        if (!this.options.ocr) {
          throw badRequest(
            "vision_not_configured",
            "尚未配置云端视觉模型（llm.vision）或 OCR 已被禁用（ocr.provider=none），无法指定视觉增强页。",
          );
        }
      }
      updateDocumentVisionPages(this.options.db, document.id, options.visionPages);
    }
    // 先回到 queued，前端轮询才能看到重试进行中；旧 active_version 仍可检索。
    updateDocumentStatus(this.options.db, document.id, "queued");
    this.options.queue.enqueue(document.id);
    return this.getDocument(document.id);
  }

  /** 获取文档当前 active_version 的 W1 摘要树状态与两层节点（ADR-014）。 */
  getDocumentSummaries(documentId: string): DocumentSummariesResponse {
    const document = this.getDocument(documentId);
    const nodes = listActiveSummariesByDocument(this.options.db, document.id);
    const documentOverview = nodes.find((node) => node.level === "document") ?? null;
    const sections = nodes.filter((node) => node.level === "section");
    return {
      documentId: document.id,
      activeVersion: document.activeVersion,
      summaryStatus: document.summaryStatus ?? "none",
      summaryError: document.summaryError ?? null,
      documentOverview,
      sections,
    };
  }

  /**
   * 按需触发/重试单个文档当前 active_version 的 W1 摘要树后台构建（ADR-014）：
   * - 必须存在 active_version chunks，否则 409 可读错误；
   * - 已处于 queued / building 时幂等返回当前状态快照，不重复排队。
   */
  summarizeDocument(documentId: string): SummarizeDocumentResponse {
    const document = this.getDocument(documentId);
    const chunkCount = countVersionChunks(this.options.db, document.id, document.activeVersion);
    if (chunkCount <= 0) {
      throw conflict(
        "document_not_ready",
        "文档尚未完成解析与索引，暂无可用文本切片，请等待状态变为「已就绪」后再生成概览。",
      );
    }
    const currentStatus = document.summaryStatus ?? "none";
    if (currentStatus === "queued" || currentStatus === "building") {
      // 确保异常重启或未入队场景下也进入队列，且队列内部按 documentId 去重保持幂等。
      this.options.summaryQueue?.enqueue(document.id);
      return {
        documentId: document.id,
        activeVersion: document.activeVersion,
        summaryStatus: currentStatus,
        summaryError: document.summaryError ?? null,
        queued: false,
      };
    }
    updateDocumentSummaryStatus(this.options.db, document.id, "queued", null);
    this.options.summaryQueue?.enqueue(document.id);
    return {
      documentId: document.id,
      activeVersion: document.activeVersion,
      summaryStatus: "queued",
      summaryError: null,
      queued: true,
    };
  }

  async getPage(documentId: string, page: number): Promise<{ page: number; text: string }> {
    const document = this.getDocument(documentId);
    if (!Number.isInteger(page) || page <= 0) {
      throw badRequest("invalid_page", "页码必须是正整数。");
    }
    const text = await this.options.ingest.readExtractedPage(document.id, page);
    if (text === null) {
      throw notFound("page_not_found", `第 ${page} 页不存在或尚未抽取。`);
    }
    return { page, text };
  }

  async getFile(documentId: string): Promise<{ document: Document; path: string }> {
    const document = this.getDocument(documentId);
    const coursesDir = this.options.config.paths.coursesDir;
    const path = resolve(coursesDir, document.sourcePath);
    assertInside(coursesDir, path);
    try {
      const info = await stat(path);
      if (!info.isFile()) throw new Error("not a file");
    } catch {
      throw notFound("file_not_found", "原始文件不存在，请重新上传。");
    }
    return { document, path };
  }

  /**
   * 删除文档：排队项 → 数据库（chunks / FTS 由 repository 负责）→ 向量缓存 → 磁盘文件。
   * 数据库是唯一真相，因此文件删除失败只记 warning，不回滚已删记录。
   */
  async deleteDocument(documentId: string): Promise<void> {
    const document = this.getDocument(documentId);
    this.options.queue.remove(document.id);
    this.options.summaryQueue?.remove(document.id);
    deleteDocument(this.options.db, document.id);
    this.options.vectorIndex.invalidate(document.id);
    await this.removeDocumentFiles(document);
  }

  /** 删除课程及其全部文档：逐文档清理（含 FTS 行）后再删课程行与课程目录。 */
  async deleteCourse(courseId: string): Promise<void> {
    const course = getCourse(this.options.db, courseId);
    if (!course) throw notFound("course_not_found", `课程不存在：${courseId}`);
    for (const document of listDocumentsByCourse(this.options.db, courseId)) {
      await this.deleteDocument(document.id);
    }
    // sessions.course_id 没有外键，需显式删除；messages 由同时的级联处理。
    deleteSessionsByCourse(this.options.db, courseId);
    deleteCourseRow(this.options.db, courseId);
    try {
      await rm(safeJoin(this.options.config.paths.coursesDir, courseId), {
        recursive: true,
        force: true,
      });
    } catch (error) {
      this.options.logger?.warn(
        { courseId, error: errorMessage(error) },
        "删除课程目录失败",
      );
    }
  }

  private async removeDocumentFiles(document: Document): Promise<void> {
    const coursesDir = this.options.config.paths.coursesDir;
    const targets = [
      resolve(coursesDir, document.sourcePath),
      safeJoin(coursesDir, document.courseId, "extracted", `${document.id}.json`),
    ];
    for (const target of targets) {
      assertInside(coursesDir, target);
      try {
        await rm(target, { force: true });
      } catch (error) {
        this.options.logger?.warn(
          { documentId: document.id, error: errorMessage(error) },
          "删除文档文件失败",
        );
      }
    }
  }
}

function defaultTitle(filename: string, kind: DocumentKind): string {
  const name = basename(filename, extname(filename)).trim();
  if (name) return name.slice(0, 200);
  if (kind === "pdf") return "未命名 PDF";
  if (kind === "transcript") return "未命名课堂实录";
  return "未命名笔记";
}

/** 在写入磁盘前按字节数拦截，避免只依赖 multipart 的截断行为。 */
function createByteLimiter(maxBytes: number): Transform {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      if (total > maxBytes) {
        callback(payloadTooLarge("file_too_large", "文件超过上传大小限制。"));
        return;
      }
      callback(null, chunk);
    },
  });
}
