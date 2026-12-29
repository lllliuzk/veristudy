import type {
  Course,
  EvidenceTier,
  GenerateStudyPlanRequest,
  PlanCapacityWarning,
  RebalanceStudyPlanRequest,
  StudyPlan,
  StudyPlanContextSnapshot,
  StudyPlanDetailResponse,
  StudyPlanFsrsLoad,
  StudyPlanStats,
  StudyPlanTask,
  TodayCoursePlanBrief,
  TodayCourseSection,
  TodayOverviewResponse,
  UpdateStudyPlanRequest,
  CreateStudyPlanTaskRequest,
  UpdateStudyPlanTaskRequest,
} from "@study-agent/shared";

import type { Db } from "../db/connection.js";
import {
  bulkUpdateStudyPlanTaskSchedules,
  deleteStudyPlanByCourse,
  deleteStudyPlanTask as deleteTaskRow,
  getConcept,
  getCourse,
  getDocument,
  getStudyPlanByCourse,
  getStudyPlanTask,
  insertStudyPlanTask,
  listConceptsByCourse,
  listCourses,
  listDocumentsByCourse,
  listMasteryEventsInRange,
  listPendingTasksForCourse,
  listSessionActivityInRange,
  listStudyPlanTasksByPlan,
  replaceCourseStudyPlan,
  updateStudyPlan as updatePlanRow,
  updateStudyPlanTask as updateTaskRow,
  type CreateStudyPlanTaskInput,
} from "../db/index.js";
import type { LlmClient } from "../llm/types.js";
import type { MemoryService } from "../memory/service.js";
import type { ProfileService } from "../memory/profile-service.js";
import { badRequest, notFound } from "../utils/errors.js";
import { nowIso } from "../utils/id.js";
import type { Logger } from "../utils/logger.js";
import { noopLogger } from "../utils/logger.js";
import {
  addCalendarDays,
  diffCalendarDays,
  formatLocalDate,
  getLocalDayUtcRange,
} from "./date-utils.js";
import { generateStudyPlanDraft } from "./planner.js";
import {
  computeFsrsLoad,
  findNextStudyDate,
  isRestDay,
  rebalancePlanSchedule,
  scheduleTasksAcrossDates,
} from "./scheduler.js";

export interface PlanServiceOptions {
  db: Db;
  memory: MemoryService;
  profile?: ProfileService;
  fastChat: LlmClient | null;
  logger?: Logger;
}

export interface DateQueryParams {
  date?: string | undefined;
  tzOffset?: number | undefined;
  now?: Date | undefined;
}

function resolveDateAndOffset(params?: DateQueryParams): {
  date: string;
  tzOffset: number;
  now: Date;
} {
  const now = params?.now ?? new Date();
  const tzOffset =
    params?.tzOffset !== undefined && Number.isFinite(params.tzOffset)
      ? Math.trunc(params.tzOffset)
      : now.getTimezoneOffset();
  const date = params?.date ?? formatLocalDate(now, tzOffset);
  return { date, tzOffset, now };
}

function computePlanStats(
  plan: StudyPlan,
  tasks: readonly StudyPlanTask[],
  todayDate: string,
): StudyPlanStats {
  let completedTasks = 0;
  let pendingTasks = 0;
  let inProgressTasks = 0;
  let skippedTasks = 0;
  let todayTasksTotal = 0;
  let todayTasksDone = 0;

  for (const task of tasks) {
    if (task.status === "done") completedTasks += 1;
    else if (task.status === "in_progress") inProgressTasks += 1;
    else if (task.status === "skipped") skippedTasks += 1;
    else pendingTasks += 1;

    if (task.scheduledDate === todayDate) {
      if (task.status !== "skipped") {
        todayTasksTotal += 1;
        if (task.status === "done") todayTasksDone += 1;
      }
    }
  }

  const effectiveTotal = Math.max(0, tasks.length - skippedTasks);
  const completionRate =
    effectiveTotal === 0 ? 0 : Math.min(1, completedTasks / effectiveTotal);

  return {
    totalTasks: tasks.length,
    completedTasks,
    pendingTasks,
    inProgressTasks,
    skippedTasks,
    todayTasksTotal,
    todayTasksDone,
    daysRemaining: diffCalendarDays(todayDate, plan.targetDate),
    completionRate,
    isRestDayToday: isRestDay(todayDate, plan.restWeekdays, plan.restDates),
  };
}

function pagesOverlap(
  aStart: number | null,
  aEnd: number | null,
  bStart: number,
  bEnd: number,
): boolean {
  if (aStart === null) return true;
  const safeAEnd = aEnd ?? aStart;
  return aStart <= bEnd && safeAEnd >= bStart;
}

