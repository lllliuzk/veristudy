import { describe, expect, it } from "vitest";

import { defaultCoachConfig, type CoachConfig } from "../config/schema.js";
import type { ChatRequest, ChatResponse, ChatStreamChunk, LlmClient } from "../llm/types.js";
import {
  buildSafeCoachFallback,
  computeNextCoachState,
  evaluateCoachDraft,
  parseCriticResponse,
  resolveCoachAction,
  runCoachRuleChecks,
  type CoachStateSnapshot,
} from "./coach.js";

const CONFIG: CoachConfig = { ...defaultCoachConfig };

function makeScriptedChat(
  responder: (req: ChatRequest, callIndex: number) => Promise<string> | string,
): LlmClient & { calls: ChatRequest[] } {
  const calls: ChatRequest[] = [];
  return {
    role: "chat",
    model: "mock-fast-critic",
    calls,
    async chat(request: ChatRequest): Promise<ChatResponse> {
      const index = calls.length;
      calls.push(request);
      const content = await responder(request, index);
      return { content, model: "mock-fast-critic" };
    },
    async *chatStream(): AsyncIterable<ChatStreamChunk> {
      yield { type: "done" };
    },
  };
}

describe("resolveCoachAction（显式动作与自然语言逃生阀）", () => {
  it("显式 coachAction 优先于消息文本", () => {
    expect(resolveCoachAction("直接看解析", "hint")).toBe("hint");
    expect(resolveCoachAction("给点提示", "reveal")).toBe("reveal");
    expect(resolveCoachAction("随便一句话", "reset")).toBe("reset");
    expect(resolveCoachAction("直接看解析", "answer")).toBe("answer");
  });

  it("自然语言短语准确映射到 hint / reveal，不误伤常规作答", () => {
    expect(resolveCoachAction("给点提示")).toBe("hint");
    expect(resolveCoachAction("能给个提示吗？")).toBe("hint");
    expect(resolveCoachAction("提示一下")).toBe("hint");
    expect(resolveCoachAction("give me a hint")).toBe("hint");

    expect(resolveCoachAction("直接看解析")).toBe("reveal");
    expect(resolveCoachAction("直接告诉我答案！")).toBe("reveal");
    expect(resolveCoachAction("我不会了，直接讲")).toBe("reveal");
    expect(resolveCoachAction("reveal")).toBe("reveal");

    // 常规作答里顺带提到“答案”或“提示”不应误触发逃生阀
    expect(resolveCoachAction("我觉得答案应该是 O(log n)，因为每次折半")).toBe("answer");
    expect(resolveCoachAction("根据刚才的提示，是不是通过 ReadView 的 m_ids 判断？")).toBe("answer");
  });
});

