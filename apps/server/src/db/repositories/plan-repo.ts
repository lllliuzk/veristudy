import type {
  StudyPlan,
  StudyPlanGenerationMode,
  StudyPlanPaceMode,
  StudyPlanStatus,
  StudyPlanTask,
  StudyPlanTaskKind,
  StudyPlanTaskStatus,
} from "@study-agent/shared";

import { newId, nowIso } from "../../utils/id.js";
import type { Db } from "../connection.js";
import { parseStringArray, parseWeekdayArray } from "./json.js";

interface StudyPlanRow {
  id: string;
  courseId: string;
  title: string;
  goal: string;
  startDate: string;
  targetDate: string;
  dailyMinutes: number;
  paceMode: StudyPlanPaceMode;
  restWeekdaysJson: string;
  restDatesJson: string;
  status: StudyPlanStatus;
  generationMode: StudyPlanGenerationMode;
  aiRationale: string | null;
  lastRebalancedDate: string | null;
  lastAdjustmentNote: string | null;
  createdAt: string;
  updatedAt: string;
}

interface StudyPlanTaskRow {
  id: string;
  planId: string;
  courseId: string;
  phaseTitle: string | null;
  title: string;
  description: string | null;
  taskKind: StudyPlanTaskKind;
  status: StudyPlanTaskStatus;
  scheduledDate: string;
  originalDate: string;
  estimatedMinutes: number;
  priority: number;
  ordinal: number;
  documentId: string | null;
  summaryNodeId: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  conceptId: string | null;
  manualPinned: number;
  rolloverCount: number;
  autoCompleted: number;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

function mapStudyPlan(row: StudyPlanRow): StudyPlan {
  return {
    id: row.id,
    courseId: row.courseId,
    title: row.title,
    goal: row.goal,
    startDate: row.startDate,
    targetDate: row.targetDate,
    dailyMinutes: row.dailyMinutes,
    paceMode: row.paceMode,
    restWeekdays: parseWeekdayArray(row.restWeekdaysJson),
    restDates: parseStringArray(row.restDatesJson, { dedupeSort: true }),
    status: row.status,
    generationMode: row.generationMode,
    aiRationale: row.aiRationale,
    lastRebalancedDate: row.lastRebalancedDate,
    lastAdjustmentNote: row.lastAdjustmentNote,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapStudyPlanTask(row: StudyPlanTaskRow): StudyPlanTask {
  return {
    id: row.id,
    planId: row.planId,
    courseId: row.courseId,
    phaseTitle: row.phaseTitle,
    title: row.title,
    description: row.description,
    taskKind: row.taskKind,
    status: row.status,
    scheduledDate: row.scheduledDate,
    originalDate: row.originalDate,
    estimatedMinutes: row.estimatedMinutes,
    priority: row.priority,
    ordinal: row.ordinal,
    documentId: row.documentId,
    summaryNodeId: row.summaryNodeId,
    pageStart: row.pageStart,
    pageEnd: row.pageEnd,
    conceptId: row.conceptId,
    manualPinned: row.manualPinned === 1,
    rolloverCount: row.rolloverCount,
    autoCompleted: row.autoCompleted === 1,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const SELECT_PLAN = `
  SELECT
    id,
    course_id AS courseId,
    title,
    goal,
    start_date AS startDate,
    target_date AS targetDate,
    daily_minutes AS dailyMinutes,
    pace_mode AS paceMode,
    rest_weekdays_json AS restWeekdaysJson,
    rest_dates_json AS restDatesJson,
    status,
    generation_mode AS generationMode,
    ai_rationale AS aiRationale,
    last_rebalanced_date AS lastRebalancedDate,
    last_adjustment_note AS lastAdjustmentNote,
    created_at AS createdAt,
    updated_at AS updatedAt
  FROM study_plans
`;

const SELECT_TASK = `
  SELECT
    id,
    plan_id AS planId,
    course_id AS courseId,
    phase_title AS phaseTitle,
    title,
    description,
    task_kind AS taskKind,
    status,
    scheduled_date AS scheduledDate,
    original_date AS originalDate,
    estimated_minutes AS estimatedMinutes,
    priority,
    ordinal,
    document_id AS documentId,
    summary_node_id AS summaryNodeId,
    page_start AS pageStart,
    page_end AS pageEnd,
    concept_id AS conceptId,
    manual_pinned AS manualPinned,
    rollover_count AS rolloverCount,
    auto_completed AS autoCompleted,
    completed_at AS completedAt,
    created_at AS createdAt,
    updated_at AS updatedAt
  FROM study_plan_tasks
`;

export interface CreateStudyPlanInput {
  id?: string;
  courseId: string;
  title: string;
  goal: string;
  startDate: string;
  targetDate: string;
  dailyMinutes: number;
  paceMode: StudyPlanPaceMode;
  restWeekdays: readonly number[];
  restDates: readonly string[];
  status?: StudyPlanStatus;
  generationMode: StudyPlanGenerationMode;
  aiRationale?: string | null;
  lastRebalancedDate?: string | null;
  lastAdjustmentNote?: string | null;
}

export interface CreateStudyPlanTaskInput {
  id?: string;
  planId?: string;
  courseId: string;
  phaseTitle?: string | null;
  title: string;
  description?: string | null;
  taskKind: StudyPlanTaskKind;
  status?: StudyPlanTaskStatus;
  scheduledDate: string;
  originalDate?: string;
  estimatedMinutes: number;
  priority?: number;
  ordinal: number;
  documentId?: string | null;
  summaryNodeId?: string | null;
  pageStart?: number | null;
  pageEnd?: number | null;
  conceptId?: string | null;
  manualPinned?: boolean;
  rolloverCount?: number;
  autoCompleted?: boolean;
  completedAt?: string | null;
}

export interface UpdateStudyPlanPatch {
  title?: string;
  goal?: string;
  targetDate?: string;
  dailyMinutes?: number;
  paceMode?: StudyPlanPaceMode;
  restWeekdays?: readonly number[];
  restDates?: readonly string[];
  status?: StudyPlanStatus;
  lastRebalancedDate?: string | null;
  lastAdjustmentNote?: string | null;
}

export interface UpdateStudyPlanTaskPatch {
  title?: string;
  description?: string | null;
  phaseTitle?: string | null;
  scheduledDate?: string;
  estimatedMinutes?: number;
  status?: StudyPlanTaskStatus;
  manualPinned?: boolean;
  rolloverCount?: number;
  autoCompleted?: boolean;
  completedAt?: string | null;
  priority?: number;
}

export interface TaskScheduleUpdate {
  id: string;
  scheduledDate: string;
  manualPinned: boolean;
  rolloverCount: number;
  priority?: number;
}

export function getStudyPlanByCourse(db: Db, courseId: string): StudyPlan | null {
  const row = db
    .prepare(`${SELECT_PLAN} WHERE course_id = ?`)
    .get(courseId) as StudyPlanRow | undefined;
  return row ? mapStudyPlan(row) : null;
}

export function getStudyPlanById(db: Db, planId: string): StudyPlan | null {
  const row = db
    .prepare(`${SELECT_PLAN} WHERE id = ?`)
    .get(planId) as StudyPlanRow | undefined;
  return row ? mapStudyPlan(row) : null;
}

export function listStudyPlans(
  db: Db,
  options: { status?: StudyPlanStatus } = {},
): StudyPlan[] {
  if (options.status) {
    const rows = db
      .prepare(`${SELECT_PLAN} WHERE status = ? ORDER BY created_at ASC`)
      .all(options.status) as StudyPlanRow[];
    return rows.map(mapStudyPlan);
  }
  const rows = db
    .prepare(`${SELECT_PLAN} ORDER BY created_at ASC`)
    .all() as StudyPlanRow[];
  return rows.map(mapStudyPlan);
}

/**
 * 原子新建或重建课程学习计划及任务（ADR-028）。
 * 若 `preserveCompleted = true` 且课程已有旧计划，将旧计划内 `status = 'done'` 任务保留挂载到新计划下。
 */
export function replaceCourseStudyPlan(
  db: Db,
  params: {
    plan: CreateStudyPlanInput;
    tasks: readonly CreateStudyPlanTaskInput[];
    preserveCompleted: boolean;
  },
): { plan: StudyPlan; tasks: StudyPlanTask[] } {
  return db.transaction(() => {
    const now = nowIso();
    const existing = getStudyPlanByCourse(db, params.plan.courseId);
    let planId: string;

    if (existing) {
      planId = existing.id;
      if (params.preserveCompleted) {
        db.prepare(
          "DELETE FROM study_plan_tasks WHERE plan_id = ? AND status != 'done'",
        ).run(planId);
      } else {
        db.prepare("DELETE FROM study_plan_tasks WHERE plan_id = ?").run(planId);
      }
      db.prepare(
        `UPDATE study_plans
         SET title = ?,
             goal = ?,
             start_date = ?,
             target_date = ?,
             daily_minutes = ?,
             pace_mode = ?,
             rest_weekdays_json = ?,
             rest_dates_json = ?,
             status = ?,
             generation_mode = ?,
             ai_rationale = ?,
             last_rebalanced_date = ?,
             last_adjustment_note = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        params.plan.title,
        params.plan.goal,
        params.plan.startDate,
        params.plan.targetDate,
        params.plan.dailyMinutes,
        params.plan.paceMode,
        JSON.stringify([...new Set(params.plan.restWeekdays)].sort((a, b) => a - b)),
        JSON.stringify([...new Set(params.plan.restDates)].sort()),
        params.plan.status ?? "active",
        params.plan.generationMode,
        params.plan.aiRationale ?? null,
        params.plan.lastRebalancedDate ?? null,
        params.plan.lastAdjustmentNote ?? null,
        now,
        planId,
      );
    } else {
      planId = params.plan.id ?? newId("plan");
      db.prepare(
        `INSERT INTO study_plans (
           id, course_id, title, goal, start_date, target_date, daily_minutes,
           pace_mode, rest_weekdays_json, rest_dates_json, status, generation_mode,
           ai_rationale, last_rebalanced_date, last_adjustment_note, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        planId,
        params.plan.courseId,
        params.plan.title,
        params.plan.goal,
        params.plan.startDate,
        params.plan.targetDate,
        params.plan.dailyMinutes,
        params.plan.paceMode,
        JSON.stringify([...new Set(params.plan.restWeekdays)].sort((a, b) => a - b)),
        JSON.stringify([...new Set(params.plan.restDates)].sort()),
        params.plan.status ?? "active",
        params.plan.generationMode,
        params.plan.aiRationale ?? null,
        params.plan.lastRebalancedDate ?? null,
        params.plan.lastAdjustmentNote ?? null,
        now,
        now,
      );
    }

    const insertTask = db.prepare(
      `INSERT INTO study_plan_tasks (
         id, plan_id, course_id, phase_title, title, description, task_kind, status,
         scheduled_date, original_date, estimated_minutes, priority, ordinal,
         document_id, summary_node_id, page_start, page_end, concept_id,
         manual_pinned, rollover_count, auto_completed, completed_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const existingDoneCount = params.preserveCompleted
      ? ((
          db
            .prepare("SELECT COUNT(*) AS cnt FROM study_plan_tasks WHERE plan_id = ?")
            .get(planId) as { cnt: number }
        ).cnt ?? 0)
      : 0;

    for (let i = 0; i < params.tasks.length; i += 1) {
      const task = params.tasks[i]!;
      insertTask.run(
        task.id ?? newId("ptask"),
        planId,
        params.plan.courseId,
        task.phaseTitle ?? null,
        task.title,
        task.description ?? null,
        task.taskKind,
        task.status ?? "pending",
        task.scheduledDate,
        task.originalDate ?? task.scheduledDate,
        task.estimatedMinutes,
        task.priority ?? 0,
        existingDoneCount + task.ordinal,
        task.documentId ?? null,
        task.summaryNodeId ?? null,
        task.pageStart ?? null,
        task.pageEnd ?? null,
        task.conceptId ?? null,
        task.manualPinned ? 1 : 0,
        task.rolloverCount ?? 0,
        task.autoCompleted ? 1 : 0,
        task.completedAt ?? null,
        now,
        now,
      );
    }

    const savedPlan = getStudyPlanById(db, planId);
    if (!savedPlan) throw new Error(`学习计划写入后读取失败：${planId}`);
    return {
      plan: savedPlan,
      tasks: listStudyPlanTasksByPlan(db, planId),
    };
  })();
}

export function updateStudyPlan(
  db: Db,
  planId: string,
  patch: UpdateStudyPlanPatch,
): StudyPlan | null {
  const existing = getStudyPlanById(db, planId);
  if (!existing) return null;
  const now = nowIso();
  db.prepare(
    `UPDATE study_plans
     SET title = ?,
         goal = ?,
         target_date = ?,
         daily_minutes = ?,
         pace_mode = ?,
         rest_weekdays_json = ?,
         rest_dates_json = ?,
         status = ?,
         last_rebalanced_date = ?,
         last_adjustment_note = ?,
         updated_at = ?
     WHERE id = ?`,
  ).run(
    patch.title ?? existing.title,
    patch.goal ?? existing.goal,
    patch.targetDate ?? existing.targetDate,
    patch.dailyMinutes ?? existing.dailyMinutes,
    patch.paceMode ?? existing.paceMode,
    JSON.stringify(
      [...new Set(patch.restWeekdays ?? existing.restWeekdays)].sort((a, b) => a - b),
    ),
    JSON.stringify([...new Set(patch.restDates ?? existing.restDates)].sort()),
    patch.status ?? existing.status,
    patch.lastRebalancedDate !== undefined
      ? patch.lastRebalancedDate
      : existing.lastRebalancedDate,
    patch.lastAdjustmentNote !== undefined
      ? patch.lastAdjustmentNote
      : existing.lastAdjustmentNote,
    now,
    planId,
  );
  return getStudyPlanById(db, planId);
}

export function deleteStudyPlanByCourse(db: Db, courseId: string): boolean {
  const result = db.prepare("DELETE FROM study_plans WHERE course_id = ?").run(courseId);
  return result.changes > 0;
}

export function listStudyPlanTasksByPlan(db: Db, planId: string): StudyPlanTask[] {
  const rows = db
    .prepare(
      `${SELECT_TASK}
       WHERE plan_id = ?
       ORDER BY scheduled_date ASC, priority DESC, ordinal ASC, created_at ASC`,
    )
    .all(planId) as StudyPlanTaskRow[];
  return rows.map(mapStudyPlanTask);
}

export function listStudyPlanTasksByCourseAndDate(
  db: Db,
  courseId: string,
  date: string,
): StudyPlanTask[] {
  const rows = db
    .prepare(
      `${SELECT_TASK}
       WHERE course_id = ? AND scheduled_date = ?
       ORDER BY priority DESC, ordinal ASC, created_at ASC`,
    )
    .all(courseId, date) as StudyPlanTaskRow[];
  return rows.map(mapStudyPlanTask);
}

export function listPendingTasksForCourse(db: Db, courseId: string): StudyPlanTask[] {
  const rows = db
    .prepare(
      `${SELECT_TASK}
       WHERE course_id = ? AND status IN ('pending', 'in_progress')
       ORDER BY scheduled_date ASC, priority DESC, ordinal ASC, created_at ASC`,
    )
    .all(courseId) as StudyPlanTaskRow[];
  return rows.map(mapStudyPlanTask);
}

export function getStudyPlanTask(db: Db, taskId: string): StudyPlanTask | null {
  const row = db
    .prepare(`${SELECT_TASK} WHERE id = ?`)
    .get(taskId) as StudyPlanTaskRow | undefined;
  return row ? mapStudyPlanTask(row) : null;
}

export function insertStudyPlanTask(
  db: Db,
  input: CreateStudyPlanTaskInput & { planId: string },
): StudyPlanTask {
  const id = input.id ?? newId("ptask");
  const now = nowIso();
  db.prepare(
    `INSERT INTO study_plan_tasks (
       id, plan_id, course_id, phase_title, title, description, task_kind, status,
       scheduled_date, original_date, estimated_minutes, priority, ordinal,
       document_id, summary_node_id, page_start, page_end, concept_id,
       manual_pinned, rollover_count, auto_completed, completed_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.planId,
    input.courseId,
    input.phaseTitle ?? null,
    input.title,
    input.description ?? null,
    input.taskKind,
    input.status ?? "pending",
    input.scheduledDate,
    input.originalDate ?? input.scheduledDate,
    input.estimatedMinutes,
    input.priority ?? 0,
    input.ordinal,
    input.documentId ?? null,
    input.summaryNodeId ?? null,
    input.pageStart ?? null,
    input.pageEnd ?? null,
    input.conceptId ?? null,
    input.manualPinned ? 1 : 0,
    input.rolloverCount ?? 0,
    input.autoCompleted ? 1 : 0,
    input.completedAt ?? null,
    now,
    now,
  );
  const created = getStudyPlanTask(db, id);
  if (!created) throw new Error(`学习任务写入后读取失败：${id}`);
  return created;
}

export function updateStudyPlanTask(
  db: Db,
  taskId: string,
  patch: UpdateStudyPlanTaskPatch,
): StudyPlanTask | null {
  const existing = getStudyPlanTask(db, taskId);
  if (!existing) return null;
  const now = nowIso();
  db.prepare(
    `UPDATE study_plan_tasks
     SET title = ?,
         description = ?,
         phase_title = ?,
         scheduled_date = ?,
         estimated_minutes = ?,
         status = ?,
         manual_pinned = ?,
         rollover_count = ?,
         auto_completed = ?,
         completed_at = ?,
         priority = ?,
         updated_at = ?
     WHERE id = ?`,
  ).run(
    patch.title ?? existing.title,
    patch.description !== undefined ? patch.description : existing.description,
    patch.phaseTitle !== undefined ? patch.phaseTitle : existing.phaseTitle,
    patch.scheduledDate ?? existing.scheduledDate,
    patch.estimatedMinutes ?? existing.estimatedMinutes,
    patch.status ?? existing.status,
    (patch.manualPinned !== undefined ? patch.manualPinned : existing.manualPinned) ? 1 : 0,
    patch.rolloverCount ?? existing.rolloverCount,
    (patch.autoCompleted !== undefined ? patch.autoCompleted : existing.autoCompleted) ? 1 : 0,
    patch.completedAt !== undefined ? patch.completedAt : existing.completedAt,
    patch.priority ?? existing.priority,
    now,
    taskId,
  );
  return getStudyPlanTask(db, taskId);
}

/** 单事务批量更新重排后的任务日期、锁定标记与顺延次数（ADR-028）。 */
export function bulkUpdateStudyPlanTaskSchedules(
  db: Db,
  updates: readonly TaskScheduleUpdate[],
): void {
  if (updates.length === 0) return;
  const now = nowIso();
  const stmtWithPriority = db.prepare(
    `UPDATE study_plan_tasks
     SET scheduled_date = ?, manual_pinned = ?, rollover_count = ?, priority = ?, updated_at = ?
     WHERE id = ?`,
  );
  const stmtWithoutPriority = db.prepare(
    `UPDATE study_plan_tasks
     SET scheduled_date = ?, manual_pinned = ?, rollover_count = ?, updated_at = ?
     WHERE id = ?`,
  );

  db.transaction(() => {
    for (const item of updates) {
      if (item.priority !== undefined) {
        stmtWithPriority.run(
          item.scheduledDate,
          item.manualPinned ? 1 : 0,
          Math.max(0, Math.floor(item.rolloverCount)),
          item.priority,
          now,
          item.id,
        );
      } else {
        stmtWithoutPriority.run(
          item.scheduledDate,
          item.manualPinned ? 1 : 0,
          Math.max(0, Math.floor(item.rolloverCount)),
          now,
          item.id,
        );
      }
    }
  })();
}

export function deleteStudyPlanTask(db: Db, taskId: string): boolean {
  const result = db.prepare("DELETE FROM study_plan_tasks WHERE id = ?").run(taskId);
  return result.changes > 0;
}
