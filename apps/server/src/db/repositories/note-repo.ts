import type {
  NoteProposal,
  NoteProposalStatus,
  NoteSnapshot,
  NoteSnapshotReason,
} from "@study-agent/shared";

import { newId, nowIso } from "../../utils/id.js";
import type { Db } from "../connection.js";

/** 服务端内部快照记录：比对外 `NoteSnapshot` 多出相对 `notes.snapshotsDir` 的 `snapshotPath`。 */
export interface NoteSnapshotRecord extends NoteSnapshot {
  snapshotPath: string;
}

interface NoteSnapshotRow {
  id: string;
  mountId: string;
  relativePath: string;
  contentHash: string;
  snapshotPath: string;
  reason: NoteSnapshotReason;
  sessionId: string | null;
  createdAt: string;
}

interface NoteProposalRow {
  id: string;
  sessionId: string | null;
  mountId: string;
  relativePath: string;
  baseHash: string;
  proposedContent: string;
  diffText: string;
  summary: string | null;
  status: NoteProposalStatus;
  snapshotId: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

const SELECT_NOTE_SNAPSHOT = `
  SELECT
    id,
    mount_id AS mountId,
    relative_path AS relativePath,
    content_hash AS contentHash,
    snapshot_path AS snapshotPath,
    reason,
    session_id AS sessionId,
    created_at AS createdAt
  FROM note_snapshots
`;

const SELECT_NOTE_PROPOSAL = `
  SELECT
    id,
    session_id AS sessionId,
    mount_id AS mountId,
    relative_path AS relativePath,
    base_hash AS baseHash,
    proposed_content AS proposedContent,
    diff_text AS diffText,
    summary,
    status,
    snapshot_id AS snapshotId,
    created_at AS createdAt,
    resolved_at AS resolvedAt
  FROM note_proposals
`;

export interface CreateNoteSnapshotInput {
  id?: string;
  mountId: string;
  relativePath: string;
  contentHash: string;
  /** 位于 `notes.snapshotsDir` 内的相对路径（严禁绝对路径）。 */
  snapshotPath: string;
  reason: NoteSnapshotReason;
  sessionId?: string | null;
}

/** 写入笔记历史快照元数据（ADR-019 二期，唯一 SQL 写入入口）。 */
export function createNoteSnapshot(
  db: Db,
  input: CreateNoteSnapshotInput,
): NoteSnapshotRecord {
  const id = input.id ?? newId("snap");
  const now = nowIso();
  db.prepare(
    `INSERT INTO note_snapshots
       (id, mount_id, relative_path, content_hash, snapshot_path, reason, session_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.mountId,
    input.relativePath,
    input.contentHash,
    input.snapshotPath,
    input.reason,
    input.sessionId ?? null,
    now,
  );
  const created = getNoteSnapshot(db, id);
  if (!created) throw new Error(`笔记快照写入后读取失败：${id}`);
  return created;
}

export function getNoteSnapshot(db: Db, id: string): NoteSnapshotRecord | null {
  const row = db
    .prepare(`${SELECT_NOTE_SNAPSHOT} WHERE id = ?`)
    .get(id) as NoteSnapshotRow | undefined;
  return row ?? null;
}

export function listNoteSnapshots(
  db: Db,
  params: { mountId: string; relativePath: string; limit?: number },
): NoteSnapshotRecord[] {
  const limit =
    params.limit === undefined ? 50 : Math.max(0, Math.floor(params.limit));
  if (limit === 0) return [];
  return db
    .prepare(
      `${SELECT_NOTE_SNAPSHOT}
       WHERE mount_id = ? AND relative_path = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
    )
    .all(params.mountId, params.relativePath, limit) as NoteSnapshotRow[];
}

/**
 * 裁剪单篇笔记超出保留上限的历史快照，并返回被删除的记录，供服务层清理对应磁盘文件。
 */
export function pruneOldSnapshots(
  db: Db,
  params: { mountId: string; relativePath: string; keep: number },
): NoteSnapshotRecord[] {
  const keep = Math.max(0, Math.floor(params.keep));
  return db.transaction(() => {
    const stale = db
      .prepare(
        `${SELECT_NOTE_SNAPSHOT}
         WHERE mount_id = ? AND relative_path = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT -1 OFFSET ?`,
      )
      .all(params.mountId, params.relativePath, keep) as NoteSnapshotRow[];
    if (stale.length === 0) return [];
    const deleteStmt = db.prepare("DELETE FROM note_snapshots WHERE id = ?");
    for (const row of stale) {
      deleteStmt.run(row.id);
    }
    return stale;
  })();
}

export interface CreateNoteProposalInput {
  id?: string;
  sessionId?: string | null;
  mountId: string;
  relativePath: string;
  baseHash: string;
  proposedContent: string;
  diffText: string;
  summary?: string | null;
}

/** 创建待用户确认的 Agent 笔记修改 Diff 提案（ADR-019 二期）。 */
export function createNoteProposal(db: Db, input: CreateNoteProposalInput): NoteProposal {
  const id = input.id ?? newId("prop");
  const now = nowIso();
  db.prepare(
    `INSERT INTO note_proposals
       (id, session_id, mount_id, relative_path, base_hash, proposed_content, diff_text, summary, status, snapshot_id, created_at, resolved_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
  ).run(
    id,
    input.sessionId ?? null,
    input.mountId,
    input.relativePath,
    input.baseHash,
    input.proposedContent,
    input.diffText,
    input.summary ?? null,
    now,
  );
  const created = getNoteProposal(db, id);
  if (!created) throw new Error(`笔记提案写入后读取失败：${id}`);
  return created;
}

export function getNoteProposal(db: Db, id: string): NoteProposal | null {
  const row = db
    .prepare(`${SELECT_NOTE_PROPOSAL} WHERE id = ?`)
    .get(id) as NoteProposalRow | undefined;
  return row ?? null;
}

export function listNoteProposals(
  db: Db,
  params: { status?: NoteProposalStatus; sessionId?: string; limit?: number } = {},
): NoteProposal[] {
  const limit =
    params.limit === undefined ? 50 : Math.max(0, Math.floor(params.limit));
  if (limit === 0) return [];
  const conditions: string[] = [];
  const values: (string | number)[] = [];
  if (params.status) {
    conditions.push("status = ?");
    values.push(params.status);
  }
  if (params.sessionId) {
    conditions.push("session_id = ?");
    values.push(params.sessionId);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  return db
    .prepare(
      `${SELECT_NOTE_PROPOSAL} ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(...values, limit) as NoteProposalRow[];
}

export function updateNoteProposalStatus(
  db: Db,
  id: string,
  status: NoteProposalStatus,
  options: { snapshotId?: string | null; resolvedAt?: string | null } = {},
): NoteProposal | null {
  const existing = getNoteProposal(db, id);
  if (!existing) return null;
  const snapshotId =
    options.snapshotId !== undefined ? options.snapshotId : existing.snapshotId;
  const resolvedAt =
    options.resolvedAt !== undefined
      ? options.resolvedAt
      : status === "pending"
        ? null
        : nowIso();
  db.prepare(
    `UPDATE note_proposals
     SET status = ?, snapshot_id = ?, resolved_at = ?
     WHERE id = ?`,
  ).run(status, snapshotId, resolvedAt, id);
  return getNoteProposal(db, id);
}
