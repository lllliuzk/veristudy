import type { ChunkSourceKind } from "@study-agent/shared";

import {
  decodeVectorFloat32,
  dotProductSimilarity,
  vectorNormFloat32,
} from "../utils/vector.js";
import type { Db } from "./connection.js";

export interface VectorSearchOptions {
  courseId: string;
  documentIds?: readonly string[];
  /** 限定 chunk 来源类型（评测对照过滤口，如仅检索 slide）；缺省不限。 */
  sourceKinds?: readonly ChunkSourceKind[];
  limit: number;
}

export interface VectorHit {
  chunkId: string;
  documentId: string;
  courseId: string;
  score: number;
}

interface VectorEntry {
  chunkId: string;
  documentId: string;
  courseId: string;
  sourceKind: ChunkSourceKind;
  vector: Float32Array;
  norm: number;
}

interface CachedDocument {
  version: number;
  entries: VectorEntry[];
}

interface DocumentRow {
  id: string;
  activeVersion: number;
}

/**
 * 内存向量索引：以 (documentId, version) 为键（docs/DESIGN.md §7）。
 * - 使用紧凑 Float32Array + 预计算 L2 范数，内存减半且查询仅做单循环点积；
 * - 启动时按需加载；activateVersion 之后调用方必须 invalidate，或由版本比对自动重载；
 * - 查询只使用 chunks.version = documents.active_version 的向量。
 */
export class VectorIndex {
  private readonly cache = new Map<string, CachedDocument>();

  constructor(private readonly db: Db) {}

  /** 版本切换后显式失效；不传参数清空全部。 */
  invalidate(documentId?: string): void {
    if (documentId === undefined) {
      this.cache.clear();
      return;
    }
    this.cache.delete(documentId);
  }

  search(query: readonly number[], options: VectorSearchOptions): VectorHit[] {
    if (query.length === 0 || options.limit <= 0) return [];
    if (options.sourceKinds !== undefined && options.sourceKinds.length === 0) return [];

    const queryVec = Float32Array.from(query);
    const queryNorm = vectorNormFloat32(queryVec);
    const allowedSourceKinds =
      options.sourceKinds === undefined ? null : new Set(options.sourceKinds);
    const documents = this.resolveDocuments(options);
    const hits: VectorHit[] = [];

    for (const document of documents) {
      const entries = this.entriesFor(document.id, options.courseId, document.activeVersion);
      for (const entry of entries) {
        if (allowedSourceKinds !== null && !allowedSourceKinds.has(entry.sourceKind)) continue;
        hits.push({
          chunkId: entry.chunkId,
          documentId: entry.documentId,
          courseId: entry.courseId,
          score: dotProductSimilarity(queryVec, queryNorm, entry.vector, entry.norm),
        });
      }
    }
    hits.sort((left, right) => right.score - left.score);
    return hits.slice(0, options.limit);
  }

  private resolveDocuments(options: VectorSearchOptions): DocumentRow[] {
    if (options.documentIds && options.documentIds.length > 0) {
      const uniqueIds = [...new Set(options.documentIds)];
      const placeholders = uniqueIds.map(() => "?").join(", ");
      return this.db
        .prepare(
          `SELECT d.id AS id, d.active_version AS activeVersion
           FROM documents d
           WHERE d.course_id = ? AND d.id IN (${placeholders})`,
        )
        .all(options.courseId, ...uniqueIds) as DocumentRow[];
    }
    return this.db
      .prepare(
        `SELECT d.id AS id, d.active_version AS activeVersion
         FROM documents d WHERE d.course_id = ?`,
      )
      .all(options.courseId) as DocumentRow[];
  }

  private entriesFor(documentId: string, courseId: string, version: number): VectorEntry[] {
    const cached = this.cache.get(documentId);
    if (cached && cached.version === version) return cached.entries;

    const rows = this.db
      .prepare(
        `SELECT id AS chunkId, embedding, source_kind AS sourceKind FROM chunks
         WHERE document_id = ? AND version = ? AND embedding IS NOT NULL`,
      )
      .all(documentId, version) as {
      chunkId: string;
      embedding: Buffer;
      sourceKind: ChunkSourceKind;
    }[];
    const entries: VectorEntry[] = rows.map((row) => {
      const { vector, norm } = decodeVectorFloat32(row.embedding);
      return {
        chunkId: row.chunkId,
        documentId,
        courseId,
        sourceKind: row.sourceKind,
        vector,
        norm,
      };
    });
    this.cache.set(documentId, { version, entries });
    return entries;
  }
}
