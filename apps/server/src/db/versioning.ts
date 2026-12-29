import { nowIso } from "../utils/id.js";
import type { Db } from "./connection.js";
import { invalidateRetrievalScopeCache } from "./repositories/chunk-repo.js";

/**
 * 原子切换 active_version：只在新版本确有 chunks 时切换（docs/DESIGN.md §16）。
 * 旧版本 chunks 暂时保留，便于回滚与按 rowid 精确清理 FTS。
 */
export function activateVersion(db: Db, documentId: string, version: number): void {
  if (!Number.isInteger(version) || version <= 0) {
    throw new Error(`active_version 必须是正整数：${version}`);
  }
  db.transaction(() => {
    const document = db
      .prepare("SELECT id FROM documents WHERE id = ?")
      .get(documentId) as { id: string } | undefined;
    if (!document) throw new Error(`文档不存在：${documentId}`);

    const count = db
      .prepare("SELECT COUNT(*) AS total FROM chunks WHERE document_id = ? AND version = ?")
      .get(documentId, version) as { total: number };
    if (count.total === 0) {
      throw new Error(`版本 ${version} 没有 chunks，拒绝切换 active_version。`);
    }

    db.prepare("UPDATE documents SET active_version = ?, updated_at = ? WHERE id = ?").run(
      version,
      nowIso(),
      documentId,
    );
  })();
  invalidateRetrievalScopeCache(db);
}
