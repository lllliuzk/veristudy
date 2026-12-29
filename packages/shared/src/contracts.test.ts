import { describe, expect, it } from "vitest";

import {
  coachContextInputSchema,
  coachStateSchema,
  coachTurnMetaSchema,
  conceptSchema,
  contextBundleSchema,
  contextInputSchema,
  courseDomainPack,
  dueReviewItemSchema,
  dueReviewQueueResponseSchema,
  evalOptionsSchema,
  evalQueryResultSchema,
  evalQuerySchema,
  evalReportSchema,
  evalSummarySchema,
  fsrsCardStateSchema,
  getDomainPack,
  inboxStatusSchema,
  learnerSnapshotItemSchema,
  learnerSnapshotSchema,
  masteryEventSchema,
  masteryUpdateEventDataSchema,
  noteFileResponseSchema,
  noteMountSchema,
  noteProposalSchema,
  noteSnapshotSchema,
  noteSyncRequestSchema,
  noteSyncResponseSchema,
  noteTreeNodeSchema,
  procedureSchema,
  procedureScopeSchema,
  runStateSchema,
  runStatusSchema,
  sessionCognitiveSummarySchema,
} from "./index.js";

const citation = {
  chunkId: "ch_1",
  documentId: "doc_1",
  courseId: "course_1",
  documentTitle: "第一讲讲义",
  pageStart: 1,
  pageEnd: 2,
  quote: "机器学习的定义",
};

const hit = {
  chunkId: "ch_1",
  documentId: "doc_1",
  courseId: "course_1",
  documentTitle: "第一讲讲义",
  pageStart: 1,
  pageEnd: 2,
  text: "机器学习是……",
  score: 0.75,
  matchedBy: "bm25",
};

const procedure = {
  id: "teaching.default",
  version: 1,
  scope: "course",
  trigger: "用户要求讲解",
  steps: ["检索课件", "带引用回答"],
  successCriteria: ["回答有引用"],
};

const learnerSnapshot = {
  courseId: "course_1",
  dueCount: 2,
  weakConcepts: [
    {
      conceptId: "con_1",
      title: "梯度下降收敛条件",
      masteryLevel: "developing" as const,
      retrievability: 0.62,
      due: true,
      lastNote: "步长过大易震荡",
    },
  ],
};

const sessionSummary = {
  sessionId: "sess_1",
  coveredUntilMessageId: "msg_12",
  coveredMessageCount: 12,
  currentGoal: "理解梯度下降与学习率选择",
  confirmedMastery: ["损失函数梯度方向"],
  exposedMisconceptions: ["混淆批量梯度下降与随机梯度下降方差"],
  openQuestions: ["如何选择自适应学习率？"],
  updatedAt: "2026-12-13T10:00:00.000Z",
};

const contextInput = {
  domainPack: courseDomainPack,
  courseId: "course_1",
  learnerSnapshot,
  sessionSummary,
  procedure,
  retrieved: [hit],
  toolResults: [{ tool: "course_search", ok: true }],
  history: [{ role: "user", content: "上一轮问题" }],
  userMessage: "请解释机器学习",
};

const contextBundle = {
  systemPrompt: "你是学习助手",
  messages: [{ role: "user", content: "请解释机器学习" }],
  sources: [citation],
  budget: { used: 120, limit: 4000 },
  warnings: [],
};