/**
 * 课程级 AI 辅助动态学习计划与跨课程今日学习总览服务（ADR-028）。
 *
 * 核心不变量：
 * 1. 所有 SQL 均经由 `apps/server/src/db/` repository 访问；
 * 2. 手动勾选任务 `done` **绝不**修改 `concepts.mastery_level` 或 FSRS-6 参数；
 * 3. 读取活跃计划时仅在存在逾期未完成任务时幂等触发自动顺延重排，无逾期零写库。
 */
export class PlanService {
  private readonly db: Db;
  private readonly memory: MemoryService;
  private readonly profile: ProfileService | undefined;
  private readonly fastChat: LlmClient | null;
  private readonly logger: Logger;

  constructor(options: PlanServiceOptions) {
    this.db = options.db;
    this.memory = options.memory;
    this.profile = options.profile;
    this.fastChat = options.fastChat;
    this.logger = options.logger ?? noopLogger;
  }

  private requireCourse(courseId: string): Course {
    const course = getCourse(this.db, courseId);
    if (!course) {
      throw notFound("course_not_found", "课程不存在。");
    }
    return course;
  }

  private enrichTasks(courseId: string, tasks: readonly StudyPlanTask[]): StudyPlanTask[] {
    if (tasks.length === 0) return [];
    const docs = listDocumentsByCourse(this.db, courseId);
    const docTitleById = new Map(docs.map((d) => [d.id, d.title]));
    const concepts = listConceptsByCourse(this.db, courseId);
    const conceptTitleById = new Map(concepts.map((c) => [c.id, c.title]));

    return tasks.map((task) => ({
      ...task,
      documentTitle: task.documentId ? (docTitleById.get(task.documentId) ?? null) : null,
      conceptTitle: task.conceptId ? (conceptTitleById.get(task.conceptId) ?? null) : null,
    }));
  }

  private computeCurrentFsrsLoad(
    courseId: string,
    dailyMinutes: number,
    paceMode: StudyPlan["paceMode"],
    now: Date,
  ): { fsrsLoad: StudyPlanFsrsLoad; dueItems: ReturnType<MemoryService["getDueReviewQueue"]> } {
    const dueQueue = this.memory.getDueReviewQueue(courseId, now);
    const fsrsLoad = computeFsrsLoad({
      dailyMinutes,
      paceMode,
      dueCount: dueQueue.stats.dueCount,
      overdueCount: dueQueue.stats.overdueCount,
    });
    return { fsrsLoad, dueItems: dueQueue };
  }

  private inspectCapacityWarning(
    plan: StudyPlan,
    tasks: readonly StudyPlanTask[],
    todayDate: string,
    fsrsLoad: StudyPlanFsrsLoad,
  ): PlanCapacityWarning | null {
    const pendingTasks = tasks.filter(
      (task) => task.status === "pending" || task.status === "in_progress",
    );
    if (pendingTasks.length === 0 || plan.status !== "active") return null;
    const startDate = findNextStudyDate(todayDate, plan.restWeekdays, plan.restDates);
    const evalSchedule = scheduleTasksAcrossDates({
      tasks: pendingTasks,
      startDate,
      targetDate: plan.targetDate,
      dailyMinutes: plan.dailyMinutes,
      paceMode: plan.paceMode,
      restWeekdays: plan.restWeekdays,
      restDates: plan.restDates,
      todayDate,
      todayFsrsReserveMinutes: fsrsLoad.reservedMinutes,
    });
    return evalSchedule.capacityWarning;
  }

  private maybeAutoRollover(
    plan: StudyPlan,
    tasks: readonly StudyPlanTask[],
    todayDate: string,
    fsrsLoad: StudyPlanFsrsLoad,
  ): {
    plan: StudyPlan;
    tasks: StudyPlanTask[];
    rebalanced: boolean;
    rebalanceNote: string | null;
    capacityWarning: PlanCapacityWarning | null;
  } {
    if (plan.status !== "active") {
      return {
        plan,
        tasks: [...tasks],
        rebalanced: false,
        rebalanceNote: null,
        capacityWarning: null,
      };
    }

    const hasOverdue = tasks.some(
      (task) =>
        (task.status === "pending" || task.status === "in_progress") &&
        diffCalendarDays(task.scheduledDate, todayDate) > 0,
    );

    if (!hasOverdue) {
      return {
        plan,
        tasks: [...tasks],
        rebalanced: false,
        rebalanceNote: null,
        capacityWarning: this.inspectCapacityWarning(plan, tasks, todayDate, fsrsLoad),
      };
    }

    const result = rebalancePlanSchedule({
      tasks,
      todayDate,
      targetDate: plan.targetDate,
      dailyMinutes: plan.dailyMinutes,
      paceMode: plan.paceMode,
      restWeekdays: plan.restWeekdays,
      restDates: plan.restDates,
      fsrsDueCount: fsrsLoad.dueCount,
      fsrsOverdueCount: fsrsLoad.overdueCount,
    });

    bulkUpdateStudyPlanTaskSchedules(this.db, result.assignments);
    const updatedPlan =
      updatePlanRow(this.db, plan.id, {
        lastRebalancedDate: todayDate,
        lastAdjustmentNote: result.adjustmentNote,
      }) ?? plan;
    const updatedTasks = listStudyPlanTasksByPlan(this.db, plan.id);

    return {
      plan: updatedPlan,
      tasks: updatedTasks,
      rebalanced: true,
      rebalanceNote: result.adjustmentNote,
      capacityWarning: result.capacityWarning,
    };
  }

