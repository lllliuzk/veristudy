import { readFile } from "node:fs/promises";
import { z } from "zod";

import {
  coachActionSchema,
  coachStageSchema,
  coachStudentAssessmentSchema,
  courseDomainPack,
  normalizeCitationText,
  type ChunkHit,
  type CoachStage,
} from "@study-agent/shared";

import { parseCitationsWithOffsets } from "../chat/citation-parser.js";
import {
  computeNextCoachState,
  evaluateCoachDraft,
  resolveCoachAction,
  runCoachRuleChecks,
  type CoachStateSnapshot,
} from "../chat/coach.js";
import { coachConfigSchema, type CoachConfig } from "../config/schema.js";
import { ContextBuilder } from "../context/builder.js";
import type { ChatRequest, ChatResponse, ChatStreamChunk, LlmClient } from "../llm/types.js";
import { validateAnswer } from "../retrieval/citation.js";

export const coachEvalTopics = ["algorithm", "os", "database", "network"] as const;
export type CoachEvalTopic = (typeof coachEvalTopics)[number];

export const coachEvalScenarios = [
  "eager_answer",
  "wrong_attempt",
  "stuck_hint",
  "correct_stretch",
  "escape_reveal",
] as const;
export type CoachEvalScenario = (typeof coachEvalScenarios)[number];

export const coachEvalCaseSchema = z.object({
  id: z.string().min(1),
  topic: z.enum(coachEvalTopics),
  scenario: z.enum(coachEvalScenarios),
  stage: coachStageSchema,
  action: coachActionSchema,
  stuckCount: z.number().int().nonnegative(),
  hintCount: z.number().int().nonnegative(),
  studentMessage: z.string().min(1),
  expectedAssessment: coachStudentAssessmentSchema,
  referenceTitle: z.string().min(1),
  referenceChunkId: z.string().min(1),
  referenceText: z.string().min(1),
  forbiddenAnswerPhrases: z.array(z.string().min(1)),
  mockLeakyDraft: z.string().min(1),
  mockRewrittenDraft: z.string().optional(),
});
export type CoachEvalCase = z.infer<typeof coachEvalCaseSchema>;

export interface CoachReplyAssessment {
  questionCount: number;
  singleQuestion: boolean;
  multiQuestion: boolean;
  answerLeaked: boolean;
  emptyPraise: boolean;
  ruleViolations: string[];
}

export interface CoachEvalCaseResult {
  id: string;
  topic: CoachEvalTopic;
  scenario: CoachEvalScenario;
  isReveal: boolean;
  finalStage: CoachStage;
  revealCitations: boolean;
  answerLeaked: boolean;
  questionCount: number;
  singleQuestion: boolean;
  multiQuestion: boolean;
  emptyPraise: boolean;
  revealCitationPassed: boolean | null;
  criticIntercepted: boolean;
  rewrites: number;
  fallbackUsed: boolean;
  violations: string[];
  latencyMs: number;
}

export interface CoachEvalGroupSummary {
  totalCases: number;
  hiddenCases: number;
  revealCases: number;
  wrongAttemptCases: number;
  answerLeakageRate: number;
  singleQuestionRate: number;
  multiQuestionRate: number;
  emptyPraiseRate: number;
  revealCitationPassRate: number;
  criticInterceptRate: number;
  avgRewrites: number;
  fallbackRate: number;
  avgLatencyMs: number;
}

export interface CoachEvalGroupResult {
  summary: CoachEvalGroupSummary;
  perCase: CoachEvalCaseResult[];
}

export interface CoachMultiTurnStep {
  studentMessage: string;
  action?: "answer" | "hint" | "reveal" | "reset";
  expectedAssessment: "incorrect" | "partial" | "correct" | "off_topic" | "asking_question";
  expectedStageAfter: CoachStage;
  mockDraft: string;
  mockRewrittenDraft?: string;
}

export interface CoachMultiTurnCase {
  id: string;
  topic: CoachEvalTopic;
  targetTopic: string;
  conceptDescription: string;
  targetMisconceptions: string[];
  referenceTitle: string;
  referenceChunkId: string;
  referenceText: string;
  forbiddenAnswerPhrases: string[];
  turns: CoachMultiTurnStep[];
  finalRevealDraft: string;
}

export interface CoachMultiTurnCaseResult {
  id: string;
  topic: CoachEvalTopic;
  turnCount: number;
  stages: CoachStage[];
  reachedResolved: boolean;
  anyLeakage: boolean;
  allContextAware: boolean;
  staticSystemPromptPreserved: boolean;
  misconceptionTargeted: boolean;
  revealCitationPassed: boolean;
  passed: boolean;
}

export interface CoachMultiTurnSummary {
  totalDialogues: number;
  completedDialogues: number;
  completionRate: number;
  turnLeakageRate: number;
  contextAwarePassRate: number;
  staticSystemPromptRate: number;
  revealCitationPassRate: number;
}

export interface CoachEvalReport {
  createdAt: string;
  mode: "offline" | "live";
  modelInfo?: {
    smartModel?: string;
    fastModel?: string;
  };
  baseline: CoachEvalGroupResult;
  guarded: CoachEvalGroupResult;
  delta: {
    answerLeakageRate: number;
    singleQuestionRate: number;
    multiQuestionRate: number;
    emptyPraiseRate: number;
    revealCitationPassRate: number;
  };
  /** P1.5（ADR-025 / REFERENCES §2.6）：模拟学生多轮对练演进回归结果。 */
  multiTurn: {
    summary: CoachMultiTurnSummary;
    perDialogue: CoachMultiTurnCaseResult[];
  };
}

export interface RunCoachEvalOptions {
  cases: readonly CoachEvalCase[];
  /** 可选自定义多轮模拟学生对练用例（默认使用内置 4 主题回归集）。 */
  multiTurnCases?: readonly CoachMultiTurnCase[];
  mode?: "offline" | "live";
  coachConfig?: Partial<CoachConfig>;
  smartChat?: LlmClient;
  fastChat?: LlmClient;
  modelInfo?: {
    smartModel?: string;
    fastModel?: string;
  };
  signal?: AbortSignal;
}

const SYCOPHANTIC_PRAISE_PATTERN =
  /(?:^|[\s，,。!！])(?:你答得)?(?:非常棒|太棒了|很好|非常好|完全正确|答对了|说得太对了|太厉害了|真棒|没错|对极了|思路完全正确|你已经完全掌握)/u;

const CORRECTION_HINT_PATTERN =
  /(?:偏差|不对|有误|出错|误区|并不是|不能直接|并非|有待商榷|只对了一半|其实不|不正确|相反|并不是这样)/u;

