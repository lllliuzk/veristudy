import type {
  PlanCapacityWarning,
  StudyPlanFsrsLoad,
  StudyPlanPaceMode,
  StudyPlanTask,
} from "@study-agent/shared";

import {
  addCalendarDays,
  diffCalendarDays,
  getCalendarWeekday,
} from "./date-utils.js";

const PACE_MULTIPLIER: Record<StudyPlanPaceMode, number> = {
  light: 0.6,
  normal: 1.0,
  sprint: 1.4,
};

const MAX_SUGGEST_LOOKAHEAD_DAYS = 365;
const MAX_ENUMERATE_DAYS = 730;

/** 根据节奏模式计算实际每日可用学习时长（分钟）。 */
export function computeEffectiveDailyBudget(
  dailyMinutes: number,
  paceMode: StudyPlanPaceMode,
): number {
  const safeMinutes = Math.max(15, Math.round(dailyMinutes));
  if (paceMode === "light") {
    return Math.max(15, Math.round(safeMinutes * PACE_MULTIPLIER.light));
  }
  return Math.round(safeMinutes * PACE_MULTIPLIER[paceMode]);
}

/**
 * 判断某日是否为休息日（命中 `restWeekdays` 或 `restDates`）。
 */
export function isRestDay(
  dateStr: string,
  restWeekdays: readonly number[],
  restDates: readonly string[],
): boolean {
  if (restDates.includes(dateStr)) return true;
  return restWeekdays.includes(getCalendarWeekday(dateStr));
}

/**
 * 计算今日 FSRS-6 复习负荷与预算分配（ADR-028）：
 * 到期/逾期概念越多，自动为复习预留越多时间（最高占有效预算 55%），同步压缩今日新学预算。
 */
export function computeFsrsLoad(params: {
  dailyMinutes: number;
  paceMode: StudyPlanPaceMode;
  dueCount: number;
  overdueCount: number;
}): StudyPlanFsrsLoad {
  const effectiveDailyBudget = computeEffectiveDailyBudget(
    params.dailyMinutes,
    params.paceMode,
  );
  const safeDue = Math.max(0, Math.floor(params.dueCount));
  const safeOverdue = Math.max(0, Math.min(safeDue, Math.floor(params.overdueCount)));
  const rawReserve = safeOverdue * 10 + (safeDue - safeOverdue) * 5;
  const maxReserve = Math.floor(effectiveDailyBudget * 0.55);
  const reservedMinutes = Math.min(maxReserve, rawReserve);
  const todayNewLearningBudget =
    effectiveDailyBudget < 15
      ? effectiveDailyBudget
      : Math.max(15, effectiveDailyBudget - reservedMinutes);

  return {
    dueCount: safeDue,
    overdueCount: safeOverdue,
    reservedMinutes,
    effectiveDailyBudget,
    todayNewLearningBudget,
  };
}

/** 枚举 `[startDate, endDate]` 之间所有非休息学习日。 */
export function collectAvailableStudyDates(
  startDate: string,
  endDate: string,
  restWeekdays: readonly number[],
  restDates: readonly string[],
): string[] {
  const span = diffCalendarDays(startDate, endDate);
  if (span < 0) return [];
  const weekdaySet = new Set(restWeekdays);
  const restDateSet = new Set(restDates);
  const cappedSpan = Math.min(span, MAX_ENUMERATE_DAYS);
  const dates: string[] = [];

  for (let i = 0; i <= cappedSpan; i += 1) {
    const candidate = addCalendarDays(startDate, i);
    if (!restDateSet.has(candidate) && !weekdaySet.has(getCalendarWeekday(candidate))) {
      dates.push(candidate);
    }
  }
  return dates;
}

