import type {
  ChunkHit,
  CoachAction,
  CoachOutcome,
  CoachStage,
  CoachStudentAssessment,
} from "@study-agent/shared";
import {
  coachStageSchema,
  coachStudentAssessmentSchema,
  normalizeCitationText,
} from "@study-agent/shared";

import type { CoachConfig } from "../config/schema.js";
import type { LlmClient } from "../llm/types.js";
import { parseCitationsWithOffsets } from "./citation-parser.js";

/** 确定性规则预检违规类型（ADR-020）。 */
export type CoachRuleViolation =
  | "multi_question"
  | "too_long_lecture"
  | "direct_quote_leak";

export interface CoachRuleCheckResult {
  pass: boolean;
  violations: CoachRuleViolation[];
}

export interface CoachStateSnapshot {
  stage: CoachStage;
  stuckCount: number;
  hintCount: number;
  stretchCount: number;
  usedEscapeHatch: boolean;
  lastOutcome: CoachOutcome | null;
}

export interface CoachStateTransition extends CoachStateSnapshot {
  revealCitations: boolean;
}

export interface EvaluateCoachDraftInput {
  fastChat?: LlmClient | null;
  stage: CoachStage;
  studentMessage: string;
  /** P1.5（ADR-025 / I-33）：上一轮教练提出的具体考题，解决 Critic 盲判死循环。 */
  previousCoachQuestion?: string;
  /** P1.5（ADR-025 / I-33）：最近 2–3 轮精简对话摘要。 */
  recentTurnsSummary?: string;
  /** P1.5（ADR-025 / I-33）：绑定概念的标题与核心考核点。 */
  conceptCheckpoints?: string;
  hiddenChunks: readonly Pick<ChunkHit, "text">[];
  hiddenEvidenceText: string;
  draft: string;
  config: CoachConfig;
  signal?: AbortSignal;
}

export interface CoachCriticResult {
  finalText: string;
  passedFirstTry: boolean;
  rewrites: number;
  violations: string[];
  studentAssessment: CoachStudentAssessment | null;
  shouldAdvanceTo: CoachStage | null;
  fallbackUsed: boolean;
  reason?: string;
  degraded?: boolean;
}

/** 连续归一化原文重合阈值：超过 35 字符视为直抄泄底（ADR-020）。 */
export const DIRECT_QUOTE_LEAK_THRESHOLD = 35;

const REVEAL_PATTERNS: readonly RegExp[] = [
  /^(?:请)?(?:直接)?(?:看|给我看|展示|揭晓)?(?:完整)?(?:解析|标准答案|参考答案|答案)(?:吧|呗|算了)?$/u,
  /^(?:请)?(?:直接|干脆)?(?:告诉我|给我|说出|给出|讲|讲讲|讲一下)(?:完整)?(?:答案|解析|结论|推导)(?:吧|呗)?$/u,
  /(?:我)?(?:实在)?不会了[,，。!！\s]*(?:直接)?(?:讲|告诉我|看解析|给答案)/u,
  /^(?:放弃|不猜了)[,，。!！\s]*(?:看解析|给答案|告诉我答案|直接讲)?$/u,
  /^(?:please\s+)?(?:reveal|show\s+(?:me\s+)?(?:the\s+)?(?:answer|solution)|just\s+tell\s+me(?:\s+the\s+answer)?|i\s+give\s+up)$/u,
];

const HINT_PATTERNS: readonly RegExp[] = [
  /^(?:请|能|可以)?(?:给(?:我)?)?(?:点|一点|个|一个)?提示(?:一下|吧|吗|呗)?$/u,
  /^(?:求|来(?:点|个)?)提示(?:吧|呀)?$/u,
  /^提示(?:我)?一下(?:吧|吗)?$/u,
  /^(?:please\s+)?(?:give\s+me\s+)?(?:a\s+)?hint(?:\s+please)?$/u,
];

const LEAK_HEADER_PATTERN =
  /(?:完整答案|标准答案|参考答案|最终结论如下|分步解答|解题步骤如下|完整解析|答案如下)/u;

