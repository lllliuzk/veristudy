import { listNonTerminalDocuments } from "../db/repositories/document-repo.js";
import type { Db } from "../db/connection.js";
import type { Logger } from "../utils/logger.js";
import { errorMessage, noopLogger } from "../utils/logger.js";
import { SerialKeyedQueue } from "../utils/serial-keyed-queue.js";
import type { IngestService } from "./service.js";

/**
 * 进程内单 worker 队列（P0）：同一文档不重复排队。
 * 断点恢复 / 多 worker 是 P1-5，不在当前范围。
 */
export class IngestQueue {
  private readonly queue: SerialKeyedQueue<string>;

  constructor(
    service: IngestService,
    private readonly db: Db,
    options: { logger?: Logger } = {},
  ) {
    const logger = options.logger ?? noopLogger;
    this.queue = new SerialKeyedQueue<string>(
      (documentId) => service.processDocument(documentId).then(() => undefined),
      (documentId, error) => {
        logger.warn({ documentId, error: errorMessage(error) }, "队列处理文档失败");
      },
    );
  }

  start(): void {
    if (this.queue.isStopped) return;
    for (const document of listNonTerminalDocuments(this.db)) {
      this.enqueue(document.id);
    }
  }

  enqueue(documentId: string): void {
    this.queue.enqueue(documentId);
  }

  whenIdle(): Promise<void> {
    return this.queue.whenIdle();
  }

  /**
   * 丢弃尚未开始的排队项（文档被删除时调用）。
   * 正在处理的文档无法中断；`processDocument` 会因文档不存在而失败并记录警告。
   */
  remove(documentId: string): void {
    this.queue.remove(documentId);
  }

  stop(): void {
    this.queue.stop();
  }
}