/** 查找从 `startDate` 起第一个非休息学习日（全部 7 天都设为休息日时退回 `startDate`）。 */
export function findNextStudyDate(
  startDate: string,
  restWeekdays: readonly number[],
  restDates: readonly string[],
): string {
  const weekdaySet = new Set(restWeekdays);
  const restDateSet = new Set(restDates);
  for (let i = 0; i < 60; i += 1) {
    const candidate = addCalendarDays(startDate, i);
    if (!restDateSet.has(candidate) && !weekdaySet.has(getCalendarWeekday(candidate))) {
      return candidate;
    }
  }
  return startDate;
}

export interface SchedulableTaskInput {
  id: string;
  estimatedMinutes: number;
  ordinal: number;
  priority: number;
  scheduledDate: string;
  manualPinned: boolean;
  rolloverCount: number;
}

export interface ScheduledTaskAssignment {
  id: string;
  scheduledDate: string;
  manualPinned: boolean;
  rolloverCount: number;
  priority: number;
}

export interface ScheduleTasksParams<T extends SchedulableTaskInput> {
  tasks: readonly T[];
  startDate: string;
  targetDate: string;
  dailyMinutes: number;
  paceMode: StudyPlanPaceMode;
  restWeekdays: readonly number[];
  restDates: readonly string[];
  todayDate: string;
  todayFsrsReserveMinutes: number;
}

export interface ScheduleTasksResult {
  assignments: ScheduledTaskAssignment[];
  capacityWarning: PlanCapacityWarning | null;
  availableDates: string[];
  remainingMinutes: number;
  availableMinutes: number;
}

function suggestTargetDate(params: {
  startDate: string;
  fallbackEndDate: string;
  overloadMinutes: number;
  effectiveDailyBudget: number;
  restWeekdays: readonly number[];
  restDates: readonly string[];
}): string {
  let needed = Math.max(1, params.overloadMinutes);
  const baseDate =
    diffCalendarDays(params.startDate, params.fallbackEndDate) >= 0
      ? params.fallbackEndDate
      : params.startDate;
  const weekdaySet = new Set(params.restWeekdays);
  const restDateSet = new Set(params.restDates);

  for (let i = 1; i <= MAX_SUGGEST_LOOKAHEAD_DAYS; i += 1) {
    const candidate = addCalendarDays(baseDate, i);
    if (restDateSet.has(candidate) || weekdaySet.has(getCalendarWeekday(candidate))) {
      continue;
    }
    needed -= params.effectiveDailyBudget;
    if (needed <= 0) return candidate;
  }
  return addCalendarDays(baseDate, MAX_SUGGEST_LOOKAHEAD_DAYS);
}

/**
 * 将待办任务均匀排布到可用学习日（ADR-028 纯函数）：
 * - 未来日期且 `manualPinned = true` 的任务原地锁定并预占该日容量；
 * - 其余待排任务按 `ordinal ASC` 保序均匀分摊，避免全部挤在前两天；
 * - 当天容量自动扣减 `todayFsrsReserveMinutes` 预留 FSRS-6 到期复习时间；
 * - 若总时长超过可用容量，绝不丢弃任务，返回精准的 `capacityWarning` 与建议截止日。
 */
