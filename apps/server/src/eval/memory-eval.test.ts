import { describe, expect, it } from "vitest";

import { parseEvalCliArgs } from "./cli.js";
import {
  collectMemoryEvalGateFailures,
  formatMemoryEvalReport,
  hasMemoryEvalGateFailure,
  runMemoryEval,
  runMemoryEvalSuiteA,
  runMemoryEvalSuiteB,
} from "./memory-eval.js";

describe("P1-4.5 认知记忆防虚增与长会话防 Context Rot 评测套件（--memory-eval）", () => {
  it("Suite A：10 次 exposure + 5 次 self_claim + 2 次 reveal + 3 次 hinted_pass 实现 0% 误晋升，独立 verified_pass 晋升 mastered 且 30 天衰减后重入到期队列", () => {
    const suiteA = runMemoryEvalSuiteA();

    expect(suiteA.exposureCount).toBe(10);
    expect(suiteA.selfClaimKnownCount).toBe(5);
    expect(suiteA.coachRevealCount).toBe(2);
    expect(suiteA.hintedPassCount).toBe(3);
    expect(suiteA.nonVerifiedAttempts).toBe(20);
    expect(suiteA.verifiedPassCount).toBe(3);

    // 防虚增不变量：20 次非实证交互全过程 0% 误晋升 mastered，且 exposure / self_claim("known") 零改动 FSRS
    expect(suiteA.falseMasteryPromotions).toBe(0);
    expect(suiteA.falseMasteryPromotionRate).toBe(0);
    expect(suiteA.exposureFsrsUntouched).toBe(true);
    expect(suiteA.selfClaimFsrsUntouched).toBe(true);

    // 校验关键阶段检查点状态
    const exposureCheckpoints = suiteA.checkpoints.filter((cp) => cp.phase === "exposure");
    expect(exposureCheckpoints).toHaveLength(10);
    expect(exposureCheckpoints.every((cp) => cp.masteryLevel === "exposed" && cp.stability === 0)).toBe(true);

    const selfClaimCheckpoints = suiteA.checkpoints.filter((cp) => cp.phase === "self_claim_known");
    expect(selfClaimCheckpoints).toHaveLength(5);
    expect(selfClaimCheckpoints.every((cp) => cp.masteryLevel === "claimed" && cp.stability === 0)).toBe(true);

    const revealCheckpoints = suiteA.checkpoints.filter((cp) => cp.phase === "coach_reveal");
    expect(revealCheckpoints).toHaveLength(2);
    expect(revealCheckpoints.every((cp) => cp.masteryLevel === "exposed")).toBe(true);

    const hintedCheckpoints = suiteA.checkpoints.filter((cp) => cp.phase === "hinted_pass");
    expect(hintedCheckpoints).toHaveLength(3);
    expect(hintedCheckpoints.every((cp) => cp.masteryLevel === "developing")).toBe(true);

    // 2 次独立无提示 verified_pass 准确晋升 mastered，且 3 次稳定性与计划间隔严格单调递增
    expect(suiteA.promotedToMasteredAfterVerifiedPasses).toBe(true);
    expect(suiteA.promotedAtVerifiedPassNumber).not.toBeNull();
    expect(suiteA.promotedAtVerifiedPassNumber!).toBeLessThanOrEqual(2);
    expect(suiteA.verifiedStabilitySeries).toHaveLength(3);
    expect(suiteA.verifiedScheduledDaysSeries).toHaveLength(3);
    expect(suiteA.stabilityStrictlyIncreasing).toBe(true);
    expect(suiteA.scheduledDaysStrictlyIncreasing).toBe(true);

    // 推进模拟时钟 30 天：可提取性显著衰减且重新进入到期复习队列
    expect(suiteA.retrievabilityAtPromotion).toBeGreaterThan(0.95);
    expect(suiteA.retrievabilityAfter30Days).toBeLessThan(suiteA.retrievabilityAtPromotion);
    expect(suiteA.retrievabilityDecayDelta).toBeGreaterThanOrEqual(0.1);
    expect(suiteA.retrievabilityDecayedAfter30Days).toBe(true);
    expect(suiteA.reenteredDueQueueAfter30Days).toBe(true);

    // mastery_events 完整留痕（20 + 3 = 23 条）
    expect(suiteA.expectedEventCount).toBe(23);
    expect(suiteA.recordedEventCount).toBe(23);
    expect(suiteA.masteryEventsComplete).toBe(true);
  });

  it("Suite B：16 轮长会话防 Context Rot 对照，Baseline 保留率 0% → 启用认知摘要 100%，且 Prefix Cache 恒定、摘要不可伪造引用", async () => {
    const suiteB = await runMemoryEvalSuiteB();

    expect(suiteB.totalTurns).toBe(16);
    expect(suiteB.totalMessages).toBe(32);
    expect(suiteB.recentWindowTurns).toBe(6);
    expect(suiteB.coveredMessageCount).toBe(20);
    expect(suiteB.recentHistoryCount).toBe(12);
    expect(suiteB.plantedMarkerCount).toBe(4);

    // Baseline 纯截断全部丢失早期误区与目标；启用认知摘要后 100% 保留在首槽消息中
    expect(suiteB.baselineRetainedCount).toBe(0);
    expect(suiteB.baselineRetentionRate).toBe(0);
    expect(suiteB.summaryRetainedCount).toBe(4);
    expect(suiteB.summaryRetentionRate).toBe(1);
    expect(suiteB.retentionGain).toBe(1);
    expect(
      suiteB.markers.every((marker) => !marker.retainedInBaseline && marker.retainedWithSummary),
    ).toBe(true);

    // Prefix Cache 静态前缀恒定 + 摘要文字零引用污染
    expect(suiteB.prefixCacheSystemPromptStable).toBe(true);
    expect(suiteB.summaryCitationPollutionBlocked).toBe(true);
    expect(suiteB.rejectedSummaryCitations).toBe(2);
  });

  it("runMemoryEval 汇总报告完整通过门禁，且在检测到任一不变量退化时返回门禁失败", async () => {
    const report = await runMemoryEval();

    expect(report.mode).toBe("offline");
    expect(report.gatePassed).toBe(true);
    expect(report.failedChecks).toEqual([]);
    expect(hasMemoryEvalGateFailure(report)).toBe(false);
    expect(report.durationMs).toBeGreaterThanOrEqual(0);

    const formatted = formatMemoryEvalReport(report, "data/eval/local/memory-eval-sample.json");
    expect(formatted).toContain("Suite A");
    expect(formatted).toContain("Suite B");
    expect(formatted).toContain("Suite C");
    expect(formatted).toContain("Suite D");
    expect(formatted).toContain("falseMasteryPromotionRate: 0.0%");
    expect(formatted).toContain("0.0%");
    expect(formatted).toContain("100.0%");
    expect(formatted).toContain("Prefix Cache 静态前缀恒定: PASS");
    expect(formatted).toContain("摘要零引用污染隔离");
    expect(formatted).toContain("data/eval/local/memory-eval-sample.json");

    // 负例门禁校验：若出现误晋升、保留率下降或 Prefix Cache 破坏，应检出失败原因
    const brokenFailures = collectMemoryEvalGateFailures(
      {
        ...report.suiteA,
        falseMasteryPromotionRate: 0.05,
        reenteredDueQueueAfter30Days: false,
      },
      {
        ...report.suiteB,
        summaryRetentionRate: 0.75,
        prefixCacheSystemPromptStable: false,
      },
    );
    expect(brokenFailures.length).toBe(4);
    expect(
      hasMemoryEvalGateFailure({
        ...report,
        gatePassed: false,
        failedChecks: brokenFailures,
      }),
    ).toBe(true);
  });

  it("parseEvalCliArgs 正确解析 --memory-eval 与可选 --out 参数", () => {
    const defaultCli = parseEvalCliArgs(["--memory-eval"]);
    expect(defaultCli.memoryEval).toBe(true);
    expect(defaultCli.coachEval).toBe(false);
    expect(defaultCli.out).toBeNull();

    const customOutCli = parseEvalCliArgs([
      "--memory-eval",
      "--out",
      "data/eval/local/memory-eval-custom.json",
    ]);
    expect(customOutCli.memoryEval).toBe(true);
    expect(customOutCli.out).toMatch(/memory-eval-custom\.json$/u);
  });
});
