import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ChunkHit } from "@study-agent/shared";

export interface CourseSearchParams {
  query: string;
  topK?: number;
  courseId?: string;
}

export interface CourseSearchDeps {
  /** 由 P0-11 接入 retrieval 层；M0 未提供时返回占位错误。 */
  search?: (params: CourseSearchParams) => Promise<ChunkHit[]>;
}

/**
 * 课程检索工具（契约先行）。真实检索由 P0-11 注入。
 */
export function createCourseSearchTool(deps: CourseSearchDeps = {}): ToolDefinition {
  return defineTool({
    name: "course_search",
    label: "课程检索",
    description: "在当前课程的课件中做混合检索，返回带页码的原文片段。",
    promptSnippet: "course_search(query, topK?) — 检索课程课件原文",
    parameters: Type.Object({
      query: Type.String({ description: "检索问题或关键词" }),
      topK: Type.Optional(Type.Number({ minimum: 1, maximum: 20 })),
      courseId: Type.Optional(Type.String()),
    }),
    async execute(_toolCallId, params) {
      if (!deps.search) {
        return {
          isError: true,
          details: undefined,
          content: [{ type: "text", text: "course_search 尚未接入检索层（P0-11）。" }],
        };
      }
      const hits = await deps.search({
        query: params.query,
        topK: params.topK,
        courseId: params.courseId,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(hits) }],
        details: { count: hits.length },
      };
    },
  });
}
