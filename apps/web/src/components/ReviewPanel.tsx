import { memo, useCallback, useEffect, useState } from "react";

import type {
  Concept,
  CreateStudyPlanTaskRequest,
  DueReviewItem,
  DueReviewQueueResponse,
  DueReviewReason,
  EvidenceTier,
  MasteryEvent,
  MasteryEventSource,
  MasteryLevel,
  MasteryUpdateEventData,
  SelfCheckRating,
  StudyPlanDetailResponse,
  StudyPlanPaceMode,
  StudyPlanTask,
  StudyPlanTaskKind,
  StudyPlanTaskStatus,
  TodayCourseSection,
} from "@study-agent/shared";

import {
  ApiError,
  createConcept,
  createPlanTask,
  deleteConcept,
  deleteCoursePlan,
  deletePlanTask,
  extractCourseConcepts,
  fetchConceptEvents,
  fetchCourseConcepts,
  fetchCoursePlan,
  fetchDueReviews,
  fetchTodayOverview,
  generateCoursePlan,
  getClientLocalDateParams,
  rebalanceCoursePlan,
  submitConceptSelfCheck,
  updateCoursePlan,
  updatePlanTask,
} from "../api/client";
import type { ReviewSubView } from "../types";
import { StudyPlanView } from "./StudyPlanView";

export interface MasteryLevelMeta {
  label: string;
  badgeClass: string;
  description: string;
}

export const MASTERY_LEVEL_META: Record<MasteryLevel, MasteryLevelMeta> = {
  unseen: {
    label: "未接触",
    badgeClass: "mastery-badge-unseen",
    description: "尚未开始学习或抽查",
  },
  exposed: {
    label: "仅接触",
    badgeClass: "mastery-badge-exposed",
    description: "已在查阅/解题中接触，或触发过直接看解析",
  },
  claimed: {
    label: "自评已懂",
    badgeClass: "mastery-badge-claimed",
    description: "仅作低置信自评，需教练无提示独立答对才晋升已掌握",
  },
  developing: {
    label: "巩固中",
    badgeClass: "mastery-badge-developing",
    description: "正在通过教练抽查与间隔复习巩固",
  },
  mastered: {
    label: "已掌握",
    badgeClass: "mastery-badge-mastered",
    description: "经无提示独立抽查验证并达到稳定记忆间隔",
  },
};

export interface EvidenceTierMeta {
  label: string;
  badgeClass: string;
}

export const EVIDENCE_TIER_META: Record<EvidenceTier, EvidenceTierMeta> = {
  exposure: {
    label: "接触 / 揭晓",
    badgeClass: "evidence-tier-exposure",
  },
  self_claim: {
    label: "自评",
    badgeClass: "evidence-tier-self_claim",
  },
  hinted_pass: {
    label: "提示后通关",
    badgeClass: "evidence-tier-hinted_pass",
  },
  verified_pass: {
    label: "独立验证通关",
    badgeClass: "evidence-tier-verified_pass",
  },
};

export const MASTERY_EVENT_SOURCE_LABEL: Record<MasteryEventSource, string> = {
  chat_explain: "查阅 / 解题",
  coach_turn: "教练抽查",
  self_review: "手动自评",
  manual_check: "人工核验",
};

export const DUE_REASON_LABEL: Record<DueReviewReason, string> = {
  overdue: "已到期",
  weak: "待巩固",
  new: "今日新学",
};

const DUE_REASON_PRIORITY: Record<DueReviewReason, number> = {
  overdue: 0,
  weak: 1,
  new: 2,
};

export interface RetrievabilityView {
  percent: number | null;
  label: string;
  tone: "none" | "low" | "mid" | "high";
}

/** 格式化实时可提取性 R(t) 为可读百分比与视觉色阶（P1-4.4）。 */
export function formatRetrievability(
  retrievability: number | null | undefined,
): RetrievabilityView {
  if (retrievability === null || retrievability === undefined || !Number.isFinite(retrievability)) {
    return { percent: null, label: "待首次抽查", tone: "none" };
  }
  const clamped = Math.max(0, Math.min(1, retrievability));
  const percent = Math.round(clamped * 100);
  const tone: RetrievabilityView["tone"] =
    percent < 60 ? "low" : percent < 85 ? "mid" : "high";
  return { percent, label: `${percent}%`, tone };
}

export interface DueStatusView {
  label: string;
  overdue: boolean;
  tone: "overdue" | "today" | "upcoming" | "unscheduled";
}

/** 格式化 FSRS 下次复习时间与逾期提示（P1-4.4）。 */
export function formatDueStatus(
  dueAt: string | null | undefined,
  explicitOverdue?: boolean,
  now: Date = new Date(),
): DueStatusView {
  if (!dueAt) {
    return { label: "待首次排期", overdue: false, tone: "unscheduled" };
  }
  const dueDate = new Date(dueAt);
  if (Number.isNaN(dueDate.getTime())) {
    const isOverdue = explicitOverdue === true;
    return {
      label: dueAt,
      overdue: isOverdue,
      tone: isOverdue ? "overdue" : "upcoming",
    };
  }

  const diffMs = dueDate.getTime() - now.getTime();
  if (explicitOverdue === true || diffMs <= 0) {
    const overdueMs = Math.max(0, -diffMs);
    if (overdueMs < 3_600_000) {
      return { label: "已到期 · 今日待复习", overdue: true, tone: "overdue" };
    }
    if (overdueMs < 86_400_000) {
      const hours = Math.max(1, Math.round(overdueMs / 3_600_000));
      return { label: `已逾期 ${hours} 小时`, overdue: true, tone: "overdue" };
    }
    const days = Math.max(1, Math.round(overdueMs / 86_400_000));
    return { label: `已逾期 ${days} 天`, overdue: true, tone: "overdue" };
  }

  if (diffMs < 3_600_000) {
    const minutes = Math.max(1, Math.round(diffMs / 60_000));
    return { label: `${minutes} 分钟后复习`, overdue: false, tone: "today" };
  }
  if (diffMs < 86_400_000) {
    const hours = Math.max(1, Math.round(diffMs / 3_600_000));
    return { label: `${hours} 小时后复习`, overdue: false, tone: "today" };
  }
  const days = Math.max(1, Math.round(diffMs / 86_400_000));
  return { label: `${days} 天后复习`, overdue: false, tone: "upcoming" };
}

