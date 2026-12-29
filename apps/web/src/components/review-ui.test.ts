import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type {
  Concept,
  DueReviewItem,
  DueReviewQueueResponse,
  MasteryEvent,
  MasteryUpdateEventData,
} from "@study-agent/shared";

import {
  buildConceptCoachPrompt,
  DUE_REASON_LABEL,
  EVIDENCE_TIER_META,
  formatConceptSourceLabel,
  formatDueStatus,
  formatMasteryUpdateBadge,
  formatRetrievability,
  formatStabilityDelta,
  groupDueReviewItems,
  MASTERY_EVENT_SOURCE_LABEL,
  MASTERY_LEVEL_META,
  normalizeConceptEvents,
  ReviewPanel,
  sortDueReviewItems,
} from "./ReviewPanel";
import { SourcesPanel } from "./SourcesPanel";

function makeConcept(overrides: Partial<Concept> = {}): Concept {
  return {
    id: "concept_1",
    courseId: "course_os",
    slug: "deadlock-four-conditions",
    title: "死锁四个必要条件",
    description: "互斥、持有并等待、不可剥夺、循环等待",
    documentId: "doc_os_1",
    sourceSummaryId: null,
    chunkIds: ["ch_1"],
    prerequisites: [],
    masteryLevel: "developing",
    fsrs: {
      state: 2,
      due: "2026-12-12T00:00:00.000Z",
      stability: 3.2,
      difficulty: 5.1,
      elapsedDays: 2,
      scheduledDays: 4,
      learningSteps: 0,
      reps: 2,
      lapses: 0,
      lastReview: "2026-12-10T00:00:00.000Z",
    },
    retrievability: 0.72,
    lastEvidenceTier: "hinted_pass",
    lastEvidenceAt: "2026-12-10T00:00:00.000Z",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
    ...overrides,
  };
}