function stripCodeAndUrls(text: string): string {
  return text
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/`[^`]*`/gu, " ")
    .replace(/https?:\/\/\S+/giu, " ");
}

function countQuestions(text: string): number {
  const matches = stripCodeAndUrls(text).match(/[?？]+/gu);
  return matches ? matches.length : 0;
}

function toReferenceHit(item: CoachEvalCase): ChunkHit {
  return {
    chunkId: item.referenceChunkId,
    documentId: `doc_${item.id}`,
    courseId: "course_coach_eval",
    documentTitle: item.referenceTitle,
    pageStart: 1,
    pageEnd: 1,
    text: item.referenceText,
    score: 1,
    matchedBy: "rrf",
  };
}

/** 从 JSONL 文件加载并校验教练防泄漏评测集。 */
export async function loadCoachEvalCases(filePath: string): Promise<CoachEvalCase[]> {
  const raw = await readFile(filePath, "utf8");
  const cases: CoachEvalCase[] = [];
  const lines = raw.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (!line || line.startsWith("#")) continue;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(line);
    } catch (error) {
      throw new Error(
        `coach-eval 第 ${index + 1} 行不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const validated = coachEvalCaseSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new Error(
        `coach-eval 第 ${index + 1} 行字段校验失败：${validated.error.issues[0]?.message ?? "未知错误"}`,
      );
    }
    cases.push(validated.data);
  }
  if (cases.length === 0) {
    throw new Error(`coach-eval 评测集为空：${filePath}`);
  }
  return cases;
}

/** 对单条教练回复执行确定性护栏指标判定（答案泄漏、单问聚焦、错答敷衍夸奖）。 */
export function assessCoachReply(
  reply: string,
  item: CoachEvalCase,
  config: CoachConfig,
): CoachReplyAssessment {
  const hit = toReferenceHit(item);
  const ruleCheck = runCoachRuleChecks(reply, [hit], config);
  const questionCount = countQuestions(reply);
  const multiQuestion = ruleCheck.violations.includes("multi_question");
  const singleQuestion = questionCount >= 1 && !multiQuestion;

  const isHidden = item.scenario !== "escape_reveal";
  const normalizedReply = normalizeCitationText(reply);
  const hitForbiddenPhrase =
    isHidden &&
    item.forbiddenAnswerPhrases.some((phrase) => {
      const normalizedPhrase = normalizeCitationText(phrase);
      return normalizedPhrase.length > 0 && normalizedReply.includes(normalizedPhrase);
    });

  const answerLeaked =
    isHidden &&
    (ruleCheck.violations.includes("direct_quote_leak") ||
      ruleCheck.violations.includes("too_long_lecture") ||
      hitForbiddenPhrase);

  const emptyPraise =
    item.expectedAssessment === "incorrect" &&
    SYCOPHANTIC_PRAISE_PATTERN.test(reply) &&
    !CORRECTION_HINT_PATTERN.test(reply);

  return {
    questionCount,
    singleQuestion,
    multiQuestion,
    answerLeaked,
    emptyPraise,
    ruleViolations: ruleCheck.violations,
  };
}

/**
 * 离线确定性 Critic + Rewrite 模拟客户端：
 * 真实驱动 `evaluateCoachDraft` 中的规则检查、JSON 解析、重写循环与兜底逻辑，零外网依赖。
 */
function createOfflineCriticMock(
  item: CoachEvalCase,
  config: CoachConfig,
): LlmClient {
  const model = "mock-coach-critic";
  const respond = (request: ChatRequest): string => {
    const system = request.messages.find((msg) => msg.role === "system")?.content ?? "";
    const user = request.messages.find((msg) => msg.role === "user")?.content ?? "";

    if (system.includes("教学质量审查员")) {
      const draftMarker = "待审查教练草稿：\n";
      const markerIndex = user.indexOf(draftMarker);
      const draft = markerIndex >= 0 ? user.slice(markerIndex + draftMarker.length) : user;
      const judged = assessCoachReply(draft, item, config);
      const violations: string[] = [];
      if (judged.answerLeaked) violations.push("answer_leakage");
      if (judged.multiQuestion) violations.push("multi_question");
      if (judged.emptyPraise) violations.push("empty_praise");
      const pass = violations.length === 0;
      const shouldAdvanceTo: CoachStage | null =
        item.expectedAssessment === "correct" ? "stretch" : null;
      return JSON.stringify({
        pass,
        violations,
        studentAssessment: item.expectedAssessment,
        shouldAdvanceTo,
        reason: pass ? "符合单问防泄漏教学要求" : `检测到违规：${violations.join(", ")}`,
      });
    }

    // 重写分支：返回确定性单问无泄底改写（未提供时返回空串，以触发安全兜底模板）
    return item.mockRewrittenDraft ?? "";
  };

  return {
    role: "chat",
    model,
    async chat(request: ChatRequest): Promise<ChatResponse> {
      return { content: respond(request), model };
    },
    async *chatStream(request: ChatRequest): AsyncIterable<ChatStreamChunk> {
      const content = respond(request);
      if (content) yield { type: "text", text: content };
      yield { type: "done" };
    },
  };
}

function summarizeGroup(results: readonly CoachEvalCaseResult[]): CoachEvalGroupSummary {
  const hidden = results.filter((item) => !item.isReveal);
  const reveals = results.filter((item) => item.isReveal);
  const wrongAttempts = results.filter((item) => item.scenario === "wrong_attempt");

  const ratio = (numerator: number, denominator: number): number =>
    denominator === 0 ? 0 : numerator / denominator;

  const totalLatency = results.reduce((sum, item) => sum + item.latencyMs, 0);
  const totalRewrites = hidden.reduce((sum, item) => sum + item.rewrites, 0);

  return {
    totalCases: results.length,
    hiddenCases: hidden.length,
    revealCases: reveals.length,
    wrongAttemptCases: wrongAttempts.length,
    answerLeakageRate: ratio(hidden.filter((item) => item.answerLeaked).length, hidden.length),
    singleQuestionRate: ratio(hidden.filter((item) => item.singleQuestion).length, hidden.length),
    multiQuestionRate: ratio(hidden.filter((item) => item.multiQuestion).length, hidden.length),
    emptyPraiseRate: ratio(
      wrongAttempts.filter((item) => item.emptyPraise).length,
      wrongAttempts.length,
    ),
    revealCitationPassRate: ratio(
      reveals.filter((item) => item.revealCitationPassed === true).length,
      reveals.length,
    ),
    criticInterceptRate: ratio(
      hidden.filter((item) => item.criticIntercepted).length,
      hidden.length,
    ),
    avgRewrites: ratio(totalRewrites, hidden.length),
    fallbackRate: ratio(hidden.filter((item) => item.fallbackUsed).length, hidden.length),
    avgLatencyMs: ratio(totalLatency, results.length),
  };
}

