import type { Db } from "./connection.js";

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/** 迁移只增不改：每个 version 是最终 schema 的一部分（docs/DESIGN.md §16）。 */
export const migrations: readonly Migration[] = [
  {
    version: 1,
    name: "initial schema",
    sql: `
CREATE TABLE courses (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  domain TEXT NOT NULL DEFAULT 'course',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE documents (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  source_path TEXT NOT NULL,
  status TEXT NOT NULL,
  active_version INTEGER NOT NULL DEFAULT 1,
  page_count INTEGER,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_documents_course ON documents(course_id);

CREATE TABLE chunks (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  version INTEGER NOT NULL DEFAULT 1,
  ordinal INTEGER NOT NULL,
  page_start INTEGER NOT NULL,
  page_end INTEGER NOT NULL,
  section_path TEXT,
  text TEXT NOT NULL,
  token_count INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  parent_chunk_id TEXT,
  embedding BLOB,
  embedding_model TEXT,
  embedding_dim INTEGER
);

CREATE INDEX idx_chunks_doc_version ON chunks(document_id, version);
CREATE INDEX idx_chunks_course ON chunks(course_id);

CREATE VIRTUAL TABLE chunks_fts USING fts5(
  tokens,
  tokenize='unicode61'
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  course_id TEXT,
  title TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  citations_json TEXT,
  grounding TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_messages_session ON messages(session_id);

CREATE TABLE questions (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL,
  raw_text TEXT,
  asset_path TEXT,
  created_at TEXT NOT NULL
);
`,
  },
  {
    version: 2,
    name: "document warnings",
    sql: `
ALTER TABLE documents ADD COLUMN warning TEXT;
`,
  },
  {
    version: 3,
    name: "message stop_reason",
    sql: `
ALTER TABLE messages ADD COLUMN stop_reason TEXT;
`,
  },
  {
    version: 4,
    name: "message evidence_json",
    sql: `
ALTER TABLE messages ADD COLUMN evidence_json TEXT;
`,
  },
  {
    version: 5,
    name: "message segments_json",
    sql: `
ALTER TABLE messages ADD COLUMN segments_json TEXT;
`,
  },
  {
    version: 6,
    name: "message mode",
    sql: `
ALTER TABLE messages ADD COLUMN mode TEXT;
`,
  },
  {
    version: 7,
    name: "w1 document summaries",
    sql: `
ALTER TABLE documents ADD COLUMN summary_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE documents ADD COLUMN summary_error TEXT;

CREATE TABLE document_summaries (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  level TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  title TEXT NOT NULL,
  page_start INTEGER NOT NULL,
  page_end INTEGER NOT NULL,
  text TEXT NOT NULL,
  citations_json TEXT NOT NULL,
  chunk_ids_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_doc_summaries_doc_ver ON document_summaries(document_id, version, level, ordinal);
`,
  },
  {
    version: 8,
    name: "p1-2 multi-source ingest, vision pages, and question parsing",
    sql: `
ALTER TABLE documents ADD COLUMN linked_document_id TEXT REFERENCES documents(id) ON DELETE SET NULL;
ALTER TABLE documents ADD COLUMN vision_pages_json TEXT;
CREATE INDEX idx_documents_linked ON documents(linked_document_id);

ALTER TABLE chunks ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'slide';
ALTER TABLE chunks ADD COLUMN time_start_sec INTEGER;
ALTER TABLE chunks ADD COLUMN time_end_sec INTEGER;
ALTER TABLE chunks ADD COLUMN aligned_document_id TEXT REFERENCES documents(id) ON DELETE SET NULL;
CREATE INDEX idx_chunks_aligned_doc ON chunks(aligned_document_id);

ALTER TABLE questions ADD COLUMN parsed_text TEXT;
ALTER TABLE questions ADD COLUMN status TEXT NOT NULL DEFAULT 'ready';
ALTER TABLE questions ADD COLUMN warning TEXT;
ALTER TABLE questions ADD COLUMN metadata_json TEXT;
CREATE INDEX idx_questions_course_created ON questions(course_id, created_at DESC);
`,
  },
  {
    version: 9,
    name: "p1-3 coach states, message coach_meta_json, note snapshots/proposals, and document note_ref",
    sql: `
ALTER TABLE documents ADD COLUMN note_ref TEXT;
ALTER TABLE documents ADD COLUMN note_content_hash TEXT;
CREATE INDEX idx_documents_course_note_ref ON documents(course_id, note_ref);

ALTER TABLE messages ADD COLUMN coach_meta_json TEXT;

CREATE TABLE coach_states (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  stage TEXT NOT NULL DEFAULT 'diagnose',
  target_topic TEXT,
  question_id TEXT REFERENCES questions(id) ON DELETE SET NULL,
  anchor_chunk_ids_json TEXT,
  stuck_count INTEGER NOT NULL DEFAULT 0,
  hint_count INTEGER NOT NULL DEFAULT 0,
  stretch_count INTEGER NOT NULL DEFAULT 0,
  used_escape_hatch INTEGER NOT NULL DEFAULT 0,
  last_outcome TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE note_snapshots (
  id TEXT PRIMARY KEY,
  mount_id TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  snapshot_path TEXT NOT NULL,
  reason TEXT NOT NULL,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_note_snapshots_file ON note_snapshots(mount_id, relative_path, created_at DESC);

CREATE TABLE note_proposals (
  id TEXT PRIMARY KEY,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  mount_id TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  base_hash TEXT NOT NULL,
  proposed_content TEXT NOT NULL,
  diff_text TEXT NOT NULL,
  summary TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  snapshot_id TEXT REFERENCES note_snapshots(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX idx_note_proposals_status ON note_proposals(status, created_at DESC);
`,
  },
  {
    version: 10,
    name: "p1-4 concepts, mastery_events, session_cognitive_summaries, and coach_states.concept_id",
    sql: `
CREATE TABLE concepts (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  document_id TEXT REFERENCES documents(id) ON DELETE SET NULL,
  source_summary_id TEXT,
  chunk_ids_json TEXT NOT NULL DEFAULT '[]',
  prerequisites_json TEXT NOT NULL DEFAULT '[]',
  mastery_level TEXT NOT NULL DEFAULT 'unseen',
  fsrs_state INTEGER NOT NULL DEFAULT 0,
  fsrs_due TEXT,
  fsrs_stability REAL NOT NULL DEFAULT 0,
  fsrs_difficulty REAL NOT NULL DEFAULT 0,
  fsrs_elapsed_days INTEGER NOT NULL DEFAULT 0,
  fsrs_scheduled_days INTEGER NOT NULL DEFAULT 0,
  fsrs_learning_steps INTEGER NOT NULL DEFAULT 0,
  fsrs_reps INTEGER NOT NULL DEFAULT 0,
  fsrs_lapses INTEGER NOT NULL DEFAULT 0,
  fsrs_last_review TEXT,
  last_evidence_tier TEXT,
  last_evidence_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(course_id, slug)
);

CREATE INDEX idx_concepts_course_due ON concepts(course_id, fsrs_due);

CREATE TABLE mastery_events (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  concept_id TEXT NOT NULL REFERENCES concepts(id) ON DELETE CASCADE,
  evidence_tier TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  fsrs_rating INTEGER,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
  used_escape_hatch INTEGER NOT NULL DEFAULT 0,
  prev_stability REAL,
  next_stability REAL,
  prev_difficulty REAL,
  next_difficulty REAL,
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_mastery_events_concept ON mastery_events(concept_id, created_at DESC);
CREATE INDEX idx_mastery_events_course ON mastery_events(course_id, created_at DESC);

CREATE TABLE session_cognitive_summaries (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  covered_until_message_id TEXT NOT NULL,
  covered_message_count INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

ALTER TABLE coach_states ADD COLUMN concept_id TEXT REFERENCES concepts(id) ON DELETE SET NULL;
`,
  },
  {
    version: 11,
    name: "adr-028 study_plans, study_plan_tasks, and idx_messages_created_at",
    sql: `
CREATE TABLE study_plans (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL UNIQUE REFERENCES courses(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  start_date TEXT NOT NULL,
  target_date TEXT NOT NULL,
  daily_minutes INTEGER NOT NULL DEFAULT 60,
  pace_mode TEXT NOT NULL DEFAULT 'normal',
  rest_weekdays_json TEXT NOT NULL DEFAULT '[]',
  rest_dates_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  generation_mode TEXT NOT NULL DEFAULT 'rule',
  ai_rationale TEXT,
  last_rebalanced_date TEXT,
  last_adjustment_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE study_plan_tasks (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES study_plans(id) ON DELETE CASCADE,
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  phase_title TEXT,
  title TEXT NOT NULL,
  description TEXT,
  task_kind TEXT NOT NULL DEFAULT 'custom',
  status TEXT NOT NULL DEFAULT 'pending',
  scheduled_date TEXT NOT NULL,
  original_date TEXT NOT NULL,
  estimated_minutes INTEGER NOT NULL DEFAULT 25,
  priority INTEGER NOT NULL DEFAULT 0,
  ordinal INTEGER NOT NULL DEFAULT 0,
  document_id TEXT REFERENCES documents(id) ON DELETE SET NULL,
  summary_node_id TEXT,
  page_start INTEGER,
  page_end INTEGER,
  concept_id TEXT REFERENCES concepts(id) ON DELETE SET NULL,
  manual_pinned INTEGER NOT NULL DEFAULT 0,
  rollover_count INTEGER NOT NULL DEFAULT 0,
  auto_completed INTEGER NOT NULL DEFAULT 0,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_study_plan_tasks_plan_date ON study_plan_tasks(plan_id, scheduled_date, ordinal);
CREATE INDEX idx_study_plan_tasks_course_date ON study_plan_tasks(course_id, scheduled_date, status);
CREATE INDEX idx_study_plan_tasks_concept ON study_plan_tasks(concept_id);
CREATE INDEX idx_study_plan_tasks_doc ON study_plan_tasks(document_id);
CREATE INDEX idx_messages_created_at ON messages(created_at DESC);
`,
  },
  {
    version: 12,
    name: "adr-029 learner_profile tables and adr-030 procedure tables and bindings",
    sql: `
CREATE TABLE learner_profile_items (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  key TEXT NOT NULL,
  content TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual',
  status TEXT NOT NULL DEFAULT 'active',
  pinned INTEGER NOT NULL DEFAULT 0,
  source_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  source_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(category, key)
);

CREATE INDEX idx_profile_items_status ON learner_profile_items(status, pinned DESC, updated_at DESC);

CREATE TABLE learner_profile_proposals (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  target_item_id TEXT REFERENCES learner_profile_items(id) ON DELETE SET NULL,
  category TEXT NOT NULL,
  key TEXT NOT NULL,
  proposed_content TEXT NOT NULL,
  rationale TEXT,
  evidence_quote TEXT,
  confidence REAL NOT NULL DEFAULT 0.8,
  source_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  source_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX idx_profile_proposals_status ON learner_profile_proposals(status, created_at DESC);

CREATE TABLE procedure_versions (
  id TEXT PRIMARY KEY,
  procedure_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  snapshot_path TEXT NOT NULL,
  change_summary TEXT,
  source TEXT NOT NULL,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  UNIQUE(procedure_id, version)
);

CREATE INDEX idx_procedure_versions_proc ON procedure_versions(procedure_id, version DESC);

CREATE TABLE procedure_proposals (
  id TEXT PRIMARY KEY,
  procedure_id TEXT NOT NULL,
  base_version INTEGER NOT NULL DEFAULT 0,
  base_hash TEXT,
  proposed_raw_md TEXT NOT NULL,
  diff_text TEXT NOT NULL,
  rationale TEXT,
  trigger_kind TEXT NOT NULL,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX idx_procedure_proposals_status ON procedure_proposals(status, created_at DESC);

ALTER TABLE courses ADD COLUMN default_procedure_id TEXT;
ALTER TABLE sessions ADD COLUMN procedure_id TEXT;
`,
  },
  {
    version: 13,
    name: "adr-031 transcript alignment_mode and linked_document_ids_json",
    sql: `
ALTER TABLE documents ADD COLUMN alignment_mode TEXT;
ALTER TABLE documents ADD COLUMN linked_document_ids_json TEXT;
`,
  },
  {
    version: 14,
    name: "adr-032 pure study platform domain and procedure normalization",
    sql: `
UPDATE courses SET domain = 'course' WHERE domain != 'course';
UPDATE courses SET default_procedure_id = NULL WHERE default_procedure_id = 'interview.deep_dive';
UPDATE sessions SET procedure_id = NULL WHERE procedure_id = 'interview.deep_dive';
UPDATE procedure_proposals
SET status = 'rejected', resolved_at = COALESCE(resolved_at, datetime('now'))
WHERE procedure_id = 'interview.deep_dive' AND status = 'pending';
`,
  },
  {
    version: 15,
    name: "hot-path composite indexes",
    sql: `
CREATE INDEX IF NOT EXISTS idx_sessions_course_updated ON sessions(course_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_session_created ON messages(session_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_chunks_doc_ver_ordinal ON chunks(document_id, version, ordinal ASC);
CREATE INDEX IF NOT EXISTS idx_chunks_doc_ver_page ON chunks(document_id, version, page_start ASC, page_end ASC);
CREATE INDEX IF NOT EXISTS idx_chunks_aligned_source_page ON chunks(course_id, aligned_document_id, source_kind, page_start ASC);
`,
  },
];

export function runMigrations(db: Db, list: readonly Migration[] = migrations): number {
  let current = db.pragma("user_version", { simple: true }) as number;
  for (const migration of list) {
    if (migration.version <= current) continue;
    if (!Number.isInteger(migration.version) || migration.version <= 0) {
      throw new Error(`迁移版本号非法：${migration.version}`);
    }
    db.transaction(() => {
      db.exec(migration.sql);
      db.pragma(`user_version = ${migration.version}`);
    })();
    current = migration.version;
  }
  return current;
}
