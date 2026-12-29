import { describe, expect, it } from "vitest";

import { createToolAudit, type ToolAuditRecord } from "./tool-audit.js";

function collect(): { records: ToolAuditRecord[]; sink: (record: ToolAuditRecord) => void } {
  const records: ToolAuditRecord[] = [];
  return { records, sink: (record) => records.push(record) };
}

describe("createToolAudit", () => {
  it("成功调用记录工具名、耗时、入参键名与摘要哈希，不落明文入参", () => {
    const { records, sink } = collect();
    const audit = createToolAudit(sink);
    audit.onStart({
      toolCallId: "call_1",
      toolName: "read",
      args: { path: "/home/user/secret.md", limit: 20 },
    });
    audit.onEnd({
      toolCallId: "call_1",
      toolName: "read",
      isError: false,
      durationMs: 12.5,
    });

    expect(records).toHaveLength(1);
    const record = records[0];
    expect(record?.toolName).toBe("read");
    expect(record?.status).toBe("ok");
    expect(record?.durationMs).toBe(12.5);
    expect(record?.argKeys).toEqual(["limit", "path"]);
    expect(record?.argBytes).toBeGreaterThan(0);
    expect(record?.argHash).toMatch(/^[0-9a-f]{16}$/);
    expect(record?.blocked).toBe(false);
    // 审计只存哈希，不存明文路径。
    expect(JSON.stringify(record)).not.toContain("secret.md");
  });

  it("失败调用标记为 error", () => {
    const { records, sink } = collect();
    const audit = createToolAudit(sink);
    audit.onStart({ toolCallId: "call_2", toolName: "course_search", args: { query: "梯度下降" } });
    audit.onEnd({ toolCallId: "call_2", toolName: "course_search", isError: true, durationMs: 3 });
    expect(records[0]?.status).toBe("error");
  });

  it("没有执行（缺 durationMs）标记为 not_run", () => {
    const { records, sink } = collect();
    const audit = createToolAudit(sink);
    audit.onEnd({ toolCallId: "call_3", toolName: "bash", isError: true });
    expect(records[0]?.status).toBe("not_run");
    expect(records[0]?.argKeys).toEqual([]);
  });
});