/** 格式化 FSRS 稳定性变化（如 `S: 0.0 → 3.2 天`）。 */
export function formatStabilityDelta(
  prevStability: number | null,
  nextStability: number | null,
): string | null {
  if (prevStability === null && nextStability === null) return null;
  if (prevStability !== null && nextStability !== null) {
    return `S: ${prevStability.toFixed(1)} → ${nextStability.toFixed(1)} 天`;
  }
  const single = nextStability ?? prevStability;
  return single !== null ? `S: ${single.toFixed(1)} 天` : null;
}

export interface MasteryUpdateBadgeView {
  text: string;
  tone: "promoted" | "escape" | "updated";
}

/** 格式化 SSE `mastery_update` 事件为聊天消息旁可读徽标文案（P1-4.4）。 */
export function formatMasteryUpdateBadge(
  update: MasteryUpdateEventData,
  now: Date = new Date(),
): MasteryUpdateBadgeView {
  const nextLabel = MASTERY_LEVEL_META[update.masteryLevel].label;
  const prevLabel = update.previousMasteryLevel
    ? MASTERY_LEVEL_META[update.previousMasteryLevel].label
    : null;
  const levelChanged = prevLabel !== null && prevLabel !== nextLabel;

  if (update.usedEscapeHatch && update.evidenceTier === "exposure") {
    const detail = levelChanged ? `（${prevLabel} → ${nextLabel}）` : "";
    return {
      text: `已记录逃生阀${detail} · 今日重练`,
      tone: "escape",
    };
  }

  let reviewPart = "今日重练";
  if (update.scheduledDays !== undefined && update.scheduledDays >= 1) {
    reviewPart = `下次复习 ${update.scheduledDays} 天后`;
  } else if (update.fsrsDue) {
    const dueDate = new Date(update.fsrsDue);
    if (!Number.isNaN(dueDate.getTime())) {
      const diffMs = dueDate.getTime() - now.getTime();
      if (diffMs <= 0) {
        reviewPart = "今日重练";
      } else if (diffMs < 86_400_000) {
        const hours = Math.max(1, Math.round(diffMs / 3_600_000));
        reviewPart = `下次复习 ${hours} 小时后`;
      } else {
        const days = Math.max(1, Math.round(diffMs / 86_400_000));
        reviewPart = `下次复习 ${days} 天后`;
      }
    }
  }

  const levelPart = levelChanged ? `${prevLabel} → ${nextLabel}` : nextLabel;
  const promoted =
    update.masteryLevel === "mastered" ||
    (update.evidenceTier === "verified_pass" && levelChanged);
  return {
    text: `${levelPart} · ${reviewPart}`,
    tone: promoted ? "promoted" : "updated",
  };
}

/** 按 ADR-022 优先级确定性排序每日待复习队列：已到期且 R 最低 → 薄弱待巩固 → 今日新学。 */
export function sortDueReviewItems(items: readonly DueReviewItem[]): DueReviewItem[] {
  return [...items].sort((a, b) => {
    const prioDiff = DUE_REASON_PRIORITY[a.reason] - DUE_REASON_PRIORITY[b.reason];
    if (prioDiff !== 0) return prioDiff;
    const ra = a.retrievability ?? Number.POSITIVE_INFINITY;
    const rb = b.retrievability ?? Number.POSITIVE_INFINITY;
    if (ra !== rb) return ra - rb;
    return a.concept.title.localeCompare(b.concept.title, "zh-Hans-CN");
  });
}

export interface DueReviewGroup {
  reason: DueReviewReason;
  label: string;
  items: DueReviewItem[];
}

/** 将待复习队列按入队原因分组展示（自动跳过空分组）。 */
export function groupDueReviewItems(items: readonly DueReviewItem[]): DueReviewGroup[] {
  const sorted = sortDueReviewItems(items);
  const order: DueReviewReason[] = ["overdue", "weak", "new"];
  const groups: DueReviewGroup[] = [];
  for (const reason of order) {
    const matched = sorted.filter((item) => item.reason === reason);
    if (matched.length > 0) {
      groups.push({ reason, label: DUE_REASON_LABEL[reason], items: matched });
    }
  }
  return groups;
}

/** 将概念的证据链按时间倒序规整（最新事件在前，不修改输入数组）。 */
export function normalizeConceptEvents(events: readonly MasteryEvent[]): MasteryEvent[] {
  return [...events].sort((a, b) => {
    const ta = new Date(a.createdAt).getTime();
    const tb = new Date(b.createdAt).getTime();
    if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
      return tb - ta;
    }
    return b.createdAt.localeCompare(a.createdAt);
  });
}

/** 生成从复习队列一键启动教练抽查的聚焦起手句。 */
export function buildConceptCoachPrompt(conceptTitle: string): string {
  return `请以教练模式抽查我对「${conceptTitle.trim()}」的掌握情况。`;
}

/** 节奏模式中文标签（ADR-028）。 */
export function formatPaceModeLabel(pace: StudyPlanPaceMode): string {
  if (pace === "light") return "减负";
  if (pace === "sprint") return "冲刺";
  return "正常";
}

/** 计划任务类型中文标签（ADR-028）。 */
export function formatTaskKindLabel(kind: StudyPlanTaskKind): string {
  if (kind === "read_section") return "精读";
  if (kind === "review_concept") return "抽查";
  if (kind === "practice") return "练习";
  return "自定义";
}

/** 按本地日历日 `YYYY-MM-DD` 对学习任务分组并升序排列（ADR-028）。 */
export function groupPlanTasksByDate(
  tasks: readonly StudyPlanTask[],
): { date: string; tasks: StudyPlanTask[] }[] {
  const map = new Map<string, StudyPlanTask[]>();
  for (const task of tasks) {
    const list = map.get(task.scheduledDate) ?? [];
    list.push(task);
    map.set(task.scheduledDate, list);
  }
  return [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, list]) => ({
      date,
      tasks: [...list].sort((a, b) => {
        if (b.priority !== a.priority) return b.priority - a.priority;
        return a.ordinal - b.ordinal;
      }),
    }));
}

/** 在 `YYYY-MM-DD` 上加减整天并返回新的 `YYYY-MM-DD`（纯 UTC 运算避免夏令时偏差）。 */
export function shiftCalendarDate(dateStr: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(dateStr);
  if (!match) return dateStr;
  const base = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const shifted = new Date(base + Math.trunc(days) * 86_400_000);
  const pad = (v: number): string => String(v).padStart(2, "0");
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
}

