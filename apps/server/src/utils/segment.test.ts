import { describe, expect, it } from "vitest";

import { segmentForFts } from "./segment.js";

describe("segmentForFts", () => {
  it("中文按 bigram 切分", () => {
    expect(segmentForFts("机器学习")).toBe("机器 器学 学习");
  });

  it("保留单字与英文词", () => {
    expect(segmentForFts("深")).toBe("深");
    expect(segmentForFts("hello 世界")).toBe("hello 世界");
  });

  it("中英混排与数字", () => {
    expect(segmentForFts("AI 课程2024")).toBe("ai 课程 2024");
  });

  it("标点与空白只作分隔", () => {
    expect(segmentForFts("你好，世界！")).toBe("你好 世界");
    expect(segmentForFts("   ")).toBe("");
  });
});
