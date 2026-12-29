import Database from "better-sqlite3";

export type Db = Database.Database;

/**
 * 打开 SQLite：WAL + 外键 + busy_timeout + 性能调优 pragma（docs/DESIGN.md §16）。
 * 唯一允许直连 better-sqlite3 的地方；其它模块通过 repository 访问。
 */
export function openDatabase(file: string): Db {
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  db.pragma("temp_store = MEMORY");
  db.pragma("cache_size = -16000");
  return db;
}

/**
 * 以严格只读模式打开既有 SQLite 数据库（ADR-005 Track B 评测专用）。
 * 任何意外的写操作或 DDL 都会由 SQLite 引擎直接抛出 `SQLITE_READONLY`。
 */
export function openReadonlyDatabase(file: string): Db {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  db.pragma("busy_timeout = 5000");
  db.pragma("temp_store = MEMORY");
  db.pragma("cache_size = -16000");
  return db;
}
