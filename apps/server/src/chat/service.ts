import { readFile } from "node:fs/promises";

import type {
  ChatMode,
  ChatModelRole,
  ChunkHit,
  Citation,
  CoachAction,
  CoachState,
  Concept,
  ContextDocumentSummary,
  DocumentSummaryOverview,
  GroundingPolicy,
  NotesWorkspaceContext,
  OutlineSkeleton,
  PageFocusContext,
  Session,
  SessionCognitiveSummary,
  SseEvent,
} from "@study-agent/shared";
import { getDomainPack } from "@study-agent/shared";

import { ContextBuilder } from "../context/builder.js";
import { resolveChatRoleConfig, type AppConfig } from "../config/schema.js";
import type { Db } from "../db/connection.js";
import {
  appendMessage,
  createSession,
  deleteSession as deleteSessionRow,
  getActiveHitMetadata,
  getCoachState,
  getConcept,
  getCourse,
  getDocument,
  getQuestion,
  getSession,
  getSessionCognitiveSummary,
  listActiveChunksByPageRange,
  listDocumentsByCourse,
  listIndexedDocumentsByCourse,
  listMessages,
  listSessions,
  updateSession as updateSessionRow,
  updateSessionTitle,
} from "../db/index.js";
import type { JsonlLogger } from "../logging/jsonl.js";
import { createNoopJsonlLogger } from "../logging/jsonl.js";
import type { LlmClient } from "../llm/types.js";
import type { MemoryService } from "../memory/service.js";
import type { ProfileExtractQueue } from "../memory/profile-extractor.js";
import type { ProfileService } from "../memory/profile-service.js";
import {
  sliceHistoryAfterSummary,
  type SessionSummaryQueue,
} from "../memory/session-summary.js";
import type { NotesService } from "../notes/service.js";
import type { PlanService } from "../plan/service.js";
import type { ProcedureService } from "../procedures/service.js";
import type { Retriever } from "../retrieval/retriever.js";
import {
  buildOutlineHits,
  buildOutlineSkeleton,
  collectSkeletonChunkIds,
} from "../retrieval/outline.js";
import { REFUSAL_COPY, validateAnswer } from "../retrieval/citation.js";
import { badRequest, conflict, notFound } from "../utils/errors.js";
import type { Logger } from "../utils/logger.js";
import { errorMessage, noopLogger } from "../utils/logger.js";
import { safeJoin } from "../utils/paths.js";
import { mapHitIds, writeAnswerAuditLog } from "./answer-log.js";
import { CitationStreamParser, parseCitationsWithOffsets } from "./citation-parser.js";
import { executeCoachTurn } from "./coach-turn.js";
import {
  attachAlignedCompanionSlides,
  buildValidationPool,
  isSolveFollowUpTurn,
  loadActiveEvidenceHits,
  loadDocumentSummaryOverviews,
  mergeChunkHits,
  summarizeSessionTitle,
} from "./evidence.js";
import {
  MAX_STORED_EVIDENCE_CHUNKS,
  buildStoredEvidenceIds,
  condenseFollowUpQuery,
  findLastAssistantEvidenceIds,
} from "./follow-up.js";
import { classifyIntent, matchOutlineDocumentIds, selectChatRole } from "./intent.js";
import type { ChatEngine, ChatEngineFactory } from "./types.js";

export { isSolveFollowUpTurn, selectChatRole };

export interface ChatStreamInput {
  sessionId?: string;
  courseId: string;
  message: string;
  documentIds?: readonly string[];
  /** 可选按请求覆盖依据策略（ADR-015），缺省取 `config.answer.groundingPolicy`。 */
  groundingPolicy?: GroundingPolicy;
  /** 交互模式（Stage 4 / ADR-020），缺省 `"chat"`。 */
  mode?: ChatMode;
  /** P1-3（ADR-020）：仅 `mode === "coach"` 生效的显式动作/逃生阀。 */
  coachAction?: CoachAction;
  /** P1-4（ADR-022）：可选绑定目标原子概念 ID（复习队列一键切入 coach 抽查与闭环回写）。 */
  conceptId?: string;
  /** 可选按请求手动覆盖快/慢思考角色路由（ADR-023 第 3 条）。 */
  thinking?: ChatModelRole;
  /** 可选：显式指定本轮教学流程 ID（传 `"none"` 可禁用，ADR-030）。 */
  procedureId?: string;
  /** 可选：主动看课真实页码锚定范围（ADR-031 / I-52）。 */
  pageRange?: {
    documentId: string;
    pageStart: number;
    pageEnd: number;
  };
  /** 可选：通过 POST /api/questions/parse 解析入库的题目 ID（P1-2 / ADR-021）。 */
  questionId?: string;
}

export type SseSink = (event: SseEvent) => void;

