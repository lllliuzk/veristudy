/**
 * 统一的 SQLite JSON 列安全解析辅助函数，避免损坏或旧格式列导致查询崩溃。
 */
export function safeParseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function parseJsonArray<T>(raw: string | null): T[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function parseStringArray(
  raw: string | null,
  options: { dedupeSort?: boolean } = {},
): string[] {
  const items = parseJsonArray<unknown>(raw).filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  );
  if (!options.dedupeSort) return items;
  return [...new Set(items)].sort();
}

export function parseWeekdayArray(raw: string | null): number[] {
  const nums = parseJsonArray<unknown>(raw).filter(
    (item): item is number => typeof item === "number" && Number.isInteger(item) && item >= 0 && item <= 6,
  );
  return [...new Set(nums)].sort((a, b) => a - b);
}