/** 格式化概念卡来源文档与页码标签（如 `《08_文件系统.pdf》p.12–14`，ADR-025 / I-39）。 */
export function formatConceptSourceLabel(
  concept: Pick<Concept, "documentTitle" | "pageStart" | "pageEnd">,
): string | null {
  const title = concept.documentTitle?.trim();
  const hasStart = typeof concept.pageStart === "number" && concept.pageStart > 0;
  const hasEnd = typeof concept.pageEnd === "number" && concept.pageEnd > 0;
  const pagePart = hasStart
    ? hasEnd && concept.pageEnd! > concept.pageStart!
      ? `p.${concept.pageStart}–${concept.pageEnd}`
      : `p.${concept.pageStart}`
    : "";
  if (title && pagePart) return `《${title}》${pagePart}`;
  if (title) return `《${title}》`;
  if (pagePart) return pagePart;
  return null;
}

function formatEventTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function describeError(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "操作失败，请稍后重试";
}

function EvidenceTimeline({
  events,
  loading,
  error,
  onRetry,
}: {
  events: readonly MasteryEvent[] | undefined;
  loading: boolean;
  error?: string | null;
  onRetry?: () => void;
}) {
  if (loading) {
    return (
      <div className="review-timeline" role="region" aria-label="掌握证据时间线">
        <p className="muted review-timeline-hint">正在加载证据记录…</p>
      </div>
    );
  }
  if (error) {
    return (
      <div className="review-timeline" role="region" aria-label="掌握证据时间线">
        <div className="review-timeline-error" role="alert">
          <span>{error}</span>
          {onRetry && (
            <button type="button" className="text-button" onClick={onRetry}>
              重试
            </button>
          )}
        </div>
      </div>
    );
  }
  const ordered = normalizeConceptEvents(events ?? []);
  if (ordered.length === 0) {
    return (
      <div className="review-timeline" role="region" aria-label="掌握证据时间线">
        <p className="muted review-timeline-hint">
          暂无掌握证据记录。查阅课件、自评或完成教练抽查后，这里将按时间留痕每次变化。
        </p>
      </div>
    );
  }

  return (
    <div className="review-timeline" role="region" aria-label="掌握证据时间线">
      <ol className="review-event-list">
        {ordered.map((event) => {
          const tier = EVIDENCE_TIER_META[event.evidenceTier];
          const stability = formatStabilityDelta(event.prevStability, event.nextStability);
          return (
            <li key={event.id} className="review-event-item">
              <div className="review-event-head">
                <span className={`evidence-tier-badge ${tier.badgeClass}`}>{tier.label}</span>
                <span className="review-event-source">
                  {MASTERY_EVENT_SOURCE_LABEL[event.sourceKind]}
                </span>
                {event.usedEscapeHatch && (
                  <span className="review-escape-badge" title="本次回合触发了直接看解析逃生阀">
                    逃生阀
                  </span>
                )}
                <span className="review-event-time">{formatEventTime(event.createdAt)}</span>
              </div>
              <div className="review-event-meta">
                {stability && <span className="review-stability-delta">{stability}</span>}
                {event.note && <span className="review-event-note">{event.note}</span>}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

export interface ReviewPanelProps {
  courseId: string | null;
  courseName?: string | null;
  /** 每次收到 SSE mastery_update 后递增，驱动自动刷新待复习队列与概念列表。 */
  refreshNonce?: number;
  /** 当前正在教练模式抽查的概念 ID（用于在卡片上标明“抽查中”）。 */
  activeConceptId?: string | null;
  /** 聊天流式输出中时禁用一键抽查按钮。 */
  streaming?: boolean;
  /** 一键将中栏切至教练模式并绑定该概念发起抽查。 */
  onStartCoachReview?: (concept: Concept) => void;
  /** 一键在右侧原文预览面板打开该概念对应的课件原页（ADR-025 / I-39）。 */
  onOpenConceptSource?: (concept: Concept) => void;
  /** 点击学习计划任务「去学习 / 去抽查」（ADR-028）。 */
  onOpenPlanTask?: (task: StudyPlanTask) => void;
  /** 点击今日已学对话回看（ADR-028）。 */
  onOpenSession?: (sessionId: string) => void;
  /** 点击今日已学课件跳页预览（ADR-028）。 */
  onOpenDocumentPage?: (documentId: string, documentTitle: string, page: number) => void;
  /** 计划或任务变动后通知外层刷新顶栏跨课程待办计数（ADR-028）。 */
  onPlanMutated?: () => void;
  /** 外部请求切换子视图（如从今日总览点「调整计划」）。 */
  requestedSubView?: { view: ReviewSubView; nonce: number } | null;
  /** 顶部全局提示回调（可选）。 */
  onNotice?: (message: string) => void;
  /** 待复习数量变化时同步给父组件（供标签角标展示）。 */
  onDueCountChange?: (dueCount: number) => void;
  /** 可选预置初始状态（供 SSR 单测无网络渲染验证）。 */
  initialQueue?: DueReviewQueueResponse | null;
  initialConcepts?: readonly Concept[];
  initialPlanDetail?: StudyPlanDetailResponse | null;
  initialTodayActivity?: TodayCourseSection["todayActivity"] | null;
  initialSubView?: ReviewSubView;
  initialExpandedConceptId?: string | null;
  initialEventsByConcept?: Record<string, readonly MasteryEvent[]>;
}

export const ReviewPanel = memo(function ReviewPanel({
  courseId,
  courseName,
  refreshNonce = 0,
  activeConceptId = null,
  streaming = false,
  onStartCoachReview,
  onOpenConceptSource,
  onOpenPlanTask,
  onOpenSession,
  onOpenDocumentPage,
  onPlanMutated,
  requestedSubView = null,
  onNotice,
  onDueCountChange,
  initialQueue,
  initialConcepts,
  initialPlanDetail,
  initialTodayActivity,
  initialSubView = "today",
  initialExpandedConceptId = null,
  initialEventsByConcept,
}: ReviewPanelProps) {
  const hasInitialData =
    initialQueue !== undefined ||
    initialConcepts !== undefined ||
    initialPlanDetail !== undefined;
  const [subView, setSubView] = useState<ReviewSubView>(initialSubView);
  const [queue, setQueue] = useState<DueReviewQueueResponse | null>(initialQueue ?? null);
  const [concepts, setConcepts] = useState<Concept[]>(() =>
    initialConcepts ? [...initialConcepts] : (initialQueue?.items.map((item) => item.concept) ?? []),
  );
  const [planDetail, setPlanDetail] = useState<StudyPlanDetailResponse | null>(
    initialPlanDetail ?? null,
  );
  const [todayActivity, setTodayActivity] = useState<TodayCourseSection["todayActivity"] | null>(
    initialTodayActivity ?? null,
  );
  const [planBusy, setPlanBusy] = useState(false);
  const [loading, setLoading] = useState(!hasInitialData && Boolean(courseId));
  const [extracting, setExtracting] = useState(false);

  const [addFormOpen, setAddFormOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [creating, setCreating] = useState(false);

  const [busyConceptId, setBusyConceptId] = useState<string | null>(null);
  const [confirmDeleteConceptId, setConfirmDeleteConceptId] = useState<string | null>(null);
  const [expandedConceptId, setExpandedConceptId] = useState<string | null>(
    initialExpandedConceptId,
  );
  const [eventsByConcept, setEventsByConcept] = useState<Record<string, MasteryEvent[]>>(() => {
    if (!initialEventsByConcept) return {};
    const record: Record<string, MasteryEvent[]> = {};
    for (const [key, list] of Object.entries(initialEventsByConcept)) {
      record[key] = [...list];
    }
    return record;
  });
  const [loadingEventsId, setLoadingEventsId] = useState<string | null>(null);
  const [eventsErrorByConcept, setEventsErrorByConcept] = useState<Record<string, string | null>>(
    {},
  );

  const [panelError, setPanelError] = useState<string | null>(null);
  const [panelNotice, setPanelNotice] = useState<string | null>(null);

  useEffect(() => {
    if (requestedSubView) {
      setSubView(requestedSubView.view);
    }
  }, [requestedSubView]);

  const loadData = useCallback(
    async (targetCourseId: string, signal?: AbortSignal): Promise<void> => {
      setLoading(true);
      setPanelError(null);
      try {
        const [dueRes, conceptList, planRes, todayRes] = await Promise.all([
          fetchDueReviews(targetCourseId, signal),
          fetchCourseConcepts(targetCourseId, signal),
          fetchCoursePlan(targetCourseId, signal).catch(() => null),
          fetchTodayOverview(signal).catch(() => null),
        ]);
        setQueue(dueRes);
        setConcepts(conceptList);
        if (planRes) setPlanDetail(planRes);
        if (todayRes) {
          const section = todayRes.courses.find((c) => c.courseId === targetCourseId) ?? null;
          setTodayActivity(section?.todayActivity ?? null);
        }
        onDueCountChange?.(dueRes.stats.dueCount);
      } catch (error) {
        if (signal?.aborted) return;
        setPanelError(describeError(error));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [onDueCountChange],
  );

  const loadConceptEvents = useCallback(async (conceptId: string): Promise<void> => {
    setLoadingEventsId(conceptId);
    setEventsErrorByConcept((prev) => ({ ...prev, [conceptId]: null }));
    try {
      const events = await fetchConceptEvents(conceptId);
      setEventsByConcept((prev) => ({ ...prev, [conceptId]: events }));
    } catch (error) {
      setEventsErrorByConcept((prev) => ({ ...prev, [conceptId]: describeError(error) }));
    } finally {
      setLoadingEventsId((current) => (current === conceptId ? null : current));
    }
  }, []);

  useEffect(() => {
    if (hasInitialData) return;
    if (!courseId) {
      setQueue(null);
      setConcepts([]);
      setPlanDetail(null);
      setTodayActivity(null);
      setExpandedConceptId(null);
      setEventsByConcept({});
      setPanelError(null);
      setPanelNotice(null);
      setLoading(false);
      onDueCountChange?.(0);
      return;
    }
    const controller = new AbortController();
    setExpandedConceptId(null);
    setEventsByConcept({});
    setPanelNotice(null);
    void loadData(courseId, controller.signal);
    return () => controller.abort();
  }, [courseId, hasInitialData, loadData, onDueCountChange]);

  useEffect(() => {
    if (hasInitialData || refreshNonce === 0 || !courseId) return;
    const controller = new AbortController();
    void loadData(courseId, controller.signal);
    if (expandedConceptId) {
      void loadConceptEvents(expandedConceptId);
    }
    return () => controller.abort();
  }, [refreshNonce, courseId, hasInitialData, expandedConceptId, loadData, loadConceptEvents]);

  async function handleExtract(): Promise<void> {
    if (!courseId || extracting) return;
    setExtracting(true);
    setPanelError(null);
    setPanelNotice(null);
    try {
      const result = await extractCourseConcepts(courseId);
      const summary =
        result.extracted === 0
          ? "当前课程暂无已就绪文档可抽取概念，请先上传并等待文档解析完成。"
          : `概念抽取完成：识别 ${result.extracted} 个（新增 ${result.created}，更新 ${result.updated}）。`;
      setPanelNotice(summary);
      onNotice?.(summary);
      await loadData(courseId);
    } catch (error) {
      setPanelError(describeError(error));
    } finally {
      setExtracting(false);
    }
  }

  async function handleCreateConcept(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!courseId || creating) return;
    const title = newTitle.trim();
    if (!title) return;
    setCreating(true);
    setPanelError(null);
    setPanelNotice(null);
    try {
      const created = await createConcept(courseId, {
        title,
        ...(newDescription.trim() ? { description: newDescription.trim() } : {}),
      });
      setNewTitle("");
      setNewDescription("");
      setAddFormOpen(false);
      const msg = `已添加原子概念「${created.title}」。`;
      setPanelNotice(msg);
      onNotice?.(msg);
      await loadData(courseId);
    } catch (error) {
      setPanelError(describeError(error));
    } finally {
      setCreating(false);
    }
  }

  async function handleSelfCheck(concept: Concept, rating: SelfCheckRating): Promise<void> {
    if (!courseId || busyConceptId) return;
    setBusyConceptId(concept.id);
    setPanelError(null);
    setPanelNotice(null);
    try {
      await submitConceptSelfCheck(concept.id, rating);
      const msg =
        rating === "known"
          ? `已记录「${concept.title}」为自评已懂（仅作低置信自评，需教练无提示独立答对才晋升已掌握）。`
          : `已记录「${concept.title}」为遗忘，已提前排入今日复习队列。`;
      setPanelNotice(msg);
      onNotice?.(msg);
      await loadData(courseId);
      if (expandedConceptId === concept.id) {
        await loadConceptEvents(concept.id);
      }
    } catch (error) {
      setPanelError(describeError(error));
    } finally {
      setBusyConceptId(null);
    }
  }

  async function handleDelete(concept: Concept): Promise<void> {
    if (!courseId || busyConceptId) return;
    setBusyConceptId(concept.id);
    setPanelError(null);
    setPanelNotice(null);
    try {
      await deleteConcept(concept.id);
      if (expandedConceptId === concept.id) setExpandedConceptId(null);
      const msg = `已删除概念「${concept.title}」。`;
      setPanelNotice(msg);
      onNotice?.(msg);
      await loadData(courseId);
    } catch (error) {
      setPanelError(describeError(error));
    } finally {
      setBusyConceptId(null);
    }
  }

  async function handleGeneratePlan(input: {
    goal: string;
    title?: string;
    targetDate: string;
    dailyMinutes: number;
    paceMode: StudyPlanPaceMode;
    restWeekdays: number[];
    useAi: boolean;
    preserveCompleted: boolean;
  }): Promise<void> {
    if (!courseId || planBusy) return;
    setPlanBusy(true);
    setPanelError(null);
    setPanelNotice(null);
    try {
      const detail = await generateCoursePlan(courseId, input);
      setPlanDetail(detail);
      const msg = detail.rebalanceNote ?? "学习计划已生成。";
      setPanelNotice(msg);
      onNotice?.(msg);
      onPlanMutated?.();
    } catch (error) {
      setPanelError(describeError(error));
    } finally {
      setPlanBusy(false);
    }
  }

  async function handleUpdatePlan(input: {
    targetDate?: string;
    dailyMinutes?: number;
    paceMode?: StudyPlanPaceMode;
    restWeekdays?: number[];
    rebalance?: boolean;
  }): Promise<void> {
    if (!courseId || planBusy) return;
    setPlanBusy(true);
    setPanelError(null);
    try {
      const detail = await updateCoursePlan(courseId, {
        ...input,
        rebalance: input.rebalance ?? true,
      });
      setPlanDetail(detail);
      if (detail.rebalanceNote) setPanelNotice(detail.rebalanceNote);
      onPlanMutated?.();
    } catch (error) {
      setPanelError(describeError(error));
    } finally {
      setPlanBusy(false);
    }
  }

  async function handleRebalancePlan(input: {
    paceMode?: StudyPlanPaceMode;
    markTodayRest?: boolean;
    unmarkTodayRest?: boolean;
    extendToFit?: boolean;
  }): Promise<void> {
    if (!courseId || planBusy) return;
    setPlanBusy(true);
    setPanelError(null);
    try {
      const detail = await rebalanceCoursePlan(courseId, input);
      setPlanDetail(detail);
      if (detail.rebalanceNote) {
        setPanelNotice(detail.rebalanceNote);
        onNotice?.(detail.rebalanceNote);
      }
      onPlanMutated?.();
    } catch (error) {
      setPanelError(describeError(error));
    } finally {
      setPlanBusy(false);
    }
  }

  async function handleDeletePlan(): Promise<void> {
    if (!courseId || planBusy) return;
    setPlanBusy(true);
    setPanelError(null);
    try {
      await deleteCoursePlan(courseId);
      setPlanDetail((prev) =>
        prev ? { ...prev, plan: null, tasks: [], stats: null, capacityWarning: null } : null,
      );
      setPanelNotice("已删除本课学习计划。");
      onPlanMutated?.();
    } catch (error) {
      setPanelError(describeError(error));
    } finally {
      setPlanBusy(false);
    }
  }

  async function handleCreatePlanTask(input: CreateStudyPlanTaskRequest): Promise<void> {
    if (!courseId || planBusy) return;
    setPlanBusy(true);
    setPanelError(null);
    try {
      await createPlanTask(courseId, input);
      const detail = await fetchCoursePlan(courseId);
      setPlanDetail(detail);
      setPanelNotice(`已添加任务「${input.title}」。`);
      onPlanMutated?.();
    } catch (error) {
      setPanelError(describeError(error));
    } finally {
      setPlanBusy(false);
    }
  }

  async function handleUpdatePlanTask(
    taskId: string,
    patch: {
      status?: StudyPlanTaskStatus;
      scheduledDate?: string;
      manualPinned?: boolean;
    },
  ): Promise<void> {
    if (!courseId || planBusy) return;
    setPlanBusy(true);
    setPanelError(null);
    try {
      await updatePlanTask(taskId, patch);
      const detail = await fetchCoursePlan(courseId);
      setPlanDetail(detail);
      onPlanMutated?.();
    } catch (error) {
      setPanelError(describeError(error));
    } finally {
      setPlanBusy(false);
    }
  }

  async function handleDeletePlanTask(taskId: string): Promise<void> {
    if (!courseId || planBusy) return;
    setPlanBusy(true);
    setPanelError(null);
    try {
      await deletePlanTask(taskId);
      const detail = await fetchCoursePlan(courseId);
      setPlanDetail(detail);
      onPlanMutated?.();
    } catch (error) {
      setPanelError(describeError(error));
    } finally {
      setPlanBusy(false);
    }
  }

  function handleToggleTimeline(conceptId: string): void {
    if (expandedConceptId === conceptId) {
      setExpandedConceptId(null);
      return;
    }
    setExpandedConceptId(conceptId);
    if (!eventsByConcept[conceptId]) {
      void loadConceptEvents(conceptId);
    }
  }

  if (!courseId) {
    return (
      <div className="review-panel">
        <div className="review-empty">
          <p className="muted">
            请先在左侧选择一门课程，即可查看每日复习队列与原子概念掌握度。
          </p>
        </div>
      </div>
    );
  }

  const totalConcepts = queue?.stats.totalConcepts ?? concepts.length;
  const dueCount = queue?.stats.dueCount ?? 0;
  const masteredCount =
    queue?.stats.masteredCount ?? concepts.filter((item) => item.masteryLevel === "mastered").length;
  const dueGroups = groupDueReviewItems(queue?.items ?? []);
  const todayDate = planDetail?.date ?? getClientLocalDateParams().date;
  const defaultTargetDate = shiftCalendarDate(todayDate, 14);
  const todayTasks = (planDetail?.tasks ?? []).filter((task) => task.scheduledDate === todayDate);
  const todayPendingTasksCount = todayTasks.filter(
    (task) => task.status === "pending" || task.status === "in_progress",
  ).length;
  const todayStudiedCount =
    (todayActivity?.events.length ?? 0) + (todayActivity?.sessions.length ?? 0);

  const renderConceptCard = (
    concept: Concept,
    options: {
      reason?: DueReviewReason;
      overdue?: boolean;
      retrievability?: number | null;
      dueAt?: string | null;
      allowDelete?: boolean;
    },
  ) => {
    const mastery = MASTERY_LEVEL_META[concept.masteryLevel];
    const ret = formatRetrievability(options.retrievability ?? concept.retrievability);
    const dueStatus = formatDueStatus(options.dueAt ?? concept.fsrs.due, options.overdue);
    const isExpanded = expandedConceptId === concept.id;
    const isBusy = busyConceptId === concept.id;
    const isCoachingThis = activeConceptId === concept.id;
    const sourceLabel = formatConceptSourceLabel(concept);
    const canOpenSource = Boolean(concept.documentId && onOpenConceptSource);

    return (
      <li
        key={concept.id}
        className={`review-card${dueStatus.overdue ? " review-card-overdue" : ""}${isCoachingThis ? " review-card-active" : ""}`}
      >
        <div className="review-card-head">
          <button
            type="button"
            className="review-card-title-btn"
            aria-expanded={isExpanded}
            onClick={() => handleToggleTimeline(concept.id)}
            title="点击展开或收起四级掌握证据时间线"
          >
            <span className="review-card-chevron" aria-hidden="true">
              {isExpanded ? "▾" : "▸"}
            </span>
            <span className="review-card-title">{concept.title}</span>
          </button>
          <div className="review-card-badges">
            {isCoachingThis && <span className="review-coaching-badge">抽查中</span>}
            {options.reason && (
              <span className={`review-reason-pill review-reason-${options.reason}`}>
                {DUE_REASON_LABEL[options.reason]}
              </span>
            )}
            <span
              className={`mastery-badge ${mastery.badgeClass}`}
              title={mastery.description}
            >
              {mastery.label}
            </span>
          </div>
        </div>

        {sourceLabel && (
          <div className="review-card-source-row">
            {canOpenSource ? (
              <button
                type="button"
                className="review-card-source-btn"
                title={`跳回原课件预览 ${sourceLabel}`}
                onClick={() => onOpenConceptSource?.(concept)}
              >
                {sourceLabel}
              </button>
            ) : (
              <span className="review-card-source-text">{sourceLabel}</span>
            )}
          </div>
        )}

        {concept.description && (
          <p className="review-card-desc" title={concept.description}>
            {concept.description}
          </p>
        )}

        <div className="review-metrics">
          <div className="review-ret-row">
            <span className="review-metric-label">记忆可提取性</span>
            <span className={`review-ret-value review-ret-text-${ret.tone}`}>{ret.label}</span>
          </div>
          <div
            className="review-progress-track"
            role="progressbar"
            aria-label={`${concept.title} 记忆可提取性`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={ret.percent ?? 0}
          >
            <div
              className={`review-progress-fill review-progress-${ret.tone}`}
              style={{ width: `${ret.percent ?? 0}%` }}
            />
          </div>
          <div className="review-due-row">
            <span className={`review-due-label review-due-${dueStatus.tone}`}>
              {dueStatus.label}
            </span>
            {concept.fsrs.reps > 0 && (
              <span className="review-reps-stat">
                稳定性 {concept.fsrs.stability.toFixed(1)} 天 · 已练 {concept.fsrs.reps} 次
              </span>
            )}
          </div>
        </div>

        <div className="review-card-actions">
          {onStartCoachReview && (
            <button
              type="button"
              className="primary-button review-coach-btn"
              disabled={streaming || isBusy}
              onClick={() => onStartCoachReview(concept)}
            >
              教练抽查
            </button>
          )}
          <button
            type="button"
            className="secondary-button review-aux-btn"
            disabled={isBusy}
            title="仅作低置信自评，需教练独立答对才晋升已掌握"
            onClick={() => void handleSelfCheck(concept, "known")}
          >
            自评已懂
          </button>
          <button
            type="button"
            className="secondary-button review-aux-btn review-forgot-btn"
            disabled={isBusy}
            title="记为遗忘（FSRS Again），立即提前排入今日复习队列"
            onClick={() => void handleSelfCheck(concept, "forgot")}
          >
            忘了（提前复习）
          </button>
          <button
            type="button"
            className="text-button review-timeline-btn"
            aria-expanded={isExpanded}
            onClick={() => handleToggleTimeline(concept.id)}
          >
            {isExpanded ? "收起证据链" : "证据链"}
          </button>
          {options.allowDelete &&
            (confirmDeleteConceptId === concept.id ? (
              <>
                <button
                  type="button"
                  className="text-button review-delete-btn"
                  disabled={isBusy}
                  onClick={() => {
                    setConfirmDeleteConceptId(null);
                    void handleDelete(concept);
                  }}
                >
                  确认删除
                </button>
                <button
                  type="button"
                  className="text-button subtle"
                  disabled={isBusy}
                  onClick={() => setConfirmDeleteConceptId(null)}
                >
                  取消
                </button>
              </>
            ) : (
              <button
                type="button"
                className="text-button review-delete-btn"
                disabled={isBusy}
                onClick={() => setConfirmDeleteConceptId(concept.id)}
              >
                删除
              </button>
            ))}
        </div>

        {isExpanded && (
          <EvidenceTimeline
            events={eventsByConcept[concept.id]}
            loading={loadingEventsId === concept.id}
            error={eventsErrorByConcept[concept.id]}
            onRetry={() => void loadConceptEvents(concept.id)}
          />
        )}
      </li>
    );
  };

  return (
    <div className="review-panel" aria-label={courseName ? `${courseName} 复习与掌握` : "复习与掌握"}>
      <div className="review-header">
        <div className="review-stats-strip" role="status" aria-label="掌握统计">
          <div className={`review-stat-card${dueCount + todayPendingTasksCount > 0 ? " review-stat-card-due" : ""}`}>
            <span className="review-stat-label">今日待复习</span>
            <strong className="review-stat-value">{dueCount}</strong>
          </div>
          <div className="review-stat-card review-stat-card-mastered">
            <span className="review-stat-label">已掌握</span>
            <strong className="review-stat-value">{masteredCount}</strong>
          </div>
          <div className="review-stat-card">
            <span className="review-stat-label">总概念</span>
            <strong className="review-stat-value">{totalConcepts}</strong>
          </div>
        </div>

        <div className="review-toolbar">
          <button
            type="button"
            className="primary-button review-toolbar-btn"
            disabled={extracting}
            onClick={() => void handleExtract()}
          >
            {extracting ? "抽取概念中…" : "从资料抽取概念"}
          </button>
          <button
            type="button"
            className="secondary-button review-toolbar-btn"
            onClick={() => {
              setSubView("concepts");
              setAddFormOpen((open) => !open);
            }}
          >
            {addFormOpen ? "取消添加" : "+ 手动添加概念"}
          </button>
        </div>

        {addFormOpen && (
          <form className="review-add-form" onSubmit={(event) => void handleCreateConcept(event)}>
            <input
              type="text"
              value={newTitle}
              onChange={(event) => setNewTitle(event.target.value)}
              placeholder="概念标题，如：MVCC ReadView 可见性"
              maxLength={200}
              required
              aria-label="概念标题"
            />
            <input
              type="text"
              value={newDescription}
              onChange={(event) => setNewDescription(event.target.value)}
              placeholder="可选描述或考察要点…"
              maxLength={500}
              aria-label="概念描述"
            />
            <div className="review-add-actions">
              <button
                type="submit"
                className="primary-button review-small-btn"
                disabled={creating || !newTitle.trim()}
              >
                {creating ? "添加中…" : "添加"}
              </button>
            </div>
          </form>
        )}

        <div className="review-subtabs" role="tablist" aria-label="概念视图切换">
          <button
            type="button"
            role="tab"
            aria-selected={subView === "today"}
            className={`review-subtab${subView === "today" ? " active" : ""}`}
            onClick={() => setSubView("today")}
          >
            今日 ({todayPendingTasksCount + dueCount})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subView === "plan"}
            className={`review-subtab${subView === "plan" ? " active" : ""}`}
            onClick={() => setSubView("plan")}
          >
            计划{planDetail?.plan ? ` (${planDetail.stats?.completedTasks ?? 0}/${planDetail.stats?.totalTasks ?? 0})` : ""}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subView === "concepts"}
            className={`review-subtab${subView === "concepts" ? " active" : ""}`}
            onClick={() => setSubView("concepts")}
          >
            概念 ({totalConcepts})
          </button>
        </div>
      </div>

      {panelError && (
        <div className="notes-banner notes-banner-error" role="alert">
          <span>{panelError}</span>
          <button type="button" className="text-button" onClick={() => setPanelError(null)}>
            关闭
          </button>
        </div>
      )}
      {panelNotice && (
        <div className="notes-banner notes-banner-ok" role="status">
          <span>{panelNotice}</span>
          <button type="button" className="text-button" onClick={() => setPanelNotice(null)}>
            关闭
          </button>
        </div>
      )}

      <div className="review-body">
        {loading && !planDetail && !queue ? (
          <p className="muted review-empty-text">正在加载复习队列与掌握进度…</p>
        ) : subView === "plan" ? (
          <StudyPlanView
            key={courseId}
            planDetail={planDetail}
            loading={loading}
            busy={planBusy}
            defaultTargetDate={defaultTargetDate}
            onGenerate={handleGeneratePlan}
            onUpdatePlan={handleUpdatePlan}
            onRebalance={handleRebalancePlan}
            onDeletePlan={handleDeletePlan}
            onCreateTask={handleCreatePlanTask}
            onUpdateTask={handleUpdatePlanTask}
            onDeleteTask={handleDeletePlanTask}
            onOpenTask={onOpenPlanTask}
            formatPaceModeLabel={formatPaceModeLabel}
            formatTaskKindLabel={formatTaskKindLabel}
            groupPlanTasksByDate={groupPlanTasksByDate}
            shiftCalendarDate={shiftCalendarDate}
          />
        ) : subView === "today" ? (
          <div className="review-today-stack">
            {planDetail?.plan ? (
              <section className="plan-today-card">
                <div className="plan-today-head">
                  <div className="plan-today-title-wrap">
                    <strong>今日计划任务</strong>
                    <span className="plan-min-meta">
                      距目标{" "}
                      {planDetail.stats && planDetail.stats.daysRemaining >= 0
                        ? `${planDetail.stats.daysRemaining} 天`
                        : `已超 ${Math.abs(planDetail.stats?.daysRemaining ?? 0)} 天`}
                    </span>
                  </div>
                  <div className="plan-pace-group">
                    {(["light", "normal", "sprint"] as const).map((pace) => (
                      <button
                        key={pace}
                        type="button"
                        disabled={planBusy}
                        className={`plan-pace-btn${planDetail.plan?.paceMode === pace ? " active" : ""}`}
                        onClick={() => void handleRebalancePlan({ paceMode: pace })}
                      >
                        {formatPaceModeLabel(pace)}
                      </button>
                    ))}
                    <button
                      type="button"
                      disabled={planBusy}
                      className="plan-pace-btn"
                      onClick={() =>
                        void handleRebalancePlan(
                          planDetail.stats?.isRestDayToday
                            ? { unmarkTodayRest: true }
                            : { markTodayRest: true },
                        )
                      }
                    >
                      {planDetail.stats?.isRestDayToday ? "恢复" : "今日休"}
                    </button>
                  </div>
                </div>

                {planDetail.capacityWarning && (
                  <div className="plan-warning-bar">
                    <span>{planDetail.capacityWarning.message}</span>
                    <button
                      type="button"
                      className="text-button"
                      disabled={planBusy}
                      onClick={() => void handleRebalancePlan({ extendToFit: true })}
                    >
                      延长截止日
                    </button>
                  </div>
                )}

                {planDetail.fsrsLoad.reservedMinutes > 0 && (
                  <p className="plan-fsrs-hint">
                    已为 FSRS 到期（{planDetail.fsrsLoad.dueCount} 项）预留{" "}
                    {planDetail.fsrsLoad.reservedMinutes} 分钟复习，新学预算{" "}
                    {planDetail.fsrsLoad.todayNewLearningBudget} 分钟。
                  </p>
                )}

                {todayTasks.length === 0 ? (
                  <p className="muted plan-empty-inline">
                    {planDetail.stats?.isRestDayToday
                      ? "今天设为休息日，任务已自动顺延至下一学习日。"
                      : "今天暂无计划任务，可切至「计划」调整排期或继续复习下方到期概念。"}
                  </p>
                ) : (
                  <ul className="plan-task-list">
                    {todayTasks.map((task) => {
                      const done = task.status === "done";
                      const skipped = task.status === "skipped";
                      return (
                        <li
                          key={task.id}
                          className={`plan-task-row${done ? " is-done" : ""}${skipped ? " is-skipped" : ""}`}
                        >
                          <input
                            type="checkbox"
                            className="plan-task-check"
                            checked={done}
                            disabled={planBusy}
                            aria-label={`标记「${task.title}」完成`}
                            onChange={() =>
                              void handleUpdatePlanTask(task.id, {
                                status: done ? "pending" : "done",
                              })
                            }
                          />
                          <div className="plan-task-main">
                            <div className="plan-task-title-row">
                              <span className="plan-task-title">{task.title}</span>
                              <span className="plan-kind-pill">
                                {formatTaskKindLabel(task.taskKind)}
                              </span>
                              <span className="plan-min-meta">{task.estimatedMinutes}m</span>
                              {task.rolloverCount > 0 && (
                                <span className="plan-rollover-pill">
                                  顺延 {task.rolloverCount}
                                </span>
                              )}
                              {task.autoCompleted && (
                                <span className="plan-auto-pill">已核销</span>
                              )}
                            </div>
                          </div>
                          <div className="plan-task-ops">
                            {onOpenPlanTask && (task.documentId || task.conceptId) && (
                              <button
                                type="button"
                                className="text-button"
                                onClick={() => onOpenPlanTask(task)}
                              >
                                {task.conceptId ? "抽查" : "去学"}
                              </button>
                            )}
                            {!done && (
                              <button
                                type="button"
                                className="text-button subtle"
                                disabled={planBusy}
                                onClick={() =>
                                  void handleUpdatePlanTask(task.id, {
                                    scheduledDate: shiftCalendarDate(task.scheduledDate, 1),
                                    manualPinned: true,
                                  })
                                }
                              >
                                明天
                              </button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            ) : (
              <div className="plan-empty-cta">
                <span className="muted">还没有为本课制定带排期的学习计划</span>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => setSubView("plan")}
                >
                  去制定计划 →
                </button>
              </div>
            )}

            {dueGroups.length === 0 ? (
              <div className="review-empty">
                <p className="muted">
                  {totalConcepts === 0
                    ? "当前课程还没有原子概念。点击上方「从资料抽取概念」或手动添加，即可开启 FSRS-6 抗遗忘抽查。"
                    : "今日待复习队列已清空！所有已学概念均在记忆稳定期内。"}
                </p>
              </div>
            ) : (
              <div className="review-groups">
                {dueGroups.map((group) => (
                  <section key={group.reason} className="review-group">
                    <h3 className="review-group-title">
                      <span>{group.label}</span>
                      <span className="count-badge">{group.items.length}</span>
                    </h3>
                    <ul className="review-card-list">
                      {group.items.map((item) =>
                        renderConceptCard(item.concept, {
                          reason: item.reason,
                          overdue: item.overdue,
                          retrievability: item.retrievability,
                          dueAt: item.dueAt,
                          allowDelete: false,
                        }),
                      )}
                    </ul>
                  </section>
                ))}
              </div>
            )}

            {todayActivity && todayStudiedCount > 0 && (
              <section className="today-course-activity-inline">
                <h3 className="review-group-title">
                  <span>今日已学复盘</span>
                  <span className="count-badge">{todayStudiedCount}</span>
                </h3>
                {todayActivity.events.length > 0 && (
                  <ul className="review-event-list">
                    {todayActivity.events.slice(0, 6).map((item) => {
                      const tier = EVIDENCE_TIER_META[item.event.evidenceTier];
                      return (
                        <li key={item.event.id} className="review-event-item">
                          <div className="review-event-head">
                            <span className={`evidence-tier-badge ${tier.badgeClass}`}>
                              {tier.label}
                            </span>
                            <span className="today-activity-concept">{item.conceptTitle}</span>
                            <span className="review-event-time">
                              {formatEventTime(item.event.createdAt)}
                            </span>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
                {todayActivity.sessions.length > 0 && (
                  <div className="today-chip-row">
                    {todayActivity.sessions.map((session) => (
                      <button
                        key={session.sessionId}
                        type="button"
                        className="today-link-chip"
                        onClick={() => onOpenSession?.(session.sessionId)}
                      >
                        <span>{session.title}</span>
                        <span className="today-due-ret">{session.todayMessageCount} 条</span>
                      </button>
                    ))}
                  </div>
                )}
                {todayActivity.studiedDocuments.length > 0 && (
                  <div className="today-chip-row">
                    {todayActivity.studiedDocuments.map((doc) => (
                      <button
                        key={doc.documentId}
                        type="button"
                        className="today-link-chip"
                        onClick={() =>
                          onOpenDocumentPage?.(
                            doc.documentId,
                            doc.documentTitle,
                            doc.pages[0] ?? 1,
                          )
                        }
                      >
                        <span>《{doc.documentTitle}》</span>
                        <span className="today-due-ret">
                          p.{doc.pages.slice(0, 3).join(",")}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </section>
            )}
          </div>
        ) : concepts.length === 0 ? (
          <div className="review-empty">
            <p className="muted">
              当前课程还没有原子概念。点击「从资料抽取概念」或「+ 手动添加概念」开始建立掌握追踪。
            </p>
          </div>
        ) : (
          <ul className="review-card-list">
            {concepts.map((concept) =>
              renderConceptCard(concept, {
                retrievability: concept.retrievability ?? null,
                dueAt: concept.fsrs.due,
                allowDelete: true,
              }),
            )}
          </ul>
        )}
      </div>

      <p className="review-footnote">
        四级证据防虚增：自评仅记为「自评已懂」，只有教练模式无提示独立答对且达稳定间隔才会晋升「已掌握」。
      </p>
    </div>
  );
});
