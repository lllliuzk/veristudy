import { afterEach, describe, expect, it, vi } from "vitest";

import type { CoachTurnMeta, SessionCognitiveSummary } from "@study-agent/shared";

import {
  appendMessage,
  createCourse,
  createSession,
  getSessionCognitiveSummary,
  listMessages,
  upsertSessionCognitiveSummary,
  type StoredMessage,
} from "../db/index.js";
import type { ChatRequest, ChatResponse, LlmClient } from "../llm/types.js";
import type { JsonlLogger } from "../logging/jsonl.js";
import { createTestConfig } from "../test-support/config.js";
import { closeAllTempDatabases, createTempDatabase } from "../test-support/database.js";
import type { Logger } from "../utils/logger.js";
import {
  MAX_CONFIRMED_MASTERY_ITEMS,
  MAX_EXPOSED_MISCONCEPTION_ITEMS,
  MAX_OPEN_QUESTION_ITEMS,
  MAX_SESSION_GOAL_CHARS,
  SessionSummaryQueue,
  SessionSummaryService,
  buildDeterministicSummary,
  planSessionCompression,
  shouldCompress,
  sliceHistoryAfterSummary,
} from "./session-summary.js";

afterEach(() => {
  closeAllTempDatabases();
});

function makeStoredMessages(count: number, sessionId = "session_1"): StoredMessage[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `msg_${index + 1}`,
    sessionId,
    role: index % 2 === 0 ? "user" : "assistant",
    content: index % 2 === 0 ? `第 ${Math.floor(index / 2) + 1} 轮问题？` : `第 ${Math.floor(index / 2) + 1} 轮回答。`,
    citations: null,
    grounding: null,
    segments: null,
    evidenceChunkIds: null,
    stopReason: null,
    mode: "chat",
    coachMeta: null,
    createdAt: new Date(1_700_000_000_000 + index * 1_000).toISOString(),
  }));
}

function makeFakeLlm(handler: (request: ChatRequest) => Promise<ChatResponse> | ChatResponse): LlmClient {
  return {
    role: "chat",
    model: "mock-fast-summary",
    chat: async (request) => handler(request),
    async *chatStream() {
      yield { type: "done" as const };
    },
  };
}

function makeRecordLogger(): { logger: Logger; warns: unknown[] } {
  const warns: unknown[] = [];
  return {
    warns,
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: (...args) => warns.push(args),
      error: () => undefined,
    },
  };
}

function makeJsonlRecorder(): {
  jsonl: JsonlLogger;
  records: { channel: string; record: Record<string, unknown> }[];
} {
  const records: { channel: string; record: Record<string, unknown> }[] = [];
  return {
    records,
    jsonl: {
      write: (channel, record) => records.push({ channel, record }),
    },
  };
}

describe("planSessionCompression & shouldCompress", () => {
  it("关闭开关或消息未滑出窗口时不触发压缩", () => {
    const config = createTestConfig();
    config.memory.recentWindowTurns = 4; // 8 条
    config.memory.summaryTriggerMessages = 4;

    expect(shouldCompress(makeStoredMessages(8), null, config)).toBe(false);
    expect(shouldCompress(makeStoredMessages(11), null, config)).toBe(false);

    // 12 条 → cutoffIndex = 4，正好达到 4 条触发阈值
    const plan = planSessionCompression(makeStoredMessages(12), null, config);
    expect(plan.shouldCompress).toBe(true);
    expect(plan.startIndex).toBe(0);
    expect(plan.cutoffIndex).toBe(4);
    expect(plan.deltaMessages.map((m) => m.id)).toEqual(["msg_1", "msg_2", "msg_3", "msg_4"]);
    expect(plan.coveredUntilMessageId).toBe("msg_4");

    // 关闭开关后即使 20 条也不触发
    config.memory.sessionSummaryEnabled = false;
    expect(shouldCompress(makeStoredMessages(20), null, config)).toBe(false);
  });

  it("增量滑动窗口仅统计水位线之后的未压缩切片；找不到水位线时从索引 0 重算", () => {
    const config = createTestConfig();
    config.memory.recentWindowTurns = 3; // 6 条
    config.memory.summaryTriggerMessages = 4;

    const existing: SessionCognitiveSummary = {
      sessionId: "session_1",
      coveredUntilMessageId: "msg_4",
      coveredMessageCount: 4,
      currentGoal: "理解梯度下降",
      confirmedMastery: [],
      exposedMisconceptions: ["误以为学习率越大收敛越快"],
      openQuestions: [],
      updatedAt: "2026-12-13T00:00:00.000Z",
    };

    // 共 12 条 → cutoffIndex = 6 → [4, 6) 仅 2 条 < 4，不触发
    const tooSmall = planSessionCompression(makeStoredMessages(12), existing, config);
    expect(tooSmall.shouldCompress).toBe(false);
    expect(tooSmall.startIndex).toBe(4);
    expect(tooSmall.cutoffIndex).toBe(6);
    expect(tooSmall.deltaMessages).toHaveLength(2);

    // 共 14 条 → cutoffIndex = 8 → [4, 8) 共 4 条 >= 4，触发
    const ready = planSessionCompression(makeStoredMessages(14), existing, config);
    expect(ready.shouldCompress).toBe(true);
    expect(ready.deltaMessages.map((m) => m.id)).toEqual(["msg_5", "msg_6", "msg_7", "msg_8"]);
    expect(ready.coveredUntilMessageId).toBe("msg_8");

    // 极端情况：水位线消息已不存在 → 从 0 重算
    const missingWatermark: SessionCognitiveSummary = {
      ...existing,
      coveredUntilMessageId: "msg_deleted_999",
    };
    const resetPlan = planSessionCompression(makeStoredMessages(10), missingWatermark, config);
    expect(resetPlan.shouldCompress).toBe(true);
    expect(resetPlan.startIndex).toBe(0);
    expect(resetPlan.cutoffIndex).toBe(4);
    expect(resetPlan.deltaMessages).toHaveLength(4);
  });
});

