import { describe, expect, it } from "vitest";

import type { FsrsCardState, MasteryLevel } from "@study-agent/shared";

import {
  applyEvidenceToConcept,
  cardToFsrsState,
  computeRetrievability,
  createInitialFsrsState,
  fsrsStateToCard,
} from "./fsrs.js";

function makeConcept(
  masteryLevel: MasteryLevel = "unseen",
  fsrs: FsrsCardState = createInitialFsrsState(),
): { masteryLevel: MasteryLevel; fsrs: FsrsCardState } {
  return { masteryLevel, fsrs };
}

function addDays(base: Date, days: number): Date {
  return new Date(base.getTime() + days * 86_400_000);
}

describe("memory/fsrs: FSRS-6 调度与四级证据防虚增状态机", () => {
  it("新卡（未复习）的实时可提取性返回 null，且 FsrsCardState ↔ Card 往返保真", () => {
    const now = new Date("2026-03-01T08:00:00.000Z");
    const initial = createInitialFsrsState();
    expect(computeRetrievability(initial, now)).toBeNull();

    const emptyCard = fsrsStateToCard(initial, now);
    expect(emptyCard.reps).toBe(0);
    expect(emptyCard.state).toBe(0);
    expect(emptyCard.last_review).toBeUndefined();

    const converted = cardToFsrsState(emptyCard, null, now);
    expect(converted.reps).toBe(0);
    expect(converted.state).toBe(0);
    expect(converted.lastReview).toBeNull();
  });

  it("连续 10 次 exposure（普通查阅）停留在 exposed 且 FSRS 卡片零改动", () => {
    let state = makeConcept("unseen");
    const base = new Date("2026-03-01T08:00:00.000Z");

    for (let i = 0; i < 10; i += 1) {
      const res = applyEvidenceToConcept({
        concept: state,
        evidenceTier: "exposure",
        fsrsRating: null,
        verifiedPassCount: 0,
        now: addDays(base, i),
      });
      expect(res.masteryLevel).toBe("exposed");
      expect(res.fsrsUpdated).toBe(false);
      expect(res.fsrs).toEqual(createInitialFsrsState());
      expect(res.retrievability).toBeNull();
      state = { masteryLevel: res.masteryLevel, fsrs: res.fsrs };
    }
  });

  it("连续 10 次 self_claim（known）仅停留在 claimed、绝不晋升 mastered 且 FSRS 稳定性不变", () => {
    let state = makeConcept("unseen");
    const base = new Date("2026-03-01T08:00:00.000Z");

    for (let i = 0; i < 10; i += 1) {
      const res = applyEvidenceToConcept({
        concept: state,
        evidenceTier: "self_claim",
        fsrsRating: null,
        verifiedPassCount: 0,
        now: addDays(base, i),
      });
      expect(res.masteryLevel).toBe("claimed");
      expect(res.fsrsUpdated).toBe(false);
      expect(res.fsrs.stability).toBe(0);
      expect(res.fsrs.reps).toBe(0);
      expect(res.fsrs.due).toBeNull();
      state = { masteryLevel: res.masteryLevel, fsrs: res.fsrs };
    }

    // 对已 developing / mastered 的概念自评 known 不破坏现有等级与 FSRS 参数
    const developing = makeConcept("developing", {
      ...createInitialFsrsState(),
      state: 1,
      stability: 2.3,
      difficulty: 2.1,
      reps: 1,
      due: "2026-03-02T08:00:00.000Z",
      lastReview: "2026-03-01T08:00:00.000Z",
    });
    const resDev = applyEvidenceToConcept({
      concept: developing,
      evidenceTier: "self_claim",
      fsrsRating: null,
      verifiedPassCount: 1,
      now: base,
    });
    expect(resDev.masteryLevel).toBe("developing");
    expect(resDev.fsrs).toEqual(developing.fsrs);
  });

  it("self_claim（forgot / Again）立刻置 fsrs.due = now 入今日队列，并将 mastered 降为 developing", () => {
    const t0 = new Date("2026-03-01T08:00:00.000Z");
    const easy = applyEvidenceToConcept({
      concept: makeConcept("unseen"),
      evidenceTier: "verified_pass",
      fsrsRating: 4,
      verifiedPassCount: 0,
      now: t0,
    });
    expect(easy.masteryLevel).toBe("mastered");
    expect(easy.fsrs.state).toBe(2);

    const t1 = addDays(t0, 3);
    const forgot = applyEvidenceToConcept({
      concept: { masteryLevel: easy.masteryLevel, fsrs: easy.fsrs },
      evidenceTier: "self_claim",
      fsrsRating: 1,
      verifiedPassCount: 1,
      now: t1,
    });
    expect(forgot.masteryLevel).toBe("developing");
    expect(forgot.fsrsUpdated).toBe(true);
    expect(forgot.fsrs.due).toBe(t1.toISOString());
    expect(forgot.fsrs.lapses).toBe(1);
    expect(forgot.fsrs.stability).toBeLessThan(easy.fsrs.stability);
  });

  it("coach 逃生阀 reveal（exposure + Again）记 Again、增加 lapses 并降级已掌握概念，非 mastered 记为 exposed", () => {
    const t0 = new Date("2026-03-01T08:00:00.000Z");
    const mastered = applyEvidenceToConcept({
      concept: makeConcept("unseen"),
      evidenceTier: "verified_pass",
      fsrsRating: 4,
      verifiedPassCount: 0,
      now: t0,
    });
    expect(mastered.masteryLevel).toBe("mastered");

    const t1 = addDays(t0, 5);
    const revealedMastered = applyEvidenceToConcept({
      concept: { masteryLevel: mastered.masteryLevel, fsrs: mastered.fsrs },
      evidenceTier: "exposure",
      fsrsRating: 1,
      verifiedPassCount: 1,
      now: t1,
    });
    expect(revealedMastered.masteryLevel).toBe("developing");
    expect(revealedMastered.fsrsUpdated).toBe(true);
    expect(revealedMastered.fsrs.lapses).toBe(mastered.fsrs.lapses + 1);
    expect(revealedMastered.fsrs.stability).toBeLessThan(mastered.fsrs.stability);
    expect(revealedMastered.fsrs.scheduledDays).toBeLessThan(mastered.fsrs.scheduledDays);

    // 原为 claimed 或 developing 触发 reveal 时降回 exposed
    const revealedClaimed = applyEvidenceToConcept({
      concept: makeConcept("claimed"),
      evidenceTier: "exposure",
      fsrsRating: 1,
      verifiedPassCount: 0,
      now: t0,
    });
    expect(revealedClaimed.masteryLevel).toBe("exposed");
    expect(revealedClaimed.fsrsUpdated).toBe(true);
    expect(revealedClaimed.fsrs.reps).toBe(1);
  });

  it("连续多次 hinted_pass（Hard）均止步 developing，绝不晋升 mastered", () => {
    let state = makeConcept("unseen");
    let now = new Date("2026-03-01T08:00:00.000Z");

    for (let i = 0; i < 6; i += 1) {
      const res = applyEvidenceToConcept({
        concept: state,
        evidenceTier: "hinted_pass",
        fsrsRating: 2,
        verifiedPassCount: 0,
        now,
      });
      expect(res.masteryLevel).toBe("developing");
      expect(res.fsrsUpdated).toBe(true);
      expect(res.fsrs.reps).toBe(i + 1);
      state = { masteryLevel: res.masteryLevel, fsrs: res.fsrs };
      now = addDays(now, Math.max(1, res.fsrs.scheduledDays + 1));
    }
  });

  it("连续独立 verified_pass 晋升 mastered，scheduledDays 单调增长，时间流逝后 retrievability 单调衰减", () => {
    const t0 = new Date("2026-03-01T08:00:00.000Z");
    const pass1 = applyEvidenceToConcept({
      concept: makeConcept("unseen"),
      evidenceTier: "verified_pass",
      fsrsRating: 3,
      verifiedPassCount: 0,
      now: t0,
    });
    // 首次 Good（S ≈ 2.31 < 3.0 且累计实证次数 = 1 < 2）先进入 developing
    expect(pass1.masteryLevel).toBe("developing");
    expect(pass1.fsrs.stability).toBeGreaterThan(0);
    expect(pass1.fsrs.stability).toBeLessThan(3.0);

    // 隔天第二次独立通关：晋升 mastered
    const t1 = addDays(t0, 1);
    const pass2 = applyEvidenceToConcept({
      concept: { masteryLevel: pass1.masteryLevel, fsrs: pass1.fsrs },
      evidenceTier: "verified_pass",
      fsrsRating: 3,
      verifiedPassCount: 1,
      now: t1,
    });
    expect(pass2.masteryLevel).toBe("mastered");
    expect(pass2.fsrs.scheduledDays).toBeGreaterThan(pass1.fsrs.scheduledDays);
    expect(pass2.fsrs.stability).toBeGreaterThan(pass1.fsrs.stability);

    // 到期日第三次独立通关：间隔继续单调拉长
    const t2 = new Date(pass2.fsrs.due!);
    const pass3 = applyEvidenceToConcept({
      concept: { masteryLevel: pass2.masteryLevel, fsrs: pass2.fsrs },
      evidenceTier: "verified_pass",
      fsrsRating: 3,
      verifiedPassCount: 2,
      now: t2,
    });
    expect(pass3.masteryLevel).toBe("mastered");
    expect(pass3.fsrs.scheduledDays).toBeGreaterThan(pass2.fsrs.scheduledDays);
    expect(pass3.fsrs.stability).toBeGreaterThan(pass2.fsrs.stability);

    // 模拟时间流逝：可提取性 R(t) 严格单调衰减
    const r0 = computeRetrievability(pass3.fsrs, t2);
    const r10 = computeRetrievability(pass3.fsrs, addDays(t2, 10));
    const r30 = computeRetrievability(pass3.fsrs, addDays(t2, 30));
    const r90 = computeRetrievability(pass3.fsrs, addDays(t2, 90));
    expect(r0).not.toBeNull();
    expect(r10).not.toBeNull();
    expect(r30).not.toBeNull();
    expect(r90).not.toBeNull();
    expect(r0!).toBeCloseTo(1, 3);
    expect(r10!).toBeLessThan(r0!);
    expect(r30!).toBeLessThan(r10!);
    expect(r90!).toBeLessThan(r30!);
    expect(r90!).toBeGreaterThanOrEqual(0);
  });

  it("非法证据层级与 FSRS 评分组合抛出错误，守住防虚增红线", () => {
    const now = new Date("2026-03-01T08:00:00.000Z");
    const concept = makeConcept("unseen");

    expect(() =>
      applyEvidenceToConcept({
        concept,
        evidenceTier: "exposure",
        fsrsRating: 3,
        verifiedPassCount: 0,
        now,
      }),
    ).toThrow(/exposure/);

    expect(() =>
      applyEvidenceToConcept({
        concept,
        evidenceTier: "self_claim",
        fsrsRating: 4,
        verifiedPassCount: 0,
        now,
      }),
    ).toThrow(/self_claim/);

    expect(() =>
      applyEvidenceToConcept({
        concept,
        evidenceTier: "hinted_pass",
        fsrsRating: 3,
        verifiedPassCount: 0,
        now,
      }),
    ).toThrow(/hinted_pass/);

    expect(() =>
      applyEvidenceToConcept({
        concept,
        evidenceTier: "verified_pass",
        fsrsRating: 1,
        verifiedPassCount: 0,
        now,
      }),
    ).toThrow(/verified_pass/);
  });
});
