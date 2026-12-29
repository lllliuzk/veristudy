import type {
  GlobalWorkerOptions,
  PDFDocumentProxy,
  TextLayer,
  getDocument,
} from "pdfjs-dist";

import { fetchDocumentBinary } from "./client";

export interface PdfJsModule {
  getDocument: typeof getDocument;
  TextLayer: typeof TextLayer;
  GlobalWorkerOptions: typeof GlobalWorkerOptions;
}

let pdfJsPromise: Promise<PdfJsModule> | null = null;

/**
 * 懒加载本地 pdfjs-dist 并配置本地打包的 Vite worker（绝不访问外网 CDN，Stage 3）。
 */
export async function loadPdfJs(): Promise<PdfJsModule> {
  if (!pdfJsPromise) {
    pdfJsPromise = Promise.all([
      import("pdfjs-dist"),
      import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
    ]).then(([pdfjs, workerModule]) => {
      pdfjs.GlobalWorkerOptions.workerSrc = workerModule.default;
      return {
        getDocument: pdfjs.getDocument,
        TextLayer: pdfjs.TextLayer,
        GlobalWorkerOptions: pdfjs.GlobalWorkerOptions,
      };
    });
  }
  return pdfJsPromise;
}

export interface CachedPdfLike {
  numPages: number;
  destroy?: () => Promise<void> | void;
  cleanup?: (keepLoadedFonts?: boolean) => Promise<unknown> | void;
}

export interface PdfDocumentCacheOptions {
  /** 最大常驻内存的 PDF 文档数量，超出时按 LRU 淘汰并销毁旧文档（默认 5）。 */
  maxEntries?: number;
}

interface PendingEntry<T> {
  promise: Promise<T>;
  controller: AbortController;
}

/**
 * 文档级 PDFDocumentProxy LRU 缓存（Stage 3 + 内存治理）：
 * - 同一 documentId 换页、缩放或切换摘句时复用已加载实例，并刷新 LRU 顺序；
 * - 并发加载同一 documentId 时复用同一个 in-flight Promise；
 * - 超出 `maxEntries` 时自动淘汰最久未用的 PDF 实例并调用 destroy 释放 worker 内存；
 * - 加载中调用 evict / clear 会通过 AbortSignal 立即取消在途下载与解析。
 */
export class PdfDocumentCache<T extends CachedPdfLike = PDFDocumentProxy> {
  private readonly loaded = new Map<string, T>();
  private readonly pending = new Map<string, PendingEntry<T>>();
  private readonly maxEntries: number;

  constructor(
    private readonly loader: (documentId: string, signal?: AbortSignal) => Promise<T>,
    private readonly disposeFn?: (doc: T) => Promise<void> | void,
    options: PdfDocumentCacheOptions = {},
  ) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? 5));
  }

  private disposeDoc(doc: T): void {
    if (this.disposeFn) {
      void Promise.resolve(this.disposeFn(doc)).catch(() => undefined);
      return;
    }
    if (typeof doc.destroy === "function") {
      void Promise.resolve(doc.destroy()).catch(() => undefined);
    } else if (typeof doc.cleanup === "function") {
      void Promise.resolve(doc.cleanup(false)).catch(() => undefined);
    }
  }

  private touchLoaded(documentId: string, doc: T): void {
    this.loaded.delete(documentId);
    this.loaded.set(documentId, doc);
    while (this.loaded.size > this.maxEntries) {
      const oldestKey = this.loaded.keys().next().value;
      if (oldestKey === undefined || oldestKey === documentId) break;
      const oldestDoc = this.loaded.get(oldestKey);
      this.loaded.delete(oldestKey);
      if (oldestDoc) this.disposeDoc(oldestDoc);
    }
  }

  async get(documentId: string): Promise<T> {
    const cached = this.loaded.get(documentId);
    if (cached) {
      this.touchLoaded(documentId, cached);
      return cached;
    }
    const inflight = this.pending.get(documentId);
    if (inflight) return inflight.promise;

    const controller = new AbortController();
    const promise = this.loader(documentId, controller.signal).then(
      (doc) => {
        const current = this.pending.get(documentId);
        if (!current || current.promise !== promise || controller.signal.aborted) {
          this.disposeDoc(doc);
          return doc;
        }
        this.pending.delete(documentId);
        this.touchLoaded(documentId, doc);
        return doc;
      },
      (error: unknown) => {
        const current = this.pending.get(documentId);
        if (current && current.promise === promise) {
          this.pending.delete(documentId);
        }
        throw error;
      },
    );
    this.pending.set(documentId, { promise, controller });
    return promise;
  }

  has(documentId: string): boolean {
    return this.loaded.has(documentId);
  }

  get size(): number {
    return this.loaded.size;
  }

  evict(documentId: string): void {
    const inflight = this.pending.get(documentId);
    if (inflight) {
      this.pending.delete(documentId);
      inflight.controller.abort();
    }
    const existing = this.loaded.get(documentId);
    if (existing) {
      this.loaded.delete(documentId);
      this.disposeDoc(existing);
    }
  }

  clear(): void {
    for (const inflight of this.pending.values()) {
      inflight.controller.abort();
    }
    this.pending.clear();
    for (const doc of this.loaded.values()) {
      this.disposeDoc(doc);
    }
    this.loaded.clear();
  }
}

export function createBrowserPdfCache(): PdfDocumentCache<PDFDocumentProxy> {
  const tasks = new WeakMap<PDFDocumentProxy, { destroy(): Promise<void> }>();
  return new PdfDocumentCache<PDFDocumentProxy>(
    async (documentId, signal) => {
      const [pdfjs, bytes] = await Promise.all([
        loadPdfJs(),
        fetchDocumentBinary(documentId, signal),
      ]);
      const task = pdfjs.getDocument({ data: new Uint8Array(bytes) });
      const onAbort = (): void => {
        void task.destroy().catch(() => undefined);
      };
      if (signal?.aborted) {
        onAbort();
        throw new DOMException("PDF loading aborted", "AbortError");
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const doc = await task.promise;
        tasks.set(doc, task);
        return doc;
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    },
    (doc) => {
      const task = tasks.get(doc);
      if (task) return task.destroy();
      return doc.cleanup(false).then(() => undefined);
    },
    { maxEntries: 5 },
  );
}
