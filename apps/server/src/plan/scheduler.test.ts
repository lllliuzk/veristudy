import { describe, expect, it } from "vitest";

import type { StudyPlanTask } from "@study-agent/shared";

import {
  addCalendarDays,
  diffCalendarDays,
  formatLocalDate,
  getCalendarWeekday,
  getLocalDayUtcRange,
} from "./date-utils.js";
import {
  collectAvailableStudyDates,
  computeEffectiveDailyBudget,
  computeFsrsLoad,
  rebalancePlanSchedule,
  scheduleTasksAcrossDates,
} from "./scheduler.js";

function makeTask(overrides: Partial<StudyPlanTask> & { id: string; ordinal: number }): StudyPlanTask {
  return {
    planId: "plan_1",
    courseId: "c1",
    phaseTitle: "阶段一",
    title: `任务 ${overrides.id}`,
    description: null,
    taskKind: "read_section",
    status: "pending",
    scheduledDate: "2026-12-28",
    originalDate: "2026-12-28",
    estimatedMinutes: 30,
    priority: 10,
    documentId: null,
    summaryNodeId: null,
    pageStart: null,
    pageEnd: null,
    conceptId: null,
    manualPinned: false,
    rolloverCount: 0,
    autoCompleted: false,
    completedAt: null,
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
    ...overrides,
  };
}

describe("plan date-utils（本地日历日安全计算，ADR-028）", () => {
  it("东八区凌晨 00:30 不发生 UTC 跨日错位", () => {
    // 2026-12-27 00:30:00 +08:00 === 2026-12-26T16:30:00.000Z
    const instant = new Date("2026-12-26T16:30:00.000Z");
    expect(formatLocalDate(instant, -480)).toBe("2026-12-27");
    expect(formatLocalDate(instant, 0)).toBe("2026-12-26");

    const range = getLocalDayUtcRange("2026-12-27", -480);
    expect(range).toEqual({
      startIso: "2026-12-26T16:00:00.000Z",
      endIso: "2026-12-27T16:00:00.000Z",
    });
  });

  it("日历日加减、差值与星期几计算跨月跨年准确", () => {
    expect(addCalendarDays("2026-12-30", 3)).toBe("2027-01-02");
    expect(diffCalendarDays("2026-12-27", "2027-01-03")).toBe(7);
    expect(getCalendarWeekday("2026-12-27")).toBe(0); // Sunday
    expect(getCalendarWeekday("2026-12-28")).toBe(1); // Monday
  });
});

