import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "./connection.js";
import { createTempDatabase, closeAllTempDatabases } from "../test-support/database.js";
import { migrations, runMigrations } from "./migrations.js";

const LATEST_VERSION = migrations.at(-1)!.version;

afterEach(() => {
  closeAllTempDatabases();
});

describe("migrations", () => {
  it("创建全部表（含 v7 document_summaries、v8 增量列、v9 教练/笔记表与 v10 记忆/摘要表）并记录 user_version", () => {
    const { db } = createTempDatabase();
    const version = db.pragma("user_version", { simple: true }) as number;
    expect(version).toBe(LATEST_VERSION);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name")
      .all() as { name: string }[];
    const names = tables.map((table) => table.name);
    for (const expected of [
      "courses",
      "documents",
      "document_summaries",
      "chunks",
      "chunks_fts",
      "sessions",
      "messages",
      "questions",
      "coach_states",
      "note_snapshots",
      "note_proposals",
      "concepts",
      "mastery_events",
      "session_cognitive_summaries",
      "study_plans",
      "study_plan_tasks",
      "learner_profile_items",
      "learner_profile_proposals",
      "procedure_versions",
      "procedure_proposals",
    ]) {
      expect(names).toContain(expected);
    }

    const documentColumns = db
      .prepare("PRAGMA table_info(documents)")
      .all() as { name: string }[];
    expect(documentColumns.map((col) => col.name)).toContain("summary_status");
    expect(documentColumns.map((col) => col.name)).toContain("summary_error");
    expect(documentColumns.map((col) => col.name)).toContain("linked_document_id");
    expect(documentColumns.map((col) => col.name)).toContain("vision_pages_json");
    expect(documentColumns.map((col) => col.name)).toContain("note_ref");
    expect(documentColumns.map((col) => col.name)).toContain("note_content_hash");

    const chunkColumns = db
      .prepare("PRAGMA table_info(chunks)")
      .all() as { name: string }[];
    expect(chunkColumns.map((col) => col.name)).toContain("source_kind");
    expect(chunkColumns.map((col) => col.name)).toContain("time_start_sec");
    expect(chunkColumns.map((col) => col.name)).toContain("time_end_sec");
    expect(chunkColumns.map((col) => col.name)).toContain("aligned_document_id");

    const questionColumns = db
      .prepare("PRAGMA table_info(questions)")
      .all() as { name: string }[];
    expect(questionColumns.map((col) => col.name)).toContain("parsed_text");
    expect(questionColumns.map((col) => col.name)).toContain("status");
    expect(questionColumns.map((col) => col.name)).toContain("warning");
    expect(questionColumns.map((col) => col.name)).toContain("metadata_json");

    const messageColumns = db
      .prepare("PRAGMA table_info(messages)")
      .all() as { name: string }[];
    expect(messageColumns.map((col) => col.name)).toContain("stop_reason");
    expect(messageColumns.map((col) => col.name)).toContain("evidence_json");
    expect(messageColumns.map((col) => col.name)).toContain("segments_json");
    expect(messageColumns.map((col) => col.name)).toContain("mode");
    expect(messageColumns.map((col) => col.name)).toContain("coach_meta_json");

    const coachStateColumns = db
      .prepare("PRAGMA table_info(coach_states)")
      .all() as { name: string }[];
    expect(coachStateColumns.map((col) => col.name)).toContain("concept_id");
  });

  it("v6 存量库平滑升级至 v7，既有文档默认 summary_status = 'none'（ADR-014）", () => {
    const db = openDatabase(":memory:");
    try {
      const v6List = migrations.filter((m) => m.version <= 6);
      expect(runMigrations(db, v6List)).toBe(6);

      db.prepare(
        `INSERT INTO courses (id, name, description, domain, created_at, updated_at)
         VALUES ('c1', '操作系统', NULL, 'course', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO documents (id, course_id, title, kind, source_path, status, active_version, page_count, error, warning, created_at, updated_at)
         VALUES ('d1', 'c1', '08_文件系统.pdf', 'pdf', 'c1/raw/d1.pdf', 'ready', 1, 20, NULL, NULL, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      ).run();

      expect(runMigrations(db, migrations)).toBe(LATEST_VERSION);

      const row = db
        .prepare("SELECT summary_status AS summaryStatus, summary_error AS summaryError FROM documents WHERE id = 'd1'")
        .get() as { summaryStatus: string; summaryError: string | null };
      expect(row).toEqual({ summaryStatus: "none", summaryError: null });

      const indexes = db
        .prepare("PRAGMA index_list(document_summaries)")
        .all() as { name: string }[];
      expect(indexes.map((i) => i.name)).toContain("idx_doc_summaries_doc_ver");
    } finally {
      db.close();
    }
  });

  it("v7 存量库平滑升级至 v8，存量 chunks 默认 source_kind='slide' 且外键与索引就位（ADR-021）", () => {
    const db = openDatabase(":memory:");
    try {
      const v7List = migrations.filter((m) => m.version <= 7);
      expect(runMigrations(db, v7List)).toBe(7);

      db.prepare(
        `INSERT INTO courses (id, name, description, domain, created_at, updated_at)
         VALUES ('c1', '机器学习', NULL, 'course', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO documents (id, course_id, title, kind, source_path, status, active_version, page_count, error, warning, created_at, updated_at)
         VALUES ('d1', 'c1', '01_导论.pdf', 'pdf', 'c1/raw/d1.pdf', 'ready', 1, 10, NULL, NULL, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO chunks (id, document_id, course_id, version, ordinal, page_start, page_end, section_path, text, token_count, content_hash)
         VALUES ('ch1', 'd1', 'c1', 1, 0, 1, 1, NULL, '梯度下降法用于最小化损失函数', 14, 'hash1')`,
      ).run();
      db.prepare(
        `INSERT INTO questions (id, course_id, source_kind, raw_text, asset_path, created_at)
         VALUES ('q1', 'c1', 'text', '求梯度', NULL, '2026-12-01T00:00:00.000Z')`,
      ).run();

      expect(runMigrations(db, migrations)).toBe(LATEST_VERSION);

      const chunk = db
        .prepare(
          `SELECT source_kind AS sourceKind, time_start_sec AS timeStartSec, time_end_sec AS timeEndSec, aligned_document_id AS alignedDocumentId
           FROM chunks WHERE id = 'ch1'`,
        )
        .get() as {
        sourceKind: string;
        timeStartSec: number | null;
        timeEndSec: number | null;
        alignedDocumentId: string | null;
      };
      expect(chunk).toEqual({
        sourceKind: "slide",
        timeStartSec: null,
        timeEndSec: null,
        alignedDocumentId: null,
      });

      const doc = db
        .prepare(
          "SELECT linked_document_id AS linkedDocumentId, vision_pages_json AS visionPagesJson FROM documents WHERE id = 'd1'",
        )
        .get() as { linkedDocumentId: string | null; visionPagesJson: string | null };
      expect(doc).toEqual({ linkedDocumentId: null, visionPagesJson: null });

      const question = db
        .prepare(
          "SELECT parsed_text AS parsedText, status, warning, metadata_json AS metadataJson FROM questions WHERE id = 'q1'",
        )
        .get() as {
        parsedText: string | null;
        status: string;
        warning: string | null;
        metadataJson: string | null;
      };
      expect(question).toEqual({
        parsedText: null,
        status: "ready",
        warning: null,
        metadataJson: null,
      });

      const docIndexes = db
        .prepare("PRAGMA index_list(documents)")
        .all() as { name: string }[];
      expect(docIndexes.map((i) => i.name)).toContain("idx_documents_linked");

      const chunkIndexes = db
        .prepare("PRAGMA index_list(chunks)")
        .all() as { name: string }[];
      expect(chunkIndexes.map((i) => i.name)).toContain("idx_chunks_aligned_doc");

      const questionIndexes = db
        .prepare("PRAGMA index_list(questions)")
        .all() as { name: string }[];
      expect(questionIndexes.map((i) => i.name)).toContain("idx_questions_course_created");
    } finally {
      db.close();
    }
  });

  it("v8 存量库平滑升级至 v9，存量消息 coach_meta_json 为 null 且新表与索引就位（ADR-019 / ADR-020）", () => {
    const db = openDatabase(":memory:");
    try {
      const v8List = migrations.filter((m) => m.version <= 8);
      expect(runMigrations(db, v8List)).toBe(8);

      db.prepare(
        `INSERT INTO courses (id, name, description, domain, created_at, updated_at)
         VALUES ('c1', '操作系统', NULL, 'course', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO documents (id, course_id, title, kind, source_path, status, active_version, page_count, error, warning, created_at, updated_at)
         VALUES ('d1', 'c1', '08_文件系统.pdf', 'pdf', 'c1/raw/d1.pdf', 'ready', 1, 20, NULL, NULL, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO sessions (id, course_id, title, created_at, updated_at)
         VALUES ('s1', 'c1', '复习会话', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO messages (id, session_id, role, content, citations_json, grounding, created_at)
         VALUES ('m1', 's1', 'assistant', '旧版回答', NULL, 'grounded', '2026-12-01T00:00:00.000Z')`,
      ).run();

      expect(runMigrations(db, migrations)).toBe(LATEST_VERSION);

      const message = db
        .prepare("SELECT coach_meta_json AS coachMetaJson FROM messages WHERE id = 'm1'")
        .get() as { coachMetaJson: string | null };
      expect(message).toEqual({ coachMetaJson: null });

      const doc = db
        .prepare(
          "SELECT note_ref AS noteRef, note_content_hash AS noteContentHash FROM documents WHERE id = 'd1'",
        )
        .get() as { noteRef: string | null; noteContentHash: string | null };
      expect(doc).toEqual({ noteRef: null, noteContentHash: null });

      const docIndexes = db
        .prepare("PRAGMA index_list(documents)")
        .all() as { name: string }[];
      expect(docIndexes.map((i) => i.name)).toContain("idx_documents_course_note_ref");

      const snapshotIndexes = db
        .prepare("PRAGMA index_list(note_snapshots)")
        .all() as { name: string }[];
      expect(snapshotIndexes.map((i) => i.name)).toContain("idx_note_snapshots_file");

      const proposalIndexes = db
        .prepare("PRAGMA index_list(note_proposals)")
        .all() as { name: string }[];
      expect(proposalIndexes.map((i) => i.name)).toContain("idx_note_proposals_status");
    } finally {
      db.close();
    }
  });

  it("v9 存量库平滑升级至 v10，存量 coach_states.concept_id 为 null 且概念/事件/摘要表与索引就位（ADR-022 / ADR-023 第 1 条）", () => {
    const db = openDatabase(":memory:");
    try {
      const v9List = migrations.filter((m) => m.version <= 9);
      expect(runMigrations(db, v9List)).toBe(9);

      db.prepare(
        `INSERT INTO courses (id, name, description, domain, created_at, updated_at)
         VALUES ('c1', '数据库系统', NULL, 'interview', '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO sessions (id, course_id, title, created_at, updated_at)
         VALUES ('s1', 'c1', 'MySQL 抽查', '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO coach_states (session_id, course_id, stage, target_topic, updated_at)
         VALUES ('s1', 'c1', 'probe', 'MVCC', '2026-12-12T00:00:00.000Z')`,
      ).run();

      expect(runMigrations(db, migrations)).toBe(LATEST_VERSION);

      const coachRow = db
        .prepare("SELECT concept_id AS conceptId FROM coach_states WHERE session_id = 's1'")
        .get() as { conceptId: string | null };
      expect(coachRow).toEqual({ conceptId: null });

      const conceptIndexes = db
        .prepare("PRAGMA index_list(concepts)")
        .all() as { name: string }[];
      expect(conceptIndexes.map((i) => i.name)).toContain("idx_concepts_course_due");

      const eventIndexes = db
        .prepare("PRAGMA index_list(mastery_events)")
        .all() as { name: string }[];
      expect(eventIndexes.map((i) => i.name)).toContain("idx_mastery_events_concept");
      expect(eventIndexes.map((i) => i.name)).toContain("idx_mastery_events_course");

      const summaryColumns = db
        .prepare("PRAGMA table_info(session_cognitive_summaries)")
        .all() as { name: string }[];
      expect(summaryColumns.map((col) => col.name)).toEqual([
        "session_id",
        "covered_until_message_id",
        "covered_message_count",
        "summary_json",
        "updated_at",
      ]);
    } finally {
      db.close();
    }
  });

  it("v10 存量库平滑升级至 v11，study_plans / study_plan_tasks 表与索引就位且支持级联删除（ADR-028）", () => {
    const db = openDatabase(":memory:");
    try {
      const v10List = migrations.filter((m) => m.version <= 10);
      expect(runMigrations(db, v10List)).toBe(10);

      db.prepare(
        `INSERT INTO courses (id, name, description, domain, created_at, updated_at)
         VALUES ('c1', '操作系统', NULL, 'course', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO documents (id, course_id, title, kind, source_path, status, active_version, page_count, error, warning, created_at, updated_at)
         VALUES ('d1', 'c1', '08_文件系统.pdf', 'pdf', 'c1/raw/d1.pdf', 'ready', 1, 20, NULL, NULL, '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')`,
      ).run();

      expect(runMigrations(db, migrations)).toBe(LATEST_VERSION);

      const taskIndexes = db
        .prepare("PRAGMA index_list(study_plan_tasks)")
        .all() as { name: string }[];
      expect(taskIndexes.map((i) => i.name)).toContain("idx_study_plan_tasks_plan_date");
      expect(taskIndexes.map((i) => i.name)).toContain("idx_study_plan_tasks_course_date");
      expect(taskIndexes.map((i) => i.name)).toContain("idx_study_plan_tasks_concept");
      expect(taskIndexes.map((i) => i.name)).toContain("idx_study_plan_tasks_doc");

      const msgIndexes = db
        .prepare("PRAGMA index_list(messages)")
        .all() as { name: string }[];
      expect(msgIndexes.map((i) => i.name)).toContain("idx_messages_created_at");

      db.prepare(
        `INSERT INTO study_plans (id, course_id, title, goal, start_date, target_date, created_at, updated_at)
         VALUES ('p1', 'c1', 'OS 冲刺', '复习文件系统', '2026-12-27', '2027-01-10', '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO study_plan_tasks (id, plan_id, course_id, title, scheduled_date, original_date, document_id, created_at, updated_at)
         VALUES ('t1', 'p1', 'c1', '阅读第 8 章', '2026-12-27', '2026-12-27', 'd1', '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z')`,
      ).run();

      // 删除文档仅 SET NULL，不误删学习任务
      db.prepare("DELETE FROM documents WHERE id = 'd1'").run();
      const taskAfterDocDel = db
        .prepare("SELECT document_id AS documentId FROM study_plan_tasks WHERE id = 't1'")
        .get() as { documentId: string | null };
      expect(taskAfterDocDel.documentId).toBeNull();

      // 删除课程级联清空计划与任务
      db.prepare("DELETE FROM courses WHERE id = 'c1'").run();
      const remainingPlans = db
        .prepare("SELECT COUNT(*) AS cnt FROM study_plans")
        .get() as { cnt: number };
      const remainingTasks = db
        .prepare("SELECT COUNT(*) AS cnt FROM study_plan_tasks")
        .get() as { cnt: number };
      expect(remainingPlans.cnt).toBe(0);
      expect(remainingTasks.cnt).toBe(0);
    } finally {
      db.close();
    }
  });

  it("v11 存量库平滑升级至 v12，创建画像与流程表并支持 courses/sessions 可选绑定（ADR-029 & ADR-030）", () => {
    const db = openDatabase(":memory:");
    try {
      const v11List = migrations.filter((m) => m.version <= 11);
      expect(runMigrations(db, v11List)).toBe(11);

      db.prepare(
        `INSERT INTO courses (id, name, description, domain, created_at, updated_at)
         VALUES ('c1', '操作系统', NULL, 'course', '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO sessions (id, course_id, title, created_at, updated_at)
         VALUES ('s1', 'c1', '第 1 讲', '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z')`,
      ).run();

      expect(runMigrations(db, migrations)).toBe(LATEST_VERSION);

      const courseRow = db
        .prepare("SELECT default_procedure_id AS defaultProcedureId FROM courses WHERE id = 'c1'")
        .get() as { defaultProcedureId: string | null };
      expect(courseRow.defaultProcedureId).toBeNull();

      const sessionRow = db
        .prepare("SELECT procedure_id AS procedureId FROM sessions WHERE id = 's1'")
        .get() as { procedureId: string | null };
      expect(sessionRow.procedureId).toBeNull();

      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as { name: string }[];
      const names = tables.map((t) => t.name);
      expect(names).toContain("learner_profile_items");
      expect(names).toContain("learner_profile_proposals");
      expect(names).toContain("procedure_versions");
      expect(names).toContain("procedure_proposals");
    } finally {
      db.close();
    }
  });

  it("v12 存量库平滑升级至 v13，documents 新增 alignment_mode 与 linked_document_ids_json 默认为 null（ADR-031）", () => {
    const db = openDatabase(":memory:");
    try {
      const v12List = migrations.filter((m) => m.version <= 12);
      expect(runMigrations(db, v12List)).toBe(12);

      db.prepare(
        `INSERT INTO courses (id, name, description, domain, created_at, updated_at)
         VALUES ('c1', '操作系统', NULL, 'course', '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO documents (id, course_id, title, kind, source_path, status, active_version, page_count, error, warning, created_at, updated_at)
         VALUES ('d1', 'c1', 'lec01.txt', 'transcript', 'c1/raw/d1.txt', 'ready', 1, 1, NULL, NULL, '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z')`,
      ).run();

      expect(runMigrations(db, migrations)).toBe(LATEST_VERSION);

      const docRow = db
        .prepare(
          "SELECT alignment_mode AS alignmentMode, linked_document_ids_json AS linkedDocumentIdsJson FROM documents WHERE id = 'd1'",
        )
        .get() as { alignmentMode: string | null; linkedDocumentIdsJson: string | null };
      expect(docRow).toEqual({ alignmentMode: null, linkedDocumentIdsJson: null });
    } finally {
      db.close();
    }
  });

  it("v13 存量库平滑升级至 v14，无损归一化 domain='interview' 与 interview.deep_dive 绑定及 pending 提案（ADR-032）", () => {
    const db = openDatabase(":memory:");
    try {
      const v13List = migrations.filter((m) => m.version <= 13);
      expect(runMigrations(db, v13List)).toBe(13);

      db.prepare(
        `INSERT INTO courses (id, name, description, domain, default_procedure_id, created_at, updated_at)
         VALUES ('c_iv', '旧专题', NULL, 'interview', 'interview.deep_dive', '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO courses (id, name, description, domain, default_procedure_id, created_at, updated_at)
         VALUES ('c_ok', '操作系统', NULL, 'course', 'teaching.course_default', '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO sessions (id, course_id, title, procedure_id, created_at, updated_at)
         VALUES ('s_iv', 'c_iv', '旧会话', 'interview.deep_dive', '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO sessions (id, course_id, title, procedure_id, created_at, updated_at)
         VALUES ('s_ok', 'c_ok', '常规会话', 'teaching.exam_cram', '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO procedure_proposals (id, procedure_id, base_version, base_hash, proposed_raw_md, diff_text, trigger_kind, status, created_at)
         VALUES ('pp_iv', 'interview.deep_dive', 1, 'h1', '---', '@@', 'feedback_evolve', 'pending', '2026-12-27T00:00:00.000Z')`,
      ).run();

      expect(runMigrations(db, migrations)).toBe(LATEST_VERSION);

      expect(
        db
          .prepare(
            "SELECT id, name, domain, default_procedure_id AS defaultProcedureId FROM courses ORDER BY id",
          )
          .all(),
      ).toEqual([
        { id: "c_iv", name: "旧专题", domain: "course", defaultProcedureId: null },
        {
          id: "c_ok",
          name: "操作系统",
          domain: "course",
          defaultProcedureId: "teaching.course_default",
        },
      ]);

      expect(
        db
          .prepare("SELECT id, procedure_id AS procedureId FROM sessions ORDER BY id")
          .all(),
      ).toEqual([
        { id: "s_iv", procedureId: null },
        { id: "s_ok", procedureId: "teaching.exam_cram" },
      ]);

      const proposal = db
        .prepare("SELECT status, resolved_at AS resolvedAt FROM procedure_proposals WHERE id = 'pp_iv'")
        .get() as { status: string; resolvedAt: string | null };
      expect(proposal.status).toBe("rejected");
      expect(proposal.resolvedAt).toBeTruthy();
    } finally {
      db.close();
    }
  });

  it("v14 存量库平滑升级至 v15，创建 5 条热点查询复合索引", () => {
    const db = openDatabase(":memory:");
    try {
      const v14List = migrations.filter((m) => m.version <= 14);
      expect(runMigrations(db, v14List)).toBe(14);

      expect(runMigrations(db, migrations)).toBe(LATEST_VERSION);

      const indexes = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all() as { name: string }[];
      const names = new Set(indexes.map((row) => row.name));
      for (const expected of [
        "idx_sessions_course_updated",
        "idx_messages_session_created",
        "idx_chunks_doc_ver_ordinal",
        "idx_chunks_doc_ver_page",
        "idx_chunks_aligned_source_page",
      ]) {
        expect(names.has(expected), `应存在索引 ${expected}`).toBe(true);
      }
    } finally {
      db.close();
    }
  });

  it("重复执行迁移是幂等的", () => {
    const { db } = createTempDatabase();
    const first = runMigrations(db);
    const second = runMigrations(db);
    expect(second).toBe(first);
  });

  it("开启 WAL 与外键", () => {
    const { db } = createTempDatabase();
    expect(String(db.pragma("journal_mode", { simple: true }))).toBe("wal");
    expect(Number(db.pragma("foreign_keys", { simple: true }))).toBe(1);
  });
});