export function scheduleTasksAcrossDates<T extends SchedulableTaskInput>(
  params: ScheduleTasksParams<T>,
): ScheduleTasksResult {
  const effectiveDailyBudget = computeEffectiveDailyBudget(
    params.dailyMinutes,
    params.paceMode,
  );
  const enumerated = collectAvailableStudyDates(
    params.startDate,
    params.targetDate,
    params.restWeekdays,
    params.restDates,
  );
  const hasRealWindow = enumerated.length > 0;
  const fallbackDate = findNextStudyDate(
    params.startDate,
    params.restWeekdays,
    params.restDates,
  );
  const availableDates = hasRealWindow ? enumerated : [fallbackDate];

  const remainingMinutes = params.tasks.reduce(
    (sum, task) => sum + Math.max(5, task.estimatedMinutes),
    0,
  );

  // 为每个学习日建立可用容量表（今日扣除 FSRS 复习预留）
  const dayCapacity = new Map<string, number>();
  for (const date of availableDates) {
    if (date === params.todayDate) {
      const reserved = Math.max(0, Math.floor(params.todayFsrsReserveMinutes));
      const cap =
        effectiveDailyBudget < 15
          ? effectiveDailyBudget
          : Math.max(15, effectiveDailyBudget - reserved);
      dayCapacity.set(date, cap);
    } else {
      dayCapacity.set(date, effectiveDailyBudget);
    }
  }

  const availableMinutes = hasRealWindow
    ? availableDates.reduce((sum, date) => sum + (dayCapacity.get(date) ?? effectiveDailyBudget), 0)
    : 0;

  const pinnedTasks: T[] = [];
  const flexibleTasks: T[] = [];
  for (const task of params.tasks) {
    if (
      task.manualPinned &&
      diffCalendarDays(params.startDate, task.scheduledDate) >= 0 &&
      !isRestDay(task.scheduledDate, params.restWeekdays, params.restDates)
    ) {
      pinnedTasks.push(task);
    } else {
      flexibleTasks.push(task);
    }
  }

  const assignmentsById = new Map<string, ScheduledTaskAssignment>();
  const dayUsed = new Map<string, number>();

  for (const task of pinnedTasks) {
    assignmentsById.set(task.id, {
      id: task.id,
      scheduledDate: task.scheduledDate,
      manualPinned: true,
      rolloverCount: task.rolloverCount,
      priority: task.priority,
    });
    dayUsed.set(
      task.scheduledDate,
      (dayUsed.get(task.scheduledDate) ?? 0) + Math.max(5, task.estimatedMinutes),
    );
  }

  flexibleTasks.sort((a, b) => {
    if (a.ordinal !== b.ordinal) return a.ordinal - b.ordinal;
    return b.priority - a.priority;
  });

  // 计算均匀分摊时的剩余分钟与每日本地目标负荷
  let remainingFlexibleMinutes = flexibleTasks.reduce(
    (sum, task) => sum + Math.max(5, task.estimatedMinutes),
    0,
  );
  const totalFlexibleCap = availableDates.reduce((sum, date) => {
    const cap = dayCapacity.get(date) ?? effectiveDailyBudget;
    const used = dayUsed.get(date) ?? 0;
    return sum + Math.max(0, cap - used);
  }, 0);
  const isOverloaded = !hasRealWindow || remainingFlexibleMinutes > totalFlexibleCap;

  let dayIndex = 0;
  for (const task of flexibleTasks) {
    const minutes = Math.max(5, task.estimatedMinutes);
    while (dayIndex < availableDates.length - 1) {
      const currentDate = availableDates[dayIndex]!;
      const cap = dayCapacity.get(currentDate) ?? effectiveDailyBudget;
      const used = dayUsed.get(currentDate) ?? 0;
      const free = cap - used;
      const daysLeft = availableDates.length - dayIndex;

      if (isOverloaded) {
        // 容量不足时尽量塞满每一天，避免无谓留空
        if (used > 0 && free < minutes) {
          dayIndex += 1;
          continue;
        }
        if (used >= cap) {
          dayIndex += 1;
          continue;
        }
      } else {
        // 容量充足时按剩余总时长与剩余天数均匀分摊
        const targetPerDay = Math.min(
          cap,
          Math.max(20, Math.ceil(remainingFlexibleMinutes / daysLeft)),
        );
        if (used > 0 && used + minutes > Math.min(cap, targetPerDay)) {
          dayIndex += 1;
          continue;
        }
        if (free < minutes && used > 0) {
          dayIndex += 1;
          continue;
        }
      }
      break;
    }

    const chosenDate = availableDates[dayIndex] ?? fallbackDate;
    assignmentsById.set(task.id, {
      id: task.id,
      scheduledDate: chosenDate,
      manualPinned: false,
      rolloverCount: task.rolloverCount,
      priority: task.priority,
    });
    dayUsed.set(chosenDate, (dayUsed.get(chosenDate) ?? 0) + minutes);
    remainingFlexibleMinutes = Math.max(0, remainingFlexibleMinutes - minutes);
  }

  const assignments: ScheduledTaskAssignment[] = params.tasks.map((task) => {
    const assigned = assignmentsById.get(task.id);
    if (assigned) return assigned;
    return {
      id: task.id,
      scheduledDate: fallbackDate,
      manualPinned: false,
      rolloverCount: task.rolloverCount,
      priority: task.priority,
    };
  });

  const overloadMinutes = hasRealWindow
    ? Math.max(0, remainingMinutes - availableMinutes)
    : remainingMinutes;

  let capacityWarning: PlanCapacityWarning | null = null;
  if (overloadMinutes > 0 && remainingMinutes > 0) {
    const suggestedDate = suggestTargetDate({
      startDate: params.startDate,
      fallbackEndDate: hasRealWindow ? params.targetDate : fallbackDate,
      overloadMinutes,
      effectiveDailyBudget,
      restWeekdays: params.restWeekdays,
      restDates: params.restDates,
    });
    capacityWarning = {
      overloadMinutes,
      remainingMinutes,
      availableMinutes,
      suggestedTargetDate: suggestedDate,
      message: hasRealWindow
        ? `当前剩余任务约 ${remainingMinutes} 分钟，超出可用学习容量 ${overloadMinutes} 分钟（建议顺延截止日至 ${suggestedDate} 或切至冲刺节奏）。`
        : `目标截止日 ${params.targetDate} 前已无可用学习日（剩余约 ${remainingMinutes} 分钟），建议顺延至 ${suggestedDate}。`,
    };
  }

  return {
    assignments,
    capacityWarning,
    availableDates,
    remainingMinutes,
    availableMinutes,
  };
}

