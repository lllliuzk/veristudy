import type { ChunkHit, EvalOptions, EvalQuery } from "@study-agent/shared";

import { matchOutlineDocumentIds } from "../chat/intent.js";
import type { AppConfig } from "../config/schema.js";
import { getCourse, listCourses, listIndexedDocumentsByCourse } from "../db/index.js";
import type { RoleClients } from "../llm/factory.js";
import { createMockClients } from "../llm/factory.js";
import { buildOutlineHits } from "../retrieval/outline.js";
import {
  createEvalWorkspace,
  EVAL_COURSE_ID,
  openReadonlyEvalWorkspace,
  type EvalSourceFilter,
  type EvalWorkspace,
} from "./runner.js";

export interface QueryCandidateGroup {
  id: string;
  query: string;
  intent: "retrieve" | "outline";
  candidates: ChunkHit[];
}

export interface CollectCandidatesOptions {
  queries: readonly EvalQuery[];
  dbPath?: string;
  courseId?: string;
  workspace?: EvalWorkspace;
  fixturesDir?: string;
  config?: AppConfig;
  clients?: RoleClients;
  retrieval?: EvalOptions["retrieval"];
  rerank?: boolean;
  topK?: number;
  sourceFilter?: EvalSourceFilter;
}

const DEFAULT_CANDIDATE_TOP_K = 20;
const PREVIEW_CHARS = 80;

/**
 * 标注辅助候选收集（Stage 1.3）：
 * 对每道题检索 Top-20 候选片段（outline 题取大纲前 20 条），不调用生成模型、不改数据库。
 */
export async function collectQueryCandidates(
  options: CollectCandidatesOptions,
): Promise<{ courseId: string; groups: QueryCandidateGroup[] }> {
  const topK = options.topK ?? DEFAULT_CANDIDATE_TOP_K;
  const retrieval = options.retrieval ?? "hybrid";
  const sourceFilter: EvalSourceFilter = options.sourceFilter ?? "all";
  const sourceKinds = sourceFilter === "slide" ? (["slide"] as const) : undefined;
  const ownsWorkspace = options.workspace === undefined;
  const isExternalDb = options.dbPath !== undefined || options.workspace !== undefined;
  const clients = options.clients ?? createMockClients({ embeddingDim: 8 });
  const shouldRerank = options.rerank ?? clients.rerank !== null;

  const workspace =
    options.workspace ??
    (options.dbPath !== undefined
      ? openReadonlyEvalWorkspace({
          dbPath: options.dbPath,
          ...(options.config === undefined ? {} : { config: options.config }),
          clients,
        })
      : await createEvalWorkspace({
          fixturesDir: options.fixturesDir,
          rerank: shouldRerank,
          clients,
        }));

  try {
    const courseId =
      options.courseId ??
      (isExternalDb ? options.queries[0]?.courseId : EVAL_COURSE_ID);
    if (!courseId) {
      throw new Error("未指定目标课程（请传 --course <courseId>）。");
    }
    if (!getCourse(workspace.db, courseId)) {
      const available = listCourses(workspace.db).map((c) => c.id);
      throw new Error(
        `目标课程不存在：${courseId}。可用课程：${available.join(", ") || "无"}`,
      );
    }

    const allIndexedDocs = listIndexedDocumentsByCourse(workspace.db, {
      courseId,
    });
    const filteredDocs =
      sourceFilter === "slide"
        ? allIndexedDocs.filter((doc) => doc.kind !== "transcript")
        : allIndexedDocs;
    const allowedSlideDocIds =
      sourceFilter === "slide" ? new Set(filteredDocs.map((doc) => doc.id)) : null;
    const indexedDocs = filteredDocs.map((doc) => ({
      documentId: doc.id,
      title: doc.title,
    }));

    const groups: QueryCandidateGroup[] = [];
    for (const item of options.queries) {
      const explicitDocIds =
        item.documentId === undefined ? undefined : [item.documentId];
      if (item.intent === "outline") {
        let outlineDocIds = explicitDocIds;
        if (outlineDocIds === undefined && indexedDocs.length > 1) {
          const matched = matchOutlineDocumentIds(item.query, indexedDocs);
          if (matched.length > 0 && matched.length < indexedDocs.length) {
            outlineDocIds = matched;
          }
        }
        const effectiveOutlineDocIds =
          allowedSlideDocIds === null
            ? outlineDocIds
            : outlineDocIds === undefined
              ? [...allowedSlideDocIds]
              : outlineDocIds.filter((id) => allowedSlideDocIds.has(id));
        const outlineHits = buildOutlineHits(workspace.db, {
          courseId,
          ...(effectiveOutlineDocIds === undefined
            ? {}
            : { documentIds: effectiveOutlineDocIds }),
        }).slice(0, topK);
        groups.push({
          id: item.id,
          query: item.query,
          intent: "outline",
          candidates: outlineHits,
        });
        continue;
      }

      const result = await workspace.retriever.search({
        courseId,
        query: item.query,
        mode: retrieval,
        ...(explicitDocIds === undefined ? {} : { documentIds: explicitDocIds }),
        ...(sourceKinds === undefined ? {} : { sourceKinds }),
        topK,
        rerank: shouldRerank,
        purpose: "eval",
      });
      groups.push({
        id: item.id,
        query: item.query,
        intent: "retrieve",
        candidates: result.hits,
      });
    }

    return { courseId, groups };
  } finally {
    if (ownsWorkspace) {
      await workspace.cleanup();
    }
  }
}

function previewSnippet(text: string, maxChars = PREVIEW_CHARS): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length <= maxChars ? flat : `${flat.slice(0, maxChars)}…`;
}

function formatPages(hit: Pick<ChunkHit, "pageStart" | "pageEnd">): string {
  return hit.pageStart === hit.pageEnd
    ? `p.${hit.pageStart}`
    : `p.${hit.pageStart}-${hit.pageEnd}`;
}

/** 格式化 Top-K 候选列表供终端查看与复制标注（Stage 1.3）。 */
export function formatCandidatesReport(
  groups: readonly QueryCandidateGroup[],
): string {
  const blocks = groups.map((group) => {
    const header = `=== [${group.id}] (${group.intent}) ${group.query} ===`;
    if (group.candidates.length === 0) {
      return `${header}\n  （无候选结果）`;
    }
    const lines = group.candidates.map((hit, idx) => {
      const rank = `#${String(idx + 1).padStart(2, "0")}`;
      const snippet = previewSnippet(hit.text);
      return `  ${rank} chunkId=${hit.chunkId} | 《${hit.documentTitle}》 ${formatPages(hit)} | score=${hit.score.toFixed(3)} | ${snippet}`;
    });
    return `${header}\n${lines.join("\n")}`;
  });
  return blocks.join("\n\n");
}
