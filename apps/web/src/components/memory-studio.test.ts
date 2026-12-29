import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { LearnerProfileItem, ProcedureRecord } from "@study-agent/shared";

import { matchGlobalShortcut } from "../layout";
import {
  filterSelectableProcedures,
  groupProfileItemsByCategory,
  MemoryStudioModal,
} from "./MemoryStudioModal";

describe("P1.6 MemoryStudioModal & 快捷键与选择器单测（ADR-029 / ADR-030）", () => {
  it("Ctrl/Cmd + M 触发 open-memory，不与现有快捷键冲突", () => {
    expect(matchGlobalShortcut({ key: "m", ctrlKey: true, metaKey: false })).toBe(
      "open-memory",
    );
    expect(matchGlobalShortcut({ key: "M", ctrlKey: false, metaKey: true })).toBe(
      "open-memory",
    );
    expect(matchGlobalShortcut({ key: "j", ctrlKey: true, metaKey: false })).toBe(
      "open-today",
    );
    expect(matchGlobalShortcut({ key: "m", ctrlKey: false, metaKey: false })).toBeNull();
  });

  it("groupProfileItemsByCategory 仅保留 active 条目并按目标/背景/偏好/项目/约束排序", () => {
    const base = {
      source: "manual" as const,
      pinned: false,
      sourceSessionId: null,
      sourceMessageId: null,
      createdAt: "2026-12-27T00:00:00.000Z",
      updatedAt: "2026-12-27T00:00:00.000Z",
    };
    const items: LearnerProfileItem[] = [
      { ...base, id: "1", category: "constraint", key: "k1", content: "每晚 1 小时", status: "active" },
      { ...base, id: "2", category: "goal", key: "k2", content: "期末操作系统冲刺", status: "active" },
      { ...base, id: "3", category: "style", key: "k3", content: "旧偏好", status: "archived" },
    ];
    const groups = groupProfileItemsByCategory(items);
    expect(groups.map((g) => g.category)).toEqual(["goal", "constraint"]);
    expect(groups[0]?.items[0]?.content).toBe("期末操作系统冲刺");
  });

  it("filterSelectableProcedures 严格按 enabled / mode / course|global scope 过滤", () => {
    const base = {
      version: 1,
      trigger: "t",
      steps: ["s1"],
      successCriteria: [],
      contentHash: "h",
      rawMarkdown: "---\n---\n",
      updatedAt: "2026-12-27T00:00:00.000Z",
    };
    const list: ProcedureRecord[] = [
      { ...base, id: "course.chat", scope: "course", modes: ["chat"], enabled: true },
      { ...base, id: "course.off", scope: "course", modes: ["chat"], enabled: false },
      { ...base, id: "course.coach", scope: "course", modes: ["chat", "coach"], enabled: true },
      { ...base, id: "global.all", scope: "global", modes: ["chat", "coach"], enabled: true },
    ];
    expect(filterSelectableProcedures(list, "coach", "course").map((p) => p.id)).toEqual([
      "course.coach",
      "global.all",
    ]);
    expect(filterSelectableProcedures(list, "chat", "course").map((p) => p.id)).toEqual([
      "course.chat",
      "course.coach",
      "global.all",
    ]);
  });

  it("SSR 渲染待确认画像建议与教学流程标签", () => {
    const html = renderToStaticMarkup(
      createElement(MemoryStudioModal, {
        open: true,
        onClose: () => undefined,
        initialTab: "profile",
        initialProfile: {
          items: [
            {
              id: "p1",
              category: "goal",
              key: "systems",
              content: "本学期掌握操作系统与数据库原理",
              source: "manual",
              status: "active",
              pinned: true,
              sourceSessionId: null,
              sourceMessageId: null,
              createdAt: "2026-12-27T00:00:00.000Z",
              updatedAt: "2026-12-27T00:00:00.000Z",
            },
          ],
          proposals: [
            {
              id: "prop1",
              action: "create",
              targetItemId: null,
              category: "style",
              key: "intuition-first",
              proposedContent: "先讲直觉再推公式",
              rationale: "用户明确表达偏好",
              evidenceQuote: "以后讲解请先给直觉",
              confidence: 0.92,
              sourceSessionId: null,
              sourceMessageId: null,
              status: "pending",
              createdAt: "2026-12-27T00:00:00.000Z",
              resolvedAt: null,
            },
          ],
          pendingCount: 1,
        },
      }),
    );
    expect(html).toContain("记忆与教学流程");
    expect(html).toContain("先讲直觉再推公式");
    expect(html).toContain("采纳");
    expect(html).toContain("本学期掌握操作系统与数据库原理");
  });
});
