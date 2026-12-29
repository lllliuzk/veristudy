import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type {
  StudyPlanDetailResponse,
  StudyPlanTask,
  TodayOverviewResponse,
} from "@study-agent/shared";

import { matchGlobalShortcut } from "../layout";
import {
  formatPaceModeLabel,
  formatTaskKindLabel,
  groupPlanTasksByDate,
  ReviewPanel,
  shiftCalendarDate,
} from "./ReviewPanel";
import { TodayOverviewModal } from "./TodayOverviewModal";

const sampleTaskToday: StudyPlanTask = {
  id: "pt_1",
  planId: "plan_1",
  courseId: "course_os",
  phaseTitle: "阶段一 · 精读",
  title: "精读第 8 章超级块",
  description: "重点看写时复制与元数据更新",
  taskKind: "read_section",
  status: "pending",
  scheduledDate: "2026-12-27",
  originalDate: "2026-12-26",
  estimatedMinutes: 30,
  priority: 10,
  ordinal: 0,
  documentId: "doc_os_8",
  documentTitle: "08_文件系统.pdf",
  summaryNodeId: "sum_1",
  pageStart: 1,
  pageEnd: 10,
  conceptId: null,
  conceptTitle: null,
  manualPinned: false,
  rolloverCount: 1,
  autoCompleted: false,
  completedAt: null,
  createdAt: "2026-12-26T00:00:00.000Z",
  updatedAt: "2026-12-27T00:00:00.000Z",
};

const sampleTaskTomorrow: StudyPlanTask = {
  ...sampleTaskToday,
  id: "pt_2",
  title: "教练抽查：写时复制",
  taskKind: "review_concept",
  scheduledDate: "2026-12-28",
  originalDate: "2026-12-28",
  estimatedMinutes: 20,
  ordinal: 1,
  documentId: "doc_os_8",
  summaryNodeId: null,
  pageStart: null,
  pageEnd: null,
  conceptId: "con_1",
  conceptTitle: "写时复制",
  manualPinned: true,
  rolloverCount: 0,
};

const samplePlanDetail: StudyPlanDetailResponse = {
  courseId: "course_os",
  date: "2026-12-27",
  plan: {
    id: "plan_1",
    courseId: "course_os",
    title: "OS 期末冲刺",
    goal: "两周吃透文件系统与内存管理",
    startDate: "2026-12-26",
    targetDate: "2027-01-10",
    dailyMinutes: 60,
    paceMode: "normal",
    restWeekdays: [0],
    restDates: [],
    status: "active",
    generationMode: "ai",
    aiRationale: "先精读主干章节再强化抽查",
    lastRebalancedDate: "2026-12-27",
    lastAdjustmentNote: "已将 1 项逾期任务顺延重排",
    createdAt: "2026-12-26T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
  },
  tasks: [sampleTaskToday, sampleTaskTomorrow],
  stats: {
    totalTasks: 2,
    completedTasks: 0,
    pendingTasks: 2,
    inProgressTasks: 0,
    skippedTasks: 0,
    todayTasksTotal: 1,
    todayTasksDone: 0,
    daysRemaining: 14,
    completionRate: 0,
    isRestDayToday: false,
  },
  fsrsLoad: {
    dueCount: 3,
    overdueCount: 1,
    reservedMinutes: 20,
    effectiveDailyBudget: 60,
    todayNewLearningBudget: 40,
  },
  capacityWarning: {
    overloadMinutes: 15,
    remainingMinutes: 50,
    availableMinutes: 35,
    suggestedTargetDate: "2027-01-11",
    message: "剩余任务超出可用容量 15 分钟。",
  },
  rebalanced: true,
  rebalanceNote: "已将 1 项逾期任务顺延重排",
};

const sampleOverview: TodayOverviewResponse = {
  date: "2026-12-27",
  generatedAt: "2026-12-27T03:00:00.000Z",
  summary: {
    plannedTasksTotal: 1,
    plannedTasksDone: 0,
    plannedMinutesTotal: 30,
    plannedMinutesDone: 0,
    dueReviewsCount: 3,
    overdueReviewsCount: 1,
    studiedEventsCount: 1,
    verifiedPassCount: 1,
    hintedPassCount: 0,
    exposureCount: 0,
    activeSessionsCount: 1,
    studiedDocumentsCount: 1,
  },
  courses: [
    {
      courseId: "course_os",
      courseName: "操作系统",
      domain: "course",
      plan: {
        id: "plan_1",
        title: "OS 期末冲刺",
        goal: "两周吃透文件系统",
        targetDate: "2027-01-10",
        daysRemaining: 14,
        paceMode: "normal",
        dailyMinutes: 60,
        totalTasks: 2,
        completedTasks: 0,
        isRestDayToday: false,
        lastAdjustmentNote: null,
        capacityWarning: null,
      },
      todayTasks: [sampleTaskToday],
      dueReviews: [],
      dueReviewCount: 3,
      overdueReviewCount: 1,
      fsrsLoad: {
        dueCount: 3,
        overdueCount: 1,
        reservedMinutes: 20,
        effectiveDailyBudget: 60,
        todayNewLearningBudget: 40,
      },
      todayActivity: {
        events: [
          {
            event: {
              id: "ev_today_1",
              courseId: "course_os",
              conceptId: "con_1",
              evidenceTier: "verified_pass",
              sourceKind: "coach_turn",
              fsrsRating: 3,
              sessionId: "s_1",
              messageId: "m_1",
              usedEscapeHatch: false,
              prevStability: 0,
              nextStability: 2.2,
              prevDifficulty: 5,
              nextDifficulty: 5,
              note: "无提示独立通关",
              createdAt: "2026-12-27T02:15:00.000Z",
            },
            conceptTitle: "写时复制",
          },
        ],
        sessions: [
          {
            sessionId: "s_1",
            courseId: "course_os",
            title: "文件系统复习",
            todayMessageCount: 6,
            lastMessageAt: "2026-12-27T02:30:00.000Z",
          },
        ],
        studiedDocuments: [
          {
            documentId: "doc_os_8",
            documentTitle: "08_文件系统.pdf",
            pages: [1, 2, 5],
          },
        ],
      },
    },
  ],
};

