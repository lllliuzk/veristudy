import type { ChunkSourceKind, DocumentKind } from "@study-agent/shared";

import type { VisionTriggerReason } from "./pdf-vision.js";

export interface ExtractedPage {
  page: number;
  text: string;
  /** P1-2（ADR-021）：该页是否经云端视觉增强补全。 */
  visionEnhanced?: boolean;
  /** P1-2（ADR-021）：触发该页视觉增强的原因。 */
  visionReason?: VisionTriggerReason;
}

export interface ExtractedOutlineEntry {
  page: number;
  title: string;
}

export interface PdfVisionStats {
  visionCandidatePages: number;
  visionEnhancedPages: number;
  visionFailedPages: number;
  visionTruncatedPages: number;
  visionTokens?: number;
}

export interface ExtractedDocument {
  pageCount: number;
  pages: ExtractedPage[];
  /** PDF 内置书签（Outline / Bookmarks），可选且向后兼容旧缓存（ADR-013）。 */
  outline?: ExtractedOutlineEntry[];
  /** P1-2（ADR-021）：PDF 按页视觉增强统计（仅运行时与日志使用，可选）。 */
  visionStats?: PdfVisionStats;
  /** P1-2（ADR-021）：非致命抽取告警（如视觉页截断或单页视觉失败降级）。 */
  warning?: string | null;
}

export interface ChunkDraft {
  ordinal: number;
  pageStart: number;
  pageEnd: number;
  sectionPath: string | null;
  text: string;
  tokenCount: number;
  contentHash: string;
  /** P1-2（ADR-021）：来源类型，缺省视为 "slide"。 */
  sourceKind?: ChunkSourceKind;
  timeStartSec?: number | null;
  timeEndSec?: number | null;
  alignedDocumentId?: string | null;
}

export interface IngestDocumentInput {
  documentId: string;
  kind: DocumentKind;
  rawPath: string;
  extractedPath: string;
}

export interface IngestResult {
  version: number;
  pageCount: number;
  chunkCount: number;
  warning: string | null;
}
