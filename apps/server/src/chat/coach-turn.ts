import type {
  ChatModelRole,
  ChunkHit,
  Citation,
  CoachTurnMeta,
  Concept,
  ContextDocumentSummary,
  DomainPack,
  GlobalProfileSnapshot,
  Grounding,
  GroundingPolicy,
  LearnerSnapshot,
  MasteryUpdateEventData,
  NotesWorkspaceContext,
  PageFocusContext,
  Procedure,
  SessionCognitiveSummary,
  StudyPlanContextSnapshot,
} from "@study-agent/shared";

import type { ContextBuilder } from "../context/builder.js";
import { resolveChatRoleConfig, type AppConfig } from "../config/schema.js";
import type { Db } from "../db/connection.js";
import {
  appendMessage,
  getCoachState,
  getConcept,
  listMasteryEventsByConcept,
  upsertCoachState,
  type getCourse,
  type getSession,
  type listMessages,
} from "../db/index.js";
import type { JsonlLogger } from "../logging/jsonl.js";
import type { LlmClient } from "../llm/types.js";
import type { MemoryService } from "../memory/service.js";
import type { PlanService } from "../plan/service.js";
import type { ProcedureService } from "../procedures/service.js";
import type { Retriever } from "../retrieval/retriever.js";
import { REFUSAL_COPY, validateAnswer } from "../retrieval/citation.js";
import type { Logger } from "../utils/logger.js";
import { errorMessage } from "../utils/logger.js";
import { mapHitIds, writeAnswerAuditLog } from "./answer-log.js";
import { CitationStreamParser, parseCitationsWithOffsets } from "./citation-parser.js";
import {
  computeNextCoachState,
  evaluateCoachDraft,
  resolveCoachAction,
  type CoachCriticResult,
  type CoachStateSnapshot,
  type CoachStateTransition,
} from "./coach.js";
import {
  attachAlignedCompanionSlides,
  buildValidationPool,
  loadActiveEvidenceHits,
  mergeChunkHits,
  mergeChunkIds,
  summarizeSessionTitle,
} from "./evidence.js";
import {
  MAX_STORED_EVIDENCE_CHUNKS,
  buildStoredEvidenceIds,
  condenseFollowUpQuery,
  findLastAssistantMessage,
} from "./follow-up.js";
import { selectChatRole, type classifyIntent } from "./intent.js";
import type { ChatStreamInput, SseSink } from "./service.js";
import type { ChatEngine, ChatEngineFactory } from "./types.js";

export interface CoachTurnDeps {
  db: Db;
  config: AppConfig;
  retriever: Retriever;
  engineFactory: ChatEngineFactory;
  contextBuilder: ContextBuilder;
  chatClient?: LlmClient;
  memory?: MemoryService;
  procedures?: ProcedureService;
  plans?: PlanService;
  logger: Logger;
  jsonl: JsonlLogger;
  loadAnchoredPageEvidence: (
    courseId: string,
    pageRange: { documentId: string; pageStart: number; pageEnd: number },
  ) => Promise<{ hits: ChunkHit[]; pageFocus: PageFocusContext }>;
  maybeEnqueueSessionSummary: (sessionId: string) => void;
  maybeEnqueueProfileExtract: (
    sessionId: string,
    messageId: string,
    userMessage: string,
  ) => void;
}

export interface CoachTurnParams {
  input: ChatStreamInput;
  course: ReturnType<typeof getCourse> & object;
  session: ReturnType<typeof getSession> & object;
  sessionId: string;
  userMessageId: string;
  message: string;
  history: ReturnType<typeof listMessages>;
  contextHistory: ReturnType<typeof listMessages>;
  activeSessionSummary: SessionCognitiveSummary | null;
  learnerSnapshot: LearnerSnapshot | undefined;
  studyPlanSnapshot: StudyPlanContextSnapshot | undefined;
  globalProfile: GlobalProfileSnapshot | undefined;
  notesContextPromise: Promise<NotesWorkspaceContext | undefined>;
  requestedConcept: Concept | null;
  documentSummaries: ContextDocumentSummary[];
  domainPack: DomainPack;
  groundingPolicy: GroundingPolicy;
  decision: ReturnType<typeof classifyIntent>;
  startedAt: number;
  timings: { retrievalMs: number; generationMs: number; validationMs: number };
  sink: SseSink;
  signal?: AbortSignal;
  onEngineChange: (engine: ChatEngine | null) => void;
}