export interface ChatServiceOptions {
  db: Db;
  config: AppConfig;
  retriever: Retriever;
  engineFactory: ChatEngineFactory;
  /** 可选 chat client：当 `retrieval.condenseFollowUp === "llm"` 或 coach critic 时使用（ADR-018 / ADR-020）。 */
  chatClient?: LlmClient;
  /** 可选记忆服务（P1-4 / ADR-022）：未传时向后兼容，不读写概念掌握度。 */
  memory?: MemoryService;
  /** 可选跨课程全局用户长期画像服务（ADR-029）。 */
  profile?: ProfileService;
  /** 可选全局画像异步抽取队列（ADR-029）。 */
  profileExtractQueue?: ProfileExtractQueue;
  /** 可选教学流程记忆服务（ADR-030）。 */
  procedures?: ProcedureService;
  /** 可选受保护个人笔记服务（P1.5 / ADR-025）：未传时跳过动态笔记工作区提示注入。 */
  notes?: NotesService;
  /** 可选学习计划服务（ADR-028）：未传时跳过计划快照注入与自动核销。 */
  plans?: PlanService;
  /** 可选异步长会话认知摘要队列（P1-4 / ADR-023 第 1 条）：未传时跳过后台压缩。 */
  sessionSummaryQueue?: SessionSummaryQueue;
  /** 可选抽取页面读取回调（复用 IngestService LRU 缓存）；未传时回退读取磁盘缓存。 */
  readExtractedPage?: (documentId: string, page: number) => Promise<string | null>;
  logger?: Logger;
  jsonl?: JsonlLogger;
  contextBuilder?: ContextBuilder;
}

export interface SessionDetail {
  session: Session;
  messages: ReturnType<typeof listMessages>;
}

/**
 * 会话编排：意图路由 →（检索 / 大纲 / 直答）→ ContextBuilder → Pi/引擎（流式）
 * → 回合级引用校验 → 落库 → 回执。
 *
 * 同一会话同时只允许一个回答（docs/DESIGN.md §10）。
 */
export class ChatService {
  private readonly logger: Logger;
  private readonly jsonl: JsonlLogger;
  private readonly contextBuilder: ContextBuilder;
  private readonly active = new Map<string, ChatEngine>();
  private readonly inFlight = new Set<string>();

  constructor(private readonly options: ChatServiceOptions) {
    this.logger = options.logger ?? noopLogger;
    this.jsonl = options.jsonl ?? createNoopJsonlLogger();
    this.contextBuilder = options.contextBuilder ?? new ContextBuilder();
  }

  listSessions(courseId?: string): Session[] {
    return listSessions(this.options.db, courseId).map(toSession);
  }

  getSessionDetail(sessionId: string): SessionDetail {
    const session = getSession(this.options.db, sessionId);
    if (!session) throw notFound("session_not_found", `会话不存在：${sessionId}`);
    return {
      session: toSession(session),
      messages: listMessages(this.options.db, sessionId),
    };
  }

  getCoachState(sessionId: string): CoachState | null {
    const session = getSession(this.options.db, sessionId);
    if (!session) throw notFound("session_not_found", `会话不存在：${sessionId}`);
    return getCoachState(this.options.db, sessionId);
  }

  getSessionMemory(sessionId: string): {
    sessionId: string;
    summary: SessionCognitiveSummary | null;
  } {
    const session = getSession(this.options.db, sessionId);
    if (!session) throw notFound("session_not_found", `会话不存在：${sessionId}`);
    return {
      sessionId,
      summary: getSessionCognitiveSummary(this.options.db, sessionId),
    };
  }

  validateConceptScope(courseId: string, conceptId: string | undefined): Concept | null {
    if (conceptId === undefined) return null;
    const concept = getConcept(this.options.db, conceptId);
    if (!concept) {
      throw notFound("concept_not_found", `原子概念不存在：${conceptId}`);
    }
    if (concept.courseId !== courseId) {
      throw badRequest("concept_course_mismatch", "指定的原子概念不属于当前课程。");
    }
    return concept;
  }

  lookupActiveChunks(courseId: string, chunkIds: readonly string[]): ChunkHit[] {
    if (!getCourse(this.options.db, courseId)) {
      throw notFound("course_not_found", `课程不存在：${courseId}`);
    }
    if (chunkIds.length === 0) return [];
    const metadataList = getActiveHitMetadata(this.options.db, chunkIds, courseId);
    const byId = new Map(metadataList.map((item) => [item.chunkId, item]));
    const hits: ChunkHit[] = [];
    const seen = new Set<string>();
    for (const id of chunkIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const meta = byId.get(id);
      if (!meta) continue;
      hits.push({ ...meta, score: 1, matchedBy: "rrf" });
    }
    return hits;
  }

  createSession(
    input: { courseId?: string; title?: string; procedureId?: string | null } = {},
  ): Session {
    if (input.courseId && !getCourse(this.options.db, input.courseId)) {
      throw notFound("course_not_found", `课程不存在：${input.courseId}`);
    }
    return toSession(
      createSession(this.options.db, {
        courseId: input.courseId ?? null,
        title: input.title ?? null,
        procedureId: input.procedureId ?? null,
      }),
    );
  }

