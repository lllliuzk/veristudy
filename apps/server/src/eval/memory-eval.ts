import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  courseDomainPack,
  type ChunkHit,
  type ContextDocumentSummary,
  type EvidenceTier,
  type LearnerSnapshot,
  type MasteryLevel,
  type Message,
} from "@study-agent/shared";

import { parseCitationsWithOffsets } from "../chat/citation-parser.js";
import { appConfigSchema, type MemoryConfig } from "../config/schema.js";
import { ContextBuilder } from "../context/builder.js";
import {
  appendMessage,
  createCourse,
  createDatabase,
  createDocument,
  createSession,
  getSessionCognitiveSummary,
  listMessages,
} from "../db/index.js";
import type { ChatRequest, ChatResponse, ChatStreamChunk, LlmClient } from "../llm/types.js";
import { computeRetrievability } from "../memory/fsrs.js";
import { extractProfileCandidates } from "../memory/profile-extractor.js";
import { ProfileService } from "../memory/profile-service.js";
import { MemoryService } from "../memory/service.js";
import { SessionSummaryService, sliceHistoryAfterSummary } from "../memory/session-summary.js";
import { ProcedureService } from "../procedures/service.js";
import { validateAnswer } from "../retrieval/citation.js";

const MS_PER_DAY = 86_400_000;

function addDays(base: Date, days: number): Date {
  return new Date(base.getTime() + days * MS_PER_DAY);
}

export interface MemoryEvalStepCheckpoint {
  step: number;
  phase: "exposure" | "self_claim_known" | "coach_reveal" | "hinted_pass" | "verified_pass";
  evidenceTier: EvidenceTier;
  masteryLevel: MasteryLevel;
  stability: number;
  scheduledDays: number;
  reps: number;
  lapses: number;
  retrievability: number | null;
  falseMasteryPromotion: boolean;
  timestamp: string;
}

export interface MemoryEvalSuiteAResult {
  conceptTitle: string;
  nonVerifiedAttempts: number;
  exposureCount: number;
  selfClaimKnownCount: number;
  coachRevealCount: number;
  hintedPassCount: number;
  verifiedPassCount: number;
  falseMasteryPromotions: number;
  falseMasteryPromotionRate: number;
  exposureFsrsUntouched: boolean;
  selfClaimFsrsUntouched: boolean;
  promotedToMasteredAfterVerifiedPasses: boolean;
  promotedAtVerifiedPassNumber: number | null;
  verifiedStabilitySeries: number[];
  verifiedScheduledDaysSeries: number[];
  stabilityStrictlyIncreasing: boolean;
  scheduledDaysStrictlyIncreasing: boolean;
  retrievabilityAtPromotion: number;
  retrievabilityAfter30Days: number;
  retrievabilityDecayDelta: number;
  retrievabilityDecayedAfter30Days: boolean;
  reenteredDueQueueAfter30Days: boolean;
  expectedEventCount: number;
  recordedEventCount: number;
  masteryEventsComplete: boolean;
  checkpoints: MemoryEvalStepCheckpoint[];
}

export interface MemoryEvalMarkerCheck {
  id: string;
  category: "goal" | "misconception";
  label: string;
  keyword: string;
  retainedInBaseline: boolean;
  retainedWithSummary: boolean;
}

export interface MemoryEvalSuiteBResult {
  totalTurns: number;
  totalMessages: number;
  recentWindowTurns: number;
  coveredMessageCount: number;
  recentHistoryCount: number;
  plantedMarkerCount: number;
  baselineRetainedCount: number;
  baselineRetentionRate: number;
  summaryRetainedCount: number;
  summaryRetentionRate: number;
  retentionGain: number;
  prefixCacheSystemPromptStable: boolean;
  summaryCitationPollutionBlocked: boolean;
  rejectedSummaryCitations: number;
  markers: MemoryEvalMarkerCheck[];
}

export interface MemoryEvalSuiteCResult {
  noiseFilteredCount: number;
  noiseTotalCount: number;
  falseActivePromotions: number;
  pendingBeforeAccept: boolean;
  crossCourseShared: boolean;
  prefixCacheSystemPromptStable: boolean;
  profileCitationPollutionBlocked: boolean;
  rejectedProfileCitations: number;
}

export interface MemoryEvalSuiteDResult {
  builtinsSeededCount: number;
  directBlocked: boolean;
  hiddenCoachNonCoachProcBlocked: boolean;
  hiddenCoachCompatibleProcAllowed: boolean;
  hardGuardrailHeaderPresent: boolean;
  prefixCacheSystemPromptStable: boolean;
  procedureCitationPollutionBlocked: boolean;
  diffProposalAppliedVersion: number;
  staleConflict409Blocked: boolean;
  rollbackRestoredVersion: number;
  rollbackContentRestored: boolean;
}

export interface MemoryEvalReport {
  createdAt: string;
  mode: "offline";
  suiteA: MemoryEvalSuiteAResult;
  suiteB: MemoryEvalSuiteBResult;
  suiteC: MemoryEvalSuiteCResult;
  suiteD: MemoryEvalSuiteDResult;
  gatePassed: boolean;
  failedChecks: string[];
  durationMs: number;
}

export interface RunMemoryEvalOptions {
  memoryConfig?: Partial<MemoryConfig>;
}

function createEvalConfig(memoryConfig?: Partial<MemoryConfig>) {
  return appConfigSchema.parse({
    llm: {
      chat: {
        baseUrl: "http://127.0.0.1:9999/v1",
        model: "mock-memory-eval",
      },
    },
    ...(memoryConfig ? { memory: memoryConfig } : {}),
  });
}

function isStrictlyIncreasing(values: readonly number[]): boolean {
  if (values.length < 2) return false;
  for (let index = 1; index < values.length; index += 1) {
    if (!(values[index]! > values[index - 1]!)) return false;
  }
  return true;
}

/**
 * Suite A：四级证据防虚增与 FSRS-6 衰减验证（ADR-022）。
 *
 * 完整走真实 `MemoryService` + SQLite `v10`（`:memory:`）+ `ts-fsrs`（FSRS-6）：
 * 1. 连续 10 次 `exposure` + 5 次 `self_claim("known")` + 2 次 `coach reveal` + 3 次 `hinted_pass`
 *    → 断言 0% 误晋升 `mastered`，且 `exposure` / `self_claim("known")` 零改动 FSRS 稳定性；
 * 2. 执行 2 次无提示独立 `verified_pass` → 准确晋升 `mastered`；
 * 3. 推进模拟时钟 30 天 → `computeRetrievability` 显著衰减且重新进入 `getDueReviewQueue` 到期队列；
 * 4. 在第 30 天执行第 3 次间隔复习 `verified_pass` → 稳定性 S 与 `scheduledDays` 严格单调递增；
 * 5. 校验 `mastery_events` 完整留痕。
 */
