import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  assertInside,
  assertSafeSegment,
  kindFromFilename,
  safeDisplayFilename,
  safeJoin,
} from "./paths.js";

describe("path safety", () => {
  it("拒绝 .. 与绝对路径片段", () => {
    for (const segment of ["..", ".", "", "/tmp", "C:\\temp", "a/b", "a\\b"]) {
      expect(() => assertSafeSegment(segment)).toThrow();
    }
    expect(assertSafeSegment("课程_2024-01")).toBe("课程_2024-01");
  });

  it("safeJoin 不允许逃出基础目录", () => {
    const base = join(tmpdir(), "study-agent-paths");
    expect(safeJoin(base, "course", "raw")).toContain("course");
    expect(() => safeJoin(base, "..", "escape")).toThrow();
    expect(() => assertInside(base, join(base, "..", "elsewhere"))).toThrow();
  });

  it("清洗展示文件名并识别类型", () => {
    expect(safeDisplayFilename("../../讲义.pdf")).toBe("讲义.pdf");
    expect(safeDisplayFilename("a\u0000b.pdf")).toBe("ab.pdf");
    expect(kindFromFilename("笔记.md")).toBe("markdown");
    expect(kindFromFilename("notes.txt")).toBe("text");
    expect(kindFromFilename("slides.pdf")).toBe("pdf");
    expect(kindFromFilename("archive.zip")).toBeNull();
  });
});