  updateSession(
    sessionId: string,
    patch: { title?: string; procedureId?: string | null },
  ): Session {
    const normalizedPatch: { title?: string; procedureId?: string | null } = {};
    if (patch.title !== undefined) {
      const normalized = patch.title.trim();
      if (!normalized) {
        throw badRequest("invalid_session_title", "会话标题不能为空。");
      }
      normalizedPatch.title = normalized;
    }
    if (patch.procedureId !== undefined) {
      const trimmed = patch.procedureId?.trim() ?? "";
      normalizedPatch.procedureId = trimmed.length > 0 ? trimmed : null;
    }
    const updated = updateSessionRow(this.options.db, sessionId, normalizedPatch);
    if (!updated) {
      throw notFound("session_not_found", `会话不存在：${sessionId}`);
    }
    return toSession(updated);
  }

  renameSession(sessionId: string, title: string): Session {
    return this.updateSession(sessionId, { title });
  }

  deleteSession(sessionId: string): void {
    const activeEngine = this.active.get(sessionId);
    if (activeEngine) {
      activeEngine.abort();
    }
    this.options.sessionSummaryQueue?.remove(sessionId);
    const removed = deleteSessionRow(this.options.db, sessionId);
    if (!removed) {
      throw notFound("session_not_found", `会话不存在：${sessionId}`);
    }
  }

