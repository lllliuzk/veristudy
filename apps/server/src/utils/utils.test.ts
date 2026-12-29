import { describe, expect, it } from "vitest";

import { sha256Text } from "./hash.js";
import { parseLlmJson } from "./llm-json.js";
import { SerialKeyedQueue } from "./serial-keyed-queue.js";

describe("utils/hash", () => {
  it("sha256Text 输出确定性 64 位小写十六进制摘要", () => {
    const digest = sha256Text("study-agent");
    expect(digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(digest).toBe(sha256Text("study-agent"));
    expect(digest).not.toBe(sha256Text("study-agent!"));
  });
});

describe("utils/llm-json", () => {
  it("解析裸 JSON、```json 代码块及前后带自然语言说明的 JSON", () => {
    expect(parseLlmJson('{"ok": true, "n": 2}')).toEqual({ ok: true, n: 2 });
    expect(parseLlmJson('```json\n{"items": [1, 2]}\n```')).toEqual({ items: [1, 2] });
    expect(parseLlmJson('这是结果：\n{"a": {"b": [1, 2]}}\n以上供参考。')).toEqual({
      a: { b: [1, 2] },
    });
    expect(parseLlmJson("说明：[1, 2, 3] 结束")).toEqual([1, 2, 3]);
  });

  it("遇到非法 JSON 或空字符串抛出明确错误", () => {
    expect(() => parseLlmJson("")).toThrow();
    expect(() => parseLlmJson("not json at all")).toThrow();
    expect(() => parseLlmJson("{broken: }")).toThrow();
  });
});

describe("utils/serial-keyed-queue", () => {
  it("同 key 去重串行、单任务失败由 onError 捕获且不阻塞后续任务", async () => {
    const events: string[] = [];
    const errors: string[] = [];
    const queue = new SerialKeyedQueue<string>(
      async (key) => {
        events.push(`start:${key}`);
        if (key === "fail") {
          throw new Error("boom");
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
        events.push(`end:${key}`);
      },
      (key) => {
        errors.push(key);
      },
    );

    expect(queue.enqueue("a")).toBe(true);
    expect(queue.enqueue("a")).toBe(false); // 去重，不重复执行
    expect(queue.enqueue("fail")).toBe(true);
    expect(queue.enqueue("b")).toBe(true);
    await queue.whenIdle();

    expect(events.filter((e) => e === "start:a")).toHaveLength(1);
    expect(events).toEqual(["start:a", "end:a", "start:fail", "start:b", "end:b"]);
    expect(errors).toEqual(["fail"]);
  });
});
