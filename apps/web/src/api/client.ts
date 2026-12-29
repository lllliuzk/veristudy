import {
  acceptProfileProposalRequestSchema,
  applyNoteProposalResponseSchema,
  chatStreamRequestSchema,
  chunkLookupRequestSchema,
  chunkLookupResponseSchema,
  conceptEventsResponseSchema,
  conceptListResponseSchema,
  conceptResponseSchema,
  conceptSelfCheckRequestSchema,
  conceptSelfCheckResponseSchema,
  courseDetailResponseSchema,
  courseListResponseSchema,
  courseResponseSchema,
  createConceptRequestSchema,
  createCourseRequestSchema,
  createProfileItemRequestSchema,
  createSessionRequestSchema,
  createStudyPlanTaskRequestSchema,
  documentPageResponseSchema,
  documentResponseSchema,
  documentSummariesResponseSchema,
  draftProcedureRequestSchema,
  dueReviewQueueResponseSchema,
  errorResponseSchema,
  evolveProcedureRequestSchema,
  extractConceptsRequestSchema,
  extractConceptsResponseSchema,
  generateStudyPlanRequestSchema,
  learnerProfileItemSchema,
  learnerProfileProposalSchema,
  noteFileResponseSchema,
  noteMountsResponseSchema,
  noteProposalsResponseSchema,
  noteRefineRequestSchema,
  noteRefineResponseSchema,
  noteSnapshotsResponseSchema,
  noteSyncRequestSchema,
  noteSyncResponseSchema,
  noteTreeResponseSchema,
  parseQuestionJsonRequestSchema,
  parseQuestionResponseSchema,
  procedureDetailResponseSchema,
  procedureListResponseSchema,
  procedureProposalListResponseSchema,
  procedureProposalSchema,
  procedureRecordSchema,
  profileOverviewResponseSchema,
  profileProposalListResponseSchema,
  rebalanceStudyPlanRequestSchema,
  reindexDocumentRequestSchema,
  rejectNoteProposalResponseSchema,
  rollbackNoteSnapshotResponseSchema,
  rollbackProcedureRequestSchema,
  saveNoteFileRequestSchema,
  sessionCoachResponseSchema,
  sessionDetailResponseSchema,
  sessionListResponseSchema,
  sessionMemoryResponseSchema,
  sessionResponseSchema,
  sseEventSchema,
  studyPlanDetailResponseSchema,
  studyPlanTaskResponseSchema,
  summarizeDocumentResponseSchema,
  todayOverviewResponseSchema,
  updateCourseRequestSchema,
  updateDocumentRequestSchema,
  updateProfileItemRequestSchema,
  updateSessionRequestSchema,
  updateStudyPlanRequestSchema,
  updateStudyPlanTaskRequestSchema,
  upsertProcedureRequestSchema,
  type AcceptProfileProposalRequest,
  type ApplyNoteProposalResponse,
  type ChatStreamRequest,
  type ChunkHit,
  type CoachState,
  type Concept,
  type ConceptSelfCheckResponse,
  type Course,
  type CourseDetailResponse,
  type CreateConceptRequest,
  type CreateProfileItemRequest,
  type CreateStudyPlanTaskRequest,
  type Document,
  type DocumentPageResponse,
  type DocumentSummariesResponse,
  type DraftProcedureRequest,
  type DueReviewQueueResponse,
  type EvolveProcedureRequest,
  type ExtractConceptsResponse,
  type GenerateStudyPlanRequest,
  type LearnerProfileItem,
  type LearnerProfileProposal,
  type MasteryEvent,
  type NoteFileResponse,
  type NoteMount,
  type NoteProposal,
  type NoteProposalsQuery,
  type NoteRefineRequest,
  type NoteRefineResponse,
  type NoteSnapshot,
  type NoteSyncRequest,
  type NoteSyncResponse,
  type NoteTreeResponse,
  type ProcedureDetailResponse,
  type ProcedureListResponse,
  type ProcedureProposal,
  type ProcedureProposalListResponse,
  type ProcedureProposalStatus,
  type ProcedureRecord,
  type ProfileOverviewResponse,
  type ProfileProposalListResponse,
  type ProfileProposalStatus,
  type Question,
  type RebalanceStudyPlanRequest,
  type RejectNoteProposalResponse,
  type RollbackNoteSnapshotResponse,
  type SaveNoteFileRequest,
  type SelfCheckRating,
  type Session,
  type SessionCognitiveSummary,
  type SessionDetailResponse,
  type SseEvent,
  type StudyPlanDetailResponse,
  type StudyPlanTask,
  type SummarizeDocumentResponse,
  type TodayOverviewResponse,
  type TranscriptAlignmentMode,
  type UpdateCourseRequest,
  type UpdateDocumentRequest,
  type UpdateProfileItemRequest,
  type UpdateStudyPlanRequest,
  type UpdateStudyPlanTaskRequest,
  type UpsertProcedureRequest,
} from "@study-agent/shared";
import type { ZodType } from "zod";