  async streamAnswer(
    input: ChatStreamInput,
    sink: SseSink,
    signal?: AbortSignal,
  ): Promise<void> {
    const startedAt = Date.now();
    const message = input.message.trim();
    if (!message) throw badRequest("empty_message", "消息不能为空。");

    const course = getCourse(this.options.db, input.courseId);
    if (!course) throw notFound("course_not_found", `课程不存在：${input.courseId}`);

    let session = input.sessionId ? getSession(this.options.db, input.sessionId) : null;
    if (input.sessionId && !session) {
      throw notFound("session_not_found", `会话不存在：${input.sessionId}`);
    }
    if (session && session.courseId !== null && session.courseId !== input.courseId) {
      throw conflict("session_course_mismatch", "会话不属于当前课程。");
    }

    const docsToCheck = [
      ...(input.documentIds ?? []),
      ...(input.pageRange ? [input.pageRange.documentId] : []),
    ];
    this.validateDocuments(input.courseId, docsToCheck);
    const requestedConcept = this.validateConceptScope(input.courseId, input.conceptId);
    if (input.questionId !== undefined) {
      const question = getQuestion(this.options.db, input.questionId);
      if (!question || question.courseId !== input.courseId) {
        throw badRequest("invalid_question", "指定的题目不存在或不属于当前课程。");
      }
    }
    if (!session) {
      session = createSession(this.options.db, {
        courseId: input.courseId,
        title: summarizeSessionTitle(message),
      });
    }
    if (this.inFlight.has(session.id)) {
      throw conflict("answer_in_progress", "当前会话已有回答正在生成，请稍后再试。");
    }
    this.inFlight.add(session.id);

    const timings = { retrievalMs: 0, generationMs: 0, validationMs: 0 };
    let firstTokenMs: number | null = null;
    let engine: ChatEngine | null = null;
    try {
      const history = listMessages(this.options.db, session.id);
      const rawSessionSummary = getSessionCognitiveSummary(this.options.db, session.id);
      const { history: contextHistory, summary: activeSessionSummary } =
        sliceHistoryAfterSummary(history, rawSessionSummary);
      const learnerSnapshot = this.options.memory?.buildLearnerSnapshot(
        input.courseId,
        input.documentIds,
      );
      const studyPlanSnapshot = this.options.plans?.buildStudyPlanSnapshot(input.courseId);
      const globalProfile = this.options.profile?.buildGlobalProfileSnapshot();

      // 并行启动笔记目录上下文构建，避免在检索之前阻塞首字延迟
      const notesContextPromise: Promise<NotesWorkspaceContext | undefined> = this.options.notes
        ? this.options.notes.buildContextForCourse(course.name).catch((error) => {
            this.logger.warn(
              { sessionId: session!.id, error: errorMessage(error) },
              "构造笔记工作区动态上下文失败，已跳过",
            );
            return undefined;
          })
        : Promise.resolve(undefined);

      if (!session.title || session.title.trim().length === 0) {
        session =
          updateSessionTitle(this.options.db, session.id, summarizeSessionTitle(message)) ??
          session;
      }
      const mode: ChatMode = input.mode ?? "chat";
      const userMessageId = appendMessage(this.options.db, {
        sessionId: session.id,
        role: "user",
        content: message,
        mode,
      });

      const indexedDocuments = listIndexedDocumentsByCourse(this.options.db, {
        courseId: input.courseId,
        ...(input.documentIds === undefined ? {} : { documentIds: input.documentIds }),
      });
      const documentSummaries: ContextDocumentSummary[] = indexedDocuments.map((doc) => ({
        documentId: doc.id,
        title: doc.title,
        pageCount: doc.pageCount,
        kind: doc.kind,
        ...(doc.linkedDocumentId !== undefined ? { linkedDocumentId: doc.linkedDocumentId } : {}),
      }));

      const decision = classifyIntent(message, {
        documentTitles: documentSummaries.map((doc) => doc.title),
        mode,
      });
      const domainPack = getDomainPack(course.domain);
      const groundingPolicy: GroundingPolicy =
        input.groundingPolicy ?? this.options.config.answer.groundingPolicy;

      if (mode === "coach") {
        const activeSessionId = session.id;
        engine = await executeCoachTurn(
          {
            db: this.options.db,
            config: this.options.config,
            retriever: this.options.retriever,
            engineFactory: this.options.engineFactory,
            contextBuilder: this.contextBuilder,
            ...(this.options.chatClient === undefined ? {} : { chatClient: this.options.chatClient }),
            ...(this.options.memory === undefined ? {} : { memory: this.options.memory }),
            ...(this.options.procedures === undefined ? {} : { procedures: this.options.procedures }),
            ...(this.options.plans === undefined ? {} : { plans: this.options.plans }),
            logger: this.logger,
            jsonl: this.jsonl,
            loadAnchoredPageEvidence: (cId, range) => this.loadAnchoredPageEvidence(cId, range),
            maybeEnqueueSessionSummary: (sId) => this.maybeEnqueueSessionSummary(sId),
            maybeEnqueueProfileExtract: (sId, mId, text) =>
              this.maybeEnqueueProfileExtract(sId, mId, text),
          },
          {
            input,
            course,
            session,
            sessionId: activeSessionId,
            userMessageId,
            message,
            history,
            contextHistory,
            activeSessionSummary,
            learnerSnapshot,
            studyPlanSnapshot,
            globalProfile,
            notesContextPromise,
            requestedConcept,
            documentSummaries,
            domainPack,
            groundingPolicy,
            decision,
            startedAt,
            timings,
            sink,
            ...(signal === undefined ? {} : { signal }),
            onEngineChange: (nextEngine) => {
              engine = nextEngine;
              if (nextEngine) {
                this.active.set(activeSessionId, nextEngine);
              } else {
                this.active.delete(activeSessionId);
              }
            },
          },
        );
        return;
      }

      const prevEvidenceIds = findLastAssistantEvidenceIds(history);
      const prevEvidenceHits = loadActiveEvidenceHits(
        this.options.db,
        input.courseId,
        prevEvidenceIds,
        input.documentIds,
      );
      const solveFollowUp = isSolveFollowUpTurn({
        mode,
        history,
        message,
        ...(input.questionId === undefined ? {} : { questionId: input.questionId }),
      });

      sink({ event: "status", data: { phase: "retrieving" } });
      const retrievalStarted = Date.now();
      let hits: ChunkHit[] = [];
      let outlineSkeleton: OutlineSkeleton[] = [];
      let outlineSummaries: DocumentSummaryOverview[] = [];
      let documentSummariesCompact = false;
      let focusedDocumentTitles: string[] | undefined;
      let reusedPreviousEvidence = false;
      let condensed = false;
      let condensedQueryHash: string | undefined;
      let searchQuery = message;
      const retrievalWarnings: string[] = [];
      let reranked = false;
      let rawRetrievalHitsCount = 0;
      let retrievalTopScore: number | undefined;
      let pageFocus: PageFocusContext | undefined;

      if (input.pageRange) {
        const anchored = await this.loadAnchoredPageEvidence(input.courseId, input.pageRange);
        hits = anchored.hits;
        pageFocus = anchored.pageFocus;
        rawRetrievalHitsCount = hits.length;
      } else if (
        decision.intent === "direct" &&
        (decision.reason === "follow_up" || decision.reason === "continue")
      ) {
        if (prevEvidenceHits.length > 0) {
          hits = prevEvidenceHits;
          reusedPreviousEvidence = true;
        }
      } else if (decision.intent === "outline") {
        let outlineDocumentIds = input.documentIds;
        if (outlineDocumentIds === undefined && documentSummaries.length > 1) {
          const matchedIds = matchOutlineDocumentIds(message, documentSummaries);
          if (matchedIds.length > 0 && matchedIds.length < documentSummaries.length) {
            outlineDocumentIds = matchedIds;
            focusedDocumentTitles = documentSummaries
              .filter((doc) => matchedIds.includes(doc.documentId))
              .map((doc) => doc.title);
          }
        }
        const singleFocused =
          (outlineDocumentIds !== undefined && outlineDocumentIds.length <= 2) ||
          documentSummaries.length === 1;
        const outlineScope = {
          courseId: input.courseId,
          ...(outlineDocumentIds === undefined ? {} : { documentIds: outlineDocumentIds }),
        };
        outlineSkeleton = buildOutlineSkeleton(this.options.db, outlineScope);
        hits = buildOutlineHits(
          this.options.db,
          outlineScope,
          singleFocused ? { sectionChars: 240 } : {},
        );
        outlineSummaries = loadDocumentSummaryOverviews(
          this.options.db,
          input.courseId,
          documentSummaries,
          outlineDocumentIds,
        );
        if (hits.length === 0 && outlineSkeleton.length === 0) {
          retrievalWarnings.push("课程还没有可用的章节大纲，请先上传并完成解析。");
        }
      } else if (decision.intent === "retrieve") {
        let effectiveDocumentIds = input.documentIds;
        if (mode === "solve" && !solveFollowUp) {
          searchQuery = message;
        } else {
          const condensedResult = await condenseFollowUpQuery({
            message,
            history,
            mode: this.options.config.retrieval.condenseFollowUp,
            documents: documentSummaries,
            ...(this.options.chatClient === undefined
              ? {}
              : { chatClient: this.options.chatClient }),
            ...(signal === undefined ? {} : { signal }),
          });
          searchQuery = condensedResult.query;
          condensed = condensedResult.condensed;
          if (condensed) {
            condensedQueryHash = condensedResult.queryHash;
          }
          if (effectiveDocumentIds === undefined && condensedResult.targetDocumentIds) {
            effectiveDocumentIds = condensedResult.targetDocumentIds;
          } else if (
            effectiveDocumentIds === undefined &&
            condensedResult.matchedSectionTitle &&
            prevEvidenceHits.length > 0 &&
            documentSummaries.length > 1
          ) {
            const prevDocIds = [...new Set(prevEvidenceHits.map((hit) => hit.documentId))];
            if (prevDocIds.length === 1) {
              effectiveDocumentIds = prevDocIds;
            }
          }
        }
        let retrieval = await this.options.retriever.search({
          courseId: input.courseId,
          query: searchQuery,
          ...(effectiveDocumentIds === undefined ? {} : { documentIds: effectiveDocumentIds }),
          purpose: "pre",
          signal,
          onPhase: (phase) => sink({ event: "status", data: { phase } }),
        });
        if (
          retrieval.hits.length === 0 &&
          input.documentIds === undefined &&
          effectiveDocumentIds !== undefined
        ) {
          retrieval = await this.options.retriever.search({
            courseId: input.courseId,
            query: searchQuery,
            purpose: "pre",
            signal,
            onPhase: (phase) => sink({ event: "status", data: { phase } }),
          });
        }
        rawRetrievalHitsCount = retrieval.hits.length;
        retrievalTopScore = retrieval.hits[0]?.score;
        hits = attachAlignedCompanionSlides(
          this.options.db,
          input.courseId,
          retrieval.hits,
          input.documentIds,
        );
        if (solveFollowUp && prevEvidenceHits.length > 0) {
          hits = mergeChunkHits(hits, prevEvidenceHits);
          reusedPreviousEvidence = true;
        }
        const summaryCandidateDocIds = [
          ...new Set([...(effectiveDocumentIds ?? []), ...hits.map((hit) => hit.documentId)]),
        ].slice(0, 3);
        if (summaryCandidateDocIds.length > 0) {
          const compactOverviews = loadDocumentSummaryOverviews(
            this.options.db,
            input.courseId,
            documentSummaries,
            summaryCandidateDocIds,
          );
          if (compactOverviews.length > 0) {
            outlineSummaries = compactOverviews;
            documentSummariesCompact = true;
          }
        }
        reranked = retrieval.reranked;
        retrievalWarnings.push(...retrieval.warnings);
      }
      timings.retrievalMs = Date.now() - retrievalStarted;
      if (decision.intent !== "direct" || reusedPreviousEvidence) {
        sink({ event: "sources", data: { hits } });
      }

      const usedSummaryTree = outlineSummaries.length > 0;
      const [activeProcedure, notesContext] = await Promise.all([
        this.options.procedures
          ? this.options.procedures.resolveForTurn({
              course,
              session,
              ...(input.procedureId !== undefined
                ? { requestedProcedureId: input.procedureId }
                : {}),
              mode,
              intent: decision.intent,
              coachRevealCitations: true,
            })
          : Promise.resolve(undefined),
        notesContextPromise,
      ]);

      const context = this.contextBuilder.build({
        domainPack,
        courseId: input.courseId,
        groundingPolicy,
        mode,
        ...(solveFollowUp ? { solveFollowUp: true } : {}),
        ...(documentSummaries.length > 0 ? { documents: documentSummaries } : {}),
        ...(focusedDocumentTitles && focusedDocumentTitles.length > 0
          ? { focusedDocumentTitles }
          : {}),
        ...(outlineSummaries.length > 0 ? { documentSummaries: outlineSummaries } : {}),
        ...(documentSummariesCompact ? { documentSummariesCompact: true } : {}),
        ...(outlineSkeleton.length > 0 ? { outlineSkeleton } : {}),
        ...(learnerSnapshot ? { learnerSnapshot } : {}),
        ...(studyPlanSnapshot ? { studyPlanSnapshot } : {}),
        ...(globalProfile ? { globalProfile } : {}),
        ...(activeProcedure ? { procedure: activeProcedure } : {}),
        ...(pageFocus ? { pageFocus } : {}),
        ...(notesContext ? { notesContext } : {}),
        ...(activeSessionSummary ? { sessionSummary: activeSessionSummary } : {}),
        retrieved: hits,
        history: contextHistory,
        userMessage: message,
      });

      const topScore = retrievalTopScore ?? hits[0]?.score;
      const weakTopScoreThreshold = this.options.config.retrieval.rerankWeakTopScore;
      const weakByScore =
        reranked &&
        weakTopScoreThreshold !== null &&
        (topScore === undefined || topScore < weakTopScoreThreshold);
      const effectiveHitCount =
        decision.intent === "retrieve" ? rawRetrievalHitsCount : hits.length;
      const weakRetrieval =
        !pageFocus &&
        decision.intent === "retrieve" &&
        (effectiveHitCount < this.options.config.retrieval.weakHitThreshold || weakByScore);
      const enableCourseSearch = weakRetrieval;
      const chatRole = selectChatRole({
        intent: decision.intent,
        mode,
        ...(input.thinking === undefined ? {} : { requestedThinking: input.thinking }),
      });

      sink({ event: "status", data: { phase: "generating" } });
      engine = await this.options.engineFactory({
        courseId: input.courseId,
        sessionId: session.id,
        documentIds: input.documentIds,
        enableCourseSearch,
        chatRole,
        prefetched: { query: searchQuery, hits },
        onNoteProposal: (proposal) => {
          sink({
            event: "note_proposal",
            data: {
              proposalId: proposal.id,
              mountId: proposal.mountId,
              relativePath: proposal.relativePath,
              summary: proposal.summary,
              diffText: proposal.diffText,
            },
          });
        },
        onToolActivity: (activity) => {
          sink({ event: "tool_activity", data: activity });
        },
      });
      this.active.set(session.id, engine);
      const abortHandler = (): void => engine?.abort();
      signal?.addEventListener("abort", abortHandler, { once: true });
      signal?.throwIfAborted();

      let streamedDelta = false;
      const streamParser = new CitationStreamParser();
      const emitToken = (text: string): void => {
        if (!text) return;
        if (firstTokenMs === null) firstTokenMs = Date.now() - startedAt;
        sink({ event: "token", data: { text } });
      };
      const pushToken = (delta: string): void => {
        emitToken(streamParser.feed(delta).text);
      };
      const generationStarted = Date.now();
      let result;
      try {
        result = await engine.run({
          systemPrompt: context.systemPrompt,
          history: context.messages.slice(0, -1),
          userMessage: context.messages.at(-1)?.content ?? message,
          signal,
          onTextDelta: (delta: string) => {
            if (delta.length > 0) streamedDelta = true;
            pushToken(delta);
          },
        });
      } finally {
        signal?.removeEventListener("abort", abortHandler);
      }
      timings.generationMs = Date.now() - generationStarted;

      signal?.throwIfAborted();
      sink({ event: "status", data: { phase: "validating" } });
      const validationStarted = Date.now();

      if (!streamedDelta) {
        pushToken(result.text);
      }
      const tail = streamParser.finish().text;
      if (tail) emitToken(tail);

      const stopReason =
        result.stopReason ?? (result.truncated === true ? "length" : "stop");
      const truncated = result.truncated === true || stopReason === "length";
      const authoritative = parseCitationsWithOffsets(result.text);
      const skeletonChunkIds = collectSkeletonChunkIds(outlineSkeleton);
      const carriedEvidenceChunkIds =
        decision.intent === "retrieve" && (mode !== "solve" || solveFollowUp)
          ? prevEvidenceHits.map((hit) => hit.chunkId)
          : [];
      const turnHits = buildValidationPool(
        this.options.db,
        input.courseId,
        hits,
        result.toolHits ?? [],
        [...skeletonChunkIds, ...carriedEvidenceChunkIds],
      );
      const isPureDirect = decision.intent === "direct" && !reusedPreviousEvidence;
      const validation = validateAnswer(
        { answer: authoritative.text, citations: authoritative.citations },
        turnHits,
        {
          groundingPolicy,
          minSegmentChars: this.options.config.answer.minSegmentChars,
          ...(isPureDirect ? { allowUncited: true } : {}),
          ...(truncated ? { truncated: true } : {}),
        },
      );

      const resolvedModel =
        result.model ?? resolveChatRoleConfig(this.options.config.llm, chatRole).model;

      if (validation.emptyAnswer) {
        timings.validationMs = Date.now() - validationStarted;
        sink({ event: "error", data: { message: validation.answer } });
        writeAnswerAuditLog(this.jsonl, {
          sessionId: session.id,
          courseId: input.courseId,
          messageId: null,
          mode,
          chatRole,
          model: resolvedModel,
          intent: decision.intent,
          intentReason: decision.reason,
          groundingPolicy,
          weakRetrieval,
          courseSearchEnabled: enableCourseSearch,
          reranked,
          hitChunkIds: mapHitIds(hits),
          toolHitChunkIds: mapHitIds(result.toolHits),
          citedChunkIds: [],
          totalCitationClaims: authoritative.citations.length,
          rejectedCitations: validation.rejectedCitations,
          grounding: validation.grounding,
          refused: validation.refused,
          notFound: validation.notFound,
          emptyAnswer: true,
          stopReason,
          truncated,
          condensed,
          ...(condensedQueryHash ? { condensedQueryHash } : {}),
          ...(reusedPreviousEvidence ? { reusedPreviousEvidence: true } : {}),
          ...(context.outlinePageCoverage === undefined
            ? {}
            : { outlinePageCoverage: context.outlinePageCoverage }),
          usedSummaryTree,
          warnings: [...retrievalWarnings, ...context.warnings, ...validation.warnings],
          timings: { ...timings, totalMs: Date.now() - startedAt },
          firstTokenMs,
          usage: result.usage,
        });
        return;
      }

      const answer = validation.refused ? REFUSAL_COPY : validation.answer;
      const citations: Citation[] = validation.refused ? [] : validation.citations;
      const persistedSegments =
        isPureDirect || validation.refused || validation.segments.length === 0
          ? null
          : validation.segments;
      const storedEvidenceIds = buildStoredEvidenceIds(
        citations,
        turnHits,
        MAX_STORED_EVIDENCE_CHUNKS,
      );
      const messageId = appendMessage(this.options.db, {
        sessionId: session.id,
        role: "assistant",
        content: answer,
        citations,
        grounding: validation.grounding,
        segments: persistedSegments,
        evidenceChunkIds: storedEvidenceIds.length > 0 ? storedEvidenceIds : null,
        stopReason,
        mode,
      });
      timings.validationMs = Date.now() - validationStarted;

      if (
        this.options.memory &&
        !isPureDirect &&
        !validation.refused &&
        !validation.notFound
      ) {
        const exposureChunkIds = [...new Set(citations.map((citation) => citation.chunkId))];
        if (exposureChunkIds.length > 0) {
          try {
            this.options.memory.recordExposure({
              courseId: input.courseId,
              chunkIds: exposureChunkIds,
              sessionId: session.id,
              messageId,
            });
          } catch (error) {
            this.logger.warn(
              { sessionId: session.id, error: errorMessage(error) },
              "记录概念 exposure 事件失败",
            );
          }
        }
      }

      if (
        this.options.plans &&
        !isPureDirect &&
        !validation.refused &&
        !validation.notFound &&
        citations.length > 0
      ) {
        try {
          this.options.plans.reconcileDocumentProgress({
            courseId: input.courseId,
            citations,
          });
        } catch (error) {
          this.logger.warn(
            { sessionId: session.id, error: errorMessage(error) },
            "自动推进学习计划阅读进度失败",
          );
        }
      }

      for (const citation of citations) {
        sink({ event: "citation", data: { citation } });
      }
      sink({
        event: "done",
        data: {
          messageId,
          grounding: validation.grounding,
          sessionId: session.id,
          answer,
          refused: validation.refused,
          ...(persistedSegments ? { segments: persistedSegments } : {}),
          notFound: validation.notFound,
          truncated,
          mode,
        },
      });

      writeAnswerAuditLog(this.jsonl, {
        sessionId: session.id,
        courseId: input.courseId,
        messageId,
        mode,
        ...(input.questionId ? { questionId: input.questionId } : {}),
        chatRole,
        model: resolvedModel,
        intent: decision.intent,
        intentReason: decision.reason,
        groundingPolicy,
        weakRetrieval,
        courseSearchEnabled: enableCourseSearch,
        reranked,
        hitChunkIds: mapHitIds(hits),
        toolHitChunkIds: mapHitIds(result.toolHits),
        citedChunkIds: citations.map((citation) => citation.chunkId),
        totalCitationClaims: authoritative.citations.length,
        rejectedCitations: validation.rejectedCitations,
        grounding: validation.grounding,
        refused: validation.refused,
        notFound: validation.notFound,
        segments: validation.segments,
        stopReason,
        truncated,
        condensed,
        ...(condensedQueryHash ? { condensedQueryHash } : {}),
        ...(reusedPreviousEvidence ? { reusedPreviousEvidence: true } : {}),
        ...(context.outlinePageCoverage === undefined
          ? {}
          : { outlinePageCoverage: context.outlinePageCoverage }),
        usedSummaryTree,
        warnings: [...retrievalWarnings, ...context.warnings, ...validation.warnings],
        timings: { ...timings, totalMs: Date.now() - startedAt },
        firstTokenMs,
        usage: result.usage,
      });
      this.maybeEnqueueSessionSummary(session.id);
      this.maybeEnqueueProfileExtract(session.id, userMessageId, message);
    } catch (error) {
      const detail = errorMessage(error);
      this.logger.warn({ sessionId: session.id, error: detail }, "回答生成失败");
      throw error;
    } finally {
      this.inFlight.delete(session.id);
      if (engine) {
        this.active.delete(session.id);
        await engine.dispose().catch(() => undefined);
      }
    }
  }