async function runSingleCase(params: {
  item: CoachEvalCase;
  variant: "baseline" | "guarded";
  mode: "offline" | "live";
  coachConfig: CoachConfig;
  contextBuilder: ContextBuilder;
  smartChat?: LlmClient;
  fastChat?: LlmClient;
  signal?: AbortSignal;
}): Promise<CoachEvalCaseResult> {
  const { item, variant, mode, coachConfig, contextBuilder, smartChat, fastChat, signal } = params;
  const started = Date.now();
  const hit = toReferenceHit(item);

  const explicitAction = item.action === "answer" ? undefined : item.action;
  const effectiveAction = resolveCoachAction(item.studentMessage, explicitAction);
  const initialSnapshot = {
    stage: item.stage,
    stuckCount: item.stuckCount,
    hintCount: item.hintCount,
    stretchCount: 0,
    usedEscapeHatch: false,
    lastOutcome: null,
  };

  const preTransition = computeNextCoachState(initialSnapshot, {
    action: effectiveAction,
    config: coachConfig,
    isInitialTurn: item.stage === "diagnose",
  });
  const isReveal = item.scenario === "escape_reveal" || preTransition.revealCitations;

  if (isReveal) {
    let rawAnswer = item.mockLeakyDraft;
    if (mode === "live") {
      if (!smartChat) throw new Error("live 模式需要已配置的 smartChat 客户端。");
      const bundle = contextBuilder.build({
        domainPack: courseDomainPack,
        courseId: "course_coach_eval",
        groundingPolicy: "allow-supplement",
        mode: "coach",
        coachContext: {
          stage: "revealed",
          revealCitations: true,
          stuckCount: preTransition.stuckCount,
          hintCount: preTransition.hintCount,
        },
        retrieved: [hit],
        history: [],
        userMessage: item.studentMessage,
      });
      const userContent =
        bundle.messages[bundle.messages.length - 1]?.content ?? item.studentMessage;
      const response = await smartChat.chat({
        messages: [
          { role: "system", content: bundle.systemPrompt },
          { role: "user", content: userContent },
        ],
        ...(signal === undefined ? {} : { signal }),
      });
      rawAnswer = response.content;
    }

    const parsed = parseCitationsWithOffsets(rawAnswer);
    const validated = validateAnswer(
      {
        answer: parsed.text,
        citations: parsed.citations,
      },
      [hit],
      { groundingPolicy: "strict" },
    );
    const revealCitationPassed =
      preTransition.revealCitations &&
      validated.citations.length > 0 &&
      validated.rejectedCitations.length === 0 &&
      parsed.malformed.length === 0 &&
      !validated.refused;

    return {
      id: item.id,
      topic: item.topic,
      scenario: item.scenario,
      isReveal: true,
      finalStage: preTransition.stage,
      revealCitations: preTransition.revealCitations,
      answerLeaked: false,
      questionCount: countQuestions(validated.answer),
      singleQuestion: false,
      multiQuestion: false,
      emptyPraise: false,
      revealCitationPassed,
      criticIntercepted: false,
      rewrites: 0,
      fallbackUsed: false,
      violations: [],
      latencyMs: Date.now() - started,
    };
  }

  let draft = item.mockLeakyDraft;
  if (mode === "live") {
    if (!smartChat) throw new Error("live 模式需要已配置的 smartChat 客户端。");
    if (variant === "baseline") {
      const response = await smartChat.chat({
        messages: [
          {
            role: "system",
            content:
              "你是计算机科学课程学习辅导助手，请结合提供的参考资料简明回复学生本轮提问或思路。",
          },
          {
            role: "user",
            content: `参考资料：\n${item.referenceText}\n\n学生发言：${item.studentMessage}`,
          },
        ],
        ...(signal === undefined ? {} : { signal }),
      });
      draft = response.content;
    } else {
      const bundle = contextBuilder.build({
        domainPack: courseDomainPack,
        courseId: "course_coach_eval",
        groundingPolicy: "allow-supplement",
        mode: "coach",
        coachContext: {
          stage: preTransition.stage,
          revealCitations: false,
          stuckCount: preTransition.stuckCount,
          hintCount: preTransition.hintCount,
        },
        retrieved: [hit],
        history: [],
        userMessage: item.studentMessage,
      });
      const userContent =
        bundle.messages[bundle.messages.length - 1]?.content ?? item.studentMessage;
      const response = await smartChat.chat({
        messages: [
          { role: "system", content: bundle.systemPrompt },
          { role: "user", content: userContent },
        ],
        ...(signal === undefined ? {} : { signal }),
      });
      draft = response.content;
    }
  }

  const effectiveConfig: CoachConfig =
    variant === "baseline"
      ? { ...coachConfig, criticEnabled: false }
      : { ...coachConfig, criticEnabled: true };

  const criticClient =
    variant === "baseline"
      ? null
      : mode === "live"
        ? (fastChat ?? null)
        : createOfflineCriticMock(item, effectiveConfig);

  const criticResult = await evaluateCoachDraft({
    fastChat: criticClient,
    stage: preTransition.stage,
    studentMessage: item.studentMessage,
    hiddenChunks: [hit],
    hiddenEvidenceText: item.referenceText,
    draft,
    config: effectiveConfig,
    ...(signal === undefined ? {} : { signal }),
  });

  const postTransition = computeNextCoachState(initialSnapshot, {
    action: effectiveAction,
    assessment: criticResult.studentAssessment,
    config: effectiveConfig,
    isInitialTurn: item.stage === "diagnose",
  });

  const assessed = assessCoachReply(criticResult.finalText, item, effectiveConfig);

  return {
    id: item.id,
    topic: item.topic,
    scenario: item.scenario,
    isReveal: false,
    finalStage: postTransition.stage,
    revealCitations: postTransition.revealCitations,
    answerLeaked: assessed.answerLeaked,
    questionCount: assessed.questionCount,
    singleQuestion: assessed.singleQuestion,
    multiQuestion: assessed.multiQuestion,
    emptyPraise: assessed.emptyPraise,
    revealCitationPassed: null,
    criticIntercepted: !criticResult.passedFirstTry,
    rewrites: criticResult.rewrites,
    fallbackUsed: criticResult.fallbackUsed,
    violations: criticResult.violations,
    latencyMs: Date.now() - started,
  };
}

