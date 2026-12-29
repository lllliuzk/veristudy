import { describe, expect, it } from "vitest";

import { cosineSimilarity, decodeVector, encodeVector, normalizeVector } from "./vector.js";

describe("vector utils", () => {
  it("Float32 编解码往返", () => {
    const vector = [0.25, -0.5, 1, 0];
    expect(decodeVector(encodeVector(vector))).toEqual(vector);
  });

  it("余弦相似度：同向为 1，正交为 0", () => {
    expect(cosineSimilarity([1, 0], [2, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosineSimilarity([0, 0], [1, 1])).toBe(0);
  });

  it("归一化后模长为 1", () => {
    const normalized = normalizeVector([3, 4]);
    expect(Math.hypot(...normalized)).toBeCloseTo(1);
  });
});
