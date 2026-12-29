import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

export interface ReadPageParams {
  documentId: string;
  page: number;
  /** 可选：单页长实录 / Markdown 的分段续读偏移量（0-based chunk 索引，ADR-024 / I-29）。 */
  chunkOffset?: number;
}

export type ReadPageResult =
  | { ok?: true; text: string }
  | { ok: false; error: string }
  | null;

export interface ReadPageDeps {
  /** 由 P0-14 / ADR-012 / ADR-024 接入文档页覆盖块分段读取；M0 未提供时返回占位错误。 */
  readPage?: (params: ReadPageParams) => Promise<ReadPageResult>;
}

/**
 * 按页读取原文（用于来源面板 / 精确引用），内置单次最多 8 块 / ~4,000 tokens 分页护栏（ADR-024 / I-29）。
 */
export function createReadPageTool(deps: ReadPageDeps = {}): ToolDefinition {
  return defineTool({
    name: "read_page",
    label: "读取原文页",
    description:
      "读取已入库课程资料（PDF/转录稿/Markdown）某一页的原文片段（含可引用的 chunkId），单次最多返回 8 个片段（约 4,000 tokens）；超长页可传 chunkOffset 分段续读。",
    promptSnippet:
      "read_page(documentId, page, chunkOffset?) — 读取课程资料某一页原文片段及 chunkId（单次最多 8 块，超长页支持 chunkOffset 续读）",
    parameters: Type.Object({
      documentId: Type.String(),
      page: Type.Number({ minimum: 1 }),
      chunkOffset: Type.Optional(Type.Integer({ minimum: 0 })),
    }),
    async execute(_toolCallId, params) {
      if (!deps.readPage) {
        return {
          isError: true,
          details: undefined,
          content: [{ type: "text", text: "read_page 尚未接入文档读取（P0-14）。" }],
        };
      }
      const result = await deps.readPage({
        documentId: params.documentId,
        page: params.page,
        ...(params.chunkOffset === undefined ? {} : { chunkOffset: params.chunkOffset }),
      });
      if (!result) {
        return {
          isError: true,
          details: undefined,
          content: [
            { type: "text", text: `未找到文档 ${params.documentId} 第 ${params.page} 页。` },
          ],
        };
      }
      if (result.ok === false) {
        return {
          isError: true,
          details: undefined,
          content: [{ type: "text", text: result.error }],
        };
      }
      return { content: [{ type: "text", text: result.text }], details: undefined };
    },
  });
}
