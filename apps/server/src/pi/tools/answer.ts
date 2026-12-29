import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

export interface AnswerParams {
  answer: string;
  citations: { chunkId: string; quote: string }[];
}

/**
 * 提交最终回答（带引用）。校验与落库由 P0-13 / P0-14 接入。
 */
export function createAnswerTool(): ToolDefinition {
  return defineTool({
    name: "answer",
    label: "提交回答",
    description: "提交带内联引用的最终回答；引用必须来自检索到的原文片段。",
    promptSnippet: "answer(answer, citations) — 提交最终回答",
    parameters: Type.Object({
      answer: Type.String({ description: "回答正文，含 [[cite:chunkId|quote]] 内联引用" }),
      citations: Type.Array(
        Type.Object({
          chunkId: Type.String(),
          quote: Type.String(),
        }),
      ),
    }),
    async execute(_toolCallId, params) {
      return {
        content: [{ type: "text", text: "answer 已接收（校验在 P0-13 接入）。" }],
        details: { citationCount: params.citations.length },
      };
    },
  });
}
