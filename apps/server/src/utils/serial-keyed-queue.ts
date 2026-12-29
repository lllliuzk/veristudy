/**
 * 进程内单 worker 去重串行队列内核：
 * - 同一 key 已在队列或正在执行时不重复入队；
 * - 单任务异常由调用方 `onError` 捕获记录，不中断后续排队项；
 * - 支持 `remove(key)`、`stop()` 与 `whenIdle()`。
 */
export class SerialKeyedQueue<TKey> {
  private readonly pending: TKey[] = [];
  private readonly known = new Set<TKey>();
  private running: Promise<void> | null = null;
  private stopped = false;

  constructor(
    private readonly worker: (key: TKey) => Promise<void>,
    private readonly onError?: (key: TKey, error: unknown) => void,
  ) {}

  get isStopped(): boolean {
    return this.stopped;
  }

  enqueue(key: TKey): boolean {
    if (this.stopped || this.known.has(key)) return false;
    this.known.add(key);
    this.pending.push(key);
    this.ensureRunning();
    return true;
  }

  whenIdle(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  remove(key: TKey): void {
    const index = this.pending.indexOf(key);
    if (index !== -1) this.pending.splice(index, 1);
    this.known.delete(key);
  }

  stop(): void {
    this.stopped = true;
    this.pending.length = 0;
    this.known.clear();
  }

  private ensureRunning(): void {
    if (this.running) return;
    this.running = this.drain().finally(() => {
      this.running = null;
    });
  }

  private async drain(): Promise<void> {
    while (this.pending.length > 0 && !this.stopped) {
      const key = this.pending.shift();
      if (key === undefined) break;
      try {
        await this.worker(key);
      } catch (error) {
        this.onError?.(key, error);
      } finally {
        this.known.delete(key);
      }
    }
    if (this.pending.length > 0 && !this.stopped) return this.drain();
  }
}
