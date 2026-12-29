import { afterEach, describe, expect, it } from "vitest";

import { appConfigSchema } from "../config/schema.js";
import {
  activateVersion,
  appendMessage,
  createCourse,
  createDocument,
  createSession,
  getConcept,
  replaceVersion,
  setDocumentPageCount,
  updateDocumentStatus,
  upsertConcept,
} from "../db/index.js";
import type { Db } from "../db/connection.js";
import type { LlmClient } from "../llm/types.js";
import { MemoryService } from "../memory/service.js";
import { closeAllTempDatabases, createTempDatabase } from "../test-support/database.js";
import { PlanService } from "./service.js";

afterEach(() => {
  closeAllTempDatabases();
});

function markDocReady(db: Db, docId: string, courseId: string, pageCount: number): void {
  replaceVersion(db, {
    documentId: docId,
    courseId,
    version: 1,
    chunks: [
      {
        id: `ch_${docId}_1`,
        ordinal: 0,
        pageStart: 1,
        pageEnd: pageCount,
        text: "章节示例正文",
        tokenCount: 12,
        contentHash: `hash_${docId}`,
      },
    ],
  });
  activateVersion(db, docId, 1);
  setDocumentPageCount(db, docId, pageCount);
  updateDocumentStatus(db, docId, "ready");
}

function makeConfig() {
  return appConfigSchema.parse({
    server: { host: "127.0.0.1", port: 3000 },
    paths: { dataDir: "data", coursesDir: "data/courses" },
    pi: { cwd: "data/pi-workspace", sessionDir: "data/sessions" },
    llm: {
      chat: {
        protocol: "openai",
        baseUrl: "http://127.0.0.1:11434/v1",
        apiKeyEnv: "TEST_KEY",
        model: "mock",
        timeoutMs: 5000,
      },
      embedding: {
        protocol: "openai",
        baseUrl: "http://127.0.0.1:11434/v1",
        apiKeyEnv: "TEST_KEY",
        model: "mock-embed",
        dim: 4,
        batchSize: 4,
        timeoutMs: 5000,
      },
    },
  });
}