/**
 * 苏格拉底教练模式完整编排（ADR-020 / ADR-025）：
 * - 隐藏阶段（`diagnose / probe / hint / stretch`）：不发 `sources` 原文，缓冲草稿经规则+`fastChat` Critic 审查重写后输出；
 * - 若 Critic 判定本轮通关（`resolved`），当轮立即切回显式引用复盘并下发完整 `sources` 与校验 `citation`；
 * - 逃生阀 `reveal` 直接进入 `revealed` 显式引用复盘并记录 `used_escape_hatch = 1`。
 */
export async function executeCoachTurn(
  deps: CoachTurnDeps,
  params: CoachTurnParams,
): Promise<ChatEngine | null> {
  const {
    input,
    course,
    session,
    sessionId,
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
    signal,
    onEngineChange,
  } = params;

  const coachConfig = deps.config.coach;
  const existingState = getCoachState(deps.db, sessionId);
  const coachAction = resolveCoachAction(message, input.coachAction);

  const conceptSwitched =
    input.conceptId !== undefined &&
    existingState !== null &&
    existingState.conceptId !== input.conceptId;

  const startFreshTopic =
    !existingState ||
    coachAction === "reset" ||
    conceptSwitched ||
    ((existingState.stage === "resolved" || existingState.stage === "revealed") &&
      coachAction === "answer");

  const activeConceptId: string | null = startFreshTopic
    ? (input.conceptId ?? null)
    : (input.conceptId ?? existingState?.conceptId ?? null);
  const activeConcept =
    activeConceptId !== null
      ? requestedConcept?.id === activeConceptId
        ? requestedConcept
        : getConcept(deps.db, activeConceptId)
      : null;

  const workingState: CoachStateSnapshot = startFreshTopic
    ? {
        stage: "diagnose",
        stuckCount: 0,
        hintCount: 0,
        stretchCount: 0,
        usedEscapeHatch: false,
        lastOutcome: null,
      }
    : {
        stage: existingState.stage,
        stuckCount: existingState.stuckCount,
        hintCount: existingState.hintCount,
        stretchCount: existingState.stretchCount,
        usedEscapeHatch: existingState.usedEscapeHatch,
        lastOutcome: existingState.lastOutcome,
      };

  const targetTopic = startFreshTopic
    ? (activeConcept?.title ?? summarizeSessionTitle(message))
    : (existingState?.targetTopic ?? activeConcept?.title ?? summarizeSessionTitle(message));
  const questionId = startFreshTopic
    ? (input.questionId ?? null)
    : (input.questionId ?? existingState?.questionId ?? null);
  const priorAnchorIds = startFreshTopic ? [] : (existingState?.anchorChunkIds ?? []);

  const turnState: CoachStateTransition =
    coachAction === "reveal" || coachAction === "hint" || coachAction === "reset"
      ? computeNextCoachState(workingState, {
          action: coachAction,
          config: coachConfig,
          isInitialTurn: startFreshTopic,
        })
      : { ...workingState, revealCitations: false };

  // 1. 检索并沿用/合并锚定依据（绑定概念时优先并入该概念关联的 active_version chunkIds，ADR-022）
  sink({ event: "status", data: { phase: "retrieving" } });
  const retrievalStarted = Date.now();
  const conceptAnchorHits =
    activeConcept && activeConcept.chunkIds.length > 0
      ? loadActiveEvidenceHits(
          deps.db,
          input.courseId,
          activeConcept.chunkIds,
          input.documentIds,
        )
      : [];
  const priorAnchorHits = loadActiveEvidenceHits(
    deps.db,
    input.courseId,
    priorAnchorIds,
    input.documentIds,
  );
  const anchorHits = mergeChunkHits(conceptAnchorHits, priorAnchorHits);

  let hits: ChunkHit[] = [];
  let searchQuery = message;
  let condensed = false;
  let condensedQueryHash: string | undefined;
  let reranked = false;
  const retrievalWarnings: string[] = [];
  let pageFocus: PageFocusContext | undefined;

  if (input.pageRange) {
    const anchored = await deps.loadAnchoredPageEvidence(input.courseId, input.pageRange);
    hits = mergeChunkHits(anchored.hits, priorAnchorHits);
    pageFocus = anchored.pageFocus;
    searchQuery = `${anchored.pageFocus.documentTitle} p.${anchored.pageFocus.pageStart}`;
  } else if ((coachAction === "hint" || coachAction === "reveal") && anchorHits.length > 0) {
    hits = anchorHits;
    searchQuery = targetTopic || message;
  } else {
    if (!startFreshTopic) {
      const condensedResult = await condenseFollowUpQuery({
        message,
        history,
        mode: deps.config.retrieval.condenseFollowUp,
        documents: documentSummaries,
        ...(deps.chatClient === undefined ? {} : { chatClient: deps.chatClient }),
        ...(signal === undefined ? {} : { signal }),
      });
      searchQuery = condensedResult.query;
      condensed = condensedResult.condensed;
      if (condensed) condensedQueryHash = condensedResult.queryHash;
    }
    const retrieval = await deps.retriever.search({
      courseId: input.courseId,
      query: searchQuery,
      documentIds: input.documentIds,
      purpose: "pre",
      signal,
      onPhase: (phase) => sink({ event: "status", data: { phase } }),
    });
    const enrichedHits = attachAlignedCompanionSlides(
      deps.db,
      input.courseId,
      retrieval.hits,
      input.documentIds,
    );
    hits = mergeChunkHits(conceptAnchorHits, mergeChunkHits(enrichedHits, priorAnchorHits));
    reranked = retrieval.reranked;
    retrievalWarnings.push(...retrieval.warnings);
  }
  timings.retrievalMs = Date.now() - retrievalStarted;

  let mergedAnchorIds = mergeChunkIds(
    hits.map((hit) => hit.chunkId),
    priorAnchorIds,
    MAX_STORED_EVIDENCE_CHUNKS,
  );

  const topScore = hits[0]?.score;
  const weakTopScoreThreshold = deps.config.retrieval.rerankWeakTopScore;
  const weakByScore =
    reranked &&
    weakTopScoreThreshold !== null &&
    (topScore === undefined || topScore < weakTopScoreThreshold);
  const weakRetrieval =
    !pageFocus &&
    (hits.length < deps.config.retrieval.weakHitThreshold || weakByScore);
  const enableCourseSearch = weakRetrieval;
  const hiddenChatRole = selectChatRole({
    intent: decision.intent,
    mode: "coach",
    coachHiddenTurn: true,
    ...(input.thinking === undefined ? {} : { requestedThinking: input.thinking }),
  });
  const revealChatRole = selectChatRole({
    intent: decision.intent,
    mode: "coach",
    coachHiddenTurn: false,
    ...(input.thinking === undefined ? {} : { requestedThinking: input.thinking }),
  });
  const targetMisconceptions = collectCoachTargetMisconceptions({
    db: deps.db,
    activeSessionSummary,
    activeConcept,
  });
  const previousCoachQuestion = startFreshTopic
    ? undefined
    : (findLastAssistantMessage(history) ?? undefined);
  const recentTurnsSummary = startFreshTopic
    ? undefined
    : formatRecentCoachTurnsSummary(history);
  const conceptCheckpoints = activeConcept
    ? activeConcept.description
      ? `${activeConcept.title}：${activeConcept.description}`
      : activeConcept.title
    : undefined;

  let currentEngine: ChatEngine | null = null;
  let firstTokenMs: number | null = null;

  const emitToken = (text: string): void => {
    if (!text) return;
    if (firstTokenMs === null) firstTokenMs = Date.now() - startedAt;
    sink({ event: "token", data: { text } });
  };

  const runEngineOnce = async (paramsRun: {
    role: ChatModelRole;
    systemPrompt: string;
    historyMessages: ReturnType<ContextBuilder["build"]>["messages"];
    userPrompt: string;
    streamToClient: boolean;
    streamParser?: CitationStreamParser;
  }) => {
    if (currentEngine) {
      onEngineChange(null);
      await currentEngine.dispose().catch(() => undefined);
      currentEngine = null;
    }
    currentEngine = await deps.engineFactory({
      courseId: input.courseId,
      sessionId,
      documentIds: input.documentIds,
      enableCourseSearch,
      chatRole: paramsRun.role,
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
    onEngineChange(currentEngine);
    const abortHandler = (): void => currentEngine?.abort();
    signal?.addEventListener("abort", abortHandler, { once: true });
    signal?.throwIfAborted();

    let streamedDelta = false;
    const genStarted = Date.now();
    try {
      const result = await currentEngine.run({
        systemPrompt: paramsRun.systemPrompt,
        history: paramsRun.historyMessages,
        userMessage: paramsRun.userPrompt,
        signal,
        ...(paramsRun.streamToClient && paramsRun.streamParser
          ? {
              onTextDelta: (delta: string) => {
                if (delta.length > 0) streamedDelta = true;
                emitToken(paramsRun.streamParser!.feed(delta).text);
              },
            }
          : {}),
      });
      timings.generationMs += Date.now() - genStarted;
      return { result, streamedDelta };
    } finally {
      signal?.removeEventListener("abort", abortHandler);
    }
  };

  const runRevealPass = async (
    finalStage: "resolved" | "revealed",
    finalState: CoachStateTransition,
    critic: CoachCriticResult | null,
  ): Promise<void> => {
    sink({ event: "sources", data: { hits } });

    const [revealProcedure, notesContext] = await Promise.all([
      deps.procedures
        ? deps.procedures.resolveForTurn({
            course,
            session,
            ...(input.procedureId !== undefined ? { requestedProcedureId: input.procedureId } : {}),
            mode: "coach",
            intent: decision.intent,
            coachRevealCitations: true,
          })
        : Promise.resolve(undefined as Procedure | undefined),
      notesContextPromise,
    ]);

    const revealContext = deps.contextBuilder.build({
      domainPack,
      courseId: input.courseId,
      groundingPolicy,
      mode: "coach",
      coachContext: {
        stage: finalStage,
        revealCitations: true,
        stuckCount: finalState.stuckCount,
        hintCount: finalState.hintCount,
        ...(targetTopic ? { targetTopic } : {}),
      },
      ...(documentSummaries.length > 0 ? { documents: documentSummaries } : {}),
      ...(learnerSnapshot ? { learnerSnapshot } : {}),
      ...(studyPlanSnapshot ? { studyPlanSnapshot } : {}),
      ...(globalProfile ? { globalProfile } : {}),
      ...(revealProcedure ? { procedure: revealProcedure } : {}),
      ...(pageFocus ? { pageFocus } : {}),
      ...(notesContext ? { notesContext } : {}),
      ...(activeSessionSummary ? { sessionSummary: activeSessionSummary } : {}),
      retrieved: hits,
      history: contextHistory,
      userMessage: message,
    });

    sink({ event: "status", data: { phase: "generating" } });
    const streamParser = new CitationStreamParser();
    const { result, streamedDelta } = await runEngineOnce({
      role: revealChatRole,
      systemPrompt: revealContext.systemPrompt,
      historyMessages: revealContext.messages.slice(0, -1),
      userPrompt: revealContext.messages.at(-1)?.content ?? message,
      streamToClient: true,
      streamParser,
    });

    signal?.throwIfAborted();
    sink({ event: "status", data: { phase: "validating" } });
    const validationStarted = Date.now();
    if (!streamedDelta) {
      emitToken(streamParser.feed(result.text).text);
    }
    const tail = streamParser.finish().text;
    if (tail) emitToken(tail);

    const stopReason =
      result.stopReason ?? (result.truncated === true ? "length" : "stop");
    const truncated = result.truncated === true || stopReason === "length";
    const authoritative = parseCitationsWithOffsets(result.text);
    const turnHits = buildValidationPool(
      deps.db,
      input.courseId,
      hits,
      result.toolHits ?? [],
      mergedAnchorIds,
    );
    const validation = validateAnswer(
      { answer: authoritative.text, citations: authoritative.citations },
      turnHits,
      {
        groundingPolicy,
        minSegmentChars: deps.config.answer.minSegmentChars,
        ...(truncated ? { truncated: true } : {}),
      },
    );
    const resolvedModel =
      result.model ?? resolveChatRoleConfig(deps.config.llm, revealChatRole).model;

    const coachAudit = {
      stage: turnState.stage,
      nextStage: finalStage,
      action: coachAction,
      stuckCount: finalState.stuckCount,
      hintCount: finalState.hintCount,
      stretchCount: finalState.stretchCount,
      usedEscapeHatch: finalState.usedEscapeHatch,
      outcome: finalState.lastOutcome,
      criticEnabled: coachConfig.criticEnabled,
      ...(critic
        ? {
            studentAssessment: critic.studentAssessment,
            criticPassedFirstTry: critic.passedFirstTry,
            criticRewrites: critic.rewrites,
            violations: critic.violations,
            fallbackUsed: critic.fallbackUsed,
          }
        : {}),
    };

    if (validation.emptyAnswer) {
      timings.validationMs = Date.now() - validationStarted;
      sink({ event: "error", data: { message: validation.answer } });
      writeAnswerAuditLog(deps.jsonl, {
        sessionId,
        courseId: input.courseId,
        messageId: null,
        mode: "coach",
        ...(input.questionId ? { questionId: input.questionId } : {}),
        chatRole: revealChatRole,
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
        usedSummaryTree: false,
        coach: coachAudit,
        warnings: [...retrievalWarnings, ...revealContext.warnings, ...validation.warnings],
        timings: { ...timings, totalMs: Date.now() - startedAt },
        firstTokenMs,
        usage: result.usage,
      });
      return;
    }

    const answer = validation.refused ? REFUSAL_COPY : validation.answer;
    const citations: Citation[] = validation.refused ? [] : validation.citations;
    const persistedSegments =
      validation.refused || validation.segments.length === 0 ? null : validation.segments;
    const storedEvidenceIds = buildStoredEvidenceIds(
      citations,
      turnHits,
      MAX_STORED_EVIDENCE_CHUNKS,
    );
    const finalAnchorIds = mergeChunkIds(
      storedEvidenceIds,
      mergedAnchorIds,
      MAX_STORED_EVIDENCE_CHUNKS,
    );

    upsertCoachState(deps.db, {
      sessionId,
      courseId: input.courseId,
      stage: finalStage,
      targetTopic,
      questionId,
      conceptId: activeConceptId,
      anchorChunkIds: finalAnchorIds,
      stuckCount: finalState.stuckCount,
      hintCount: finalState.hintCount,
      stretchCount: finalState.stretchCount,
      usedEscapeHatch: finalState.usedEscapeHatch,
      lastOutcome: finalState.lastOutcome,
    });

    const coachMeta: CoachTurnMeta = {
      stage: turnState.stage,
      nextStage: finalStage,
      action: coachAction,
      revealCitations: true,
      stuckCount: finalState.stuckCount,
      hintCount: finalState.hintCount,
      stretchCount: finalState.stretchCount,
      usedEscapeHatch: finalState.usedEscapeHatch,
      outcome: finalState.lastOutcome,
      ...(critic
        ? {
            studentAssessment: critic.studentAssessment,
            criticPassedFirstTry: critic.passedFirstTry,
            criticRewrites: critic.rewrites,
            violations: critic.violations,
            fallbackUsed: critic.fallbackUsed,
          }
        : {}),
    };

    const messageId = appendMessage(deps.db, {
      sessionId,
      role: "assistant",
      content: answer,
      citations,
      grounding: validation.grounding,
      segments: persistedSegments,
      evidenceChunkIds: storedEvidenceIds.length > 0 ? storedEvidenceIds : null,
      stopReason,
      mode: "coach",
      coachMeta,
    });
    timings.validationMs = Date.now() - validationStarted;

    let masteryUpdate: MasteryUpdateEventData | null = null;
    if (deps.memory) {
      const resolvedOutcome =
        finalState.lastOutcome ??
        (finalStage === "revealed"
          ? "revealed"
          : finalState.hintCount > 0 || finalState.usedEscapeHatch
            ? "hinted_pass"
            : "verified_pass");
      const usedRevealEscapeHatch =
        finalStage === "revealed" || resolvedOutcome === "revealed";
      try {
        masteryUpdate = deps.memory.recordCoachOutcome({
          courseId: input.courseId,
          conceptId: activeConceptId,
          anchorChunkIds: finalAnchorIds,
          targetTopic,
          outcome: resolvedOutcome,
          hintCount: finalState.hintCount,
          stuckCount: finalState.stuckCount,
          stretchCount: finalState.stretchCount,
          usedEscapeHatch: usedRevealEscapeHatch,
          sessionId,
          messageId,
        });
      } catch (error) {
        deps.logger.warn(
          { sessionId, conceptId: activeConceptId, error: errorMessage(error) },
          "记录教练回合掌握度结果失败",
        );
      }
    }

    for (const citation of citations) {
      sink({ event: "citation", data: { citation } });
    }
    sink({
      event: "coach_state",
      data: {
        stage: finalStage,
        stuckCount: finalState.stuckCount,
        hintCount: finalState.hintCount,
        stretchCount: finalState.stretchCount,
        usedEscapeHatch: finalState.usedEscapeHatch,
        outcome: finalState.lastOutcome,
        revealCitations: true,
        conceptId: activeConceptId,
      },
    });
    if (masteryUpdate) {
      if (
        deps.plans &&
        (masteryUpdate.evidenceTier === "verified_pass" ||
          masteryUpdate.evidenceTier === "hinted_pass")
      ) {
        try {
          deps.plans.reconcileConceptProgress({
            courseId: input.courseId,
            conceptId: masteryUpdate.conceptId,
            evidenceTier: masteryUpdate.evidenceTier,
          });
        } catch (error) {
          deps.logger.warn(
            { sessionId, conceptId: masteryUpdate.conceptId, error: errorMessage(error) },
            "自动核销学习计划概念任务失败",
          );
        }
      }
      sink({ event: "mastery_update", data: masteryUpdate });
    }
    sink({
      event: "done",
      data: {
        messageId,
        grounding: validation.grounding,
        sessionId,
        answer,
        refused: validation.refused,
        ...(persistedSegments ? { segments: persistedSegments } : {}),
        notFound: validation.notFound,
        truncated,
        mode: "coach",
        coachMeta,
      },
    });

    writeAnswerAuditLog(deps.jsonl, {
      sessionId,
      courseId: input.courseId,
      messageId,
      mode: "coach",
      ...(input.questionId ? { questionId: input.questionId } : {}),
      chatRole: revealChatRole,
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
      usedSummaryTree: false,
      coach: coachAudit,
      warnings: [...retrievalWarnings, ...revealContext.warnings, ...validation.warnings],
      timings: { ...timings, totalMs: Date.now() - startedAt },
      firstTokenMs,
      usage: result.usage,
    });
    deps.maybeEnqueueSessionSummary(sessionId);
    deps.maybeEnqueueProfileExtract(sessionId, userMessageId, message);
  };

  // 2. 主动逃生阀 reveal：直接进入显式引用复盘
  if (turnState.revealCitations) {
    await runRevealPass("revealed", turnState, null);
    return currentEngine;
  }

  // 3. 隐藏引导阶段：严禁下发 sources，先缓冲草稿再经 Critic 核验后输出（ADR-020 / ADR-025）。
  const hiddenProcedure: Procedure | undefined = deps.procedures
    ? await deps.procedures.resolveForTurn({
        course,
        session,
        ...(input.procedureId !== undefined ? { requestedProcedureId: input.procedureId } : {}),
        mode: "coach",
        intent: decision.intent,
        coachRevealCitations: false,
      })
    : undefined;
  const hiddenContext = deps.contextBuilder.build({
    domainPack,
    courseId: input.courseId,
    groundingPolicy,
    mode: "coach",
    coachContext: {
      stage: turnState.stage,
      revealCitations: false,
      stuckCount: turnState.stuckCount,
      hintCount: turnState.hintCount,
      ...(targetTopic ? { targetTopic } : {}),
      ...(startFreshTopic ? { isInitialTurn: true } : {}),
      ...(activeConcept?.description
        ? { conceptDescription: activeConcept.description }
        : {}),
      ...(targetMisconceptions.length > 0 ? { targetMisconceptions } : {}),
    },
    ...(documentSummaries.length > 0 ? { documents: documentSummaries } : {}),
    ...(learnerSnapshot ? { learnerSnapshot } : {}),
    ...(studyPlanSnapshot ? { studyPlanSnapshot } : {}),
    ...(globalProfile ? { globalProfile } : {}),
    ...(hiddenProcedure ? { procedure: hiddenProcedure } : {}),
    ...(pageFocus ? { pageFocus } : {}),
    ...(activeSessionSummary ? { sessionSummary: activeSessionSummary } : {}),
    retrieved: hits,
    history: contextHistory,
    userMessage: message,
  });

  sink({ event: "status", data: { phase: "generating" } });
  const { result: draftResult } = await runEngineOnce({
    role: hiddenChatRole,
    systemPrompt: hiddenContext.systemPrompt,
    historyMessages: hiddenContext.messages.slice(0, -1),
    userPrompt: hiddenContext.messages.at(-1)?.content ?? message,
    streamToClient: false,
  });
  signal?.throwIfAborted();

  if (draftResult.toolHits && draftResult.toolHits.length > 0) {
    hits = mergeChunkHits(hits, draftResult.toolHits);
    mergedAnchorIds = mergeChunkIds(
      hits.map((hit) => hit.chunkId),
      mergedAnchorIds,
      MAX_STORED_EVIDENCE_CHUNKS,
    );
  }

  sink({ event: "status", data: { phase: "critiquing" } });
  const validationStarted = Date.now();
  const critic = await evaluateCoachDraft({
    fastChat: deps.chatClient ?? null,
    stage: turnState.stage,
    studentMessage: message,
    ...(previousCoachQuestion ? { previousCoachQuestion } : {}),
    ...(recentTurnsSummary ? { recentTurnsSummary } : {}),
    ...(conceptCheckpoints ? { conceptCheckpoints } : {}),
    hiddenChunks: hits,
    hiddenEvidenceText: formatHiddenEvidenceForCritic(hits),
    draft: draftResult.text,
    config: coachConfig,
    ...(signal === undefined ? {} : { signal }),
  });

  const nextState: CoachStateTransition =
    coachAction === "answer"
      ? computeNextCoachState(workingState, {
          action: "answer",
          assessment: critic.studentAssessment,
          config: coachConfig,
          isInitialTurn: startFreshTopic,
        })
      : turnState;

  if (nextState.revealCitations) {
    timings.validationMs += Date.now() - validationStarted;
    await runRevealPass("resolved", nextState, critic);
    return currentEngine;
  }

  const finalText = critic.finalText;
  const stopReason =
    draftResult.stopReason ?? (draftResult.truncated === true ? "length" : "stop");
  const truncated = draftResult.truncated === true || stopReason === "length";
  const grounding: Grounding =
    hits.length > 0 ? (truncated ? "partial" : "grounded") : "insufficient";
  const resolvedModel =
    draftResult.model ?? resolveChatRoleConfig(deps.config.llm, hiddenChatRole).model;

  upsertCoachState(deps.db, {
    sessionId,
    courseId: input.courseId,
    stage: nextState.stage,
    targetTopic,
    questionId,
    conceptId: activeConceptId,
    anchorChunkIds: mergedAnchorIds,
    stuckCount: nextState.stuckCount,
    hintCount: nextState.hintCount,
    stretchCount: nextState.stretchCount,
    usedEscapeHatch: nextState.usedEscapeHatch,
    lastOutcome: nextState.lastOutcome,
  });

  const coachMeta: CoachTurnMeta = {
    stage: turnState.stage,
    nextStage: nextState.stage,
    action: coachAction,
    revealCitations: false,
    stuckCount: nextState.stuckCount,
    hintCount: nextState.hintCount,
    stretchCount: nextState.stretchCount,
    usedEscapeHatch: nextState.usedEscapeHatch,
    outcome: nextState.lastOutcome,
    studentAssessment: critic.studentAssessment,
    criticPassedFirstTry: critic.passedFirstTry,
    criticRewrites: critic.rewrites,
    violations: critic.violations,
    fallbackUsed: critic.fallbackUsed,
  };

  const messageId = appendMessage(deps.db, {
    sessionId,
    role: "assistant",
    content: finalText,
    citations: [],
    grounding,
    segments: null,
    evidenceChunkIds: mergedAnchorIds.length > 0 ? mergedAnchorIds : null,
    stopReason,
    mode: "coach",
    coachMeta,
  });
  timings.validationMs = Date.now() - validationStarted;

  emitToken(finalText);
  sink({
    event: "coach_state",
    data: {
      stage: nextState.stage,
      stuckCount: nextState.stuckCount,
      hintCount: nextState.hintCount,
      stretchCount: nextState.stretchCount,
      usedEscapeHatch: nextState.usedEscapeHatch,
      outcome: nextState.lastOutcome,
      revealCitations: false,
      conceptId: activeConceptId,
    },
  });
  sink({
    event: "done",
    data: {
      messageId,
      grounding,
      sessionId,
      answer: finalText,
      refused: false,
      notFound: false,
      truncated,
      mode: "coach",
      coachMeta,
    },
  });

  writeAnswerAuditLog(deps.jsonl, {
    sessionId,
    courseId: input.courseId,
    messageId,
    mode: "coach",
    ...(input.questionId ? { questionId: input.questionId } : {}),
    chatRole: hiddenChatRole,
    model: resolvedModel,
    intent: decision.intent,
    intentReason: decision.reason,
    groundingPolicy,
    weakRetrieval,
    courseSearchEnabled: enableCourseSearch,
    reranked,
    hitChunkIds: mapHitIds(hits),
    toolHitChunkIds: mapHitIds(draftResult.toolHits),
    citedChunkIds: [],
    totalCitationClaims: 0,
    rejectedCitations: 0,
    grounding,
    refused: false,
    notFound: false,
    stopReason,
    truncated,
    condensed,
    ...(condensedQueryHash ? { condensedQueryHash } : {}),
    usedSummaryTree: false,
    coach: {
      stage: turnState.stage,
      nextStage: nextState.stage,
      action: coachAction,
      stuckCount: nextState.stuckCount,
      hintCount: nextState.hintCount,
      stretchCount: nextState.stretchCount,
      usedEscapeHatch: nextState.usedEscapeHatch,
      outcome: nextState.lastOutcome,
      criticEnabled: coachConfig.criticEnabled,
      studentAssessment: critic.studentAssessment,
      criticPassedFirstTry: critic.passedFirstTry,
      criticRewrites: critic.rewrites,
      violations: critic.violations,
      fallbackUsed: critic.fallbackUsed,
      ...(critic.degraded ? { criticDegraded: true } : {}),
    },
    warnings: [...retrievalWarnings, ...hiddenContext.warnings],
    timings: { ...timings, totalMs: Date.now() - startedAt },
    firstTokenMs,
    usage: draftResult.usage,
  });
  deps.maybeEnqueueSessionSummary(sessionId);
  deps.maybeEnqueueProfileExtract(sessionId, userMessageId, message);

  return currentEngine;
}

export function formatHiddenEvidenceForCritic(hits: readonly ChunkHit[]): string {
  return hits
    .slice(0, 6)
    .map((hit, index) => `[依据 ${index + 1}] ${hit.documentTitle} p.${hit.pageStart}: ${hit.text}`)
    .join("\n\n");
}

export function collectCoachTargetMisconceptions(params: {
  db: Db;
  activeSessionSummary: SessionCognitiveSummary | null;
  activeConcept: Concept | null;
}): string[] {
  const items: string[] = [];
  const seen = new Set<string>();
  const push = (text: string): void => {
    const cleaned = text.replace(/\s+/gu, " ").trim().slice(0, 100);
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    items.push(cleaned);
  };

  for (const misconception of params.activeSessionSummary?.exposedMisconceptions ?? []) {
    push(misconception);
    if (items.length >= 4) return items;
  }

  if (params.activeConcept) {
    const recentEvents = listMasteryEventsByConcept(params.db, params.activeConcept.id, 10);
    for (const event of recentEvents) {
      if (event.usedEscapeHatch) {
        push(
          event.note
            ? `近期主动揭晓（${event.note}），需针对薄弱点变式重练`
            : "近期曾主动揭晓解析，需针对薄弱边界变式重练",
        );
      } else if (event.evidenceTier === "hinted_pass") {
        push(
          event.note
            ? `近期依赖提示才通关（${event.note}），需无提示变式验证`
            : "近期借助提示通关，需无提示变式验证",
        );
      } else if (event.fsrsRating === 1) {
        push(
          event.note
            ? `近期遗忘/卡壳（${event.note}），需巩固核心机制`
            : "近期存在遗忘记录，需巩固核心机制",
        );
      }
      if (items.length >= 4) break;
    }
  }

  return items;
}

export function formatRecentCoachTurnsSummary(
  history: readonly { role: string; content: string }[],
): string | undefined {
  const relevant = history
    .filter((item) => item.role === "user" || item.role === "assistant")
    .slice(-6);
  if (relevant.length === 0) return undefined;
  return relevant
    .map((item) => {
      const roleLabel = item.role === "user" ? "学生" : "教练";
      return `${roleLabel}：${item.content.replace(/\s+/gu, " ").trim().slice(0, 220)}`;
    })
    .join("\n")
    .slice(0, 1_200);
}