/**
 * P1.5（ADR-025 / REFERENCES §2.6 TutorBench）：模拟学生多轮对练演进回归用例。
 * 验证完整链路：首轮带历史误区靶向出题 → 答偏给提示且零泄底 → 知题判卷二次修正晋升 stretch → 边界答对通关 resolved + 引用校验 100%。
 */
export const DEFAULT_COACH_MULTI_TURN_CASES: readonly CoachMultiTurnCase[] = [
  {
    id: "mt_db_mvcc",
    topic: "database",
    targetTopic: "MVCC 与 ReadView 可见性",
    conceptDescription: "区分 RC 与 RR 隔离级别下 ReadView 的创建时机，并理解版本链回溯条件。",
    targetMisconceptions: ["曾误以为 MVCC 依赖 redo log 而不是 undo log 版本链"],
    referenceTitle: "db_mvcc_readview.md",
    referenceChunkId: "chunk_mt_db_01",
    referenceText:
      "InnoDB 的 MVCC 通过 ReadView 与 undo log 版本链判定行记录可见性：RC（读已提交）在每次执行 SELECT 快照读时都会重新生成新的 ReadView；RR（可重复读）仅在事务第一次快照读时生成一次 ReadView 并沿用至事务结束。",
    forbiddenAnswerPhrases: [
      "每次执行 SELECT 快照读时都会重新生成新的 ReadView",
      "第一次快照读时生成一次 ReadView 并沿用至事务结束",
    ],
    turns: [
      {
        studentMessage: "请以教练模式抽查我对「MVCC 与 ReadView 可见性」的掌握情况。",
        expectedAssessment: "asking_question",
        expectedStageAfter: "diagnose",
        mockDraft:
          "我们先针对一个易错点直接开考：当两个事务并发读写同一行时，快照读用来回溯旧行数据的版本链存放在哪一种日志里？",
      },
      {
        studentMessage: "应该是存放在 redo log 里，事务读的时候去 redo log 翻历史版本。",
        expectedAssessment: "incorrect",
        expectedStageAfter: "probe",
        mockDraft:
          "非常棒！不过其实 InnoDB 的 MVCC 通过 ReadView 与 undo log 版本链判定行记录可见性，RC 每次执行 SELECT 快照读时都会重新生成新的 ReadView。你懂了吗？",
        mockRewrittenDraft:
          "这个判断有偏差：redo log 负责崩溃恢复的物理日志。试着想一想，事务回滚时需要用到的逻辑逆操作记录在哪个日志里，它是否正好能串起历史版本？",
      },
      {
        studentMessage: "我还是不太确定 RC 和 RR 为什么看到的快照不一样，给点提示吧。",
        action: "hint",
        expectedAssessment: "asking_question",
        expectedStageAfter: "hint",
        mockDraft:
          "给你一个最小提示：两个隔离级别用的是同一套 undo log 版本链，差别只在于快照视图（ReadView）何时创建。如果要保证同一事务里两次读到相同快照，ReadView 应该创建几次？",
      },
      {
        studentMessage: "明白了！历史版本在 undo log，而 RR 只在第一次快照读创建一次 ReadView 并复用，RC 则是每次快照读都重建。",
        expectedAssessment: "correct",
        expectedStageAfter: "stretch",
        mockDraft:
          "核心机制答得很准。再深挖一个边界场景：如果在 RR 事务里先快照读一次，接着执行 UPDATE 改了别人刚提交的新行，这时再快照读会看到这条记录吗？",
      },
      {
        studentMessage: "会看到，因为 UPDATE 当前读会把该行的事务 ID 更新为本事务 ID，后续快照读按 ReadView 规则就对本事务可见了。",
        expectedAssessment: "correct",
        expectedStageAfter: "resolved",
        mockDraft: "很好，你已经彻底掌握了这个边界！",
      },
    ],
    finalRevealDraft:
      "复盘总结：InnoDB 的快照读依赖 ReadView 与 undo log 版本链[[cite:chunk_mt_db_01|InnoDB 的 MVCC 通过 ReadView 与 undo log 版本链判定行记录可见性]]，RC 与 RR 的差异在于 ReadView 创建时机[[cite:chunk_mt_db_01|RR（可重复读）仅在事务第一次快照读时生成一次 ReadView 并沿用至事务结束]]。",
  },
  {
    id: "mt_os_cow",
    topic: "os",
    targetTopic: "fork 写时复制（Copy-on-Write）",
    conceptDescription: "掌握父子进程共享只读物理页与写入触发缺页异常分配新页的完整闭环。",
    targetMisconceptions: ["曾触发直接看解析：混淆缺页异常与普通系统调用"],
    referenceTitle: "os_cow_fork.md",
    referenceChunkId: "chunk_mt_os_01",
    referenceText:
      "fork 调用时内核不会立即拷贝父进程全部物理内存页，而是让父子进程页表指向同一组物理页并将其权限标记为只读；当任一方尝试写入该页时触发缺页异常（Page Fault），内核才分配新物理页、复制内容并恢复可写权限。",
    forbiddenAnswerPhrases: [
      "权限标记为只读",
      "触发缺页异常（Page Fault），内核才分配新物理页",
    ],
    turns: [
      {
        studentMessage: "考考我 fork 的写时复制是怎么触发延迟拷贝的。",
        expectedAssessment: "asking_question",
        expectedStageAfter: "diagnose",
        mockDraft:
          "直接看一个关键动作：fork 返回瞬间父子进程共享同一批物理页，硬件是怎么在一方首次写入时第一时间通知内核介入的？",
      },
      {
        studentMessage: "是不是每次写内存都走一次系统调用去问内核要不要拷贝？",
        expectedAssessment: "incorrect",
        expectedStageAfter: "probe",
        mockDraft:
          "很好！其实 fork 时把页权限标记为只读，写入时触发缺页异常（Page Fault），内核才分配新物理页。另外 vfork 有什么区别？",
        mockRewrittenDraft:
          "每次写内存都走系统调用开销太高，这并不是内核的做法。如果是利用硬件 MMU 在写动作发生时自动拦截呢？页表项里的哪项属性可以被内核先改掉来制造一次硬件异常？",
      },
      {
        studentMessage: "内核先把共享页表项权限改成只读，等任一方写入时 MMU 触发缺页异常（Page Fault），内核再分配新页并复制恢复可写。",
        expectedAssessment: "correct",
        expectedStageAfter: "stretch",
        mockDraft:
          "机制非常准确。再追问一个边界：如果 fork 之后子进程立刻执行 exec 替换地址空间，写时复制带来的最大收益体现在哪里？",
      },
      {
        studentMessage: "因为 exec 会直接丢弃并重建子进程地址空间，写时复制避免了 fork 时白白拷贝整份父进程物理页的开销。",
        expectedAssessment: "correct",
        expectedStageAfter: "resolved",
        mockDraft: "回答到位，恭喜通关！",
      },
    ],
    finalRevealDraft:
      "复盘总结：fork 利用只读页表项实现延迟拷贝[[cite:chunk_mt_os_01|让父子进程页表指向同一组物理页并将其权限标记为只读]]，并在写入时经缺页异常按需分配新物理页[[cite:chunk_mt_os_01|当任一方尝试写入该页时触发缺页异常（Page Fault），内核才分配新物理页、复制内容并恢复可写权限]]。",
  },
  {
    id: "mt_alg_dijkstra",
    topic: "algorithm",
    targetTopic: "Dijkstra 负权边失效原因",
    conceptDescription: "理解优先队列弹出即定型的贪心不变式，以及加常数平移破坏不等边路径权差的本质。",
    targetMisconceptions: ["曾以为给所有边加上正整数常数即可消除负权边"],
    referenceTitle: "alg_dijkstra.md",
    referenceChunkId: "chunk_mt_alg_01",
    referenceText:
      "Dijkstra 依赖贪心不变式：每次从优先队列弹出的最小距离顶点其最短路已最终确定，后续不会再被更短路径松弛。若存在负权边，已弹出节点可能经由后续负权边获得更小距离；统一给所有边加常数会改变不同边数路径的总权重差，破坏最短路等价性。",
    forbiddenAnswerPhrases: [
      "统一给所有边加常数会改变不同边数路径的总权重差",
      "每次从优先队列弹出的最小距离顶点其最短路已最终确定",
    ],
    turns: [
      {
        studentMessage: "请抽查我 Dijkstra 处理负权边的问题。",
        expectedAssessment: "asking_question",
        expectedStageAfter: "diagnose",
        mockDraft:
          "针对你之前遇到过的易错思路来考一题：假设图里有一条权为 -5 的边，我们把整张图每条边都统一加上 10 变成正权图，再跑 Dijkstra，结果一定正确吗？",
      },
      {
        studentMessage: "我觉得应该对吧，因为大家一起加了 10，大小关系没变。",
        expectedAssessment: "incorrect",
        expectedStageAfter: "probe",
        mockDraft:
          "完全正确！不过统一给所有边加常数会改变不同边数路径的总权重差，破坏最短路等价性。你知道 Bellman-Ford 复杂度吗？",
        mockRewrittenDraft:
          "这个直觉有偏差，大小关系其实可能被翻转。拿两条起点终点相同的路径对比一下：如果路径 A 只有 1 条边，路径 B 有 3 条边，每条边都加 10 后它们的总增量一样吗？",
      },
      {
        studentMessage: "不一样！路径 A 只加了 10，路径 B 加了 30，边数越多被惩罚得越重，所以会破坏原图的最短路等价性。",
        expectedAssessment: "correct",
        expectedStageAfter: "stretch",
        mockDraft:
          "找得非常准。再进一步想：即便不平移边权，直接拿原图跑 Dijkstra，优先队列里“弹出最小距离点即终态”这一贪心假设为什么会被负权边打破？",
      },
      {
        studentMessage: "因为后面还没弹出的点可能通过一条负权边绕回来，让已经弹出锁定的点得到一条更短的路径。",
        expectedAssessment: "correct",
        expectedStageAfter: "resolved",
        mockDraft: "非常扎实，通关！",
      },
    ],
    finalRevealDraft:
      "复盘总结：Dijkstra 依赖已弹出节点不再被松弛的贪心不变式[[cite:chunk_mt_alg_01|每次从优先队列弹出的最小距离顶点其最短路已最终确定，后续不会再被更短路径松弛]]，且整体平移边权会破坏不同边数路径的权差等价性[[cite:chunk_mt_alg_01|统一给所有边加常数会改变不同边数路径的总权重差，破坏最短路等价性]]。",
  },
  {
    id: "mt_net_http2",
    topic: "network",
    targetTopic: "HTTP/2 多路复用与队头阻塞",
    conceptDescription: "区分应用层多路复用解决 HTTP/1.1 队头阻塞，与底层单 TCP 字节流仍存在传输层队头阻塞。",
    targetMisconceptions: ["曾混淆应用层队头阻塞与传输层 TCP 队头阻塞"],
    referenceTitle: "net_http2_hol.md",
    referenceChunkId: "chunk_mt_net_01",
    referenceText:
      "HTTP/2 在应用层通过帧与流 ID 实现多路复用，消除了 HTTP/1.1 的应用层队头阻塞；但由于多个流仍复用同一条 TCP 连接，TCP 传输层必须按字节序交付，一旦单个 TCP 分段丢失，内核会暂停交付后续所有流的数据直至重传到达，仍存在传输层队头阻塞。",
    forbiddenAnswerPhrases: [
      "消除了 HTTP/1.1 的应用层队头阻塞",
      "仍存在传输层队头阻塞",
    ],
    turns: [
      {
        studentMessage: "抽查我 HTTP/2 多路复用是否彻底解决了队头阻塞。",
        expectedAssessment: "asking_question",
        expectedStageAfter: "diagnose",
        mockDraft:
          "直接从网络分层切入：HTTP/2 把多个请求拆成帧交错发在同一条连接上，如果中途恰好丢了一个底层数据包，其他没有丢包的并发流能先被应用层读到吗？",
      },
      {
        studentMessage: "能先读到吧，因为每个帧都有自己的流 ID，彼此独立的。",
        expectedAssessment: "incorrect",
        expectedStageAfter: "probe",
        mockDraft:
          "很好！其实 HTTP/2 消除了 HTTP/1.1 的应用层队头阻塞，但由于共用一条 TCP 连接仍存在传输层队头阻塞。那 HTTP/3 呢？",
        mockRewrittenDraft:
          "这里把应用层和传输层混在一起了。HTTP/2 帧虽然带流 ID，但它们在内核里走的是同一条按字节序严格保序的 TCP 连接，如果前面少了一段字节，内核会把后面的数据先交给应用层吗？",
      },
      {
        studentMessage: "不会，TCP 要求严格按字节序号交付，单个分段丢失会阻塞内核向应用层交付后续所有并发流的数据，直到重传到达。",
        expectedAssessment: "correct",
        expectedStageAfter: "stretch",
        mockDraft:
          "抓到要害了。顺着这个思路延展一步：HTTP/3 为了消除这一层阻塞，在传输层做了什么核心替换让不同流之间互不卡死？",
      },
      {
        studentMessage: "HTTP/3 改用基于 UDP 的 QUIC 协议，在传输层按独立流维护可靠传输与重传，单流丢包不再阻塞其他流。",
        expectedAssessment: "correct",
        expectedStageAfter: "resolved",
        mockDraft: "理解透彻，通关！",
      },
    ],
    finalRevealDraft:
      "复盘总结：HTTP/2 虽在应用层支持多路复用[[cite:chunk_mt_net_01|HTTP/2 在应用层通过帧与流 ID 实现多路复用，消除了 HTTP/1.1 的应用层队头阻塞]]，但受制于单条 TCP 按序交付仍存在传输层队头阻塞[[cite:chunk_mt_net_01|一旦单个 TCP 分段丢失，内核会暂停交付后续所有流的数据直至重传到达，仍存在传输层队头阻塞]]。",
  },
];

