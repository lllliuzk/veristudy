import { useState } from "react";

import type {
  CreateStudyPlanTaskRequest,
  StudyPlanDetailResponse,
  StudyPlanPaceMode,
  StudyPlanTask,
  StudyPlanTaskKind,
  StudyPlanTaskStatus,
} from "@study-agent/shared";

import { getClientLocalDateParams } from "../api/client";

export interface StudyPlanViewProps {
  planDetail: StudyPlanDetailResponse | null;
  loading: boolean;
  busy: boolean;
  defaultTargetDate: string;
  onGenerate: (input: {
    goal: string;
    title?: string;
    targetDate: string;
    dailyMinutes: number;
    paceMode: StudyPlanPaceMode;
    restWeekdays: number[];
    useAi: boolean;
    preserveCompleted: boolean;
  }) => Promise<void>;
  onUpdatePlan: (input: {
    targetDate?: string;
    dailyMinutes?: number;
    paceMode?: StudyPlanPaceMode;
    restWeekdays?: number[];
    rebalance?: boolean;
  }) => Promise<void>;
  onRebalance: (input: {
    paceMode?: StudyPlanPaceMode;
    markTodayRest?: boolean;
    unmarkTodayRest?: boolean;
    extendToFit?: boolean;
  }) => Promise<void>;
  onDeletePlan: () => Promise<void>;
  onCreateTask: (input: CreateStudyPlanTaskRequest) => Promise<void>;
  onUpdateTask: (
    taskId: string,
    patch: {
      status?: StudyPlanTaskStatus;
      scheduledDate?: string;
      manualPinned?: boolean;
    },
  ) => Promise<void>;
  onDeleteTask: (taskId: string) => Promise<void>;
  onOpenTask?: (task: StudyPlanTask) => void;
  formatPaceModeLabel: (pace: StudyPlanPaceMode) => string;
  formatTaskKindLabel: (kind: StudyPlanTaskKind) => string;
  groupPlanTasksByDate: (
    tasks: readonly StudyPlanTask[],
  ) => { date: string; tasks: StudyPlanTask[] }[];
  shiftCalendarDate: (dateStr: string, days: number) => string;
}

const WEEKDAY_LABELS = ["日", "一", "二", "三", "四", "五", "六"] as const;
const DAILY_MINUTE_PRESETS = [30, 45, 60, 90, 120] as const;

