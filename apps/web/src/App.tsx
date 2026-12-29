import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";

import type {
  ChatMode,
  ChatModelRole,
  ChatStreamRequest,
  ChunkHit,
  Citation,
  CoachAction,
  Concept,
  Course,
  CourseDetailResponse,
  Document,
  DocumentKind,
  DocumentSummaryNode,
  HealthDiagnosticsResponse,
  NoteFileResponse,
  NoteProposal,
  NoteSyncResponse,
  ProcedureRecord,
  Session,
  SessionCognitiveSummary,
  SessionMessage,
  SseStatusPhase,
  StudyPlanTask,
  ToolActivityData,
  UpdateCourseRequest,
  UpdateDocumentRequest,
} from "@study-agent/shared";

import {
  ApiError,
  applyNoteProposal,
  createConcept as apiCreateConcept,
  createCourse as apiCreateCourse,
  createSession as apiCreateSession,
  deleteCourse as apiDeleteCourse,
  deleteDocument as apiDeleteDocument,
  deleteSession as apiDeleteSession,
  fetchCourseConcepts,
  fetchCourseDetail,
  fetchCourses,
  fetchDueReviews,
  fetchNoteProposals,
  fetchProcedures,
  fetchProfileOverview,
  fetchSessionCoachState,
  fetchSessionDetail,
  fetchSessionMemory,
  fetchSessions,
  fetchTodayOverview,
  lookupChunks,
  parseQuestionFile,
  reindexDocument,
  rejectNoteProposal,
  renameSession as apiRenameSession,
  saveNoteFile,
  streamChat,
  triggerDocumentSummary,
  updateCourse as apiUpdateCourse,
  updateDocument as apiUpdateDocument,
  updateSession as apiUpdateSession,
  uploadDocument,
  type UploadDocumentOptions,
} from "./api/client";
import { fetchHealth, fetchHealthDiagnostics } from "./api/health";
import { createBrowserPdfCache, type PdfDocumentCache } from "./api/pdf-cache";
import {
  buildAddToReviewPayload,
  buildCoachActionPayload,
  buildSaveToNotePayload,
  ChatPanel,
  collectMessageEvidenceChunkIds,
  reduceCoachSseEvent,
  reduceMasteryUpdateSseEvent,
  reduceNoteProposalSseEvent,
  resolveEffectiveDocumentIds,
  toggleScopedDocumentId,
  toUiCoachState,
  type GroupedCitation,
} from "./components/ChatPanel";
import {
  buildAskPagePrompt,
  buildCoachPagePrompt,
  buildSectionActionPrompt,
  buildSelectionPrompt,
  resolvePreviewTargetFromCitation,
  resolvePreviewTargetFromDocument,
  resolvePreviewTargetFromSource,
} from "./components/DocumentPreviewPanel";
import {
  ActivityIcon,
  BrandLogoIcon,
  CalendarIcon,
  MoonIcon,
  PanelLeftIcon,
  PanelRightIcon,
  RefreshCwIcon,
  SearchIcon,
  SparklesIcon,
  SunIcon,
  XIcon,
} from "./components/Icons";
import { formatSyncSummary, normalizeNewNotePath } from "./components/NotesPanel";
import { filterSelectableProcedures } from "./components/procedure-utils";
import { buildConceptCoachPrompt } from "./components/ReviewPanel";
import { Sidebar } from "./components/Sidebar";
import { SourcesPanel } from "./components/SourcesPanel";
import { ModalDialog } from "./components/ui/ModalDialog";
import {
  clampLeftWidth,
  clampRightWidth,
  matchGlobalShortcut,
  MAX_LEFT_WIDTH,
  MAX_RIGHT_WIDTH,
  MIN_LEFT_WIDTH,
  MIN_RIGHT_WIDTH,
  readStoredLayout,
  resolveWorkspaceCssVars,
  writeStoredLayout,
  type WorkspaceLayoutState,
} from "./layout";

const LazyCommandPalette = lazy(() =>
  import("./components/CommandPalette").then((m) => ({ default: m.CommandPalette })),
);
const LazyMemoryStudioModal = lazy(() =>
  import("./components/MemoryStudioModal").then((m) => ({ default: m.MemoryStudioModal })),
);
const LazyTodayOverviewModal = lazy(() =>
  import("./components/TodayOverviewModal").then((m) => ({ default: m.TodayOverviewModal })),
);

const MIN_CENTER_WIDTH = 420;
const RESIZER_WIDTH = 5;
import {
  applyThemeToDocument,
  detectSystemPrefersDark,
  readStoredTheme,
  resolveTheme,
  toggleResolvedTheme,
  writeStoredTheme,
  type ResolvedTheme,
  type ThemePreference,
} from "./theme";
import type {
  HealthState,
  PageContextChip,
  PreviewTarget,
  QuestionAttachmentState,
  ReviewSubView,
  RightPanelTab,
  TranscriptPreviewExcerpt,
  UiCoachState,
  UiMessage,
  UiNoteProposal,
} from "./types";
import type { PDFDocumentProxy } from "pdfjs-dist";

const STREAMING_ID = "__streaming__";

interface RouteState {
  courseId: string | null;
  sessionId: string | null;
}

