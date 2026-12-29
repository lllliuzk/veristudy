import type {
  LearnerProfileItem,
  LearnerProfileProposal,
  ProfileCategory,
  ProfileItemSource,
  ProfileItemStatus,
  ProfileProposalAction,
  ProfileProposalStatus,
} from "@study-agent/shared";

import { newId, nowIso } from "../../utils/id.js";
import type { Db } from "../connection.js";

interface ProfileItemRow {
  id: string;
  category: ProfileCategory;
  key: string;
  content: string;
  source: ProfileItemSource;
  status: ProfileItemStatus;
  pinned: number;
  sourceSessionId: string | null;
  sourceMessageId: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ProfileProposalRow {
  id: string;
  action: ProfileProposalAction;
  targetItemId: string | null;
  category: ProfileCategory;
  key: string;
  proposedContent: string;
  rationale: string | null;
  evidenceQuote: string | null;
  confidence: number;
  sourceSessionId: string | null;
  sourceMessageId: string | null;
  status: ProfileProposalStatus;
  createdAt: string;
  resolvedAt: string | null;
}

const SELECT_PROFILE_ITEM = `
  SELECT
    id,
    category,
    key,
    content,
    source,
    status,
    pinned,
    source_session_id AS sourceSessionId,
    source_message_id AS sourceMessageId,
    created_at AS createdAt,
    updated_at AS updatedAt
  FROM learner_profile_items
`;

const SELECT_PROFILE_PROPOSAL = `
  SELECT
    id,
    action,
    target_item_id AS targetItemId,
    category,
    key,
    proposed_content AS proposedContent,
    rationale,
    evidence_quote AS evidenceQuote,
    confidence,
    source_session_id AS sourceSessionId,
    source_message_id AS sourceMessageId,
    status,
    created_at AS createdAt,
    resolved_at AS resolvedAt
  FROM learner_profile_proposals
`;

function mapProfileItem(row: ProfileItemRow): LearnerProfileItem {
  return {
    id: row.id,
    category: row.category,
    key: row.key,
    content: row.content,
    source: row.source,
    status: row.status,
    pinned: row.pinned === 1,
    sourceSessionId: row.sourceSessionId,
    sourceMessageId: row.sourceMessageId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapProfileProposal(row: ProfileProposalRow): LearnerProfileProposal {
  return {
    id: row.id,
    action: row.action,
    targetItemId: row.targetItemId,
    category: row.category,
    key: row.key,
    proposedContent: row.proposedContent,
    rationale: row.rationale,
    evidenceQuote: row.evidenceQuote,
    confidence: row.confidence,
    sourceSessionId: row.sourceSessionId,
    sourceMessageId: row.sourceMessageId,
    status: row.status,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
  };
}

export function listProfileItems(
  db: Db,
  options: { status?: ProfileItemStatus; limit?: number } = {},
): LearnerProfileItem[] {
  const conditions: string[] = [];
  const params: (string | number)[] = [];
  if (options.status) {
    conditions.push("status = ?");
    params.push(options.status);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const limitClause =
    options.limit !== undefined && options.limit > 0
      ? `LIMIT ${Math.floor(options.limit)}`
      : "";
  const rows = db
    .prepare(
      `${SELECT_PROFILE_ITEM} ${where} ORDER BY pinned DESC, updated_at DESC, rowid DESC ${limitClause}`,
    )
    .all(...params) as ProfileItemRow[];
  return rows.map(mapProfileItem);
}

export function getProfileItem(db: Db, id: string): LearnerProfileItem | null {
  const row = db
    .prepare(`${SELECT_PROFILE_ITEM} WHERE id = ?`)
    .get(id) as ProfileItemRow | undefined;
  return row ? mapProfileItem(row) : null;
}

export function getProfileItemByCategoryKey(
  db: Db,
  category: ProfileCategory,
  key: string,
): LearnerProfileItem | null {
  const row = db
    .prepare(`${SELECT_PROFILE_ITEM} WHERE category = ? AND key = ?`)
    .get(category, key) as ProfileItemRow | undefined;
  return row ? mapProfileItem(row) : null;
}

export interface UpsertProfileItemInput {
  id?: string;
  category: ProfileCategory;
  key: string;
  content: string;
  source?: ProfileItemSource;
  status?: ProfileItemStatus;
  pinned?: boolean;
  sourceSessionId?: string | null;
  sourceMessageId?: string | null;
}

export function upsertProfileItem(
  db: Db,
  input: UpsertProfileItemInput,
): { item: LearnerProfileItem; created: boolean } {
  return db.transaction(() => {
    const existing = getProfileItemByCategoryKey(db, input.category, input.key);
    const now = nowIso();
    if (!existing) {
      const id = input.id ?? newId("prof");
      db.prepare(
        `INSERT INTO learner_profile_items (
           id, category, key, content, source, status, pinned,
           source_session_id, source_message_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        input.category,
        input.key,
        input.content,
        input.source ?? "manual",
        input.status ?? "active",
        input.pinned ? 1 : 0,
        input.sourceSessionId ?? null,
        input.sourceMessageId ?? null,
        now,
        now,
      );
      const created = getProfileItem(db, id);
      if (!created) throw new Error(`画像条目写入后读取失败：${id}`);
      return { item: created, created: true };
    }

    db.prepare(
      `UPDATE learner_profile_items
       SET content = ?,
           source = ?,
           status = ?,
           pinned = ?,
           source_session_id = ?,
           source_message_id = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      input.content,
      input.source ?? existing.source,
      input.status ?? "active",
      input.pinned !== undefined ? (input.pinned ? 1 : 0) : existing.pinned ? 1 : 0,
      input.sourceSessionId !== undefined ? input.sourceSessionId : existing.sourceSessionId,
      input.sourceMessageId !== undefined ? input.sourceMessageId : existing.sourceMessageId,
      now,
      existing.id,
    );
    const updated = getProfileItem(db, existing.id);
    if (!updated) throw new Error(`画像条目更新后读取失败：${existing.id}`);
    return { item: updated, created: false };
  })();
}

export interface UpdateProfileItemPatch {
  category?: ProfileCategory;
  key?: string;
  content?: string;
  status?: ProfileItemStatus;
  pinned?: boolean;
}

export function updateProfileItem(
  db: Db,
  id: string,
  patch: UpdateProfileItemPatch,
): LearnerProfileItem | null {
  const fields: string[] = [];
  const params: (string | number | null)[] = [];
  if (patch.category !== undefined) {
    fields.push("category = ?");
    params.push(patch.category);
  }
  if (patch.key !== undefined) {
    fields.push("key = ?");
    params.push(patch.key);
  }
  if (patch.content !== undefined) {
    fields.push("content = ?");
    params.push(patch.content);
  }
  if (patch.status !== undefined) {
    fields.push("status = ?");
    params.push(patch.status);
  }
  if (patch.pinned !== undefined) {
    fields.push("pinned = ?");
    params.push(patch.pinned ? 1 : 0);
  }
  if (fields.length === 0) return getProfileItem(db, id);
  fields.push("updated_at = ?");
  params.push(nowIso(), id);
  const result = db
    .prepare(`UPDATE learner_profile_items SET ${fields.join(", ")} WHERE id = ?`)
    .run(...params);
  if (result.changes === 0) return null;
  return getProfileItem(db, id);
}

export function deleteProfileItem(db: Db, id: string): boolean {
  const result = db.prepare("DELETE FROM learner_profile_items WHERE id = ?").run(id);
  return result.changes > 0;
}

export function listProfileProposals(
  db: Db,
  options: { status?: ProfileProposalStatus; limit?: number } = {},
): LearnerProfileProposal[] {
  const conditions: string[] = [];
  const params: string[] = [];
  if (options.status) {
    conditions.push("status = ?");
    params.push(options.status);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const limit = options.limit !== undefined && options.limit > 0 ? Math.floor(options.limit) : 100;
  const rows = db
    .prepare(
      `${SELECT_PROFILE_PROPOSAL} ${where} ORDER BY created_at DESC, rowid DESC LIMIT ${limit}`,
    )
    .all(...params) as ProfileProposalRow[];
  return rows.map(mapProfileProposal);
}

export function getProfileProposal(db: Db, id: string): LearnerProfileProposal | null {
  const row = db
    .prepare(`${SELECT_PROFILE_PROPOSAL} WHERE id = ?`)
    .get(id) as ProfileProposalRow | undefined;
  return row ? mapProfileProposal(row) : null;
}

export function countPendingProfileProposals(db: Db): number {
  const row = db
    .prepare("SELECT COUNT(*) AS cnt FROM learner_profile_proposals WHERE status = 'pending'")
    .get() as { cnt: number };
  return row.cnt;
}

export interface CreateProfileProposalInput {
  id?: string;
  action: ProfileProposalAction;
  targetItemId?: string | null;
  category: ProfileCategory;
  key: string;
  proposedContent: string;
  rationale?: string | null;
  evidenceQuote?: string | null;
  confidence: number;
  sourceSessionId?: string | null;
  sourceMessageId?: string | null;
}

/**
 * 写入画像候选提案（ADR-029）：
 * 若同 `(category, key)` 已存在 `pending` 提案，自动将其标为 `superseded`，防止重复刷屏。
 */
export function createProfileProposal(
  db: Db,
  input: CreateProfileProposalInput,
): LearnerProfileProposal {
  return db.transaction(() => {
    const now = nowIso();
    db.prepare(
      `UPDATE learner_profile_proposals
       SET status = 'superseded', resolved_at = ?
       WHERE category = ? AND key = ? AND status = 'pending'`,
    ).run(now, input.category, input.key);

    const id = input.id ?? newId("pprop");
    db.prepare(
      `INSERT INTO learner_profile_proposals (
         id, action, target_item_id, category, key, proposed_content,
         rationale, evidence_quote, confidence, source_session_id,
         source_message_id, status, created_at, resolved_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)`,
    ).run(
      id,
      input.action,
      input.targetItemId ?? null,
      input.category,
      input.key,
      input.proposedContent,
      input.rationale ?? null,
      input.evidenceQuote ?? null,
      input.confidence,
      input.sourceSessionId ?? null,
      input.sourceMessageId ?? null,
      now,
    );
    const created = getProfileProposal(db, id);
    if (!created) throw new Error(`画像提案写入后读取失败：${id}`);
    return created;
  })();
}

export function resolveProfileProposal(
  db: Db,
  id: string,
  status: Exclude<ProfileProposalStatus, "pending">,
): LearnerProfileProposal | null {
  const result = db
    .prepare(
      `UPDATE learner_profile_proposals
       SET status = ?, resolved_at = ?
       WHERE id = ? AND status = 'pending'`,
    )
    .run(status, nowIso(), id);
  if (result.changes === 0) return null;
  return getProfileProposal(db, id);
}