describe("ContextInput / ContextBundle", () => {
  it("接受最小输入与完整输入", () => {
    const minimal = {
      domainPack: courseDomainPack,
      retrieved: [],
      history: [],
      userMessage: "",
    };
    expect(contextInputSchema.safeParse(minimal).success).toBe(true);
    expect(contextInputSchema.safeParse(contextInput).success).toBe(true);
    expect(contextInputSchema.parse(contextInput)).toMatchObject({
      courseId: "course_1",
      retrieved: [hit],
      procedure,
    });
    expect(
      contextInputSchema.safeParse({
        ...contextInput,
        documents: [
          { documentId: "doc_1", title: "第一讲.pdf", pageCount: 20, kind: "pdf" },
          {
            documentId: "doc_t1",
            title: "第一讲实录.txt",
            pageCount: 1,
            kind: "transcript",
            linkedDocumentId: "doc_1",
          },
          {
            documentId: "doc_t2",
            title: "独立讲座.txt",
            pageCount: 1,
            kind: "transcript",
            linkedDocumentId: null,
          },
        ],
      }).success,
    ).toBe(true);
    expect(
      contextInputSchema.safeParse({
        ...contextInput,
        domainPack: courseDomainPack,
        mode: "coach",
        coachContext: {
          stage: "hint",
          revealCitations: false,
          stuckCount: 2,
          hintCount: 1,
          targetTopic: "B+ 树索引",
        },
      }).success,
    ).toBe(true);
    expect(
      contextInputSchema.safeParse({
        ...contextInput,
        mode: "coach",
        coachContext: {
          stage: "invalid_stage",
          revealCitations: false,
          stuckCount: 0,
          hintCount: 0,
        },
      }).success,
    ).toBe(false);
  });

  it("拒绝缺字段、空 courseId、非法历史角色与非法 procedure", () => {
    expect(contextInputSchema.safeParse({ ...contextInput, retrieved: undefined }).success).toBe(
      false,
    );
    expect(contextInputSchema.safeParse({ ...contextInput, history: undefined }).success).toBe(
      false,
    );
    expect(contextInputSchema.safeParse({ ...contextInput, courseId: "" }).success).toBe(false);
    expect(
      contextInputSchema.safeParse({
        ...contextInput,
        history: [{ role: "narrator", content: "x" }],
      }).success,
    ).toBe(false);
    expect(
      contextInputSchema.safeParse({
        ...contextInput,
        procedure: { ...procedure, steps: [] },
      }).success,
    ).toBe(false);
  });

  it("ContextBundle 校验预算边界与引用，拒绝非法值", () => {
    expect(contextBundleSchema.safeParse(contextBundle).success).toBe(true);
    expect(
      contextBundleSchema.safeParse({
        ...contextBundle,
        budget: { used: 0, limit: 1 },
      }).success,
    ).toBe(true);
    expect(
      contextBundleSchema.safeParse({
        ...contextBundle,
        budget: { used: -1, limit: 10 },
      }).success,
    ).toBe(false);
    expect(
      contextBundleSchema.safeParse({
        ...contextBundle,
        budget: { used: 1, limit: 0 },
      }).success,
    ).toBe(false);
    expect(contextBundleSchema.safeParse({ ...contextBundle, sources: undefined }).success).toBe(
      false,
    );
    expect(
      contextBundleSchema.safeParse({
        ...contextBundle,
        messages: [{ role: "robot", content: "x" }],
      }).success,
    ).toBe(false);
  });
});