describe("computeNextCoachState（六阶段状态机转移）", () => {
  const initial: CoachStateSnapshot = {
    stage: "diagnose",
    stuckCount: 0,
    hintCount: 0,
    stretchCount: 0,
    usedEscapeHatch: false,
    lastOutcome: null,
  };

  it("首轮提问保持 diagnose，第二轮提问入 probe", () => {
    const turn1 = computeNextCoachState(initial, {
      action: "answer",
      assessment: "asking_question",
      config: CONFIG,
      isInitialTurn: true,
    });
    expect(turn1).toMatchObject({
      stage: "diagnose",
      stuckCount: 0,
      revealCitations: false,
    });

    const turn2 = computeNextCoachState(turn1, {
      action: "answer",
      assessment: "asking_question",
      config: CONFIG,
      isInitialTurn: false,
    });
    expect(turn2).toMatchObject({
      stage: "probe",
      stuckCount: 0,
      revealCitations: false,
    });
  });

  it("连续 2 次卡壳自动转 hint 并累加 hintCount", () => {
    const miss1 = computeNextCoachState(initial, {
      action: "answer",
      assessment: "incorrect",
      config: CONFIG,
    });
    expect(miss1).toMatchObject({
      stage: "probe",
      stuckCount: 1,
      hintCount: 0,
      revealCitations: false,
    });

    const miss2 = computeNextCoachState(miss1, {
      action: "answer",
      assessment: "partial",
      config: CONFIG,
    });
    expect(miss2).toMatchObject({
      stage: "hint",
      stuckCount: 2,
      hintCount: 1,
      revealCitations: false,
    });
  });

  it("答对核心思路先转 stretch（仅一次），再次答对转 resolved 并区分 verified_pass / hinted_pass", () => {
    const stretched = computeNextCoachState(
      { ...initial, stage: "probe", stuckCount: 1 },
      { action: "answer", assessment: "correct", config: CONFIG },
    );
    expect(stretched).toMatchObject({
      stage: "stretch",
      stuckCount: 0,
      stretchCount: 1,
      revealCitations: false,
    });

    const verifiedPass = computeNextCoachState(stretched, {
      action: "answer",
      assessment: "correct",
      config: CONFIG,
    });
    expect(verifiedPass).toMatchObject({
      stage: "resolved",
      lastOutcome: "verified_pass",
      usedEscapeHatch: false,
      revealCitations: true,
    });

    // 若之前用过提示或逃生阀，通关结果为 hinted_pass
    const hintedStretch = computeNextCoachState(
      { ...initial, stage: "hint", stuckCount: 2, hintCount: 1, usedEscapeHatch: true },
      { action: "answer", assessment: "correct", config: CONFIG },
    );
    const hintedPass = computeNextCoachState(hintedStretch, {
      action: "answer",
      assessment: "correct",
      config: CONFIG,
    });
    expect(hintedPass).toMatchObject({
      stage: "resolved",
      lastOutcome: "hinted_pass",
      usedEscapeHatch: true,
      revealCitations: true,
    });

    // 关闭 enableStretch 时答对直接 resolved
    const directPass = computeNextCoachState(
      { ...initial, stage: "probe" },
      {
        action: "answer",
        assessment: "correct",
        config: { ...CONFIG, enableStretch: false },
      },
    );
    expect(directPass).toMatchObject({
      stage: "resolved",
      lastOutcome: "verified_pass",
      revealCitations: true,
    });
  });

  it("hint / reveal 逃生阀与 reset 准确更新标志位", () => {
    const hinted = computeNextCoachState(initial, { action: "hint", config: CONFIG });
    expect(hinted).toMatchObject({
      stage: "hint",
      hintCount: 1,
      usedEscapeHatch: true,
      revealCitations: false,
    });

    const revealed = computeNextCoachState(hinted, { action: "reveal", config: CONFIG });
    expect(revealed).toMatchObject({
      stage: "revealed",
      usedEscapeHatch: true,
      lastOutcome: "revealed",
      revealCitations: true,
    });

    const reset = computeNextCoachState(revealed, { action: "reset", config: CONFIG });
    expect(reset).toEqual({
      stage: "diagnose",
      stuckCount: 0,
      hintCount: 0,
      stretchCount: 0,
      usedEscapeHatch: false,
      lastOutcome: null,
      revealCitations: false,
    });
  });
});

describe("runCoachRuleChecks（确定性规则预检）", () => {
  const hiddenChunks = [
    {
      text: "梯度下降法通过计算目标函数关于参数的负梯度方向来迭代更新权重，学习率过大会导致在极小值附近震荡甚至发散。",
    },
  ];

  it("合法单问短引导通过；代码块与 URL 中的问号不误判", () => {
    const clean =
      "你可以先看看 `const lr = ok ? 0.1 : 0.01;` 或参考 https://example.com?a=1&b=2，你觉得步长太大时会发生什么？";
    expect(runCoachRuleChecks(clean, hiddenChunks, CONFIG)).toEqual({
      pass: true,
      violations: [],
    });
  });

  it("拦截多问号、超长/泄底标头、35 字原文直抄与残留 cite 标记", () => {
    const multi = runCoachRuleChecks("步长太大有什么问题？那步长太小又会怎样？", hiddenChunks, CONFIG);
    expect(multi.pass).toBe(false);
    expect(multi.violations).toContain("multi_question");

    const tooLong = runCoachRuleChecks("讲".repeat(361) + "？", hiddenChunks, CONFIG);
    expect(tooLong.pass).toBe(false);
    expect(tooLong.violations).toContain("too_long_lecture");

    const leakHeader = runCoachRuleChecks("标准答案：沿着负梯度方向更新。明白了吗？", hiddenChunks, CONFIG);
    expect(leakHeader.pass).toBe(false);
    expect(leakHeader.violations).toContain("too_long_lecture");

    const copied = runCoachRuleChecks(
      "其实梯度下降法通过计算目标函数关于参数的负梯度方向来迭代更新权重学习率过大会导致在极小值附近震荡，你怎么看？",
      hiddenChunks,
      CONFIG,
    );
    expect(copied.pass).toBe(false);
    expect(copied.violations).toContain("direct_quote_leak");

    const strayCite = runCoachRuleChecks(
      "请思考一下更新方向。[[cite:ch_1|负梯度方向]]",
      hiddenChunks,
      CONFIG,
    );
    expect(strayCite.pass).toBe(false);
    expect(strayCite.violations).toContain("direct_quote_leak");
  });

  it("全部安全兜底模板本身都能通过规则预检", () => {
    for (const stage of ["diagnose", "probe", "hint", "stretch"] as const) {
      const fb = buildSafeCoachFallback(stage, null);
      expect(runCoachRuleChecks(fb, hiddenChunks, CONFIG).pass).toBe(true);
    }
    const incorrectFb = buildSafeCoachFallback("probe", "incorrect");
    expect(runCoachRuleChecks(incorrectFb, hiddenChunks, CONFIG).pass).toBe(true);
  });
});

