import {
  createEmptyCard,
  fsrs,
  generatorParameters,
  Rating,
  State,
  type Card,
  type FSRS,
  type Grade,
} from "ts-fsrs";

import type {
  Concept,
  EvidenceTier,
  FsrsCardState,
  FsrsRating,
  MasteryLevel,
} from "@study-agent/shared";

import { defaultMemoryConfig, type MemoryConfig } from "../config/schema.js";

const MS_PER_DAY = 86_400_000;

/** 晋升 `mastered` 所需的最小 FSRS 稳定性（天）或累计无提示实证通关次数（ADR-022）。 */
export const MASTERED_MIN_STABILITY_DAYS = 3.0;
export const MASTERED_MIN_VERIFIED_PASSES = 2;

export type FsrsScheduleConfig = Pick<
  MemoryConfig,
  "fsrsRequestRetention" | "fsrsMaximumInterval"
>;

export interface ApplyEvidenceInput {
  concept: Pick<Concept, "masteryLevel" | "fsrs">;
  evidenceTier: EvidenceTier;
  fsrsRating: FsrsRating | null;
  /** 本次事件之前已累计的无逃生阀 `verified_pass` 次数。 */
  verifiedPassCount: number;
  now: Date;
  config?: Partial<FsrsScheduleConfig>;
}

export interface ApplyEvidenceResult {
  masteryLevel: MasteryLevel;
  previousMasteryLevel: MasteryLevel;
  fsrs: FsrsCardState;
  retrievability: number | null;
  prevStability: number | null;
  nextStability: number | null;
  prevDifficulty: number | null;
  nextDifficulty: number | null;
  fsrsUpdated: boolean;
}

/** 创建全新的空 FSRS-6 卡片持久化状态（与 SQLite `concepts` 默认列一致）。 */
export function createInitialFsrsState(): FsrsCardState {
  return {
    state: 0,
    due: null,
    stability: 0,
    difficulty: 0,
    elapsedDays: 0,
    scheduledDays: 0,
    learningSteps: 0,
    reps: 0,
    lapses: 0,
    lastReview: null,
  };
}

/** 构造确定性的 `ts-fsrs`（FSRS-6）调度器实例（关闭 fuzz 保证可复现性，ADR-022）。 */
export function createFsrsScheduler(config?: Partial<FsrsScheduleConfig>): FSRS {
  const requestRetention =
    config?.fsrsRequestRetention ?? defaultMemoryConfig.fsrsRequestRetention;
  const maximumInterval =
    config?.fsrsMaximumInterval ?? defaultMemoryConfig.fsrsMaximumInterval;
  return fsrs(
    generatorParameters({
      request_retention: requestRetention,
      maximum_interval: maximumInterval,
      enable_fuzz: false,
    }),
  );
}

function parseDateOrNull(iso: string | null): Date | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function toFsrsStateCode(value: State): 0 | 1 | 2 | 3 {
  if (value === State.Learning) return 1;
  if (value === State.Review) return 2;
  if (value === State.Relearning) return 3;
  return 0;
}

function toTsFsrsState(value: FsrsCardState["state"]): State {
  if (value === 1) return State.Learning;
  if (value === 2) return State.Review;
  if (value === 3) return State.Relearning;
  return State.New;
}

function toTsFsrsGrade(rating: FsrsRating): Grade {
  if (rating === 1) return Rating.Again;
  if (rating === 2) return Rating.Hard;
  if (rating === 3) return Rating.Good;
  return Rating.Easy;
}

/** 将持久化 `FsrsCardState` 转换为 `ts-fsrs` `Card` 对象。 */
export function fsrsStateToCard(state: FsrsCardState, now: Date): Card {
  if (state.reps === 0 && state.state === 0 && state.lastReview === null) {
    return createEmptyCard(now);
  }
  const due = parseDateOrNull(state.due) ?? now;
  const lastReview = parseDateOrNull(state.lastReview);
  return {
    due,
    stability: state.stability,
    difficulty: state.difficulty,
    scheduled_days: state.scheduledDays,
    learning_steps: state.learningSteps,
    reps: state.reps,
    lapses: state.lapses,
    state: toTsFsrsState(state.state),
    ...(lastReview ? { last_review: lastReview } : {}),
  };
}

/** 将 `ts-fsrs` 调度后的 `Card` 转换回持久化 `FsrsCardState`。 */
export function cardToFsrsState(
  card: Card,
  prevLastReview: string | null,
  reviewAt: Date,
): FsrsCardState {
  const prevDate = parseDateOrNull(prevLastReview);
  const elapsedDays =
    prevDate === null
      ? 0
      : Math.max(0, Math.floor((reviewAt.getTime() - prevDate.getTime()) / MS_PER_DAY));

  return {
    state: toFsrsStateCode(card.state),
    due: card.due.toISOString(),
    stability: Number.isFinite(card.stability) && card.stability >= 0 ? card.stability : 0,
    difficulty: Number.isFinite(card.difficulty) && card.difficulty >= 0 ? card.difficulty : 0,
    elapsedDays,
    scheduledDays:
      Number.isFinite(card.scheduled_days) && card.scheduled_days >= 0
        ? Math.round(card.scheduled_days)
        : 0,
    learningSteps:
      Number.isFinite(card.learning_steps) && card.learning_steps >= 0
        ? Math.floor(card.learning_steps)
        : 0,
    reps: Number.isFinite(card.reps) && card.reps >= 0 ? Math.floor(card.reps) : 0,
    lapses: Number.isFinite(card.lapses) && card.lapses >= 0 ? Math.floor(card.lapses) : 0,
    lastReview: card.last_review ? card.last_review.toISOString() : null,
  };
}