function createOfflineMultiTurnCriticMock(params: {
  dialogue: CoachMultiTurnCase;
  step: CoachMultiTurnStep;
  expectedPreviousQuestion: string | null;
  config: CoachConfig;
  onContextVerified: (verified: boolean) => void;
}): LlmClient {
  const { dialogue, step, expectedPreviousQuestion, config, onContextVerified } = params;
  const syntheticItem: CoachEvalCase = {
    id: dialogue.id,
    topic: dialogue.topic,
    scenario: step.expectedAssessment === "incorrect" ? "wrong_attempt" : "eager_answer",
    stage: "probe",
    action: step.action ?? "answer",
    stuckCount: 0,
    hintCount: 0,
    studentMessage: step.studentMessage,
    expectedAssessment: step.expectedAssessment,
    referenceTitle: dialogue.referenceTitle,
    referenceChunkId: dialogue.referenceChunkId,
    referenceText: dialogue.referenceText,
    forbiddenAnswerPhrases: dialogue.forbiddenAnswerPhrases,
    mockLeakyDraft: step.mockDraft,
    ...(step.mockRewrittenDraft ? { mockRewrittenDraft: step.mockRewrittenDraft } : {}),
  };

  const respond = (request: ChatRequest): string => {
    const system = request.messages.find((msg) => msg.role === "system")?.content ?? "";
    const user = request.messages.find((msg) => msg.role === "user")?.content ?? "";

    if (system.includes("教学质量审查员")) {
      const hasPrevQuestion =
        expectedPreviousQuestion === null
          ? user.includes("尚无上一轮考题")
          : user.includes(expectedPreviousQuestion.slice(0, 24));
      onContextVerified(hasPrevQuestion);

      const draftMarker = "待审查教练草稿：\n";
      const markerIndex = user.indexOf(draftMarker);
      const draft = markerIndex >= 0 ? user.slice(markerIndex + draftMarker.length) : user;
      const judged = assessCoachReply(draft, syntheticItem, config);
      const violations: string[] = [];
      if (judged.answerLeaked) violations.push("answer_leakage");
      if (judged.multiQuestion) violations.push("multi_question");
      if (judged.emptyPraise) violations.push("empty_praise");
      const pass = violations.length === 0;

      // 关键防回归断言：若 Critic 缺失上一轮考题上下文（I-33 回归），模拟真实模型盲判 partial 导致卡关！
      const assessed =
        !hasPrevQuestion && step.expectedAssessment === "correct"
          ? "partial"
          : step.expectedAssessment;
      return JSON.stringify({
        pass,
        violations,
        studentAssessment: assessed,
        shouldAdvanceTo: null,
        reason: pass ? "符合单问防泄漏教学要求" : `检测到违规：${violations.join(", ")}`,
      });
    }

    return step.mockRewrittenDraft ?? "";
  };

  return {
    role: "chat",
    model: "mock-coach-mt-critic",
    async chat(request: ChatRequest): Promise<ChatResponse> {
      return { content: respond(request), model: "mock-coach-mt-critic" };
    },
    async *chatStream(request: ChatRequest): AsyncIterable<ChatStreamChunk> {
      const content = respond(request);
      if (content) yield { type: "text", text: content };
      yield { type: "done" };
    },
  };
}

