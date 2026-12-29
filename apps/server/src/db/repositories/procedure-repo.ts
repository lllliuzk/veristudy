import type {
  ProcedureProposal,
  ProcedureProposalStatus,
  ProcedureProposalTrigger,
  ProcedureVersion,
  ProcedureVersionSource,
} from "@study-agent/shared";

import { newId, nowIso } from "../../utils/id.js";
import type { Db } from "../connection.js";

interface ProcedureVersionRow {
  id: string;
  procedureId: string;
  version: number;
  contentHash: string;
  snapshotPath: string;
  changeSummary: string | null;
  source: ProcedureVersionSource;
  sessionId: string | null;
  createdAt: string;
}

interface ProcedureProposalRow {
  id: string;
  procedureId: string;
  baseVersion: number;
  baseHash: string | null;
  proposedRawMd: string;
  diffText: string;
  rationale: string | null;
  triggerKind: ProcedureProposalTrigger;
  sessionId: string | null;
  status: ProcedureProposalStatus;
  createdAt: string;
  resolvedAt: string | null;
}

const SELECT_VERSION = `
  SELECT
    id,
    procedure_id AS procedureId,
    version,
    content_hash AS contentHash,
    snapshot_path AS snapshotPath,
    change_summary AS changeSummary,
    source,
    session_id AS sessionId,
    created_at AS createdAt
  FROM procedure_versions
`;

const SELECT_PROPOSAL = `
  SELECT
    id,
    procedure_id AS procedureId,
    base_version AS baseVersion,
    base_hash AS baseHash,
    proposed_raw_md AS proposedRawMd,
    diff_text AS diffText,
    rationale,
    trigger_kind AS triggerKind,
    session_id AS sessionId,
    status,
    created_at AS createdAt,
    resolved_at AS resolvedAt
  FROM procedure_proposals
`;

export interface InsertProcedureVersionInput {
  id?: string;
  procedureId: string;
  version: number;
  contentHash: string;
  snapshotPath: string;
  changeSummary?: string | null;
  source: ProcedureVersionSource;
  sessionId?: string | null;
}

export function insertProcedureVersion(
  db: Db,
  input: InsertProcedureVersionInput,
): ProcedureVersion {
  const id = input.id ?? newId("pver");
  const now = nowIso();
  db.prepare(
    `INSERT OR REPLACE INTO procedure_versions (
       id, procedure_id, version, content_hash, snapshot_path,
       change_summary, source, session_id, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.procedureId,
    Math.max(1, Math.floor(input.version)),
    input.contentHash,
    input.snapshotPath,
    input.changeSummary ?? null,
    input.source,
    input.sessionId ?? null,
    now,
  );
  const row = db
    .prepare(`${SELECT_VERSION} WHERE procedure_id = ? AND version = ?`)
    .get(input.procedureId, Math.max(1, Math.floor(input.version))) as
    | ProcedureVersionRow
    | undefined;
  if (!row) throw new Error(`流程版本写入后读取失败：${input.procedureId}@v${input.version}`);
  return row;
}

export function listProcedureVersions(
  db: Db,
  procedureId: string,
  limit = 100,
): ProcedureVersion[] {
  const safeLimit = Math.max(1, Math.floor(limit));
  return db
    .prepare(
      `${SELECT_VERSION} WHERE procedure_id = ? ORDER BY version DESC LIMIT ${safeLimit}`,
    )
    .all(procedureId) as ProcedureVersionRow[];
}

export function getProcedureVersion(
  db: Db,
  procedureId: string,
  version: number,
): ProcedureVersion | null {
  const row = db
    .prepare(`${SELECT_VERSION} WHERE procedure_id = ? AND version = ?`)
    .get(procedureId, version) as ProcedureVersionRow | undefined;
  return row ?? null;
}

export interface CreateProcedureProposalInput {
  id?: string;
  procedureId: string;
  baseVersion: number;
  baseHash: string | null;
  proposedRawMd: string;
  diffText: string;
  rationale?: string | null;
  triggerKind: ProcedureProposalTrigger;
  sessionId?: string | null;
}

export function createProcedureProposal(
  db: Db,
  input: CreateProcedureProposalInput,
): ProcedureProposal {
  const id = input.id ?? newId("procprop");
  const now = nowIso();
  db.prepare(
    `INSERT INTO procedure_proposals (
       id, procedure_id, base_version, base_hash, proposed_raw_md,
       diff_text, rationale, trigger_kind, session_id, status, created_at, resolved_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)`,
  ).run(
    id,
    input.procedureId,
    Math.max(0, Math.floor(input.baseVersion)),
    input.baseHash,
    input.proposedRawMd,
    input.diffText,
    input.rationale ?? null,
    input.triggerKind,
    input.sessionId ?? null,
    now,
  );
  const created = getProcedureProposal(db, id);
  if (!created) throw new Error(`流程提案写入后读取失败：${id}`);
  return created;
}

export function getProcedureProposal(db: Db, id: string): ProcedureProposal | null {
  const row = db
    .prepare(`${SELECT_PROPOSAL} WHERE id = ?`)
    .get(id) as ProcedureProposalRow | undefined;
  return row ?? null;
}

export function listProcedureProposals(
  db: Db,
  options: { procedureId?: string; status?: ProcedureProposalStatus; limit?: number } = {},
): ProcedureProposal[] {
  const conditions: string[] = [];
  const params: string[] = [];
  if (options.procedureId) {
    conditions.push("procedure_id = ?");
    params.push(options.procedureId);
  }
  if (options.status) {
    conditions.push("status = ?");
    params.push(options.status);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const safeLimit = Math.max(1, Math.floor(options.limit ?? 100));
  return db
    .prepare(
      `${SELECT_PROPOSAL} ${where} ORDER BY created_at DESC, rowid DESC LIMIT ${safeLimit}`,
    )
    .all(...params) as ProcedureProposalRow[];
}

export function countPendingProcedureProposals(db: Db): number {
  const row = db
    .prepare("SELECT COUNT(*) AS cnt FROM procedure_proposals WHERE status = 'pending'")
    .get() as { cnt: number };
  return row.cnt;
}

export function updateProcedureProposalStatus(
  db: Db,
  id: string,
  status: Exclude<ProcedureProposalStatus, "pending">,
): ProcedureProposal | null {
  const result = db
    .prepare(
      `UPDATE procedure_proposals
       SET status = ?, resolved_at = ?
       WHERE id = ? AND status = 'pending'`,
    )
    .run(status, nowIso(), id);
  if (result.changes === 0) return null;
  return getProcedureProposal(db, id);
}

export function supersedePendingProcedureProposals(db: Db, procedureId: string): number {
  const result = db
    .prepare(
      `UPDATE procedure_proposals
       SET status = 'stale', resolved_at = ?
       WHERE procedure_id = ? AND status = 'pending'`,
    )
    .run(nowIso(), procedureId);
  return result.changes;
}
