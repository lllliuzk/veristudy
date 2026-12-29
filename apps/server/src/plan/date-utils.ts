const MS_PER_DAY = 86_400_000;
const CALENDAR_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * 将时间戳格式化为本地日历日 `YYYY-MM-DD`（ADR-028）。
 * 若提供 `tzOffsetMinutes`（与 JS `Date#getTimezoneOffset()` 同号：东八区为 `-480`），
 * 则严格按该时区计算，避免 `toISOString().slice(0, 10)` 在凌晨出现跨日错位。
 */
export function formatLocalDate(date: Date, tzOffsetMinutes?: number): string {
  if (tzOffsetMinutes !== undefined && Number.isFinite(tzOffsetMinutes)) {
    const shifted = new Date(date.getTime() - tzOffsetMinutes * 60_000);
    return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
  }
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** 将 `YYYY-MM-DD` 解析为固定 UTC 零点 Date，用于不受夏令时干扰的日期加减。 */
export function parseCalendarDateUtc(dateStr: string): Date {
  const match = CALENDAR_DATE_PATTERN.exec(dateStr);
  if (!match) {
    throw new Error(`非法日历日格式（应为 YYYY-MM-DD）：${dateStr}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new Error(`非法日历日：${dateStr}`);
  }
  return date;
}

/** 在 `YYYY-MM-DD` 上加减整天并返回新的 `YYYY-MM-DD`。 */
export function addCalendarDays(dateStr: string, days: number): string {
  const base = parseCalendarDateUtc(dateStr);
  const shifted = new Date(base.getTime() + Math.trunc(days) * MS_PER_DAY);
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
}

/** 计算 `toDate - fromDate` 的整天数（可为负）。 */
export function diffCalendarDays(fromDate: string, toDate: string): number {
  const from = parseCalendarDateUtc(fromDate).getTime();
  const to = parseCalendarDateUtc(toDate).getTime();
  return Math.round((to - from) / MS_PER_DAY);
}

/** 获取 `YYYY-MM-DD` 对应的星期几（`0 = 周日 ... 6 = 周六`）。 */
export function getCalendarWeekday(dateStr: string): number {
  return parseCalendarDateUtc(dateStr).getUTCDay();
}

/**
 * 将本地日历日 `dateStr` 与客户端 `tzOffsetMinutes`（`Date#getTimezoneOffset()`，东八区 `-480`）
 * 转换为精确的 UTC 查询窗口 `[startIso, endIso)`。
 */
export function getLocalDayUtcRange(
  dateStr: string,
  tzOffsetMinutes: number,
): { startIso: string; endIso: string } {
  const utcMidnight = parseCalendarDateUtc(dateStr).getTime();
  const offsetMs = Math.trunc(tzOffsetMinutes) * 60_000;
  const startMs = utcMidnight + offsetMs;
  const endMs = startMs + MS_PER_DAY;
  return {
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
  };
}