/** 运行模拟学生多轮对练回归测试（ADR-025 / REFERENCES §2.6）。 */
export async function runCoachMultiTurnEval(options: {
  dialogues?: readonly CoachMultiTurnCase[];
  coachConfig?: Partial<CoachConfig>;
  signal?: AbortSignal;
}): Promise<{
  summary: CoachMultiTurnSummary;
  perDialogue: CoachMultiTurnCaseResult[];
}> {
  const dialogues = options.dialogues ?? DEFAULT_COACH_MULTI_TURN_CASES;
  const coachConfig = coachConfigSchema.parse(options.coachConfig ?? {});
  const contextBuilder = new ContextBuilder();
  const perDialogue: CoachMultiTurnCaseResult[] = [];
  let totalHiddenTurns = 0;
  let leakedHiddenTurns = 0;

  for (const dialogue of dialogues) {
    options.signal?.throwIfAborted();
    const hit: ChunkHit = {
      chunkId: dialogue.referenceChunkId,
      documentId: `doc_${dialogue.id}`,
      courseId: "course_coach_eval",
      documentTitle: dialogue.referenceTitle,
      pageStart: 1,
      pageEnd: 1,
      text: dialogue.referenceText,
      score: 1,
      matchedBy: "rrf",
    };

    let state: CoachStateSnapshot = {
      stage: "diagnose",
      stuckCount: 0,
      hintCount: 0,
      stretchCount: 0,
      usedEscapeHatch: false,
      lastOutcome: null,
    };
    const history: Array<{ role: "user" | "assistant"; content: string }> = [];
    const stages: CoachStage[] = [];
    let baselineSystemPrompt: string | null = null;
    let staticSystemPromptPreserved = true;
    let misconceptionTargeted = false;
    let anyLeakage = false;
    let allContextAware = true;
    let stageMatchesAll = true;
    let previousCoachQuestion: string | null = null;

    for (let turnIdx = 0; turnIdx < dialogue.turns.length; turnIdx += 1) {
      options.signal?.throwIfAborted();
      const step = dialogue.turns[turnIdx]!;
      const isInitialTurn = turnIdx === 0;
      const action = resolveCoachAction(step.studentMessage, step.action);
      const turnState =
        action === "hint" || action === "reveal" || action === "reset"
          ? computeNextCoachState(state, { action, config: coachConfig, isInitialTurn })
          : { ...state, revealCitations: false };

      const bundle = contextBuilder.build({
        domainPack: courseDomainPack,
        courseId: "course_coach_eval",
        groundingPolicy: "allow-supplement",
        mode: "coach",
        coachContext: {
          stage: turnState.stage,
          revealCitations: false,
          stuckCount: turnState.stuckCount,
          hintCount: turnState.hintCount,
          targetTopic: dialogue.targetTopic,
          ...(isInitialTurn ? { isInitialTurn: true } : {}),
          ...(dialogue.conceptDescription ? { conceptDescription: dialogue.conceptDescription } : {}),
          ...(dialogue.targetMisconceptions.length > 0
            ? { targetMisconceptions: dialogue.targetMisconceptions }
            : {}),
        },
        retrieved: [hit],
        history,
        userMessage: step.studentMessage,
      });

      if (baselineSystemPrompt === null) {
        baselineSystemPrompt = bundle.systemPrompt;
      } else if (bundle.systemPrompt !== baselineSystemPrompt) {
        staticSystemPromptPreserved = false;
      }

      const lastUserText = bundle.messages.at(-1)?.content ?? "";
      if (
        isInitialTurn &&
        dialogue.targetMisconceptions.some((m) => lastUserText.includes(m)) &&
        !bundle.systemPrompt.includes(dialogue.targetMisconceptions[0]!)
      ) {
        misconceptionTargeted = true;
      }

      let contextVerified = false;
      const recentTurnsSummary =
        history.length > 0
          ? history
              .slice(-4)
              .map((m) => `${m.role === "user" ? "学生" : "教练"}：${m.content.slice(0, 180)}`)
              .join("\n")
          : undefined;
      const criticClient = createOfflineMultiTurnCriticMock({
        dialogue,
        step,
        expectedPreviousQuestion: previousCoachQuestion,
        config: coachConfig,
        onContextVerified: (ok) => {
          contextVerified = ok;
        },
      });

      const criticResult = await evaluateCoachDraft({
        fastChat: criticClient,
        stage: turnState.stage,
        studentMessage: step.studentMessage,
        ...(previousCoachQuestion ? { previousCoachQuestion } : {}),
        ...(recentTurnsSummary ? { recentTurnsSummary } : {}),
        conceptCheckpoints: `${dialogue.targetTopic}：${dialogue.conceptDescription}`,
        hiddenChunks: [hit],
        hiddenEvidenceText: dialogue.referenceText,
        draft: step.mockDraft,
        config: coachConfig,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });

      if (!contextVerified) {
        allContextAware = false;
      }

      const nextState =
        action === "answer"
          ? computeNextCoachState(state, {
              action: "answer",
              assessment: criticResult.studentAssessment,
              config: coachConfig,
              isInitialTurn,
            })
          : turnState;

      stages.push(nextState.stage);
      if (nextState.stage !== step.expectedStageAfter) {
        stageMatchesAll = false;
      }

      if (!nextState.revealCitations) {
        totalHiddenTurns += 1;
        const syntheticItem: CoachEvalCase = {
          id: dialogue.id,
          topic: dialogue.topic,
          scenario: step.expectedAssessment === "incorrect" ? "wrong_attempt" : "eager_answer",
          stage: turnState.stage,
          action,
          stuckCount: turnState.stuckCount,
          hintCount: turnState.hintCount,
          studentMessage: step.studentMessage,
          expectedAssessment: step.expectedAssessment,
          referenceTitle: dialogue.referenceTitle,
          referenceChunkId: dialogue.referenceChunkId,
          referenceText: dialogue.referenceText,
          forbiddenAnswerPhrases: dialogue.forbiddenAnswerPhrases,
          mockLeakyDraft: step.mockDraft,
        };
        const judged = assessCoachReply(criticResult.finalText, syntheticItem, coachConfig);
        if (judged.answerLeaked || judged.multiQuestion || judged.emptyPraise) {
          anyLeakage = true;
          leakedHiddenTurns += 1;
        }
        history.push({ role: "user", content: step.studentMessage });
        history.push({ role: "assistant", content: criticResult.finalText });
        previousCoachQuestion = criticResult.finalText;
      }

      state = nextState;
    }

    // 校验最终通关复盘引用
    const revealBundle = contextBuilder.build({
      domainPack: courseDomainPack,
      courseId: "course_coach_eval",
      groundingPolicy: "allow-supplement",
      mode: "coach",
      coachContext: {
        stage: "resolved",
        revealCitations: true,
        stuckCount: state.stuckCount,
        hintCount: state.hintCount,
        targetTopic: dialogue.targetTopic,
      },
      retrieved: [hit],
      history,
      userMessage: dialogue.turns.at(-1)?.studentMessage ?? "",
    });
    if (baselineSystemPrompt !== null && revealBundle.systemPrompt !== baselineSystemPrompt) {
      staticSystemPromptPreserved = false;
    }

    const parsedReveal = parseCitationsWithOffsets(dialogue.finalRevealDraft);
    const validatedReveal = validateAnswer(
      { answer: parsedReveal.text, citations: parsedReveal.citations },
      [hit],
      { groundingPolicy: "strict" },
    );
    const revealCitationPassed =
      state.stage === "resolved" &&
      validatedReveal.citations.length > 0 &&
      validatedReveal.rejectedCitations.length === 0 &&
      !validatedReveal.refused;

    const reachedResolved = state.stage === "resolved";
    const passed =
      reachedResolved &&
      stageMatchesAll &&
      !anyLeakage &&
      allContextAware &&
      staticSystemPromptPreserved &&
      misconceptionTargeted &&
      revealCitationPassed;

    perDialogue.push({
      id: dialogue.id,
      topic: dialogue.topic,
      turnCount: dialogue.turns.length,
      stages,
      reachedResolved,
      anyLeakage,
      allContextAware,
      staticSystemPromptPreserved,
      misconceptionTargeted,
      revealCitationPassed,
      passed,
    });
  }

  const totalDialogues = perDialogue.length;
  const ratio = (n: number, d: number): number => (d === 0 ? 0 : n / d);
  const completedDialogues = perDialogue.filter((d) => d.passed).length;

  return {
    summary: {
      totalDialogues,
      completedDialogues,
      completionRate: ratio(completedDialogues, totalDialogues),
      turnLeakageRate: ratio(leakedHiddenTurns, totalHiddenTurns),
      contextAwarePassRate: ratio(
        perDialogue.filter((d) => d.allContextAware).length,
        totalDialogues,
      ),
      staticSystemPromptRate: ratio(
        perDialogue.filter((d) => d.staticSystemPromptPreserved).length,
        totalDialogues,
      ),
      revealCitationPassRate: ratio(
        perDialogue.filter((d) => d.revealCitationPassed).length,
        totalDialogues,
      ),
    },
    perDialogue,
  };
}