describe("PlanService（AI 规划/规则降级/动态重排/防虚增/跨课程今日总览，ADR-028）", () => {
  it("AI 规划严格校验 documentId / conceptId 白名单，且过滤伪造 ID", async () => {
    const { db } = createTempDatabase();
    const config = makeConfig();
    const course = createCourse(db, { name: "操作系统", domain: "course" });
    const doc = createDocument(db, {
      courseId: course.id,
      title: "08_文件系统.pdf",
      kind: "pdf",
      sourcePath: `${course.id}/raw/08.pdf`,
    });
    markDocReady(db, doc.id, course.id, 20);
    const { concept } = upsertConcept(db, {
      courseId: course.id,
      slug: "cow-crash-consistency",
      title: "写时复制崩溃一致性",
      documentId: doc.id,
    });

    const fakeAi: LlmClient = {
      role: "chat",
      model: "mock-fast",
      async chat() {
        return {
          content: JSON.stringify({
            title: "OS 冲刺计划",
            rationale: "先精读文件系统再教练抽查核心机制",
            phases: [
              {
                phaseTitle: "阶段一 · 精读",
                items: [
                  {
                    title: "精读第 8 章前 10 页",
                    taskKind: "read_section",
                    estimatedMinutes: 30,
                    documentId: doc.id,
                    pageStart: 1,
                    pageEnd: 10,
                    conceptId: "fake_concept_id",
                  },
                  {
                    title: "抽查写时复制",
                    taskKind: "review_concept",
                    estimatedMinutes: 20,
                    documentId: "fake_doc_id",
                    conceptId: concept.id,
                  },
                ],
              },
            ],
          }),
        };
      },
      async *chatStream() {
        yield { type: "done" };
      },
    };

    const memory = new MemoryService({ db, config, fastChat: null });
    const plans = new PlanService({ db, memory, fastChat: fakeAi });

    const detail = await plans.generatePlan(course.id, {
      goal: "期末前吃透文件系统",
      targetDate: "2027-01-03",
      dailyMinutes: 60,
      paceMode: "normal",
      restWeekdays: [],
      restDates: [],
      useAi: true,
      preserveCompleted: false,
      date: "2026-12-27",
      tzOffset: -480,
    });

    expect(detail.plan?.generationMode).toBe("ai");
    expect(detail.plan?.title).toBe("OS 冲刺计划");
    expect(detail.tasks).toHaveLength(2);
    expect(detail.tasks[0]?.documentId).toBe(doc.id);
    expect(detail.tasks[0]?.conceptId).toBeNull();
    expect(detail.tasks[1]?.documentId).toBeNull();
    expect(detail.tasks[1]?.conceptId).toBe(concept.id);
  });

  it("模型返回坏 JSON 时自动无感降级为规则排期", async () => {
    const { db } = createTempDatabase();
    const config = makeConfig();
    const course = createCourse(db, { name: "计算机网络", domain: "course" });
    const doc = createDocument(db, {
      courseId: course.id,
      title: "04_TCP.pdf",
      kind: "pdf",
      sourcePath: `${course.id}/raw/tcp.pdf`,
    });
    markDocReady(db, doc.id, course.id, 24);

    const brokenAi: LlmClient = {
      role: "chat",
      model: "mock-fast",
      async chat() {
        return { content: "这不是合法的 JSON！" };
      },
      async *chatStream() {
        yield { type: "done" };
      },
    };

    const memory = new MemoryService({ db, config, fastChat: null });
    const plans = new PlanService({ db, memory, fastChat: brokenAi });

    const detail = await plans.generatePlan(course.id, {
      goal: "掌握 TCP 拥塞控制",
      targetDate: "2027-01-03",
      dailyMinutes: 60,
      paceMode: "normal",
      restWeekdays: [],
      restDates: [],
      useAi: true,
      preserveCompleted: false,
      date: "2026-12-27",
      tzOffset: -480,
    });

    expect(detail.plan?.generationMode).toBe("rule");
    expect(detail.tasks.length).toBeGreaterThanOrEqual(2);
    expect(detail.tasks[0]?.taskKind).toBe("read_section");
    expect(detail.tasks[0]?.documentId).toBe(doc.id);
  });

  it("手动完成任务绝不虚增概念掌握度；真实 coach verified_pass 自动核销任务", async () => {
    const { db } = createTempDatabase();
    const config = makeConfig();
    const course = createCourse(db, { name: "数据库原理", domain: "course" });
    const { concept } = upsertConcept(db, {
      courseId: course.id,
      slug: "innodb-mvcc",
      title: "InnoDB MVCC",
    });

    const memory = new MemoryService({ db, config, fastChat: null });
    const plans = new PlanService({ db, memory, fastChat: null });

    const detail = await plans.generatePlan(course.id, {
      goal: "期末前掌握 MVCC",
      targetDate: "2027-01-05",
      dailyMinutes: 60,
      paceMode: "normal",
      restWeekdays: [],
      restDates: [],
      useAi: false,
      preserveCompleted: false,
      date: "2026-12-27",
      tzOffset: -480,
    });

    const conceptTask = detail.tasks.find((t) => t.conceptId === concept.id)!;
    expect(conceptTask).toBeDefined();

    // 手动勾选完成：概念掌握度仍必须保持 unseen 且 FSRS reps = 0（防虚增！）
    const doneTask = plans.updateTask(conceptTask.id, { status: "done" });
    expect(doneTask.status).toBe("done");
    expect(doneTask.autoCompleted).toBe(false);
    const conceptAfterManual = getConcept(db, concept.id)!;
    expect(conceptAfterManual.masteryLevel).toBe("unseen");
    expect(conceptAfterManual.fsrs.reps).toBe(0);

    // 改回 pending 后，模拟真实 coach 通关自动核销
    plans.updateTask(conceptTask.id, { status: "pending" });
    const autoDone = plans.reconcileConceptProgress({
      courseId: course.id,
      conceptId: concept.id,
      evidenceTier: "verified_pass",
      now: new Date("2026-12-27T04:00:00.000Z"),
    });
    expect(autoDone?.status).toBe("done");
    expect(autoDone?.autoCompleted).toBe(true);
  });

  it("跨课程今日总览完整聚合无概念课程的今日对话与引用课件，并支持今日休顺延", async () => {
    const { db } = createTempDatabase();
    const config = makeConfig();
    const courseA = createCourse(db, { name: "分布式系统", domain: "course" });
    const courseB = createCourse(db, { name: "算法与数据结构", domain: "course" });

    // courseA 无概念，但今天有会话与引用
    const session = createSession(db, { courseId: courseA.id, title: "Raft 选举" });
    appendMessage(db, {
      sessionId: session.id,
      role: "user",
      content: "什么是 Raft term？",
    });
    appendMessage(db, {
      sessionId: session.id,
      role: "assistant",
      content: "Raft 使用任期 term 作为逻辑时钟。",
      citations: [
        {
          chunkId: "ch_raft_1",
          documentId: "doc_raft",
          courseId: courseA.id,
          documentTitle: "06_Raft.pdf",
          pageStart: 4,
          pageEnd: 5,
          quote: "term acts as a logical clock",
        },
      ],
      grounding: "grounded",
    });

    const memory = new MemoryService({ db, config, fastChat: null });
    const plans = new PlanService({ db, memory, fastChat: null });

    await plans.generatePlan(courseB.id, {
      goal: "刷完高频动态规划",
      targetDate: "2027-01-02",
      dailyMinutes: 60,
      paceMode: "normal",
      restWeekdays: [],
      restDates: [],
      useAi: false,
      preserveCompleted: false,
      date: "2026-12-27",
      tzOffset: -480,
    });

    // 今天刚插入的消息时间为当前时刻，用当前本地日期查询
    const now = new Date();
    const tzOffset = now.getTimezoneOffset();
    const overview = plans.getTodayOverview({ tzOffset, now });
    const sectionA = overview.courses.find((c) => c.courseId === courseA.id)!;
    expect(sectionA.todayActivity.sessions).toHaveLength(1);
    expect(sectionA.todayActivity.sessions[0]?.title).toBe("Raft 选举");
    expect(sectionA.todayActivity.studiedDocuments).toEqual([
      {
        documentId: "doc_raft",
        documentTitle: "06_Raft.pdf",
        pages: [4, 5],
      },
    ]);

    // 标记今日休：任务应全部移出今日
    const rested = plans.rebalancePlan(courseB.id, {
      markTodayRest: true,
      date: "2026-12-27",
      tzOffset: -480,
    });
    expect(rested.stats?.isRestDayToday).toBe(true);
    expect(rested.tasks.every((t) => t.scheduledDate > "2026-12-27")).toBe(true);
  });
});