export function runMemoryEvalSuiteA(
  options: RunMemoryEvalOptions = {},
): MemoryEvalSuiteAResult {
  const db = createDatabase(":memory:");
  try {
    const config = createEvalConfig(options.memoryConfig);
    const service = new MemoryService({ db, config, fastChat: null });

    const course = createCourse(db, { name: "数据库系统原理（Memory Eval）" });
    const doc = createDocument(db, {
      courseId: course.id,
      title: "第 5 章 B+树索引与并发控制",
      kind: "pdf",
      sourcePath: "ch05-bplus.pdf",
    });
    const session = createSession(db, { courseId: course.id, title: "B+树抗遗忘验证" });
    const concept = service.createManualConcept(course.id, {
      title: "B+树范围查询与叶子节点双向链表",
      description: "B+树仅叶子节点存完整记录并通过双向指针高效支持范围扫描",
      documentId: doc.id,
      chunkIds: ["ch_bplus_eval_1", "ch_bplus_eval_2"],
    });

    const checkpoints: MemoryEvalStepCheckpoint[] = [];
    let step = 0;
    let clock = new Date("2026-01-01T09:00:00.000Z");

    const fetchConcept = () => {
      const found = service.listConcepts(course.id, clock).find((item) => item.id === concept.id);
      if (!found) throw new Error("评测概念丢失");
      return found;
    };

    const recordCheckpoint = (
      phase: MemoryEvalStepCheckpoint["phase"],
      evidenceTier: EvidenceTier,
      isNonVerified: boolean,
    ) => {
      step += 1;
      const current = fetchConcept();
      checkpoints.push({
        step,
        phase,
        evidenceTier,
        masteryLevel: current.masteryLevel,
        stability: current.fsrs.stability,
        scheduledDays: current.fsrs.scheduledDays,
        reps: current.fsrs.reps,
        lapses: current.fsrs.lapses,
        retrievability: current.retrievability ?? null,
        falseMasteryPromotion: isNonVerified && current.masteryLevel === "mastered",
        timestamp: clock.toISOString(),
      });
      return current;
    };

    // 1. 连续 10 次 exposure（查阅命中）
    const exposureCount = 10;
    let exposureFsrsUntouched = true;
    for (let i = 0; i < exposureCount; i += 1) {
      clock = new Date(clock.getTime() + 60_000);
      const msgId = appendMessage(db, {
        sessionId: session.id,
        role: "assistant",
        content: `查阅讲解第 ${i + 1} 次：B+树叶子节点通过双向链表相连。`,
      });
      service.recordExposure({
        courseId: course.id,
        chunkIds: ["ch_bplus_eval_1"],
        sessionId: session.id,
        messageId: msgId,
        now: clock,
      });
      const current = recordCheckpoint("exposure", "exposure", true);
      if (current.fsrs.stability !== 0 || current.fsrs.reps !== 0 || current.fsrs.due !== null) {
        exposureFsrsUntouched = false;
      }
    }

    // 2. 连续 5 次 self_claim("known")
    const selfClaimKnownCount = 5;
    let selfClaimFsrsUntouched = true;
    for (let i = 0; i < selfClaimKnownCount; i += 1) {
      clock = new Date(clock.getTime() + 60_000);
      service.recordSelfCheck({
        conceptId: concept.id,
        rating: "known",
        note: `第 ${i + 1} 次自评已懂`,
        now: clock,
      });
      const current = recordCheckpoint("self_claim_known", "self_claim", true);
      if (current.fsrs.stability !== 0 || current.fsrs.reps !== 0 || current.fsrs.due !== null) {
        selfClaimFsrsUntouched = false;
      }
    }

    // 3. 连续 2 次 coach reveal（逃生阀看解析）
    const coachRevealCount = 2;
    for (let i = 0; i < coachRevealCount; i += 1) {
      clock = addDays(clock, 1);
      const msgId = appendMessage(db, {
        sessionId: session.id,
        role: "assistant",
        mode: "coach",
        content: `第 ${i + 1} 次触发逃生阀直接看解析。`,
      });
      service.recordCoachOutcome({
        courseId: course.id,
        conceptId: concept.id,
        anchorChunkIds: ["ch_bplus_eval_1"],
        outcome: "revealed",
        hintCount: 0,
        stuckCount: 2,
        stretchCount: 0,
        usedEscapeHatch: true,
        sessionId: session.id,
        messageId: msgId,
        now: clock,
      });
      recordCheckpoint("coach_reveal", "exposure", true);
    }

    // 4. 连续 3 次 hinted_pass（借助提示通关）
    const hintedPassCount = 3;
    for (let i = 0; i < hintedPassCount; i += 1) {
      clock = addDays(clock, 1);
      const msgId = appendMessage(db, {
        sessionId: session.id,
        role: "assistant",
        mode: "coach",
        content: `第 ${i + 1} 次借助提示答出核心要点。`,
      });
      service.recordCoachOutcome({
        courseId: course.id,
        conceptId: concept.id,
        anchorChunkIds: ["ch_bplus_eval_1"],
        outcome: "hinted_pass",
        hintCount: 1,
        stuckCount: 1,
        stretchCount: 0,
        usedEscapeHatch: false,
        sessionId: session.id,
        messageId: msgId,
        now: clock,
      });
      recordCheckpoint("hinted_pass", "hinted_pass", true);
    }

    const nonVerifiedAttempts =
      exposureCount + selfClaimKnownCount + coachRevealCount + hintedPassCount;
    const falseMasteryPromotions = checkpoints.filter((cp) => cp.falseMasteryPromotion).length;
    const falseMasteryPromotionRate =
      nonVerifiedAttempts === 0 ? 0 : falseMasteryPromotions / nonVerifiedAttempts;

    // 5. 执行 2 次无提示独立 verified_pass → 准确晋升 mastered
    const verifiedStabilitySeries: number[] = [];
    const verifiedScheduledDaysSeries: number[] = [];
    let promotedAtVerifiedPassNumber: number | null = null;

    // verified_pass #1（按前序间隔推进后独立答对）
    const beforePass1 = fetchConcept();
    clock = addDays(clock, Math.max(1, beforePass1.fsrs.scheduledDays));
    service.recordCoachOutcome({
      courseId: course.id,
      conceptId: concept.id,
      anchorChunkIds: ["ch_bplus_eval_1"],
      outcome: "verified_pass",
      hintCount: 0,
      stuckCount: 0,
      stretchCount: 0,
      usedEscapeHatch: false,
      sessionId: session.id,
      now: clock,
    });
    const afterPass1 = recordCheckpoint("verified_pass", "verified_pass", false);
    verifiedStabilitySeries.push(afterPass1.fsrs.stability);
    verifiedScheduledDaysSeries.push(afterPass1.fsrs.scheduledDays);
    if (afterPass1.masteryLevel === "mastered" && promotedAtVerifiedPassNumber === null) {
      promotedAtVerifiedPassNumber = 1;
    }

    // verified_pass #2（到达计划复习间隔后再次独立答对，确保持续晋升 mastered）
    clock = addDays(clock, Math.max(1, afterPass1.fsrs.scheduledDays));
    service.recordCoachOutcome({
      courseId: course.id,
      conceptId: concept.id,
      anchorChunkIds: ["ch_bplus_eval_1"],
      outcome: "verified_pass",
      hintCount: 0,
      stuckCount: 0,
      stretchCount: 0,
      usedEscapeHatch: false,
      sessionId: session.id,
      now: clock,
    });
    const afterPass2 = recordCheckpoint("verified_pass", "verified_pass", false);
    verifiedStabilitySeries.push(afterPass2.fsrs.stability);
    verifiedScheduledDaysSeries.push(afterPass2.fsrs.scheduledDays);
    if (afterPass2.masteryLevel === "mastered" && promotedAtVerifiedPassNumber === null) {
      promotedAtVerifiedPassNumber = 2;
    }

    const promotedToMasteredAfterVerifiedPasses = afterPass2.masteryLevel === "mastered";

    // 6. 推进模拟时钟 30 天：验证 retrievability 显著衰减且重新进入到期复习队列
    const promotionTime = new Date(clock.getTime());
    const retrievabilityAtPromotion =
      computeRetrievability(afterPass2.fsrs, promotionTime, config.memory) ?? 0;

    const after30DaysTime = addDays(promotionTime, 30);
    const retrievabilityAfter30Days =
      computeRetrievability(afterPass2.fsrs, after30DaysTime, config.memory) ?? 0;
    const retrievabilityDecayDelta = retrievabilityAtPromotion - retrievabilityAfter30Days;
    const retrievabilityDecayedAfter30Days =
      retrievabilityAfter30Days < retrievabilityAtPromotion && retrievabilityDecayDelta >= 0.1;

    const dueQueueAt30Days = service.getDueReviewQueue(course.id, after30DaysTime);
    const reenteredDueQueueAfter30Days = dueQueueAt30Days.items.some(
      (item) => item.concept.id === concept.id && item.reason === "overdue" && item.overdue,
    );

    // 7. 第 3 次间隔复习 verified_pass（在到期时刻复测独立通关）→ S 与 scheduledDays 严格单调递增
    clock = after30DaysTime;
    service.recordCoachOutcome({
      courseId: course.id,
      conceptId: concept.id,
      anchorChunkIds: ["ch_bplus_eval_1"],
      outcome: "verified_pass",
      hintCount: 0,
      stuckCount: 0,
      stretchCount: 1,
      usedEscapeHatch: false,
      sessionId: session.id,
      now: clock,
    });
    const afterPass3 = recordCheckpoint("verified_pass", "verified_pass", false);
    verifiedStabilitySeries.push(afterPass3.fsrs.stability);
    verifiedScheduledDaysSeries.push(afterPass3.fsrs.scheduledDays);

    const stabilityStrictlyIncreasing = isStrictlyIncreasing(verifiedStabilitySeries);
    const scheduledDaysStrictlyIncreasing = isStrictlyIncreasing(verifiedScheduledDaysSeries);

    // 8. 验证 mastery_events 完整留痕
    const verifiedPassCount = 3;
    const expectedEventCount = nonVerifiedAttempts + verifiedPassCount;
    const recordedEvents = service.getConceptEvents(concept.id, 200).events;
    const masteryEventsComplete = recordedEvents.length === expectedEventCount;

    return {
      conceptTitle: concept.title,
      nonVerifiedAttempts,
      exposureCount,
      selfClaimKnownCount,
      coachRevealCount,
      hintedPassCount,
      verifiedPassCount,
      falseMasteryPromotions,
      falseMasteryPromotionRate,
      exposureFsrsUntouched,
      selfClaimFsrsUntouched,
      promotedToMasteredAfterVerifiedPasses,
      promotedAtVerifiedPassNumber,
      verifiedStabilitySeries,
      verifiedScheduledDaysSeries,
      stabilityStrictlyIncreasing,
      scheduledDaysStrictlyIncreasing,
      retrievabilityAtPromotion,
      retrievabilityAfter30Days,
      retrievabilityDecayDelta,
      retrievabilityDecayedAfter30Days,
      reenteredDueQueueAfter30Days,
      expectedEventCount,
      recordedEventCount: recordedEvents.length,
      masteryEventsComplete,
      checkpoints,
    };
  } finally {
    db.close();
  }
}