  private buildPlanDetailResponse(params: {
    courseId: string;
    date: string;
    plan: StudyPlan | null;
    tasks: readonly StudyPlanTask[];
    fsrsLoad: StudyPlanFsrsLoad;
    capacityWarning: PlanCapacityWarning | null;
    rebalanced: boolean;
    rebalanceNote: string | null;
  }): StudyPlanDetailResponse {
    const enrichedTasks = this.enrichTasks(params.courseId, params.tasks);
    return {
      courseId: params.courseId,
      date: params.date,
      plan: params.plan,
      tasks: enrichedTasks,
      stats: params.plan ? computePlanStats(params.plan, enrichedTasks, params.date) : null,
      fsrsLoad: params.fsrsLoad,
      capacityWarning: params.capacityWarning,
      rebalanced: params.rebalanced,
      rebalanceNote: params.rebalanceNote,
    };
  }

  /** 获取课程学习计划（仅在存在逾期未完成任务时幂等顺延重排，无逾期零写库）。 */
  getCoursePlan(courseId: string, params?: DateQueryParams): StudyPlanDetailResponse {
    this.requireCourse(courseId);
    const { date, now } = resolveDateAndOffset(params);
    const plan = getStudyPlanByCourse(this.db, courseId);

    if (!plan) {
      const { fsrsLoad } = this.computeCurrentFsrsLoad(courseId, 60, "normal", now);
      return this.buildPlanDetailResponse({
        courseId,
        date,
        plan: null,
        tasks: [],
        fsrsLoad,
        capacityWarning: null,
        rebalanced: false,
        rebalanceNote: null,
      });
    }

    const { fsrsLoad } = this.computeCurrentFsrsLoad(
      courseId,
      plan.dailyMinutes,
      plan.paceMode,
      now,
    );
    const rawTasks = listStudyPlanTasksByPlan(this.db, plan.id);
    const rolled = this.maybeAutoRollover(plan, rawTasks, date, fsrsLoad);

    return this.buildPlanDetailResponse({
      courseId,
      date,
      plan: rolled.plan,
      tasks: rolled.tasks,
      fsrsLoad,
      capacityWarning: rolled.capacityWarning,
      rebalanced: rolled.rebalanced,
      rebalanceNote: rolled.rebalanceNote,
    });
  }