describe("评测契约", () => {
  const query = {
    id: "q1",
    courseId: "course_1",
    query: "什么是机器学习",
    goldChunkIds: ["ch_1"],
    goldPages: [1],
    answerable: true,
  };

  const result = {
    id: "q1",
    query: "什么是机器学习",
    answerable: true,
    hitAt5: true,
    recallAt5: 1,
    reciprocalRank: 1,
    returnedChunkIds: ["ch_1"],
    citedChunkIds: ["ch_1"],
    refused: false,
    latencyMs: 12,
  };

  const summary = {
    hitAt5: 1,
    recallAt5: 1,
    mrr: 1,
    citationValidity: 1,
    refusalAccuracy: 1,
    avgLatencyMs: 12,
  };

  it("评测集单行接受合法输入，拒绝空 query / 非法页码", () => {
    expect(evalQuerySchema.safeParse(query).success).toBe(true);
    expect(evalQuerySchema.safeParse({ ...query, query: "" }).success).toBe(false);
    expect(evalQuerySchema.safeParse({ ...query, goldPages: [0] }).success).toBe(false);
    expect(evalQuerySchema.safeParse({ ...query, goldPages: undefined }).success).toBe(false);
    expect(evalQuerySchema.safeParse({ ...query, answerable: "yes" }).success).toBe(false);
  });

  it("支持多轮追问 history 与 outline 页覆盖率字段（Stage 1.6 / ADR-017 / ADR-018）", () => {
    const multiTurn = evalQuerySchema.safeParse({
      ...query,
      history: [
        { role: "user", content: "什么是超级块？" },
        { role: "assistant", content: "超级块记录文件系统全局元数据。" },
      ],
    });
    expect(multiTurn.success).toBe(true);
    expect(
      evalQuerySchema.safeParse({
        ...query,
        history: [{ role: "system", content: "非法角色" }],
      }).success,
    ).toBe(false);

    const outlineWithPages = evalQuerySchema.safeParse({
      id: "q_out",
      courseId: "course_1",
      query: "这一讲讲了什么",
      goldChunkIds: [],
      goldPages: [1, 3, 5],
      answerable: true,
      intent: "outline",
      goldSectionPaths: ["第一节 导论"],
    });
    expect(outlineWithPages.success).toBe(true);

    expect(
      evalSummarySchema.safeParse({
        ...summary,
        citationValidity: null,
        refusalAccuracy: null,
      }).success,
    ).toBe(true);
  });

  it("评测选项使用 DESIGN 默认值，并拒绝越界 topK", () => {
    expect(evalOptionsSchema.parse({})).toEqual({
      retrieval: "hybrid",
      rerank: false,
      parentChild: false,
      topK: 5,
    });
    expect(evalOptionsSchema.safeParse({ retrieval: "dense" }).success).toBe(false);
    expect(evalOptionsSchema.safeParse({ topK: 0 }).success).toBe(false);
    expect(evalOptionsSchema.safeParse({ topK: 1.5 }).success).toBe(false);
  });

  it("单查询结果与汇总的比率必须落在 0..1", () => {
    expect(evalQueryResultSchema.safeParse(result).success).toBe(true);
    expect(evalQueryResultSchema.safeParse({ ...result, recallAt5: 1.01 }).success).toBe(false);
    expect(evalQueryResultSchema.safeParse({ ...result, reciprocalRank: -0.1 }).success).toBe(false);
    expect(evalQueryResultSchema.safeParse({ ...result, latencyMs: -1 }).success).toBe(false);

    expect(evalSummarySchema.safeParse(summary).success).toBe(true);
    expect(evalSummarySchema.safeParse({ ...summary, mrr: 1.1 }).success).toBe(false);
    expect(evalSummarySchema.safeParse({ ...summary, citationValidity: -0.1 }).success).toBe(false);
  });

  it("评测报告要求版本、时间、汇总与逐条结果", () => {
    const report = {
      version: 1,
      createdAt: "2026-11-06T00:00:00.000Z",
      options: {},
      summary,
      perQuery: [result],
    };
    expect(evalReportSchema.safeParse(report).success).toBe(true);
    expect(evalReportSchema.safeParse({ ...report, version: 0 }).success).toBe(false);
    expect(evalReportSchema.safeParse({ ...report, summary: undefined }).success).toBe(false);
    expect(evalReportSchema.safeParse({ ...report, createdAt: "" }).success).toBe(false);
    expect(evalReportSchema.parse(report).options).toEqual({
      retrieval: "hybrid",
      rerank: false,
      parentChild: false,
      topK: 5,
    });
  });
});