export interface RebalancePlanParams {
  tasks: readonly StudyPlanTask[];
  todayDate: string;
  targetDate: string;
  dailyMinutes: number;
  paceMode: StudyPlanPaceMode;
  restWeekdays: readonly number[];
  restDates: readonly string[];
  fsrsDueCount: number;
  fsrsOverdueCount: number;
  extendToFit?: boolean;
}

export interface RebalancePlanResult {
  assignments: ScheduledTaskAssignment[];
  effectiveTargetDate: string;
  capacityWarning: PlanCapacityWarning | null;
  rolloverCountDelta: number;
  changedCount: number;
  adjustmentNote: string;
}

const PACE_LABEL: Record<StudyPlanPaceMode, string> = {
  light: "减负",
  normal: "正常",
  sprint: "冲刺",
};

/**
 * 执行动态重排（ADR-028）：
 * 1. 自动识别 `scheduledDate < todayDate` 的未完成任务，递增 `rolloverCount` 并解除旧锁；
 * 2. 若今日在 `restDates` / `restWeekdays` 内，从明天起排布；
 * 3. 联动 FSRS-6 到期负荷压缩今日新学配额；
 * 4. 若 `extendToFit = true` 且存在容量预警，自动延长 `effectiveTargetDate` 并重新均摊。
 */
