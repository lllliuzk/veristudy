import { describe, expect, it, vi } from "vitest";

import { PdfDocumentCache } from "./pdf-cache";

interface FakePdf {
  id: string;
  numPages: number;
}

describe("PdfDocumentCache", () => {
  it("去重并发加载，并按 maxEntries 执行 LRU 淘汰与 dispose", async () => {
    const disposed: string[] = [];
    const loader = vi.fn(async (id: string): Promise<FakePdf> => ({ id, numPages: 3 }));
    const cache = new PdfDocumentCache<FakePdf>(
      loader,
      (doc) => {
        disposed.push(doc.id);
      },
      { maxEntries: 2 },
    );

    const [a1, a2] = await Promise.all([cache.get("d1"), cache.get("d1")]);
    expect(a1).toBe(a2);
    expect(loader).toHaveBeenCalledTimes(1);

    await cache.get("d2");
    // 访问 d1 使其成为最近使用
    await cache.get("d1");
    // 加载 d3 应淘汰最久未使用的 d2
    await cache.get("d3");

    expect(disposed).toEqual(["d2"]);
    expect(cache.size).toBe(2);
    expect(cache.has("d1")).toBe(true);
    expect(cache.has("d2")).toBe(false);
    expect(cache.has("d3")).toBe(true);
  });

  it("加载中调用 evict 会触发 AbortSignal 并在加载完成时立即释放", async () => {
    let resolveLoad!: (doc: FakePdf) => void;
    let receivedSignal: AbortSignal | undefined;
    const disposed: string[] = [];

    const cache = new PdfDocumentCache<FakePdf>(
      (_id, signal) => {
        receivedSignal = signal;
        return new Promise((resolve) => {
          resolveLoad = resolve;
        });
      },
      (doc) => {
        disposed.push(doc.id);
      },
    );

    const promise = cache.get("d1");
    expect(receivedSignal?.aborted).toBe(false);
    cache.evict("d1");
    expect(receivedSignal?.aborted).toBe(true);

    resolveLoad({ id: "d1", numPages: 5 });
    await promise;
    expect(disposed).toEqual(["d1"]);
    expect(cache.has("d1")).toBe(false);
  });

  it("加载失败后移除条目，允许后续重试", async () => {
    let attempt = 0;
    const cache = new PdfDocumentCache<FakePdf>(async (id) => {
      attempt += 1;
      if (attempt === 1) throw new Error("network");
      return { id, numPages: 2 };
    });

    await expect(cache.get("d1")).rejects.toThrow("network");
    expect(cache.has("d1")).toBe(false);

    const doc = await cache.get("d1");
    expect(doc).toEqual({ id: "d1", numPages: 2 });
    expect(attempt).toBe(2);
  });
});