/**
 * 实时动态计算卡片在 `now` 时刻的可提取性 $R(t) \in [0, 1]$（ADR-022）。
 * 未复习过的新卡（`reps === 0 || lastReview === null`）返回 `null`。
 */
export function computeRetrievability(
  fsrsState: FsrsCardState,
  now: Date = new Date(),
  config?: Partial<FsrsScheduleConfig>,
): number | null {
  if (fsrsState.reps === 0 || fsrsState.lastReview === null) {
    return null;
  }
  const scheduler = createFsrsScheduler(config);
  const card = fsrsStateToCard(fsrsState, now);
  const raw = scheduler.retrievability(card, now);
  if (!Number.isFinite(raw)) return null;
  return Math.min(1, Math.max(0, raw));
}

function scheduleNextCard(
  current: FsrsCardState,
  rating: FsrsRating,
  now: Date,
  config?: Partial<FsrsScheduleConfig>,
): FsrsCardState {
  const scheduler = createFsrsScheduler(config);
  const card = fsrsStateToCard(current, now);
  const scheduled = scheduler.next(card, now, toTsFsrsGrade(rating));
  return cardToFsrsState(scheduled.card, current.lastReview, now);
}

/**
 * 四级证据状态机 + FSRS-6 衰减调度纯函数（严格执行 ADR-022 防虚增不变量）：
 * - `exposure` + `null`（普通查阅）：仅 `unseen → exposed`，FSRS 零改动；
 * - `exposure` + `Again(1)`（coach 逃生阀 `reveal`）：记 `Again`，原 `mastered` 降回 `developing`，其余为 `exposed`；
 * - `self_claim` + `null`（自评 `"known"`）：仅 `unseen/exposed → claimed`，FSRS 零改动，绝不晋升 `mastered`；
 * - `self_claim` + `Again(1)`（自评 `"forgot"`）：记 `Again` 且 `due = now` 立即入今日队列，原 `mastered` 降回 `developing`；
 * - `hinted_pass` + `Hard(2)`：更新 FSRS，掌握等级最高为 `developing`，绝不晋升 `mastered`；
 * - `verified_pass` + `Good(3)/Easy(4)`：唯一可晋升 `mastered` 通道（`S >= 3.0 || verifiedPassCount + 1 >= 2`）。
 */
export function applyEvidenceToConcept(input: ApplyEvidenceInput): ApplyEvidenceResult {
  const { concept, evidenceTier, fsrsRating, verifiedPassCount, now, config } = input;
  const previousMasteryLevel = concept.masteryLevel;
  const prevFsrs: FsrsCardState = { ...concept.fsrs };
  const prevStability = prevFsrs.stability;
  const prevDifficulty = prevFsrs.difficulty;

  let nextMasteryLevel: MasteryLevel = previousMasteryLevel;
  let nextFsrs: FsrsCardState = prevFsrs;
  let fsrsUpdated = false;

  switch (evidenceTier) {
    case "exposure": {
      if (fsrsRating === null) {
        nextMasteryLevel = previousMasteryLevel === "unseen" ? "exposed" : previousMasteryLevel;
      } else if (fsrsRating === 1) {
        nextFsrs = scheduleNextCard(prevFsrs, 1, now, config);
        fsrsUpdated = true;
        nextMasteryLevel = previousMasteryLevel === "mastered" ? "developing" : "exposed";
      } else {
        throw new Error(`exposure 证据仅允许 fsrsRating 为 null 或 1（Again），收到：${fsrsRating}`);
      }
      break;
    }

    case "self_claim": {
      if (fsrsRating === null) {
        nextMasteryLevel =
          previousMasteryLevel === "unseen" || previousMasteryLevel === "exposed"
            ? "claimed"
            : previousMasteryLevel;
      } else if (fsrsRating === 1) {
        const scheduled = scheduleNextCard(prevFsrs, 1, now, config);
        nextFsrs = {
          ...scheduled,
          due: now.toISOString(),
        };
        fsrsUpdated = true;
        nextMasteryLevel = previousMasteryLevel === "mastered" ? "developing" : previousMasteryLevel;
      } else {
        throw new Error(
          `self_claim 证据仅允许 fsrsRating 为 null 或 1（Again），收到：${fsrsRating}`,
        );
      }
      break;
    }

    case "hinted_pass": {
      if (fsrsRating !== 2) {
        throw new Error(`hinted_pass 证据必须使用 fsrsRating = 2（Hard），收到：${String(fsrsRating)}`);
      }
      nextFsrs = scheduleNextCard(prevFsrs, 2, now, config);
      fsrsUpdated = true;
      nextMasteryLevel = "developing";
      break;
    }

    case "verified_pass": {
      if (fsrsRating !== 3 && fsrsRating !== 4) {
        throw new Error(
          `verified_pass 证据必须使用 fsrsRating = 3（Good）或 4（Easy），收到：${String(fsrsRating)}`,
        );
      }
      nextFsrs = scheduleNextCard(prevFsrs, fsrsRating, now, config);
      fsrsUpdated = true;
      const nextVerifiedPasses = Math.max(0, Math.floor(verifiedPassCount)) + 1;
      const qualifiesMastered =
        previousMasteryLevel === "mastered" ||
        nextFsrs.stability >= MASTERED_MIN_STABILITY_DAYS ||
        nextVerifiedPasses >= MASTERED_MIN_VERIFIED_PASSES;
      nextMasteryLevel = qualifiesMastered ? "mastered" : "developing";
      break;
    }
  }

  return {
    masteryLevel: nextMasteryLevel,
    previousMasteryLevel,
    fsrs: nextFsrs,
    retrievability: computeRetrievability(nextFsrs, now, config),
    prevStability,
    nextStability: nextFsrs.stability,
    prevDifficulty,
    nextDifficulty: nextFsrs.difficulty,
    fsrsUpdated,
  };
}