describe("sliceHistoryAfterSummary", () => {
  it("仅保留水位线之后消息；水位线缺失时安全回退全量历史", () => {
    const messages = makeStoredMessages(8);
    const summary: SessionCognitiveSummary = {
      sessionId: "session_1",
      coveredUntilMessageId: "msg_4",
      coveredMessageCount: 4,
      currentGoal: "目标",
      confirmedMastery: [],
      exposedMisconceptions: [],
      openQuestions: [],
      updatedAt: "2026-12-13T00:00:00.000Z",
    };

    const sliced = sliceHistoryAfterSummary(messages, summary);
    expect(sliced.summary).toEqual(summary);
    expect(sliced.history.map((m) => m.id)).toEqual(["msg_5", "msg_6", "msg_7", "msg_8"]);

    const missing = sliceHistoryAfterSummary(messages, {
      ...summary,
      coveredUntilMessageId: "msg_missing",
    });
    expect(missing.summary).toBeNull();
    expect(missing.history).toHaveLength(8);
  });
});

describe("SessionSummaryService & SessionSummaryQueue", () => {
  it("调用 fastChat 增量蒸馏并执行字段上限清洗、落库与脱敏 ingest.jsonl 记录", async () => {
    const { db } = createTempDatabase();
    const config = createTestConfig();
    config.memory.recentWindowTurns = 2; // 4 条近期窗口
    config.memory.summaryTriggerMessages = 4;

    const course = createCourse(db, { id: "course_1", name: "深度学习" });
    const session = createSession(db, { id: "session_1", courseId: course.id, title: "长对话" });

    for (let turn = 1; turn <= 4; turn += 1) {
      appendMessage(db, {
        sessionId: session.id,
        role: "user",
        content: `绝密敏感用户原文_TURN_${turn}：学习率是不是越大越好？`,
      });
      appendMessage(db, {
        sessionId: session.id,
        role: "assistant",
        content: `第 ${turn} 轮回复：学习率过大会导致震荡发散。`,
      });
    }

    const calls: ChatRequest[] = [];
    const fastChat = makeFakeLlm((request) => {
      calls.push(request);
      return {
        content: [
          "```json",
          JSON.stringify({
            currentGoal: `深入理解梯度下降与步长选择${"超长填充".repeat(40)}`,
            confirmedMastery: [
              "负梯度方向降低损失",
              "负梯度方向降低损失", // 重复项应去重
              "步长影响收敛速度",
              "批量大小权衡",
              "动量加速原理",
              "学习率衰减策略",
              "梯度裁剪作用",
              "第7条应被截断",
            ],
            exposedMisconceptions: [
              "误以为学习率越大收敛越快",
              "混淆 L1 与 L2 正则化稀疏性",
              "误区3",
              "误区4",
              "误区5",
              "误区6",
              "第7条误区应被截断",
            ],
            openQuestions: ["q1", "q2", "q3", "q4", "q5", "第6条应被截断"],
          }),
          "```",
        ].join("\n"),
        usage: { promptTokens: 200, completionTokens: 90, totalTokens: 290 },
      };
    });

    const { jsonl, records } = makeJsonlRecorder();
    const service = new SessionSummaryService({ db, config, fastChat, jsonl });
    const result = await service.compressSession(session.id);

    expect(result.status).toBe("updated");
    expect(result.fallbackUsed).toBe(false);
    expect(result.deltaMessages).toBe(4);
    expect(result.coveredMessageCount).toBe(4);
    expect(calls).toHaveLength(1);

    const saved = getSessionCognitiveSummary(db, session.id);
    expect(saved).not.toBeNull();
    const allMsgs = listMessages(db, session.id);
    expect(saved!.coveredUntilMessageId).toBe(allMsgs[3]!.id);
    expect(saved!.coveredMessageCount).toBe(4);
    expect(saved!.currentGoal.length).toBeLessThanOrEqual(MAX_SESSION_GOAL_CHARS);
    expect(saved!.confirmedMastery).toHaveLength(MAX_CONFIRMED_MASTERY_ITEMS);
    expect(saved!.exposedMisconceptions).toHaveLength(MAX_EXPOSED_MISCONCEPTION_ITEMS);
    expect(saved!.openQuestions).toHaveLength(MAX_OPEN_QUESTION_ITEMS);

    // ingest.jsonl 脱敏断言：只记指标，不含用户敏感原文
    expect(records).toHaveLength(1);
    expect(records[0]!.channel).toBe("ingest");
    expect(records[0]!.record).toMatchObject({
      kind: "session_summary",
      sessionId: session.id,
      coveredMessageCount: 4,
      deltaMessages: 4,
      fallbackUsed: false,
      usage: { promptTokens: 200, completionTokens: 90, totalTokens: 290 },
    });
    expect(JSON.stringify(records[0]!.record)).not.toContain("绝密敏感用户原文");

    // 再新增 2 轮（4 条），触发第二次增量压缩，应带入旧摘要
    for (let turn = 5; turn <= 6; turn += 1) {
      appendMessage(db, { sessionId: session.id, role: "user", content: `追问 ${turn}：Adam 怎么结合动量？` });
      appendMessage(db, { sessionId: session.id, role: "assistant", content: `回答 ${turn}：Adam 维护一阶与二阶矩估计。` });
    }
    const second = await service.compressSession(session.id);
    expect(second.status).toBe("updated");
    expect(second.coveredMessageCount).toBe(8);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.messages[1]!.content).toContain("误以为学习率越大收敛越快");
  });

  it("fastChat 异常或返回非法 JSON 时记 warn 并走确定性规则兜底（含 coachMeta 提取）", async () => {
    const { db } = createTempDatabase();
    const config = createTestConfig();
    config.memory.recentWindowTurns = 1; // 2 条
    config.memory.summaryTriggerMessages = 4;

    const course = createCourse(db, { id: "course_1", name: "计算机网络" });
    const session = createSession(db, { id: "session_coach", courseId: course.id });

    const stuckMeta: CoachTurnMeta = {
      stage: "diagnose",
      nextStage: "probe",
      action: "answer",
      revealCitations: false,
      stuckCount: 1,
      hintCount: 0,
      stretchCount: 0,
      usedEscapeHatch: false,
      outcome: null,
      studentAssessment: "incorrect",
    };
    const passMeta: CoachTurnMeta = {
      stage: "stretch",
      nextStage: "resolved",
      action: "answer",
      revealCitations: true,
      stuckCount: 1,
      hintCount: 0,
      stretchCount: 1,
      usedEscapeHatch: false,
      outcome: "verified_pass",
      studentAssessment: "correct",
    };

    appendMessage(db, {
      sessionId: session.id,
      role: "user",
      mode: "coach",
      content: "我误以为 TCP 两次握手就够了，为什么必须三次握手？",
    });
    appendMessage(db, {
      sessionId: session.id,
      role: "assistant",
      mode: "coach",
      content: "如果网络里滞留了一个旧 SYN 报文会发生什么？",
      coachMeta: stuckMeta,
    });
    appendMessage(db, {
      sessionId: session.id,
      role: "user",
      mode: "coach",
      content: "旧 SYN 会让服务端误建半连接浪费资源，所以需要第三次 ACK 确认。",
    });
    appendMessage(db, {
      sessionId: session.id,
      role: "assistant",
      mode: "coach",
      content: "完全正确！你已经掌握了三次握手防失效连接请求的核心机制。",
      coachMeta: passMeta,
    });
    // 近期窗口的 2 条
    appendMessage(db, { sessionId: session.id, role: "user", content: "四次挥手呢？" });
    appendMessage(db, { sessionId: session.id, role: "assistant", content: "四次挥手因为全双工需要分别关闭两个方向。" });

    const { logger, warns } = makeRecordLogger();
    const { jsonl, records } = makeJsonlRecorder();
    const brokenChat = makeFakeLlm(() => ({ content: "这不是合法的 JSON 输出！！！" }));

    const service = new SessionSummaryService({ db, config, fastChat: brokenChat, logger, jsonl });
    const result = await service.compressSession(session.id);

    expect(result.status).toBe("updated");
    expect(result.fallbackUsed).toBe(true);
    expect(warns.length).toBeGreaterThanOrEqual(1);
    expect(result.summary).not.toBeNull();
    expect(result.summary!.currentGoal).toContain("TCP");
    expect(
      result.summary!.exposedMisconceptions.some((item) => item.includes("TCP 两次握手")),
    ).toBe(true);
    expect(
      result.summary!.confirmedMastery.some((item) => item.includes("旧 SYN")),
    ).toBe(true);
    expect(records[0]!.record).toMatchObject({
      kind: "session_summary",
      fallbackUsed: true,
    });

    // fastChat 抛网络异常时同样兜底而不崩溃
    upsertSessionCognitiveSummary(db, {
      sessionId: session.id,
      coveredUntilMessageId: "msg_nonexistent",
      coveredMessageCount: 0,
      currentGoal: "已有学习目标",
      confirmedMastery: [],
      exposedMisconceptions: ["已有早期误区"],
      openQuestions: [],
    });
    const throwingChat = makeFakeLlm(() => {
      throw new Error("ECONNREFUSED");
    });
    const service2 = new SessionSummaryService({ db, config, fastChat: throwingChat, logger });
    const res2 = await service2.compressSession(session.id);
    expect(res2.status).toBe("updated");
    expect(res2.fallbackUsed).toBe(true);
    expect(res2.summary!.currentGoal).toBe("已有学习目标");
    expect(res2.summary!.exposedMisconceptions).toContain("已有早期误区");
  });

  it("SessionSummaryQueue 异步串行执行、去重入队，且可通过 whenIdle 等待完成", async () => {
    const { db } = createTempDatabase();
    const config = createTestConfig();
    config.memory.recentWindowTurns = 1;
    config.memory.summaryTriggerMessages = 4;

    const course = createCourse(db, { id: "course_1", name: "操作系统" });
    const session = createSession(db, { id: "session_q", courseId: course.id });

    // 先放 4 条，不足 2 + 4 = 6 条
    for (let i = 0; i < 2; i += 1) {
      appendMessage(db, { sessionId: session.id, role: "user", content: `问题 ${i}` });
      appendMessage(db, { sessionId: session.id, role: "assistant", content: `回答 ${i}` });
    }

    const chatSpy = vi.fn(async (): Promise<ChatResponse> => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return {
        content: JSON.stringify({
          currentGoal: "掌握虚拟内存分页机制",
          confirmedMastery: ["页表映射逻辑"],
          exposedMisconceptions: ["混淆页内偏移与页号"],
          openQuestions: ["TLB 缺失如何处理？"],
        }),
      };
    });

    const service = new SessionSummaryService({
      db,
      config,
      fastChat: makeFakeLlm(() => chatSpy()),
    });
    const queue = new SessionSummaryQueue(service, db, config);

    expect(queue.maybeEnqueue(session.id)).toBe(false);
    expect(chatSpy).not.toHaveBeenCalled();

    // 补足到 6 条（2 近期 + 4 滑出）
    appendMessage(db, { sessionId: session.id, role: "user", content: "问题 2" });
    appendMessage(db, { sessionId: session.id, role: "assistant", content: "回答 2" });

    // 连续入队去重：只入队 1 次
    expect(queue.maybeEnqueue(session.id)).toBe(true);
    expect(queue.maybeEnqueue(session.id)).toBe(false);

    await queue.whenIdle();
    expect(chatSpy).toHaveBeenCalledTimes(1);
    const saved = getSessionCognitiveSummary(db, session.id);
    expect(saved?.currentGoal).toBe("掌握虚拟内存分页机制");
    expect(saved?.exposedMisconceptions).toEqual(["混淆页内偏移与页号"]);
  });

  it("buildDeterministicSummary 在无 fastChat 时保留既有目标与逃生阀暴露的卡点", () => {
    const messages = makeStoredMessages(2);
    messages[0]!.content = "请帮我梳理写时复制（COW）的缺页流程";
    messages[1]!.coachMeta = {
      stage: "probe",
      nextStage: "revealed",
      action: "reveal",
      revealCitations: true,
      stuckCount: 2,
      hintCount: 1,
      stretchCount: 0,
      usedEscapeHatch: true,
      outcome: "revealed",
    };

    const summary = buildDeterministicSummary(null, messages);
    expect(summary.currentGoal).toContain("写时复制");
    expect(summary.exposedMisconceptions[0]).toContain("依赖逃生阀看解析");
  });
});
