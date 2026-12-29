import { randomUUID } from "node:crypto";

/** 带前缀的短 id：便于在日志 / 引用里区分实体类型。 */
export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}
