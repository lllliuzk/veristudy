import { z } from "zod";

import { citationSchema } from "./chunk.js";

/** W1 可验证文档摘要树层级（ADR-014）：节/页组级要点与整章概览。 */
export const documentSummaryLevels = ["section", "document"] as const;
export type DocumentSummaryLevel = (typeof documentSummaryLevels)[number];
export const documentSummaryLevelSchema = z.enum(documentSummaryLevels);

/** 持久化在 SQLite `document_summaries` 表的 W1 摘要树节点（ADR-014）。 */
export const documentSummaryNodeSchema = z.object({
  id: z.string().min(1),
  documentId: z.string().min(1),
  courseId: z.string().min(1),
  version: z.number().int().positive(),
  level: documentSummaryLevelSchema,
  ordinal: z.number().int().nonnegative(),
  title: z.string().min(1),
  pageStart: z.number().int().positive(),
  pageEnd: z.number().int().positive(),
  text: z.string().min(1),
  citations: z.array(citationSchema),
  chunkIds: z.array(z.string().min(1)),
  createdAt: z.string().min(1),
});
export type DocumentSummaryNode = z.infer<typeof documentSummaryNodeSchema>;