  /** 生成（或重建）课程级学习计划：AI `fastChat` 规划 + 白名单校验 + 确定性规则降级。 */
  async generatePlan(
    courseId: string,
    input: GenerateStudyPlanRequest,
    now: Date = new Date(),
  ): Promise<StudyPlanDetailResponse> {
    const course = this.requireCourse(courseId);
    const { date } = resolveDateAndOffset({
      date: input.date,
      tzOffset: input.tzOffset,
      now,
    });

    if (input.documentIds !== undefined && input.documentIds.length > 0) {
      const courseDocIds = new Set(listDocumentsByCourse(this.db, courseId).map((d) => d.id));
      for (const documentId of input.documentIds) {
        if (!courseDocIds.has(documentId)) {
          throw badRequest("invalid_document", "包含不存在或不属于当前课程的文档。");
        }
      }
    }

    const profileHints = this.profile?.buildPlanProfileHints() ?? [];
    const draft = await generateStudyPlanDraft({
      db: this.db,
      course,
      goal: input.goal,
      title: input.title,
      startDate: date,
      targetDate: input.targetDate,
      dailyMinutes: input.dailyMinutes,
      useAi: input.useAi,
      documentIds: input.documentIds,
      ...(profileHints.length > 0 ? { profileHints } : {}),
      fastChat: this.fastChat,
      logger: this.logger,
    });

    const { fsrsLoad } = this.computeCurrentFsrsLoad(
      courseId,
      input.dailyMinutes,
      input.paceMode,
      now,
    );

    const startDate = findNextStudyDate(date, input.restWeekdays, input.restDates);
    const scheduleInput = draft.tasks.map((task, idx) => ({
      id: `draft_${idx}`,
      estimatedMinutes: task.estimatedMinutes,
      ordinal: task.ordinal,
      priority: task.priority,
      scheduledDate: startDate,
      manualPinned: false,
      rolloverCount: 0,
    }));

    const schedule = scheduleTasksAcrossDates({
      tasks: scheduleInput,
      startDate,
      targetDate: input.targetDate,
      dailyMinutes: input.dailyMinutes,
      paceMode: input.paceMode,
      restWeekdays: input.restWeekdays,
      restDates: input.restDates,
      todayDate: date,
      todayFsrsReserveMinutes: fsrsLoad.reservedMinutes,
    });

    const assignmentByIdx = new Map(
      schedule.assignments.map((item) => [item.id, item.scheduledDate]),
    );

    const taskInputs: CreateStudyPlanTaskInput[] = draft.tasks.map((task, idx) => {
      const scheduledDate = assignmentByIdx.get(`draft_${idx}`) ?? startDate;
      return {
        courseId,
        phaseTitle: task.phaseTitle,
        title: task.title,
        description: task.description,
        taskKind: task.taskKind,
        status: "pending",
        scheduledDate,
        originalDate: scheduledDate,
        estimatedMinutes: task.estimatedMinutes,
        priority: task.priority,
        ordinal: task.ordinal,
        documentId: task.documentId,
        summaryNodeId: task.summaryNodeId,
        pageStart: task.pageStart,
        pageEnd: task.pageEnd,
        conceptId: task.conceptId,
        manualPinned: false,
        rolloverCount: 0,
        autoCompleted: false,
      };
    });

    const adjustmentNote = schedule.capacityWarning
      ? `计划已生成（${draft.generationMode === "ai" ? "AI 规划" : "规则排期"}），${schedule.capacityWarning.message}`
      : `计划已生成（${draft.generationMode === "ai" ? "AI 规划" : "规则排期"}），共 ${taskInputs.length} 项任务，已按日均匀排期。`;

    const saved = replaceCourseStudyPlan(this.db, {
      plan: {
        courseId,
        title: draft.title,
        goal: input.goal,
        startDate: date,
        targetDate: input.targetDate,
        dailyMinutes: input.dailyMinutes,
        paceMode: input.paceMode,
        restWeekdays: input.restWeekdays,
        restDates: input.restDates,
        status: "active",
        generationMode: draft.generationMode,
        aiRationale: draft.aiRationale,
        lastRebalancedDate: date,
        lastAdjustmentNote: adjustmentNote,
      },
      tasks: taskInputs,
      preserveCompleted: input.preserveCompleted,
    });

    return this.buildPlanDetailResponse({
      courseId,
      date,
      plan: saved.plan,
      tasks: saved.tasks,
      fsrsLoad,
      capacityWarning: schedule.capacityWarning,
      rebalanced: false,
      rebalanceNote: adjustmentNote,
    });
  }

  /** 更新课程学习计划参数（目标、截止日、每日时长、节奏、休息日、状态）并可选立即重排。 */
  updatePlan(
    courseId: string,
    input: UpdateStudyPlanRequest,
    now: Date = new Date(),
  ): StudyPlanDetailResponse {
    this.requireCourse(courseId);
    const existing = getStudyPlanByCourse(this.db, courseId);
    if (!existing) {
      throw notFound("plan_not_found", "当前课程尚未创建学习计划。");
    }

    const { date } = resolveDateAndOffset({
      date: input.date,
      tzOffset: input.tzOffset,
      now,
    });

    const updated =
      updatePlanRow(this.db, existing.id, {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.goal !== undefined ? { goal: input.goal } : {}),
        ...(input.targetDate !== undefined ? { targetDate: input.targetDate } : {}),
        ...(input.dailyMinutes !== undefined ? { dailyMinutes: input.dailyMinutes } : {}),
        ...(input.paceMode !== undefined ? { paceMode: input.paceMode } : {}),
        ...(input.restWeekdays !== undefined ? { restWeekdays: input.restWeekdays } : {}),
        ...(input.restDates !== undefined ? { restDates: input.restDates } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
      }) ?? existing;

    const { fsrsLoad } = this.computeCurrentFsrsLoad(
      courseId,
      updated.dailyMinutes,
      updated.paceMode,
      now,
    );
    const rawTasks = listStudyPlanTasksByPlan(this.db, updated.id);

    if (!input.rebalance || updated.status !== "active") {
      return this.buildPlanDetailResponse({
        courseId,
        date,
        plan: updated,
        tasks: rawTasks,
        fsrsLoad,
        capacityWarning: this.inspectCapacityWarning(updated, rawTasks, date, fsrsLoad),
        rebalanced: false,
        rebalanceNote: null,
      });
    }

    const result = rebalancePlanSchedule({
      tasks: rawTasks,
      todayDate: date,
      targetDate: updated.targetDate,
      dailyMinutes: updated.dailyMinutes,
      paceMode: updated.paceMode,
      restWeekdays: updated.restWeekdays,
      restDates: updated.restDates,
      fsrsDueCount: fsrsLoad.dueCount,
      fsrsOverdueCount: fsrsLoad.overdueCount,
    });
    bulkUpdateStudyPlanTaskSchedules(this.db, result.assignments);
    const finalPlan =
      updatePlanRow(this.db, updated.id, {
        lastRebalancedDate: date,
        lastAdjustmentNote: result.adjustmentNote,
      }) ?? updated;

    return this.buildPlanDetailResponse({
      courseId,
      date,
      plan: finalPlan,
      tasks: listStudyPlanTasksByPlan(this.db, finalPlan.id),
      fsrsLoad,
      capacityWarning: result.capacityWarning,
      rebalanced: true,
      rebalanceNote: result.adjustmentNote,
    });
  }