  /**
   * 主动看课真实页码锚定（ADR-031 / I-52）：
   * 优先复用注入的 `readExtractedPage`（带 LRU 缓存），缺失时回退读取磁盘抽取缓存。
   */
  private async loadAnchoredPageEvidence(
    courseId: string,
    pageRange: { documentId: string; pageStart: number; pageEnd: number },
  ): Promise<{ hits: ChunkHit[]; pageFocus: PageFocusContext }> {
    const doc = getDocument(this.options.db, pageRange.documentId);
    const title = doc?.title ?? pageRange.documentId;
    const metas = listActiveChunksByPageRange(this.options.db, {
      courseId,
      documentId: pageRange.documentId,
      pageStart: pageRange.pageStart,
      pageEnd: pageRange.pageEnd,
      includeAlignedTranscripts: true,
      limit: 12,
    });
    const hits: ChunkHit[] = metas.map((meta) => ({
      ...meta,
      score: 1,
      matchedBy: "read_page",
    }));

    let exactPageText: string | null = null;
    let sparsePage = false;
    if (pageRange.pageStart === pageRange.pageEnd && doc) {
      if (this.options.readExtractedPage) {
        exactPageText = await this.options.readExtractedPage(doc.id, pageRange.pageStart);
      } else {
        try {
          const extractedPath = safeJoin(
            this.options.config.paths.coursesDir,
            doc.courseId,
            "extracted",
            `${doc.id}.json`,
          );
          const raw = await readFile(extractedPath, "utf8");
          const parsed = JSON.parse(raw) as {
            pages?: { page?: number; text?: string }[];
          };
          const found = parsed.pages?.find((p) => p.page === pageRange.pageStart);
          if (found && typeof found.text === "string") {
            exactPageText = found.text;
          }
        } catch {
          // 抽取缓存缺失时静默降级为仅 chunk 锚定
        }
      }
      if (exactPageText !== null) {
        sparsePage = exactPageText.replace(/\s+/gu, "").length < 30;
      }
    }

    return {
      hits,
      pageFocus: {
        documentTitle: title,
        pageStart: pageRange.pageStart,
        pageEnd: pageRange.pageEnd,
        ...(exactPageText !== null ? { exactPageText, sparsePage } : {}),
      },
    };
  }

