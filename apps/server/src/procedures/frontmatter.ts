import type { Procedure } from "@study-agent/shared";
import { procedureSchema } from "@study-agent/shared";

import { sha256Text } from "../utils/hash.js";

export { sha256Text };

export const PROCEDURE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/u;

export function isValidProcedureId(id: string): boolean {
  if (!id || id.includes("..") || id.endsWith(".")) return false;
  return PROCEDURE_ID_PATTERN.test(id);
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    const inner = trimmed.slice(1, -1);
    if (trimmed.startsWith('"')) {
      return inner
        .replaceAll('\\"', '"')
        .replaceAll("\\n", "\n")
        .replaceAll("\\\\", "\\");
    }
    return inner.replaceAll("''", "'");
  }
  return trimmed;
}

function quoteScalar(value: string): string {
  const safe = value.replace(/\r?\n/gu, " ").trim();
  if (/^[a-zA-Z0-9._-]+$/u.test(safe)) return safe;
  return `"${safe.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function parseInlineArray(raw: string): string[] {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let buf = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < inner.length) {
        buf += inner[i] + inner[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      buf += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === ",") {
      const cleaned = unquoteScalar(buf);
      if (cleaned) items.push(cleaned);
      buf = "";
      continue;
    }
    buf += ch;
  }
  const last = unquoteScalar(buf);
  if (last) items.push(last);
  return items;
}

function normalizeFrontmatterKey(key: string): string {
  if (key === "success_criteria") return "successCriteria";
  return key;
}

/**
 * 解析带 YAML frontmatter 的 Procedure Markdown 文件（零外部依赖，ADR-030）。
 * 支持标量、inline 数组 `[chat, coach]`、block list `- "..."` 与正文 `body`。
 */
export function parseProcedureMarkdown(raw: string): Procedure {
  const normalized = raw.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
  if (!normalized.startsWith("---\n")) {
    throw new Error("Procedure 文件缺少 YAML frontmatter 起始分隔符 `---`。");
  }
  const closingIndex = normalized.indexOf("\n---\n", 4);
  const closingEofIndex =
    closingIndex < 0 && normalized.endsWith("\n---") ? normalized.length - 4 : -1;
  const endPos = closingIndex >= 0 ? closingIndex : closingEofIndex;
  if (endPos < 0) {
    throw new Error("Procedure 文件缺少 YAML frontmatter 结束分隔符 `---`。");
  }

  const frontmatterText = normalized.slice(4, endPos);
  const bodyRaw =
    closingIndex >= 0 ? normalized.slice(closingIndex + 5).trim() : "";

  const fields: Record<string, unknown> = {};
  const lines = frontmatterText.split("\n");
  let activeListKey: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (/^-\s+/u.test(trimmed)) {
      if (!activeListKey) {
        throw new Error(`YAML 列表项缺少所属字段：${trimmed}`);
      }
      const list = Array.isArray(fields[activeListKey])
        ? (fields[activeListKey] as string[])
        : [];
      const itemValue = unquoteScalar(trimmed.replace(/^-\s+/u, ""));
      if (itemValue) list.push(itemValue);
      fields[activeListKey] = list;
      continue;
    }

    const colonIndex = line.indexOf(":");
    if (colonIndex <= 0) {
      throw new Error(`无效的 YAML frontmatter 行：${trimmed}`);
    }
    const rawKey = line.slice(0, colonIndex).trim();
    const key = normalizeFrontmatterKey(rawKey);
    const valuePart = line.slice(colonIndex + 1).trim();

    if (valuePart === "") {
      fields[key] = [];
      activeListKey = key;
      continue;
    }
    activeListKey = null;

    if (valuePart.startsWith("[") && valuePart.endsWith("]")) {
      fields[key] = parseInlineArray(valuePart);
    } else if (valuePart === "true") {
      fields[key] = true;
    } else if (valuePart === "false") {
      fields[key] = false;
    } else if (/^-?\d+$/u.test(valuePart) && key === "version") {
      fields[key] = Number.parseInt(valuePart, 10);
    } else {
      fields[key] = unquoteScalar(valuePart);
    }
  }

  if (fields.successCriteria === undefined) {
    fields.successCriteria = [];
  }
  if (bodyRaw.length > 0) {
    fields.body = bodyRaw;
  }

  const parsed = procedureSchema.safeParse(fields);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(
      `Procedure 校验失败（${issue?.path.join(".") || "root"}）：${issue?.message ?? "格式不合法"}`,
    );
  }
  if (!isValidProcedureId(parsed.data.id)) {
    throw new Error(`Procedure ID 非法：${parsed.data.id}`);
  }
  return parsed.data;
}

/**
 * 将 `Procedure` 序列化为规范、人类可读的 Markdown（含 YAML frontmatter，ADR-030）。
 */
export function serializeProcedureMarkdown(proc: Procedure): string {
  const validated = procedureSchema.parse(proc);
  const lines: string[] = [
    "---",
    `id: ${validated.id}`,
  ];
  if (validated.title && validated.title.trim()) {
    lines.push(`title: ${quoteScalar(validated.title)}`);
  }
  lines.push(`version: ${validated.version}`);
  lines.push(`scope: ${validated.scope}`);
  if (validated.modes && validated.modes.length > 0) {
    lines.push(`modes: [${validated.modes.join(", ")}]`);
  }
  if (validated.enabled !== undefined) {
    lines.push(`enabled: ${validated.enabled ? "true" : "false"}`);
  }
  lines.push(`trigger: ${quoteScalar(validated.trigger)}`);
  lines.push("steps:");
  for (const step of validated.steps) {
    lines.push(`  - ${quoteScalar(step)}`);
  }
  lines.push("success_criteria:");
  for (const criterion of validated.successCriteria) {
    lines.push(`  - ${quoteScalar(criterion)}`);
  }
  lines.push("---");

  const body = validated.body?.trim();
  if (body) {
    lines.push("", body);
  }
  return `${lines.join("\n")}\n`;
}