  /** 动态重排计划（切换节奏、标记/取消今日休息日、一键延长至建议日期）。 */
  rebalancePlan(
    courseId: string,
    input: RebalanceStudyPlanRequest,
    now: Date = new Date(),
  ): StudyPlanDetailResponse {
    this.requireCourse(courseId);
    const existing = getStudyPlanByCourse(this.db, courseId);
    if (!existing) {
      throw notFound("plan_not_found", "当前课程尚未创建学习计划。");
    }
    const { date } = resolveDateAndOffset({
      date: input.date,
      tzOffset: input.tzOffset,
      now,
    });

    const nextPaceMode = input.paceMode ?? existing.paceMode;
    const restDateSet = new Set(existing.restDates);
    if (input.markTodayRest) {
      restDateSet.add(date);
    }
    if (input.unmarkTodayRest) {
      restDateSet.delete(date);
    }
    const nextRestDates = [...restDateSet].sort();

    const { fsrsLoad } = this.computeCurrentFsrsLoad(
      courseId,
      existing.dailyMinutes,
      nextPaceMode,
      now,
    );
    const rawTasks = listStudyPlanTasksByPlan(this.db, existing.id);

    const result = rebalancePlanSchedule({
      tasks: rawTasks,
      todayDate: date,
      targetDate: existing.targetDate,
      dailyMinutes: existing.dailyMinutes,
      paceMode: nextPaceMode,
      restWeekdays: existing.restWeekdays,
      restDates: nextRestDates,
      fsrsDueCount: fsrsLoad.dueCount,
      fsrsOverdueCount: fsrsLoad.overdueCount,
      extendToFit: input.extendToFit === true,
    });

    bulkUpdateStudyPlanTaskSchedules(this.db, result.assignments);
    const finalPlan =
      updatePlanRow(this.db, existing.id, {
        paceMode: nextPaceMode,
        restDates: nextRestDates,
        targetDate: result.effectiveTargetDate,
        lastRebalancedDate: date,
        lastAdjustmentNote: result.adjustmentNote,
      }) ?? existing;

    return this.buildPlanDetailResponse({
      courseId,
      date,
      plan: finalPlan,
      tasks: listStudyPlanTasksByPlan(this.db, finalPlan.id),
      fsrsLoad,
      capacityWarning: result.capacityWarning,
      rebalanced: true,
      rebalanceNote: result.adjustmentNote,
    });
  }

  /** 删除课程当前学习计划及其全部任务。 */
  deletePlan(courseId: string): void {
    this.requireCourse(courseId);
    deleteStudyPlanByCourse(this.db, courseId);
  }

