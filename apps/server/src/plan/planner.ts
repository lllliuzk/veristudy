import { z } from "zod";

import type {
  Course,
  StudyPlanGenerationMode,
  StudyPlanTaskKind,
} from "@study-agent/shared";

import type { Db } from "../db/connection.js";
import {
  listActiveSummariesByDocument,
  listConceptsByCourse,
  listIndexedDocumentsByCourse,
} from "../db/index.js";
import type { LlmClient } from "../llm/types.js";
import type { Logger } from "../utils/logger.js";
import { errorMessage, noopLogger } from "../utils/logger.js";
import { parseLlmJson } from "../utils/llm-json.js";

const MAX_CANDIDATE_UNITS = 28;
const MAX_CONCEPT_UNITS = 15;
const MAX_SEGMENTS_PER_DOC = 6;

const llmTaskItemSchema = z.object({
  title: z.string().min(1),
  description: z.string().nullable().optional(),
  taskKind: z.enum(["read_section", "review_concept", "practice", "custom"]).optional(),
  estimatedMinutes: z.number().finite().optional(),
  documentId: z.string().nullable().optional(),
  summaryNodeId: z.string().nullable().optional(),
  pageStart: z.number().int().positive().nullable().optional(),
  pageEnd: z.number().int().positive().nullable().optional(),
  conceptId: z.string().nullable().optional(),
});

const llmPlanPayloadSchema = z.object({
  title: z.string().min(1).optional(),
  rationale: z.string().nullable().optional(),
  phases: z
    .array(
      z.object({
        phaseTitle: z.string().min(1),
        items: z.array(llmTaskItemSchema),
      }),
    )
    .min(1),
});

export interface CourseDocumentUnit {
  documentId: string;
  documentTitle: string;
  summaryNodeId: string | null;
  title: string;
  pageStart: number | null;
  pageEnd: number | null;
  estimatedMinutes: number;
}

export interface CourseConceptUnit {
  conceptId: string;
  title: string;
  masteryLevel: string;
  documentId: string | null;
  estimatedMinutes: number;
}

export interface CourseStudyUnits {
  documentUnits: CourseDocumentUnit[];
  conceptUnits: CourseConceptUnit[];
  validDocumentIds: Set<string>;
  validSummaryIds: Set<string>;
  validConceptIds: Set<string>;
}

export interface PlannedTaskDraft {
  phaseTitle: string | null;
  title: string;
  description: string | null;
  taskKind: StudyPlanTaskKind;
  estimatedMinutes: number;
  priority: number;
  ordinal: number;
  documentId: string | null;
  summaryNodeId: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  conceptId: string | null;
}

export interface GeneratedPlanDraft {
  title: string;
  generationMode: StudyPlanGenerationMode;
  aiRationale: string | null;
  tasks: PlannedTaskDraft[];
}

function clampMinutes(value: number | undefined, fallback = 25): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(10, Math.min(120, Math.round(value)));
}

/**
 * 汇总课程内可供规划排期的真实学习单元（ADR-028）：
 * - 文档优先排除已对齐/普通转录稿（若课程只有转录稿则保留）；
 * - 文档优先消费 `active_version` W1 `section` 摘要节点，无摘要时按 12 页/段切分（单文档上限 6 段）；
 * - 概念仅纳入非 `mastered`（或已到期）原子概念（最多 15 个）。
 */