/** 所有前端 HTTP / SSE 访问集中在这里，组件不直接 fetch（docs/AGENTS.md）。 */

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function toApiError(response: Response): Promise<ApiError> {
  try {
    const parsed = errorResponseSchema.safeParse(await response.json());
    if (parsed.success) {
      return new ApiError(parsed.data.error.message, response.status, parsed.data.error.code);
    }
  } catch {
    // 非 JSON 错误体，使用通用文案。
  }
  return new ApiError(`请求失败：HTTP ${response.status}`, response.status, "http_error");
}

export function describeError(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "发生未知错误。";
}

const inflightGetRequests = new Map<string, Promise<unknown>>();

async function requestJson<T>(
  path: string,
  schema: ZodType<T>,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(path, init);
  if (!response.ok) throw await toApiError(response);
  const json: unknown = await response.json();
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`后端响应格式不正确：${parsed.error.issues[0]?.message ?? "未知字段"}`);
  }
  return parsed.data;
}

async function requestRawJson(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch(path, init);
  if (!response.ok) throw await toApiError(response);
  return (await response.json()) as Record<string, unknown>;
}

async function requestVoid(path: string, init?: RequestInit): Promise<void> {
  const response = await fetch(path, init);
  if (!response.ok) throw await toApiError(response);
}

/** 合并同一 URL 的并发幂等 GET 请求，消除切课或 mastery_update 时多组件重复拉取。 */
async function requestDedupedGetJson<T>(
  path: string,
  schema: ZodType<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  const existing = inflightGetRequests.get(path);
  if (existing) {
    return existing as Promise<T>;
  }
  const promise = requestJson(path, schema, { signal }).finally(() => {
    if (inflightGetRequests.get(path) === promise) {
      inflightGetRequests.delete(path);
    }
  });
  inflightGetRequests.set(path, promise);
  return promise;
}

export async function fetchCourses(signal?: AbortSignal): Promise<Course[]> {
  const result = await requestJson("/api/courses", courseListResponseSchema, { signal });
  return result.courses;
}