  /** 手动向课程计划添加任务（手动指定日期默认锁定 `manualPinned = true`）。 */
  createManualTask(
    courseId: string,
    input: CreateStudyPlanTaskRequest,
  ): StudyPlanTask {
    this.requireCourse(courseId);
    const plan = getStudyPlanByCourse(this.db, courseId);
    if (!plan) {
      throw notFound("plan_not_found", "当前课程尚未创建学习计划，请先生成计划。");
    }

    if (input.documentId !== undefined) {
      const doc = getDocument(this.db, input.documentId);
      if (!doc || doc.courseId !== courseId) {
        throw badRequest("invalid_document", "关联文档不存在或不属于当前课程。");
      }
    }
    if (input.conceptId !== undefined) {
      const concept = getConcept(this.db, input.conceptId);
      if (!concept || concept.courseId !== courseId) {
        throw badRequest("invalid_concept", "关联概念不存在或不属于当前课程。");
      }
    }

    const existingTasks = listStudyPlanTasksByPlan(this.db, plan.id);
    const nextOrdinal =
      existingTasks.length === 0
        ? 0
        : Math.max(...existingTasks.map((t) => t.ordinal)) + 1;

    const created = insertStudyPlanTask(this.db, {
      planId: plan.id,
      courseId,
      phaseTitle: input.phaseTitle ?? "手动添加",
      title: input.title,
      description: input.description ?? null,
      taskKind: input.taskKind,
      status: "pending",
      scheduledDate: input.scheduledDate,
      originalDate: input.scheduledDate,
      estimatedMinutes: input.estimatedMinutes,
      priority: 15,
      ordinal: nextOrdinal,
      documentId: input.documentId ?? null,
      pageStart: input.pageStart ?? null,
      pageEnd: input.pageEnd ?? input.pageStart ?? null,
      conceptId: input.conceptId ?? null,
      manualPinned: true,
    });
    return this.enrichTasks(courseId, [created])[0]!;
  }

  /**
   * 更新单个任务（标题/描述/日期/时长/状态）。
   * **防虚增不变量（ADR-022 / ADR-028）**：手动将任务标为 `done` **绝不**修改概念掌握度或 FSRS-6。
   */
  updateTask(taskId: string, input: UpdateStudyPlanTaskRequest): StudyPlanTask {
    const existing = getStudyPlanTask(this.db, taskId);
    if (!existing) {
      throw notFound("plan_task_not_found", "学习计划任务不存在。");
    }

    const dateChanged =
      input.scheduledDate !== undefined && input.scheduledDate !== existing.scheduledDate;
    const nextManualPinned =
      input.manualPinned !== undefined
        ? input.manualPinned
        : dateChanged
          ? true
          : existing.manualPinned;

    let completedAt = existing.completedAt;
    let autoCompleted = existing.autoCompleted;
    if (input.status !== undefined && input.status !== existing.status) {
      if (input.status === "done") {
        completedAt = nowIso();
        autoCompleted = false;
      } else {
        completedAt = null;
        autoCompleted = false;
      }
    }

    const updated = updateTaskRow(this.db, taskId, {
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.phaseTitle !== undefined ? { phaseTitle: input.phaseTitle } : {}),
      ...(input.scheduledDate !== undefined ? { scheduledDate: input.scheduledDate } : {}),
      ...(input.estimatedMinutes !== undefined
        ? { estimatedMinutes: input.estimatedMinutes }
        : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      manualPinned: nextManualPinned,
      completedAt,
      autoCompleted,
    });
    if (!updated) {
      throw notFound("plan_task_not_found", "学习计划任务不存在。");
    }
    return this.enrichTasks(updated.courseId, [updated])[0]!;
  }

  /** 删除单个学习计划任务。 */
  deleteTask(taskId: string): void {
    const deleted = deleteTaskRow(this.db, taskId);
    if (!deleted) {
      throw notFound("plan_task_not_found", "学习计划任务不存在。");
    }
  }

  /**
   * 真实学习闭环核销：当 `coach` 完成 `verified_pass` 或 `hinted_pass` 时，
   * 自动核销同课程绑定该 `conceptId` 的待办任务（优先今日及之前，其次最早到期的一条）。
   */
  reconcileConceptProgress(params: {
    courseId: string;
    conceptId: string;
    evidenceTier: EvidenceTier;
    now?: Date;
  }): StudyPlanTask | null {
    if (params.evidenceTier !== "verified_pass" && params.evidenceTier !== "hinted_pass") {
      return null;
    }
    const now = params.now ?? new Date();
    const todayDate = formatLocalDate(now);
    const pending = listPendingTasksForCourse(this.db, params.courseId).filter(
      (task) => task.conceptId === params.conceptId,
    );
    if (pending.length === 0) return null;

    const target =
      pending.find((task) => diffCalendarDays(task.scheduledDate, todayDate) >= 0) ??
      pending[0]!;

    return updateTaskRow(this.db, target.id, {
      status: "done",
      autoCompleted: true,
      completedAt: now.toISOString(),
    });
  }