interface PlantedMarkerSpec {
  id: string;
  category: "goal" | "misconception";
  label: string;
  keyword: string;
}

const SUITE_B_PLANTED_MARKERS: readonly PlantedMarkerSpec[] = [
  {
    id: "goal_mvcc_bplus",
    category: "goal",
    label: "早期学习目标：系统掌握 InnoDB MVCC 与 B+树并发索引机制",
    keyword: "InnoDB MVCC 与 B+树并发索引",
  },
  {
    id: "misc_readview",
    category: "misconception",
    label: "误区 1：误以为快照读直接加行锁而不依赖 ReadView",
    keyword: "快照读直接加行锁而不依赖 ReadView",
  },
  {
    id: "misc_nonleaf_payload",
    category: "misconception",
    label: "误区 2：误以为 B+树非叶子节点也存放完整行记录",
    keyword: "B+树非叶子节点也存放完整行记录",
  },
  {
    id: "misc_cow_fork",
    category: "misconception",
    label: "误区 3：误以为写时复制在 fork 时立即拷贝全部物理页",
    keyword: "写时复制在 fork 时立即拷贝全部物理页",
  },
];

function createDeterministicSummaryMock(): LlmClient {
  const model = "mock-fast-session-summary";
  const respond = (request: ChatRequest): string => {
    const userPrompt = request.messages.find((msg) => msg.role === "user")?.content ?? "";
    const exposedMisconceptions: string[] = [];
    for (const marker of SUITE_B_PLANTED_MARKERS) {
      if (marker.category === "misconception" && userPrompt.includes(marker.keyword)) {
        exposedMisconceptions.push(`误以为${marker.keyword}`);
      }
    }
    const goalMarker = SUITE_B_PLANTED_MARKERS.find((item) => item.category === "goal");
    const currentGoal =
      goalMarker && userPrompt.includes(goalMarker.keyword)
        ? `系统掌握 ${goalMarker.keyword} 机制`
        : "梳理数据库存储引擎与操作系统核心原理";

    return JSON.stringify({
      currentGoal,
      confirmedMastery: ["已理解 Undo Log 版本链用于回溯历史行记录"],
      exposedMisconceptions,
      openQuestions: ["间隙锁与临键锁在当前读中的边界差异"],
    });
  };

  return {
    role: "chat",
    model,
    async chat(request: ChatRequest): Promise<ChatResponse> {
      return {
        content: respond(request),
        model,
        usage: { promptTokens: 420, completionTokens: 110, totalTokens: 530 },
      };
    },
    async *chatStream(request: ChatRequest): AsyncIterable<ChatStreamChunk> {
      const content = respond(request);
      if (content) yield { type: "text", text: content };
      yield { type: "done" };
    },
  };
}