describe("学习计划与今日视图前端渲染及辅助函数（ADR-028）", () => {
  it("纯函数：节奏标签、任务类型、按日期分组、日期加减与 Ctrl+J 快捷键", () => {
    expect(formatPaceModeLabel("light")).toBe("减负");
    expect(formatPaceModeLabel("normal")).toBe("正常");
    expect(formatPaceModeLabel("sprint")).toBe("冲刺");
    expect(formatTaskKindLabel("read_section")).toBe("精读");
    expect(formatTaskKindLabel("review_concept")).toBe("抽查");
    expect(shiftCalendarDate("2026-12-31", 1)).toBe("2027-01-01");

    const grouped = groupPlanTasksByDate([sampleTaskTomorrow, sampleTaskToday]);
    expect(grouped.map((g) => g.date)).toEqual(["2026-12-27", "2026-12-28"]);

    expect(
      matchGlobalShortcut({ key: "j", ctrlKey: true, metaKey: false }),
    ).toBe("open-today");
    expect(
      matchGlobalShortcut({ key: "J", ctrlKey: false, metaKey: true }),
    ).toBe("open-today");
  });

  it("ReviewPanel 渲染「今日 / 计划 / 概念」三子视图并展示顺延微标与 FSRS 预留提示", () => {
    const todayHtml = renderToStaticMarkup(
      createElement(ReviewPanel, {
        courseId: "course_os",
        courseName: "操作系统",
        initialSubView: "today",
        initialPlanDetail: samplePlanDetail,
        initialTodayActivity: sampleOverview.courses[0]!.todayActivity,
      }),
    );
    expect(todayHtml).toContain("今日计划任务");
    expect(todayHtml).toContain("精读第 8 章超级块");
    expect(todayHtml).toContain("顺延 1");
    expect(todayHtml).toContain("已为 FSRS 到期（3 项）预留 20 分钟复习");
    expect(todayHtml).toContain("今日已学复盘");
    expect(todayHtml).toContain("文件系统复习");
    expect(todayHtml).toContain("延长截止日");

    const planHtml = renderToStaticMarkup(
      createElement(ReviewPanel, {
        courseId: "course_os",
        courseName: "操作系统",
        initialSubView: "plan",
        initialPlanDetail: samplePlanDetail,
      }),
    );
    expect(planHtml).toContain("OS 期末冲刺");
    expect(planHtml).toContain("AI 规划");
    expect(planHtml).toContain("2026-12-27（今天）");
    expect(planHtml).toContain("已锁日");
    expect(planHtml).toContain("重建计划");

    const emptyPlanHtml = renderToStaticMarkup(
      createElement(ReviewPanel, {
        courseId: "course_os",
        courseName: "操作系统",
        initialSubView: "plan",
        initialPlanDetail: {
          ...samplePlanDetail,
          plan: null,
          tasks: [],
          stats: null,
          capacityWarning: null,
        },
      }),
    );
    expect(emptyPlanHtml).toContain("创建课程学习计划");
    expect(emptyPlanHtml).toContain("使用 AI 智能拆解分阶段计划");
  });

  it("TodayOverviewModal 渲染跨课程今日待办与今日已学双视图", () => {
    const todoHtml = renderToStaticMarkup(
      createElement(TodayOverviewModal, {
        open: true,
        onClose: () => undefined,
        initialOverview: sampleOverview,
        initialTab: "todo",
      }),
    );
    expect(todoHtml).toContain("今日学习总览");
    expect(todoHtml).toContain("操作系统");
    expect(todoHtml).toContain("精读第 8 章超级块");
    expect(todoHtml).toContain("今日休");
    expect(todoHtml).toContain("0/1");

    const activityHtml = renderToStaticMarkup(
      createElement(TodayOverviewModal, {
        open: true,
        onClose: () => undefined,
        initialOverview: sampleOverview,
        initialTab: "activity",
      }),
    );
    expect(activityHtml).toContain("掌握度与抽查记录");
    expect(activityHtml).toContain("写时复制");
    expect(activityHtml).toContain("独立验证通关");
    expect(activityHtml).toContain("文件系统复习");
    expect(activityHtml).toContain("《08_文件系统.pdf》");
    expect(activityHtml).toContain("p.1,2,5");
  });
});