  /**
   * 常规问答/解题有效引用命中文档页码时，自动将对应今日/逾期 `read_section` 标记为 `in_progress`。
   */
  reconcileDocumentProgress(params: {
    courseId: string;
    citations: readonly { documentId: string; alignedDocumentId?: string; pageStart: number; pageEnd: number }[];
    now?: Date;
  }): number {
    if (params.citations.length === 0) return 0;
    const now = params.now ?? new Date();
    const todayDate = formatLocalDate(now);
    const pendingReads = listPendingTasksForCourse(this.db, params.courseId).filter(
      (task) =>
        task.taskKind === "read_section" &&
        task.status === "pending" &&
        task.documentId !== null &&
        diffCalendarDays(task.scheduledDate, todayDate) >= 0,
    );
    if (pendingReads.length === 0) return 0;

    let updatedCount = 0;
    for (const task of pendingReads) {
      const matched = params.citations.some((citation) => {
        const docId = citation.alignedDocumentId ?? citation.documentId;
        if (docId !== task.documentId) return false;
        return pagesOverlap(
          task.pageStart,
          task.pageEnd,
          citation.pageStart,
          citation.pageEnd,
        );
      });
      if (matched) {
        updateTaskRow(this.db, task.id, { status: "in_progress" });
        updatedCount += 1;
      }
    }
    return updatedCount;
  }

  /**
   * 跨课程「今日总览」聚合接口（ADR-028）：
   * 汇总所有课程的今日计划任务、FSRS-6 到期队列与今日真实学习活动（掌握事件 + 活跃对话 + 查阅课件）。
   */
  getTodayOverview(params?: DateQueryParams): TodayOverviewResponse {
    const { date, tzOffset, now } = resolveDateAndOffset(params);
    const { startIso, endIso } = getLocalDayUtcRange(date, tzOffset);

    const courses = listCourses(this.db);
    const allEvents = listMasteryEventsInRange(this.db, {
      startIso,
      endIso,
      limit: 300,
    });
    const sessionActivity = listSessionActivityInRange(this.db, { startIso, endIso });

    const eventsByCourse = new Map<string, TodayCourseSection["todayActivity"]["events"]>();
    for (const item of allEvents) {
      const list = eventsByCourse.get(item.event.courseId) ?? [];
      list.push({ event: item.event, conceptTitle: item.conceptTitle });
      eventsByCourse.set(item.event.courseId, list);
    }

    const sessionsByCourse = new Map<string, TodayCourseSection["todayActivity"]["sessions"]>();
    for (const session of sessionActivity.sessions) {
      const list = sessionsByCourse.get(session.courseId) ?? [];
      list.push({
        sessionId: session.sessionId,
        courseId: session.courseId,
        title: session.title,
        todayMessageCount: session.todayMessageCount,
        lastMessageAt: session.lastMessageAt,
      });
      sessionsByCourse.set(session.courseId, list);
    }

    const docsByCourse = new Map<string, TodayCourseSection["todayActivity"]["studiedDocuments"]>();
    for (const doc of sessionActivity.citedDocuments) {
      const list = docsByCourse.get(doc.courseId) ?? [];
      list.push({
        documentId: doc.documentId,
        documentTitle: doc.documentTitle,
        pages: doc.pages,
      });
      docsByCourse.set(doc.courseId, list);
    }

    let plannedTasksTotal = 0;
    let plannedTasksDone = 0;
    let plannedMinutesTotal = 0;
    let plannedMinutesDone = 0;
    let dueReviewsCount = 0;
    let overdueReviewsCount = 0;
    let studiedEventsCount = 0;
    let verifiedPassCount = 0;
    let hintedPassCount = 0;
    let exposureCount = 0;
    let activeSessionsCount = 0;
    let studiedDocumentsCount = 0;

    const sections: TodayCourseSection[] = [];

    for (const course of courses) {
      const rawPlan = getStudyPlanByCourse(this.db, course.id);
      const dueQueue = this.memory.getDueReviewQueue(course.id, now);
      const fsrsLoad = computeFsrsLoad({
        dailyMinutes: rawPlan?.dailyMinutes ?? 60,
        paceMode: rawPlan?.paceMode ?? "normal",
        dueCount: dueQueue.stats.dueCount,
        overdueCount: dueQueue.stats.overdueCount,
      });

      let planBrief: TodayCoursePlanBrief | null = null;
      let todayTasks: StudyPlanTask[] = [];

      if (rawPlan) {
        const rawTasks = listStudyPlanTasksByPlan(this.db, rawPlan.id);
        const rolled = this.maybeAutoRollover(rawPlan, rawTasks, date, fsrsLoad);
        const enriched = this.enrichTasks(course.id, rolled.tasks);
        const stats = computePlanStats(rolled.plan, enriched, date);

        todayTasks = enriched.filter((task) => task.scheduledDate === date);
        planBrief = {
          id: rolled.plan.id,
          title: rolled.plan.title,
          goal: rolled.plan.goal,
          targetDate: rolled.plan.targetDate,
          daysRemaining: stats.daysRemaining,
          paceMode: rolled.plan.paceMode,
          dailyMinutes: rolled.plan.dailyMinutes,
          totalTasks: stats.totalTasks,
          completedTasks: stats.completedTasks,
          isRestDayToday: stats.isRestDayToday,
          lastAdjustmentNote: rolled.plan.lastAdjustmentNote,
          capacityWarning: rolled.capacityWarning,
        };

        for (const task of todayTasks) {
          if (task.status === "skipped") continue;
          plannedTasksTotal += 1;
          plannedMinutesTotal += task.estimatedMinutes;
          if (task.status === "done") {
            plannedTasksDone += 1;
            plannedMinutesDone += task.estimatedMinutes;
          }
        }
      }

      dueReviewsCount += dueQueue.stats.dueCount;
      overdueReviewsCount += dueQueue.stats.overdueCount;

      const courseEvents = eventsByCourse.get(course.id) ?? [];
      const courseSessions = sessionsByCourse.get(course.id) ?? [];
      const courseDocs = docsByCourse.get(course.id) ?? [];

      studiedEventsCount += courseEvents.length;
      for (const entry of courseEvents) {
        if (entry.event.evidenceTier === "verified_pass") verifiedPassCount += 1;
        else if (entry.event.evidenceTier === "hinted_pass") hintedPassCount += 1;
        else if (entry.event.evidenceTier === "exposure") exposureCount += 1;
      }
      activeSessionsCount += courseSessions.length;
      studiedDocumentsCount += courseDocs.length;

      sections.push({
        courseId: course.id,
        courseName: course.name,
        domain: course.domain,
        plan: planBrief,
        todayTasks,
        dueReviews: dueQueue.items.slice(0, 8),
        dueReviewCount: dueQueue.stats.dueCount,
        overdueReviewCount: dueQueue.stats.overdueCount,
        fsrsLoad,
        todayActivity: {
          events: courseEvents,
          sessions: courseSessions,
          studiedDocuments: courseDocs,
        },
      });
    }

    // 优先展示有今日任务/到期复习/今日活动的课程
    sections.sort((a, b) => {
      const score = (s: TodayCourseSection): number =>
        (s.todayTasks.length > 0 ? 100 : 0) +
        (s.overdueReviewCount > 0 ? 50 : 0) +
        (s.dueReviewCount > 0 ? 20 : 0) +
        (s.todayActivity.events.length + s.todayActivity.sessions.length > 0 ? 10 : 0);
      return score(b) - score(a);
    });

    return {
      date,
      generatedAt: now.toISOString(),
      summary: {
        plannedTasksTotal,
        plannedTasksDone,
        plannedMinutesTotal,
        plannedMinutesDone,
        dueReviewsCount,
        overdueReviewsCount,
        studiedEventsCount,
        verifiedPassCount,
        hintedPassCount,
        exposureCount,
        activeSessionsCount,
        studiedDocumentsCount,
      },
      courses: sections,
    };
  }

