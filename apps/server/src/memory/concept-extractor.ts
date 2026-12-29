import { createHash } from "node:crypto";

import { z } from "zod";

import type { Concept, Document, DocumentSummaryNode } from "@study-agent/shared";

import type { Db } from "../db/connection.js";
import {
  getVersionChunks,
  listActiveSummariesByDocument,
  listIndexedDocumentsByCourse,
  upsertConcept,
  type StoredChunk,
} from "../db/index.js";
import type { LlmClient } from "../llm/types.js";
import { buildOutlineHits, buildOutlineSkeleton, sampleEvenly } from "../retrieval/outline.js";
import type { Logger } from "../utils/logger.js";
import { errorMessage, noopLogger } from "../utils/logger.js";
import { parseLlmJson } from "../utils/llm-json.js";

const MAX_SLUG_LENGTH = 80;
const MAX_TITLE_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 2000;
const MAX_PREREQUISITES = 20;
const MAX_PROMPT_SECTIONS = 16;
const MAX_SECTION_TEXT_FOR_PROMPT = 500;
const MAX_RULE_SECTIONS_PER_DOC = 20;
const MAX_FALLBACK_DESC_CHARS = 240;

const HEADING_PATTERN = /^#{1,6}[ \t]+(.+)$/gmu;
const PURE_PAGE_NUMBER_PATTERN =
  /^(?:[-–—·•]\s*)?(?:p(?:age)?\.?\s*)?\d+(?:\s*[/／]\s*\d+)?(?:\s*[-–—·•])?$/iu;
const LOW_SIGNAL_HEADING_PATTERN =
  /^(?:outline|agenda|contents?|table\s+of\s+contents|references?|bibliography|summary|recap|thank\s+you|thanks|q\s*&\s*a|questions?\??|目录|提纲|大纲|总结|小结|致谢|谢谢|参考资料|参考文献|问答)$/iu;

const llmConceptItemSchema = z.object({
  title: z.string(),
  description: z.string().nullable().optional(),
  chunkIds: z.array(z.string()).optional(),
  prerequisites: z.array(z.string()).optional(),
  sourceSummaryId: z.string().nullable().optional(),
});

const llmExtractionPayloadSchema = z.object({
  concepts: z.array(llmConceptItemSchema),
});

interface CandidateSection {
  title: string;
  text: string;
  chunkIds: string[];
  sourceSummaryId: string | null;
}

interface ExtractedConceptDraft {
  slug: string;
  title: string;
  description: string | null;
  documentId: string;
  sourceSummaryId: string | null;
  chunkIds: string[];
  prerequisites: string[];
}

export interface ExtractConceptsForCourseOptions {
  db: Db;
  courseId: string;
  documentIds?: readonly string[];
  fastChat: LlmClient | null;
  logger?: Logger;
}

export interface ExtractConceptsForCourseResult {
  courseId: string;
  extracted: number;
  created: number;
  updated: number;
  concepts: Concept[];
}

/**
 * 规范化原子概念去重键（NFKC 小写去标点，支持中英文，保证非空且确定性稳定，ADR-022）。
 */
export function slugifyConceptTitle(title: string): string {
  const normalized = title.normalize("NFKC").trim().toLowerCase();
  const stripped = normalized
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  if (stripped.length > 0) {
    const truncated = stripped.slice(0, MAX_SLUG_LENGTH).replace(/-+$/u, "");
    if (truncated.length > 0) return truncated;
  }
  const digest = createHash("sha256")
    .update(normalized.length > 0 ? normalized : title)
    .digest("hex")
    .slice(0, 8);
  return `concept-${digest}`;
}

