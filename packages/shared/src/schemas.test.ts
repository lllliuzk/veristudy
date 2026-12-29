import { describe, expect, it } from "vitest";

import {
  applyNoteProposalResponseSchema,
  chatStreamRequestSchema,
  conceptEventsResponseSchema,
  conceptListResponseSchema,
  conceptResponseSchema,
  conceptSelfCheckRequestSchema,
  conceptSelfCheckResponseSchema,
  createConceptRequestSchema,
  createCourseRequestSchema,
  documentSummariesResponseSchema,
  extractConceptsRequestSchema,
  extractConceptsResponseSchema,
  healthResponseSchema,
  noteFileQuerySchema,
  noteMountsResponseSchema,
  noteProposalsQuerySchema,
  noteProposalsResponseSchema,
  noteSnapshotsQuerySchema,
  noteSnapshotsResponseSchema,
  noteTreeQuerySchema,
  noteTreeResponseSchema,
  parseQuestionJsonRequestSchema,
  parseQuestionResponseSchema,
  questionSchema,
  reindexDocumentRequestSchema,
  rejectNoteProposalResponseSchema,
  rollbackNoteSnapshotResponseSchema,
  saveNoteFileRequestSchema,
  searchQuerySchema,
  sessionCoachResponseSchema,
  sessionMemoryResponseSchema,
  sessionMessageSchema,
  summarizeDocumentResponseSchema,
} from "./api.js";
import { chunkHitSchema, citationSchema, messageSchema } from "./chunk.js";
import { contextInputSchema } from "./context.js";
import {
  courseDomainPack,
  courseSchema,
  documentSchema,
  domainKindSchema,
  domainPackSchema,
  getDomainPack,
} from "./domain.js";
import { sseEventSchema } from "./sse.js";
import { documentSummaryNodeSchema } from "./summary.js";
import {
  generateStudyPlanRequestSchema,
  todayOverviewResponseSchema,
  updateStudyPlanTaskRequestSchema,
} from "./plan.js";

