import { appendFile, mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { type Logger, errorMessage, noopLogger } from "../utils/logger.js";

export type LogChannel = "ingest" | "retrieval" | "answer" | "tools";

export interface JsonlLogger {
  write(channel: LogChannel, record: Record<string, unknown>): void;
}

/** 单个日志文件的默认大小上限：5 MB。 */
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
/** 默认最多保留 3 个轮转文件（`<channel>.1.jsonl` ~ `<channel>.3.jsonl`），当前文件不计入。 */
const DEFAULT_MAX_FILES = 3;

interface ChannelState {
  /** 同一 channel 的写入队列尾：每次 write 挂到队尾，保证「判断大小 → 轮转 → 追加」不交错。 */
  tail: Promise<void>;
  /** 内存中的当前文件字节数；`undefined` 表示本进程尚未初始化（首次写入时 stat 一次）。 */
  size: number | undefined;
}

/**
 * 异步 JSONL 日志：写入失败只记 warn，不影响请求主流程。
 * 调用方不得在这里放 apiKey、完整用户输入或绝对路径。
 *
 * 轮转规则：当前文件追加后会超过 `maxBytes` 时，先把 `<channel>.jsonl` 改名为
 * `<channel>.1.jsonl`，原有的 `.1` 顺次变成 `.2`……最多保留 `maxFiles` 个轮转文件，
 * 更旧的直接删除；当前文件不计入保留数量。同一 channel 的写入严格串行，不同 channel
 * 各自独立并行。
 */
export function createJsonlLogger(options: {
  dataDir: string;
  logger?: Logger;
  now?: () => number;
  maxBytes?: number;
  maxFiles?: number;
}): JsonlLogger {
  const logger = options.logger ?? noopLogger;
  const now = options.now ?? Date.now;
  const maxBytes = positiveInteger(options.maxBytes, DEFAULT_MAX_BYTES);
  const maxFiles = positiveInteger(options.maxFiles, DEFAULT_MAX_FILES);
  const logsDir = join(options.dataDir, "logs");
  const states = new Map<LogChannel, ChannelState>();

  // mkdir -p 只做一次（所有 channel 共用同一个 logs 目录）；失败时清掉缓存，让后续写入还能重试。
  let dirReady: Promise<void> | undefined;
  const ensureDir = (): Promise<void> => {
    if (dirReady) return dirReady;
    const promise = mkdir(logsDir, { recursive: true }).then(() => undefined);
    dirReady = promise;
    promise.catch(() => {
      dirReady = undefined;
    });
    return promise;
  };

  const currentFile = (channel: LogChannel): string => join(logsDir, `${channel}.jsonl`);
  const rotatedFile = (channel: LogChannel, index: number): string =>
    join(logsDir, `${channel}.${index}.jsonl`);

  /** 首次写入当前 channel 时才 stat 一次；热路径靠内存计数。 */
  const existingSize = async (file: string): Promise<number> => {
    try {
      const info = await stat(file);
      return info.size;
    } catch (error) {
      if (isNotFound(error)) return 0; // 当前文件还没创建
      throw error;
    }
  };

  /** Windows 上 rename 不保证覆盖已有目标，因此先删目标再改；源文件可能尚未产生。 */
  const moveFile = async (from: string, to: string): Promise<void> => {
    await rm(to, { force: true });
    try {
      await rename(from, to);
    } catch (error) {
      if (isNotFound(error)) return;
      throw error;
    }
  };

  /** 从大到小依次移动，避免目标文件在改名时已被占用；超出保留期的最大编号先删。 */
  const rotate = async (channel: LogChannel): Promise<void> => {
    await rm(rotatedFile(channel, maxFiles), { force: true });
    for (let index = maxFiles - 1; index >= 1; index -= 1) {
      await moveFile(rotatedFile(channel, index), rotatedFile(channel, index + 1));
    }
    await moveFile(currentFile(channel), rotatedFile(channel, 1));
  };

  const appendLine = async (
    state: ChannelState,
    channel: LogChannel,
    line: string,
    bytes: number,
  ): Promise<void> => {
    await ensureDir();
    const file = currentFile(channel);
    if (state.size === undefined) state.size = await existingSize(file);

    // 先判大小再追加：保证除「单行超过 maxBytes」外，文件不会超过上限。
    if (state.size > 0 && state.size + bytes > maxBytes) {
      try {
        await rotate(channel);
        state.size = 0;
      } catch (error) {
        // 轮转失败不阻塞本次写入；大小标记为未知，下次写入重新 stat 校准。
        logger.warn({ channel, error: errorMessage(error) }, "JSONL 日志轮转失败");
        state.size = undefined;
      }
    }

    await appendFile(file, line, "utf8");
    if (state.size !== undefined) state.size += bytes;
  };

  const getState = (channel: LogChannel): ChannelState => {
    const existing = states.get(channel);
    if (existing) return existing;
    const created: ChannelState = { tail: Promise.resolve(), size: undefined };
    states.set(channel, created);
    return created;
  };

  /** 把一次写入挂到 channel 队列尾；链尾永远 resolve，避免一次失败卡住后续写入。 */
  const enqueue = (
    state: ChannelState,
    channel: LogChannel,
    line: string,
    bytes: number,
  ): void => {
    const task = state.tail.then(() => appendLine(state, channel, line, bytes));
    state.tail = task.catch((error: unknown) => {
      logger.warn({ channel, error: errorMessage(error) }, "JSONL 日志写入失败");
    });
  };

  return {
    write(channel, record) {
      const line = `${JSON.stringify({ ts: new Date(now()).toISOString(), ...record })}\n`;
      const bytes = Buffer.byteLength(line, "utf8");
      enqueue(getState(channel), channel, line, bytes);
    },
  };
}

export function createNoopJsonlLogger(): JsonlLogger {
  return { write: () => undefined };
}

/** 合法上限：正有限数；其余（缺失、0、负数、NaN、Infinity）回落到默认值。 */
function positiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 1) return fallback;
  return Math.floor(value);
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}