export function buildCourseStudyUnits(
  db: Db,
  courseId: string,
  documentIds?: readonly string[],
  nowMs: number = Date.now(),
): CourseStudyUnits {
  const allIndexed = listIndexedDocumentsByCourse(db, {
    courseId,
    ...(documentIds !== undefined ? { documentIds } : {}),
  });
  const primaryDocs = allIndexed.filter((doc) => doc.kind !== "transcript");
  const docsToPlan = primaryDocs.length > 0 ? primaryDocs : allIndexed;

  const validDocumentIds = new Set(allIndexed.map((d) => d.id));
  const validSummaryIds = new Set<string>();
  const documentUnits: CourseDocumentUnit[] = [];

  for (const doc of docsToPlan) {
    const sectionSummaries = listActiveSummariesByDocument(db, doc.id).filter(
      (node) => node.level === "section",
    );
    if (sectionSummaries.length > 0) {
      for (const sec of sectionSummaries.slice(0, MAX_SEGMENTS_PER_DOC)) {
        validSummaryIds.add(sec.id);
        const pageSpan = Math.max(1, sec.pageEnd - sec.pageStart + 1);
        documentUnits.push({
          documentId: doc.id,
          documentTitle: doc.title,
          summaryNodeId: sec.id,
          title: sec.title.trim() || `${doc.title}（第 ${sec.pageStart}–${sec.pageEnd} 页）`,
          pageStart: sec.pageStart,
          pageEnd: sec.pageEnd,
          estimatedMinutes: clampMinutes(15 + Math.min(30, pageSpan * 3), 25),
        });
      }
      continue;
    }

    const totalPages = doc.pageCount && doc.pageCount > 0 ? doc.pageCount : 1;
    if (doc.kind === "markdown" || totalPages <= 12) {
      documentUnits.push({
        documentId: doc.id,
        documentTitle: doc.title,
        summaryNodeId: null,
        title: `精读《${doc.title}》`,
        pageStart: 1,
        pageEnd: totalPages,
        estimatedMinutes: doc.kind === "markdown" ? 25 : clampMinutes(15 + totalPages * 2, 30),
      });
    } else {
      const segCount = Math.min(MAX_SEGMENTS_PER_DOC, Math.ceil(totalPages / 12));
      const step = Math.ceil(totalPages / segCount);
      for (let i = 0; i < segCount; i += 1) {
        const start = i * step + 1;
        if (start > totalPages) break;
        const end = Math.min(totalPages, (i + 1) * step);
        const span = end - start + 1;
        documentUnits.push({
          documentId: doc.id,
          documentTitle: doc.title,
          summaryNodeId: null,
          title: `精读《${doc.title}》第 ${start}–${end} 页`,
          pageStart: start,
          pageEnd: end,
          estimatedMinutes: clampMinutes(15 + span * 2, 30),
        });
      }
    }
  }

  const allConcepts = listConceptsByCourse(db, courseId);
  const validConceptIds = new Set(allConcepts.map((c) => c.id));
  const candidateConcepts = allConcepts
    .filter((concept) => {
      if (concept.masteryLevel !== "mastered") return true;
      if (!concept.fsrs.due) return false;
      const dueMs = Date.parse(concept.fsrs.due);
      return Number.isFinite(dueMs) && dueMs <= nowMs;
    })
    .slice(0, MAX_CONCEPT_UNITS);

  const conceptUnits: CourseConceptUnit[] = candidateConcepts.map((concept) => ({
    conceptId: concept.id,
    title: concept.title,
    masteryLevel: concept.masteryLevel,
    documentId: concept.documentId,
    estimatedMinutes: concept.masteryLevel === "developing" ? 15 : 20,
  }));

  return {
    documentUnits: documentUnits.slice(0, MAX_CANDIDATE_UNITS),
    conceptUnits,
    validDocumentIds,
    validSummaryIds,
    validConceptIds,
  };
}

function buildRulePlanDraft(params: {
  course: Course;
  goal: string;
  title?: string | undefined;
  units: CourseStudyUnits;
}): GeneratedPlanDraft {
  const tasks: PlannedTaskDraft[] = [];
  let ordinal = 0;

  for (const unit of params.units.documentUnits) {
    tasks.push({
      phaseTitle: "阶段一 · 资料精读",
      title: unit.title.startsWith("精读") ? unit.title : `学习：${unit.title}`,
      description:
        unit.pageStart && unit.pageEnd
          ? `阅读《${unit.documentTitle}》第 ${unit.pageStart}–${unit.pageEnd} 页并整理核心结论。`
          : `阅读《${unit.documentTitle}》核心内容。`,
      taskKind: "read_section",
      estimatedMinutes: unit.estimatedMinutes,
      priority: 10,
      ordinal,
      documentId: unit.documentId,
      summaryNodeId: unit.summaryNodeId,
      pageStart: unit.pageStart,
      pageEnd: unit.pageEnd,
      conceptId: null,
    });
    ordinal += 1;
  }

  for (const concept of params.units.conceptUnits) {
    tasks.push({
      phaseTitle: "阶段二 · 概念抽查巩固",
      title: `教练抽查：${concept.title}`,
      description: `通过苏格拉底教练模式无提示检验「${concept.title}」（当前状态：${concept.masteryLevel}）。`,
      taskKind: "review_concept",
      estimatedMinutes: concept.estimatedMinutes,
      priority: 20,
      ordinal,
      documentId: concept.documentId,
      summaryNodeId: null,
      pageStart: null,
      pageEnd: null,
      conceptId: concept.conceptId,
    });
    ordinal += 1;
  }

  if (tasks.length === 0) {
    tasks.push({
      phaseTitle: "阶段一 · 启动准备",
      title: `上传课程资料并拆解目标：${params.goal.slice(0, 60)}`,
      description: "当前课程暂无已就绪资料或概念，先上传课件 PDF / 笔记并抽取概念后可重新生成细化计划。",
      taskKind: "custom",
      estimatedMinutes: 25,
      priority: 10,
      ordinal: 0,
      documentId: null,
      summaryNodeId: null,
      pageStart: null,
      pageEnd: null,
      conceptId: null,
    });
  }

  return {
    title: params.title?.trim() || `${params.course.name} 学习计划`,
    generationMode: "rule",
    aiRationale: "已按课程现有章节与待巩固概念自动生成分阶段规则排期。",
    tasks,
  };
}