describe("plan scheduler（节奏/休息日/FSRS预留/均匀分摊/逾期顺延）", () => {
  it("light / normal / sprint 容量缩放准确", () => {
    expect(computeEffectiveDailyBudget(60, "light")).toBe(36);
    expect(computeEffectiveDailyBudget(60, "normal")).toBe(60);
    expect(computeEffectiveDailyBudget(60, "sprint")).toBe(84);
    expect(computeEffectiveDailyBudget(20, "light")).toBe(15);
  });

  it("FSRS 到期/逾期较多时自动预留复习时长（上限 55%）并压缩今日新学配额", () => {
    const lowLoad = computeFsrsLoad({
      dailyMinutes: 60,
      paceMode: "normal",
      dueCount: 2,
      overdueCount: 0,
    });
    expect(lowLoad).toEqual({
      dueCount: 2,
      overdueCount: 0,
      reservedMinutes: 10,
      effectiveDailyBudget: 60,
      todayNewLearningBudget: 50,
    });

    const highLoad = computeFsrsLoad({
      dailyMinutes: 60,
      paceMode: "normal",
      dueCount: 8,
      overdueCount: 5,
    });
    // raw = 5*10 + 3*5 = 65 → capped at floor(60 * 0.55) = 33
    expect(highLoad.reservedMinutes).toBe(33);
    expect(highLoad.todayNewLearningBudget).toBe(27);
  });

  it("跳过每周休息日与指定休息日，并按剩余天数均匀分摊任务", () => {
    // 2026-12-27 (Sun) ~ 2026-12-30 (Wed), rest Sunday & 2026-12-29
    const dates = collectAvailableStudyDates(
      "2026-12-27",
      "2026-12-30",
      [0],
      ["2026-12-29"],
    );
    expect(dates).toEqual(["2026-12-28", "2026-12-30"]);

    const tasks = [
      makeTask({ id: "t1", ordinal: 0, estimatedMinutes: 30 }),
      makeTask({ id: "t2", ordinal: 1, estimatedMinutes: 30 }),
    ];
    const result = scheduleTasksAcrossDates({
      tasks,
      startDate: "2026-12-27",
      targetDate: "2026-12-30",
      dailyMinutes: 90,
      paceMode: "normal",
      restWeekdays: [0],
      restDates: ["2026-12-29"],
      todayDate: "2026-12-27",
      todayFsrsReserveMinutes: 0,
    });
    expect(result.capacityWarning).toBeNull();
    expect(result.assignments.map((a) => a.scheduledDate)).toEqual([
      "2026-12-28",
      "2026-12-30",
    ]);
  });

  it("逾期任务自动顺延递增 rolloverCount 并解锁旧锁，未来 manualPinned 任务原地保留", () => {
    const tasks = [
      makeTask({
        id: "overdue",
        ordinal: 0,
        scheduledDate: "2026-12-25",
        manualPinned: true,
        rolloverCount: 1,
        estimatedMinutes: 25,
      }),
      makeTask({
        id: "pinned_future",
        ordinal: 1,
        scheduledDate: "2026-12-30",
        manualPinned: true,
        estimatedMinutes: 30,
      }),
    ];

    const res = rebalancePlanSchedule({
      tasks,
      todayDate: "2026-12-27",
      targetDate: "2026-12-31",
      dailyMinutes: 60,
      paceMode: "normal",
      restWeekdays: [],
      restDates: [],
      fsrsDueCount: 2,
      fsrsOverdueCount: 2,
    });

    const overdueOut = res.assignments.find((a) => a.id === "overdue")!;
    const pinnedOut = res.assignments.find((a) => a.id === "pinned_future")!;

    expect(res.rolloverCountDelta).toBe(1);
    expect(overdueOut.scheduledDate).toBe("2026-12-27");
    expect(overdueOut.rolloverCount).toBe(2);
    expect(overdueOut.manualPinned).toBe(false);
    expect(pinnedOut.scheduledDate).toBe("2026-12-30");
    expect(pinnedOut.manualPinned).toBe(true);
    expect(res.adjustmentNote).toContain("顺延");
    expect(res.adjustmentNote).toContain("FSRS 到期");
  });

  it("总任务超过剩余容量时不丢弃任务并给出 capacityWarning 与建议截止日", () => {
    const tasks = [
      makeTask({ id: "t1", ordinal: 0, estimatedMinutes: 60 }),
      makeTask({ id: "t2", ordinal: 1, estimatedMinutes: 60 }),
      makeTask({ id: "t3", ordinal: 2, estimatedMinutes: 60 }),
    ];

    const res = rebalancePlanSchedule({
      tasks,
      todayDate: "2026-12-27",
      targetDate: "2026-12-28",
      dailyMinutes: 60,
      paceMode: "normal",
      restWeekdays: [],
      restDates: [],
      fsrsDueCount: 0,
      fsrsOverdueCount: 0,
    });

    expect(res.assignments).toHaveLength(3);
    expect(res.capacityWarning).not.toBeNull();
    expect(res.capacityWarning?.overloadMinutes).toBe(60);
    expect(res.capacityWarning?.suggestedTargetDate).toBe("2026-12-29");

    // 开启 extendToFit 后自动延长目标日期消除预警
    const extended = rebalancePlanSchedule({
      tasks,
      todayDate: "2026-12-27",
      targetDate: "2026-12-28",
      dailyMinutes: 60,
      paceMode: "normal",
      restWeekdays: [],
      restDates: [],
      fsrsDueCount: 0,
      fsrsOverdueCount: 0,
      extendToFit: true,
    });
    expect(extended.effectiveTargetDate).toBe("2026-12-29");
    expect(extended.capacityWarning).toBeNull();
  });
});