describe("ReviewPanel 纯函数辅助与格式化（P1-4.4 / ADR-022）", () => {
  it("五档掌握等级与四级证据标签、样式类映射完整准确", () => {
    expect(Object.keys(MASTERY_LEVEL_META)).toEqual([
      "unseen",
      "exposed",
      "claimed",
      "developing",
      "mastered",
    ]);
    expect(MASTERY_LEVEL_META.unseen.label).toBe("未接触");
    expect(MASTERY_LEVEL_META.exposed.label).toBe("仅接触");
    expect(MASTERY_LEVEL_META.claimed.label).toBe("自评已懂");
    expect(MASTERY_LEVEL_META.developing.label).toBe("巩固中");
    expect(MASTERY_LEVEL_META.mastered.label).toBe("已掌握");
    expect(MASTERY_LEVEL_META.mastered.badgeClass).toBe("mastery-badge-mastered");

    expect(Object.keys(EVIDENCE_TIER_META)).toEqual([
      "exposure",
      "self_claim",
      "hinted_pass",
      "verified_pass",
    ]);
    expect(EVIDENCE_TIER_META.verified_pass).toEqual({
      label: "独立验证通关",
      badgeClass: "evidence-tier-verified_pass",
    });
    expect(MASTERY_EVENT_SOURCE_LABEL.coach_turn).toBe("教练抽查");
    expect(DUE_REASON_LABEL.overdue).toBe("已到期");
  });

  it("formatRetrievability 正确处理未排期占位与高/中/低可提取性色阶", () => {
    expect(formatRetrievability(null)).toEqual({
      percent: null,
      label: "待首次抽查",
      tone: "none",
    });
    expect(formatRetrievability(undefined)).toEqual({
      percent: null,
      label: "待首次抽查",
      tone: "none",
    });
    expect(formatRetrievability(0.424)).toEqual({
      percent: 42,
      label: "42%",
      tone: "low",
    });
    expect(formatRetrievability(0.75)).toEqual({
      percent: 75,
      label: "75%",
      tone: "mid",
    });
    expect(formatRetrievability(0.936)).toEqual({
      percent: 94,
      label: "94%",
      tone: "high",
    });
    expect(formatRetrievability(1.4)).toEqual({
      percent: 100,
      label: "100%",
      tone: "high",
    });
  });

  it("formatDueStatus 准确区分待排期、逾期小时/天数与未来复习时间", () => {
    const now = new Date("2026-12-13T12:00:00.000Z");

    expect(formatDueStatus(null, false, now)).toEqual({
      label: "待首次排期",
      overdue: false,
      tone: "unscheduled",
    });
    expect(formatDueStatus("2026-12-11T12:00:00.000Z", true, now)).toEqual({
      label: "已逾期 2 天",
      overdue: true,
      tone: "overdue",
    });
    expect(formatDueStatus("2026-12-13T07:00:00.000Z", true, now)).toEqual({
      label: "已逾期 5 小时",
      overdue: true,
      tone: "overdue",
    });
    expect(formatDueStatus("2026-12-13T11:45:00.000Z", true, now)).toEqual({
      label: "已到期 · 今日待复习",
      overdue: true,
      tone: "overdue",
    });
    expect(formatDueStatus("2026-12-13T18:00:00.000Z", false, now)).toEqual({
      label: "6 小时后复习",
      overdue: false,
      tone: "today",
    });
    expect(formatDueStatus("2026-12-17T12:00:00.000Z", false, now)).toEqual({
      label: "4 天后复习",
      overdue: false,
      tone: "upcoming",
    });
  });

  it("formatStabilityDelta 与 formatMasteryUpdateBadge 区分正常晋升与逃生阀降权", () => {
    expect(formatStabilityDelta(null, null)).toBeNull();
    expect(formatStabilityDelta(0, 3.24)).toBe("S: 0.0 → 3.2 天");
    expect(formatStabilityDelta(null, 1.5)).toBe("S: 1.5 天");

    const now = new Date("2026-12-13T12:00:00.000Z");
    const promoted: MasteryUpdateEventData = {
      conceptId: "c1",
      conceptTitle: "MVCC ReadView",
      evidenceTier: "verified_pass",
      masteryLevel: "mastered",
      previousMasteryLevel: "developing",
      fsrsDue: "2026-12-17T12:00:00.000Z",
      scheduledDays: 4,
      retrievability: 1,
      usedEscapeHatch: false,
    };
    expect(formatMasteryUpdateBadge(promoted, now)).toEqual({
      text: "巩固中 → 已掌握 · 下次复习 4 天后",
      tone: "promoted",
    });

    const escapedSameLevel: MasteryUpdateEventData = {
      conceptId: "c2",
      conceptTitle: "B+ 树分裂",
      evidenceTier: "exposure",
      masteryLevel: "exposed",
      previousMasteryLevel: "exposed",
      fsrsDue: "2026-12-13T12:00:00.000Z",
      scheduledDays: 0,
      retrievability: 0.5,
      usedEscapeHatch: true,
    };
    expect(formatMasteryUpdateBadge(escapedSameLevel, now)).toEqual({
      text: "已记录逃生阀 · 今日重练",
      tone: "escape",
    });

    const escapedDowngraded: MasteryUpdateEventData = {
      ...escapedSameLevel,
      masteryLevel: "developing",
      previousMasteryLevel: "mastered",
    };
    expect(formatMasteryUpdateBadge(escapedDowngraded, now)).toEqual({
      text: "已记录逃生阀（已掌握 → 巩固中） · 今日重练",
      tone: "escape",
    });
  });

  it("sortDueReviewItems / groupDueReviewItems 与 normalizeConceptEvents 确定性排序", () => {
    const items: DueReviewItem[] = [
      {
        concept: makeConcept({ id: "c_new", title: "页表多级索引", masteryLevel: "unseen" }),
        reason: "new",
        overdue: false,
        retrievability: null,
        dueAt: null,
      },
      {
        concept: makeConcept({ id: "c_over_hi", title: "信号量与管程" }),
        reason: "overdue",
        overdue: true,
        retrievability: 0.68,
        dueAt: "2026-12-12T00:00:00.000Z",
      },
      {
        concept: makeConcept({ id: "c_weak", title: "银行家算法", masteryLevel: "claimed" }),
        reason: "weak",
        overdue: false,
        retrievability: null,
        dueAt: null,
      },
      {
        concept: makeConcept({ id: "c_over_lo", title: "死锁四个必要条件" }),
        reason: "overdue",
        overdue: true,
        retrievability: 0.35,
        dueAt: "2026-12-10T00:00:00.000Z",
      },
    ];

    const sorted = sortDueReviewItems(items);
    expect(sorted.map((item) => item.concept.id)).toEqual([
      "c_over_lo",
      "c_over_hi",
      "c_weak",
      "c_new",
    ]);

    const groups = groupDueReviewItems(items);
    expect(groups.map((g) => [g.reason, g.items.length])).toEqual([
      ["overdue", 2],
      ["weak", 1],
      ["new", 1],
    ]);

    const events: MasteryEvent[] = [
      {
        id: "ev_old",
        courseId: "course_os",
        conceptId: "concept_1",
        evidenceTier: "exposure",
        sourceKind: "chat_explain",
        fsrsRating: null,
        sessionId: "s1",
        messageId: "m1",
        usedEscapeHatch: false,
        prevStability: 0,
        nextStability: 0,
        prevDifficulty: 0,
        nextDifficulty: 0,
        note: "查阅课件命中",
        createdAt: "2026-12-08T10:00:00.000Z",
      },
      {
        id: "ev_new",
        courseId: "course_os",
        conceptId: "concept_1",
        evidenceTier: "verified_pass",
        sourceKind: "coach_turn",
        fsrsRating: 3,
        sessionId: "s1",
        messageId: "m2",
        usedEscapeHatch: false,
        prevStability: 0,
        nextStability: 3.2,
        prevDifficulty: 5,
        nextDifficulty: 4.8,
        note: "无提示独立通关",
        createdAt: "2026-12-10T10:00:00.000Z",
      },
    ];

    const ordered = normalizeConceptEvents(events);
    expect(ordered.map((ev) => ev.id)).toEqual(["ev_new", "ev_old"]);
    // 不原地修改输入数组
    expect(events[0]?.id).toBe("ev_old");
    expect(buildConceptCoachPrompt(" MVCC 可见性 ")).toBe(
      "请以教练模式抽查我对「MVCC 可见性」的掌握情况。",
    );
  });
});