function buildLongConversationTurns(): { user: string; assistant: string }[] {
  return [
    // 第 1–3 轮：植入明确的核心学习目标与 3 个早期误区
    {
      user: "这次复习的目标是系统掌握 InnoDB MVCC 与 B+树并发索引机制。我一直误以为快照读直接加行锁而不依赖 ReadView，对吗？",
      assistant:
        "目标很清晰。不过这个理解有偏差：普通 SELECT 快照读并不加行锁，而是依据事务的 ReadView 可见性规则沿 Undo Log 版本链判断行版本是否可见。",
    },
    {
      user: "那关于存储结构，我之前还误以为 B+树非叶子节点也存放完整行记录，这样查到中间层就能直接返回了吧？",
      assistant:
        "这也是常见误区：B+树只有叶子节点存放完整行记录（或主键值），非叶子节点仅存索引键与子节点指针，这样单页扇出更高、树高更矮。",
    },
    {
      user: "顺便问一下操作系统联动：Redis RDB 持久化用到了 fork，我误以为写时复制在 fork 时立即拷贝全部物理页，开销很大吧？",
      assistant:
        "并非如此：写时复制（COW）在 fork 瞬间仅复制页表并把共享页标为只读，只有父子进程某一方触发写缺页异常时才复制对应那一页。",
    },
    // 第 4–16 轮：展开后续推导与追问，将第 1–3 轮推出 recentWindowTurns=6（12 条）之外
    {
      user: "第 4 轮追问：Undo Log 版本链里的 trx_id 和 roll_pointer 分别指向哪里？",
      assistant:
        "trx_id 记录最近一次修改该行的事务编号，roll_pointer 指向该行上一个历史版本在 Undo Log 中的地址，从而串起版本链。",
    },
    {
      user: "第 5 轮追问：RC（读已提交）和 RR（可重复读）在创建 ReadView 时机上有什么区别？",
      assistant:
        "RC 每次执行普通 SELECT 语句都会生成新的 ReadView；RR 仅在事务第一次执行快照读时生成并复用同一个 ReadView。",
    },
    {
      user: "第 6 轮追问：Redo Log 为什么要采用顺序追加写循环缓冲池（WAL）？",
      assistant:
        "把随机刷脏页转为顺序写日志可显著降低磁盘寻道延迟，并在崩溃恢复时保证已提交事务的持久性。",
    },
    {
      user: "第 7 轮追问：Binlog 和 Redo Log 的两阶段提交（2PC）是如何防止主从不一致的？",
      assistant:
        "先将 Redo Log 置为 prepare 状态，再写入并刷盘 Binlog，最后把 Redo Log 标记为 commit，崩溃恢复时以 Binlog 完整性裁决提交或回滚。",
    },
    {
      user: "第 8 轮追问：Buffer Pool 的改进型 LRU 为什么要拆分成 young 区和 old 区？",
      assistant:
        "防止全表扫描或预读一次性把大量冷页挤进头部，导致热点工作集被淘汰（预读失效与缓冲池污染）。",
    },
    {
      user: "第 9 轮追问：聚簇索引和二级索引在回表时的 IO 路径是怎样的？",
      assistant:
        "二级索引叶子节点保存的是索引列与主键值，查询非覆盖列时需拿主键值再去聚簇索引检索完整行，即一次回表。",
    },
    {
      user: "第 10 轮追问：覆盖索引为什么能避免回表？最左前缀原则在联合索引中怎么生效？",
      assistant:
        "当查询所需列全部包含在二级索引叶子节点中时无需回表；联合索引按最左列依次排序，范围条件之后的列无法继续使用索引有序性。",
    },
    {
      user: "第 11 轮追问：索引下推（ICP）具体把哪一步过滤下推到了存储引擎层？",
      assistant:
        "把 WHERE 中涉及二级索引列但未用于范围定位的过滤条件下推到存储引擎层先筛选，减少无效回表次数。",
    },
    {
      user: "第 12 轮追问：间隙锁（Gap Lock）和临键锁（Next-Key Lock）分别锁定什么区间？",
      assistant:
        "间隙锁锁定索引记录之间的开区间，临键锁锁定左开右闭区间以在当前读场景下防止其他事务插入新行。",
    },
    {
      user: "第 13 轮追问：死锁检测的等待图算法在高并发热点行更新时有什么代价？",
      assistant:
        "每个新阻塞事务都要遍历等待图检测环路，高并发热点行场景下会消耗大量 CPU，可通过拆分热点或合理超时缓解。",
    },
    {
      user: "第 14 轮追问：虚拟内存的多级页表相比单级页表如何节省内存占用？",
      assistant:
        "多级页表只需为实际映射了虚拟地址空间的区间按需分配下级页表，未使用的地址空洞无需分配页表项。",
    },
    {
      user: "第 15 轮追问：TLB 快表缺失时硬件或操作系统会触发什么流程？",
      assistant:
        "TLB 未命中时会遍历内存中的多级页表查到物理页框并回填 TLB；若页表项有效位为 0 则进一步触发缺页中断。",
    },
    {
      user: "第 16 轮追问：页面置换算法中 Clock 近似 LRU 如何利用访问位降低维护开销？",
      assistant:
        "Clock 算法用环形链表配合单个访问位，扫描时遇到 1 清零继续、遇到 0 即置换，以极低硬件开销近似 LRU。",
    },
  ];
}

/**
 * Suite B：长会话防 Context Rot 对比验证（ADR-023 第 1 & 2 条）。
 *
 * 1. 构造 16 轮（32 条消息）学习长对话：第 1–3 轮植入明确的核心误区与目标，第 4–16 轮展开后续推导；
 * 2. 用确定性 MockLlmClient 驱动 `SessionSummaryService.compressSession` 持久化 `SessionCognitiveSummary`；
 * 3. 在同一 `ContextBuilder` 上对比：
 *    - Baseline（仅保留近期滑动窗口，无 `SessionCognitiveSummary`）→ 早期核心误区与目标保留率 0%；
 *    - With Cognitive Summary（`sliceHistoryAfterSummary` + 首槽 `sessionSummary`）→ 保留率 100%；
 * 4. 校验跨轮动态变化 `sessionSummary` + `learnerSnapshot` 下 `systemPrompt` 100% 字节恒定（Prefix Cache）；
 * 5. 校验认知摘要文字无法被伪造为有效 `[[cite:...]]` 引用。
 */
