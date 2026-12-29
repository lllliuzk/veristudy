import { describe, expect, it } from "vitest";

import {
  estimateTokens,
  isCjkChar,
  truncateTailToTokens,
  truncateToTokens,
  usableTokens,
} from "./tokens.js";

describe("packages/shared tokens", () => {
  it("estimateTokens 按 CJK 1 token/字与 ASCII 4 chars/token 估算", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcdefgh")).toBe(2);
    expect(estimateTokens("你好世界")).toBe(4);
  });

  it("usableTokens 扣除 10% 预留并保证非负", () => {
    expect(usableTokens(4000)).toBe(3600);
    expect(usableTokens(0)).toBe(0);
    expect(usableTokens(-100)).toBe(0);
  });

  it("isCjkChar 识别常见中日韩字符", () => {
    expect(isCjkChar("中")).toBe(true);
    expect(isCjkChar("a")).toBe(false);
  });

  it("truncateToTokens 对纯英文保留完整 4 chars/token 预算且不超预算", () => {
    const ascii = "a".repeat(400); // 100 tokens
    const truncated = truncateToTokens(ascii, 50);
    expect(truncated.length).toBe(200);
    expect(estimateTokens(truncated)).toBeLessThanOrEqual(50);
  });

  it("truncateToTokens 对混合 CJK + LaTeX / 代码严格不超过预算", () => {
    const mixed =
      "对于任意矩阵 $A \\in \\mathbb{R}^{n \\times n}$，特征值满足 $\\det(A - \\lambda I) = 0$。".repeat(
        20,
      );
    const out = truncateToTokens(mixed, 40);
    expect(out.length).toBeGreaterThan(0);
    expect(estimateTokens(out)).toBeLessThanOrEqual(40);
    expect(truncateToTokens("短文本", 50)).toBe("短文本");
    expect(truncateToTokens(mixed, 0)).toBe("");
  });

  it("truncateTailToTokens 保留尾部并满足预算", () => {
    const text = "HEAD_PART_".repeat(30) + "TAIL_MARKER_END";
    const out = truncateTailToTokens(text, 20);
    expect(out.endsWith("TAIL_MARKER_END")).toBe(true);
    expect(estimateTokens(out)).toBeLessThanOrEqual(20);
    expect(truncateTailToTokens("short", 10)).toBe("short");
    expect(truncateTailToTokens(text, 0)).toBe("");
  });
});
