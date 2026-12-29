import { useCallback, useEffect, useRef, useState } from "react";

import type {
  Concept,
  StudyPlanPaceMode,
  StudyPlanTask,
  TodayOverviewResponse,
} from "@study-agent/shared";

import {
  ApiError,
  fetchTodayOverview,
  rebalanceCoursePlan,
  updatePlanTask,
} from "../api/client";
import { CalendarIcon, RefreshCwIcon, XIcon } from "./Icons";
import { useDialogFocusTrap } from "./ui/ModalDialog";
import {
  EVIDENCE_TIER_META,
  formatPaceModeLabel,
  formatTaskKindLabel,
  MASTERY_EVENT_SOURCE_LABEL,
  shiftCalendarDate,
} from "./ReviewPanel";

export type TodayOverviewTab = "todo" | "activity";

export interface TodayOverviewModalProps {
  open: boolean;
  onClose: () => void;
  refreshNonce?: number;
  onSummaryChange?: (pendingCount: number) => void;
  /** 点击跨课程任务「去学习 / 去抽查」 */
  onOpenTask?: (courseId: string, task: StudyPlanTask) => void;
  /** 点击跨课程 FSRS 到期概念「抽查」 */
  onStartConceptReview?: (courseId: string, concept: Concept) => void;
  /** 点击今日活跃会话回看 */
  onOpenSession?: (courseId: string, sessionId: string) => void;
  /** 点击今日查阅课件打开预览 */
  onOpenDocumentPage?: (
    courseId: string,
    documentId: string,
    documentTitle: string,
    page: number,
  ) => void;
  /** 点击「查看完整计划」切至对应课程右侧复习-计划视图 */
  onOpenCoursePlan?: (courseId: string) => void;
  /** 通知主界面同步刷新右侧栏 */
  onPlanMutated?: () => void;
  /** 供 SSR 单测无网络渲染使用 */
  initialOverview?: TodayOverviewResponse | null;
  initialTab?: TodayOverviewTab;
}

function describeError(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "加载今日总览失败，请稍后重试。";
}

function formatClockTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