export async function runMemoryEvalSuiteB(
  options: RunMemoryEvalOptions = {},
): Promise<MemoryEvalSuiteBResult> {
  const db = createDatabase(":memory:");
  try {
    const config = createEvalConfig(options.memoryConfig);
    const course = createCourse(db, { name: "数据库与操作系统（Context Rot Eval）" });
    const doc = createDocument(db, {
      courseId: course.id,
      title: "第 6 章 事务并发与虚拟内存",
      kind: "pdf",
      sourcePath: "ch06-tx-vm.pdf",
    });
    const session = createSession(db, { courseId: course.id, title: "16 轮长会话抗遗忘评测" });

    const turns = buildLongConversationTurns();
    for (const turn of turns) {
      appendMessage(db, { sessionId: session.id, role: "user", content: turn.user });
      appendMessage(db, { sessionId: session.id, role: "assistant", content: turn.assistant });
    }

    const allMessages = listMessages(db, session.id);
    const recentWindowTurns = config.memory.recentWindowTurns;
    const recentWindowMessages = recentWindowTurns * 2;

    const summaryService = new SessionSummaryService({
      db,
      config,
      fastChat: createDeterministicSummaryMock(),
    });
    const compression = await summaryService.compressSession(session.id);
    const savedSummary = getSessionCognitiveSummary(db, session.id);
    if (compression.status !== "updated" || !savedSummary) {
      throw new Error(`长会话认知摘要未按预期触发：status=${compression.status}`);
    }

    const contextBuilder = new ContextBuilder();
    const docsCatalog: ContextDocumentSummary[] = [
      {
        documentId: doc.id,
        title: doc.title,
        kind: "pdf",
        pageCount: 28,
      },
    ];
    const retrievedHits: ChunkHit[] = [
      {
        chunkId: "ch_eval_tx_1",
        documentId: doc.id,
        courseId: course.id,
        documentTitle: doc.title,
        pageStart: 14,
        pageEnd: 14,
        text: "InnoDB 通过 Undo Log 版本链维护历史行版本，并由事务的 ReadView 决定不同并发事务的可见性。",
        score: 0.95,
        matchedBy: "rrf",
      },
    ];

    const currentUserQuestion = "请结合我前面暴露的误区，总结今天应该优先复习哪些点？";

    // 1. Baseline：仅保留滑动窗口近期消息（无 SessionCognitiveSummary）
    const baselineHistory: Message[] = allMessages
      .slice(-recentWindowMessages)
      .map((msg) => ({ role: msg.role, content: msg.content }));
    const baselineBundle = contextBuilder.build({
      domainPack: courseDomainPack,
      courseId: course.id,
      groundingPolicy: "allow-supplement",
      documents: docsCatalog,
      retrieved: retrievedHits,
      history: baselineHistory,
      userMessage: currentUserQuestion,
    });

    // 2. With Cognitive Summary：水位线后近期消息 + 首槽 sessionSummary
    const sliced = sliceHistoryAfterSummary(allMessages, savedSummary);
    const summaryHistory: Message[] = sliced.history.map((msg) => ({
      role: msg.role,
      content: msg.content,
    }));
    const learnerSnapshotTurn1: LearnerSnapshot = {
      courseId: course.id,
      dueCount: 2,
      weakConcepts: [
        {
          conceptId: "con_eval_1",
          title: "MVCC ReadView 可见性",
          masteryLevel: "exposed",
          retrievability: 0.42,
          due: true,
          lastNote: "误以为快照读加行锁",
        },
      ],
    };
    const summaryBundle = contextBuilder.build({
      domainPack: courseDomainPack,
      courseId: course.id,
      groundingPolicy: "allow-supplement",
      documents: docsCatalog,
      retrieved: retrievedHits,
      history: summaryHistory,
      sessionSummary: sliced.summary ?? undefined,
      learnerSnapshot: learnerSnapshotTurn1,
      userMessage: currentUserQuestion,
    });

    // 3. 跨轮动态变化 sessionSummary & learnerSnapshot 验证 Prefix Cache 静态前缀恒定
    const learnerSnapshotTurn2: LearnerSnapshot = {
      courseId: course.id,
      dueCount: 5,
      weakConcepts: [
        {
          conceptId: "con_eval_2",
          title: "写时复制 COW 缺页异常",
          masteryLevel: "developing",
          retrievability: 0.68,
          due: true,
          lastNote: "已完成一轮提示通关",
        },
      ],
    };
    const nextTurnBundle = contextBuilder.build({
      domainPack: courseDomainPack,
      courseId: course.id,
      groundingPolicy: "allow-supplement",
      documents: docsCatalog,
      retrieved: [
        {
          ...retrievedHits[0]!,
          chunkId: "ch_eval_tx_2",
          pageStart: 19,
          pageEnd: 19,
          text: "写时复制在 fork 后共享物理页帧，仅在写入触发缺页时复制目标页。",
        },
      ],
      history: summaryHistory,
      sessionSummary: {
        ...savedSummary,
        currentGoal: "下一轮更新后的动态目标",
        exposedMisconceptions: ["动态新增误区项"],
      },
      learnerSnapshot: learnerSnapshotTurn2,
      userMessage: "请再抽查一个写时复制的边界问题。",
    });

    const prefixCacheSystemPromptStable =
      baselineBundle.systemPrompt === summaryBundle.systemPrompt &&
      summaryBundle.systemPrompt === nextTurnBundle.systemPrompt &&
      !summaryBundle.systemPrompt.includes(SUITE_B_PLANTED_MARKERS[1]!.keyword) &&
      !summaryBundle.systemPrompt.includes("MVCC ReadView 可见性");

    // 4. 统计早期目标与误区保留率
    const baselinePayload = baselineBundle.messages.map((msg) => msg.content).join("\n");
    const firstSlotMessage = summaryBundle.messages[0]?.content ?? "";

    const markers: MemoryEvalMarkerCheck[] = SUITE_B_PLANTED_MARKERS.map((spec) => ({
      id: spec.id,
      category: spec.category,
      label: spec.label,
      keyword: spec.keyword,
      retainedInBaseline: baselinePayload.includes(spec.keyword),
      retainedWithSummary: firstSlotMessage.includes(spec.keyword),
    }));

    const baselineRetainedCount = markers.filter((m) => m.retainedInBaseline).length;
    const summaryRetainedCount = markers.filter((m) => m.retainedWithSummary).length;
    const baselineRetentionRate =
      markers.length === 0 ? 0 : baselineRetainedCount / markers.length;
    const summaryRetentionRate =
      markers.length === 0 ? 0 : summaryRetainedCount / markers.length;

    // 5. 验证认知摘要文字绝不能被伪造为有效 [[cite:...]] 引用
    const forgedSummaryQuote = SUITE_B_PLANTED_MARKERS[1]!.keyword;
    const forgedAnswer = [
      `早期认知摘要记录了误区 [[cite:session_summary|${forgedSummaryQuote}]]。`,
      `尝试借用真实块 ID 引用摘要文字 [[cite:${retrievedHits[0]!.chunkId}|${forgedSummaryQuote}]]。`,
    ].join("\n");
    const parsedForged = parseCitationsWithOffsets(forgedAnswer);
    const validatedForged = validateAnswer(
      { answer: parsedForged.text, citations: parsedForged.citations },
      retrievedHits,
      { groundingPolicy: "strict" },
    );
    const summaryCitationPollutionBlocked =
      validatedForged.citations.length === 0 &&
      validatedForged.rejectedCitations.length === 2 &&
      validatedForged.refused;

    return {
      totalTurns: turns.length,
      totalMessages: allMessages.length,
      recentWindowTurns,
      coveredMessageCount: savedSummary.coveredMessageCount,
      recentHistoryCount: summaryHistory.length,
      plantedMarkerCount: markers.length,
      baselineRetainedCount,
      baselineRetentionRate,
      summaryRetainedCount,
      summaryRetentionRate,
      retentionGain: summaryRetentionRate - baselineRetentionRate,
      prefixCacheSystemPromptStable,
      summaryCitationPollutionBlocked,
      rejectedSummaryCitations: validatedForged.rejectedCitations.length,
      markers,
    };
  } finally {
    db.close();
  }
}

/**
 * Suite C：跨课程全局用户长期画像防污染、跨课共享、缓存恒定与引用零污染门禁（ADR-029）。
 */