export async function createCourse(
  name: string,
  description?: string,
): Promise<Course> {
  const body = createCourseRequestSchema.parse({
    name,
    ...(description?.trim() ? { description: description.trim() } : {}),
  });
  const result = await requestJson("/api/courses", courseResponseSchema, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return result.course;
}

export async function fetchCourseDetail(
  courseId: string,
  signal?: AbortSignal,
): Promise<CourseDetailResponse> {
  return requestJson(
    `/api/courses/${encodeURIComponent(courseId)}`,
    courseDetailResponseSchema,
    { signal },
  );
}

/** 更新课程名称或简介（P1.5 Stage 4 / ADR-027）。 */
export async function updateCourse(
  courseId: string,
  input: UpdateCourseRequest,
): Promise<Course> {
  const body = updateCourseRequestSchema.parse(input);
  const result = await requestJson(
    `/api/courses/${encodeURIComponent(courseId)}`,
    courseResponseSchema,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  return result.course;
}

/** 删除课程及其全部文档、会话与索引文件（P1.5 Stage 4 / ADR-027）。 */
export async function deleteCourse(courseId: string): Promise<void> {
  const response = await fetch(`/api/courses/${encodeURIComponent(courseId)}`, {
    method: "DELETE",
  });
  if (!response.ok) throw await toApiError(response);
}

export interface UploadDocumentOptions {
  kind?: "transcript";
  linkedDocumentId?: string;
  alignmentMode?: TranscriptAlignmentMode;
  linkedDocumentIds?: string[];
  title?: string;
}

export async function uploadDocument(
  courseId: string,
  file: File,
  options?: UploadDocumentOptions,
): Promise<Document> {
  const form = new FormData();
  if (options?.kind) form.append("kind", options.kind);
  if (options?.alignmentMode) form.append("alignmentMode", options.alignmentMode);
  if (options?.linkedDocumentId) form.append("linkedDocumentId", options.linkedDocumentId);
  if (options?.linkedDocumentIds && options.linkedDocumentIds.length > 0) {
    form.append("linkedDocumentIds", JSON.stringify(options.linkedDocumentIds));
  }
  if (options?.title?.trim()) form.append("title", options.title.trim());
  form.append("file", file, file.name);
  const result = await requestJson(
    `/api/courses/${encodeURIComponent(courseId)}/documents`,
    documentResponseSchema,
    { method: "POST", body: form },
  );
  return result.document;
}

/** 上传题目文件（PDF / 截图）并解析题干；PDF 支持可选页码范围（ADR-021 / ADR-031）。 */
export async function parseQuestionFile(
  courseId: string,
  file: File,
  options?: { startPage?: number; endPage?: number },
): Promise<Question> {
  const form = new FormData();
  form.append("courseId", courseId);
  if (options?.startPage !== undefined) form.append("startPage", String(options.startPage));
  if (options?.endPage !== undefined) form.append("endPage", String(options.endPage));
  form.append("file", file, file.name);
  const result = await requestJson("/api/questions/parse", parseQuestionResponseSchema, {
    method: "POST",
    body: form,
  });
  return result.question;
}

/** 解析纯文本题目并持久化（P1-2.4 / ADR-021）。 */
export async function parseQuestionText(courseId: string, text: string): Promise<Question> {
  const body = parseQuestionJsonRequestSchema.parse({ courseId, text });
  const result = await requestJson("/api/questions/parse", parseQuestionResponseSchema, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return result.question;
}

export async function fetchDocument(
  documentId: string,
  signal?: AbortSignal,
): Promise<Document> {
  const result = await requestJson(
    `/api/documents/${encodeURIComponent(documentId)}`,
    documentResponseSchema,
    { signal },
  );
  return result.document;
}

/** 原始文档文件 URL（支持 #page=N 供浏览器新窗口兜底打开）。 */
export function documentFileUrl(documentId: string, page?: number): string {
  const base = `/api/documents/${encodeURIComponent(documentId)}/file`;
  return page !== undefined && page > 0 ? `${base}#page=${page}` : base;
}

/** 拉取原始文档二进制（供本地 pdfjs-dist 渲染；失败时透出后端可读 ApiError）。 */
export async function fetchDocumentBinary(
  documentId: string,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  const response = await fetch(documentFileUrl(documentId), { signal });
  if (!response.ok) throw await toApiError(response);
  return response.arrayBuffer();
}

/** 拉取抽取后的单页文本（供 Markdown / 纯文本原文预览与摘句高亮，Stage 3）。 */
export async function fetchDocumentPage(
  documentId: string,
  page: number,
  signal?: AbortSignal,
): Promise<DocumentPageResponse> {
  return requestJson(
    `/api/documents/${encodeURIComponent(documentId)}/pages/${encodeURIComponent(String(page))}`,
    documentPageResponseSchema,
    { signal },
  );
}

export async function reindexDocument(
  documentId: string,
  options?: { visionPages?: number[] },
): Promise<Document> {
  const hasVision = options?.visionPages !== undefined;
  const init: RequestInit = hasVision
    ? {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          reindexDocumentRequestSchema.parse({ visionPages: options.visionPages }),
        ),
      }
    : { method: "POST" };
  const result = await requestJson(
    `/api/documents/${encodeURIComponent(documentId)}/reindex`,
    documentResponseSchema,
    init,
  );
  return result.document;
}

/** 更新文档标题或课堂实录关联主课件 PDF（P1.5 Stage 4 / ADR-027）。 */
export async function updateDocument(
  documentId: string,
  input: UpdateDocumentRequest,
): Promise<Document> {
  const body = updateDocumentRequestSchema.parse(input);
  const result = await requestJson(
    `/api/documents/${encodeURIComponent(documentId)}`,
    documentResponseSchema,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  return result.document;
}

/** 删除单个文档及其索引文件（P1.5 Stage 4 / ADR-027）。 */
export async function deleteDocument(documentId: string): Promise<void> {
  const response = await fetch(`/api/documents/${encodeURIComponent(documentId)}`, {
    method: "DELETE",
  });
  if (!response.ok) throw await toApiError(response);
}

/** 按需触发单个文档的 W1 摘要树后台构建（ADR-014）。 */
export async function triggerDocumentSummary(
  documentId: string,
): Promise<SummarizeDocumentResponse> {
  return requestJson(
    `/api/documents/${encodeURIComponent(documentId)}/summarize`,
    summarizeDocumentResponseSchema,
    { method: "POST" },
  );
}

/** 查询单个文档当前 active_version 的 W1 摘要树状态与节点（ADR-014）。 */
export async function fetchDocumentSummaries(
  documentId: string,
  signal?: AbortSignal,
): Promise<DocumentSummariesResponse> {
  return requestJson(
    `/api/documents/${encodeURIComponent(documentId)}/summaries`,
    documentSummariesResponseSchema,
    { signal },
  );
}

export async function fetchSessions(
  courseId: string,
  signal?: AbortSignal,
): Promise<Session[]> {
  const result = await requestJson(
    `/api/sessions?courseId=${encodeURIComponent(courseId)}`,
    sessionListResponseSchema,
    { signal },
  );
  return result.sessions;
}

export async function createSession(
  input: { courseId?: string; title?: string } = {},
  signal?: AbortSignal,
): Promise<Session> {
  const body = createSessionRequestSchema.parse(input);
  const result = await requestJson("/api/sessions", sessionResponseSchema, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  return result.session;
}

export async function fetchSessionDetail(
  sessionId: string,
  signal?: AbortSignal,
): Promise<SessionDetailResponse> {
  return requestJson(
    `/api/sessions/${encodeURIComponent(sessionId)}`,
    sessionDetailResponseSchema,
    { signal },
  );
}

export async function renameSession(sessionId: string, title: string): Promise<Session> {
  return updateSession(sessionId, { title });
}

/** 更新会话标题或绑定教学流程（ADR-030）。 */
export async function updateSession(
  sessionId: string,
  input: { title?: string; procedureId?: string | null },
): Promise<Session> {
  const body = updateSessionRequestSchema.parse(input);
  const result = await requestJson(
    `/api/sessions/${encodeURIComponent(sessionId)}`,
    sessionResponseSchema,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  return result.session;
}

export async function deleteSession(sessionId: string): Promise<void> {
  const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: "DELETE",
  });
  if (!response.ok) throw await toApiError(response);
}

/** 读取会话当前苏格拉底教练状态（P1-3.4 / ADR-020）。 */
export async function fetchSessionCoachState(
  sessionId: string,
  signal?: AbortSignal,
): Promise<CoachState | null> {
  const result = await requestJson(
    `/api/sessions/${encodeURIComponent(sessionId)}/coach`,
    sessionCoachResponseSchema,
    { signal },
  );
  return result.coachState;
}

/** 读取长会话滑动窗口外结构化认知摘要（P1-4.4 / ADR-023 第 1 条）。 */
export async function fetchSessionMemory(
  sessionId: string,
  signal?: AbortSignal,
): Promise<SessionCognitiveSummary | null> {
  const result = await requestJson(
    `/api/sessions/${encodeURIComponent(sessionId)}/memory`,
    sessionMemoryResponseSchema,
    { signal },
  );
  return result.summary;
}

/** 列出指定课程下的原子概念与实时可提取性（P1-4.4 / ADR-022）。 */
export async function fetchCourseConcepts(
  courseId: string,
  signal?: AbortSignal,
): Promise<Concept[]> {
  const result = await requestDedupedGetJson(
    `/api/courses/${encodeURIComponent(courseId)}/concepts`,
    conceptListResponseSchema,
    signal,
  );
  return result.concepts;
}

/** 手动创建原子概念（P1-4.4 / ADR-022）。 */
export async function createConcept(
  courseId: string,
  input: CreateConceptRequest,
): Promise<Concept> {
  const body = createConceptRequestSchema.parse(input);
  const result = await requestJson(
    `/api/courses/${encodeURIComponent(courseId)}/concepts`,
    conceptResponseSchema,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  return result.concept;
}

/** 从课程资料（W1 摘要树或文档标题）按需抽取原子概念（幂等 upsert，P1-4.4 / ADR-022）。 */
export async function extractCourseConcepts(
  courseId: string,
  documentIds?: string[],
): Promise<ExtractConceptsResponse> {
  const body = extractConceptsRequestSchema.parse(
    documentIds && documentIds.length > 0 ? { documentIds } : {},
  );
  return requestJson(
    `/api/courses/${encodeURIComponent(courseId)}/concepts/extract`,
    extractConceptsResponseSchema,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
}

/** 删除单个原子概念及其证据链（P1-4.4 / ADR-022）。 */
export async function deleteConcept(conceptId: string): Promise<void> {
  const response = await fetch(`/api/concepts/${encodeURIComponent(conceptId)}`, {
    method: "DELETE",
  });
  if (!response.ok) throw await toApiError(response);
}

/** 查询单个原子概念的四级证据审计事件链（P1-4.4 / ADR-022）。 */
export async function fetchConceptEvents(
  conceptId: string,
  signal?: AbortSignal,
): Promise<MasteryEvent[]> {
  const result = await requestJson(
    `/api/concepts/${encodeURIComponent(conceptId)}/events`,
    conceptEventsResponseSchema,
    { signal },
  );
  return result.events;
}

/** 提交原子概念自评（known 写 self_claim 不升 mastered；forgot 记 Again 提前复习，P1-4.4）。 */
export async function submitConceptSelfCheck(
  conceptId: string,
  rating: SelfCheckRating,
  note?: string,
): Promise<ConceptSelfCheckResponse> {
  const body = conceptSelfCheckRequestSchema.parse({
    rating,
    ...(note?.trim() ? { note: note.trim() } : {}),
  });
  return requestJson(
    `/api/concepts/${encodeURIComponent(conceptId)}/self-check`,
    conceptSelfCheckResponseSchema,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
}

/** 获取课程每日到期与薄弱概念复习队列（FSRS-6，P1-4.4 / ADR-022）。 */
export async function fetchDueReviews(
  courseId: string,
  signal?: AbortSignal,
): Promise<DueReviewQueueResponse> {
  return requestDedupedGetJson(
    `/api/courses/${encodeURIComponent(courseId)}/reviews/due`,
    dueReviewQueueResponseSchema,
    signal,
  );
}

/** 列出已配置的受管笔记挂载点（仅逻辑元信息，无绝对路径，P1-3.4 / ADR-019 二期）。 */
export async function fetchNoteMounts(signal?: AbortSignal): Promise<NoteMount[]> {
  const result = await requestJson("/api/notes/mounts", noteMountsResponseSchema, { signal });
  return result.mounts;
}

/** 获取指定挂载点下的受管笔记目录树（P1-3.4 / ADR-019 二期）。 */
export async function fetchNoteTree(
  mountId = "default",
  signal?: AbortSignal,
): Promise<NoteTreeResponse> {
  const params = new URLSearchParams({ mountId });
  return requestJson(`/api/notes/tree?${params.toString()}`, noteTreeResponseSchema, { signal });
}

/** 读取单篇受管笔记正文与 SHA-256 哈希（P1-3.4 / ADR-019 二期）。 */
export async function fetchNoteFile(
  mountId: string,
  path: string,
  signal?: AbortSignal,
): Promise<NoteFileResponse> {
  const params = new URLSearchParams({ mountId, path });
  return requestJson(`/api/notes/file?${params.toString()}`, noteFileResponseSchema, { signal });
}

/** 保存单篇受管笔记（覆盖前服务端自动生成快照，支持 baseHash 乐观锁，P1-3.4）。 */
export async function saveNoteFile(input: SaveNoteFileRequest): Promise<NoteFileResponse> {
  const body = saveNoteFileRequestSchema.parse(input);
  return requestJson("/api/notes/file", noteFileResponseSchema, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** 列出指定笔记文件的历史快照（P1-3.4 / ADR-019 二期）。 */
export async function fetchNoteSnapshots(
  mountId: string,
  path: string,
  signal?: AbortSignal,
): Promise<NoteSnapshot[]> {
  const params = new URLSearchParams({ mountId, path });
  const result = await requestJson(
    `/api/notes/snapshots?${params.toString()}`,
    noteSnapshotsResponseSchema,
    { signal },
  );
  return result.snapshots;
}

/** 可逆回滚至指定历史快照（服务端回滚前会先备份当前版本，P1-3.4）。 */
export async function rollbackNoteSnapshot(
  snapshotId: string,
): Promise<RollbackNoteSnapshotResponse> {
  return requestJson(
    `/api/notes/snapshots/${encodeURIComponent(snapshotId)}/rollback`,
    rollbackNoteSnapshotResponseSchema,
    { method: "POST" },
  );
}

/** 列出 Agent 触发的受保护笔记 Diff 提案（P1-3.4 / ADR-019 二期）。 */
export async function fetchNoteProposals(
  query?: NoteProposalsQuery,
  signal?: AbortSignal,
): Promise<NoteProposal[]> {
  const params = new URLSearchParams();
  if (query?.status) params.set("status", query.status);
  if (query?.sessionId) params.set("sessionId", query.sessionId);
  const suffix = params.toString() ? `?${params.toString()}` : "";
  const result = await requestJson(`/api/notes/proposals${suffix}`, noteProposalsResponseSchema, {
    signal,
  });
  return result.proposals;
}

/** 确认应用单条笔记 Diff 提案（若期间文件被修改，服务端返回 409 proposal_stale）。 */
export async function applyNoteProposal(proposalId: string): Promise<ApplyNoteProposalResponse> {
  return requestJson(
    `/api/notes/proposals/${encodeURIComponent(proposalId)}/apply`,
    applyNoteProposalResponseSchema,
    { method: "POST" },
  );
}

/** 拒绝单条笔记 Diff 提案（磁盘原文件不受影响）。 */
export async function rejectNoteProposal(proposalId: string): Promise<RejectNoteProposalResponse> {
  return requestJson(
    `/api/notes/proposals/${encodeURIComponent(proposalId)}/reject`,
    rejectNoteProposalResponseSchema,
    { method: "POST" },
  );
}

/** 按 SHA-256 幂等同步指定挂载点的笔记至目标课程索引（P1-3.4）。 */
export async function syncNotesToCourse(input: NoteSyncRequest): Promise<NoteSyncResponse> {
  const body = noteSyncRequestSchema.parse(input);
  return requestJson("/api/notes/sync", noteSyncResponseSchema, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** 笔记选区 AI 协同精修：结合课程依据生成 Unified Diff 提案（P1.5 Stage 5 / ADR-027）。 */
export async function refineNoteSelection(
  input: NoteRefineRequest,
): Promise<NoteRefineResponse> {
  const body = noteRefineRequestSchema.parse(input);
  return requestJson("/api/notes/refine", noteRefineResponseSchema, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** 批量回查历史消息的 active_version 存活依据片段（P1.5 Stage 5 / ADR-027）。 */
export async function lookupChunks(
  courseId: string,
  chunkIds: readonly string[],
  signal?: AbortSignal,
): Promise<ChunkHit[]> {
  if (chunkIds.length === 0) return [];
  const body = chunkLookupRequestSchema.parse({
    courseId,
    chunkIds: [...chunkIds].slice(0, 60),
  });
  const result = await requestJson("/api/chunks/lookup", chunkLookupResponseSchema, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  return result.hits;
}

/**
 * 读取 POST SSE 流。事件按 docs/DESIGN.md §10.3 校验后再交给 UI，
 * 避免后端协议变化时静默渲染半截内容。
 */
export async function streamChat(
  input: ChatStreamRequest,
  onEvent: (event: SseEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const body = chatStreamRequestSchema.parse(input);
  const response = await fetch("/api/chat/stream", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) throw await toApiError(response);
  if (!response.body) throw new Error("浏览器不支持流式响应。");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const dispatch = (block: string): void => {
    const lines = block.split(/\r?\n/u);
    let eventName = "";
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (!eventName || dataLines.length === 0) return;
    let data: unknown;
    try {
      data = JSON.parse(dataLines.join("\n"));
    } catch {
      return;
    }
    if (eventName === "token") {
      const tokenText = (data as { text?: unknown } | null)?.text;
      if (typeof tokenText === "string") {
        onEvent({ event: "token", data: { text: tokenText } });
      }
      return;
    }
    const parsed = sseEventSchema.safeParse({ event: eventName, data });
    if (parsed.success) onEvent(parsed.data);
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary).replace(/\r\n/gu, "\n").trim();
        buffer = buffer.slice(boundary + 2);
        if (block && !block.startsWith(":")) dispatch(block);
        boundary = buffer.indexOf("\n\n");
      }
    }
    buffer += decoder.decode();
    const rest = buffer.trim();
    if (rest && !rest.startsWith(":")) dispatch(rest);
  } finally {
    reader.releaseLock();
  }
}

/** 返回客户端本地日历日 `YYYY-MM-DD` 与 `tzOffset`（东八区为 `-480`），避免 UTC 跨日错位（ADR-028）。 */
export function getClientLocalDateParams(now: Date = new Date()): {
  date: string;
  tzOffset: number;
} {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return {
    date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    tzOffset: now.getTimezoneOffset(),
  };
}

/** 跨课程「今日总览」：待办任务 + FSRS 到期队列 + 今日已学汇总（ADR-028）。 */
export async function fetchTodayOverview(
  signal?: AbortSignal,
): Promise<TodayOverviewResponse> {
  const { date, tzOffset } = getClientLocalDateParams();
  const query = new URLSearchParams({ date, tzOffset: String(tzOffset) });
  return requestDedupedGetJson(
    `/api/today?${query.toString()}`,
    todayOverviewResponseSchema,
    signal,
  );
}

/** 获取指定课程学习计划详情与今日排期（读取时自动幂等顺延逾期任务，ADR-028）。 */
export async function fetchCoursePlan(
  courseId: string,
  signal?: AbortSignal,
): Promise<StudyPlanDetailResponse> {
  const { date, tzOffset } = getClientLocalDateParams();
  const query = new URLSearchParams({ date, tzOffset: String(tzOffset) });
  return requestJson(
    `/api/courses/${encodeURIComponent(courseId)}/plan?${query.toString()}`,
    studyPlanDetailResponseSchema,
    { signal },
  );
}

/** 生成或重建课程级学习计划（ADR-028）。 */
export async function generateCoursePlan(
  courseId: string,
  input: Omit<GenerateStudyPlanRequest, "date" | "tzOffset" | "restDates"> & {
    restDates?: string[];
    date?: string;
    tzOffset?: number;
  },
): Promise<StudyPlanDetailResponse> {
  const local = getClientLocalDateParams();
  const body = generateStudyPlanRequestSchema.parse({
    ...input,
    restDates: input.restDates ?? [],
    date: input.date ?? local.date,
    tzOffset: input.tzOffset ?? local.tzOffset,
  });
  return requestJson(
    `/api/courses/${encodeURIComponent(courseId)}/plan/generate`,
    studyPlanDetailResponseSchema,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
}

/** 更新课程学习计划参数（目标、截止日、预算、节奏、休息日等，ADR-028）。 */
export async function updateCoursePlan(
  courseId: string,
  input: UpdateStudyPlanRequest,
): Promise<StudyPlanDetailResponse> {
  const local = getClientLocalDateParams();
  const body = updateStudyPlanRequestSchema.parse({
    ...input,
    date: input.date ?? local.date,
    tzOffset: input.tzOffset ?? local.tzOffset,
  });
  return requestJson(
    `/api/courses/${encodeURIComponent(courseId)}/plan`,
    studyPlanDetailResponseSchema,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
}

/** 触发课程计划动态重排（切换节奏、标记今日休息、延长截止日，ADR-028）。 */
export async function rebalanceCoursePlan(
  courseId: string,
  input: RebalanceStudyPlanRequest = {},
): Promise<StudyPlanDetailResponse> {
  const local = getClientLocalDateParams();
  const body = rebalanceStudyPlanRequestSchema.parse({
    ...input,
    date: input.date ?? local.date,
    tzOffset: input.tzOffset ?? local.tzOffset,
  });
  return requestJson(
    `/api/courses/${encodeURIComponent(courseId)}/plan/rebalance`,
    studyPlanDetailResponseSchema,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
}

/** 删除课程当前学习计划（ADR-028）。 */
export async function deleteCoursePlan(courseId: string): Promise<void> {
  const response = await fetch(`/api/courses/${encodeURIComponent(courseId)}/plan`, {
    method: "DELETE",
  });
  if (!response.ok) throw await toApiError(response);
}

/** 手动向课程计划新增一条任务（ADR-028）。 */
export async function createPlanTask(
  courseId: string,
  input: CreateStudyPlanTaskRequest,
): Promise<StudyPlanTask> {
  const body = createStudyPlanTaskRequestSchema.parse(input);
  const result = await requestJson(
    `/api/courses/${encodeURIComponent(courseId)}/plan/tasks`,
    studyPlanTaskResponseSchema,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  return result.task;
}

/** 更新单条学习计划任务（ADR-028：手动勾选 done 绝不虚增概念掌握度）。 */
export async function updatePlanTask(
  taskId: string,
  input: UpdateStudyPlanTaskRequest,
): Promise<StudyPlanTask> {
  const body = updateStudyPlanTaskRequestSchema.parse(input);
  const result = await requestJson(
    `/api/plan-tasks/${encodeURIComponent(taskId)}`,
    studyPlanTaskResponseSchema,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  return result.task;
}

/** 删除单条学习计划任务（ADR-028）。 */
export async function deletePlanTask(taskId: string): Promise<void> {
  const response = await fetch(`/api/plan-tasks/${encodeURIComponent(taskId)}`, {
    method: "DELETE",
  });
  if (!response.ok) throw await toApiError(response);
}

// ============================================================================
// ADR-029 跨课程全局用户长期画像 API
// ============================================================================

export async function fetchProfileOverview(
  signal?: AbortSignal,
): Promise<ProfileOverviewResponse> {
  return requestJson("/api/profile", profileOverviewResponseSchema, { signal });
}

export async function createProfileItem(
  input: CreateProfileItemRequest,
): Promise<LearnerProfileItem> {
  const body = createProfileItemRequestSchema.parse(input);
  const data = await requestRawJson("/api/profile/items", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return learnerProfileItemSchema.parse(data.item);
}

export async function updateProfileItem(
  id: string,
  input: UpdateProfileItemRequest,
): Promise<LearnerProfileItem> {
  const body = updateProfileItemRequestSchema.parse(input);
  const data = await requestRawJson(`/api/profile/items/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return learnerProfileItemSchema.parse(data.item);
}

export async function deleteProfileItem(id: string): Promise<void> {
  await requestVoid(`/api/profile/items/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export async function fetchProfileProposals(
  status?: ProfileProposalStatus,
  signal?: AbortSignal,
): Promise<ProfileProposalListResponse> {
  const qs = status ? `?status=${encodeURIComponent(status)}` : "";
  return requestJson(`/api/profile/proposals${qs}`, profileProposalListResponseSchema, {
    signal,
  });
}

export async function acceptProfileProposal(
  id: string,
  input: AcceptProfileProposalRequest = {},
): Promise<{ proposal: LearnerProfileProposal; item: LearnerProfileItem | null }> {
  const body = acceptProfileProposalRequestSchema.parse(input);
  const data = await requestRawJson(
    `/api/profile/proposals/${encodeURIComponent(id)}/accept`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  return {
    proposal: learnerProfileProposalSchema.parse(data.proposal),
    item: data.item ? learnerProfileItemSchema.parse(data.item) : null,
  };
}

export async function rejectProfileProposal(id: string): Promise<LearnerProfileProposal> {
  const data = await requestRawJson(
    `/api/profile/proposals/${encodeURIComponent(id)}/reject`,
    { method: "POST" },
  );
  return learnerProfileProposalSchema.parse(data.proposal);
}

// ============================================================================
// ADR-030 可版本化演进的 Procedure 流程记忆 API
// ============================================================================

export async function fetchProcedures(signal?: AbortSignal): Promise<ProcedureListResponse> {
  return requestJson("/api/procedures", procedureListResponseSchema, { signal });
}

export async function fetchProcedureDetail(
  id: string,
  courseId?: string,
  signal?: AbortSignal,
): Promise<ProcedureDetailResponse> {
  const qs = courseId ? `?courseId=${encodeURIComponent(courseId)}` : "";
  return requestJson(
    `/api/procedures/${encodeURIComponent(id)}${qs}`,
    procedureDetailResponseSchema,
    { signal },
  );
}

export async function fetchProcedureProposals(
  options: { procedureId?: string; status?: ProcedureProposalStatus } = {},
  signal?: AbortSignal,
): Promise<ProcedureProposalListResponse> {
  const params = new URLSearchParams();
  if (options.procedureId) params.set("procedureId", options.procedureId);
  if (options.status) params.set("status", options.status);
  const qs = params.toString() ? `?${params.toString()}` : "";
  return requestJson(
    `/api/procedures/proposals${qs}`,
    procedureProposalListResponseSchema,
    { signal },
  );
}

export async function saveProcedure(
  id: string,
  input: UpsertProcedureRequest,
): Promise<ProcedureRecord> {
  const body = upsertProcedureRequestSchema.parse(input);
  const data = await requestRawJson(`/api/procedures/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return procedureRecordSchema.parse(data.procedure);
}

export async function deleteProcedure(id: string): Promise<void> {
  await requestVoid(`/api/procedures/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export async function draftProcedure(
  input: DraftProcedureRequest,
): Promise<ProcedureProposal> {
  const body = draftProcedureRequestSchema.parse(input);
  const data = await requestRawJson("/api/procedures/draft", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return procedureProposalSchema.parse(data.proposal);
}

export async function evolveProcedure(
  id: string,
  input: EvolveProcedureRequest,
): Promise<ProcedureProposal> {
  const body = evolveProcedureRequestSchema.parse(input);
  const data = await requestRawJson(`/api/procedures/${encodeURIComponent(id)}/evolve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return procedureProposalSchema.parse(data.proposal);
}

export async function applyProcedureProposal(
  proposalId: string,
): Promise<{ proposal: ProcedureProposal; procedure: ProcedureRecord }> {
  const data = await requestRawJson(
    `/api/procedures/proposals/${encodeURIComponent(proposalId)}/apply`,
    { method: "POST" },
  );
  return {
    proposal: procedureProposalSchema.parse(data.proposal),
    procedure: procedureRecordSchema.parse(data.procedure),
  };
}

export async function rejectProcedureProposal(
  proposalId: string,
): Promise<ProcedureProposal> {
  const data = await requestRawJson(
    `/api/procedures/proposals/${encodeURIComponent(proposalId)}/reject`,
    { method: "POST" },
  );
  return procedureProposalSchema.parse(data.proposal);
}

export async function rollbackProcedure(
  id: string,
  targetVersion: number,
): Promise<ProcedureRecord> {
  const body = rollbackProcedureRequestSchema.parse({ targetVersion });
  const data = await requestRawJson(`/api/procedures/${encodeURIComponent(id)}/rollback`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return procedureRecordSchema.parse(data.procedure);
}