describe("P1 预留契约", () => {
  it("状态枚举拒绝未知值", () => {
    for (const status of ["queued", "running", "done", "cancelled"] as const) {
      expect(inboxStatusSchema.safeParse(status).success).toBe(true);
    }
    expect(inboxStatusSchema.safeParse("paused").success).toBe(false);

    for (const status of ["running", "interrupted", "completed", "failed"] as const) {
      expect(runStatusSchema.safeParse(status).success).toBe(true);
    }
    expect(runStatusSchema.safeParse("paused").success).toBe(false);
  });

  it("RunState 的 step 不能为负，Procedure 至少一步", () => {
    expect(
      runStateSchema.safeParse({ id: "run_1", sessionId: "s_1", status: "running", step: 0 }).success,
    ).toBe(true);
    expect(
      runStateSchema.safeParse({ id: "run_1", sessionId: "s_1", status: "running", step: -1 })
        .success,
    ).toBe(false);
    expect(
      runStateSchema.safeParse({ id: "run_1", sessionId: "s_1", status: "paused", step: 0 }).success,
    ).toBe(false);

    expect(procedureSchema.safeParse(procedure).success).toBe(true);
    expect(procedureSchema.safeParse({ ...procedure, steps: [] }).success).toBe(false);
    expect(procedureSchema.safeParse({ ...procedure, version: 0 }).success).toBe(false);
    expect(procedureSchema.safeParse({ ...procedure, scope: "class" }).success).toBe(false);
    expect(procedureSchema.safeParse({ ...procedure, successCriteria: undefined }).success).toBe(
      false,
    );
  });
});

describe("P1-3 Coach 与受保护笔记工作区契约（ADR-020 / ADR-019 / ADR-032）", () => {
  it("领域包与流程作用域收敛为纯学习平台契约（ADR-032）", () => {
    expect(getDomainPack("course")).toEqual(courseDomainPack);
    expect(procedureScopeSchema.safeParse("course").success).toBe(true);
    expect(procedureScopeSchema.safeParse("global").success).toBe(true);
    expect(procedureScopeSchema.safeParse("interview").success).toBe(false);
  });

  it("coachState / coachTurnMeta / coachContextInput 校验合法值与边界", () => {
    const state = {
      sessionId: "sess_1",
      courseId: "course_1",
      stage: "probe",
      targetTopic: "Redis 持久化",
      questionId: null,
      anchorChunkIds: ["ch_1", "ch_2"],
      stuckCount: 1,
      hintCount: 0,
      stretchCount: 0,
      usedEscapeHatch: false,
      lastOutcome: null,
      updatedAt: "2026-12-12T10:00:00.000Z",
    };
    expect(coachStateSchema.safeParse(state).success).toBe(true);
    expect(coachStateSchema.safeParse({ ...state, stage: "resolved", lastOutcome: "verified_pass" }).success).toBe(
      true,
    );
    expect(coachStateSchema.safeParse({ ...state, stuckCount: -1 }).success).toBe(false);
    expect(coachStateSchema.safeParse({ ...state, lastOutcome: "unknown" }).success).toBe(false);

    const meta = {
      stage: "probe",
      nextStage: "hint",
      action: "hint",
      revealCitations: false,
      stuckCount: 2,
      hintCount: 1,
      stretchCount: 0,
      usedEscapeHatch: true,
      outcome: null,
      studentAssessment: "partial",
      criticPassedFirstTry: false,
      criticRewrites: 1,
      violations: ["multi_question"],
      fallbackUsed: false,
    };
    expect(coachTurnMetaSchema.safeParse(meta).success).toBe(true);
    expect(coachTurnMetaSchema.safeParse({ ...meta, action: "skip" }).success).toBe(false);

    expect(
      coachContextInputSchema.safeParse({
        stage: "diagnose",
        revealCitations: false,
        stuckCount: 0,
        hintCount: 0,
      }).success,
    ).toBe(true);
    expect(
      coachContextInputSchema.safeParse({
        stage: "diagnose",
        revealCitations: false,
        stuckCount: -1,
        hintCount: 0,
      }).success,
    ).toBe(false);
  });

  it("note 契约校验挂载点、递归目录树、文件、快照、提案与同步结构", () => {
    expect(noteMountSchema.safeParse({ id: "default", label: "默认笔记", readOnly: false }).success).toBe(
      true,
    );
    expect(noteMountSchema.safeParse({ id: "", label: "默认笔记", readOnly: false }).success).toBe(false);

    expect(
      noteTreeNodeSchema.safeParse({
        name: "mysql",
        relativePath: "mysql",
        kind: "directory",
        children: [
          {
            name: "mvcc.md",
            relativePath: "mysql/mvcc.md",
            kind: "file",
            sizeBytes: 1024,
            updatedAt: "2026-12-12T10:00:00.000Z",
          },
        ],
      }).success,
    ).toBe(true);

    expect(
      noteFileResponseSchema.safeParse({
        mountId: "default",
        relativePath: "mysql/mvcc.md",
        content: "# MVCC",
        contentHash: "a".repeat(64),
        readOnly: false,
        snapshotId: "snap_1",
      }).success,
    ).toBe(true);

    expect(
      noteSnapshotSchema.safeParse({
        id: "snap_1",
        mountId: "default",
        relativePath: "mysql/mvcc.md",
        contentHash: "a".repeat(64),
        reason: "manual_edit",
        sessionId: null,
        createdAt: "2026-12-12T10:00:00.000Z",
      }).success,
    ).toBe(true);
    expect(
      noteSnapshotSchema.safeParse({
        id: "snap_1",
        mountId: "default",
        relativePath: "mysql/mvcc.md",
        contentHash: "a".repeat(64),
        reason: "unknown",
        sessionId: null,
        createdAt: "2026-12-12T10:00:00.000Z",
      }).success,
    ).toBe(false);

    expect(
      noteProposalSchema.safeParse({
        id: "prop_1",
        sessionId: "sess_1",
        mountId: "default",
        relativePath: "mysql/mvcc.md",
        baseHash: "a".repeat(64),
        proposedContent: "# MVCC\n新增 ReadView 说明",
        diffText: "--- a/mysql/mvcc.md\n+++ b/mysql/mvcc.md\n@@ -1 +1,2 @@\n # MVCC\n+新增 ReadView 说明",
        summary: "补充 ReadView",
        status: "pending",
        snapshotId: null,
        createdAt: "2026-12-12T10:00:00.000Z",
        resolvedAt: null,
      }).success,
    ).toBe(true);

    expect(noteSyncRequestSchema.parse({ courseId: "c1" })).toEqual({
      courseId: "c1",
      mountId: "default",
    });
    expect(
      noteSyncResponseSchema.safeParse({
        courseId: "c1",
        mountId: "default",
        created: 1,
        reindexed: 0,
        unchanged: 2,
        documentIds: ["doc_1"],
      }).success,
    ).toBe(true);
  });
});