  /**
   * 构造供 `ContextBuilder` 注入末条 `user` 前置块的轻量计划快照（最多 5 条今日待办，严禁写入 systemPrompt）。
   */
  buildStudyPlanSnapshot(
    courseId: string,
    now: Date = new Date(),
  ): StudyPlanContextSnapshot | undefined {
    const plan = getStudyPlanByCourse(this.db, courseId);
    if (!plan || plan.status !== "active") return undefined;

    const todayDate = formatLocalDate(now);
    const allTasks = listStudyPlanTasksByPlan(this.db, plan.id);
    const todayTasks = allTasks.filter(
      (task) =>
        task.scheduledDate === todayDate ||
        ((task.status === "pending" || task.status === "in_progress") &&
          diffCalendarDays(task.scheduledDate, todayDate) > 0),
    );
    const pendingTitles = todayTasks
      .filter((task) => task.status === "pending" || task.status === "in_progress")
      .slice(0, 5)
      .map((task) => task.title);
    const completedTodayCount = todayTasks.filter((task) => task.status === "done").length;

    return {
      goal: plan.goal,
      targetDate: plan.targetDate,
      daysRemaining: diffCalendarDays(todayDate, plan.targetDate),
      paceMode: plan.paceMode,
      todayTasks: pendingTitles,
      completedTodayCount,
    };
  }

  /** 辅助计算某日期加一天后的 `YYYY-MM-DD`（供外部或测试调用）。 */
  getNextCalendarDay(dateStr: string): string {
    return addCalendarDays(dateStr, 1);
  }
}