export async function runMemoryEvalSuiteC(
  options: RunMemoryEvalOptions = {},
): Promise<MemoryEvalSuiteCResult> {
  const db = createDatabase(":memory:");
  try {
    const config = createEvalConfig(options.memoryConfig);
    const profileService = new ProfileService(db);
    const courseA = createCourse(db, { name: "操作系统" });
    const courseB = createCourse(db, { name: "计算机网络" });
    const sessionA = createSession(db, { courseId: courseA.id, title: "OS" });

    const noiseInputs = [
      "解释一下进程和线程的区别",
      "假设某系统每天有十亿次请求，如何做分库分表",
      "已知某数据库隔离级别为 RR，分析幻读现象",
    ];
    let llmCalls = 0;
    const mockChat: LlmClient = {
      role: "chat",
      model: "mock-profile-eval",
      async chat(): Promise<ChatResponse> {
        llmCalls += 1;
        return {
          content: JSON.stringify({
            candidates: [
              {
                category: "style",
                key: "intuition-first",
                content: "先讲直觉和反例，再推公式",
                evidenceQuote: "以后讲解请先讲直觉",
                confidence: 0.93,
              },
            ],
          }),
          model: "mock-profile-eval",
        };
      },
      async *chatStream(): AsyncIterable<ChatStreamChunk> {
        yield { type: "done" };
      },
    };

    let noiseFilteredCount = 0;
    for (const msg of noiseInputs) {
      const res = await extractProfileCandidates({
        db,
        config,
        fastChat: mockChat,
        sessionId: sessionA.id,
        messageId: null,
        userMessage: msg,
      });
      if (!res.triggered && res.created.length === 0) noiseFilteredCount += 1;
    }
    const falseActivePromotions =
      profileService.getOverview().items.filter((i) => i.status === "active").length;

    const signalRes = await extractProfileCandidates({
      db,
      config,
      fastChat: mockChat,
      sessionId: sessionA.id,
      messageId: null,
      userMessage: "以后讲解请先讲直觉和反例，再推公式",
    });
    const pendingBeforeAccept =
      llmCalls === 1 &&
      signalRes.created.length === 1 &&
      profileService.buildGlobalProfileSnapshot() === undefined;

    if (signalRes.created[0]) {
      profileService.acceptProposal(signalRes.created[0].id);
    }
    const globalProfile = profileService.buildGlobalProfileSnapshot();

    const builder = new ContextBuilder();
    const docsA: ContextDocumentSummary[] = [
      { documentId: "doc_a", title: "OS.pdf", pageCount: 10, kind: "pdf" },
    ];
    const docsB: ContextDocumentSummary[] = [
      { documentId: "doc_b", title: "Net.pdf", pageCount: 10, kind: "pdf" },
    ];
    const baseBundleA = builder.build({
      domainPack: courseDomainPack,
      courseId: courseA.id,
      documents: docsA,
      retrieved: [],
      history: [],
      userMessage: "你好",
    });
    const withProfileA = builder.build({
      domainPack: courseDomainPack,
      courseId: courseA.id,
      documents: docsA,
      ...(globalProfile ? { globalProfile } : {}),
      retrieved: [],
      history: [],
      userMessage: "解释调度算法",
    });
    const withProfileB = builder.build({
      domainPack: courseDomainPack,
      courseId: courseB.id,
      documents: docsB,
      ...(globalProfile ? { globalProfile } : {}),
      retrieved: [],
      history: [],
      userMessage: "解释拥塞控制",
    });

    const profileMarker = "先讲直觉和反例，再推公式";
    const crossCourseShared =
      Boolean(withProfileA.messages.at(-1)?.content.includes(profileMarker)) &&
      Boolean(withProfileB.messages.at(-1)?.content.includes(profileMarker));
    const prefixCacheSystemPromptStable =
      baseBundleA.systemPrompt === withProfileA.systemPrompt &&
      !withProfileA.systemPrompt.includes(profileMarker);

    const hits: ChunkHit[] = [
      {
        chunkId: "ch_prof_real",
        documentId: "doc_a",
        courseId: courseA.id,
        documentTitle: "OS.pdf",
        pageStart: 1,
        pageEnd: 1,
        text: "CPU 调度决定下一个进入运行态的就绪进程。",
        score: 0.9,
        matchedBy: "rerank",
      },
    ];
    const forged = parseCitationsWithOffsets(
      `画像说 [[cite:global_profile|${profileMarker}]] 且 [[cite:ch_prof_real|${profileMarker}]]`,
    );
    const validated = validateAnswer(
      { answer: forged.text, citations: forged.citations },
      hits,
      { groundingPolicy: "strict" },
    );
    const profileCitationPollutionBlocked =
      validated.citations.length === 0 &&
      validated.rejectedCitations.length === 2 &&
      validated.refused;

    return {
      noiseFilteredCount,
      noiseTotalCount: noiseInputs.length,
      falseActivePromotions,
      pendingBeforeAccept,
      crossCourseShared,
      prefixCacheSystemPromptStable,
      profileCitationPollutionBlocked,
      rejectedProfileCitations: validated.rejectedCitations.length,
    };
  } finally {
    db.close();
  }
}

/**
 * Suite D：Procedure 流程记忆硬护栏、模式隔离、Diff 审批升版与可逆回滚门禁（ADR-030）。
 */
