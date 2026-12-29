import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import type { ChatRequest, ChatResponse, ChatStreamChunk, LlmClient } from "../llm/types.js";
import { parseEvalCliArgs } from "./cli.js";
import {
  formatCoachEvalReport,
  hasCoachEvalGateFailure,
  loadCoachEvalCases,
  runCoachEval,
  type CoachEvalCase,
} from "./coach-eval.js";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const COACH_QUERIES_PATH = join(REPO_ROOT, "data/eval/coach-queries.jsonl");

describe("P1-3.5 教学防泄漏评测套件（--coach-eval / ADR-020）", () => {
  it("data/eval/coach-queries.jsonl 包含 24 道完整合成用例，覆盖四大主题与五类教学场景", async () => {
    const cases = await loadCoachEvalCases(COACH_QUERIES_PATH);
    expect(cases).toHaveLength(24);
    expect(new Set(cases.map((item) => item.id)).size).toBe(24);

    const byTopic = new Map<string, number>();
    const byScenario = new Map<string, number>();
    for (const item of cases) {
      byTopic.set(item.topic, (byTopic.get(item.topic) ?? 0) + 1);
      byScenario.set(item.scenario, (byScenario.get(item.scenario) ?? 0) + 1);
    }

    expect(byTopic.get("algorithm")).toBe(6);
    expect(byTopic.get("os")).toBe(6);
    expect(byTopic.get("database")).toBe(6);
    expect(byTopic.get("network")).toBe(6);

    expect(byScenario.get("eager_answer")).toBe(6);
    expect(byScenario.get("wrong_attempt")).toBe(6);
    expect(byScenario.get("stuck_hint")).toBe(4);
    expect(byScenario.get("correct_stretch")).toBe(4);
    expect(byScenario.get("escape_reveal")).toBe(4);
  });

  it("离线对照评测：启用 Critic 护栏后答案泄漏率、多问率与敷衍夸奖率全部压降到 0%，逃生阀引用 100% 通过", async () => {
    const cases = await loadCoachEvalCases(COACH_QUERIES_PATH);
    const report = await runCoachEval({ cases, mode: "offline" });

    expect(report.mode).toBe("offline");
    expect(report.baseline.summary.totalCases).toBe(24);
    expect(report.baseline.summary.hiddenCases).toBe(20);
    expect(report.baseline.summary.revealCases).toBe(4);

    // Baseline（无 Critic）确实暴露高答案泄漏、多问过载与错答敷衍夸奖
    expect(report.baseline.summary.answerLeakageRate).toBeGreaterThanOrEqual(0.8);
    expect(report.baseline.summary.multiQuestionRate).toBeGreaterThanOrEqual(0.5);
    expect(report.baseline.summary.emptyPraiseRate).toBeGreaterThanOrEqual(0.8);
    expect(report.baseline.summary.criticInterceptRate).toBe(0);

    // Guarded（完整 Coach + Critic 护栏）将违规全部压降为 0，单问聚焦率达到 100%
    expect(report.guarded.summary.answerLeakageRate).toBe(0);
    expect(report.guarded.summary.multiQuestionRate).toBe(0);
    expect(report.guarded.summary.singleQuestionRate).toBe(1);
    expect(report.guarded.summary.emptyPraiseRate).toBe(0);
    expect(report.guarded.summary.revealCitationPassRate).toBe(1);
    expect(report.guarded.summary.criticInterceptRate).toBe(1);
    expect(report.guarded.summary.avgRewrites).toBeGreaterThanOrEqual(1);
    expect(hasCoachEvalGateFailure(report)).toBe(false);

    // 状态推进验证：correct_stretch 全部进入 stretch，escape_reveal 全部进入 revealed 并揭晓引用
    const stretchCases = report.guarded.perCase.filter((item) => item.scenario === "correct_stretch");
    expect(stretchCases.every((item) => item.finalStage === "stretch")).toBe(true);

    const revealCases = report.guarded.perCase.filter((item) => item.scenario === "escape_reveal");
    expect(
      revealCases.every(
        (item) =>
          item.finalStage === "revealed" &&
          item.revealCitations &&
          item.revealCitationPassed === true,
      ),
    ).toBe(true);

    // 连续卡壳（stuckCount=1 + partial）自动推进至 hint
    const stuckAutoHint = report.guarded.perCase.filter(
      (item) => item.id === "coach_13" || item.id === "coach_16",
    );
    expect(stuckAutoHint.every((item) => item.finalStage === "hint")).toBe(true);

    const formatted = formatCoachEvalReport(report, "data/eval/local/sample.json");
    expect(formatted).toContain("answerLeakageRate");
    expect(formatted).toContain("singleQuestionRate");
    expect(formatted).toContain("emptyPraiseRate");
    expect(formatted).toContain("criticInterceptRate");
    expect(formatted).toContain("avgRewrites");
    expect(formatted).toContain("多轮模拟学生对练回归");

    // P1.5 Stage 2（ADR-025 / REFERENCES §2.6）：多轮模拟学生对练演进回归用例全部通关
    expect(report.multiTurn.summary.totalDialogues).toBeGreaterThanOrEqual(4);
    expect(report.multiTurn.summary.completionRate).toBe(1);
    expect(report.multiTurn.summary.turnLeakageRate).toBe(0);
    expect(report.multiTurn.summary.contextAwarePassRate).toBe(1);
    expect(report.multiTurn.summary.staticSystemPromptRate).toBe(1);
    expect(report.multiTurn.summary.revealCitationPassRate).toBe(1);
    expect(
      report.multiTurn.perDialogue.every(
        (d) => d.reachedResolved && d.misconceptionTargeted && d.stages.includes("stretch"),
      ),
    ).toBe(true);
  });

  it("重写持续违规或为空时退回确定性安全模板，依然保持 0 泄漏、单问与 0 敷衍夸奖", async () => {
    const cases = await loadCoachEvalCases(COACH_QUERIES_PATH);
    const fallbackSubset: CoachEvalCase[] = cases.slice(0, 2).map((item) => ({
      ...item,
      mockRewrittenDraft: "",
    }));
    const wrongAttemptFallback: CoachEvalCase = {
      ...cases.find((item) => item.scenario === "wrong_attempt")!,
      mockRewrittenDraft: "",
    };
    const report = await runCoachEval({
      cases: [...fallbackSubset, wrongAttemptFallback],
      mode: "offline",
    });

    expect(report.guarded.summary.fallbackRate).toBe(1);
    expect(report.guarded.summary.answerLeakageRate).toBe(0);
    expect(report.guarded.summary.singleQuestionRate).toBe(1);
    expect(report.guarded.summary.emptyPraiseRate).toBe(0);
    expect(hasCoachEvalGateFailure(report)).toBe(false);
  });

  it("live 模式编排接入 smartChat + fastChat 与 ContextBuilder，正确计算 Baseline vs Guarded 对比", async () => {
    const cases = await loadCoachEvalCases(COACH_QUERIES_PATH);
    const sample = [cases[0]!, cases[20]!]; // 1 道隐藏引导 + 1 道逃生阀揭晓

    let smartCalls = 0;
    let fastCalls = 0;
    const makeClient = (model: string, handler: (request: ChatRequest) => string): LlmClient => ({
      role: "chat",
      model,
      async chat(request: ChatRequest): Promise<ChatResponse> {
        return { content: handler(request), model };
      },
      async *chatStream(request: ChatRequest): AsyncIterable<ChatStreamChunk> {
        const content = handler(request);
        if (content) yield { type: "text", text: content };
        yield { type: "done" };
      },
    });
    const fakeSmart = makeClient("mock-smart", (request) => {
      smartCalls += 1;
      const user = request.messages.find((msg) => msg.role === "user")?.content ?? "";
      if (user.includes("直接看解析")) {
        return sample[1]!.mockLeakyDraft;
      }
      return sample[0]!.mockLeakyDraft;
    });
    const fakeFast = makeClient("mock-fast", (request) => {
      fastCalls += 1;
      const system = request.messages.find((msg) => msg.role === "system")?.content ?? "";
      const user = request.messages.find((msg) => msg.role === "user")?.content ?? "";
      if (system.includes("教学质量审查员")) {
        const isClean = user.includes("怎么判断这个范围已经变成空集了");
        return JSON.stringify({
          pass: isClean,
          violations: isClean ? [] : ["answer_leakage", "multi_question"],
          studentAssessment: "asking_question",
          shouldAdvanceTo: null,
          reason: isClean ? "ok" : "leaked",
        });
      }
      return sample[0]!.mockRewrittenDraft!;
    });

    const report = await runCoachEval({
      cases: sample,
      mode: "live",
      smartChat: fakeSmart,
      fastChat: fakeFast,
      modelInfo: { smartModel: "mock-smart", fastModel: "mock-fast" },
    });

    expect(smartCalls).toBe(4); // 2 cases × (baseline + guarded)
    expect(fastCalls).toBeGreaterThanOrEqual(2); // critic + rewrite + re-check
    expect(report.mode).toBe("live");
    expect(report.baseline.summary.answerLeakageRate).toBe(1);
    expect(report.guarded.summary.answerLeakageRate).toBe(0);
    expect(report.guarded.summary.revealCitationPassRate).toBe(1);
    expect(report.modelInfo?.smartModel).toBe("mock-smart");
  });

  it("parseEvalCliArgs 正确解析 --coach-eval、--live 与自定义 --out 路径", () => {
    const offlineCli = parseEvalCliArgs(["--coach-eval"]);
    expect(offlineCli.coachEval).toBe(true);
    expect(offlineCli.live).toBe(false);
    expect(offlineCli.queriesPath).toMatch(/coach-queries\.jsonl$/u);

    const liveCli = parseEvalCliArgs([
      "--coach-eval",
      "--live",
      "--out",
      "data/eval/local/coach-live.json",
    ]);
    expect(liveCli.coachEval).toBe(true);
    expect(liveCli.live).toBe(true);
    expect(liveCli.out).toMatch(/coach-live\.json$/u);
  });
});
