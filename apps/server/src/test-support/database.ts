import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDatabase, type Db } from "../db/index.js";
import type { ChunkInput } from "../db/repositories/chunk-repo.js";

const openDatabases: { db: Db; dir: string }[] = [];

export function createTempDatabase(): { db: Db; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "study-agent-db-"));
  const db = createDatabase(join(dir, "app.db"));
  const entry = { db, dir };
  openDatabases.push(entry);
  return entry;
}

export function closeAllTempDatabases(): void {
  for (const entry of openDatabases.splice(0)) {
    entry.db.close();
    rmSync(entry.dir, { recursive: true, force: true });
  }
}

export function makeChunk(overrides: Partial<ChunkInput> & { id: string; text: string }): ChunkInput {
  return {
    ordinal: 0,
    pageStart: 1,
    pageEnd: 1,
    tokenCount: overrides.text.length,
    contentHash: `hash-${overrides.id}`,
    ...overrides,
  };
}