describe("ReviewPanel 与四标签 SourcesPanel 渲染（P1-4.4）", () => {
  const overdueConcept = makeConcept({
    id: "c_overdue",
    title: "死锁四个必要条件",
    masteryLevel: "developing",
    retrievability: 0.52,
  });
  const claimedConcept = makeConcept({
    id: "c_claimed",
    title: "虚拟内存缺页中断",
    masteryLevel: "claimed",
    retrievability: null,
    fsrs: {
      state: 0,
      due: null,
      stability: 0,
      difficulty: 0,
      elapsedDays: 0,
      scheduledDays: 0,
      learningSteps: 0,
      reps: 0,
      lapses: 0,
      lastReview: null,
    },
  });

  const sampleQueue: DueReviewQueueResponse = {
    courseId: "course_os",
    generatedAt: "2026-12-13T12:00:00.000Z",
    stats: {
      totalConcepts: 5,
      dueCount: 2,
      overdueCount: 1,
      masteredCount: 1,
      developingCount: 2,
      unseenCount: 1,
    },
    items: [
      {
        concept: overdueConcept,
        reason: "overdue",
        overdue: true,
        retrievability: 0.52,
        dueAt: "2026-12-11T12:00:00.000Z",
      },
      {
        concept: claimedConcept,
        reason: "weak",
        overdue: false,
        retrievability: null,
        dueAt: null,
      },
    ],
  };

  const sampleEvents: MasteryEvent[] = [
    {
      id: "ev_1",
      courseId: "course_os",
      conceptId: "c_overdue",
      evidenceTier: "exposure",
      sourceKind: "coach_turn",
      fsrsRating: 1,
      sessionId: "s1",
      messageId: "m1",
      usedEscapeHatch: true,
      prevStability: 3.2,
      nextStability: 0.4,
      prevDifficulty: 5,
      nextDifficulty: 6.4,
      note: "触发直接看解析",
      createdAt: "2026-12-11T09:00:00.000Z",
    },
    {
      id: "ev_2",
      courseId: "course_os",
      conceptId: "c_overdue",
      evidenceTier: "verified_pass",
      sourceKind: "coach_turn",
      fsrsRating: 3,
      sessionId: "s1",
      messageId: "m2",
      usedEscapeHatch: false,
      prevStability: 0,
      nextStability: 3.2,
      prevDifficulty: 5,
      nextDifficulty: 5,
      note: "独立通关",
      createdAt: "2026-12-10T09:00:00.000Z",
    },
  ];

  it("渲染顶部统计、操作按钮、待复习卡片、R% 进度条与展开后的四级证据时间线", () => {
    const html = renderToStaticMarkup(
      createElement(ReviewPanel, {
        courseId: "course_os",
        courseName: "操作系统",
        activeConceptId: "c_overdue",
        onStartCoachReview: () => undefined,
        initialQueue: sampleQueue,
        initialConcepts: [overdueConcept, claimedConcept],
        initialExpandedConceptId: "c_overdue",
        initialEventsByConcept: { c_overdue: sampleEvents },
      }),
    );

    expect(html).toContain("今日待复习");
    expect(html).toContain("已掌握");
    expect(html).toContain("总概念");
    expect(html).toContain("从资料抽取概念");
    expect(html).toContain("+ 手动添加概念");
    expect(html).toContain("死锁四个必要条件");
    expect(html).toContain("抽查中");
    expect(html).toContain("巩固中");
    expect(html).toContain("自评已懂");
    expect(html).toContain("52%");
    expect(html).toContain("待首次抽查");
    expect(html).toContain("教练抽查");
    expect(html).toContain("忘了（提前复习）");
    expect(html).toContain("仅作低置信自评，需教练独立答对才晋升已掌握");
    // 证据时间线展开区
    expect(html).toContain("接触 / 揭晓");
    expect(html).toContain("独立验证通关");
    expect(html).toContain("逃生阀");
    expect(html).toContain("S: 3.2 → 0.4 天");
    expect(html).toContain("S: 0.0 → 3.2 天");
  });

  it("全部概念视图提供删除操作，未选课程时渲染清晰空状态", () => {
    const allHtml = renderToStaticMarkup(
      createElement(ReviewPanel, {
        courseId: "course_os",
        initialQueue: sampleQueue,
        initialConcepts: [overdueConcept, claimedConcept],
        initialSubView: "concepts",
      }),
    );
    expect(allHtml).toContain("虚拟内存缺页中断");
    expect(allHtml).toContain(">删除<");

    const emptyHtml = renderToStaticMarkup(
      createElement(ReviewPanel, {
        courseId: null,
      }),
    );
    expect(emptyHtml).toContain("请先在左侧选择一门课程");
  });

  it("SourcesPanel 右侧面板扩展为四标签「检索依据 / 原文预览 / 笔记工作区 / 复习与掌握」", () => {
    const html = renderToStaticMarkup(
      createElement(SourcesPanel, {
        sources: [],
        active: false,
        activeTab: "review",
        courseId: "course_os",
        courseName: "操作系统",
        dueReviewCount: 3,
      }),
    );

    expect(html).toContain("检索依据");
    expect(html).toContain("原文预览");
    expect(html).toContain("笔记工作区");
    expect(html).toContain("复习与掌握");
    expect(html).toContain('aria-label="复习与掌握"');
    expect(html).toContain(">3<");
  });

  it("P1.5 Stage 2（I-39 / ADR-025）：概念卡片格式化并渲染可点击的《课件名》p.X 原文跳页入口", () => {
    expect(
      formatConceptSourceLabel({
        documentTitle: "08_文件系统.pdf",
        pageStart: 12,
        pageEnd: 14,
      }),
    ).toBe("《08_文件系统.pdf》p.12–14");
    expect(
      formatConceptSourceLabel({
        documentTitle: "08_文件系统.pdf",
        pageStart: 5,
        pageEnd: 5,
      }),
    ).toBe("《08_文件系统.pdf》p.5");
    expect(
      formatConceptSourceLabel({ documentTitle: null, pageStart: null, pageEnd: null }),
    ).toBeNull();

    const enrichedConcept = makeConcept({
      id: "c_with_page",
      title: "写时复制崩溃一致性",
      documentId: "doc_os_8",
      documentTitle: "08_文件系统.pdf",
      pageStart: 12,
      pageEnd: 14,
    });
    const html = renderToStaticMarkup(
      createElement(ReviewPanel, {
        courseId: "course_os",
        onOpenConceptSource: () => undefined,
        initialQueue: {
          ...sampleQueue,
          items: [
            {
              concept: enrichedConcept,
              reason: "overdue",
              overdue: true,
              retrievability: 0.5,
              dueAt: "2026-12-11T12:00:00.000Z",
            },
          ],
        },
        initialConcepts: [enrichedConcept],
      }),
    );
    expect(html).toContain("review-card-source-btn");
    expect(html).toContain("《08_文件系统.pdf》p.12–14");
    expect(html).toContain("跳回原课件预览 《08_文件系统.pdf》p.12–14");
  });
});
