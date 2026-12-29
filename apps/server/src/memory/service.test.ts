import { afterEach, describe, expect, it } from "vitest";

import {
  createCourse,
  createDocument,
  createSession,
  appendMessage,
  replaceVersion,
  updateConceptFsrsAndMastery,
  updateDocumentStatus,
} from "../db/index.js";
import { createTestConfig } from "../test-support/config.js";
import { closeAllTempDatabases, createTempDatabase } from "../test-support/database.js";
import { createInitialFsrsState } from "./fsrs.js";
import { MemoryService } from "./service.js";

function addDays(base: Date, days: number): Date {
  return new Date(base.getTime() + days * 86_400_000);
}

afterEach(() => {
  closeAllTempDatabases();
});

describe("memory/service: MemoryService 业务闭环与复习队列排序", () => {
  it("支持手动创建、列表实时 retrievability、删除与不存在资源的 404 校验", () => {
    const { db, dir } = createTempDatabase();
    const service = new MemoryService({
      db,
      config: createTestConfig({ dataDir: dir }),
      fastChat: null,
    });

    expect(() => service.listConcepts("crs_missing")).toThrow(/课程不存在/);
    expect(() => service.deleteConcept("con_missing")).toThrow(/原子概念不存在/);
    expect(() => service.getConceptEvents("con_missing")).toThrow(/原子概念不存在/);

    const course = createCourse(db, { name: "操作系统" });
    const otherCourse = createCourse(db, { name: "其他课程" });
    const otherDoc = createDocument(db, {
      courseId: otherCourse.id,
      title: "外课讲义",
      kind: "pdf",
      sourcePath: "other.pdf",
    });

    expect(() =>
      service.createManualConcept(course.id, {
        title: "死锁四条件",
        documentId: otherDoc.id,
      }),
    ).toThrow(/不属于当前课程/);

    const created = service.createManualConcept(course.id, {
      title: "死锁四条件",
      description: "互斥、占有且等待、不可抢占、循环等待",
      chunkIds: ["ch_deadlock_1"],
    });
    expect(created.masteryLevel).toBe("unseen");
    expect(created.retrievability).toBeNull();
    expect(created.slug).toBe("死锁四条件");

    const listed = service.listConcepts(course.id);
    expect(listed).toHaveLength(1);
    expect(listed[0]!.id).toBe(created.id);
    expect(listed[0]!.retrievability).toBeNull();

    service.deleteConcept(created.id);
    expect(service.listConcepts(course.id)).toHaveLength(0);
  });

  it("recordExposure 按 chunkIds 匹配写 exposure 血缘事件且绝不触碰 FSRS", () => {
    const { db, dir } = createTempDatabase();
    const service = new MemoryService({
      db,
      config: createTestConfig({ dataDir: dir }),
      fastChat: null,
    });

    const course = createCourse(db, { name: "数据库系统" });
    const session = createSession(db, { courseId: course.id, title: "MVCC 学习" });
    const messageId = appendMessage(db, {
      sessionId: session.id,
      role: "assistant",
      content: "MVCC 通过 ReadView 与版本链实现快照读。",
    });

    const mvcc = service.createManualConcept(course.id, {
      title: "MVCC 多版本并发控制",
      chunkIds: ["ch_mvcc_1", "ch_mvcc_2"],
    });
    const btree = service.createManualConcept(course.id, {
      title: "B+树索引",
      chunkIds: ["ch_btree_1"],
    });

    const t0 = new Date("2026-03-01T10:00:00.000Z");
    const events = service.recordExposure({
      courseId: course.id,
      chunkIds: ["ch_mvcc_2"],
      sessionId: session.id,
      messageId,
      now: t0,
    });

    expect(events).toHaveLength(1);
    expect(events[0]!.conceptId).toBe(mvcc.id);
    expect(events[0]!.evidenceTier).toBe("exposure");
    expect(events[0]!.sourceKind).toBe("chat_explain");
    expect(events[0]!.fsrsRating).toBeNull();
    expect(events[0]!.sessionId).toBe(session.id);
    expect(events[0]!.messageId).toBe(messageId);

    const concepts = service.listConcepts(course.id, t0);
    const updatedMvcc = concepts.find((c) => c.id === mvcc.id)!;
    const untouchedBtree = concepts.find((c) => c.id === btree.id)!;
    expect(updatedMvcc.masteryLevel).toBe("exposed");
    expect(updatedMvcc.fsrs).toEqual(createInitialFsrsState());
    expect(untouchedBtree.masteryLevel).toBe("unseen");
  });

  it("recordCoachOutcome 严格映射 revealed / hinted_pass / verified_pass（Good 与 Easy）并记录倒序事件链", () => {
    const { db, dir } = createTempDatabase();
    const service = new MemoryService({
      db,
      config: createTestConfig({ dataDir: dir }),
      fastChat: null,
    });

    const course = createCourse(db, { name: "分布式系统" });
    const raft = service.createManualConcept(course.id, {
      title: "Raft 领导者选举",
      chunkIds: ["ch_raft_1", "ch_raft_2"],
    });
    const t0 = new Date("2026-03-01T08:00:00.000Z");

    // 1) 未显式传 conceptId，按 anchorChunkIds 匹配；借助提示通关 → hinted_pass + Hard(2)，最高 developing
    const hinted = service.recordCoachOutcome({
      courseId: course.id,
      anchorChunkIds: ["ch_raft_1"],
      outcome: "hinted_pass",
      hintCount: 1,
      stuckCount: 1,
      stretchCount: 0,
      usedEscapeHatch: false,
      now: t0,
    });
    expect(hinted).not.toBeNull();
    expect(hinted!.conceptId).toBe(raft.id);
    expect(hinted!.evidenceTier).toBe("hinted_pass");
    expect(hinted!.masteryLevel).toBe("developing");
    expect(hinted!.usedEscapeHatch).toBe(false);

    // 2) 零卡壳且过 stretch 边界追问 → verified_pass + Easy(4) → 晋升 mastered
    const t1 = addDays(t0, 1);
    const verifiedEasy = service.recordCoachOutcome({
      courseId: course.id,
      conceptId: raft.id,
      anchorChunkIds: [],
      outcome: "verified_pass",
      hintCount: 0,
      stuckCount: 0,
      stretchCount: 1,
      usedEscapeHatch: false,
      now: t1,
    });
    expect(verifiedEasy).not.toBeNull();
    expect(verifiedEasy!.evidenceTier).toBe("verified_pass");
    expect(verifiedEasy!.previousMasteryLevel).toBe("developing");
    expect(verifiedEasy!.masteryLevel).toBe("mastered");
    expect(verifiedEasy!.scheduledDays).toBeGreaterThan(0);

    // 3) 触发逃生阀 reveal → exposure + Again(1) + usedEscapeHatch=true，降回 developing
    const t2 = addDays(t1, 5);
    const revealed = service.recordCoachOutcome({
      courseId: course.id,
      conceptId: raft.id,
      anchorChunkIds: [],
      outcome: "revealed",
      hintCount: 0,
      stuckCount: 2,
      stretchCount: 0,
      usedEscapeHatch: true,
      now: t2,
    });
    expect(revealed).not.toBeNull();
    expect(revealed!.evidenceTier).toBe("exposure");
    expect(revealed!.previousMasteryLevel).toBe("mastered");
    expect(revealed!.masteryLevel).toBe("developing");
    expect(revealed!.usedEscapeHatch).toBe(true);

    // 事件链按时间倒序返回，记录完整血缘
    const history = service.getConceptEvents(raft.id);
    expect(history.events).toHaveLength(3);
    expect(history.events[0]!.evidenceTier).toBe("exposure");
    expect(history.events[0]!.usedEscapeHatch).toBe(true);
    expect(history.events[0]!.fsrsRating).toBe(1);
    expect(history.events[1]!.evidenceTier).toBe("verified_pass");
    expect(history.events[1]!.fsrsRating).toBe(4);
    expect(history.events[2]!.evidenceTier).toBe("hinted_pass");
    expect(history.events[2]!.fsrsRating).toBe(2);

    // 课程内无任何匹配概念时返回 null
    const unmatched = service.recordCoachOutcome({
      courseId: course.id,
      anchorChunkIds: ["ch_nonexistent"],
      outcome: "verified_pass",
      hintCount: 0,
      stuckCount: 0,
      stretchCount: 0,
      usedEscapeHatch: false,
      now: t2,
    });
    expect(unmatched).toBeNull();
  });

  it("getDueReviewQueue 严格按 已到期且R最低 → 未排期薄弱 → dailyNewLimit内unseen 排序，并排除未到期健康卡片", () => {
    const { db, dir } = createTempDatabase();
    const config = createTestConfig({ dataDir: dir });
    config.memory.dailyNewLimit = 2;
    const service = new MemoryService({ db, config, fastChat: null });

    const course = createCourse(db, { name: "编译原理" });
    const now = new Date("2026-04-01T12:00:00.000Z");

    // 1) 已到期且遗忘严重的卡片（lastReview 30 天前，S = 2.0 → R 极低）
    const veryOverdue = service.createManualConcept(course.id, { title: "LR(1) 分析表" });
    updateConceptFsrsAndMastery(db, {
      conceptId: veryOverdue.id,
      masteryLevel: "developing",
      fsrs: {
        ...createInitialFsrsState(),
        state: 2,
        due: addDays(now, -20).toISOString(),
        stability: 2.0,
        difficulty: 6.0,
        scheduledDays: 2,
        reps: 2,
        lapses: 1,
        lastReview: addDays(now, -30).toISOString(),
      },
      lastEvidenceTier: "hinted_pass",
    });

    // 2) 刚到期的卡片（lastReview 5 天前，S = 5.0 → R 相对较高）
    const mildOverdue = service.createManualConcept(course.id, { title: "LL(1) 文法" });
    updateConceptFsrsAndMastery(db, {
      conceptId: mildOverdue.id,
      masteryLevel: "mastered",
      fsrs: {
        ...createInitialFsrsState(),
        state: 2,
        due: addDays(now, -1).toISOString(),
        stability: 5.0,
        difficulty: 3.0,
        scheduledDays: 4,
        reps: 2,
        lapses: 0,
        lastReview: addDays(now, -5).toISOString(),
      },
      lastEvidenceTier: "verified_pass",
    });

    // 3) 未来到期健康卡片（不应出现在今日队列中）
    const futureHealthy = service.createManualConcept(course.id, { title: "词法分析 DFA" });
    updateConceptFsrsAndMastery(db, {
      conceptId: futureHealthy.id,
      masteryLevel: "mastered",
      fsrs: {
        ...createInitialFsrsState(),
        state: 2,
        due: addDays(now, 15).toISOString(),
        stability: 20.0,
        difficulty: 2.5,
        scheduledDays: 20,
        reps: 3,
        lapses: 0,
        lastReview: addDays(now, -5).toISOString(),
      },
      lastEvidenceTier: "verified_pass",
    });

    // 4) 未排期薄弱概念：exposed（优先级高于 claimed）与 claimed
    const claimed = service.createManualConcept(course.id, { title: "中间代码三地址码" });
    service.recordSelfCheck({ conceptId: claimed.id, rating: "known", now });

    const exposed = service.createManualConcept(course.id, {
      title: "语法制导翻译",
      chunkIds: ["ch_sdt"],
    });
    service.recordExposure({ courseId: course.id, chunkIds: ["ch_sdt"], now });

    // 5) 3 个 unseen 概念，受 dailyNewLimit = 2 限制仅入队 2 个
    const unseen1 = service.createManualConcept(course.id, { title: "寄存器分配图着色" });
    const unseen2 = service.createManualConcept(course.id, { title: "活性分析数据流" });
    service.createManualConcept(course.id, { title: "指令调度" });

    const queue = service.getDueReviewQueue(course.id, now);
    expect(queue.stats).toEqual({
      totalConcepts: 8,
      dueCount: 6,
      overdueCount: 2,
      masteredCount: 2,
      developingCount: 1,
      unseenCount: 3,
    });

    expect(queue.items.map((item) => item.concept.id)).toEqual([
      veryOverdue.id,
      mildOverdue.id,
      exposed.id,
      claimed.id,
      unseen1.id,
      unseen2.id,
    ]);
    expect(queue.items.map((item) => item.reason)).toEqual([
      "overdue",
      "overdue",
      "weak",
      "weak",
      "new",
      "new",
    ]);
    expect(queue.items[0]!.retrievability!).toBeLessThan(queue.items[1]!.retrievability!);
    expect(queue.items.some((item) => item.concept.id === futureHealthy.id)).toBe(false);
  });

  it("buildLearnerSnapshot 最多返回 5 条最薄弱/已到期概念，无概念或全健康已掌握时返回 undefined", () => {
    const { db, dir } = createTempDatabase();
    const service = new MemoryService({
      db,
      config: createTestConfig({ dataDir: dir }),
      fastChat: null,
    });
    const course = createCourse(db, { name: "计算机组成" });
    const now = new Date("2026-04-01T12:00:00.000Z");

    // 空课程返回 undefined
    expect(service.buildLearnerSnapshot(course.id, undefined, now)).toBeUndefined();

    // 创建 1 个已掌握且未到期概念：不应占用薄弱点快照
    const healthy = service.createManualConcept(course.id, { title: "补码表示" });
    service.recordCoachOutcome({
      courseId: course.id,
      conceptId: healthy.id,
      anchorChunkIds: [],
      outcome: "verified_pass",
      hintCount: 0,
      stuckCount: 0,
      stretchCount: 1,
      usedEscapeHatch: false,
      now,
    });
    expect(service.buildLearnerSnapshot(course.id, undefined, now)).toBeUndefined();

    // 创建 7 个薄弱/新概念，其中 1 个通过 self-check forgot 设为立即到期
    for (let i = 1; i <= 6; i += 1) {
      service.createManualConcept(course.id, { title: `流水线冒险 ${i}` });
    }
    const urgent = service.createManualConcept(course.id, { title: "Cache 写回与写直达" });
    service.recordSelfCheck({
      conceptId: urgent.id,
      rating: "forgot",
      note: "混淆了脏位与写分配策略",
      now,
    });

    const snapshot = service.buildLearnerSnapshot(course.id, undefined, now);
    expect(snapshot).toBeDefined();
    expect(snapshot!.courseId).toBe(course.id);
    expect(snapshot!.dueCount).toBe(1);
    expect(snapshot!.weakConcepts).toHaveLength(5);
    expect(snapshot!.weakConcepts[0]!.conceptId).toBe(urgent.id);
    expect(snapshot!.weakConcepts[0]!.due).toBe(true);
    expect(snapshot!.weakConcepts[0]!.lastNote).toBe("混淆了脏位与写分配策略");
  });

  it("P1.5 Stage 2（I-39 / ADR-025）：listConcepts 与 getDueReviewQueue 富化来源文档标题与起止页码（documentTitle / pageStart / pageEnd）", () => {
    const { db, dir } = createTempDatabase();
    const service = new MemoryService({
      db,
      config: createTestConfig({ dataDir: dir }),
      fastChat: null,
    });
    const course = createCourse(db, { name: "操作系统" });
    const doc = createDocument(db, {
      courseId: course.id,
      title: "08_文件系统.pdf",
      kind: "pdf",
      sourcePath: "08_fs.pdf",
    });
    replaceVersion(db, {
      documentId: doc.id,
      courseId: course.id,
      version: 1,
      chunks: [
        {
          id: "ch_fs_p4",
          ordinal: 0,
          pageStart: 4,
          pageEnd: 5,
          text: "超级块与位图管理空闲块。",
          tokenCount: 20,
          contentHash: "h4",
        },
        {
          id: "ch_fs_p7",
          ordinal: 1,
          pageStart: 7,
          pageEnd: 7,
          text: "写时复制通过原子切换根指针保证崩溃一致性。",
          tokenCount: 20,
          contentHash: "h7",
        },
      ],
    });
    updateDocumentStatus(db, doc.id, "ready");

    const created = service.createManualConcept(course.id, {
      title: "文件系统崩溃一致性",
      description: "区分日志式文件系统与写时复制的崩溃恢复机制",
      documentId: doc.id,
      chunkIds: ["ch_fs_p4", "ch_fs_p7"],
    });
    expect(created.documentTitle).toBe("08_文件系统.pdf");
    expect(created.pageStart).toBe(4);
    expect(created.pageEnd).toBe(7);

    const listed = service.listConcepts(course.id);
    expect(listed[0]).toMatchObject({
      documentId: doc.id,
      documentTitle: "08_文件系统.pdf",
      pageStart: 4,
      pageEnd: 7,
    });

    const queue = service.getDueReviewQueue(course.id);
    expect(queue.items[0]?.concept).toMatchObject({
      documentTitle: "08_文件系统.pdf",
      pageStart: 4,
      pageEnd: 7,
    });
  });
});