export function StudyPlanView({
  planDetail,
  loading,
  busy,
  defaultTargetDate,
  onGenerate,
  onUpdatePlan,
  onRebalance,
  onDeletePlan,
  onCreateTask,
  onUpdateTask,
  onDeleteTask,
  onOpenTask,
  formatPaceModeLabel,
  formatTaskKindLabel,
  groupPlanTasksByDate,
  shiftCalendarDate,
}: StudyPlanViewProps) {
  const existingPlan = planDetail?.plan ?? null;
  const todayDate = planDetail?.date ?? getClientLocalDateParams().date;

  const [goal, setGoal] = useState(existingPlan?.goal ?? "");
  const [title, setTitle] = useState(existingPlan?.title ?? "");
  const [targetDate, setTargetDate] = useState(
    existingPlan?.targetDate ?? defaultTargetDate,
  );
  const [dailyMinutes, setDailyMinutes] = useState(existingPlan?.dailyMinutes ?? 60);
  const [paceMode, setPaceMode] = useState<StudyPlanPaceMode>(
    existingPlan?.paceMode ?? "normal",
  );
  const [restWeekdays, setRestWeekdays] = useState<number[]>(
    existingPlan?.restWeekdays ?? [],
  );
  const [useAi, setUseAi] = useState(true);
  const [regenerateOpen, setRegenerateOpen] = useState(false);

  const [addTaskOpen, setAddTaskOpen] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [newTaskDate, setNewTaskDate] = useState(todayDate);
  const [newTaskMinutes, setNewTaskMinutes] = useState(25);
  const [newTaskKind, setNewTaskKind] = useState<StudyPlanTaskKind>("custom");
  const [confirmDeletePlan, setConfirmDeletePlan] = useState(false);

  function toggleWeekday(day: number): void {
    setRestWeekdays((prev) =>
      prev.includes(day) ? prev.filter((item) => item !== day) : [...prev, day].sort(),
    );
  }

  async function handleSubmitGenerate(
    event: React.FormEvent,
    preserveCompleted: boolean,
  ): Promise<void> {
    event.preventDefault();
    const trimmedGoal = goal.trim();
    if (!trimmedGoal || !targetDate) return;
    await onGenerate({
      goal: trimmedGoal,
      ...(title.trim() ? { title: title.trim() } : {}),
      targetDate,
      dailyMinutes,
      paceMode,
      restWeekdays,
      useAi,
      preserveCompleted,
    });
    setRegenerateOpen(false);
  }

  async function handleSubmitNewTask(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    const trimmed = newTaskTitle.trim();
    if (!trimmed) return;
    await onCreateTask({
      title: trimmed,
      scheduledDate: newTaskDate,
      estimatedMinutes: newTaskMinutes,
      taskKind: newTaskKind,
    });
    setNewTaskTitle("");
    setAddTaskOpen(false);
  }

  if (loading && !planDetail) {
    return <p className="muted review-empty-text">正在加载学习计划与排期…</p>;
  }

  if (!existingPlan || regenerateOpen) {
    return (
      <form
        className="plan-form"
        onSubmit={(event) => void handleSubmitGenerate(event, Boolean(existingPlan))}
        aria-label={existingPlan ? "重新生成学习计划" : "创建学习计划"}
      >
        <div className="plan-form-head">
          <h4>{existingPlan ? "重新生成计划" : "创建课程学习计划"}</h4>
          {existingPlan && (
            <button
              type="button"
              className="text-button"
              onClick={() => setRegenerateOpen(false)}
            >
              取消
            </button>
          )}
        </div>
        <label className="plan-field">
          <span>学习目标</span>
          <textarea
            rows={2}
            required
            maxLength={400}
            value={goal}
            onChange={(event) => setGoal(event.target.value)}
            placeholder="例如：两周内掌握文件系统、内存管理并通过教练抽查"
          />
        </label>
        <label className="plan-field">
          <span>计划名称（可选）</span>
          <input
            type="text"
            maxLength={120}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="留空则自动生成"
          />
        </label>
        <div className="plan-field-row">
          <label className="plan-field">
            <span>目标截止日</span>
            <input
              type="date"
              required
              value={targetDate}
              onChange={(event) => setTargetDate(event.target.value)}
            />
          </label>
          <label className="plan-field">
            <span>每日预算（分钟）</span>
            <input
              type="number"
              min={15}
              max={480}
              step={5}
              value={dailyMinutes}
              onChange={(event) =>
                setDailyMinutes(Math.max(15, Math.min(480, Number(event.target.value) || 60)))
              }
            />
          </label>
        </div>
        <div className="plan-preset-row">
          {DAILY_MINUTE_PRESETS.map((minutes) => (
            <button
              key={minutes}
              type="button"
              className={`plan-pace-btn${dailyMinutes === minutes ? " active" : ""}`}
              onClick={() => setDailyMinutes(minutes)}
            >
              {minutes}m
            </button>
          ))}
        </div>
        <div className="plan-field">
          <span>学习节奏</span>
          <div className="plan-preset-row">
            {(["light", "normal", "sprint"] as const).map((pace) => (
              <button
                key={pace}
                type="button"
                className={`plan-pace-btn${paceMode === pace ? " active" : ""}`}
                onClick={() => setPaceMode(pace)}
              >
                {formatPaceModeLabel(pace)}
              </button>
            ))}
          </div>
        </div>
        <div className="plan-field">
          <span>每周休息日</span>
          <div className="plan-weekday-row">
            {WEEKDAY_LABELS.map((label, day) => (
              <button
                key={label}
                type="button"
                className={`plan-weekday-btn${restWeekdays.includes(day) ? " active" : ""}`}
                aria-pressed={restWeekdays.includes(day)}
                onClick={() => toggleWeekday(day)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <label className="plan-ai-toggle">
          <input
            type="checkbox"
            checked={useAi}
            onChange={(event) => setUseAi(event.target.checked)}
          />
          <span>使用 AI 智能拆解分阶段计划（不可用时自动降级为规则排期）</span>
        </label>
        <div className="plan-form-actions">
          <button type="submit" className="primary-button" disabled={busy || !goal.trim()}>
            {busy
              ? "生成排期中…"
              : existingPlan
                ? "确认重建（保留已完成）"
                : "生成学习计划"}
          </button>
        </div>
      </form>
    );
  }

  const stats = planDetail?.stats;
  const groups = groupPlanTasksByDate(planDetail?.tasks ?? []);
  const pct = Math.round((stats?.completionRate ?? 0) * 100);

  return (
    <div className="plan-view">
      <div className="plan-overview-card">
        <div className="plan-overview-head">
          <div>
            <h4 className="plan-overview-title">{existingPlan.title}</h4>
            <p className="plan-overview-goal">{existingPlan.goal}</p>
          </div>
          <span className="plan-mode-badge">
            {existingPlan.generationMode === "ai" ? "AI 规划" : "规则排期"}
          </span>
        </div>

        <div className="plan-progress-row">
          <span>
            进度 {stats?.completedTasks ?? 0}/{stats?.totalTasks ?? 0}（{pct}%）
          </span>
          <span>
            截止 {existingPlan.targetDate} ·{" "}
            {stats && stats.daysRemaining >= 0
              ? `剩 ${stats.daysRemaining} 天`
              : `已超 ${Math.abs(stats?.daysRemaining ?? 0)} 天`}
          </span>
        </div>
        <div className="review-progress-track">
          <div
            className="review-progress-fill review-progress-high"
            style={{ width: `${pct}%` }}
          />
        </div>

        <div className="plan-inline-controls">
          <label className="plan-inline-field">
            <span>截止</span>
            <input
              type="date"
              disabled={busy}
              value={existingPlan.targetDate}
              onChange={(event) => {
                if (event.target.value) {
                  void onUpdatePlan({ targetDate: event.target.value, rebalance: true });
                }
              }}
            />
          </label>
          <label className="plan-inline-field">
            <span>每日(分)</span>
            <input
              type="number"
              min={15}
              max={480}
              step={5}
              disabled={busy}
              value={existingPlan.dailyMinutes}
              onChange={(event) => {
                const next = Number(event.target.value);
                if (Number.isFinite(next) && next >= 15 && next <= 480) {
                  void onUpdatePlan({ dailyMinutes: Math.round(next), rebalance: true });
                }
              }}
            />
          </label>
        </div>

        <div className="plan-toolbar-row">
          <div className="plan-pace-group">
            {(["light", "normal", "sprint"] as const).map((pace) => (
              <button
                key={pace}
                type="button"
                disabled={busy}
                className={`plan-pace-btn${existingPlan.paceMode === pace ? " active" : ""}`}
                onClick={() => void onRebalance({ paceMode: pace })}
              >
                {formatPaceModeLabel(pace)}
              </button>
            ))}
          </div>
          <button
            type="button"
            disabled={busy}
            className="plan-pace-btn"
            onClick={() =>
              void onRebalance(
                stats?.isRestDayToday ? { unmarkTodayRest: true } : { markTodayRest: true },
              )
            }
          >
            {stats?.isRestDayToday ? "取消今日休" : "今日休"}
          </button>
          <button
            type="button"
            disabled={busy}
            className="text-button"
            onClick={() => void onRebalance({})}
          >
            重排
          </button>
        </div>

        {planDetail?.capacityWarning && (
          <div className="plan-warning-bar">
            <span>{planDetail.capacityWarning.message}</span>
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => void onRebalance({ extendToFit: true })}
            >
              延长至 {planDetail.capacityWarning.suggestedTargetDate}
            </button>
          </div>
        )}

        {existingPlan.lastAdjustmentNote && (
          <p className="plan-adjust-note">{existingPlan.lastAdjustmentNote}</p>
        )}

        <div className="plan-manage-row">
          <button
            type="button"
            className="secondary-button review-aux-btn"
            onClick={() => {
              setNewTaskDate(todayDate);
              setAddTaskOpen((open) => !open);
            }}
          >
            {addTaskOpen ? "取消加任务" : "+ 加任务"}
          </button>
          <button
            type="button"
            className="secondary-button review-aux-btn"
            onClick={() => {
              setGoal(existingPlan.goal);
              setTitle(existingPlan.title);
              setTargetDate(existingPlan.targetDate);
              setDailyMinutes(existingPlan.dailyMinutes);
              setPaceMode(existingPlan.paceMode);
              setRestWeekdays(existingPlan.restWeekdays);
              setRegenerateOpen(true);
            }}
          >
            重建计划
          </button>
          {confirmDeletePlan ? (
            <>
              <button
                type="button"
                className="text-button review-delete-btn"
                disabled={busy}
                onClick={() => {
                  setConfirmDeletePlan(false);
                  void onDeletePlan();
                }}
              >
                确认删除计划
              </button>
              <button
                type="button"
                className="text-button subtle"
                disabled={busy}
                onClick={() => setConfirmDeletePlan(false)}
              >
                取消
              </button>
            </>
          ) : (
            <button
              type="button"
              className="text-button review-delete-btn"
              disabled={busy}
              onClick={() => setConfirmDeletePlan(true)}
            >
              删除计划
            </button>
          )}
        </div>
      </div>

      {addTaskOpen && (
        <form
          className="review-add-form"
          onSubmit={(event) => void handleSubmitNewTask(event)}
        >
          <input
            type="text"
            required
            maxLength={200}
            value={newTaskTitle}
            onChange={(event) => setNewTaskTitle(event.target.value)}
            placeholder="任务标题，如：手画虚拟内存页表转换图"
            aria-label="任务标题"
          />
          <div className="plan-field-row">
            <input
              type="date"
              value={newTaskDate}
              onChange={(event) => setNewTaskDate(event.target.value)}
              aria-label="任务日期"
            />
            <input
              type="number"
              min={5}
              max={240}
              step={5}
              value={newTaskMinutes}
              onChange={(event) =>
                setNewTaskMinutes(Math.max(5, Math.min(240, Number(event.target.value) || 25)))
              }
              aria-label="预计时长分钟"
            />
            <select
              value={newTaskKind}
              onChange={(event) => setNewTaskKind(event.target.value as StudyPlanTaskKind)}
              aria-label="任务类型"
            >
              <option value="custom">自定义</option>
              <option value="read_section">精读</option>
              <option value="practice">练习</option>
              <option value="review_concept">抽查</option>
            </select>
          </div>
          <div className="review-add-actions">
            <button
              type="submit"
              className="primary-button review-small-btn"
              disabled={busy || !newTaskTitle.trim()}
            >
              添加任务
            </button>
          </div>
        </form>
      )}

      {groups.length === 0 ? (
        <p className="muted review-empty-text">当前计划暂无任务，点击「+ 加任务」补充安排。</p>
      ) : (
        <div className="plan-date-groups">
          {groups.map((group) => {
            const isToday = group.date === todayDate;
            return (
              <section
                key={group.date}
                className={`plan-date-group${isToday ? " is-today" : ""}`}
              >
                <h4 className="plan-date-heading">
                  <span>{isToday ? `${group.date}（今天）` : group.date}</span>
                  <span className="count-badge">{group.tasks.length}</span>
                </h4>
                <ul className="plan-task-list">
                  {group.tasks.map((task) => {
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
                          disabled={busy}
                          aria-label={`标记「${task.title}」完成`}
                          onChange={() =>
                            void onUpdateTask(task.id, { status: done ? "pending" : "done" })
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
                            {task.manualPinned && (
                              <span className="plan-pin-pill">已锁日</span>
                            )}
                            {task.autoCompleted && (
                              <span className="plan-auto-pill">已核销</span>
                            )}
                          </div>
                          <div className="plan-task-sub-actions">
                            <input
                              type="date"
                              className="plan-task-date-input"
                              disabled={busy}
                              value={task.scheduledDate}
                              aria-label={`调整「${task.title}」日期`}
                              onChange={(event) => {
                                if (event.target.value) {
                                  void onUpdateTask(task.id, {
                                    scheduledDate: event.target.value,
                                    manualPinned: true,
                                  });
                                }
                              }}
                            />
                            {onOpenTask && (task.documentId || task.conceptId) && (
                              <button
                                type="button"
                                className="text-button"
                                onClick={() => onOpenTask(task)}
                              >
                                {task.conceptId ? "抽查" : "去学"}
                              </button>
                            )}
                            {!done && (
                              <button
                                type="button"
                                className="text-button subtle"
                                disabled={busy}
                                onClick={() =>
                                  void onUpdateTask(task.id, {
                                    scheduledDate: shiftCalendarDate(task.scheduledDate, 1),
                                    manualPinned: true,
                                  })
                                }
                              >
                                +1天
                              </button>
                            )}
                            <button
                              type="button"
                              className="text-button subtle"
                              disabled={busy}
                              onClick={() =>
                                void onUpdateTask(task.id, {
                                  status: skipped ? "pending" : "skipped",
                                })
                              }
                            >
                              {skipped ? "恢复" : "跳过"}
                            </button>
                            <button
                              type="button"
                              className="text-button review-delete-btn"
                              disabled={busy}
                              onClick={() => void onDeleteTask(task.id)}
                            >
                              删
                            </button>
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