function buildAiPlanMessages(params: {
  course: Course;
  goal: string;
  startDate: string;
  targetDate: string;
  dailyMinutes: number;
  units: CourseStudyUnits;
  profileHints?: readonly string[];
}): { role: "system" | "user"; content: string }[] {
  const system = [
    "你是课程学习规划助手。请基于学习目标和给定的真实资料/概念清单，生成可执行、分阶段的学习计划 JSON。",
    "严格要求：",
    "1. 只输出合法 JSON，不要输出任何额外说明或 Markdown。",
    '2. JSON 结构为：{"title":"...","rationale":"...","phases":[{"phaseTitle":"阶段一 · ...","items":[{"title":"...","description":"...","taskKind":"read_section|review_concept|practice|custom","estimatedMinutes":25,"documentId":null,"summaryNodeId":null,"pageStart":null,"pageEnd":null,"conceptId":null}]}]}。',
    "3. documentId / summaryNodeId / conceptId 必须严格从输入白名单挑选，禁止编造任何 ID；无对应项填 null。",
    "4. 每条任务 estimatedMinutes 控制在 10 到 120 之间，总任务数控制在 3 到 24 条，按由浅入深、先精读后抽查巩固排序。",
  ].join("\n");

  const docLines = params.units.documentUnits.map((unit) =>
    JSON.stringify({
      documentId: unit.documentId,
      documentTitle: unit.documentTitle,
      summaryNodeId: unit.summaryNodeId,
      title: unit.title,
      pageStart: unit.pageStart,
      pageEnd: unit.pageEnd,
      suggestedMinutes: unit.estimatedMinutes,
    }),
  );
  const conceptLines = params.units.conceptUnits.map((concept) =>
    JSON.stringify({
      conceptId: concept.conceptId,
      title: concept.title,
      masteryLevel: concept.masteryLevel,
      documentId: concept.documentId,
      suggestedMinutes: concept.estimatedMinutes,
    }),
  );

  const profileBlock =
    params.profileHints && params.profileHints.length > 0
      ? ["", "学习者全局目标与长期约束参考：", ...params.profileHints.map((h) => `- ${h}`)]
      : [];

  const user = [
    `课程名称：${params.course.name}（领域：${params.course.domain}）`,
    `学习目标：${params.goal}`,
    `起止日期：${params.startDate} 至 ${params.targetDate}（每日预算约 ${params.dailyMinutes} 分钟）`,
    ...profileBlock,
    "",
    "可用文档/章节单元：",
    docLines.length > 0 ? docLines.join("\n") : "（暂无已就绪文档）",
    "",
    "待巩固原子概念：",
    conceptLines.length > 0 ? conceptLines.join("\n") : "（暂无待巩固概念）",
  ].join("\n");

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

/**
 * 生成学习计划草案（ADR-028）：
 * 优先调用 `fastChat` 生成分阶段计划并严格执行 ID 白名单校验；
 * 禁用 AI、无模型客户端、请求失败、非法 JSON 或有效条目为空时自动无感降级为确定性规则排期。
 */
export async function generateStudyPlanDraft(params: {
  db: Db;
  course: Course;
  goal: string;
  title?: string | undefined;
  startDate: string;
  targetDate: string;
  dailyMinutes: number;
  useAi: boolean;
  documentIds?: readonly string[] | undefined;
  profileHints?: readonly string[] | undefined;
  fastChat: LlmClient | null;
  logger?: Logger;
}): Promise<GeneratedPlanDraft> {
  const logger = params.logger ?? noopLogger;
  const units = buildCourseStudyUnits(params.db, params.course.id, params.documentIds);

  if (params.useAi && params.fastChat !== null && (units.documentUnits.length > 0 || units.conceptUnits.length > 0)) {
    try {
      const response = await params.fastChat.chat({
        messages: buildAiPlanMessages({
          course: params.course,
          goal: params.goal,
          startDate: params.startDate,
          targetDate: params.targetDate,
          dailyMinutes: params.dailyMinutes,
          units,
          ...(params.profileHints && params.profileHints.length > 0
            ? { profileHints: params.profileHints }
            : {}),
        }),
        temperature: 0.2,
        maxTokens: 2500,
      });

      const parsedJson = parseLlmJson(response.content);
      const validated = llmPlanPayloadSchema.safeParse(parsedJson);
      if (!validated.success) {
        throw new Error(`计划 JSON 校验失败：${validated.error.issues[0]?.message ?? "格式不符"}`);
      }

      const tasks: PlannedTaskDraft[] = [];
      let ordinal = 0;

      for (const phase of validated.data.phases) {
        const phaseTitle = phase.phaseTitle.trim().slice(0, 80) || null;
        for (const item of phase.items) {
          const title = item.title.trim().slice(0, 200);
          if (!title) continue;

          // 严格白名单过滤，杜绝模型幻觉 ID 入库
          const rawDocId = item.documentId?.trim() || null;
          const documentId =
            rawDocId && units.validDocumentIds.has(rawDocId) ? rawDocId : null;
          const rawSumId = item.summaryNodeId?.trim() || null;
          const summaryNodeId =
            rawSumId && units.validSummaryIds.has(rawSumId) ? rawSumId : null;
          const rawConceptId = item.conceptId?.trim() || null;
          const conceptId =
            rawConceptId && units.validConceptIds.has(rawConceptId) ? rawConceptId : null;

          const pageStart = documentId && item.pageStart && item.pageStart > 0 ? item.pageStart : null;
          let pageEnd = documentId && item.pageEnd && item.pageEnd > 0 ? item.pageEnd : pageStart;
          if (pageStart !== null && pageEnd !== null && pageEnd < pageStart) {
            pageEnd = pageStart;
          }

          let taskKind: StudyPlanTaskKind = item.taskKind ?? (conceptId ? "review_concept" : documentId ? "read_section" : "custom");
          if (taskKind === "review_concept" && !conceptId) {
            taskKind = documentId ? "read_section" : "custom";
          }

          tasks.push({
            phaseTitle,
            title,
            description: item.description?.trim().slice(0, 1000) || null,
            taskKind,
            estimatedMinutes: clampMinutes(item.estimatedMinutes, 25),
            priority: taskKind === "review_concept" ? 20 : 10,
            ordinal,
            documentId,
            summaryNodeId,
            pageStart,
            pageEnd,
            conceptId,
          });
          ordinal += 1;
          if (tasks.length >= 24) break;
        }
        if (tasks.length >= 24) break;
      }

      if (tasks.length > 0) {
        return {
          title:
            params.title?.trim() ||
            validated.data.title?.trim().slice(0, 120) ||
            `${params.course.name} 学习计划`,
          generationMode: "ai",
          aiRationale: validated.data.rationale?.trim().slice(0, 600) || null,
          tasks,
        };
      }
      logger.warn({ courseId: params.course.id }, "AI 计划生成结果为空，降级为规则排期");
    } catch (error) {
      logger.warn(
        { courseId: params.course.id, error: errorMessage(error) },
        "AI 计划生成失败，降级为规则排期",
      );
    }
  }

  return buildRulePlanDraft({
    course: params.course,
    goal: params.goal,
    title: params.title,
    units,
  });
}