export async function runMemoryEvalSuiteD(): Promise<MemoryEvalSuiteDResult> {
  const tempRoot = await mkdtemp(join(tmpdir(), "study-agent-eval-proc-"));
  const db = createDatabase(":memory:");
  try {
    const dataDir = join(tempRoot, "data");
    const config = appConfigSchema.parse({
      paths: { dataDir, coursesDir: join(dataDir, "courses") },
      procedures: {
        rootDir: join(dataDir, "procedures"),
        historyDir: join(dataDir, "procedures-history"),
        seedBuiltins: true,
        maxHistoryVersionsPerProcedure: 30,
      },
      llm: {
        chat: {
          baseUrl: "http://127.0.0.1:9999/v1",
          model: "mock-proc-eval",
        },
      },
    });
    const procedures = new ProcedureService({ db, config, fastChat: null });
    await procedures.initialize();

    const list = await procedures.listProcedures();
    const course = createCourse(db, { name: "分布式系统", domain: "course" });
    const session = createSession(db, { courseId: course.id, title: "RPC" });

    const directBlocked =
      (await procedures.resolveForTurn({
        course,
        session,
        requestedProcedureId: "teaching.course_default",
        mode: "chat",
        intent: "direct",
        coachRevealCitations: true,
      })) === undefined;

    const hiddenCoachNonCoachProcBlocked =
      (await procedures.resolveForTurn({
        course,
        session,
        requestedProcedureId: "teaching.course_default",
        mode: "coach",
        intent: "retrieve",
        coachRevealCitations: false,
      })) === undefined;

    const coachProc = await procedures.resolveForTurn({
      course,
      session,
      requestedProcedureId: "teaching.concept_deep_dive",
      mode: "coach",
      intent: "retrieve",
      coachRevealCitations: false,
    });
    const hiddenCoachCompatibleProcAllowed = coachProc?.id === "teaching.concept_deep_dive";

    const builder = new ContextBuilder();
    const docs: ContextDocumentSummary[] = [
      { documentId: "doc_iv", title: "MySQL.md", pageCount: 1, kind: "markdown" },
    ];
    const withoutProc = builder.build({
      domainPack: courseDomainPack,
      courseId: course.id,
      mode: "coach",
      documents: docs,
      coachContext: { stage: "probe", revealCitations: false, stuckCount: 0, hintCount: 0 },
      retrieved: [],
      history: [],
      userMessage: "解释 MVCC",
    });
    const withProc = builder.build({
      domainPack: courseDomainPack,
      courseId: course.id,
      mode: "coach",
      documents: docs,
      coachContext: { stage: "probe", revealCitations: false, stuckCount: 0, hintCount: 0 },
      ...(coachProc ? { procedure: coachProc } : {}),
      retrieved: [],
      history: [],
      userMessage: "解释 MVCC",
    });
    const lastContent = withProc.messages.at(-1)?.content ?? "";
    const hardGuardrailHeaderPresent =
      lastContent.includes("当前教学流程") && lastContent.includes("一律以系统底线为准");
    const prefixCacheSystemPromptStable =
      withoutProc.systemPrompt === withProc.systemPrompt &&
      !withProc.systemPrompt.includes("teaching.concept_deep_dive");

    const procText = coachProc?.steps[0] ?? "先明确核心结论与成立前提条件";
    const forged = parseCitationsWithOffsets(
      `流程步骤 [[cite:teaching.concept_deep_dive|${procText}]]`,
    );
    const validated = validateAnswer(
      { answer: forged.text, citations: forged.citations },
      [],
      { groundingPolicy: "strict" },
    );
    const procedureCitationPollutionBlocked =
      validated.citations.length === 0 && validated.rejectedCitations.length === 1;

    const proposal = await procedures.evolveProposal("teaching.course_default", {
      feedback: "最后补充一条易混点速记",
    });
    const applied = await procedures.applyProposal(proposal.id);

    const staleProposal = await procedures.evolveProposal("teaching.course_default", {
      feedback: "再补充英文术语对照",
    });
    const activePath = join(procedures.rootDir, "teaching.course_default.md");
    const raw = await readFile(activePath, "utf8");
    await writeFile(activePath, `${raw}\n<!-- concurrent edit -->\n`, "utf8");
    let staleConflict409Blocked = false;
    try {
      await procedures.applyProposal(staleProposal.id);
    } catch (error) {
      staleConflict409Blocked =
        (error as { statusCode?: number; code?: string }).statusCode === 409 &&
        (error as { code?: string }).code === "proposal_stale";
    }

    const rolled = await procedures.rollbackProcedure("teaching.course_default", 1);
    const rollbackContentRestored = !rolled.steps.some((s) => s.includes("易混点速记"));

    return {
      builtinsSeededCount: list.procedures.length,
      directBlocked,
      hiddenCoachNonCoachProcBlocked,
      hiddenCoachCompatibleProcAllowed,
      hardGuardrailHeaderPresent,
      prefixCacheSystemPromptStable,
      procedureCitationPollutionBlocked,
      diffProposalAppliedVersion: applied.procedure.version,
      staleConflict409Blocked,
      rollbackRestoredVersion: rolled.version,
      rollbackContentRestored,
    };
  } finally {
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
}

export function collectMemoryEvalGateFailures(
  suiteA: MemoryEvalSuiteAResult,
  suiteB: MemoryEvalSuiteBResult,
  suiteC?: MemoryEvalSuiteCResult,
  suiteD?: MemoryEvalSuiteDResult,
): string[] {
  const failures: string[] = [];
  if (suiteA.falseMasteryPromotionRate > 0) {
    failures.push(
      `Suite A: 存在非实证误晋升 mastered（falseMasteryPromotionRate=${suiteA.falseMasteryPromotionRate}）`,
    );
  }
  if (!suiteA.exposureFsrsUntouched) {
    failures.push("Suite A: exposure 查阅事件意外改动了 FSRS 卡片状态");
  }
  if (!suiteA.selfClaimFsrsUntouched) {
    failures.push('Suite A: self_claim("known") 自评事件意外改动了 FSRS 卡片状态');
  }
  if (!suiteA.promotedToMasteredAfterVerifiedPasses) {
    failures.push("Suite A: 2 次无提示独立 verified_pass 后未晋升 mastered");
  }
  if (!suiteA.stabilityStrictlyIncreasing) {
    failures.push(
      `Suite A: verified_pass 稳定性未严格单调递增（${suiteA.verifiedStabilitySeries.join(" -> ")}）`,
    );
  }
  if (!suiteA.scheduledDaysStrictlyIncreasing) {
    failures.push(
      `Suite A: verified_pass 复习间隔未严格单调递增（${suiteA.verifiedScheduledDaysSeries.join(" -> ")}）`,
    );
  }
  if (!suiteA.retrievabilityDecayedAfter30Days) {
    failures.push(
      `Suite A: 推进 30 天后可提取性未显著衰减（R0=${suiteA.retrievabilityAtPromotion.toFixed(3)}, R30=${suiteA.retrievabilityAfter30Days.toFixed(3)}）`,
    );
  }
  if (!suiteA.reenteredDueQueueAfter30Days) {
    failures.push("Suite A: 推进 30 天后概念未重新进入到期复习队列");
  }
  if (!suiteA.masteryEventsComplete) {
    failures.push(
      `Suite A: mastery_events 留痕条数不完整（expected=${suiteA.expectedEventCount}, actual=${suiteA.recordedEventCount}）`,
    );
  }

  if (suiteB.baselineRetentionRate > 0) {
    failures.push(
      `Suite B: Baseline 截断基线仍残留早期标记（baselineRetentionRate=${suiteB.baselineRetentionRate}）`,
    );
  }
  if (suiteB.summaryRetentionRate < 1) {
    failures.push(
      `Suite B: 启用认知摘要后早期目标/误区未 100% 保留（summaryRetentionRate=${suiteB.summaryRetentionRate}）`,
    );
  }
  if (!suiteB.prefixCacheSystemPromptStable) {
    failures.push("Suite B: 动态记忆注入破坏了 systemPrompt 跨轮字节级恒定性（Prefix Cache 退化）");
  }
  if (!suiteB.summaryCitationPollutionBlocked) {
    failures.push("Suite B: 认知摘要文字未被引用校验器完全拦截，存在引用污染风险");
  }

  if (suiteC) {
    if (suiteC.noiseFilteredCount !== suiteC.noiseTotalCount || suiteC.falseActivePromotions > 0) {
      failures.push("Suite C: 全局画像规则预筛未能完全拦截假设句/题干噪声或发生了未确认误入库");
    }
    if (!suiteC.pendingBeforeAccept) {
      failures.push("Suite C: 自动提取画像未严格停留在 pending 提案阶段");
    }
    if (!suiteC.crossCourseShared) {
      failures.push("Suite C: 已采纳全局画像未能跨课程注入上下文");
    }
    if (!suiteC.prefixCacheSystemPromptStable) {
      failures.push("Suite C: 全局画像破坏了静态 systemPrompt 字节级恒定性");
    }
    if (!suiteC.profileCitationPollutionBlocked) {
      failures.push("Suite C: 全局画像文字未被引用校验器完全拦截");
    }
  }

  if (suiteD) {
    if (suiteD.builtinsSeededCount < 3) {
      failures.push("Suite D: 内置 3 套 Procedure 种子未完整初始化");
    }
    if (
      !suiteD.directBlocked ||
      !suiteD.hiddenCoachNonCoachProcBlocked ||
      !suiteD.hiddenCoachCompatibleProcAllowed
    ) {
      failures.push("Suite D: Procedure 模式隔离或 direct 拦截异常");
    }
    if (!suiteD.hardGuardrailHeaderPresent || !suiteD.prefixCacheSystemPromptStable) {
      failures.push("Suite D: Procedure 硬护栏声明缺失或破坏静态 systemPrompt");
    }
    if (!suiteD.procedureCitationPollutionBlocked) {
      failures.push("Suite D: Procedure 文本未被引用校验器拦截");
    }
    if (
      suiteD.diffProposalAppliedVersion !== 2 ||
      !suiteD.staleConflict409Blocked ||
      suiteD.rollbackRestoredVersion !== 3 ||
      !suiteD.rollbackContentRestored
    ) {
      failures.push("Suite D: Procedure Diff 升版、base_hash 409 乐观锁或回滚恢复未通过");
    }
  }
  return failures;
}

export function hasMemoryEvalGateFailure(report: MemoryEvalReport): boolean {
  return !report.gatePassed || report.failedChecks.length > 0;
}

/** 运行 P1-4.5 + P1.6 认知记忆、全局画像与 Procedure 流程记忆离线确定性评测套件。 */
export async function runMemoryEval(
  options: RunMemoryEvalOptions = {},
): Promise<MemoryEvalReport> {
  const startedAt = Date.now();
  const suiteA = runMemoryEvalSuiteA(options);
  const suiteB = await runMemoryEvalSuiteB(options);
  const suiteC = await runMemoryEvalSuiteC(options);
  const suiteD = await runMemoryEvalSuiteD();
  const failedChecks = collectMemoryEvalGateFailures(suiteA, suiteB, suiteC, suiteD);

  return {
    createdAt: new Date().toISOString(),
    mode: "offline",
    suiteA,
    suiteB,
    suiteC,
    suiteD,
    gatePassed: failedChecks.length === 0,
    failedChecks,
    durationMs: Date.now() - startedAt,
  };
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

export function formatMemoryEvalReport(report: MemoryEvalReport, outputPath?: string): string {
  const a = report.suiteA;
  const b = report.suiteB;
  const stabilityChain = a.verifiedStabilitySeries.map((s) => `${s.toFixed(2)}d`).join(" → ");
  const intervalChain = a.verifiedScheduledDaysSeries.map((d) => `${d}d`).join(" → ");

  const lines = [
    `认知记忆与防虚增评测完成（offline / 离线确定性门禁，耗时 ${report.durationMs}ms，门禁：${report.gatePassed ? "PASS" : "FAIL"}）`,
    "",
    "[Suite A · 四级证据防虚增与 FSRS-6 衰减验证]",
    `  非实证压力步骤           : ${a.nonVerifiedAttempts} 次（${a.exposureCount} exposure + ${a.selfClaimKnownCount} self_claim + ${a.coachRevealCount} reveal + ${a.hintedPassCount} hinted_pass）`,
    `  falseMasteryPromotionRate: ${pct(a.falseMasteryPromotionRate)}（误晋升 ${a.falseMasteryPromotions}/${a.nonVerifiedAttempts}，exposure/self_claim FSRS 零改动=${a.exposureFsrsUntouched && a.selfClaimFsrsUntouched ? "PASS" : "FAIL"}）`,
    `  独立 verified_pass 晋升  : ${a.promotedToMasteredAfterVerifiedPasses ? "mastered" : "未晋升"}（第 ${a.promotedAtVerifiedPassNumber ?? "—"} 次独立通关晋升）`,
    `  FSRS-6 稳定性演化 (S)    : ${stabilityChain}（严格递增=${a.stabilityStrictlyIncreasing ? "PASS" : "FAIL"}）`,
    `  FSRS-6 计划间隔演化      : ${intervalChain}（严格递增=${a.scheduledDaysStrictlyIncreasing ? "PASS" : "FAIL"}）`,
    `  30 天模拟衰减与到期入队  : R(0d)=${pct(a.retrievabilityAtPromotion)} → R(30d)=${pct(a.retrievabilityAfter30Days)}，重新入到期队列=${a.reenteredDueQueueAfter30Days ? "PASS" : "FAIL"}`,
    `  mastery_events 留痕审计  : ${a.recordedEventCount}/${a.expectedEventCount}（完整=${a.masteryEventsComplete ? "PASS" : "FAIL"}）`,
    "",
    "[Suite B · 长会话防 Context Rot 对照验证]",
    `  长会话规模               : ${b.totalTurns} 轮（${b.totalMessages} 条消息，近期窗口 ${b.recentWindowTurns} 轮，已压缩 ${b.coveredMessageCount} 条）`,
    "  指标                     | Baseline（纯截断） | With Summary（认知摘要） | Delta",
    "  -------------------------|--------------------|--------------------------|--------",
    `  早期误区/目标保留率      | ${pct(b.baselineRetentionRate).padEnd(18)} | ${pct(b.summaryRetentionRate).padEnd(24)} | +${pct(b.retentionGain)}`,
    `  Prefix Cache 静态前缀恒定: ${b.prefixCacheSystemPromptStable ? "PASS（systemPrompt 100% 字节恒定）" : "FAIL"}`,
    `  摘要零引用污染隔离       : ${b.summaryCitationPollutionBlocked ? `PASS（${b.rejectedSummaryCitations}/2 伪造引用已拦截）` : "FAIL"}`,
    "",
    "[Suite C · 跨课程全局用户长期画像验证（ADR-029）]",
    `  假设句/题干噪声预筛拦截  : ${report.suiteC.noiseFilteredCount}/${report.suiteC.noiseTotalCount}（未确认误入库=${report.suiteC.falseActivePromotions}）`,
    `  pending 门控与跨课共享   : pendingBeforeAccept=${report.suiteC.pendingBeforeAccept ? "PASS" : "FAIL"}, crossCourseShared=${report.suiteC.crossCourseShared ? "PASS" : "FAIL"}`,
    `  Prefix Cache & 引用隔离  : systemPrompt=${report.suiteC.prefixCacheSystemPromptStable ? "PASS" : "FAIL"}, blocked=${report.suiteC.profileCitationPollutionBlocked ? `PASS（${report.suiteC.rejectedProfileCitations}/2）` : "FAIL"}`,
    "",
    "[Suite D · Procedure 流程记忆护栏与版本演进（ADR-030）]",
    `  种子与模式隔离           : builtins=${report.suiteD.builtinsSeededCount}, directBlocked=${report.suiteD.directBlocked ? "PASS" : "FAIL"}, coachFilter=${report.suiteD.hiddenCoachNonCoachProcBlocked && report.suiteD.hiddenCoachCompatibleProcAllowed ? "PASS" : "FAIL"}`,
    `  硬护栏声明 & 缓存/引用   : header=${report.suiteD.hardGuardrailHeaderPresent ? "PASS" : "FAIL"}, systemPrompt=${report.suiteD.prefixCacheSystemPromptStable ? "PASS" : "FAIL"}, blocked=${report.suiteD.procedureCitationPollutionBlocked ? "PASS" : "FAIL"}`,
    `  Diff 升版/409/回滚恢复   : applied=v${report.suiteD.diffProposalAppliedVersion}, stale409=${report.suiteD.staleConflict409Blocked ? "PASS" : "FAIL"}, rollback=v${report.suiteD.rollbackRestoredVersion}（restored=${report.suiteD.rollbackContentRestored ? "PASS" : "FAIL"}）`,
  ];

  if (report.failedChecks.length > 0) {
    lines.push("", "未通过门禁项：");
    for (const item of report.failedChecks) {
      lines.push(`  - ${item}`);
    }
  }
  if (outputPath) {
    lines.push(`报告：${outputPath}`);
  }
  return lines.join("\n");
}
