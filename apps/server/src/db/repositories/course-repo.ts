import type { Course } from "@study-agent/shared";

import { newId, nowIso } from "../../utils/id.js";
import type { Db } from "../connection.js";

interface CourseRow {
  id: string;
  name: string;
  description: string | null;
  domain: Course["domain"];
  defaultProcedureId: string | null;
  createdAt: string;
  updatedAt: string;
}

const SELECT_COURSE = `
  SELECT
    id,
    name,
    description,
    domain,
    default_procedure_id AS defaultProcedureId,
    created_at AS createdAt,
    updated_at AS updatedAt
  FROM courses
`;

export interface CreateCourseInput {
  id?: string;
  name: string;
  description?: string | null;
  domain?: Course["domain"];
  defaultProcedureId?: string | null;
}

export function createCourse(db: Db, input: CreateCourseInput): Course {
  const id = input.id ?? newId("course");
  const now = nowIso();
  db.prepare(
    `INSERT INTO courses (id, name, description, domain, default_procedure_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.name,
    input.description ?? null,
    input.domain ?? "course",
    input.defaultProcedureId ?? null,
    now,
    now,
  );
  const created = getCourse(db, id);
  if (!created) throw new Error(`课程写入后读取失败：${id}`);
  return created;
}

export function getCourse(db: Db, id: string): Course | null {
  const row = db.prepare(`${SELECT_COURSE} WHERE id = ?`).get(id) as CourseRow | undefined;
  return row ?? null;
}

export function listCourses(db: Db): Course[] {
  return db.prepare(`${SELECT_COURSE} ORDER BY created_at ASC`).all() as CourseRow[];
}

export interface UpdateCoursePatch {
  name?: string;
  description?: string | null;
  defaultProcedureId?: string | null;
}

export function updateCourse(db: Db, id: string, patch: UpdateCoursePatch): Course | null {
  const fields: string[] = [];
  const values: (string | null)[] = [];
  if (patch.name !== undefined) {
    fields.push("name = ?");
    values.push(patch.name);
  }
  if (patch.description !== undefined) {
    fields.push("description = ?");
    values.push(patch.description);
  }
  if (patch.defaultProcedureId !== undefined) {
    fields.push("default_procedure_id = ?");
    values.push(patch.defaultProcedureId);
  }
  if (fields.length === 0) return getCourse(db, id);
  fields.push("updated_at = ?");
  values.push(nowIso(), id);
  const result = db
    .prepare(`UPDATE courses SET ${fields.join(", ")} WHERE id = ?`)
    .run(...values);
  if (result.changes === 0) return null;
  return getCourse(db, id);
}

export function clearCourseDefaultProcedure(db: Db, procedureId: string): number {
  const result = db
    .prepare("UPDATE courses SET default_procedure_id = NULL, updated_at = ? WHERE default_procedure_id = ?")
    .run(nowIso(), procedureId);
  return result.changes;
}

/**
 * 删除课程记录。文档由 `ON DELETE CASCADE` 连带删除；
 * 调用方必须先逐文档走 `deleteDocument`，否则 `chunks_fts` 会残留（FTS 表无外键）。
 */
export function deleteCourse(db: Db, id: string): boolean {
  const result = db.prepare("DELETE FROM courses WHERE id = ?").run(id);
  return result.changes > 0;
}