function decodePart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseRoute(): RouteState {
  const parts = window.location.hash
    .replace(/^#/u, "")
    .split("/")
    .filter(Boolean);
  if (parts[0] !== "courses" || !parts[1]) {
    return { courseId: null, sessionId: null };
  }
  return {
    courseId: decodePart(parts[1]),
    sessionId: parts[2] === "sessions" && parts[3] ? decodePart(parts[3]) : null,
  };
}

function courseHash(courseId: string, sessionId?: string | null): string {
  const base = `#/courses/${encodeURIComponent(courseId)}`;
  return sessionId ? `${base}/sessions/${encodeURIComponent(sessionId)}` : base;
}

function describeError(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "未知错误";
}

const NOT_FOUND_PREFIX = "课件中未找到与该问题直接相关的内容";

/** 判定「考我本页 / 考我本节」是否应新建独立 coach 会话，避免污染已有历史与状态机（ADR-031 / I-53）。 */
export function shouldStartNewCoachSession(params: {
  sessionId: string | null;
  messages: readonly Pick<UiMessage, "id">[];
}): boolean {
  return params.sessionId !== null && params.messages.length > 0;
}

export function toUiMessage(message: SessionMessage): UiMessage | null {
  if (message.role !== "user" && message.role !== "assistant") return null;
  return {
    id: message.id,
    role: message.role,
    content: message.content,
    citations: message.citations ?? [],
    grounding: message.grounding,
    segments: message.segments ?? null,
    notFound: message.role === "assistant" && message.content.startsWith(NOT_FOUND_PREFIX),
    truncated: message.stopReason === "length",
    evidenceChunkIds: message.evidenceChunkIds ?? null,
    mode: message.mode ?? null,
    coachMeta: message.coachMeta ?? null,
    pending: false,
  };
}

function toUiNoteProposal(proposal: NoteProposal): UiNoteProposal {
  return {
    id: proposal.id,
    mountId: proposal.mountId,
    relativePath: proposal.relativePath,
    summary: proposal.summary,
    diffText: proposal.diffText,
    status: proposal.status,
    error: null,
    busy: false,
  };
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

export function App() {
  const [route, setRoute] = useState<RouteState>(() => parseRoute());
  const [themePref, setThemePref] = useState<ThemePreference>(() => readStoredTheme());
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(() =>
    detectSystemPrefersDark(),
  );
  const resolvedTheme: ResolvedTheme = resolveTheme(themePref, systemPrefersDark);
  const [layout, setLayout] = useState<WorkspaceLayoutState>(() => readStoredLayout());
  const [resizingPane, setResizingPane] = useState<"left" | "right" | null>(null);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [health, setHealth] = useState<HealthState>({ status: "loading" });
  const [diagnostics, setDiagnostics] = useState<HealthDiagnosticsResponse | null>(null);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);
  const [diagnosticsError, setDiagnosticsError] = useState<string | null>(null);
  const [courses, setCourses] = useState<Course[]>([]);
  const [loadingCourses, setLoadingCourses] = useState(true);
  const [courseDetail, setCourseDetail] = useState<CourseDetailResponse | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [loadingCourse, setLoadingCourse] = useState(false);
  const [loadingSession, setLoadingSession] = useState(false);
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [sources, setSources] = useState<ChunkHit[]>([]);
  const [sourcesContextLabel, setSourcesContextLabel] = useState<string | null>(null);
  const [inspectedMessageId, setInspectedMessageId] = useState<string | null>(null);
  const [rightTab, setRightTab] = useState<RightPanelTab>("sources");
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget | null>(null);
  const [phase, setPhase] = useState<SseStatusPhase | null>(null);
  const [toolActivity, setToolActivity] = useState<ToolActivityData | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadProgressLabel, setUploadProgressLabel] = useState<string | null>(null);
  const [courseConcepts, setCourseConcepts] = useState<Concept[]>([]);
  const [scopedDocumentIds, setScopedDocumentIds] = useState<string[]>([]);
  const [pageContextChip, setPageContextChip] = useState<PageContextChip | null>(null);
  const [composerFocusNonce, setComposerFocusNonce] = useState(0);
  const [openCreateCourseNonce, setOpenCreateCourseNonce] = useState(0);
  const [questionAttachment, setQuestionAttachment] = useState<QuestionAttachmentState | null>(
    null,
  );
  const [draft, setDraft] = useState("");
  const [strictMode, setStrictMode] = useState(false);
  const [chatMode, setChatMode] = useState<ChatMode>("chat");
  const [thinkingRole, setThinkingRole] = useState<ChatModelRole>("fast");
  const [thinkingManual, setThinkingManual] = useState(false);
  const [activeNoteFile, setActiveNoteFile] = useState<NoteFileResponse | null>(null);
  const [saveNoteModal, setSaveNoteModal] = useState<{
    mode: "append" | "new";
    path: string;
    markdown: string;
    busy: boolean;
    error: string | null;
  } | null>(null);
  const [addReviewModal, setAddReviewModal] = useState<{
    title: string;
    description: string;
    documentId?: string;
    chunkIds: string[];
    busy: boolean;
    error: string | null;
  } | null>(null);
  const [coachState, setCoachState] = useState<UiCoachState | null>(null);
  const [activeConceptId, setActiveConceptId] = useState<string | null>(null);
  const [activeConceptTitle, setActiveConceptTitle] = useState<string | null>(null);
  const [reviewRefreshNonce, setReviewRefreshNonce] = useState(0);
  const [dueReviewCount, setDueReviewCount] = useState(0);
  const [todayModalOpen, setTodayModalOpen] = useState(false);
  const [todayPendingCount, setTodayPendingCount] = useState(0);
  const [todayRefreshNonce, setTodayRefreshNonce] = useState(0);
  const [memoryModalOpen, setMemoryModalOpen] = useState(false);
  const [memoryPendingCount, setMemoryPendingCount] = useState(0);
  const [memoryRefreshNonce, setMemoryRefreshNonce] = useState(0);
  const [proceduresList, setProceduresList] = useState<ProcedureRecord[]>([]);
  const [sessionProcedureId, setSessionProcedureId] = useState<string | null>(null);
  const [requestedReviewSubView, setRequestedReviewSubView] = useState<{
    view: ReviewSubView;
    nonce: number;
  } | null>(null);
  const reviewSubViewNonceRef = useRef(0);
  const [sessionSummary, setSessionSummary] = useState<SessionCognitiveSummary | null>(null);
  const [sessionProposals, setSessionProposals] = useState<UiNoteProposal[]>([]);
  const [notesRefreshNonce, setNotesRefreshNonce] = useState(0);
  const [parsingQuestion, setParsingQuestion] = useState(false);
  const [questionWarning, setQuestionWarning] = useState<string | null>(null);
  const [activeQuestionId, setActiveQuestionId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const inspectAbortRef = useRef<AbortController | null>(null);
  const currentCourseIdRef = useRef<string | null>(route.courseId);
  currentCourseIdRef.current = route.courseId;
  const diagnosticsAnchorRef = useRef<HTMLDivElement>(null);
  const questionAttachmentRef = useRef<QuestionAttachmentState | null>(null);
  questionAttachmentRef.current = questionAttachment;
  const previewNonceRef = useRef<number>(0);
  const pendingQuestionPdfFileRef = useRef<File | null>(null);
  const lastInsertedQuestionTextRef = useRef<string | null>(null);
  const pendingCrossCourseActionRef = useRef<
    | null
    | { courseId: string; type: "preview"; target: PreviewTarget }
    | {
        courseId: string;
        type: "coach";
        conceptId: string;
        conceptTitle: string;
        prompt: string;
      }
  >(null);
  const [pdfCache] = useState<PdfDocumentCache<PDFDocumentProxy>>(() =>
    createBrowserPdfCache(),
  );

  useEffect(() => {
    applyThemeToDocument(resolvedTheme);
  }, [resolvedTheme]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (event: MediaQueryListEvent): void => {
      setSystemPrefersDark(event.matches);
    };
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  function handleToggleTheme(): void {
    const next = toggleResolvedTheme(resolvedTheme);
    setThemePref(next);
    writeStoredTheme(next);
  }

  const updateLayout = useCallback(
    (updater: (previous: WorkspaceLayoutState) => WorkspaceLayoutState): void => {
      setLayout((previous) => {
        const next = updater(previous);
        writeStoredLayout(next);
        return next;
      });
    },
    [],
  );

  // 全局高频键盘流：Ctrl/Cmd + B（左栏）、Ctrl/Cmd + \（右栏）、Ctrl/Cmd + K（快速跳转）、Ctrl/Cmd + J（今日总览）
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const action = matchGlobalShortcut(event);
      if (!action || action === "save-note") return;
      event.preventDefault();
      if (action === "toggle-left") {
        updateLayout((prev) => ({ ...prev, leftCollapsed: !prev.leftCollapsed }));
      } else if (action === "toggle-right") {
        updateLayout((prev) => ({ ...prev, rightCollapsed: !prev.rightCollapsed }));
      } else if (action === "command-palette") {
        setCommandPaletteOpen((open) => !open);
      } else if (action === "open-today") {
        setTodayModalOpen((open) => !open);
      } else if (action === "open-memory") {
        setMemoryModalOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [updateLayout]);

  const startPaneResize = useCallback(
    (side: "left" | "right", startEvent: React.PointerEvent<HTMLDivElement>): void => {
      startEvent.preventDefault();
      const startX = startEvent.clientX;
      const startLeft = layout.leftWidth;
      const startRight = layout.rightWidth;
      const rightCollapsed = layout.rightCollapsed;
      const leftCollapsed = layout.leftCollapsed;
      setResizingPane(side);

      const onMove = (moveEvent: PointerEvent): void => {
        const delta = moveEvent.clientX - startX;
        const viewportW = typeof window !== "undefined" ? window.innerWidth : 1440;
        if (side === "left") {
          const otherW = rightCollapsed ? 0 : startRight + RESIZER_WIDTH;
          const maxForCenter = Math.max(
            MIN_LEFT_WIDTH,
            viewportW - otherW - RESIZER_WIDTH - MIN_CENTER_WIDTH,
          );
          updateLayout((prev) => ({
            ...prev,
            leftCollapsed: false,
            leftWidth: Math.min(clampLeftWidth(startLeft + delta), maxForCenter),
          }));
        } else {
          const otherW = leftCollapsed ? 0 : startLeft + RESIZER_WIDTH;
          const maxForCenter = Math.max(
            MIN_RIGHT_WIDTH,
            viewportW - otherW - RESIZER_WIDTH - MIN_CENTER_WIDTH,
          );
          updateLayout((prev) => ({
            ...prev,
            rightCollapsed: false,
            rightWidth: Math.min(clampRightWidth(startRight - delta), maxForCenter),
          }));
        }
      };

      const onUp = (): void => {
        setResizingPane(null);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [layout.leftWidth, layout.rightWidth, layout.leftCollapsed, layout.rightCollapsed, updateLayout],
  );

  useEffect(() => {
    if (!diagnosticsOpen) return;
    const onPointerDown = (event: MouseEvent): void => {
      if (
        diagnosticsAnchorRef.current &&
        !diagnosticsAnchorRef.current.contains(event.target as Node)
      ) {
        setDiagnosticsOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setDiagnosticsOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [diagnosticsOpen]);

  const runDiagnostics = useCallback(async (signal?: AbortSignal): Promise<void> => {
    setDiagnosticsLoading(true);
    setDiagnosticsError(null);
    try {
      const report = await fetchHealthDiagnostics(signal);
      if (signal?.aborted) return;
      setDiagnostics(report);
      setHealth({ status: "ok", degraded: !report.ok });
    } catch (error_) {
      if (signal?.aborted) return;
      setDiagnosticsError(describeError(error_));
      // 回退轻量 /api/health 区分后端连通性与诊断失败
      try {
        await fetchHealth(signal);
        if (!signal?.aborted) setHealth({ status: "ok", degraded: true });
      } catch (healthErr) {
        if (!signal?.aborted) {
          setHealth({ status: "error", message: describeError(healthErr) });
        }
      }
    } finally {
      if (!signal?.aborted) setDiagnosticsLoading(false);
    }
  }, []);

  useEffect(() => {
    const onHashChange = (): void => setRoute(parseRoute());
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const refreshTodayBadge = useCallback((signal?: AbortSignal): void => {
    fetchTodayOverview(signal)
      .then((res) => {
        if (signal?.aborted) return;
        const pendingTasks =
          res.summary.plannedTasksTotal - res.summary.plannedTasksDone;
        setTodayPendingCount(Math.max(0, pendingTasks) + res.summary.dueReviewsCount);
      })
      .catch(() => undefined);
  }, []);

  const refreshMemoryBadge = useCallback((signal?: AbortSignal): void => {
    Promise.all([
      fetchProfileOverview(signal).catch(() => null),
      fetchProcedures(signal).catch(() => null),
    ])
      .then(([prof, proc]) => {
        if (signal?.aborted) return;
        const profCount = prof?.pendingCount ?? 0;
        const procCount = proc?.pendingProposalCount ?? 0;
        setMemoryPendingCount(profCount + procCount);
        if (proc) setProceduresList(proc.procedures);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void runDiagnostics(controller.signal);
    refreshTodayBadge(controller.signal);
    refreshMemoryBadge(controller.signal);
    fetchCourses(controller.signal)
      .then((result) => setCourses(result))
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setError(describeError(error));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingCourses(false);
      });
    return () => controller.abort();
  }, [runDiagnostics, refreshTodayBadge, refreshMemoryBadge]);

  useEffect(() => {
    if (!route.courseId && courses.length > 0) {
      window.location.hash = courseHash(courses[0]!.id);
    }
  }, [courses, route.courseId]);

  useEffect(() => {
    setError(null);
    setChatError(null);
    setQuestionWarning(null);
    setActiveQuestionId(null);
    setQuestionAttachment((previous) => {
      if (previous?.previewUrl) URL.revokeObjectURL(previous.previewUrl);
      return null;
    });
    setScopedDocumentIds([]);
    setPageContextChip(null);
    setCourseConcepts([]);
    setSources([]);
    setSourcesContextLabel(null);
    setInspectedMessageId(null);
    setPreviewTarget(null);
    setCoachState(null);
    setActiveConceptId(null);
    setActiveConceptTitle(null);
    setSessionSummary(null);
    setDueReviewCount(0);
    setSessionProposals([]);
    setRightTab((previous) =>
      previous === "notes" || previous === "review" ? previous : "sources",
    );
    const pendingCross = pendingCrossCourseActionRef.current;
    if (pendingCross && pendingCross.courseId === route.courseId) {
      pendingCrossCourseActionRef.current = null;
      if (pendingCross.type === "preview") {
        setPreviewTarget(pendingCross.target);
        updateLayout((prev) => (prev.rightCollapsed ? { ...prev, rightCollapsed: false } : prev));
        setRightTab("preview");
      } else {
        setChatMode("coach");
        setActiveConceptId(pendingCross.conceptId);
        setActiveConceptTitle(pendingCross.conceptTitle);
        setDraft(pendingCross.prompt);
        setNotice(`已切至目标课程，点击发送即可开始抽查「${pendingCross.conceptTitle}」。`);
      }
    }
    pdfCache.clear();
    if (!route.courseId) {
      setCourseDetail(null);
      setSessions([]);
      return;
    }
    const controller = new AbortController();
    setLoadingCourse(true);
    setCourseDetail(null);
    Promise.all([
      fetchCourseDetail(route.courseId, controller.signal),
      fetchSessions(route.courseId, controller.signal),
      fetchDueReviews(route.courseId, controller.signal).catch(() => null),
      fetchCourseConcepts(route.courseId, controller.signal).catch(() => []),
    ])
      .then(([detail, sessionList, dueQueue, concepts]) => {
        setCourseDetail(detail);
        setSessions(sessionList);
        if (dueQueue) setDueReviewCount(dueQueue.stats.dueCount);
        setCourseConcepts(concepts);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setError(describeError(error));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingCourse(false);
      });
    return () => controller.abort();
  }, [route.courseId, pdfCache]);

  useEffect(() => {
    setChatError(null);
    if (!route.sessionId) {
      setMessages([]);
      setCoachState(null);
      setSessionSummary(null);
      setSessionProposals([]);
      setSessionProcedureId(null);
      return;
    }
    const controller = new AbortController();
    setLoadingSession(true);
    Promise.all([
      fetchSessionDetail(route.sessionId, controller.signal),
      fetchSessionCoachState(route.sessionId, controller.signal).catch(() => null),
      fetchSessionMemory(route.sessionId, controller.signal).catch(() => null),
      fetchNoteProposals(
        { status: "pending", sessionId: route.sessionId },
        controller.signal,
      ).catch(() => []),
    ])
      .then(([detail, fetchedCoach, fetchedSummary, pendingProposals]) => {
        const mappedMessages = detail.messages
          .map(toUiMessage)
          .filter((message): message is UiMessage => message !== null);
        setMessages((previous) => {
          const preservedMastery = new Map(
            previous
              .filter((message) => message.masteryUpdate)
              .map((message) => [message.id, message.masteryUpdate!]),
          );
          return mappedMessages.map((message) => {
            const masteryUpdate = preservedMastery.get(message.id);
            return masteryUpdate ? { ...message, masteryUpdate } : message;
          });
        });
        const nextCoach = toUiCoachState(fetchedCoach);
        setCoachState(nextCoach);
        if (nextCoach?.conceptId) {
          setActiveConceptId(nextCoach.conceptId);
          setActiveConceptTitle((previous) => previous ?? nextCoach.targetTopic ?? null);
        } else {
          setActiveConceptId(null);
          setActiveConceptTitle(null);
        }
        setSessionSummary(fetchedSummary);
        setSessionProposals(pendingProposals.map(toUiNoteProposal));
        setSessionProcedureId(detail.session.procedureId ?? null);

        // P1.5 Stage 5 / ADR-027：切换或刷新历史会话时自动回查最新带依据助手消息的 active_version 片段
        const targetCourseId = detail.session.courseId ?? route.courseId;
        if (targetCourseId) {
          const latestWithEvidence = [...mappedMessages]
            .reverse()
            .find(
              (msg) =>
                msg.role === "assistant" &&
                !(msg.mode === "coach" && msg.coachMeta?.revealCitations !== true) &&
                collectMessageEvidenceChunkIds(msg).length > 0,
            );
          if (latestWithEvidence) {
            const ids = collectMessageEvidenceChunkIds(latestWithEvidence);
            setInspectedMessageId(latestWithEvidence.id);
            lookupChunks(targetCourseId, ids, controller.signal)
              .then((hits) => {
                if (controller.signal.aborted) return;
                setSources(hits);
                setSourcesContextLabel(
                  hits.length > 0 ? `已恢复历史回答依据（${hits.length} 条）` : null,
                );
              })
              .catch(() => undefined);
          } else {
            setInspectedMessageId(null);
            setSourcesContextLabel(null);
          }
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setChatError(describeError(error));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingSession(false);
      });
    return () => controller.abort();
  }, [route.sessionId]);

  const pendingDocuments = (courseDetail?.documents ?? [])
    .filter(
      (document) =>
        (document.status !== "ready" && document.status !== "failed") ||
        document.summaryStatus === "queued" ||
        document.summaryStatus === "building",
    )
    .map((document) => document.id)
    .join(",");

  useEffect(() => {
    if (!route.courseId || !pendingDocuments) return;
    const targetCourseId = route.courseId;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const scheduleNext = (): void => {
      if (cancelled) return;
      const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      timer = setTimeout(() => {
        void pollOnce();
      }, hidden ? 5_000 : 1_500);
    };

    const pollOnce = async (): Promise<void> => {
      try {
        const detail = await fetchCourseDetail(targetCourseId);
        if (cancelled) return;
        setCourseDetail(detail);
      } catch {
        // 轮询瞬时错误不打断当前界面
      }
      scheduleNext();
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [route.courseId, pendingDocuments]);

  useEffect(() => {
    if (!route.courseId || reviewRefreshNonce === 0) return;
    const controller = new AbortController();
    fetchCourseConcepts(route.courseId, controller.signal)
      .then((concepts) => {
        if (!controller.signal.aborted) setCourseConcepts(concepts);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [route.courseId, reviewRefreshNonce]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 3_500);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      inspectAbortRef.current?.abort();
      if (questionAttachmentRef.current?.previewUrl) {
        URL.revokeObjectURL(questionAttachmentRef.current.previewUrl);
      }
      pdfCache.clear();
    };
  }, [pdfCache]);

  const clearQuestionAttachment = useCallback((): void => {
    setQuestionAttachment((previous) => {
      if (previous?.previewUrl) URL.revokeObjectURL(previous.previewUrl);
      return null;
    });
    setActiveQuestionId(null);
    setQuestionWarning(null);
  }, []);

  const refreshSessions = useCallback(async (courseId: string): Promise<void> => {
    try {
      setSessions(await fetchSessions(courseId));
    } catch {
      // 会话列表刷新失败不影响当前回答，下一次操作会重试。
    }
  }, []);

  const selectedCourse =
    courses.find((course) => course.id === route.courseId) ??
    courseDetail?.course ??
    null;

  function navigate(courseId: string | null, sessionId?: string | null): void {
    if (!courseId) {
      window.location.hash = "";
      return;
    }
    const next = courseHash(courseId, sessionId);
    if (window.location.hash === next) setRoute(parseRoute());
    else window.location.hash = next;
  }

  function handleOpenCitation(group: GroupedCitation): void {
    previewNonceRef.current += 1;
    setPreviewTarget(
      resolvePreviewTargetFromCitation(group, courseDetail?.documents, previewNonceRef.current),
    );
    updateLayout((prev) => (prev.rightCollapsed ? { ...prev, rightCollapsed: false } : prev));
    setRightTab("preview");
  }

  function handleOpenSource(hit: ChunkHit): void {
    previewNonceRef.current += 1;
    setPreviewTarget(
      resolvePreviewTargetFromSource(hit, courseDetail?.documents, previewNonceRef.current),
    );
    updateLayout((prev) => (prev.rightCollapsed ? { ...prev, rightCollapsed: false } : prev));
    setRightTab("preview");
  }

  function handleOpenTranscriptExcerpt(excerpt: TranscriptPreviewExcerpt): void {
    previewNonceRef.current += 1;
    setPreviewTarget({
      documentId: excerpt.documentId,
      documentTitle: excerpt.documentTitle,
      page: 1,
      quotes: excerpt.quote ? [excerpt.quote] : [],
      kind: "transcript",
      requestId: previewNonceRef.current,
    });
    updateLayout((prev) => (prev.rightCollapsed ? { ...prev, rightCollapsed: false } : prev));
    setRightTab("preview");
  }

  function handleOpenConceptSource(concept: Concept): void {
    if (!concept.documentId) return;
    const matchedDoc = courseDetail?.documents.find((doc) => doc.id === concept.documentId);
    previewNonceRef.current += 1;
    setPreviewTarget({
      documentId: concept.documentId,
      documentTitle: concept.documentTitle ?? matchedDoc?.title ?? "课程资料",
      page: concept.pageStart && concept.pageStart > 0 ? concept.pageStart : 1,
      quotes: [],
      kind: matchedDoc?.kind ?? "pdf",
      requestId: previewNonceRef.current,
    });
    updateLayout((prev) => (prev.rightCollapsed ? { ...prev, rightCollapsed: false } : prev));
    setRightTab("preview");
  }

  function handlePreviewDocument(doc: Document, options?: { openOutline?: boolean }): void {
    previewNonceRef.current += 1;
    setPreviewTarget(
      resolvePreviewTargetFromDocument(doc, previewNonceRef.current, options),
    );
    updateLayout((prev) => (prev.rightCollapsed ? { ...prev, rightCollapsed: false } : prev));
    setRightTab("preview");
  }

  function handleToggleScopeDocument(documentId: string): void {
    setScopedDocumentIds((previous) => toggleScopedDocumentId(previous, documentId));
  }

  function handleRemoveScopeDocument(documentId: string): void {
    setScopedDocumentIds((previous) => previous.filter((id) => id !== documentId));
  }

  function handleClearScope(): void {
    setScopedDocumentIds([]);
  }

  function handleFocusPreviewDocument(documentId: string): void {
    setScopedDocumentIds([documentId]);
  }

  function handleAskPage(payload: {
    documentId: string;
    documentTitle: string;
    page: number;
    kind?: DocumentKind;
    mode: "chat" | "coach";
  }): void {
    const pageRange =
      payload.kind === "pdf" || !payload.kind
        ? { documentId: payload.documentId, pageStart: payload.page, pageEnd: payload.page }
        : undefined;
    if (payload.mode === "coach") {
      const prompt = buildCoachPagePrompt(payload.documentTitle, payload.page, payload.kind);
      const startFresh = shouldStartNewCoachSession({ sessionId: route.sessionId, messages });
      setChatMode("coach");
      setPageContextChip(null);
      if (!streaming) {
        void handleSend(prompt, "coach", startFresh ? undefined : "reset", null, [payload.documentId], {
          ...(startFresh ? { forceNewSession: true } : {}),
          ...(pageRange ? { pageRange } : {}),
          sessionTitle:
            payload.kind === "pdf" || !payload.kind
              ? `考我：《${payload.documentTitle}》p.${payload.page}`
              : `考我：《${payload.documentTitle}》`,
        });
      } else {
        setDraft(prompt);
        setComposerFocusNonce((n) => n + 1);
      }
      return;
    }
    const prompt = buildAskPagePrompt(payload.documentTitle, payload.page, payload.kind);
    if (!streaming) {
      setPageContextChip(null);
      void handleSend(prompt, "chat", undefined, undefined, [payload.documentId], {
        ...(pageRange ? { pageRange } : {}),
      });
      return;
    }
    setPageContextChip({
      documentId: payload.documentId,
      documentTitle: payload.documentTitle,
      page: payload.page,
      label:
        payload.kind === "pdf" || !payload.kind
          ? `问第 ${payload.page} 页 · ${payload.documentTitle}`
          : `问资料 · ${payload.documentTitle}`,
    });
    setDraft(prompt);
    setComposerFocusNonce((n) => n + 1);
  }

  function handleAskSelection(payload: {
    documentId: string;
    documentTitle: string;
    page: number;
    kind?: DocumentKind;
    selectedText: string;
    action: "explain" | "followup";
  }): void {
    const pageRange =
      payload.kind === "pdf" || !payload.kind
        ? { documentId: payload.documentId, pageStart: payload.page, pageEnd: payload.page }
        : undefined;
    const prompt = buildSelectionPrompt(
      payload.documentTitle,
      payload.page,
      payload.selectedText,
      payload.action,
      payload.kind,
    );
    if (payload.action === "explain" && !streaming) {
      setPageContextChip(null);
      void handleSend(prompt, "chat", undefined, undefined, [payload.documentId], {
        ...(pageRange ? { pageRange } : {}),
      });
      return;
    }
    setPageContextChip({
      documentId: payload.documentId,
      documentTitle: payload.documentTitle,
      page: payload.page,
      label:
        payload.kind === "pdf" || !payload.kind
          ? `划词 p.${payload.page} · ${payload.documentTitle}`
          : `划词 · ${payload.documentTitle}`,
    });
    setDraft(prompt);
    setComposerFocusNonce((n) => n + 1);
  }

  function handleAskSection(payload: {
    documentId: string;
    documentTitle: string;
    section: DocumentSummaryNode;
    action: "guide" | "coach";
  }): void {
    const nextMode: ChatMode = payload.action === "coach" ? "coach" : "chat";
    const pageRange = {
      documentId: payload.documentId,
      pageStart: payload.section.pageStart,
      pageEnd: payload.section.pageEnd,
    };
    const prompt = buildSectionActionPrompt(
      payload.documentTitle,
      payload.section,
      payload.action,
    );
    setPageContextChip(null);
    if (nextMode === "coach") {
      const startFresh = shouldStartNewCoachSession({ sessionId: route.sessionId, messages });
      setChatMode("coach");
      if (!streaming) {
        void handleSend(prompt, "coach", startFresh ? undefined : "reset", null, [payload.documentId], {
          ...(startFresh ? { forceNewSession: true } : {}),
          pageRange,
          sessionTitle: `考我：${payload.section.title}`,
        });
      } else {
        setDraft(prompt);
        setComposerFocusNonce((n) => n + 1);
      }
      return;
    }
    if (!streaming) {
      void handleSend(prompt, "chat", undefined, null, [payload.documentId], { pageRange });
    } else {
      setDraft(prompt);
      setComposerFocusNonce((n) => n + 1);
    }
  }

  async function handleEnhanceVisionPage(documentId: string, page: number): Promise<void> {
    setError(null);
    const existing = courseDetail?.documents.find((doc) => doc.id === documentId);
    const mergedPages = [...new Set([...(existing?.visionPages ?? []), page])].sort(
      (a, b) => a - b,
    );
    try {
      const updated = await reindexDocument(documentId, { visionPages: mergedPages });
      setCourseDetail((previous) => {
        if (!previous) return previous;
        return {
          ...previous,
          documents: previous.documents.map((item) =>
            item.id === updated.id ? updated : item,
          ),
        };
      });
      setNotice(`已将第 ${page} 页加入图表/公式视觉增强队列，正在重建索引…`);
    } catch (error_) {
      setError(describeError(error_));
    }
  }

  function stopStreaming(): void {
    abortRef.current?.abort();
  }

  function selectCourse(courseId: string): void {
    abortRef.current?.abort();
    navigate(courseId, null);
  }

  function selectSession(sessionId: string): void {
    if (!route.courseId) return;
    abortRef.current?.abort();
    setSources([]);
    navigate(route.courseId, sessionId);
  }

  function newSession(): void {
    if (!route.courseId) return;
    abortRef.current?.abort();
    navigate(route.courseId, null);
    setMessages([]);
    setSources([]);
    setCoachState(null);
    setActiveConceptId(null);
    setActiveConceptTitle(null);
    setSessionSummary(null);
    setSessionProposals([]);
    setChatError(null);
    setQuestionWarning(null);
    setActiveQuestionId(null);
    setDraft("");
  }

  async function handleCreateCourse(
    name: string,
    description: string,
  ): Promise<boolean> {
    try {
      const course = await apiCreateCourse(name, description);
      setCourses((previous) => [...previous, course]);
      setError(null);
      navigate(course.id);
      return true;
    } catch (error_) {
      setError(describeError(error_));
      return false;
    }
  }

  async function handleUpdateCourse(
    courseId: string,
    input: UpdateCourseRequest,
  ): Promise<boolean> {
    setError(null);
    try {
      const updated = await apiUpdateCourse(courseId, input);
      setCourses((previous) =>
        previous.map((course) => (course.id === updated.id ? updated : course)),
      );
      setCourseDetail((previous) =>
        previous && previous.course.id === updated.id
          ? { ...previous, course: updated }
          : previous,
      );
      setNotice("已更新课程信息。");
      return true;
    } catch (error_) {
      setError(describeError(error_));
      return false;
    }
  }

  async function handleDeleteCourse(courseId: string): Promise<void> {
    setError(null);
    abortRef.current?.abort();
    try {
      await apiDeleteCourse(courseId);
      const remaining = courses.filter((course) => course.id !== courseId);
      setCourses(remaining);
      if (route.courseId === courseId) {
        navigate(remaining[0]?.id ?? null, null);
      }
      setNotice("已删除课程及其资料与对话。");
    } catch (error_) {
      setError(describeError(error_));
    }
  }

  async function handleUpload(file: File, options?: UploadDocumentOptions): Promise<void> {
    const courseId = route.courseId;
    if (!courseId) return;
    setUploading(true);
    setUploadProgressLabel(null);
    setError(null);
    try {
      const document = await uploadDocument(courseId, file, options);
      setCourseDetail((previous) => {
        if (!previous) return previous;
        return {
          ...previous,
          documents: [
            ...previous.documents.filter((item) => item.id !== document.id),
            document,
          ],
        };
      });
      setNotice(
        options?.kind === "transcript"
          ? `已上传课堂实录《${document.title}》，正在对齐与索引…`
          : `已上传《${document.title}》，正在处理…`,
      );
    } catch (error_) {
      setError(describeError(error_));
    } finally {
      setUploading(false);
      setUploadProgressLabel(null);
    }
  }

  async function handleUploadBatch(files: readonly File[]): Promise<void> {
    const courseId = route.courseId;
    if (!courseId || files.length === 0) return;
    if (files.length === 1) {
      await handleUpload(files[0]!);
      return;
    }
    setUploading(true);
    setError(null);
    let succeeded = 0;
    const errors: string[] = [];
    try {
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i]!;
        setUploadProgressLabel(`${i + 1}/${files.length}`);
        try {
          const document = await uploadDocument(courseId, file);
          succeeded += 1;
          setCourseDetail((previous) => {
            if (!previous) return previous;
            return {
              ...previous,
              documents: [
                ...previous.documents.filter((item) => item.id !== document.id),
                document,
              ],
            };
          });
        } catch (error_) {
          errors.push(`${file.name}：${describeError(error_)}`);
        }
      }
      if (succeeded > 0) {
        setNotice(`已批量上传 ${succeeded} 份资料，正在后台解析与索引…`);
      }
      if (errors.length > 0) {
        setError(`部分文件上传失败：${errors.join("；")}`);
      }
    } finally {
      setUploading(false);
      setUploadProgressLabel(null);
    }
  }

  async function handleUpdateDocument(
    documentId: string,
    input: UpdateDocumentRequest,
  ): Promise<boolean> {
    setError(null);
    try {
      const updated = await apiUpdateDocument(documentId, input);
      setCourseDetail((previous) => {
        if (!previous) return previous;
        return {
          ...previous,
          documents: previous.documents.map((item) =>
            item.id === updated.id ? updated : item,
          ),
        };
      });
      setPreviewTarget((previous) =>
        previous && previous.documentId === updated.id
          ? { ...previous, documentTitle: updated.title }
          : previous,
      );
      setNotice(
        input.linkedDocumentId !== undefined
          ? updated.linkedDocumentId
            ? `已关联主课件并重新入队对齐《${updated.title}》…`
            : `已解除主课件关联并重新入队索引《${updated.title}》…`
          : `已重命名为《${updated.title}》。`,
      );
      return true;
    } catch (error_) {
      setError(describeError(error_));
      return false;
    }
  }

  async function handleDeleteDocument(documentId: string): Promise<void> {
    setError(null);
    try {
      await apiDeleteDocument(documentId);
      pdfCache.evict(documentId);
      setCourseDetail((previous) => {
        if (!previous) return previous;
        return {
          ...previous,
          documents: previous.documents.filter((item) => item.id !== documentId),
        };
      });
      setScopedDocumentIds((previous) => previous.filter((id) => id !== documentId));
      setPreviewTarget((previous) =>
        previous && previous.documentId === documentId ? null : previous,
      );
      setPageContextChip((previous) =>
        previous && previous.documentId === documentId ? null : previous,
      );
      setNotice("已删除文档及其索引。");
    } catch (error_) {
      setError(describeError(error_));
    }
  }

  async function handleReindexAllDocuments(): Promise<void> {
    const docs = courseDetail?.documents ?? [];
    if (docs.length === 0) return;
    setError(null);
    let queuedCount = 0;
    const failed: string[] = [];
    for (const doc of docs) {
      try {
        const updated = await reindexDocument(doc.id);
        queuedCount += 1;
        setCourseDetail((previous) => {
          if (!previous) return previous;
          return {
            ...previous,
            documents: previous.documents.map((item) =>
              item.id === updated.id ? updated : item,
            ),
          };
        });
      } catch (error_) {
        failed.push(`${doc.title}：${describeError(error_)}`);
      }
    }
    if (queuedCount > 0) {
      setNotice(`已将本课程全部 ${queuedCount} 份资料加入重建索引队列。`);
    }
    if (failed.length > 0) {
      setError(`部分资料重建失败：${failed.join("；")}`);
    }
  }

  async function handleUploadQuestion(
    file: File,
    options?: { startPage?: number; endPage?: number; replacePrevious?: boolean },
  ): Promise<void> {
    const courseId = route.courseId;
    if (!courseId || parsingQuestion) return;
    setParsingQuestion(true);
    setChatError(null);
    setQuestionWarning(null);
    const isPdf = file.type === "application/pdf" || /\.pdf$/iu.test(file.name);
    if (isPdf) {
      pendingQuestionPdfFileRef.current = file;
    } else {
      pendingQuestionPdfFileRef.current = null;
    }
    const previewUrl =
      file.type.startsWith("image/") && typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(file)
        : null;
    const attachmentId = `qatt-${Date.now()}`;
    setQuestionAttachment((previous) => {
      if (previous?.previewUrl && !options?.replacePrevious) URL.revokeObjectURL(previous.previewUrl);
      return {
        id: attachmentId,
        filename: file.name || (isPdf ? "题目.pdf" : "粘贴的题目截图.png"),
        fileKind: isPdf ? "pdf" : "image",
        previewUrl: options?.replacePrevious ? (previous?.previewUrl ?? null) : previewUrl,
        status: "parsing",
        ...(options?.startPage !== undefined ? { pageStart: options.startPage } : {}),
        ...(options?.endPage !== undefined ? { pageEnd: options.endPage } : {}),
        ...(options?.replacePrevious && previous?.pageCount !== undefined
          ? { pageCount: previous.pageCount }
          : {}),
      };
    });
    try {
      const question = await parseQuestionFile(
        courseId,
        file,
        isPdf && (options?.startPage !== undefined || options?.endPage !== undefined)
          ? { startPage: options?.startPage, endPage: options?.endPage }
          : undefined,
      );
      setActiveQuestionId(question.id);
      setQuestionAttachment((previous) =>
        previous && previous.id === attachmentId
          ? {
              ...previous,
              status: "ready",
              questionId: question.id,
              ...(question.parsedText ? { parsedText: question.parsedText } : {}),
              ...(question.metadata?.pageStart !== undefined
                ? { pageStart: question.metadata.pageStart }
                : {}),
              ...(question.metadata?.pageEnd !== undefined
                ? { pageEnd: question.metadata.pageEnd }
                : {}),
              ...(question.metadata?.pageCount !== undefined
                ? { pageCount: question.metadata.pageCount }
                : {}),
              warning: question.warning ?? null,
            }
          : previous,
      );
      if (question.parsedText) {
        const nextParsed = question.parsedText;
        const prevInserted = lastInsertedQuestionTextRef.current;
        setDraft((previous) => {
          if (options?.replacePrevious && prevInserted && previous.includes(prevInserted)) {
            return previous.replace(prevInserted, nextParsed);
          }
          const trimmed = previous.trim();
          if (!trimmed) return nextParsed;
          return `${trimmed}\n\n${nextParsed}`;
        });
        lastInsertedQuestionTextRef.current = nextParsed;
      }
      if (question.warning) {
        setQuestionWarning(question.warning);
      }
      setNotice("题目已解析并回填至输入框，可核对公式与错字后发送。");
    } catch (error_) {
      const message = describeError(error_);
      setQuestionAttachment((previous) =>
        previous && previous.id === attachmentId
          ? { ...previous, status: "error", error: message }
          : previous,
      );
      setChatError(message);
    } finally {
      setParsingQuestion(false);
    }
  }

  async function handleReparseQuestionPdf(startPage: number, endPage: number): Promise<void> {
    const file = pendingQuestionPdfFileRef.current;
    if (!file || parsingQuestion) return;
    await handleUploadQuestion(file, { startPage, endPage, replacePrevious: true });
  }

  async function handleReindex(documentId: string): Promise<void> {
    setError(null);
    try {
      const document = await reindexDocument(documentId);
      setCourseDetail((previous) => {
        if (!previous) return previous;
        return {
          ...previous,
          documents: previous.documents.map((item) =>
            item.id === document.id ? document : item,
          ),
        };
      });
      setNotice("已重新加入解析队列。");
    } catch (error_) {
      setError(describeError(error_));
    }
  }

  async function handleSummarize(documentId: string): Promise<void> {
    setError(null);
    try {
      const result = await triggerDocumentSummary(documentId);
      setCourseDetail((previous) => {
        if (!previous) return previous;
        return {
          ...previous,
          documents: previous.documents.map((item) =>
            item.id === result.documentId
              ? {
                  ...item,
                  summaryStatus: result.summaryStatus,
                  summaryError: result.summaryError,
                }
              : item,
          ),
        };
      });
      setNotice(result.queued ? "已加入章节概览构建队列…" : "该文档概览正在构建中…");
    } catch (error_) {
      setError(describeError(error_));
    }
  }

  async function handleRenameSession(sessionId: string, title: string): Promise<boolean> {
    setError(null);
    try {
      const updated = await apiRenameSession(sessionId, title);
      setSessions((previous) =>
        previous.map((item) => (item.id === updated.id ? updated : item)),
      );
      return true;
    } catch (error_) {
      setError(describeError(error_));
      return false;
    }
  }

  async function handleDeleteSession(sessionId: string): Promise<void> {
    setError(null);
    const deletingCurrent = route.sessionId === sessionId;
    if (deletingCurrent) {
      abortRef.current?.abort();
    }
    try {
      await apiDeleteSession(sessionId);
      setSessions((previous) => previous.filter((item) => item.id !== sessionId));
      if (deletingCurrent && route.courseId) {
        navigate(route.courseId, null);
        setMessages([]);
        setSources([]);
        setCoachState(null);
        setActiveConceptId(null);
        setActiveConceptTitle(null);
        setSessionSummary(null);
        setSessionProposals([]);
        setChatError(null);
      }
      setNotice("已删除对话。");
    } catch (error_) {
      setError(describeError(error_));
    }
  }

  function patchProposal(
    proposalId: string,
    updater: (proposal: UiNoteProposal) => UiNoteProposal,
  ): void {
    setMessages((previous) =>
      previous.map((message) => {
        if (!message.noteProposals || !message.noteProposals.some((p) => p.id === proposalId)) {
          return message;
        }
        return {
          ...message,
          noteProposals: message.noteProposals.map((p) => (p.id === proposalId ? updater(p) : p)),
        };
      }),
    );
    setSessionProposals((previous) =>
      previous.map((proposal) => (proposal.id === proposalId ? updater(proposal) : proposal)),
    );
  }

  async function handleApplyProposal(proposalId: string): Promise<void> {
    patchProposal(proposalId, (proposal) => ({ ...proposal, busy: true, error: null }));
    try {
      await applyNoteProposal(proposalId);
      patchProposal(proposalId, (proposal) => ({
        ...proposal,
        status: "applied",
        busy: false,
        error: null,
      }));
      setNotesRefreshNonce((nonce) => nonce + 1);
      setNotice("已应用笔记修改提案，覆盖前版本已自动保存至历史快照。");
    } catch (error_) {
      const stale = error_ instanceof ApiError && error_.code === "proposal_stale";
      patchProposal(proposalId, (proposal) => ({
        ...proposal,
        status: stale ? "stale" : proposal.status,
        busy: false,
        error: describeError(error_),
      }));
    }
  }

  async function handleRejectProposal(proposalId: string): Promise<void> {
    patchProposal(proposalId, (proposal) => ({ ...proposal, busy: true, error: null }));
    try {
      await rejectNoteProposal(proposalId);
      patchProposal(proposalId, (proposal) => ({
        ...proposal,
        status: "rejected",
        busy: false,
        error: null,
      }));
      setNotice("已拒绝笔记修改提案，原笔记未作修改。");
    } catch (error_) {
      patchProposal(proposalId, (proposal) => ({
        ...proposal,
        busy: false,
        error: describeError(error_),
      }));
    }
  }

  function handleNotesSynced(result: NoteSyncResponse): void {
    setNotice(formatSyncSummary(result));
    const currentCourseId = route.courseId;
    if (!currentCourseId || currentCourseId !== result.courseId) return;
    fetchCourseDetail(currentCourseId)
      .then((detail) => setCourseDetail(detail))
      .catch(() => {
        // 左侧列表刷新失败不影响同步完成状态。
      });
  }

  function handleChatModeChange(nextMode: ChatMode): void {
    setChatMode(nextMode);
    if (!thinkingManual) {
      setThinkingRole(nextMode === "chat" ? "fast" : "smart");
    }
    if (nextMode !== "coach") {
      setActiveConceptId(null);
      setActiveConceptTitle(null);
    }
  }

  function handleThinkingRoleChange(role: ChatModelRole): void {
    setThinkingRole(role);
    setThinkingManual(true);
  }

  async function handleInspectEvidence(message: UiMessage): Promise<void> {
    if (!route.courseId) return;
    const ids = collectMessageEvidenceChunkIds(message);
    if (ids.length === 0) return;
    inspectAbortRef.current?.abort();
    const controller = new AbortController();
    inspectAbortRef.current = controller;
    setInspectedMessageId(message.id);
    updateLayout((prev) => (prev.rightCollapsed ? { ...prev, rightCollapsed: false } : prev));
    setRightTab("sources");
    try {
      const hits = await lookupChunks(route.courseId, ids, controller.signal);
      if (controller.signal.aborted) return;
      setSources(hits);
      setSourcesContextLabel(
        hits.length > 0
          ? `已加载该条历史回答的依据片段（${hits.length} 条）`
          : "该条历史回答的原始切片已随文档重建或删除失效。",
      );
    } catch (error_) {
      if (controller.signal.aborted || isAbortError(error_)) return;
      setError(describeError(error_));
    }
  }

  function handleRegenerate(assistantMessage: UiMessage, userMessage: UiMessage): void {
    if (streaming) return;
    const modeToUse: ChatMode = assistantMessage.mode ?? userMessage.mode ?? chatMode;
    void handleSend(userMessage.content, modeToUse);
  }

  function handleEditResend(userMessage: UiMessage, editedContent: string): void {
    if (streaming || !editedContent.trim()) return;
    const modeToUse: ChatMode = userMessage.mode ?? chatMode;
    void handleSend(editedContent, modeToUse);
  }

  function handleOpenSaveToNote(assistantMessage: UiMessage, userMessage?: UiMessage | null): void {
    const payload = buildSaveToNotePayload(assistantMessage, {
      userPrompt: userMessage?.content ?? null,
      courseName: selectedCourse?.name ?? null,
    });
    const canAppend = Boolean(activeNoteFile && !activeNoteFile.readOnly);
    setSaveNoteModal({
      mode: canAppend ? "append" : "new",
      path: payload.suggestedPath,
      markdown: payload.markdown,
      busy: false,
      error: null,
    });
  }

  async function handleConfirmSaveToNote(): Promise<void> {
    if (!saveNoteModal || saveNoteModal.busy) return;
    setSaveNoteModal((prev) => (prev ? { ...prev, busy: true, error: null } : null));
    try {
      if (saveNoteModal.mode === "append" && activeNoteFile && !activeNoteFile.readOnly) {
        const nextContent = `${activeNoteFile.content.trimEnd()}\n\n${saveNoteModal.markdown}`;
        const saved = await saveNoteFile({
          mountId: activeNoteFile.mountId,
          path: activeNoteFile.relativePath,
          content: nextContent,
          baseHash: activeNoteFile.contentHash,
        });
        setActiveNoteFile(saved);
        setNotesRefreshNonce((n) => n + 1);
        setSaveNoteModal(null);
        setNotice(`已追加至笔记 ${saved.relativePath}`);
      } else {
        const normalized = normalizeNewNotePath(saveNoteModal.path);
        if (!normalized) {
          setSaveNoteModal((prev) =>
            prev
              ? { ...prev, busy: false, error: "笔记路径不合法，请避免 .. 或隐藏目录。" }
              : null,
          );
          return;
        }
        const saved = await saveNoteFile({
          mountId: "default",
          path: normalized,
          content: saveNoteModal.markdown,
        });
        setNotesRefreshNonce((n) => n + 1);
        setSaveNoteModal(null);
        setNotice(`已保存至新笔记 ${saved.relativePath}`);
      }
      updateLayout((prev) => (prev.rightCollapsed ? { ...prev, rightCollapsed: false } : prev));
      setRightTab("notes");
    } catch (error_) {
      setSaveNoteModal((prev) =>
        prev ? { ...prev, busy: false, error: describeError(error_) } : null,
      );
    }
  }

  function handleOpenAddToReview(assistantMessage: UiMessage, userMessage?: UiMessage | null): void {
    const payload = buildAddToReviewPayload(assistantMessage, {
      userPrompt: userMessage?.content ?? null,
    });
    setAddReviewModal({
      title: payload.title,
      description: payload.description,
      ...(payload.documentId ? { documentId: payload.documentId } : {}),
      chunkIds: payload.chunkIds,
      busy: false,
      error: null,
    });
  }

  async function handleConfirmAddToReview(): Promise<void> {
    if (!addReviewModal || addReviewModal.busy || !route.courseId) return;
    const title = addReviewModal.title.trim();
    if (!title) {
      setAddReviewModal((prev) => (prev ? { ...prev, error: "概念标题不能为空。" } : null));
      return;
    }
    setAddReviewModal((prev) => (prev ? { ...prev, busy: true, error: null } : null));
    try {
      await apiCreateConcept(route.courseId, {
        title,
        ...(addReviewModal.description.trim()
          ? { description: addReviewModal.description.trim() }
          : {}),
        ...(addReviewModal.documentId ? { documentId: addReviewModal.documentId } : {}),
        ...(addReviewModal.chunkIds.length > 0 ? { chunkIds: addReviewModal.chunkIds } : {}),
      });
      setAddReviewModal(null);
      setReviewRefreshNonce((n) => n + 1);
      fetchDueReviews(route.courseId)
        .then((queue) => setDueReviewCount(queue.stats.dueCount))
        .catch(() => undefined);
      setNotice(`已将「${title}」加入间隔复习队列。`);
    } catch (error_) {
      setAddReviewModal((prev) =>
        prev ? { ...prev, busy: false, error: describeError(error_) } : null,
      );
    }
  }

  function handleCoachAction(action: CoachAction): void {
    const payload = buildCoachActionPayload(action, draft);
    if (!payload.message) return;
    if (draft.trim()) setDraft("");
    if (action === "reset") {
      setActiveConceptId(null);
      setActiveConceptTitle(null);
      void handleSend(payload.message, "coach", payload.coachAction, null);
      return;
    }
    void handleSend(payload.message, "coach", payload.coachAction);
  }

  function handleStartCoachReview(concept: Concept): void {
    if (!route.courseId || streaming) return;
    setChatMode("coach");
    setActiveConceptId(concept.id);
    setActiveConceptTitle(concept.title);
    const sameActiveConcept =
      coachState !== null &&
      coachState.conceptId === concept.id &&
      coachState.stage !== "resolved" &&
      coachState.stage !== "revealed";
    const startFresh =
      !sameActiveConcept &&
      shouldStartNewCoachSession({ sessionId: route.sessionId, messages });
    const action: CoachAction | undefined = sameActiveConcept ? "reset" : undefined;
    void handleSend(
      buildConceptCoachPrompt(concept.title),
      "coach",
      action,
      concept.id,
      undefined,
      startFresh
        ? { forceNewSession: true, sessionTitle: `抽查：${concept.title}` }
        : undefined,
    );
  }

  function handleOpenPlanTaskInCourse(task: StudyPlanTask): void {
    if (task.conceptId) {
      const matched = courseConcepts.find((item) => item.id === task.conceptId);
      if (matched) {
        handleStartCoachReview(matched);
      } else {
        setChatMode("coach");
        setActiveConceptId(task.conceptId);
        setActiveConceptTitle(task.conceptTitle ?? task.title);
        void handleSend(
          buildConceptCoachPrompt(task.conceptTitle ?? task.title),
          "coach",
          undefined,
          task.conceptId,
        );
      }
      return;
    }
    if (task.documentId) {
      previewNonceRef.current += 1;
      setPreviewTarget({
        documentId: task.documentId,
        documentTitle: task.documentTitle ?? task.title,
        page: task.pageStart ?? 1,
        ...(task.pageEnd ? { pageEnd: task.pageEnd } : {}),
        quotes: [],
        openOutline: Boolean(task.summaryNodeId),
        requestId: previewNonceRef.current,
      });
      updateLayout((prev) => (prev.rightCollapsed ? { ...prev, rightCollapsed: false } : prev));
      setRightTab("preview");
    }
  }

  function handleOpenCoursePlan(targetCourseId: string): void {
    if (route.courseId !== targetCourseId) {
      navigate(targetCourseId, null);
    }
    reviewSubViewNonceRef.current += 1;
    setRequestedReviewSubView({ view: "plan", nonce: reviewSubViewNonceRef.current });
    updateLayout((prev) => (prev.rightCollapsed ? { ...prev, rightCollapsed: false } : prev));
    setRightTab("review");
  }

  function handleOpenDocumentPageCrossCourse(
    targetCourseId: string,
    documentId: string,
    documentTitle: string,
    page: number,
  ): void {
    previewNonceRef.current += 1;
    const target: PreviewTarget = {
      documentId,
      documentTitle,
      page: Math.max(1, page),
      quotes: [],
      requestId: previewNonceRef.current,
    };
    if (route.courseId !== targetCourseId) {
      pendingCrossCourseActionRef.current = {
        courseId: targetCourseId,
        type: "preview",
        target,
      };
      navigate(targetCourseId, null);
      return;
    }
    setPreviewTarget(target);
    updateLayout((prev) => (prev.rightCollapsed ? { ...prev, rightCollapsed: false } : prev));
    setRightTab("preview");
  }

  function handleOpenSessionCrossCourse(targetCourseId: string, sessionId: string): void {
    navigate(targetCourseId, sessionId);
  }

  function handleCrossCourseTask(targetCourseId: string, task: StudyPlanTask): void {
    if (task.conceptId) {
      const conceptTitle = task.conceptTitle ?? task.title;
      if (targetCourseId === route.courseId) {
        handleOpenPlanTaskInCourse(task);
        return;
      }
      pendingCrossCourseActionRef.current = {
        courseId: targetCourseId,
        type: "coach",
        conceptId: task.conceptId,
        conceptTitle,
        prompt: buildConceptCoachPrompt(conceptTitle),
      };
      navigate(targetCourseId, null);
      return;
    }
    if (task.documentId) {
      handleOpenDocumentPageCrossCourse(
        targetCourseId,
        task.documentId,
        task.documentTitle ?? task.title,
        task.pageStart ?? 1,
      );
      return;
    }
    handleOpenCoursePlan(targetCourseId);
  }

  function handleCrossCourseConceptReview(targetCourseId: string, concept: Concept): void {
    if (targetCourseId !== route.courseId) {
      pendingCrossCourseActionRef.current = {
        courseId: targetCourseId,
        type: "coach",
        conceptId: concept.id,
        conceptTitle: concept.title,
        prompt: buildConceptCoachPrompt(concept.title),
      };
      navigate(targetCourseId, null);
      return;
    }
    handleStartCoachReview(concept);
  }

  function handlePlanMutated(): void {
    setReviewRefreshNonce((nonce) => nonce + 1);
    setTodayRefreshNonce((nonce) => nonce + 1);
    refreshTodayBadge();
  }

  async function handleSend(
    overrideText?: string,
    overrideMode?: ChatMode,
    coachAction?: CoachAction,
    overrideConceptId?: string | null,
    overrideDocumentIds?: string[],
    extra?: {
      forceNewSession?: boolean;
      pageRange?: ChatStreamRequest["pageRange"];
      sessionTitle?: string;
    },
  ): Promise<void> {
    const usingOverride = overrideText !== undefined;
    const text = (overrideText ?? draft).trim();
    const courseId = route.courseId;
    if (!text || !courseId || streaming) return;
    const activeMode: ChatMode = overrideMode ?? chatMode;
    const boundConceptId =
      activeMode === "coach"
        ? overrideConceptId !== undefined
          ? overrideConceptId
          : activeConceptId
        : null;

    const chipForTurn = !usingOverride ? pageContextChip : null;
    const effectiveDocumentIds =
      overrideDocumentIds !== undefined
        ? overrideDocumentIds
        : chipForTurn
          ? [chipForTurn.documentId]
          : resolveEffectiveDocumentIds(scopedDocumentIds, courseDetail?.documents);
    const effectivePageRange =
      extra?.pageRange ??
      (chipForTurn &&
      (courseDetail?.documents.find((doc) => doc.id === chipForTurn.documentId)?.kind ?? "pdf") ===
        "pdf"
        ? {
            documentId: chipForTurn.documentId,
            pageStart: chipForTurn.page,
            pageEnd: chipForTurn.page,
          }
        : undefined);
    const usedQuestionId = !usingOverride ? activeQuestionId : null;
    if (!usingOverride) {
      setDraft("");
      setPageContextChip(null);
      pendingQuestionPdfFileRef.current = null;
      lastInsertedQuestionTextRef.current = null;
      clearQuestionAttachment();
    }
    setChatError(null);
    setSources([]);
    setSourcesContextLabel(null);
    setInspectedMessageId(null);
    setToolActivity(null);

    const controller = new AbortController();
    abortRef.current = controller;

    const forceNew = extra?.forceNewSession === true;
    let sessionId = forceNew ? null : route.sessionId;
    if (forceNew) {
      setCoachState(null);
      setActiveConceptId(null);
      setActiveConceptTitle(null);
      setSessionSummary(null);
      setSessionProposals([]);
      setSessionProcedureId(null);
    }
    if (!sessionId) {
      try {
        const initialTitle = (extra?.sessionTitle ?? text).replace(/\s+/gu, " ").trim().slice(0, 60);
        const session = await apiCreateSession(
          { courseId, title: initialTitle },
          controller.signal,
        );
        if (controller.signal.aborted || abortRef.current !== controller) return;
        sessionId = session.id;
        setSessions((previous) => [session, ...previous]);
      } catch (error_) {
        if (abortRef.current === controller) abortRef.current = null;
        if (controller.signal.aborted || isAbortError(error_)) return;
        setChatError(describeError(error_));
        if (!usingOverride) setDraft(text);
        return;
      }
    }

    if (controller.signal.aborted || abortRef.current !== controller) return;

    const assistantId = `${STREAMING_ID}-${Date.now()}`;
    const localUserId = `local-user-${Date.now()}`;
    const nextPair: UiMessage[] = [
      {
        id: localUserId,
        role: "user",
        content: text,
        citations: [],
        grounding: null,
        mode: activeMode,
        pending: false,
      },
      {
        id: assistantId,
        role: "assistant",
        content: "",
        citations: [],
        grounding: null,
        mode: activeMode,
        pending: true,
      },
    ];
    setMessages((previous) => (forceNew ? nextPair : [...previous, ...nextPair]));

    setStreaming(true);
    setPhase("retrieving");

    let answer = "";
    let pendingFlush = false;
    let rafId: number | null = null;
    const citations: Citation[] = [];
    let completed = false;
    let streamError: string | null = null;
    const updateAssistant = (update: (message: UiMessage) => UiMessage): void => {
      setMessages((previous) =>
        previous.map((message) => (message.id === assistantId ? update(message) : message)),
      );
    };
    const flushTokens = (): void => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (!pendingFlush) return;
      pendingFlush = false;
      const snapshot = answer;
      updateAssistant((message) => ({
        ...message,
        content: snapshot,
        pending: true,
      }));
    };
    const scheduleTokenFlush = (): void => {
      pendingFlush = true;
      if (rafId !== null) return;
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          flushTokens();
        });
      } else {
        flushTokens();
      }
    };

    try {
      await streamChat(
        {
          courseId,
          message: text,
          groundingPolicy: strictMode ? "strict" : "allow-supplement",
          mode: activeMode,
          thinking: thinkingRole,
          ...(!forceNew && sessionProcedureId ? { procedureId: sessionProcedureId } : {}),
          ...(effectiveDocumentIds && effectiveDocumentIds.length > 0
            ? { documentIds: effectiveDocumentIds }
            : {}),
          ...(effectivePageRange ? { pageRange: effectivePageRange } : {}),
          ...(activeMode === "coach" && coachAction ? { coachAction } : {}),
          ...(boundConceptId ? { conceptId: boundConceptId } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(usedQuestionId ? { questionId: usedQuestionId } : {}),
        },
        (event) => {
          switch (event.event) {
            case "status":
              setPhase(event.data.phase);
              if (event.data.phase === "validating") setToolActivity(null);
              break;
            case "tool_activity":
              setToolActivity(event.data);
              break;
            case "sources":
              setSources(event.data.hits);
              setSourcesContextLabel(null);
              break;
            case "coach_state":
              setCoachState((previous) => reduceCoachSseEvent(previous, event));
              if (event.data.conceptId !== undefined) {
                setActiveConceptId(event.data.conceptId);
                if (event.data.conceptId === null) {
                  setActiveConceptTitle(null);
                }
              }
              break;
            case "mastery_update":
              updateAssistant((message) => ({
                ...message,
                masteryUpdate: reduceMasteryUpdateSseEvent(message.masteryUpdate, event),
              }));
              setReviewRefreshNonce((nonce) => nonce + 1);
              setTodayRefreshNonce((nonce) => nonce + 1);
              refreshTodayBadge();
              refreshMemoryBadge();
              fetchDueReviews(courseId)
                .then((queue) => setDueReviewCount(queue.stats.dueCount))
                .catch(() => undefined);
              break;
            case "note_proposal":
              updateAssistant((message) => ({
                ...message,
                noteProposals: reduceNoteProposalSseEvent(message.noteProposals ?? [], event),
              }));
              break;
            case "profile_proposal":
            case "procedure_proposal":
              setMemoryRefreshNonce((nonce) => nonce + 1);
              refreshMemoryBadge();
              break;
            case "token":
              answer += event.data.text;
              scheduleTokenFlush();
              break;
            case "citation":
              citations.push(event.data.citation);
              updateAssistant((message) => ({ ...message, citations: [...citations] }));
              break;
            case "done":
              flushTokens();
              completed = true;
              // I-02 / D-6：生成层流式可能先显示了模型原文，`done.answer` 是落库的权威正文
              // （校验失败时已替换为拒答文案），前端以它为准覆盖。
              updateAssistant((message) => ({
                ...message,
                id: event.data.messageId,
                content: event.data.answer,
                grounding: event.data.grounding,
                segments: event.data.segments ?? null,
                notFound: event.data.notFound === true,
                truncated: event.data.truncated === true,
                mode: event.data.mode ?? activeMode,
                coachMeta: event.data.coachMeta ?? null,
                pending: false,
                citations: event.data.refused ? [] : message.citations,
              }));
              if (event.data.coachMeta) {
                setCoachState((previous) => reduceCoachSseEvent(previous, event));
              }
              if (event.data.refused && answer.trim().length > 0) {
                setNotice("引用校验未通过，已替换为拒答说明。");
              }
              setPhase(null);
              setTodayRefreshNonce((nonce) => nonce + 1);
              refreshTodayBadge();
              refreshMemoryBadge();
              {
                const resolvedSessionId = event.data.sessionId ?? sessionId;
                if (resolvedSessionId) {
                  fetchSessionMemory(resolvedSessionId)
                    .then((summary) => setSessionSummary(summary))
                    .catch(() => undefined);
                }
              }
              if (event.data.sessionId) {
                navigate(courseId, event.data.sessionId);
              }
              break;
            case "error":
              flushTokens();
              streamError = event.data.message;
              break;
          }
        },
        controller.signal,
      );
    } catch (error_) {
      flushTokens();
      if (controller.signal.aborted || isAbortError(error_)) {
        updateAssistant((message) => ({
          ...message,
          pending: false,
          content: message.content || "（已停止生成）",
        }));
        setNotice("已停止生成本次回答。");
      } else {
        streamError = describeError(error_);
      }
    } finally {
      flushTokens();
      if (abortRef.current === controller) {
        setStreaming(false);
        setPhase(null);
        setToolActivity(null);
        abortRef.current = null;
      }
      if (streamError) {
        setChatError(streamError);
        updateAssistant((message) => ({ ...message, pending: false }));
      } else if (!completed && !controller.signal.aborted) {
        setChatError("回答未完成，请重试。");
        updateAssistant((message) => ({ ...message, pending: false }));
      }
      if (courseId === currentCourseIdRef.current) {
        void refreshSessions(courseId);
      }
    }
  }

  const workspaceStyle = resolveWorkspaceCssVars(layout) as React.CSSProperties;

  return (
    <div className={`app-shell${resizingPane ? " app-shell-resizing" : ""}`}>
      <header className="app-header">
        <div className="brand">
          <button
            type="button"
            className={`header-icon-btn${!layout.leftCollapsed ? " active" : ""}`}
            aria-label={layout.leftCollapsed ? "展开左侧资料栏（Ctrl+B）" : "收起左侧资料栏（Ctrl+B）"}
            aria-pressed={!layout.leftCollapsed}
            title="折叠/展开左栏（Ctrl/Cmd + B）"
            onClick={() =>
              updateLayout((prev) => ({ ...prev, leftCollapsed: !prev.leftCollapsed }))
            }
          >
            <PanelLeftIcon size={15} />
          </button>
          <span className="brand-mark" aria-hidden="true">
            <BrandLogoIcon size={15} />
          </span>
          <h1>Study Agent</h1>
          {selectedCourse && (
            <span className="header-breadcrumb" title={selectedCourse.name}>
              <span className="header-breadcrumb-sep" aria-hidden="true">
                /
              </span>
              <span className="header-course-name">{selectedCourse.name}</span>
            </span>
          )}
        </div>
        <div className="header-status-group">
          <button
            type="button"
            className="header-quick-jump-btn header-today-btn"
            aria-label="打开跨课程今日学习总览（Ctrl+J）"
            title="跨课程今日待办、计划调整与今日已学汇总（Ctrl/Cmd + J）"
            onClick={() => setTodayModalOpen(true)}
          >
            <CalendarIcon size={12} />
            <span>今日</span>
            {todayPendingCount > 0 && (
              <span className="count-badge">{todayPendingCount}</span>
            )}
          </button>
          <button
            type="button"
            className="header-quick-jump-btn header-memory-btn"
            aria-label="打开记忆与教学流程（Ctrl+M）"
            title="跨课程全局画像与可版本化教学流程（Ctrl/Cmd + M）"
            onClick={() => setMemoryModalOpen(true)}
          >
            <SparklesIcon size={12} />
            <span>记忆</span>
            {memoryPendingCount > 0 && (
              <span className="count-badge">{memoryPendingCount}</span>
            )}
          </button>
          <button
            type="button"
            className="header-quick-jump-btn"
            aria-label="打开课程内快速搜索（Ctrl+K）"
            title="快速搜索课程、课件、对话与概念（Ctrl/Cmd + K）"
            onClick={() => setCommandPaletteOpen(true)}
          >
            <SearchIcon size={12} />
            <span>快速跳转</span>
            <kbd className="header-kbd">Ctrl+K</kbd>
          </button>
          <div className="diagnostics-anchor" ref={diagnosticsAnchorRef}>
            <button
              type="button"
              className={`health health-btn health-${
                health.status === "ok" && health.degraded ? "degraded" : health.status
              }`}
              aria-expanded={diagnosticsOpen}
              aria-haspopup="dialog"
              title="点击查看 Chat / Embedding / Rerank / Vision 引擎连通与降级诊断"
              onClick={() => {
                setDiagnosticsOpen((open) => {
                  const nextOpen = !open;
                  if (nextOpen && !diagnosticsLoading) {
                    void runDiagnostics();
                  }
                  return nextOpen;
                });
              }}
            >
              <span className="health-dot" aria-hidden="true" />
              <span>
                {health.status === "loading"
                  ? "检测中…"
                  : health.status === "error"
                    ? "连接异常"
                    : health.degraded
                      ? "部分降级"
                      : "引擎就绪"}
              </span>
            </button>
            {diagnosticsOpen && (
              <div
                className="diagnostics-popover"
                role="dialog"
                aria-label="引擎健康诊断"
              >
                <div className="diagnostics-head">
                  <div className="diagnostics-title">
                    <ActivityIcon size={14} />
                    <span>引擎健康诊断</span>
                  </div>
                  <div className="diagnostics-head-actions">
                    <button
                      type="button"
                      className="text-button"
                      disabled={diagnosticsLoading}
                      onClick={() => void runDiagnostics()}
                    >
                      <RefreshCwIcon size={12} />
                      <span>{diagnosticsLoading ? "检测中…" : "重新检测"}</span>
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label="关闭诊断面板"
                      onClick={() => setDiagnosticsOpen(false)}
                    >
                      <XIcon size={12} />
                    </button>
                  </div>
                </div>
                {diagnosticsError && (
                  <p className="diagnostics-error" role="alert">
                    {diagnosticsError}
                  </p>
                )}
                {diagnostics ? (
                  <ul className="diagnostics-list">
                    {(
                      [
                        ["chat", "对话模型（Chat）"],
                        ["embedding", "向量服务（Embedding）"],
                        ["rerank", "重排服务（Rerank）"],
                        ["vision", "视觉模型（Vision / OCR）"],
                      ] as const
                    ).map(([key, label]) => {
                      const role = diagnostics.roles[key];
                      const stateClass = !role.configured
                        ? "unconfigured"
                        : role.reachable
                          ? "ok"
                          : "degraded";
                      const stateLabel = !role.configured
                        ? "未配置"
                        : role.reachable
                          ? "在线"
                          : "离线 / 降级";
                      return (
                        <li key={key} className={`diagnostics-row diagnostics-row-${stateClass}`}>
                          <div className="diagnostics-row-top">
                            <span className="diagnostics-role-name">{label}</span>
                            <span className={`diagnostics-pill diagnostics-pill-${stateClass}`}>
                              {stateLabel}
                            </span>
                          </div>
                          <div className="diagnostics-row-meta">
                            <span>{role.model ?? "—"}</span>
                            {role.latencyMs !== null && role.latencyMs !== undefined && (
                              <span className="diagnostics-latency">{role.latencyMs} ms</span>
                            )}
                          </div>
                          {role.warning && (
                            <p className="diagnostics-role-warn">{role.warning}</p>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="muted diagnostics-loading-note">
                    {diagnosticsLoading ? "正在探测各角色服务连通性…" : "点击「重新检测」刷新状态。"}
                  </p>
                )}
              </div>
            )}
          </div>
          <button
            type="button"
            className="theme-toggle-btn"
            aria-label={resolvedTheme === "dark" ? "切换为日间暖纸主题" : "切换为夜间深墨主题"}
            aria-pressed={resolvedTheme === "dark"}
            title={resolvedTheme === "dark" ? "切换日间（Warm Paper）" : "切换夜间（Obsidian Ink）"}
            onClick={handleToggleTheme}
          >
            {resolvedTheme === "dark" ? <SunIcon size={14} /> : <MoonIcon size={14} />}
            <span className="theme-toggle-label">
              {resolvedTheme === "dark" ? "日间" : "夜间"}
            </span>
          </button>
          <button
            type="button"
            className={`header-icon-btn${!layout.rightCollapsed ? " active" : ""}`}
            aria-label={layout.rightCollapsed ? "展开右侧辅助栏（Ctrl+\\）" : "收起右侧辅助栏（Ctrl+\\）"}
            aria-pressed={!layout.rightCollapsed}
            title="折叠/展开右栏（Ctrl/Cmd + \）"
            onClick={() =>
              updateLayout((prev) => ({ ...prev, rightCollapsed: !prev.rightCollapsed }))
            }
          >
            <PanelRightIcon size={15} />
          </button>
        </div>
      </header>

      {error && (
        <div className="banner banner-error" role="alert">
          <span>{error}</span>
          <button type="button" className="text-button" onClick={() => setError(null)}>
            关闭
          </button>
        </div>
      )}
      {notice && (
        <div className="banner banner-notice" role="status">
          {notice}
        </div>
      )}

      <main
        className={`workspace${
          rightTab === "preview" || rightTab === "notes" || rightTab === "review"
            ? " workspace-preview"
            : ""
        }${layout.leftCollapsed ? " workspace-left-collapsed" : ""}${
          layout.rightCollapsed ? " workspace-right-collapsed" : ""
        }`}
        style={workspaceStyle}
      >
        {!layout.leftCollapsed && (
          <>
            <Sidebar
              courses={courses}
              detail={courseDetail}
              sessions={sessions}
              selectedCourseId={route.courseId}
              selectedSessionId={route.sessionId}
              loadingCourses={loadingCourses}
              loadingCourse={loadingCourse}
              uploading={uploading}
              uploadProgressLabel={uploadProgressLabel}
              activePreviewDocumentId={
                rightTab === "preview" ? (previewTarget?.documentId ?? null) : null
              }
              scopedDocumentIds={scopedDocumentIds}
              openCreateCourseNonce={openCreateCourseNonce}
              onUnsupportedFiles={setError}
              onSelectCourse={selectCourse}
              onSelectSession={selectSession}
              onNewSession={newSession}
              onRenameSession={handleRenameSession}
              onDeleteSession={handleDeleteSession}
              onCreateCourse={handleCreateCourse}
              onUpdateCourse={handleUpdateCourse}
              onDeleteCourse={handleDeleteCourse}
              onUpload={handleUpload}
              onUploadBatch={handleUploadBatch}
              onPreviewDocument={handlePreviewDocument}
              onToggleScopeDocument={handleToggleScopeDocument}
              onClearScope={handleClearScope}
              onUpdateDocument={handleUpdateDocument}
              onDeleteDocument={handleDeleteDocument}
              onReindex={handleReindex}
              onReindexAllDocuments={handleReindexAllDocuments}
              onSummarize={handleSummarize}
            />
            <div
              className={`pane-resizer${resizingPane === "left" ? " active" : ""}`}
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label="拖拽或使用方向键调整左侧资料栏宽度"
              aria-valuemin={MIN_LEFT_WIDTH}
              aria-valuemax={MAX_LEFT_WIDTH}
              aria-valuenow={layout.leftWidth}
              onPointerDown={(event) => startPaneResize("left", event)}
              onKeyDown={(event) => {
                if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                  event.preventDefault();
                  const delta = event.key === "ArrowRight" ? 16 : -16;
                  updateLayout((prev) => ({
                    ...prev,
                    leftWidth: clampLeftWidth(prev.leftWidth + delta),
                  }));
                }
              }}
            />
          </>
        )}
        <ChatPanel
          course={selectedCourse}
          messages={messages}
          streaming={streaming}
          phase={phase}
          toolActivity={toolActivity}
          error={chatError}
          loading={loadingSession}
          draft={draft}
          strictMode={strictMode}
          onStrictModeChange={setStrictMode}
          chatMode={chatMode}
          onChatModeChange={handleChatModeChange}
          thinkingRole={thinkingRole}
          onThinkingRoleChange={handleThinkingRoleChange}
          availableProcedures={filterSelectableProcedures(
            proceduresList,
            chatMode,
            selectedCourse?.domain ?? null,
          )}
          activeProcedureId={sessionProcedureId ?? selectedCourse?.defaultProcedureId ?? null}
          onProcedureChange={(nextProcId) => {
            const prevProcId = sessionProcedureId;
            setSessionProcedureId(nextProcId);
            if (route.sessionId) {
              apiUpdateSession(route.sessionId, {
                procedureId: nextProcId,
              }).catch((err: unknown) => {
                setSessionProcedureId(prevProcId);
                setChatError(describeError(err));
              });
            }
          }}
          inspectedMessageId={inspectedMessageId}
          onInspectEvidence={(msg) => void handleInspectEvidence(msg)}
          onRegenerate={handleRegenerate}
          onEditResend={handleEditResend}
          onSaveToNote={handleOpenSaveToNote}
          onAddToReview={handleOpenAddToReview}
          coachState={coachState}
          activeConceptTitle={activeConceptTitle}
          sessionSummary={sessionSummary}
          onCoachAction={handleCoachAction}
          sessionProposals={sessionProposals}
          onApplyProposal={(id) => void handleApplyProposal(id)}
          onRejectProposal={(id) => void handleRejectProposal(id)}
          parsingQuestion={parsingQuestion}
          questionWarning={questionWarning}
          onDismissQuestionWarning={() => setQuestionWarning(null)}
          onUploadQuestion={handleUploadQuestion}
          onReparseQuestionPdf={handleReparseQuestionPdf}
          questionAttachment={questionAttachment}
          onRemoveQuestionAttachment={clearQuestionAttachment}
          scopedDocuments={(courseDetail?.documents ?? []).filter((doc) =>
            scopedDocumentIds.includes(doc.id),
          )}
          previewDocument={
            previewTarget &&
            courseDetail?.documents.some((doc) => doc.id === previewTarget.documentId)
              ? { id: previewTarget.documentId, title: previewTarget.documentTitle }
              : null
          }
          onRemoveScopeDocument={handleRemoveScopeDocument}
          onClearScope={handleClearScope}
          onFocusPreviewDocument={handleFocusPreviewDocument}
          pageContextChip={pageContextChip}
          onClearPageContext={() => setPageContextChip(null)}
          composerFocusNonce={composerFocusNonce}
          onDraftChange={setDraft}
          onSend={() => void handleSend()}
          onContinue={(mode) => void handleSend("继续", mode ?? chatMode)}
          onOpenCitation={handleOpenCitation}
          onStop={stopStreaming}
          onNewSession={newSession}
          onPickPrompt={setDraft}
          onRequestCreateCourse={() => {
            updateLayout((prev) => ({ ...prev, leftCollapsed: false }));
            setOpenCreateCourseNonce((n) => n + 1);
          }}
        />
        {!layout.rightCollapsed && (
          <>
            <div
              className={`pane-resizer${resizingPane === "right" ? " active" : ""}`}
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label="拖拽或使用方向键调整右侧辅助栏宽度"
              aria-valuemin={MIN_RIGHT_WIDTH}
              aria-valuemax={MAX_RIGHT_WIDTH}
              aria-valuenow={layout.rightWidth}
              onPointerDown={(event) => startPaneResize("right", event)}
              onKeyDown={(event) => {
                if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                  event.preventDefault();
                  const delta = event.key === "ArrowLeft" ? 16 : -16;
                  updateLayout((prev) => ({
                    ...prev,
                    rightWidth: clampRightWidth(prev.rightWidth + delta),
                  }));
                }
              }}
            />
            <SourcesPanel
              sources={sources}
              sourcesContextLabel={sourcesContextLabel}
              active={streaming}
              activeTab={rightTab}
              onTabChange={setRightTab}
              previewTarget={previewTarget}
              documents={courseDetail?.documents}
              concepts={courseConcepts}
              pdfCache={pdfCache}
              onOpenSource={handleOpenSource}
              onOpenTranscript={handleOpenTranscriptExcerpt}
              onAskPage={handleAskPage}
              onAskSelection={handleAskSelection}
              onAskSection={handleAskSection}
              onEnhanceVisionPage={handleEnhanceVisionPage}
              courseId={route.courseId}
              courseName={selectedCourse?.name ?? null}
              scopedDocumentIds={scopedDocumentIds}
              notesRefreshNonce={notesRefreshNonce}
              onNotesSynced={handleNotesSynced}
              onActiveNoteFileChange={setActiveNoteFile}
              reviewRefreshNonce={reviewRefreshNonce}
              dueReviewCount={dueReviewCount}
              activeConceptId={activeConceptId}
              onStartCoachReview={handleStartCoachReview}
              onOpenConceptSource={handleOpenConceptSource}
              onOpenPlanTask={handleOpenPlanTaskInCourse}
              onOpenSession={(sessionId) => {
                if (route.courseId) handleOpenSessionCrossCourse(route.courseId, sessionId);
              }}
              onOpenDocumentPage={(documentId, documentTitle, page) => {
                if (route.courseId) {
                  handleOpenDocumentPageCrossCourse(route.courseId, documentId, documentTitle, page);
                }
              }}
              onPlanMutated={handlePlanMutated}
              requestedReviewSubView={requestedReviewSubView}
              onReviewNotice={setNotice}
              onDueCountChange={setDueReviewCount}
            />
          </>
        )}
      </main>

      {todayModalOpen && (
        <Suspense fallback={null}>
          <LazyTodayOverviewModal
            open={todayModalOpen}
            refreshNonce={todayRefreshNonce}
            onClose={() => setTodayModalOpen(false)}
            onSummaryChange={setTodayPendingCount}
            onOpenTask={handleCrossCourseTask}
            onStartConceptReview={handleCrossCourseConceptReview}
            onOpenSession={handleOpenSessionCrossCourse}
            onOpenDocumentPage={handleOpenDocumentPageCrossCourse}
            onOpenCoursePlan={handleOpenCoursePlan}
            onPlanMutated={() => setReviewRefreshNonce((nonce) => nonce + 1)}
          />
        </Suspense>
      )}

      {memoryModalOpen && (
        <Suspense fallback={null}>
          <LazyMemoryStudioModal
            open={memoryModalOpen}
            refreshNonce={memoryRefreshNonce}
            course={selectedCourse}
            onClose={() => setMemoryModalOpen(false)}
            onCourseUpdated={(updated) => {
              setCourses((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
              setCourseDetail((prev) =>
                prev && prev.course.id === updated.id ? { ...prev, course: updated } : prev,
              );
            }}
            onProceduresChanged={setProceduresList}
            onPendingCountChange={setMemoryPendingCount}
          />
        </Suspense>
      )}

      {commandPaletteOpen && (
        <Suspense fallback={null}>
          <LazyCommandPalette
            open={commandPaletteOpen}
            courses={courses}
            documents={courseDetail?.documents ?? []}
            sessions={sessions}
            concepts={courseConcepts}
            onClose={() => setCommandPaletteOpen(false)}
            onSelectCourse={selectCourse}
            onSelectDocument={(doc) => handlePreviewDocument(doc)}
            onSelectSession={selectSession}
            onSelectConcept={(concept) => handleStartCoachReview(concept)}
          />
        </Suspense>
      )}

      {saveNoteModal && (
        <ModalDialog
          open={true}
          ariaLabel="一键存入笔记"
          contentClassName="action-modal"
          onClose={() => {
            if (!saveNoteModal.busy) setSaveNoteModal(null);
          }}
        >
          <div className="action-modal-head">
              <h3>存入个人笔记</h3>
              <button
                type="button"
                className="icon-button"
                aria-label="关闭"
                onClick={() => setSaveNoteModal(null)}
              >
                <XIcon size={13} />
              </button>
            </div>
            {activeNoteFile && !activeNoteFile.readOnly && (
              <div className="action-modal-mode-row" role="radiogroup" aria-label="保存方式">
                <button
                  type="button"
                  role="radio"
                  aria-checked={saveNoteModal.mode === "append"}
                  className={`mode-segment-btn${saveNoteModal.mode === "append" ? " active" : ""}`}
                  onClick={() =>
                    setSaveNoteModal((prev) => (prev ? { ...prev, mode: "append", error: null } : null))
                  }
                >
                  追加至当前笔记（{activeNoteFile.relativePath}）
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={saveNoteModal.mode === "new"}
                  className={`mode-segment-btn${saveNoteModal.mode === "new" ? " active" : ""}`}
                  onClick={() =>
                    setSaveNoteModal((prev) => (prev ? { ...prev, mode: "new", error: null } : null))
                  }
                >
                  新建笔记文件
                </button>
              </div>
            )}
            {saveNoteModal.mode === "new" && (
              <label className="action-modal-field">
                <span>保存路径（相对默认笔记库）</span>
                <input
                  value={saveNoteModal.path}
                  onChange={(event) =>
                    setSaveNoteModal((prev) =>
                      prev ? { ...prev, path: event.target.value, error: null } : null,
                    )
                  }
                  placeholder="courses/课程名/note.md"
                />
              </label>
            )}
            <label className="action-modal-field">
              <span>写入内容（已附文档页码引用，可微调）</span>
              <textarea
                rows={8}
                value={saveNoteModal.markdown}
                onChange={(event) =>
                  setSaveNoteModal((prev) =>
                    prev ? { ...prev, markdown: event.target.value } : null,
                  )
                }
              />
            </label>
            {saveNoteModal.error && (
              <p className="inline-error" role="alert">
                {saveNoteModal.error}
              </p>
            )}
            <div className="action-modal-footer">
              <button
                type="button"
                className="secondary-button"
                disabled={saveNoteModal.busy}
                onClick={() => setSaveNoteModal(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="primary-button"
                disabled={saveNoteModal.busy}
                onClick={() => void handleConfirmSaveToNote()}
              >
                {saveNoteModal.busy ? "保存中…" : "确认存入笔记"}
              </button>
            </div>
        </ModalDialog>
      )}

      {addReviewModal && (
        <ModalDialog
          open={true}
          ariaLabel="加入间隔复习"
          contentClassName="action-modal"
          onClose={() => {
            if (!addReviewModal.busy) setAddReviewModal(null);
          }}
        >
          <div className="action-modal-head">
              <h3>加入间隔复习队列</h3>
              <button
                type="button"
                className="icon-button"
                aria-label="关闭"
                onClick={() => setAddReviewModal(null)}
              >
                <XIcon size={13} />
              </button>
            </div>
            <label className="action-modal-field">
              <span>概念标题</span>
              <input
                value={addReviewModal.title}
                onChange={(event) =>
                  setAddReviewModal((prev) =>
                    prev ? { ...prev, title: event.target.value, error: null } : null,
                  )
                }
                placeholder="例如：B+ 树分裂与叶子链表"
              />
            </label>
            <label className="action-modal-field">
              <span>核心要点 / 检验标准</span>
              <textarea
                rows={5}
                value={addReviewModal.description}
                onChange={(event) =>
                  setAddReviewModal((prev) =>
                    prev ? { ...prev, description: event.target.value } : null,
                  )
                }
              />
            </label>
            <p className="muted action-modal-meta">
              已自动关联 {addReviewModal.chunkIds.length} 条校验通过的课件切片，后续教练抽查将自动回溯原页。
            </p>
            {addReviewModal.error && (
              <p className="inline-error" role="alert">
                {addReviewModal.error}
              </p>
            )}
            <div className="action-modal-footer">
              <button
                type="button"
                className="secondary-button"
                disabled={addReviewModal.busy}
                onClick={() => setAddReviewModal(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="primary-button"
                disabled={addReviewModal.busy}
                onClick={() => void handleConfirmAddToReview()}
              >
                {addReviewModal.busy ? "创建中…" : "确认加入复习"}
              </button>
            </div>
        </ModalDialog>
      )}
    </div>
  );
}
