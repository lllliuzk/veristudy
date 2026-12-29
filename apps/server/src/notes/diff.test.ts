import { describe, expect, it } from "vitest";

import { createUnifiedDiff } from "./diff.js";

describe("createUnifiedDiff", () => {
  it("内容完全相同时返回空字符串（兼容 CRLF 归一化）", () => {
    expect(createUnifiedDiff("mysql/mvcc.md", "# MVCC\n内容", "# MVCC\r\n内容")).toBe("");
  });

  it("生成新增、删除与修改的标准 Unified Diff", () => {
    const oldText = ["# MVCC", "行 1", "旧内容", "行 3"].join("\n");
    const newText = ["# MVCC", "行 1", "新内容 A", "新内容 B", "行 3"].join("\n");

    const diff = createUnifiedDiff("mysql/mvcc.md", oldText, newText);
    expect(diff).toContain("--- a/mysql/mvcc.md");
    expect(diff).toContain("+++ b/mysql/mvcc.md");
    expect(diff).toContain("@@ -1,4 +1,5 @@");
    expect(diff).toContain(" # MVCC");
    expect(diff).toContain(" 行 1");
    expect(diff).toContain("-旧内容");
    expect(diff).toContain("+新内容 A");
    expect(diff).toContain("+新内容 B");
    expect(diff).toContain(" 行 3");
  });

  it("远距离两处修改拆分为多个带上下文的 hunk", () => {
    const oldLines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    const newLines = [...oldLines];
    newLines[1] = "line 2 modified";
    newLines[18] = "line 19 modified";

    const diff = createUnifiedDiff("os/fs.md", oldLines.join("\n"), newLines.join("\n"), 2);
    const hunkHeaders = diff.split("\n").filter((line) => line.startsWith("@@ "));
    expect(hunkHeaders).toHaveLength(2);
    expect(diff).toContain("-line 2");
    expect(diff).toContain("+line 2 modified");
    expect(diff).toContain("-line 19");
    expect(diff).toContain("+line 19 modified");
    expect(diff).not.toContain(" line 10");
  });

  it("空文件新增内容与清空文件均能输出合法 hunk", () => {
    const added = createUnifiedDiff("new.md", "", "第一行\n第二行\n");
    expect(added).toContain("@@ -0,0 +1,2 @@");
    expect(added).toContain("+第一行");
    expect(added).toContain("+第二行");

    const removed = createUnifiedDiff("old.md", "第一行\n第二行\n", "");
    expect(removed).toContain("@@ -1,2 +0,0 @@");
    expect(removed).toContain("-第一行");
    expect(removed).toContain("-第二行");
  });
});
