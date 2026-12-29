/**
 * 粗粒度 token 估算与精确截断（docs/DESIGN.md §8.2）。
 *
 * 不依赖具体 tokenizer：CJK 字符按 1 token/字符，其余字符按 4 字符/token
 * 向上取整。ContextBuilder 的预算裁剪必须使用同一套算法，保证可复现。
 */
const CJK_PATTERN = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/u;

export const CONTEXT_RESERVE_RATIO = 0.1;

export function isCjkChar(char: string): boolean {
  return CJK_PATTERN.test(char);
}

export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const char of text) {
    if (CJK_PATTERN.test(char)) cjk += 1;
    else other += 1;
  }
  return cjk + Math.ceil(other / 4);
}

/**
 * 按与 `estimateTokens` 完全一致的精确口径从头截断文本，保证 `estimateTokens(result) <= maxTokens`。
 * 单次正向遍历维护 running `(cjk, other)`，避免逐字符调用 `estimateTokens(char)` 对非 CJK 字符造成 4× 误计费。
 */
export function truncateToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || text.length === 0) return "";
  let cjk = 0;
  let other = 0;
  let result = "";
  for (const char of text) {
    const nextCjk = CJK_PATTERN.test(char) ? cjk + 1 : cjk;
    const nextOther = nextCjk === cjk ? other + 1 : other;
    if (nextCjk + Math.ceil(nextOther / 4) > maxTokens) break;
    cjk = nextCjk;
    other = nextOther;
    result += char;
  }
  return result;
}

/**
 * 按与 `estimateTokens` 完全一致的精确口径从尾保留文本，保证 `estimateTokens(result) <= maxTokens`。
 */
export function truncateTailToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || text.length === 0) return "";
  const chars = [...text];
  let cjk = 0;
  let other = 0;
  let startIndex = chars.length;
  for (let index = chars.length - 1; index >= 0; index -= 1) {
    const char = chars[index]!;
    const nextCjk = CJK_PATTERN.test(char) ? cjk + 1 : cjk;
    const nextOther = nextCjk === cjk ? other + 1 : other;
    if (nextCjk + Math.ceil(nextOther / 4) > maxTokens) break;
    cjk = nextCjk;
    other = nextOther;
    startIndex = index;
  }
  return startIndex === chars.length ? "" : chars.slice(startIndex).join("");
}

/** 总预算预留 10% 给 tokenizer 误差 / 输出抖动。 */
export function usableTokens(limit: number): number {
  if (!Number.isFinite(limit) || limit <= 0) return 0;
  return Math.floor(limit * (1 - CONTEXT_RESERVE_RATIO));
}