describe("evaluateCoachDraft（Pedagogical Critic 与重写/兜底闭环）", () => {
  const hiddenChunks = [{ text: "MVCC 通过 ReadView 与 undo log 版本链实现快照读。" }];

  it("解析带围栏的 Critic JSON 并在非法输入时返回 null", () => {
    const parsed = parseCriticResponse(
      '```json\n{"pass":false,"violations":["empty_praise"],"studentAssessment":"incorrect","shouldAdvanceTo":"probe","reason":"答错仍夸奖"}\n```',
    );
    expect(parsed).toEqual({
      pass: false,
      violations: ["empty_praise"],
      studentAssessment: "incorrect",
      shouldAdvanceTo: "probe",
      reason: "答错仍夸奖",
    });
    expect(parseCriticResponse("not json")).toBeNull();
  });

  it("发现泄底/敷衍表扬时触发重写，重写通过后返回新文案", async () => {
    const fastChat = makeScriptedChat((_req, index) => {
      if (index === 0) {
        return JSON.stringify({
          pass: false,
          violations: ["empty_praise", "answer_leakage"],
          studentAssessment: "incorrect",
          shouldAdvanceTo: "probe",
          reason: "学生答错了但草稿还在夸奖并直接给出了 ReadView 结论",
        });
      }
      if (index === 1) {
        return "方向还有一点偏差：事务并发读旧版本时，数据历史版本存放在哪里？";
      }
      return JSON.stringify({
        pass: true,
        violations: [],
        studentAssessment: "incorrect",
        shouldAdvanceTo: "probe",
        reason: "ok",
      });
    });

    const result = await evaluateCoachDraft({
      fastChat,
      stage: "probe",
      studentMessage: "我觉得 MVCC 是靠 redo log 保存旧版本的",
      hiddenChunks,
      hiddenEvidenceText: hiddenChunks[0]!.text,
      draft: "太棒了！不过其实是通过 ReadView 与 undo log 实现的。你懂了吗？",
      config: CONFIG,
    });

    expect(result.passedFirstTry).toBe(false);
    expect(result.rewrites).toBe(1);
    expect(result.fallbackUsed).toBe(false);
    expect(result.studentAssessment).toBe("incorrect");
    expect(result.violations).toEqual(["empty_praise", "answer_leakage"]);
    expect(result.finalText).toBe("方向还有一点偏差：事务并发读旧版本时，数据历史版本存放在哪里？");
  });

  it("重写达 maxRewrites 上限仍未通过时退回确定性安全单问兜底", async () => {
    const fastChat = makeScriptedChat((_req, index) => {
      if (index % 2 === 0) {
        return JSON.stringify({
          pass: false,
          violations: ["answer_leakage"],
          studentAssessment: "incorrect",
          shouldAdvanceTo: "probe",
          reason: "依然泄露答案",
        });
      }
      return "标准答案就是 ReadView 加 undo log！明白了吗？还有问题吗？";
    });

    const result = await evaluateCoachDraft({
      fastChat,
      stage: "probe",
      studentMessage: "不知道",
      hiddenChunks,
      hiddenEvidenceText: hiddenChunks[0]!.text,
      draft: "标准答案就是 ReadView！明白了吗？",
      config: { ...CONFIG, maxRewrites: 2 },
    });

    expect(result.passedFirstTry).toBe(false);
    expect(result.rewrites).toBe(2);
    expect(result.fallbackUsed).toBe(true);
    expect(runCoachRuleChecks(result.finalText, hiddenChunks, CONFIG).pass).toBe(true);
  });

  it("fastChat 抛错或返回非法 JSON 时平滑降级为规则预检，不崩溃", async () => {
    const failingChat = makeScriptedChat(() => {
      throw new Error("upstream 502");
    });

    const okResult = await evaluateCoachDraft({
      fastChat: failingChat,
      stage: "diagnose",
      studentMessage: "请辅导我理解 MVCC",
      hiddenChunks,
      hiddenEvidenceText: hiddenChunks[0]!.text,
      draft: "在展开之前，你先说说并发读写同一行数据时最核心的冲突是什么？",
      config: CONFIG,
    });
    expect(okResult.degraded).toBe(true);
    expect(okResult.fallbackUsed).toBe(false);
    expect(okResult.finalText).toContain("最核心的冲突是什么？");

    const badDraftResult = await evaluateCoachDraft({
      fastChat: failingChat,
      stage: "probe",
      studentMessage: "请辅导我",
      hiddenChunks,
      hiddenEvidenceText: hiddenChunks[0]!.text,
      draft: "第一问是什么？第二问又是什么？",
      config: CONFIG,
    });
    expect(badDraftResult.degraded).toBe(true);
    expect(badDraftResult.fallbackUsed).toBe(true);
    expect(runCoachRuleChecks(badDraftResult.finalText, hiddenChunks, CONFIG).pass).toBe(true);
  });

  it("P1.5 Stage 2（I-33 / ADR-025）：放行同考点自然递进双问句，继续拦截编号/换行/跨考点多问", () => {
    const progressive1 = "如果是随机写呢？此时磁头寻道会发生什么？";
    expect(runCoachRuleChecks(progressive1, hiddenChunks, CONFIG)).toEqual({
      pass: true,
      violations: [],
    });

    const progressive2 = "如果把索引换成 B+ 树呢？它的叶子节点会怎么组织？";
    expect(runCoachRuleChecks(progressive2, hiddenChunks, CONFIG)).toEqual({
      pass: true,
      violations: [],
    });

    // 换行独立多问、编号列表多问、3 问号、跨考点并列双问仍必须拦截
    expect(
      runCoachRuleChecks("如果是随机写呢？\n此时磁头寻道会发生什么？", hiddenChunks, CONFIG)
        .violations,
    ).toContain("multi_question");
    expect(
      runCoachRuleChecks("1. 随机写怎么工作？2. 顺序写怎么工作？", hiddenChunks, CONFIG).violations,
    ).toContain("multi_question");
    expect(
      runCoachRuleChecks("如果是随机写呢？此时磁头寻道怎么变？另外 SSD 会怎样？", hiddenChunks, CONFIG)
        .violations,
    ).toContain("multi_question");
    expect(
      runCoachRuleChecks("你明白了吗？另外磁盘预读怎么工作？", hiddenChunks, CONFIG).violations,
    ).toContain("multi_question");
  });

  it("P1.5 Stage 2（I-33 / ADR-025）：evaluateCoachDraft 将上一轮考题、近期对话摘要与概念考核点传入 Critic 实现知题判卷", async () => {
    const fastChat = makeScriptedChat((req) => {
      const userPrompt = req.messages.find((m) => m.role === "user")?.content ?? "";
      // 只有当 Critic 收到上一轮考题上下文时才准确判 correct
      const hasPrevQuestion = userPrompt.includes("版本链存放在哪一种日志里");
      const hasCheckpoints = userPrompt.includes("区分 RC 与 RR");
      return JSON.stringify({
        pass: true,
        violations: [],
        studentAssessment: hasPrevQuestion && hasCheckpoints ? "correct" : "partial",
        shouldAdvanceTo: hasPrevQuestion ? "stretch" : "probe",
        reason: hasPrevQuestion ? "对照上一轮考题判定学生回答准确" : "缺少考题上下文",
      });
    });

    const result = await evaluateCoachDraft({
      fastChat,
      stage: "probe",
      studentMessage: "undo log",
      previousCoachQuestion: "快照读用来回溯旧行数据的版本链存放在哪一种日志里？",
      recentTurnsSummary: "学生：抽查 MVCC\n教练：快照读用来回溯旧行数据的版本链存放在哪一种日志里？",
      conceptCheckpoints: "MVCC 与 ReadView：区分 RC 与 RR 下 ReadView 的创建时机",
      hiddenChunks,
      hiddenEvidenceText: hiddenChunks[0]!.text,
      draft: "答对了核心日志。如果换成 RR 隔离级别，ReadView 会被创建几次？",
      config: CONFIG,
    });

    expect(result.passedFirstTry).toBe(true);
    expect(result.studentAssessment).toBe("correct");
    expect(fastChat.calls).toHaveLength(1);
    const sentUser = fastChat.calls[0]!.messages.find((m) => m.role === "user")?.content ?? "";
    expect(sentUser).toContain("上一轮教练提出的问题");
    expect(sentUser).toContain("近期对话摘要");
    expect(sentUser).toContain("绑定概念考核点");
  });
});