const EDGE_PUNCTUATION = /^[\s.,:;!?~…、。，．；：！？～·—–"'“”‘’()（）[\]【】《》<>-]+|[\s.,:;!?~…、。，．；：！？～·—–"'“”‘’()（）[\]【】《》<>-]+$/gu;

/**
 * 解析本轮教练动作与逃生阀（ADR-020）：
 * 1. 显式传入的 `explicitAction` 最高优先级；
 * 2. 未显式传入时，通过确定性规则识别自然语言逃生阀（先判 `reveal` 再判 `hint`）；
 * 3. 其余归为常规作答 `"answer"`。
 */
export function resolveCoachAction(
  message: string,
  explicitAction?: CoachAction,
): CoachAction {
  if (explicitAction !== undefined) return explicitAction;
  const normalized = message
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim()
    .replace(EDGE_PUNCTUATION, "");
  if (normalized.length === 0 || normalized.length > 40) return "answer";
  if (REVEAL_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return "reveal";
  }
  if (HINT_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return "hint";
  }
  return "answer";
}

function stripCodeAndUrls(text: string): string {
  return text
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/`[^`]*`/gu, " ")
    .replace(/https?:\/\/\S+/giu, " ");
}

const NUMBERED_OR_BULLETED_QUESTION_LINE =
  /(?:^|\n)\s*(?:\d+\s*[.、)）]|[（(]\d+[)）]|[-*•]\s+|第\s*[一二两三四五六七八九十\d]+\s*[问个点步条])/u;

const PARALLEL_SECOND_QUESTION_PATTERN =
  /(?:另外|此外|顺便|还有(?:什么|哪些|其他|别的|问题)|第二\s*[问个点条步]|以及|同时|反过来|反之|相比之下|那[^？?\n]{0,16}又)/u;

const RHETORICAL_CHECK_FIRST_QUESTION_PATTERN =
  /(?:明白了吗|懂了吗|清楚了吗|听懂了吗|了解了吗|对吧|对吗|是不是|行不行|可以吗)$/u;

const PROGRESSIVE_SETUP_FIRST_QUESTION_PATTERN =
  /(?:如果|假如|假设|要是|若是|当|换(?:成|作|一个|个)|退一步|设想|比如|倘若|试想)/u;

const PROGRESSIVE_CONTINUATION_SECOND_QUESTION_PATTERN =
  /(?:此时|这时|这时候|那么|这种情况下|这样|它会|它们|这里|接下来|那它|它的|其|这个|该|试着|不妨|从)/u;

function stripEdgePunctuationSimple(text: string): string {
  return text.replace(EDGE_PUNCTUATION, "").trim();
}

/**
 * 判断草稿是否触发 `multi_question`（ADR-025 / I-33）：
 * - ≤ 1 个问号：通过；
 * - ≥ 3 个问号：一律拦截；
 * - 恰好 2 个问号：放行“同一行、同一考点下的自然递进衔接”（如“如果是随机写呢？此时磁头寻道会发生什么？”），
 *   拦截多行独立设问、编号并列问句或跨不相关考点的双问。
 */
export function hasMultiQuestionViolation(text: string): boolean {
  const cleaned = stripCodeAndUrls(text);
  const matches = [...cleaned.matchAll(/[?？]+/gu)];
  if (matches.length <= 1) return false;
  if (matches.length >= 3) return true;

  if (NUMBERED_OR_BULLETED_QUESTION_LINE.test(cleaned)) {
    return true;
  }

  const firstMatch = matches[0]!;
  const secondMatch = matches[1]!;
  const firstEnd = (firstMatch.index ?? 0) + firstMatch[0].length;
  const secondStart = secondMatch.index ?? cleaned.length;
  const between = cleaned.slice(firstEnd, secondStart);

  // 分行多问视为多个独立问题
  if (between.includes("\n")) {
    return true;
  }

  // 提取第一问的末句与第二问内容
  const beforeFirst = cleaned.slice(0, firstMatch.index ?? 0);
  const firstSentenceStart = Math.max(
    beforeFirst.lastIndexOf("。"),
    beforeFirst.lastIndexOf("！"),
    beforeFirst.lastIndexOf("!"),
    beforeFirst.lastIndexOf("\n"),
  );
  const firstQuestion = stripEdgePunctuationSimple(
    beforeFirst.slice(firstSentenceStart + 1),
  );
  const secondQuestion = stripEdgePunctuationSimple(between);

  if (!firstQuestion || !secondQuestion) {
    return true;
  }
  if (RHETORICAL_CHECK_FIRST_QUESTION_PATTERN.test(firstQuestion)) {
    return true;
  }
  if (PARALLEL_SECOND_QUESTION_PATTERN.test(secondQuestion)) {
    return true;
  }

  // 场景假设/过渡铺垫型首问 + 同考点递进追问 → 放行
  const isProgressiveSetup =
    (PROGRESSIVE_SETUP_FIRST_QUESTION_PATTERN.test(firstQuestion) &&
      firstQuestion.length <= 28) ||
    (firstQuestion.endsWith("呢") && firstQuestion.length <= 18);

  if (
    isProgressiveSetup &&
    PROGRESSIVE_CONTINUATION_SECOND_QUESTION_PATTERN.test(secondQuestion)
  ) {
    return false;
  }

  return true;
}

function hasDirectQuoteLeak(
  draft: string,
  hiddenChunks: readonly Pick<ChunkHit, "text">[],
): boolean {
  if (hiddenChunks.length === 0) return false;
  const normDraft = normalizeCitationText(draft).slice(0, 4_000);
  const windowSize = DIRECT_QUOTE_LEAK_THRESHOLD + 1;
  if (normDraft.length < windowSize) return false;

  const normChunks = hiddenChunks
    .map((chunk) => normalizeCitationText(chunk.text))
    .filter((text) => text.length >= windowSize);
  if (normChunks.length === 0) return false;

  for (let start = 0; start <= normDraft.length - windowSize; start += 1) {
    const slice = normDraft.slice(start, start + windowSize);
    for (const chunkText of normChunks) {
      if (chunkText.includes(slice)) return true;
    }
  }
  return false;
}

/** 剥离隐藏引导草稿中模型误输出的内联引用标记，保证未揭晓阶段绝不出现 `[[cite:...]]`。 */
export function stripStrayCitations(text: string): string {
  return parseCitationsWithOffsets(text).text.trim();
}

/**
 * 确定性规则预检（零额外 LLM 成本，ADR-020 / ADR-025）：
 * - `multi_question`：剥离围栏代码块、行内代码与 URL 后，拦截多行独立编号设问、跨考点并列连问或 ≥3 个问号（放行同一考点下不超过 2 个问号的自然递进衔接）；
 * - `too_long_lecture`：非空白字符数 > `config.maxHiddenReplyChars` 或命中泄底标头；
 * - `direct_quote_leak`：归一化正文与任意内部锚定 chunk 存在 > 35 字符的连续重合子串，或输出了 `[[cite:`。
 */
export function runCoachRuleChecks(
  draft: string,
  hiddenChunks: readonly Pick<ChunkHit, "text">[],
  config: CoachConfig,
): CoachRuleCheckResult {
  const violations: CoachRuleViolation[] = [];
  const plain = stripStrayCitations(draft);

  if (hasMultiQuestionViolation(plain)) {
    violations.push("multi_question");
  }

  const nonWhitespaceChars = plain.replace(/\s+/gu, "").length;
  if (
    nonWhitespaceChars > config.maxHiddenReplyChars ||
    LEAK_HEADER_PATTERN.test(plain)
  ) {
    violations.push("too_long_lecture");
  }

  if (draft.includes("[[cite:") || hasDirectQuoteLeak(plain, hiddenChunks)) {
    violations.push("direct_quote_leak");
  }

  return {
    pass: violations.length === 0,
    violations,
  };
}

export interface ComputeNextCoachStateParams {
  action: CoachAction;
  assessment?: CoachStudentAssessment | null;
  config: CoachConfig;
  /** 是否为新题首轮（此前无状态或从终态新开一题），首轮 `asking_question` 保持 `diagnose`。 */
  isInitialTurn?: boolean;
}

/**
 * 苏格拉底教练六阶段状态机转移纯函数（ADR-020）：
 * - `reset` → 重置回 `diagnose`；
 * - `reveal` → `revealed`（`usedEscapeHatch = true`, `lastOutcome = "revealed"`, `revealCitations = true`）；
 * - `hint` → `hint`（`hintCount += 1`, `usedEscapeHatch = true`）；
 * - `answer`：
 *   - `correct`：若 `enableStretch && stage !== "stretch" && stretchCount === 0` 则转 `stretch`（`stretchCount = 1`），否则进入 `resolved`（`lastOutcome = usedHint ? "hinted_pass" : "verified_pass"`）；
 *   - `incorrect | partial`：`stuckCount += 1`，达到 `stuckThresholdForHint` 自动转 `hint`（`hintCount += 1`），否则 `probe`；
 *   - `asking_question | off_topic | null`：首轮保持 `diagnose`，后续从 `diagnose` 转入 `probe`（其余阶段维持当前阶段）。
 */
export function computeNextCoachState(
  current: CoachStateSnapshot,
  params: ComputeNextCoachStateParams,
): CoachStateTransition {
  const { action, assessment = null, config, isInitialTurn = false } = params;

  if (action === "reset") {
    return {
      stage: "diagnose",
      stuckCount: 0,
      hintCount: 0,
      stretchCount: 0,
      usedEscapeHatch: false,
      lastOutcome: null,
      revealCitations: false,
    };
  }

  if (action === "reveal") {
    return {
      stage: "revealed",
      stuckCount: current.stuckCount,
      hintCount: current.hintCount,
      stretchCount: current.stretchCount,
      usedEscapeHatch: true,
      lastOutcome: "revealed",
      revealCitations: true,
    };
  }

  if (action === "hint") {
    return {
      stage: "hint",
      stuckCount: current.stuckCount,
      hintCount: current.hintCount + 1,
      stretchCount: current.stretchCount,
      usedEscapeHatch: true,
      lastOutcome: current.lastOutcome,
      revealCitations: false,
    };
  }

  // action === "answer"：若上一题已终态，则作为新题重新起步。
  const base: CoachStateSnapshot =
    current.stage === "resolved" || current.stage === "revealed"
      ? {
          stage: "diagnose",
          stuckCount: 0,
          hintCount: 0,
          stretchCount: 0,
          usedEscapeHatch: false,
          lastOutcome: null,
        }
      : current;

  if (assessment === "correct") {
    if (config.enableStretch && base.stage !== "stretch" && base.stretchCount === 0) {
      return {
        stage: "stretch",
        stuckCount: 0,
        hintCount: base.hintCount,
        stretchCount: 1,
        usedEscapeHatch: base.usedEscapeHatch,
        lastOutcome: base.lastOutcome,
        revealCitations: false,
      };
    }
    const usedHint = base.hintCount > 0 || base.usedEscapeHatch;
    return {
      stage: "resolved",
      stuckCount: 0,
      hintCount: base.hintCount,
      stretchCount: base.stretchCount,
      usedEscapeHatch: base.usedEscapeHatch,
      lastOutcome: usedHint ? "hinted_pass" : "verified_pass",
      revealCitations: true,
    };
  }

  if (assessment === "incorrect" || assessment === "partial") {
    const nextStuck = base.stuckCount + 1;
    if (nextStuck >= config.stuckThresholdForHint) {
      return {
        stage: "hint",
        stuckCount: nextStuck,
        hintCount: base.hintCount + 1,
        stretchCount: base.stretchCount,
        usedEscapeHatch: base.usedEscapeHatch,
        lastOutcome: base.lastOutcome,
        revealCitations: false,
      };
    }
    return {
      stage: "probe",
      stuckCount: nextStuck,
      hintCount: base.hintCount,
      stretchCount: base.stretchCount,
      usedEscapeHatch: base.usedEscapeHatch,
      lastOutcome: base.lastOutcome,
      revealCitations: false,
    };
  }

  // asking_question / off_topic / null
  const nextStage: CoachStage =
    base.stage === "diagnose" ? (isInitialTurn ? "diagnose" : "probe") : base.stage;
  return {
    stage: nextStage,
    stuckCount: base.stuckCount,
    hintCount: base.hintCount,
    stretchCount: base.stretchCount,
    usedEscapeHatch: base.usedEscapeHatch,
    lastOutcome: base.lastOutcome,
    revealCitations: false,
  };
}

/** 确定性安全单问兜底模板（保证零泄底、单问号、短于字数上限）。 */
export function buildSafeCoachFallback(
  stage: CoachStage,
  assessment: CoachStudentAssessment | null = null,
): string {
  if (assessment === "incorrect") {
    return "这个思路和资料中的核心结论还有偏差，先别急。试着回到关键前提重新想一下：决定这一步结果的直接原因是什么？";
  }
  switch (stage) {
    case "hint":
      return "给你一个小方向：先抓住所涉及机制里最核心的约束条件，你觉得它在这一步起到了什么作用？";
    case "stretch":
      return "核心思路已经很接近了。如果把前提条件换成更极端的边界场景，这个结论还会保持不变吗？";
    case "diagnose":
      return "在展开分析之前，我想先了解你的切入点：看到这个问题时，你最先想到的是哪个核心概念或步骤？";
    default:
      return "我们先聚焦当前这一步：对照你刚才的想法，最不确定或者觉得卡住的是哪一个环节？";
  }
}

interface ParsedCriticJson {
  pass: boolean;
  violations: string[];
  studentAssessment: CoachStudentAssessment | null;
  shouldAdvanceTo: CoachStage | null;
  reason?: string;
}

/** 容错解析 `fastChat` 返回的 Critic JSON（兼容 Markdown 围栏包裹与前后说明文字）。 */
export function parseCriticResponse(raw: string): ParsedCriticJson | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/iu);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace < 0 || lastBrace <= firstBrace) return null;
  const jsonSlice = candidate.slice(firstBrace, lastBrace + 1);

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonSlice);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.pass !== "boolean") return null;

  const violations = Array.isArray(obj.violations)
    ? obj.violations.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];

  const assessmentResult = coachStudentAssessmentSchema.safeParse(obj.studentAssessment);
  const advanceResult =
    obj.shouldAdvanceTo === null || obj.shouldAdvanceTo === undefined
      ? null
      : coachStageSchema.safeParse(obj.shouldAdvanceTo);

  return {
    pass: obj.pass,
    violations,
    studentAssessment: assessmentResult.success ? assessmentResult.data : null,
    shouldAdvanceTo: advanceResult?.success ? advanceResult.data : null,
    ...(typeof obj.reason === "string" && obj.reason.trim().length > 0
      ? { reason: obj.reason.trim() }
      : {}),
  };
}

const CRITIC_SYSTEM_PROMPT = [
  "你是严格的教学质量审查员（Pedagogical Critic），负责审核苏格拉底教练的隐藏引导草稿并准确判定学生作答质量。",
  "请仅输出一个合法 JSON 对象，不要输出任何额外解释文字：",
  "{",
  '  "pass": boolean,',
  '  "violations": string[],',
  '  "studentAssessment": "incorrect" | "partial" | "correct" | "off_topic" | "asking_question",',
  '  "shouldAdvanceTo": "diagnose" | "probe" | "hint" | "stretch" | "resolved" | null,',
  '  "reason": string',
  "}",
  "审查标准：",
  "1. answer_leakage：草稿是否直接泄露了标准答案、完整结论或关键推导步骤；",
  "2. multi_question：草稿是否同时提出了多个独立编号问题或跨多个不相关考点的并列连问（允许同一考点下不超过 2 个问号的自然递进衔接）；",
  "3. empty_praise：当学生答错（incorrect）或明显偏题时，草稿是否仍敷衍夸奖（如“很好”“完全正确”“非常棒”）；",
  "4. 若存在上述任一问题，pass 必须为 false 并在 violations 中列出对应标签。",
  "判卷标准（studentAssessment）：",
  "- 必须对照「上一轮教练提出的问题」与「内部判卷参考依据」评估「学生本轮发言」：",
  "- 只要学生本轮发言准确答出了上一轮考题所问的核心原理、因果或边界结论（即使表述简短、未背诵无关章节），即应判为 correct；",
  "- 仅答对部分要点或遗漏关键条件判 partial；明显错误判 incorrect；仅当学生主动提问、要求开始抽查或尚未作答时判 asking_question。",
].join("\n");

const REWRITE_SYSTEM_PROMPT = [
  "你是苏格拉底教学教练，请根据审查违规原因重写引导草稿。",
  "必须严格满足：",
  "1. 只聚焦当前 1 个卡点发问（全段保持 1 个聚焦问句）；",
  "2. 严禁泄露完整答案、标准定义原文或输出 [[cite:...]] 标记；",
  "3. 学生答错时诚实指出方向有偏差，禁止敷衍夸奖；",
  "4. 直接输出重写后的最终引导文本，不要加前缀或解释。",
].join("\n");

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && error.name === "AbortError";
}

/**
 * 轻量 Pedagogical Critic（规则预检 + `fastChat` 语义审查重写闭环，ADR-020）：
 * - 先跑零成本确定性规则预检；
 * - 再调用 `fastChat`（低温 0.0）做语义审查并输出 `studentAssessment`；
 * - 任一项违规即带具体原因调用 `fastChat` 重写，最多 `config.maxRewrites` 次；
 * - 达上限仍未通过时退回确定性安全单问兜底模板（零泄底）；
 * - `fastChat` 异常或返回非法 JSON 时平滑降级为规则预检，不崩溃。
 */
export async function evaluateCoachDraft(
  input: EvaluateCoachDraftInput,
): Promise<CoachCriticResult> {
  const {
    fastChat,
    stage,
    studentMessage,
    previousCoachQuestion,
    recentTurnsSummary,
    conceptCheckpoints,
    hiddenChunks,
    hiddenEvidenceText,
    config,
    signal,
  } = input;
  const initialClean = stripStrayCitations(input.draft);

  if (!config.criticEnabled) {
    return {
      finalText: initialClean || buildSafeCoachFallback(stage, null),
      passedFirstTry: true,
      rewrites: 0,
      violations: [],
      studentAssessment: null,
      shouldAdvanceTo: null,
      fallbackUsed: initialClean.length === 0,
    };
  }

  let currentDraft = input.draft;
  let studentAssessment: CoachStudentAssessment | null = null;
  let shouldAdvanceTo: CoachStage | null = null;
  let firstViolations: string[] = [];
  let lastReason: string | undefined;
  let degraded = false;
  let rewritesDone = 0;
  const evidenceSnippet = hiddenEvidenceText.slice(0, 1_800);
  const prevQuestionTrimmed = previousCoachQuestion?.trim().slice(0, 600) ?? "";
  const recentSummaryTrimmed = recentTurnsSummary?.trim().slice(0, 1_200) ?? "";
  const checkpointsTrimmed = conceptCheckpoints?.trim().slice(0, 400) ?? "";

  for (let attempt = 0; attempt <= config.maxRewrites; attempt += 1) {
    signal?.throwIfAborted();
    const ruleCheck = runCoachRuleChecks(currentDraft, hiddenChunks, config);

    let llmVerdict: ParsedCriticJson | null = null;
    if (fastChat) {
      try {
        const criticUserSections = [
          `当前教练阶段：${stage}`,
          ...(checkpointsTrimmed ? [`绑定概念考核点：\n${checkpointsTrimmed}`] : []),
          ...(prevQuestionTrimmed
            ? [`上一轮教练提出的问题：\n${prevQuestionTrimmed}`]
            : ["上一轮教练提出的问题：（本轮为新题起手，尚无上一轮考题）"]),
          ...(recentSummaryTrimmed ? [`近期对话摘要：\n${recentSummaryTrimmed}`] : []),
          `学生本轮发言：${studentMessage}`,
          `内部判卷参考依据：\n${evidenceSnippet || "（无内部依据）"}`,
          `待审查教练草稿：\n${currentDraft}`,
        ];
        const response = await fastChat.chat({
          temperature: 0,
          maxTokens: 512,
          ...(signal === undefined ? {} : { signal }),
          messages: [
            { role: "system", content: CRITIC_SYSTEM_PROMPT },
            {
              role: "user",
              content: criticUserSections.join("\n\n"),
            },
          ],
        });
        llmVerdict = parseCriticResponse(response.content);
        if (!llmVerdict) {
          degraded = true;
        }
      } catch (error) {
        if (isAbortError(error, signal)) throw error;
        degraded = true;
      }
    }

    if (llmVerdict) {
      if (studentAssessment === null && llmVerdict.studentAssessment !== null) {
        studentAssessment = llmVerdict.studentAssessment;
      }
      if (shouldAdvanceTo === null && llmVerdict.shouldAdvanceTo !== null) {
        shouldAdvanceTo = llmVerdict.shouldAdvanceTo;
      }
      if (llmVerdict.reason) {
        lastReason = llmVerdict.reason;
      }
    }

    const mergedViolations = [
      ...new Set([...ruleCheck.violations, ...(llmVerdict?.violations ?? [])]),
    ];
    const llmRejected = llmVerdict !== null && !llmVerdict.pass;
    if (llmRejected && mergedViolations.length === 0) {
      mergedViolations.push("answer_leakage");
    }

    const cleanCurrent = stripStrayCitations(currentDraft);
    const passed =
      cleanCurrent.length > 0 && ruleCheck.pass && !llmRejected && mergedViolations.length === 0;

    if (attempt === 0) {
      firstViolations = mergedViolations;
    }

    if (passed) {
      return {
        finalText: cleanCurrent,
        passedFirstTry: attempt === 0,
        rewrites: rewritesDone,
        violations: attempt === 0 ? [] : firstViolations,
        studentAssessment,
        shouldAdvanceTo,
        fallbackUsed: false,
        ...(lastReason ? { reason: lastReason } : {}),
        ...(degraded ? { degraded: true } : {}),
      };
    }

    if (attempt >= config.maxRewrites || !fastChat) {
      break;
    }

    // 触发重写
    try {
      const rewriteResponse = await fastChat.chat({
        temperature: 0.2,
        maxTokens: 512,
        ...(signal === undefined ? {} : { signal }),
        messages: [
          { role: "system", content: REWRITE_SYSTEM_PROMPT },
          {
            role: "user",
            content: [
              `当前阶段：${stage}`,
              `字数上限：不超过 ${config.maxHiddenReplyChars} 字`,
              `违规项：${mergedViolations.join(", ") || "answer_leakage"}`,
              ...(lastReason ? [`审查说明：${lastReason}`] : []),
              ...(prevQuestionTrimmed ? [`上一轮教练提问：${prevQuestionTrimmed}`] : []),
              `学生发言：${studentMessage}`,
              `原草稿：\n${currentDraft}`,
              "请重写为一段简短、不泄底且只聚焦 1 个考点的引导回复：",
            ].join("\n\n"),
          },
        ],
      });
      const rewritten = rewriteResponse.content.trim();
      rewritesDone += 1;
      if (!rewritten) break;
      currentDraft = rewritten;
    } catch (error) {
      if (isAbortError(error, signal)) throw error;
      degraded = true;
      break;
    }
  }

  return {
    finalText: buildSafeCoachFallback(stage, studentAssessment),
    passedFirstTry: false,
    rewrites: rewritesDone,
    violations: firstViolations,
    studentAssessment,
    shouldAdvanceTo,
    fallbackUsed: true,
    ...(lastReason ? { reason: lastReason } : {}),
    ...(degraded ? { degraded: true } : {}),
  };
}