function cleanExcerpt(text: string, maxChars: number): string {
  const collapsed = text
    .replace(/^#{1,6}[ \t]+/gmu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars).trimEnd()}…`;
}

function pickTitleFromText(text: string, fallback: string): string {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const preferred =
    lines.find(
      (line) =>
        !PURE_PAGE_NUMBER_PATTERN.test(line) &&
        !LOW_SIGNAL_HEADING_PATTERN.test(line.replace(/^#{1,6}[ \t]+/u, "").trim()),
    ) ?? lines[0];
  if (!preferred) return fallback;
  const cleaned = preferred
    .replace(/^#{1,6}[ \t]+/u, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned || LOW_SIGNAL_HEADING_PATTERN.test(cleaned)) return fallback;
  return cleaned.length <= 48 ? cleaned : `${cleaned.slice(0, 48).trimEnd()}…`;
}

function buildRuleDescription(title: string, text: string): string | null {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.replace(/^#{1,6}[ \t]+/u, "").trim())
    .filter((line) => line.length > 0 && !PURE_PAGE_NUMBER_PATTERN.test(line));
  const normTitle = title.trim().toLowerCase();
  const bodyLines = lines.filter((line) => line.toLowerCase() !== normTitle);
  const source = bodyLines.length > 0 ? bodyLines.join(" ") : lines.join(" ");
  const cleaned = cleanExcerpt(source, MAX_FALLBACK_DESC_CHARS);
  return cleaned || null;
}

function buildCandidatesFromW1Summaries(
  sectionSummaries: readonly DocumentSummaryNode[],
  chunks: readonly StoredChunk[],
  validChunkIds: ReadonlySet<string>,
): CandidateSection[] {
  const results: CandidateSection[] = [];
  for (const node of sectionSummaries) {
    const title = node.title.trim().slice(0, MAX_TITLE_LENGTH);
    if (!title) continue;
    let chunkIds = [...new Set(node.chunkIds.filter((id) => validChunkIds.has(id)))];
    if (chunkIds.length === 0) {
      chunkIds = chunks
        .filter((chunk) => chunk.pageStart <= node.pageEnd && chunk.pageEnd >= node.pageStart)
        .map((chunk) => chunk.id);
    }
    if (chunkIds.length === 0 && chunks.length > 0) {
      chunkIds = [chunks[0]!.id];
    }
    results.push({
      title,
      text: node.text,
      chunkIds,
      sourceSummaryId: node.id,
    });
  }
  return results;
}

function buildCandidatesFromHeadingsOrOutline(
  db: Db,
  courseId: string,
  doc: Document,
  chunks: readonly StoredChunk[],
  validChunkIds: ReadonlySet<string>,
): CandidateSection[] {
  const bySlug = new Map<string, CandidateSection>();

  const addOrMerge = (title: string, text: string, chunkId: string): void => {
    const cleanedTitle = title.trim().slice(0, MAX_TITLE_LENGTH);
    if (!cleanedTitle) return;
    const slug = slugifyConceptTitle(cleanedTitle);
    const existing = bySlug.get(slug);
    if (existing) {
      if (!existing.chunkIds.includes(chunkId)) {
        existing.chunkIds.push(chunkId);
      }
      if (existing.text.length < MAX_SECTION_TEXT_FOR_PROMPT && text.length > 0) {
        existing.text = `${existing.text}\n${text}`.slice(0, MAX_SECTION_TEXT_FOR_PROMPT);
      }
      return;
    }
    bySlug.set(slug, {
      title: cleanedTitle,
      text,
      chunkIds: [chunkId],
      sourceSummaryId: null,
    });
  };

  for (const chunk of chunks) {
    const matches = [...chunk.text.matchAll(HEADING_PATTERN)];
    if (matches.length > 0) {
      for (let i = 0; i < matches.length; i += 1) {
        const match = matches[i]!;
        const headingTitle = (match[1] ?? "").trim();
        const start = match.index ?? 0;
        const end = matches[i + 1]?.index ?? chunk.text.length;
        const body = chunk.text.slice(start, end).trim();
        addOrMerge(headingTitle, body, chunk.id);
      }
    } else if (chunk.sectionPath && chunk.sectionPath.trim().length > 0) {
      addOrMerge(chunk.sectionPath, chunk.text, chunk.id);
    }
  }

  if (bySlug.size > 0) {
    return sampleEvenly([...bySlug.values()], MAX_RULE_SECTIONS_PER_DOC);
  }

  // ADR-025 / I-39：无 W1 摘要且无书签文档时，先综合全页标题骨架 + 原文核心块构建候选节，
  // 过滤纯页码/目录/致谢等低信息页，再用大纲片段补齐。
  const chunkById = new Map(chunks.map((chunk) => [chunk.id, chunk]));
  const skeletons = buildOutlineSkeleton(db, { courseId, documentIds: [doc.id] });
  for (const skeleton of skeletons) {
    for (const page of skeleton.pages) {
      if (!validChunkIds.has(page.chunkId)) continue;
      const heading = page.heading.trim();
      if (!heading || PURE_PAGE_NUMBER_PATTERN.test(heading) || LOW_SIGNAL_HEADING_PATTERN.test(heading)) {
        continue;
      }
      const chunk = chunkById.get(page.chunkId);
      const bodyText = chunk?.text ?? heading;
      addOrMerge(heading, bodyText, page.chunkId);
    }
  }

  if (bySlug.size > 0) {
    return sampleEvenly([...bySlug.values()], MAX_RULE_SECTIONS_PER_DOC);
  }

  // 退回 buildOutlineHits 均匀大纲片段
  const outlineHits = buildOutlineHits(
    db,
    { courseId, documentIds: [doc.id] },
    { maxSections: 12, sectionChars: MAX_SECTION_TEXT_FOR_PROMPT },
  );
  for (const hit of outlineHits) {
    if (!validChunkIds.has(hit.chunkId)) continue;
    const fallbackTitle = `${doc.title}（第 ${hit.pageStart} 页）`;
    const title =
      hit.sectionPath && hit.sectionPath.trim().length > 0
        ? hit.sectionPath.trim()
        : pickTitleFromText(hit.text, fallbackTitle);
    const fullChunkText = chunkById.get(hit.chunkId)?.text ?? hit.text;
    addOrMerge(title, fullChunkText, hit.chunkId);
  }

  if (bySlug.size > 0) {
    return [...bySlug.values()];
  }

  if (chunks.length > 0) {
    const first = chunks[0]!;
    return [
      {
        title: doc.title.trim().slice(0, MAX_TITLE_LENGTH) || "未命名概念",
        text: first.text,
        chunkIds: [first.id],
        sourceSummaryId: null,
      },
    ];
  }

  return [];
}

function buildExtractionMessages(
  doc: Document,
  sections: readonly CandidateSection[],
): { role: "system" | "user"; content: string }[] {
  const selected = sampleEvenly(sections, MAX_PROMPT_SECTIONS);
  const formattedSections = selected
    .map((sec, index) => {
      const summaryMeta = sec.sourceSummaryId
        ? ` | sourceSummaryId: ${sec.sourceSummaryId}`
        : "";
      const excerpt = cleanExcerpt(sec.text, MAX_SECTION_TEXT_FOR_PROMPT);
      return [
        `### 节 ${index + 1}: ${sec.title}${summaryMeta}`,
        `chunkIds: ${JSON.stringify(sec.chunkIds)}`,
        `内容: ${excerpt}`,
      ].join("\n");
    })
    .join("\n\n");

  const system = [
    "你是课程知识图谱抽取助手。请根据给定的文档章节与 chunkIds，抽取适合单次教练抽查的原子知识点（Concept）。",
    "严格要求：",
    "1. 只输出合法 JSON，不要输出任何额外说明或 Markdown 解释。",
    '2. JSON 结构必须为：{"concepts":[{"title":"...","description":"...","chunkIds":["ch_..."],"prerequisites":["..."],"sourceSummaryId":null}]}。',
    "3. chunkIds 必须严格从输入提供的 chunkIds 中挑选，绝不编造不存在的 ID。",
    "4. 每份文档抽取 1 到 12 个粒度适中、可独立考核的原子概念：title 须为完整规范的知识点名称（拒绝残缺 PPT 首行或“目录/总结”等空泛词）；description 用 1–2 句凝练核心定义与考核要点/易错边界（写明“该考什么、容易错在哪”）。",
  ].join("\n");

  const user = `文档标题：${doc.title}\n\n${formattedSections}`;
  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

async function extractDocumentWithLlm(
  doc: Document,
  sections: readonly CandidateSection[],
  validChunkIds: ReadonlySet<string>,
  fastChat: LlmClient,
): Promise<ExtractedConceptDraft[]> {
  const sectionBySummaryId = new Map<string, CandidateSection>();
  for (const sec of sections) {
    if (sec.sourceSummaryId) {
      sectionBySummaryId.set(sec.sourceSummaryId, sec);
    }
  }

  const response = await fastChat.chat({
    messages: buildExtractionMessages(doc, sections),
    temperature: 0.1,
    maxTokens: 2048,
  });

  const parsedJson = parseLlmJson(response.content);
  const validated = llmExtractionPayloadSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new Error(`概念抽取 JSON 校验失败：${validated.error.issues[0]?.message ?? "格式不符"}`);
  }

  const drafts: ExtractedConceptDraft[] = [];
  for (const item of validated.data.concepts) {
    const title = item.title.trim().slice(0, MAX_TITLE_LENGTH);
    if (!title) continue;

    const rawSummaryId = item.sourceSummaryId?.trim() || null;
    const matchedSection = rawSummaryId ? sectionBySummaryId.get(rawSummaryId) : undefined;
    const sourceSummaryId = matchedSection ? matchedSection.sourceSummaryId : null;

    let chunkIds: string[];
    if (item.chunkIds !== undefined && item.chunkIds.length > 0) {
      chunkIds = [...new Set(item.chunkIds.filter((id) => validChunkIds.has(id)))];
    } else if (matchedSection) {
      chunkIds = [...matchedSection.chunkIds];
    } else {
      chunkIds = [];
    }

    const descriptionRaw = item.description?.trim() ?? "";
    const description =
      descriptionRaw.length > 0 ? descriptionRaw.slice(0, MAX_DESCRIPTION_LENGTH) : null;

    const prerequisites = [
      ...new Set(
        (item.prerequisites ?? [])
          .map((pre) => pre.trim())
          .filter((pre) => pre.length > 0),
      ),
    ].slice(0, MAX_PREREQUISITES);

    drafts.push({
      slug: slugifyConceptTitle(title),
      title,
      description,
      documentId: doc.id,
      sourceSummaryId,
      chunkIds,
      prerequisites,
    });
  }

  return drafts;
}

function extractDocumentByRules(
  doc: Document,
  sections: readonly CandidateSection[],
): ExtractedConceptDraft[] {
  return sections.map((sec) => {
    const title = sec.title.trim().slice(0, MAX_TITLE_LENGTH);
    const description = buildRuleDescription(title, sec.text);
    return {
      slug: slugifyConceptTitle(title),
      title,
      description,
      documentId: doc.id,
      sourceSummaryId: sec.sourceSummaryId,
      chunkIds: [...sec.chunkIds],
      prerequisites: [],
    };
  });
}

function mergeDraftsBySlug(drafts: readonly ExtractedConceptDraft[]): ExtractedConceptDraft[] {
  const merged = new Map<string, ExtractedConceptDraft>();
  for (const draft of drafts) {
    const existing = merged.get(draft.slug);
    if (!existing) {
      merged.set(draft.slug, {
        ...draft,
        chunkIds: [...draft.chunkIds],
        prerequisites: [...draft.prerequisites],
      });
      continue;
    }
    const chunkSet = new Set(existing.chunkIds);
    for (const id of draft.chunkIds) chunkSet.add(id);
    existing.chunkIds = [...chunkSet];

    const preSet = new Set(existing.prerequisites);
    for (const pre of draft.prerequisites) preSet.add(pre);
    existing.prerequisites = [...preSet].slice(0, MAX_PREREQUISITES);

    if (!existing.description && draft.description) {
      existing.description = draft.description;
    }
    if (!existing.sourceSummaryId && draft.sourceSummaryId) {
      existing.sourceSummaryId = draft.sourceSummaryId;
    }
  }
  return [...merged.values()];
}

/**
 * 为课程（或指定文档子集）按需抽取原子概念并幂等落库（ADR-022）：
 * - 优先消费文档当前 `active_version` 的 W1 摘要树（`level === "section"`）；
 * - 若无 W1 摘要，从文档 Markdown `#` 标题 / `section_path` 或 `buildOutlineHits` 构造候选节；
 * - 调用 `fastChat` 产出结构化概念并做 `active_version` chunkId 白名单校验；
 * - `fastChat` 缺失、报错、返回非法 JSON 或抽取为空时自动退回纯规则提取；
 * - 通过 `upsertConcept` 幂等落库，绝不覆盖已有掌握度与 FSRS-6 参数。
 */
export async function extractConceptsForCourse(
  options: ExtractConceptsForCourseOptions,
): Promise<ExtractConceptsForCourseResult> {
  const { db, courseId, documentIds, fastChat } = options;
  const logger: Logger = options.logger ?? noopLogger;

  const docs = listIndexedDocumentsByCourse(db, {
    courseId,
    ...(documentIds !== undefined ? { documentIds } : {}),
  });

  const allDrafts: ExtractedConceptDraft[] = [];

  for (const doc of docs) {
    const chunks = getVersionChunks(db, doc.id, doc.activeVersion, {
      includeEmbedding: false,
    });
    if (chunks.length === 0) continue;
    const validChunkIds = new Set(chunks.map((chunk) => chunk.id));

    const sectionSummaries = listActiveSummariesByDocument(db, doc.id).filter(
      (node) => node.level === "section",
    );

    const candidates =
      sectionSummaries.length > 0
        ? buildCandidatesFromW1Summaries(sectionSummaries, chunks, validChunkIds)
        : buildCandidatesFromHeadingsOrOutline(db, courseId, doc, chunks, validChunkIds);

    if (candidates.length === 0) continue;

    let docDrafts: ExtractedConceptDraft[] = [];
    if (fastChat !== null) {
      try {
        docDrafts = await extractDocumentWithLlm(doc, candidates, validChunkIds, fastChat);
      } catch (error) {
        logger.warn(
          { courseId, documentId: doc.id, error: errorMessage(error) },
          "fastChat 概念抽取失败，降级为纯规则提取",
        );
      }
    }

    if (docDrafts.length === 0) {
      if (fastChat !== null) {
        logger.warn(
          { courseId, documentId: doc.id },
          "fastChat 概念抽取结果为空，降级为纯规则提取",
        );
      }
      docDrafts = extractDocumentByRules(doc, candidates);
    }

    allDrafts.push(...docDrafts);
  }

  const deduped = mergeDraftsBySlug(allDrafts);
  let created = 0;
  let updated = 0;
  const concepts: Concept[] = [];

  for (const draft of deduped) {
    const res = upsertConcept(db, {
      courseId,
      slug: draft.slug,
      title: draft.title,
      description: draft.description,
      documentId: draft.documentId,
      sourceSummaryId: draft.sourceSummaryId,
      chunkIds: draft.chunkIds,
      prerequisites: draft.prerequisites,
    });
    if (res.created) created += 1;
    else updated += 1;
    concepts.push(res.concept);
  }

  return {
    courseId,
    extracted: concepts.length,
    created,
    updated,
    concepts,
  };
}