describe("domain schemas", () => {
  it("课程名不能为空", () => {
    expect(courseSchema.safeParse({
      id: "c1",
      name: "",
      description: null,
      domain: "course",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }).success).toBe(false);
  });

  it("文档状态与 activeVersion 受约束", () => {
    const base = {
      id: "d1",
      courseId: "c1",
      title: "讲义",
      kind: "pdf",
      sourcePath: "data/courses/1.pdf",
      status: "ready",
      activeVersion: 1,
      pageCount: null,
      error: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    expect(documentSchema.safeParse(base).success).toBe(true);
    expect(documentSchema.safeParse({ ...base, summaryStatus: "ready", summaryError: null }).success).toBe(true);
    expect(
      documentSchema.safeParse({
        ...base,
        kind: "transcript",
        linkedDocumentId: "doc_pdf_1",
        visionPages: null,
      }).success,
    ).toBe(true);
    expect(documentSchema.safeParse({ ...base, visionPages: [1, 7, 12] }).success).toBe(true);
    expect(
      documentSchema.safeParse({
        ...base,
        kind: "markdown",
        noteRef: "default:mysql/mvcc.md",
        noteContentHash: "b".repeat(64),
      }).success,
    ).toBe(true);
    expect(documentSchema.safeParse({ ...base, visionPages: [0] }).success).toBe(false);
    expect(documentSchema.safeParse({ ...base, summaryStatus: "unknown" }).success).toBe(false);
    expect(documentSchema.safeParse({ ...base, status: "done" }).success).toBe(false);
    expect(documentSchema.safeParse({ ...base, activeVersion: 0 }).success).toBe(false);
  });

  it("W1 摘要树节点 schema 校验层级与引用列表（ADR-014）", () => {
    const valid = {
      id: "sum_1",
      documentId: "d1",
      courseId: "c1",
      version: 1,
      level: "section",
      ordinal: 0,
      title: "第 1–5 页",
      pageStart: 1,
      pageEnd: 5,
      text: "- 超级块记录全局元数据。",
      citations: [
        {
          chunkId: "ch_1",
          documentId: "d1",
          courseId: "c1",
          documentTitle: "讲义",
          pageStart: 1,
          pageEnd: 1,
          quote: "超级块记录全局元数据",
        },
      ],
      chunkIds: ["ch_1"],
      createdAt: "2026-12-12T00:00:00.000Z",
    };
    expect(documentSummaryNodeSchema.safeParse(valid).success).toBe(true);
    expect(documentSummaryNodeSchema.safeParse({ ...valid, level: "document" }).success).toBe(true);
    expect(documentSummaryNodeSchema.safeParse({ ...valid, level: "chapter" }).success).toBe(false);
  });

  it("领域包收敛为纯学习 course 域并拒绝 interview（ADR-032）", () => {
    expect(domainPackSchema.parse(courseDomainPack)).toEqual(courseDomainPack);
    expect(getDomainPack("course")).toEqual(courseDomainPack);
    expect(domainKindSchema.safeParse("course").success).toBe(true);
    expect(domainKindSchema.safeParse("interview").success).toBe(false);
  });
});

describe("chunk 契约", () => {
  const hit = {
    chunkId: "ch_1",
    documentId: "d1",
    courseId: "c1",
    documentTitle: "讲义",
    pageStart: 1,
    pageEnd: 2,
    text: "机器学习",
    score: 0.5,
    matchedBy: "bm25",
  };

  it("接受合法命中", () => {
    expect(chunkHitSchema.safeParse(hit).success).toBe(true);
  });

  it("拒绝非有限分数与未知来源", () => {
    expect(chunkHitSchema.safeParse({ ...hit, score: Number.NaN }).success).toBe(false);
    expect(chunkHitSchema.safeParse({ ...hit, score: Number.POSITIVE_INFINITY }).success).toBe(false);
    expect(chunkHitSchema.safeParse({ ...hit, matchedBy: "unknown" }).success).toBe(false);
  });

  it("接受 outline 与 read_page 档命中（I-04 / ADR-012）", () => {
    expect(chunkHitSchema.safeParse({ ...hit, matchedBy: "outline" }).success).toBe(true);
    expect(chunkHitSchema.safeParse({ ...hit, matchedBy: "read_page" }).success).toBe(true);
  });

  it("ChunkHit 与 Citation 兼容双源溯源可选字段（P1-2 / ADR-021）", () => {
    const dualHit = {
      ...hit,
      sourceKind: "transcript",
      alignedDocumentId: "doc_pdf_1",
      alignedDocumentTitle: "03_梯度下降.pdf",
      timeStartSec: 0,
      timeEndSec: 125,
    };
    expect(chunkHitSchema.safeParse(dualHit).success).toBe(true);
    expect(chunkHitSchema.safeParse({ ...dualHit, sourceKind: "audio" }).success).toBe(false);
    expect(chunkHitSchema.safeParse({ ...dualHit, timeStartSec: -1 }).success).toBe(false);

    const dualCitation = {
      chunkId: "ch_t1",
      documentId: "doc_t1",
      courseId: "c1",
      documentTitle: "第三讲课堂实录",
      pageStart: 4,
      pageEnd: 4,
      quote: "这里注意学习率不能太大",
      sourceKind: "transcript",
      alignedDocumentId: "doc_pdf_1",
      alignedDocumentTitle: "03_梯度下降.pdf",
      timeStartSec: 65,
      timeEndSec: 95,
    };
    expect(citationSchema.safeParse(dualCitation).success).toBe(true);
    expect(citationSchema.safeParse({ ...dualCitation, timeEndSec: -5 }).success).toBe(false);
  });

  it("ContextInput 接受课程文档清单、大纲聚焦提示与 W1 派生摘要导航（ADR-013 / ADR-014）", () => {
    const parsed = contextInputSchema.safeParse({
      domainPack: courseDomainPack,
      courseId: "c1",
      documents: [
        { documentId: "d1", title: "08_文件系统.pdf", pageCount: 45, kind: "pdf" },
      ],
      focusedDocumentTitles: ["08_文件系统.pdf"],
      documentSummaries: [
        {
          documentId: "d1",
          title: "08_文件系统.pdf",
          documentOverview: "本章讲解超级块与写时复制。",
          sections: [
            {
              title: "一、超级块",
              pageStart: 1,
              pageEnd: 5,
              text: "- 超级块记录全局元数据。",
              chunkIds: ["ch_1"],
            },
          ],
        },
      ],
      retrieved: [],
      history: [],
      userMessage: "08节主要讲了什么",
    });
    expect(parsed.success).toBe(true);

    expect(
      documentSummariesResponseSchema.safeParse({
        documentId: "d1",
        activeVersion: 1,
        summaryStatus: "none",
        summaryError: null,
        documentOverview: null,
        sections: [],
      }).success,
    ).toBe(true);
    expect(
      summarizeDocumentResponseSchema.safeParse({
        documentId: "d1",
        activeVersion: 1,
        summaryStatus: "queued",
        summaryError: null,
        queued: true,
      }).success,
    ).toBe(true);
  });
});

describe("API 契约", () => {
  it("health 必须是 ok=true", () => {
    expect(healthResponseSchema.safeParse({ ok: true }).success).toBe(true);
    expect(healthResponseSchema.safeParse({ ok: "true" }).success).toBe(false);
  });

  it("新建课程限制长度并仅接受可选 domain='course'（ADR-032）", () => {
    expect(createCourseRequestSchema.safeParse({ name: "机器学习" }).success).toBe(true);
    expect(
      createCourseRequestSchema.safeParse({ name: "数据库原理", domain: "course" }).success,
    ).toBe(true);
    expect(
      createCourseRequestSchema.safeParse({ name: "旧面试库", domain: "interview" }).success,
    ).toBe(false);
    expect(
      createCourseRequestSchema.safeParse({ name: "未知库", domain: "unknown" }).success,
    ).toBe(false);
    expect(createCourseRequestSchema.safeParse({ name: "" }).success).toBe(false);
    expect(createCourseRequestSchema.safeParse({ name: "x".repeat(201) }).success).toBe(false);
  });

  it("搜索参数 topK 字符串转数字且有上限", () => {
    const parsed = searchQuerySchema.parse({ courseId: "c1", q: "梯度", topK: "12" });
    expect(parsed.topK).toBe(12);
    expect(searchQuerySchema.safeParse({ courseId: "c1", q: "梯度", topK: "51" }).success).toBe(
      false,
    );
  });

  it("聊天请求必填 courseId 与 message，支持可选 mode 与 thinking（Stage 4 / ADR-020 / ADR-023）", () => {
    expect(chatStreamRequestSchema.safeParse({ courseId: "c1", message: "什么是梯度？" }).success).toBe(
      true,
    );
    expect(
      chatStreamRequestSchema.safeParse({ courseId: "c1", message: "求解", mode: "solve" }).success,
    ).toBe(true);
    expect(
      chatStreamRequestSchema.safeParse({ courseId: "c1", message: "求解", mode: "chat" }).success,
    ).toBe(true);
    expect(
      chatStreamRequestSchema.safeParse({
        courseId: "c1",
        message: "给点提示",
        mode: "coach",
        coachAction: "hint",
      }).success,
    ).toBe(true);
    expect(
      chatStreamRequestSchema.safeParse({
        courseId: "c1",
        message: "直接看解析",
        mode: "coach",
        coachAction: "reveal",
      }).success,
    ).toBe(true);
    expect(
      chatStreamRequestSchema.safeParse({
        courseId: "c1",
        message: "提示",
        mode: "coach",
        coachAction: "cheat",
      }).success,
    ).toBe(false);
    expect(
      chatStreamRequestSchema.safeParse({ courseId: "c1", message: "求解", mode: "invalid" }).success,
    ).toBe(false);
    expect(
      chatStreamRequestSchema.safeParse({ courseId: "c1", message: "问", thinking: "fast" }).success,
    ).toBe(true);
    expect(
      chatStreamRequestSchema.safeParse({ courseId: "c1", message: "问", thinking: "smart" }).success,
    ).toBe(true);
    expect(
      chatStreamRequestSchema.safeParse({ courseId: "c1", message: "问", thinking: "high" }).success,
    ).toBe(false);
    expect(
      chatStreamRequestSchema.safeParse({
        courseId: "c1",
        message: "求这道题的解",
        mode: "solve",
        questionId: "q_1",
      }).success,
    ).toBe(true);
    expect(
      chatStreamRequestSchema.safeParse({ courseId: "c1", message: "求解", questionId: "" }).success,
    ).toBe(false);
    expect(chatStreamRequestSchema.safeParse({ courseId: "c1" }).success).toBe(false);
    expect(chatStreamRequestSchema.safeParse({ message: "hi" }).success).toBe(false);
  });

  it("题目解析与重索引 visionPages 契约校验（P1-2 / ADR-021）", () => {
    expect(
      parseQuestionJsonRequestSchema.safeParse({ courseId: "c1", text: "证明梯度下降收敛性" }).success,
    ).toBe(true);
    expect(
      parseQuestionJsonRequestSchema.safeParse({ courseId: "c1", text: "   " }).success,
    ).toBe(false);

    const question = {
      id: "q_1",
      courseId: "c1",
      sourceKind: "image",
      rawText: null,
      assetPath: "c1/questions/q_1.png",
      parsedText: "已知 $f(x) = x^2$，求最小值。",
      status: "ready",
      warning: null,
      metadata: { filename: "hw1.png", mimeType: "image/png", visionModel: "qwen-vl-max" },
      createdAt: "2026-12-12T00:00:00.000Z",
    };
    expect(questionSchema.safeParse(question).success).toBe(true);
    expect(parseQuestionResponseSchema.safeParse({ question }).success).toBe(true);
    expect(questionSchema.safeParse({ ...question, sourceKind: "audio" }).success).toBe(false);

    expect(reindexDocumentRequestSchema.safeParse({}).success).toBe(true);
    expect(reindexDocumentRequestSchema.safeParse({ visionPages: [2, 7] }).success).toBe(true);
    expect(reindexDocumentRequestSchema.safeParse({ visionPages: [0] }).success).toBe(false);
  });

  it("P1-3 会话教练状态与 /api/notes/* 请求响应契约校验", () => {
    expect(sessionCoachResponseSchema.safeParse({ coachState: null }).success).toBe(true);
    expect(
      sessionCoachResponseSchema.safeParse({
        coachState: {
          sessionId: "s1",
          courseId: "c1",
          stage: "diagnose",
          targetTopic: null,
          questionId: null,
          anchorChunkIds: [],
          stuckCount: 0,
          hintCount: 0,
          stretchCount: 0,
          usedEscapeHatch: false,
          lastOutcome: null,
          updatedAt: "2026-12-12T10:00:00.000Z",
        },
      }).success,
    ).toBe(true);

    expect(
      noteMountsResponseSchema.safeParse({
        mounts: [{ id: "default", label: "默认笔记", readOnly: false }],
      }).success,
    ).toBe(true);
    expect(noteTreeQuerySchema.parse({})).toEqual({ mountId: "default" });
    expect(noteTreeResponseSchema.safeParse({ mountId: "default", nodes: [] }).success).toBe(true);
    expect(noteFileQuerySchema.parse({ path: "os/fs.md" })).toEqual({
      mountId: "default",
      path: "os/fs.md",
    });
    expect(
      saveNoteFileRequestSchema.parse({ path: "os/fs.md", content: "# FS" }),
    ).toEqual({
      mountId: "default",
      path: "os/fs.md",
      content: "# FS",
    });
    expect(noteSnapshotsQuerySchema.parse({ path: "os/fs.md" })).toEqual({
      mountId: "default",
      path: "os/fs.md",
    });
    expect(noteSnapshotsResponseSchema.safeParse({ snapshots: [] }).success).toBe(true);
    expect(
      rollbackNoteSnapshotResponseSchema.safeParse({
        file: {
          mountId: "default",
          relativePath: "os/fs.md",
          content: "# FS",
          contentHash: "a".repeat(64),
          readOnly: false,
        },
        backupSnapshotId: "snap_2",
      }).success,
    ).toBe(true);
    expect(noteProposalsQuerySchema.safeParse({ status: "pending" }).success).toBe(true);
    expect(noteProposalsResponseSchema.safeParse({ proposals: [] }).success).toBe(true);

    const proposal = {
      id: "prop_1",
      sessionId: null,
      mountId: "default",
      relativePath: "os/fs.md",
      baseHash: "a".repeat(64),
      proposedContent: "# FS v2",
      diffText: "--- a/os/fs.md\n+++ b/os/fs.md",
      summary: null,
      status: "applied" as const,
      snapshotId: "snap_1",
      createdAt: "2026-12-12T10:00:00.000Z",
      resolvedAt: "2026-12-12T10:01:00.000Z",
    };
    expect(
      applyNoteProposalResponseSchema.safeParse({
        proposal,
        file: {
          mountId: "default",
          relativePath: "os/fs.md",
          content: "# FS v2",
          contentHash: "b".repeat(64),
          readOnly: false,
          snapshotId: "snap_1",
        },
      }).success,
    ).toBe(true);
    expect(
      rejectNoteProposalResponseSchema.safeParse({
        proposal: { ...proposal, status: "rejected", snapshotId: null },
      }).success,
    ).toBe(true);
  });

  it("P1-4 概念 CRUD / 抽取 / 自评 / 会话认知摘要与 chatStream conceptId 契约校验", () => {
    expect(
      chatStreamRequestSchema.safeParse({
        courseId: "c1",
        message: "开始抽查 MVCC",
        mode: "coach",
        conceptId: "con_1",
      }).success,
    ).toBe(true);
    expect(
      chatStreamRequestSchema.safeParse({
        courseId: "c1",
        message: "开始抽查",
        conceptId: "",
      }).success,
    ).toBe(false);

    expect(createConceptRequestSchema.safeParse({ title: "  MVCC 可见性  " }).success).toBe(true);
    expect(createConceptRequestSchema.safeParse({ title: "   " }).success).toBe(false);
    expect(extractConceptsRequestSchema.safeParse({}).success).toBe(true);
    expect(extractConceptsRequestSchema.safeParse({ documentIds: ["doc_1"] }).success).toBe(true);
    expect(conceptSelfCheckRequestSchema.safeParse({ rating: "known" }).success).toBe(true);
    expect(
      conceptSelfCheckRequestSchema.safeParse({ rating: "forgot", note: "忘了 ReadView 字段" })
        .success,
    ).toBe(true);
    expect(conceptSelfCheckRequestSchema.safeParse({ rating: "mastered" }).success).toBe(false);

    const sampleConcept = {
      id: "con_1",
      courseId: "c1",
      slug: "mvcc-readview",
      title: "MVCC ReadView",
      description: null,
      documentId: "doc_1",
      sourceSummaryId: null,
      chunkIds: ["ch_1"],
      prerequisites: [],
      masteryLevel: "claimed" as const,
      fsrs: {
        state: 0 as const,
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
      retrievability: null,
      lastEvidenceTier: "self_claim" as const,
      lastEvidenceAt: "2026-12-13T10:00:00.000Z",
      createdAt: "2026-12-13T09:00:00.000Z",
      updatedAt: "2026-12-13T10:00:00.000Z",
    };
    const sampleEvent = {
      id: "mev_1",
      courseId: "c1",
      conceptId: "con_1",
      evidenceTier: "self_claim" as const,
      sourceKind: "self_review" as const,
      fsrsRating: null,
      sessionId: null,
      messageId: null,
      usedEscapeHatch: false,
      prevStability: 0,
      nextStability: 0,
      prevDifficulty: 0,
      nextDifficulty: 0,
      note: null,
      createdAt: "2026-12-13T10:00:00.000Z",
    };

    expect(conceptListResponseSchema.safeParse({ concepts: [sampleConcept] }).success).toBe(true);
    expect(conceptResponseSchema.safeParse({ concept: sampleConcept }).success).toBe(true);
    expect(
      extractConceptsResponseSchema.safeParse({
        courseId: "c1",
        extracted: 1,
        created: 1,
        updated: 0,
        concepts: [sampleConcept],
      }).success,
    ).toBe(true);
    expect(
      conceptEventsResponseSchema.safeParse({ conceptId: "con_1", events: [sampleEvent] }).success,
    ).toBe(true);
    expect(
      conceptSelfCheckResponseSchema.safeParse({ concept: sampleConcept, event: sampleEvent })
        .success,
    ).toBe(true);
    expect(
      sessionMemoryResponseSchema.safeParse({ sessionId: "s1", summary: null }).success,
    ).toBe(true);
    expect(
      sessionMemoryResponseSchema.safeParse({
        sessionId: "s1",
        summary: {
          sessionId: "s1",
          coveredUntilMessageId: "m8",
          coveredMessageCount: 8,
          currentGoal: "掌握 MVCC 可见性判断",
          confirmedMastery: ["事务 ID 递增"],
          exposedMisconceptions: ["混淆 RC 与 RR 的 ReadView 生成时机"],
          openQuestions: [],
          updatedAt: "2026-12-13T10:00:00.000Z",
        },
      }).success,
    ).toBe(true);
  });
});

describe("SSE 契约", () => {
  it("接受 token 与 done 事件", () => {
    expect(sseEventSchema.safeParse({ event: "token", data: { text: "你" } }).success).toBe(true);
    expect(
      sseEventSchema.safeParse({
        event: "done",
        data: {
          messageId: "m1",
          grounding: "grounded",
          answer: "梯度下降沿负梯度方向更新参数。",
          refused: false,
        },
      }).success,
    ).toBe(true);
  });

  it("done 必须携带权威正文与拒答标记（I-02 / D-6 / D-7）", () => {
    expect(
      sseEventSchema.safeParse({
        event: "done",
        data: { messageId: "m1", grounding: "insufficient" },
      }).success,
    ).toBe(false);
    expect(
      sseEventSchema.safeParse({
        event: "done",
        data: { messageId: "m1", grounding: "insufficient", answer: "拒答", refused: true },
      }).success,
    ).toBe(true);
  });

  it("done 可选携带 truncated，messageSchema / sessionMessageSchema 兼容可选 stopReason（ADR-016）", () => {
    expect(
      sseEventSchema.safeParse({
        event: "done",
        data: {
          messageId: "m1",
          grounding: "partial",
          answer: "半截正文",
          refused: false,
          truncated: true,
        },
      }).success,
    ).toBe(true);
    expect(
      sseEventSchema.safeParse({
        event: "done",
        data: {
          messageId: "m1",
          grounding: "partial",
          answer: "半截正文",
          refused: false,
          truncated: "yes",
        },
      }).success,
    ).toBe(false);

    expect(messageSchema.safeParse({ role: "assistant", content: "hi" }).success).toBe(true);
    expect(
      messageSchema.safeParse({ role: "assistant", content: "hi", stopReason: "length" }).success,
    ).toBe(true);
    expect(
      sessionMessageSchema.safeParse({
        id: "m1",
        sessionId: "s1",
        role: "assistant",
        content: "hi",
        citations: null,
        grounding: "partial",
        segments: [{ start: 0, end: 2, status: "uncited" }],
        stopReason: "length",
        createdAt: "2026-12-01T00:00:00.000Z",
      }).success,
    ).toBe(true);
    expect(courseDomainPack.groundingPolicy).toBe("allow-supplement");
    expect(
      chatStreamRequestSchema.safeParse({
        courseId: "c1",
        message: "什么是梯度下降？",
        groundingPolicy: "strict",
      }).success,
    ).toBe(true);
    expect(
      sseEventSchema.safeParse({
        event: "done",
        data: {
          messageId: "m1",
          grounding: "insufficient",
          answer: "未找到声明",
          refused: false,
          notFound: true,
          segments: [{ start: 0, end: 5, status: "structural" }],
        },
      }).success,
    ).toBe(true);
  });

  it("P1-3 SSE 新增 critiquing 状态、coach_state / note_proposal 事件与 done.coachMeta", () => {
    expect(
      sseEventSchema.safeParse({ event: "status", data: { phase: "critiquing" } }).success,
    ).toBe(true);
    expect(
      sseEventSchema.safeParse({
        event: "coach_state",
        data: {
          stage: "probe",
          stuckCount: 1,
          hintCount: 0,
          usedEscapeHatch: false,
          outcome: null,
          revealCitations: false,
        },
      }).success,
    ).toBe(true);
    expect(
      sseEventSchema.safeParse({
        event: "note_proposal",
        data: {
          proposalId: "prop_1",
          mountId: "default",
          relativePath: "mysql/mvcc.md",
          summary: "补充 ReadView",
          diffText: "--- a/mysql/mvcc.md\n+++ b/mysql/mvcc.md",
        },
      }).success,
    ).toBe(true);
    expect(
      sseEventSchema.safeParse({
        event: "done",
        data: {
          messageId: "m1",
          grounding: "grounded",
          answer: "我们先看 MVCC 的版本号字段，你觉得事务开启时会记录哪些活跃事务？",
          refused: false,
          mode: "coach",
          coachMeta: {
            stage: "diagnose",
            nextStage: "probe",
            action: "answer",
            revealCitations: false,
            stuckCount: 0,
            hintCount: 0,
            usedEscapeHatch: false,
            criticPassedFirstTry: true,
            criticRewrites: 0,
          },
        },
      }).success,
    ).toBe(true);
    expect(
      messageSchema.safeParse({
        role: "assistant",
        content: "引导问题",
        mode: "coach",
        coachMeta: {
          stage: "probe",
          action: "answer",
          revealCitations: false,
          stuckCount: 1,
          hintCount: 0,
          usedEscapeHatch: false,
        },
      }).success,
    ).toBe(true);
  });

  it("P1-4 SSE 支持 coach_state.conceptId 与 mastery_update 事件（ADR-022）", () => {
    expect(
      sseEventSchema.safeParse({
        event: "coach_state",
        data: {
          stage: "resolved",
          stuckCount: 0,
          hintCount: 0,
          usedEscapeHatch: false,
          outcome: "verified_pass",
          revealCitations: true,
          conceptId: "con_1",
        },
      }).success,
    ).toBe(true);
    expect(
      sseEventSchema.safeParse({
        event: "mastery_update",
        data: {
          conceptId: "con_1",
          conceptTitle: "MVCC ReadView",
          evidenceTier: "verified_pass",
          masteryLevel: "mastered",
          previousMasteryLevel: "developing",
          fsrsDue: "2026-12-17T00:00:00.000Z",
          scheduledDays: 4,
          retrievability: 0.96,
          usedEscapeHatch: false,
        },
      }).success,
    ).toBe(true);
    expect(
      sseEventSchema.safeParse({
        event: "mastery_update",
        data: {
          conceptId: "con_1",
          conceptTitle: "MVCC ReadView",
          evidenceTier: "invalid_tier",
          masteryLevel: "mastered",
          fsrsDue: null,
          retrievability: null,
          usedEscapeHatch: false,
        },
      }).success,
    ).toBe(false);
  });

  it("拒绝未知事件名", () => {
    expect(sseEventSchema.safeParse({ event: "progress", data: {} }).success).toBe(false);
  });
});

describe("学习计划与今日总览契约（ADR-028）", () => {
  it("校验日期格式 YYYY-MM-DD、每日预算范围与任务更新", () => {
    expect(
      generateStudyPlanRequestSchema.safeParse({
        goal: "两周复习完操作系统文件系统与内存管理",
        targetDate: "2027-01-10",
        dailyMinutes: 90,
        paceMode: "normal",
        restWeekdays: [0],
        restDates: ["2027-01-01"],
      }).success,
    ).toBe(true);

    expect(
      generateStudyPlanRequestSchema.safeParse({
        goal: "非法日期",
        targetDate: "2027/01/10",
      }).success,
    ).toBe(false);

    expect(
      generateStudyPlanRequestSchema.safeParse({
        goal: "预算过低",
        targetDate: "2027-01-10",
        dailyMinutes: 5,
      }).success,
    ).toBe(false);

    expect(
      generateStudyPlanRequestSchema.safeParse({
        goal: "预算过高",
        targetDate: "2027-01-10",
        dailyMinutes: 999,
      }).success,
    ).toBe(false);

    expect(
      updateStudyPlanTaskRequestSchema.safeParse({
        scheduledDate: "2027-01-05",
        status: "done",
        manualPinned: true,
      }).success,
    ).toBe(true);
  });

  it("接受合法的 TodayOverviewResponse 与 ContextInput.studyPlanSnapshot", () => {
    const overview = {
      date: "2026-12-27",
      generatedAt: "2026-12-27T03:00:00.000Z",
      summary: {
        plannedTasksTotal: 2,
        plannedTasksDone: 1,
        plannedMinutesTotal: 50,
        plannedMinutesDone: 25,
        dueReviewsCount: 3,
        overdueReviewsCount: 1,
        studiedEventsCount: 4,
        verifiedPassCount: 1,
        hintedPassCount: 1,
        exposureCount: 2,
        activeSessionsCount: 1,
        studiedDocumentsCount: 1,
      },
      courses: [
        {
          courseId: "c1",
          courseName: "操作系统",
          domain: "course",
          plan: {
            id: "plan_1",
            title: "OS 期末冲刺",
            goal: "复习第 1-8 章",
            targetDate: "2027-01-10",
            daysRemaining: 14,
            paceMode: "normal",
            dailyMinutes: 60,
            totalTasks: 10,
            completedTasks: 3,
            isRestDayToday: false,
            lastAdjustmentNote: null,
            capacityWarning: null,
          },
          todayTasks: [],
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
            events: [],
            sessions: [
              {
                sessionId: "s1",
                courseId: "c1",
                title: "文件系统答疑",
                todayMessageCount: 4,
                lastMessageAt: "2026-12-27T02:30:00.000Z",
              },
            ],
            studiedDocuments: [
              {
                documentId: "d1",
                documentTitle: "08_文件系统.pdf",
                pages: [1, 2, 5],
              },
            ],
          },
        },
      ],
    };
    expect(todayOverviewResponseSchema.safeParse(overview).success).toBe(true);

    expect(
      contextInputSchema.safeParse({
        domainPack: courseDomainPack,
        courseId: "c1",
        studyPlanSnapshot: {
          goal: "两周掌握 OS",
          targetDate: "2027-01-10",
          daysRemaining: 14,
          paceMode: "normal",
          todayTasks: ["精读第 8 章超级块", "抽查死锁四条件"],
          completedTodayCount: 1,
        },
        retrieved: [],
        history: [],
        userMessage: "今天应该先看什么？",
      }).success,
    ).toBe(true);
  });
});