export function TodayOverviewModal({
  open,
  onClose,
  refreshNonce = 0,
  onSummaryChange,
  onOpenTask,
  onStartConceptReview,
  onOpenSession,
  onOpenDocumentPage,
  onOpenCoursePlan,
  onPlanMutated,
  initialOverview,
  initialTab = "todo",
}: TodayOverviewModalProps) {
  const hasInitial = initialOverview !== undefined;
  const [tab, setTab] = useState<TodayOverviewTab>(initialTab);
  const [overview, setOverview] = useState<TodayOverviewResponse | null>(
    initialOverview ?? null,
  );
  const [loading, setLoading] = useState(!hasInitial && open);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetchTodayOverview(signal);
        setOverview(res);
        const pendingTasks =
          res.summary.plannedTasksTotal - res.summary.plannedTasksDone;
        onSummaryChange?.(Math.max(0, pendingTasks) + res.summary.dueReviewsCount);
      } catch (err) {
        if (signal?.aborted) return;
        setError(describeError(err));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [onSummaryChange],
  );

  useEffect(() => {
    if (!open || hasInitial) return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [open, refreshNonce, hasInitial, load]);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogFocusTrap(open, dialogRef, onClose);

  if (!open) return null;

  async function handleToggleTaskDone(task: StudyPlanTask): Promise<void> {
    if (busyKey) return;
    setBusyKey(task.id);
    setError(null);
    try {
      await updatePlanTask(task.id, {
        status: task.status === "done" ? "pending" : "done",
      });
      await load();
      onPlanMutated?.();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handlePostponeTask(task: StudyPlanTask): Promise<void> {
    if (busyKey) return;
    setBusyKey(task.id);
    setError(null);
    try {
      await updatePlanTask(task.id, {
        scheduledDate: shiftCalendarDate(task.scheduledDate, 1),
        manualPinned: true,
      });
      await load();
      onPlanMutated?.();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCoursePace(
    courseId: string,
    payload: { paceMode?: StudyPlanPaceMode; markTodayRest?: boolean; extendToFit?: boolean },
  ): Promise<void> {
    if (busyKey) return;
    setBusyKey(`plan_${courseId}`);
    setError(null);
    try {
      await rebalanceCoursePlan(courseId, payload);
      await load();
      onPlanMutated?.();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyKey(null);
    }
  }

  const summary = overview?.summary;
  const todoSections = (overview?.courses ?? []).filter(
    (section) =>
      section.todayTasks.length > 0 ||
      section.dueReviewCount > 0 ||
      section.plan !== null,
  );
  const activitySections = (overview?.courses ?? []).filter(
    (section) =>
      section.todayActivity.events.length > 0 ||
      section.todayActivity.sessions.length > 0 ||
      section.todayActivity.studiedDocuments.length > 0,
  );

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="跨课程今日学习总览"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div ref={dialogRef} className="today-modal" tabIndex={-1}>
        <div className="today-modal-head">
          <div className="today-modal-title">
            <CalendarIcon size={15} />
            <h2>今日学习总览</h2>
            {overview && <span className="today-date-chip">{overview.date}</span>}
          </div>
          <div className="today-modal-head-actions">
            <button
              type="button"
              className="text-button"
              disabled={loading}
              onClick={() => void load()}
            >
              <RefreshCwIcon size={12} />
              <span>{loading ? "刷新中…" : "刷新"}</span>
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="关闭今日总览"
              onClick={onClose}
            >
              <XIcon size={14} />
            </button>
          </div>
        </div>

        {summary && (
          <div className="today-summary-strip" role="status" aria-label="今日汇总">
            <div className="today-stat-card">
              <span className="today-stat-label">计划任务</span>
              <strong className="today-stat-value">
                {summary.plannedTasksDone}/{summary.plannedTasksTotal}
              </strong>
              <span className="today-stat-sub">
                {summary.plannedMinutesDone}/{summary.plannedMinutesTotal} 分钟
              </span>
            </div>
            <div
              className={`today-stat-card${summary.overdueReviewsCount > 0 ? " today-stat-warn" : ""}`}
            >
              <span className="today-stat-label">FSRS 待复习</span>
              <strong className="today-stat-value">{summary.dueReviewsCount}</strong>
              <span className="today-stat-sub">
                {summary.overdueReviewsCount > 0
                  ? `逾期 ${summary.overdueReviewsCount} 项`
                  : "均在计划内"}
              </span>
            </div>
            <div className="today-stat-card today-stat-ok">
              <span className="today-stat-label">今日独立通关</span>
              <strong className="today-stat-value">{summary.verifiedPassCount}</strong>
              <span className="today-stat-sub">
                提示通关 {summary.hintedPassCount} · 接触 {summary.exposureCount}
              </span>
            </div>
            <div className="today-stat-card">
              <span className="today-stat-label">今日活跃对话</span>
              <strong className="today-stat-value">{summary.activeSessionsCount}</strong>
              <span className="today-stat-sub">
                查阅文档 {summary.studiedDocumentsCount} 份
              </span>
            </div>
          </div>
        )}

        <div className="today-modal-tabs" role="tablist" aria-label="今日视图切换">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "todo"}
            className={`review-subtab${tab === "todo" ? " active" : ""}`}
            onClick={() => setTab("todo")}
          >
            今日待办（
            {summary
              ? Math.max(0, summary.plannedTasksTotal - summary.plannedTasksDone) +
                summary.dueReviewsCount
              : 0}
            ）
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "activity"}
            className={`review-subtab${tab === "activity" ? " active" : ""}`}
            onClick={() => setTab("activity")}
          >
            今日已学（
            {summary
              ? summary.studiedEventsCount + summary.activeSessionsCount
              : 0}
            ）
          </button>
        </div>

        {error && (
          <div className="notes-banner notes-banner-error" role="alert">
            <span>{error}</span>
            <button type="button" className="text-button" onClick={() => setError(null)}>
              关闭
            </button>
          </div>
        )}

        <div className="today-modal-body">
          {loading && !overview ? (
            <p className="muted today-empty-text">正在汇总跨课程学习进度与今日任务…</p>
          ) : tab === "todo" ? (
            todoSections.length === 0 ? (
              <div className="today-empty">
                <p className="muted">
                  今天暂时没有跨课程待办任务或到期复习。可在右侧「复习 → 计划」中为课程生成 AI 动态学习计划。
                </p>
              </div>
            ) : (
              <div className="today-course-list">
                {todoSections.map((section) => {
                  const busy = busyKey === `plan_${section.courseId}`;
                  return (
                    <section key={section.courseId} className="today-course-card">
                      <div className="today-course-head">
                        <div className="today-course-meta">
                          <h3>{section.courseName}</h3>
                          {section.plan && (
                            <span className="today-plan-pill">
                              距截止 {section.plan.daysRemaining >= 0 ? `${section.plan.daysRemaining} 天` : `已超 ${Math.abs(section.plan.daysRemaining)} 天`}
                              {" · "}
                              {formatPaceModeLabel(section.plan.paceMode)}
                            </span>
                          )}
                        </div>
                        <div className="today-course-actions">
                          {section.plan && (
                            <>
                              {(["light", "normal", "sprint"] as const).map((pace) => (
                                <button
                                  key={pace}
                                  type="button"
                                  disabled={busy}
                                  className={`plan-pace-btn${section.plan?.paceMode === pace ? " active" : ""}`}
                                  onClick={() =>
                                    void handleCoursePace(section.courseId, { paceMode: pace })
                                  }
                                >
                                  {formatPaceModeLabel(pace)}
                                </button>
                              ))}
                              <button
                                type="button"
                                disabled={busy}
                                className="plan-pace-btn"
                                onClick={() =>
                                  void handleCoursePace(section.courseId, { markTodayRest: true })
                                }
                              >
                                今日休
                              </button>
                            </>
                          )}
                          {onOpenCoursePlan && (
                            <button
                              type="button"
                              className="text-button"
                              onClick={() => {
                                onOpenCoursePlan(section.courseId);
                                onClose();
                              }}
                            >
                              {section.plan ? "调整计划" : "制定计划"}
                            </button>
                          )}
                        </div>
                      </div>

                      {section.plan?.capacityWarning && (
                        <div className="plan-warning-bar">
                          <span>{section.plan.capacityWarning.message}</span>
                          <button
                            type="button"
                            className="text-button"
                            disabled={busy}
                            onClick={() =>
                              void handleCoursePace(section.courseId, { extendToFit: true })
                            }
                          >
                            延长至 {section.plan.capacityWarning.suggestedTargetDate}
                          </button>
                        </div>
                      )}

                      {section.fsrsLoad.reservedMinutes > 0 && (
                        <p className="plan-fsrs-hint">
                          FSRS 到期 {section.fsrsLoad.dueCount} 项，已预留{" "}
                          {section.fsrsLoad.reservedMinutes} 分钟复习（今日新学预算{" "}
                          {section.fsrsLoad.todayNewLearningBudget} 分钟）
                        </p>
                      )}

                      {section.todayTasks.length > 0 && (
                        <ul className="plan-task-list">
                          {section.todayTasks.map((task) => {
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
                                  disabled={busyKey === task.id}
                                  aria-label={`标记任务「${task.title}」完成`}
                                  onChange={() => void handleToggleTaskDone(task)}
                                />
                                <div className="plan-task-main">
                                  <div className="plan-task-title-row">
                                    <span className="plan-task-title">{task.title}</span>
                                    <span className="plan-kind-pill">
                                      {formatTaskKindLabel(task.taskKind)}
                                    </span>
                                    <span className="plan-min-meta">
                                      {task.estimatedMinutes}m
                                    </span>
                                    {task.rolloverCount > 0 && (
                                      <span className="plan-rollover-pill">
                                        顺延 {task.rolloverCount}
                                      </span>
                                    )}
                                    {task.autoCompleted && (
                                      <span className="plan-auto-pill">已自动核销</span>
                                    )}
                                  </div>
                                </div>
                                <div className="plan-task-ops">
                                  {onOpenTask && (task.documentId || task.conceptId) && (
                                    <button
                                      type="button"
                                      className="text-button"
                                      onClick={() => {
                                        onOpenTask(section.courseId, task);
                                        onClose();
                                      }}
                                    >
                                      {task.conceptId ? "去抽查" : "去学习"}
                                    </button>
                                  )}
                                  {!done && (
                                    <button
                                      type="button"
                                      className="text-button subtle"
                                      disabled={busyKey === task.id}
                                      onClick={() => void handlePostponeTask(task)}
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

                      {section.dueReviews.length > 0 && (
                        <div className="today-due-mini">
                          <span className="today-mini-label">
                            重点到期复习（{section.dueReviewCount}）
                          </span>
                          <div className="today-due-chips">
                            {section.dueReviews.slice(0, 5).map((item) => (
                              <button
                                key={item.concept.id}
                                type="button"
                                className={`today-due-chip${item.overdue ? " is-overdue" : ""}`}
                                onClick={() => {
                                  onStartConceptReview?.(section.courseId, item.concept);
                                  onClose();
                                }}
                              >
                                <span>{item.concept.title}</span>
                                {item.retrievability !== null && (
                                  <span className="today-due-ret">
                                    {Math.round(item.retrievability * 100)}%
                                  </span>
                                )}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </section>
                  );
                })}
              </div>
            )
          ) : activitySections.length === 0 ? (
            <div className="today-empty">
              <p className="muted">
                今天还没有学习记录。去提问、阅读课件或完成一次教练抽查后，这里会自动按课程沉淀今日学习轨迹。
              </p>
            </div>
          ) : (
            <div className="today-course-list">
              {activitySections.map((section) => (
                <section key={section.courseId} className="today-course-card">
                  <div className="today-course-head">
                    <div className="today-course-meta">
                      <h3>{section.courseName}</h3>
                    </div>
                  </div>

                  {section.todayActivity.events.length > 0 && (
                    <div className="today-activity-block">
                      <span className="today-mini-label">
                        掌握度与抽查记录（{section.todayActivity.events.length}）
                      </span>
                      <ul className="review-event-list">
                        {section.todayActivity.events.map((item) => {
                          const tier = EVIDENCE_TIER_META[item.event.evidenceTier];
                          return (
                            <li key={item.event.id} className="review-event-item">
                              <div className="review-event-head">
                                <span className={`evidence-tier-badge ${tier.badgeClass}`}>
                                  {tier.label}
                                </span>
                                <span className="today-activity-concept">
                                  {item.conceptTitle}
                                </span>
                                <span className="review-event-source">
                                  {MASTERY_EVENT_SOURCE_LABEL[item.event.sourceKind]}
                                </span>
                                <span className="review-event-time">
                                  {formatClockTime(item.event.createdAt)}
                                </span>
                              </div>
                              {item.event.note && (
                                <p className="review-event-note">{item.event.note}</p>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}

                  {section.todayActivity.sessions.length > 0 && (
                    <div className="today-activity-block">
                      <span className="today-mini-label">
                        今日活跃对话（{section.todayActivity.sessions.length}）
                      </span>
                      <div className="today-chip-row">
                        {section.todayActivity.sessions.map((session) => (
                          <button
                            key={session.sessionId}
                            type="button"
                            className="today-link-chip"
                            onClick={() => {
                              onOpenSession?.(section.courseId, session.sessionId);
                              onClose();
                            }}
                          >
                            <span>{session.title}</span>
                            <span className="today-due-ret">
                              {session.todayMessageCount} 条
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {section.todayActivity.studiedDocuments.length > 0 && (
                    <div className="today-activity-block">
                      <span className="today-mini-label">
                        今日查阅课件（{section.todayActivity.studiedDocuments.length}）
                      </span>
                      <div className="today-chip-row">
                        {section.todayActivity.studiedDocuments.map((doc) => {
                          const firstPage = doc.pages[0] ?? 1;
                          const pageHint =
                            doc.pages.length > 0
                              ? `p.${doc.pages.slice(0, 4).join(",")}${doc.pages.length > 4 ? "…" : ""}`
                              : "查看";
                          return (
                            <button
                              key={doc.documentId}
                              type="button"
                              className="today-link-chip"
                              onClick={() => {
                                onOpenDocumentPage?.(
                                  section.courseId,
                                  doc.documentId,
                                  doc.documentTitle,
                                  firstPage,
                                );
                                onClose();
                              }}
                            >
                              <span>《{doc.documentTitle}》</span>
                              <span className="today-due-ret">{pageHint}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </section>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
