import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { openDatabase, type Db } from "./connection.js";
import { runMigrations } from "./migrations.js";

/**
 * 统一入口：打开连接并跑迁移。迁移在启动期同步完成；
 * 请求热路径只做查询（docs/AGENTS.md 存储规范）。
 */
export function createDatabase(file: string): Db {
  if (file !== ":memory:") {
    mkdirSync(dirname(file), { recursive: true });
  }
  const db = openDatabase(file);
  runMigrations(db);
  return db;
}

export { openDatabase, openReadonlyDatabase } from "./connection.js";
export type { Db } from "./connection.js";
export { migrations, runMigrations } from "./migrations.js";
export {
  buildFtsMatchQuery,
  deleteChunkFtsRows,
  insertChunkFts,
  searchFts,
  type FtsSearchOptions,
} from "./fts.js";
export { activateVersion } from "./versioning.js";
export { VectorIndex, type VectorHit, type VectorSearchOptions } from "./vector-index.js";
export * from "./repositories/course-repo.js";
export * from "./repositories/document-repo.js";
export * from "./repositories/summary-repo.js";
export * from "./repositories/chunk-repo.js";
export * from "./repositories/question-repo.js";
export * from "./repositories/session-repo.js";
export * from "./repositories/coach-repo.js";
export * from "./repositories/concept-repo.js";
export * from "./repositories/note-repo.js";
export * from "./repositories/plan-repo.js";
export * from "./repositories/profile-repo.js";
export * from "./repositories/procedure-repo.js";
export * from "./repositories/session-summary-repo.js";