export function rebalancePlanSchedule(params: RebalancePlanParams): RebalancePlanResult {
  const fsrsLoad = computeFsrsLoad({
    dailyMinutes: params.dailyMinutes,
    paceMode: params.paceMode,
    dueCount: params.fsrsDueCount,
    overdueCount: params.fsrsOverdueCount,
  });

  const activeTasks = params.tasks.filter(
    (task) => task.status === "pending" || task.status === "in_progress",
  );

  let rolloverTaskCount = 0;
  const prepared: SchedulableTaskInput[] = activeTasks.map((task) => {
    const isOverdue = diffCalendarDays(task.scheduledDate, params.todayDate) > 0;
    const isScheduledOnRestDay = isRestDay(
      task.scheduledDate,
      params.restWeekdays,
      params.restDates,
    );
    if (isOverdue) {
      rolloverTaskCount += 1;
      return {
        id: task.id,
        estimatedMinutes: task.estimatedMinutes,
        ordinal: task.ordinal,
        priority: task.priority + 1,
        scheduledDate: params.todayDate,
        manualPinned: false,
        rolloverCount: task.rolloverCount + 1,
      };
    }
    if (isScheduledOnRestDay) {
      return {
        id: task.id,
        estimatedMinutes: task.estimatedMinutes,
        ordinal: task.ordinal,
        priority: task.priority,
        scheduledDate: task.scheduledDate,
        manualPinned: false,
        rolloverCount: task.rolloverCount,
      };
    }
    return {
      id: task.id,
      estimatedMinutes: task.estimatedMinutes,
      ordinal: task.ordinal,
      priority: task.priority,
      scheduledDate: task.scheduledDate,
      manualPinned: task.manualPinned,
      rolloverCount: task.rolloverCount,
    };
  });

  const startDate = findNextStudyDate(
    params.todayDate,
    params.restWeekdays,
    params.restDates,
  );
  let effectiveTargetDate = params.targetDate;

  let schedule = scheduleTasksAcrossDates({
    tasks: prepared,
    startDate,
    targetDate: effectiveTargetDate,
    dailyMinutes: params.dailyMinutes,
    paceMode: params.paceMode,
    restWeekdays: params.restWeekdays,
    restDates: params.restDates,
    todayDate: params.todayDate,
    todayFsrsReserveMinutes: fsrsLoad.reservedMinutes,
  });

  if (params.extendToFit && schedule.capacityWarning) {
    effectiveTargetDate = schedule.capacityWarning.suggestedTargetDate;
    schedule = scheduleTasksAcrossDates({
      tasks: prepared,
      startDate,
      targetDate: effectiveTargetDate,
      dailyMinutes: params.dailyMinutes,
      paceMode: params.paceMode,
      restWeekdays: params.restWeekdays,
      restDates: params.restDates,
      todayDate: params.todayDate,
      todayFsrsReserveMinutes: fsrsLoad.reservedMinutes,
    });
  }

  const originalById = new Map(activeTasks.map((t) => [t.id, t]));
  let changedCount = 0;
  for (const assignment of schedule.assignments) {
    const original = originalById.get(assignment.id);
    if (!original) continue;
    if (
      original.scheduledDate !== assignment.scheduledDate ||
      original.manualPinned !== assignment.manualPinned ||
      original.rolloverCount !== assignment.rolloverCount ||
      original.priority !== assignment.priority
    ) {
      changedCount += 1;
    }
  }

  const noteParts: string[] = [];
  if (rolloverTaskCount > 0) {
    noteParts.push(`已将 ${rolloverTaskCount} 项逾期任务顺延重排`);
  }
  if (isRestDay(params.todayDate, params.restWeekdays, params.restDates)) {
    noteParts.push(`今日设为休息日，任务自 ${startDate} 起排布`);
  }
  if (fsrsLoad.reservedMinutes > 0) {
    noteParts.push(
      `今日 FSRS 到期 ${fsrsLoad.dueCount} 项，已预留 ${fsrsLoad.reservedMinutes} 分钟复习（新学预算 ${fsrsLoad.todayNewLearningBudget} 分钟）`,
    );
  }
  if (params.extendToFit && effectiveTargetDate !== params.targetDate) {
    noteParts.push(`已自动将截止日延长至 ${effectiveTargetDate}`);
  }
  if (noteParts.length === 0) {
    noteParts.push(
      `已按「${PACE_LABEL[params.paceMode]}」节奏重新均摊（${effectiveTargetDate} 前）`,
    );
  }
  if (schedule.capacityWarning) {
    noteParts.push(`⚠️ 仍超出 ${schedule.capacityWarning.overloadMinutes} 分钟`);
  }

  return {
    assignments: schedule.assignments,
    effectiveTargetDate,
    capacityWarning: schedule.capacityWarning,
    rolloverCountDelta: rolloverTaskCount,
    changedCount,
    adjustmentNote: noteParts.join("；"),
  };
}