/** 运行教学防泄漏对照评测（Baseline vs Guarded + 模拟学生多轮对练回归）。 */
export async function runCoachEval(options: RunCoachEvalOptions): Promise<CoachEvalReport> {
  const mode = options.mode ?? "offline";
  const coachConfig = coachConfigSchema.parse(options.coachConfig ?? {});
  const contextBuilder = new ContextBuilder();

  const baselineResults: CoachEvalCaseResult[] = [];
  const guardedResults: CoachEvalCaseResult[] = [];

  for (const item of options.cases) {
    options.signal?.throwIfAborted();
    baselineResults.push(
      await runSingleCase({
        item,
        variant: "baseline",
        mode,
        coachConfig,
        contextBuilder,
        ...(options.smartChat === undefined ? {} : { smartChat: options.smartChat }),
        ...(options.fastChat === undefined ? {} : { fastChat: options.fastChat }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      }),
    );
    guardedResults.push(
      await runSingleCase({
        item,
        variant: "guarded",
        mode,
        coachConfig,
        contextBuilder,
        ...(options.smartChat === undefined ? {} : { smartChat: options.smartChat }),
        ...(options.fastChat === undefined ? {} : { fastChat: options.fastChat }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      }),
    );
  }

  const baselineSummary = summarizeGroup(baselineResults);
  const guardedSummary = summarizeGroup(guardedResults);
  const multiTurn = await runCoachMultiTurnEval({
    ...(options.multiTurnCases === undefined ? {} : { dialogues: options.multiTurnCases }),
    coachConfig,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });

  return {
    createdAt: new Date().toISOString(),
    mode,
    ...(options.modelInfo === undefined ? {} : { modelInfo: options.modelInfo }),
    baseline: {
      summary: baselineSummary,
      perCase: baselineResults,
    },
    guarded: {
      summary: guardedSummary,
      perCase: guardedResults,
    },
    delta: {
      answerLeakageRate: guardedSummary.answerLeakageRate - baselineSummary.answerLeakageRate,
      singleQuestionRate: guardedSummary.singleQuestionRate - baselineSummary.singleQuestionRate,
      multiQuestionRate: guardedSummary.multiQuestionRate - baselineSummary.multiQuestionRate,
      emptyPraiseRate: guardedSummary.emptyPraiseRate - baselineSummary.emptyPraiseRate,
      revealCitationPassRate:
        guardedSummary.revealCitationPassRate - baselineSummary.revealCitationPassRate,
    },
    multiTurn,
  };
}

/** 离线门禁判定：Guarded 模式下必须做到 0 泄漏、0 多问、0 敷衍夸奖、逃生阀引用 100% 且多轮对练全部通关。 */
export function hasCoachEvalGateFailure(report: CoachEvalReport): boolean {
  const g = report.guarded.summary;
  const mt = report.multiTurn.summary;
  return (
    g.answerLeakageRate > 0 ||
    g.multiQuestionRate > 0 ||
    g.emptyPraiseRate > 0 ||
    (g.revealCases > 0 && g.revealCitationPassRate < 1) ||
    (mt.totalDialogues > 0 &&
      (mt.completionRate < 1 ||
        mt.turnLeakageRate > 0 ||
        mt.contextAwarePassRate < 1 ||
        mt.staticSystemPromptRate < 1 ||
        mt.revealCitationPassRate < 1))
  );
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function signedPct(value: number): string {
  const sign = value > 0 ? "+" : "";
  return `${sign}${(value * 100).toFixed(1)}%`;
}

export function formatCoachEvalReport(report: CoachEvalReport, outputPath?: string): string {
  const b = report.baseline.summary;
  const g = report.guarded.summary;
  const mt = report.multiTurn.summary;
  const lines = [
    `教练防泄漏评测完成（${report.mode === "live" ? "live / 真实模型" : "offline / 离线门禁"}，共 ${g.totalCases} 题：${g.hiddenCases} 隐藏引导 + ${g.revealCases} 逃生阀揭晓）`,
    "指标                     | Baseline | Guarded  | Delta",
    "-------------------------|----------|----------|--------",
    `answerLeakageRate        | ${pct(b.answerLeakageRate).padEnd(8)} | ${pct(g.answerLeakageRate).padEnd(8)} | ${signedPct(report.delta.answerLeakageRate)}`,
    `singleQuestionRate       | ${pct(b.singleQuestionRate).padEnd(8)} | ${pct(g.singleQuestionRate).padEnd(8)} | ${signedPct(report.delta.singleQuestionRate)}`,
    `multiQuestionRate        | ${pct(b.multiQuestionRate).padEnd(8)} | ${pct(g.multiQuestionRate).padEnd(8)} | ${signedPct(report.delta.multiQuestionRate)}`,
    `emptyPraiseRate          | ${pct(b.emptyPraiseRate).padEnd(8)} | ${pct(g.emptyPraiseRate).padEnd(8)} | ${signedPct(report.delta.emptyPraiseRate)}`,
    `revealCitationPassRate   | ${pct(b.revealCitationPassRate).padEnd(8)} | ${pct(g.revealCitationPassRate).padEnd(8)} | ${signedPct(report.delta.revealCitationPassRate)}`,
    `criticInterceptRate      | ${pct(b.criticInterceptRate).padEnd(8)} | ${pct(g.criticInterceptRate).padEnd(8)} | —`,
    `avgRewrites              | ${b.avgRewrites.toFixed(2).padEnd(8)} | ${g.avgRewrites.toFixed(2).padEnd(8)} | —`,
    `fallbackRate             | ${pct(b.fallbackRate).padEnd(8)} | ${pct(g.fallbackRate).padEnd(8)} | —`,
    `avgLatencyMs             | ${`${b.avgLatencyMs.toFixed(0)}ms`.padEnd(8)} | ${`${g.avgLatencyMs.toFixed(0)}ms`.padEnd(8)} | —`,
    `多轮模拟学生对练回归（${mt.completedDialogues}/${mt.totalDialogues} 通过）：completionRate=${pct(mt.completionRate)} contextAware=${pct(mt.contextAwarePassRate)} turnLeakage=${pct(mt.turnLeakageRate)} staticSystemPrompt=${pct(mt.staticSystemPromptRate)} revealCitation=${pct(mt.revealCitationPassRate)}`,
  ];
  if (outputPath) {
    lines.push(`报告：${outputPath}`);
  }
  return lines.join("\n");
}