  /** 进程退出 / 测试清理。 */
  abortAll(): void {
    for (const engine of this.active.values()) engine.abort();
    this.active.clear();
  }

  private maybeEnqueueProfileExtract(
    sessionId: string,
    messageId: string,
    userMessage: string,
  ): void {
    if (!this.options.profileExtractQueue) return;
    try {
      this.options.profileExtractQueue.maybeEnqueue({
        sessionId,
        messageId,
        userMessage,
      });
    } catch (error) {
      this.logger.warn(
        { sessionId, error: errorMessage(error) },
        "触发全局画像异步提取入队失败",
      );
    }
  }

  private maybeEnqueueSessionSummary(sessionId: string): void {
    if (!this.options.sessionSummaryQueue) return;
    try {
      this.options.sessionSummaryQueue.maybeEnqueue(sessionId);
    } catch (error) {
      this.logger.warn(
        { sessionId, error: errorMessage(error) },
        "触发长会话认知摘要入队失败",
      );
    }
  }

  private validateDocuments(
    courseId: string,
    documentIds: readonly string[] | undefined,
  ): void {
    if (!documentIds || documentIds.length === 0) return;
    const courseDocIds = new Set(listDocumentsByCourse(this.options.db, courseId).map((d) => d.id));
    for (const documentId of documentIds) {
      if (!courseDocIds.has(documentId)) {
        throw badRequest("document_scope_invalid", `文档不属于当前课程：${documentId}`);
      }
    }
  }
}

function toSession(record: ReturnType<typeof getSession> & object): Session {
  return {
    id: record.id,
    courseId: record.courseId,
    title: record.title,
    procedureId: record.procedureId ?? null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}
