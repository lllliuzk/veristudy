import { afterEach, describe, expect, it } from "vitest";

import { createCourse, createSession, appendMessage } from "../db/index.js";
import type { ChatRequest, ChatResponse, LlmClient } from "../llm/types.js";
import { PlanService } from "../plan/service.js";
import { MemoryService } from "./service.js";
import { createTestConfig } from "../test-support/config.js";
import { closeAllTempDatabases, createTempDatabase } from "../test-support/database.js";
import {
  extractProfileCandidates,
  shouldExtractProfileFromMessage,
} from "./profile-extractor.js";
import { ProfileService } from "./profile-service.js";

afterEach(() => {
  closeAllTempDatabases();
});

function createFakeChat(reply: string): { client: LlmClient; calls: ChatRequest[] } {
  const calls: ChatRequest[] = [];
  const client: LlmClient = {
    role: "chat",
    model: "fake-fast",
    async chat(request: ChatRequest): Promise<ChatResponse> {
      calls.push(request);
      return { content: reply, model: "fake-fast" };
    },
    async *chatStream() {
      yield { type: "text", text: reply };
      yield { type: "done" };
    },
  };
  return { client, calls };
}

describe("ADR-029 跨课程全局用户长期画像", () => {
  it("规则预筛拦截普通答疑、假设句与题目条件，仅放行第一人称长期信息", () => {
    expect(shouldExtractProfileFromMessage("解释一下 B+ 树和 B 树的区别")).toBe(false);
    expect(shouldExtractProfileFromMessage("假设某系统每秒处理一万次请求，如何设计缓存")).toBe(false);
    expect(shouldExtractProfileFromMessage("已知某数据库事务隔离级别为 RR，请分析幻读")).toBe(false);
    expect(shouldExtractProfileFromMessage("题目：求二叉树最大深度")).toBe(false);

    expect(shouldExtractProfileFromMessage("我是大三学生，熟悉 Java 和 Spring Boot")).toBe(true);
    expect(shouldExtractProfileFromMessage("我的目标是期末考数据库与操作系统冲刺高分")).toBe(true);
    expect(shouldExtractProfileFromMessage("以后讲解请先给直觉和反例再推公式")).toBe(true);
    expect(shouldExtractProfileFromMessage("我正在做一个叫 Study Agent 的项目")).toBe(true);
    expect(shouldExtractProfileFromMessage("工作日晚上大概有 1.5 小时可以复习")).toBe(true);
  });

  it("自动提取全部先入 pending 提案，采纳前不进快照，低于阈值被丢弃，同键覆盖去重", async () => {
    const { db } = createTempDatabase();
    const config = createTestConfig();
    const profile = new ProfileService(db);
    const course = createCourse(db, { name: "操作系统" });
    const session = createSession(db, { courseId: course.id, title: "首轮对话" });
    const msgId = appendMessage(db, {
      sessionId: session.id,
      role: "user",
      content: "我是大三计算机学生，目标期末冲刺高分",
    });

    const { client, calls } = createFakeChat(
      JSON.stringify({
        candidates: [
          {
            category: "goal",
            key: "study-goal",
            content: "冲刺期末数据库与操作系统高分",
            rationale: "用户明确说明长期学习目标",
            evidenceQuote: "期末冲刺高分",
            confidence: 0.92,
          },
          {
            category: "style",
            key: "low-conf",
            content: "可能喜欢长篇大论",
            confidence: 0.4,
          },
          {
            category: "background",
            key: "hypo",
            content: "假设某后端工程师熟悉 Go",
            confidence: 0.95,
          },
        ],
      }),
    );

    const res1 = await extractProfileCandidates({
      db,
      config,
      fastChat: client,
      sessionId: session.id,
      messageId: msgId,
      userMessage: "我是大三计算机学生，目标期末冲刺高分",
    });
    expect(calls).toHaveLength(1);
    expect(res1.created).toHaveLength(1);
    expect(res1.created[0]?.status).toBe("pending");
    // 采纳前绝不进入活跃画像快照
    expect(profile.buildGlobalProfileSnapshot()).toBeUndefined();

    // 同 (category, key) 新提案将旧 pending 置为 superseded
    const { client: client2 } = createFakeChat(
      JSON.stringify({
        candidates: [
          {
            category: "goal",
            key: "study-goal",
            content: "本学期系统掌握数据库与操作系统原理",
            confidence: 0.95,
          },
        ],
      }),
    );
    const res2 = await extractProfileCandidates({
      db,
      config,
      fastChat: client2,
      sessionId: session.id,
      messageId: msgId,
      userMessage: "我的目标是本学期系统掌握数据库与操作系统原理",
    });
    expect(res2.created).toHaveLength(1);
    const overviewBefore = profile.getOverview();
    expect(overviewBefore.pendingCount).toBe(1);
    expect(overviewBefore.proposals.some((p) => p.status === "superseded")).toBe(true);

    // 采纳前可微调文案并置顶，随后进入跨课程快照与计划提示
    const accepted = profile.acceptProposal(res2.created[0]!.id, {
      content: "冲刺期末数据库与操作系统高分",
      pinned: true,
    });
    expect(accepted.proposal.status).toBe("accepted");
    expect(accepted.item?.source).toBe("extracted_confirmed");
    expect(accepted.item?.pinned).toBe(true);

    const snapshot = profile.buildGlobalProfileSnapshot();
    expect(snapshot?.items).toHaveLength(1);
    expect(snapshot?.items[0]?.content).toBe("冲刺期末数据库与操作系统高分");
    expect(profile.buildPlanProfileHints()).toEqual([
      "[长期目标] 冲刺期末数据库与操作系统高分",
    ]);
  });

  it("手动 CRUD 与忽略提案工作正常", () => {
    const { db } = createTempDatabase();
    const profile = new ProfileService(db);

    const item = profile.createItem({
      category: "constraint",
      key: "daily-time",
      content: "工作日每晚 90 分钟",
      pinned: true,
    });
    expect(item.source).toBe("manual");

    const updated = profile.updateItem(item.id, { content: "每晚 60–90 分钟", pinned: false });
    expect(updated.content).toBe("每晚 60–90 分钟");
    expect(updated.pinned).toBe(false);

    const archived = profile.updateItem(item.id, { status: "archived" });
    expect(archived.status).toBe("archived");
    expect(profile.buildGlobalProfileSnapshot()).toBeUndefined();

    profile.deleteItem(item.id);
    expect(profile.getOverview().items).toHaveLength(0);
  });

  it("PlanService.generatePlan 联动注入活跃全局 goal / constraint / background，无画像时不注入该段", async () => {
    const { db } = createTempDatabase();
    const config = createTestConfig();
    const profile = new ProfileService(db);
    const memory = new MemoryService({ db, config, fastChat: null });
    const course = createCourse(db, { name: "计算机网络" });
    const concept = memory.createManualConcept(course.id, {
      title: "TCP 拥塞控制",
      description: "慢启动与拥塞避免",
    });

    const aiReply = JSON.stringify({
      title: "网络冲刺计划",
      rationale: "优先巩固拥塞控制",
      phases: [
        {
          phaseTitle: "阶段一",
          items: [
            {
              title: "抽查 TCP 拥塞控制",
              taskKind: "review_concept",
              estimatedMinutes: 20,
              conceptId: concept.id,
            },
          ],
        },
      ],
    });

    const { client: clientNoProfile, calls: callsNoProfile } = createFakeChat(aiReply);
    const plansNoProfile = new PlanService({
      db,
      memory,
      profile,
      fastChat: clientNoProfile,
    });
    await plansNoProfile.generatePlan(course.id, {
      goal: "掌握传输层",
      targetDate: "2027-01-10",
      dailyMinutes: 60,
      paceMode: "normal",
      restWeekdays: [],
      restDates: [],
      useAi: true,
      preserveCompleted: false,
      date: "2026-12-27",
      tzOffset: -480,
    });
    expect(callsNoProfile).toHaveLength(1);
    const promptWithoutProfile = callsNoProfile[0]!.messages
      .map((m) => m.content)
      .join("\n");
    expect(promptWithoutProfile).not.toContain("学习者全局目标与长期约束参考");

    profile.createItem({
      category: "goal",
      key: "exam-goal",
      content: "期末冲刺计算机网络高分",
    });
    profile.createItem({
      category: "constraint",
      key: "night-time",
      content: "工作日每晚仅 60 分钟",
    });
    profile.createItem({
      category: "style",
      key: "code-lang",
      content: "示例优先 Java",
    });

    const { client: clientWithProfile, calls: callsWithProfile } = createFakeChat(aiReply);
    const plansWithProfile = new PlanService({
      db,
      memory,
      profile,
      fastChat: clientWithProfile,
    });
    await plansWithProfile.generatePlan(course.id, {
      goal: "掌握传输层",
      targetDate: "2027-01-10",
      dailyMinutes: 60,
      paceMode: "normal",
      restWeekdays: [],
      restDates: [],
      useAi: true,
      preserveCompleted: false,
      date: "2026-12-27",
      tzOffset: -480,
    });
    expect(callsWithProfile).toHaveLength(1);
    const promptWithProfile = callsWithProfile[0]!.messages
      .map((m) => m.content)
      .join("\n");
    expect(promptWithProfile).toContain("学习者全局目标与长期约束参考");
    expect(promptWithProfile).toContain("期末冲刺计算机网络高分");
    expect(promptWithProfile).toContain("工作日每晚仅 60 分钟");
    expect(promptWithProfile).not.toContain("示例优先 Java");
  });
});