describe("P1-4 原子概念、四级证据、FSRS-6 与会话认知摘要契约（ADR-022 / ADR-023 第 1 条）", () => {
  const fsrs = {
    state: 2 as const,
    due: "2026-12-16T00:00:00.000Z",
    stability: 4.5,
    difficulty: 5.2,
    elapsedDays: 1,
    scheduledDays: 3,
    learningSteps: 0,
    reps: 2,
    lapses: 0,
    lastReview: "2026-12-13T00:00:00.000Z",
  };

  const concept = {
    id: "con_1",
    courseId: "course_1",
    slug: "gradient-descent",
    title: "梯度下降法",
    description: "沿负梯度方向迭代最小化目标函数",
    documentId: "doc_1",
    sourceSummaryId: "sum_1",
    chunkIds: ["ch_1", "ch_2"],
    prerequisites: ["con_0"],
    masteryLevel: "mastered" as const,
    fsrs,
    retrievability: 0.91,
    lastEvidenceTier: "verified_pass" as const,
    lastEvidenceAt: "2026-12-13T00:00:00.000Z",
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-13T00:00:00.000Z",
  };

  const masteryEvent = {
    id: "mev_1",
    courseId: "course_1",
    conceptId: "con_1",
    evidenceTier: "verified_pass" as const,
    sourceKind: "coach_turn" as const,
    fsrsRating: 3 as const,
    sessionId: "sess_1",
    messageId: "msg_1",
    usedEscapeHatch: false,
    prevStability: 1.5,
    nextStability: 4.5,
    prevDifficulty: 5.5,
    nextDifficulty: 5.2,
    note: "无提示独立通关",
    createdAt: "2026-12-13T00:00:00.000Z",
  };

  it("fsrsCardState / concept / masteryEvent / dueReview 校验合法值与边界", () => {
    expect(fsrsCardStateSchema.safeParse(fsrs).success).toBe(true);
    expect(fsrsCardStateSchema.safeParse({ ...fsrs, state: 4 }).success).toBe(false);
    expect(fsrsCardStateSchema.safeParse({ ...fsrs, stability: -1 }).success).toBe(false);

    expect(conceptSchema.safeParse(concept).success).toBe(true);
    expect(conceptSchema.safeParse({ ...concept, retrievability: null }).success).toBe(true);
    expect(conceptSchema.safeParse({ ...concept, retrievability: 1.2 }).success).toBe(false);
    expect(conceptSchema.safeParse({ ...concept, masteryLevel: "expert" }).success).toBe(false);

    expect(masteryEventSchema.safeParse(masteryEvent).success).toBe(true);
    expect(masteryEventSchema.safeParse({ ...masteryEvent, fsrsRating: null }).success).toBe(true);
    expect(masteryEventSchema.safeParse({ ...masteryEvent, fsrsRating: 5 }).success).toBe(false);
    expect(masteryEventSchema.safeParse({ ...masteryEvent, evidenceTier: "guess" }).success).toBe(
      false,
    );

    const dueItem = {
      concept,
      reason: "overdue" as const,
      overdue: true,
      retrievability: 0.72,
      dueAt: "2026-12-12T00:00:00.000Z",
    };
    expect(dueReviewItemSchema.safeParse(dueItem).success).toBe(true);
    expect(
      dueReviewQueueResponseSchema.safeParse({
        courseId: "course_1",
        generatedAt: "2026-12-13T10:00:00.000Z",
        stats: {
          totalConcepts: 10,
          dueCount: 3,
          overdueCount: 1,
          masteredCount: 4,
          developingCount: 2,
          unseenCount: 3,
        },
        items: [dueItem],
      }).success,
    ).toBe(true);
  });

  it("learnerSnapshot 限制最多 5 条薄弱概念，sessionCognitiveSummary 与 masteryUpdate 校验边界", () => {
    expect(learnerSnapshotItemSchema.safeParse(learnerSnapshot.weakConcepts[0]).success).toBe(true);
    expect(learnerSnapshotSchema.safeParse(learnerSnapshot).success).toBe(true);
    expect(
      learnerSnapshotSchema.safeParse({
        ...learnerSnapshot,
        weakConcepts: Array.from({ length: 6 }, (_, i) => ({
          conceptId: `con_${i}`,
          title: `概念 ${i}`,
          masteryLevel: "developing",
          retrievability: 0.5,
          due: true,
        })),
      }).success,
    ).toBe(false);
    expect(contextInputSchema.safeParse({ ...contextInput, learnerSnapshot: { bad: true } }).success).toBe(
      false,
    );

    expect(sessionCognitiveSummarySchema.safeParse(sessionSummary).success).toBe(true);
    expect(
      sessionCognitiveSummarySchema.safeParse({ ...sessionSummary, coveredMessageCount: -1 })
        .success,
    ).toBe(false);

    expect(
      masteryUpdateEventDataSchema.safeParse({
        conceptId: "con_1",
        conceptTitle: "梯度下降法",
        evidenceTier: "verified_pass",
        masteryLevel: "mastered",
        previousMasteryLevel: "developing",
        fsrsDue: "2026-12-16T00:00:00.000Z",
        scheduledDays: 3,
        retrievability: 0.91,
        usedEscapeHatch: false,
      }).success,
    ).toBe(true);

    expect(
      coachStateSchema.safeParse({
        sessionId: "sess_1",
        courseId: "course_1",
        stage: "probe",
        targetTopic: "梯度下降法",
        questionId: null,
        conceptId: "con_1",
        anchorChunkIds: ["ch_1"],
        stuckCount: 0,
        hintCount: 0,
        stretchCount: 0,
        usedEscapeHatch: false,
        lastOutcome: null,
        updatedAt: "2026-12-13T10:00:00.000Z",
      }).success,
    ).toBe(true);
  });
});
