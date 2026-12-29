import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createJsonlLogger } from "./jsonl.js";
import type { Logger } from "../utils/logger.js";

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "study-agent-jsonl-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const logsDir = (dataDir: string): string => join(dataDir, "logs");

async function readLines(path: string): Promise<string[]> {
  const text = await readFile(path, "utf8");
  return text.split("\n").filter((line) => line.length > 0);
}

async function readLinesIfExists(path: string): Promise<string[]> {
  try {
    return await readLines(path);
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
}

/** 按「旧 → 新」顺序读取：`.N` … `.2`、`.1`、当前文件。 */
async function readAllLines(dataDir: string, channel: string, maxFiles: number): Promise<string[]> {
  const lines: string[] = [];
  for (let index = maxFiles; index >= 1; index -= 1) {
    lines.push(
      ...(await readLinesIfExists(join(logsDir(dataDir), `${channel}.${index}.jsonl`))),
    );
  }
  lines.push(...(await readLinesIfExists(join(logsDir(dataDir), `${channel}.jsonl`))));
  return lines;
}

async function fileNames(dataDir: string): Promise<string[]> {
  try {
    return await readdir(logsDir(dataDir));
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
}

/** write 是 fire-and-forget，测试只能轮询落盘结果；超时即失败，避免静默通过。 */
async function waitFor(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error("等待 JSONL 日志落盘超时");
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

function parseSeq(line: string): number {
  const parsed: unknown = JSON.parse(line);
  if (typeof parsed !== "object" || parsed === null) throw new Error(`日志行不是对象：${line}`);
  const seq = (parsed as { seq?: unknown }).seq;
  if (typeof seq !== "number") throw new Error(`日志行缺少数字 seq：${line}`);
  return seq;
}

function lastSeq(lines: string[]): number {
  const line = lines[lines.length - 1];
  if (line === undefined) throw new Error("日志文件为空");
  return parseSeq(line);
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

describe("createJsonlLogger 按大小轮转与保留", () => {
  it("超过 maxBytes 时轮转到 .1，最新写入留在当前文件", async () => {
    const dir = await tempDir();
    const jsonl = createJsonlLogger({ dataDir: dir, maxBytes: 200, maxFiles: 3, now: () => 0 });

    for (let seq = 0; seq < 3; seq += 1) {
      jsonl.write("ingest", { seq, payload: "a".repeat(80) });
    }
    await waitFor(async () => (await readAllLines(dir, "ingest", 3)).length >= 3);

    const names = await fileNames(dir);
    expect(names).toContain("ingest.1.jsonl");

    const current = await readLinesIfExists(join(logsDir(dir), "ingest.jsonl"));
    expect(lastSeq(current)).toBe(2);

    const all = await readAllLines(dir, "ingest", 3);
    expect(all.map(parseSeq)).toEqual([0, 1, 2]);
  });

  it("按文件拼接后的行序与写入顺序一致（同 channel 串行化）", async () => {
    const dir = await tempDir();
    const total = 30;
    // maxFiles 足够大，保证本用例不被保留策略截断，只验证顺序。
    const jsonl = createJsonlLogger({ dataDir: dir, maxBytes: 150, maxFiles: 40, now: () => 0 });

    for (let seq = 0; seq < total; seq += 1) {
      jsonl.write("retrieval", { seq, payload: "b".repeat(20) });
    }
    await waitFor(async () => (await readAllLines(dir, "retrieval", 40)).length >= total);

    const all = await readAllLines(dir, "retrieval", 40);
    expect(all).toHaveLength(total);
    expect(all.map(parseSeq)).toEqual(Array.from({ length: total }, (_, index) => index));

    // 本用例确实触发了轮转，否则顺序断言没有意义。
    const rotated = (await fileNames(dir)).filter((name) => name.startsWith("retrieval."));
    expect(rotated.length).toBeGreaterThan(0);
  });

  it("maxFiles: 1 时只保留 .1，不积累 .2", async () => {
    const dir = await tempDir();
    const jsonl = createJsonlLogger({ dataDir: dir, maxBytes: 150, maxFiles: 1, now: () => 0 });

    for (let seq = 0; seq < 6; seq += 1) {
      jsonl.write("answer", { seq, payload: "c".repeat(60) });
    }
    // 最后一次写入出现在当前文件，说明队列已清空。
    await waitFor(async () => {
      const current = await readLinesIfExists(join(logsDir(dir), "answer.jsonl"));
      return current.length > 0 && lastSeq(current) === 5;
    });

    const names = await fileNames(dir);
    expect(names).toContain("answer.1.jsonl");
    expect(names).not.toContain("answer.2.jsonl");

    // 保留策略：当前文件 + 1 个轮转文件，最多 2 行。
    const retained = await readAllLines(dir, "answer", 1);
    expect(retained.length).toBeLessThanOrEqual(2);
    expect(lastSeq(retained)).toBe(5);
  });

  it("目标目录不可写时不抛错，只 warn", async () => {
    const dir = await tempDir();
    // 用一个已存在的文件充当 dataDir，mkdir 必然失败。
    const blocked = join(dir, "blocked");
    await writeFile(blocked, "not a directory", "utf8");

    const warnings: unknown[] = [];
    const logger: Logger = {
      debug: () => undefined,
      info: () => undefined,
      warn: (obj: unknown) => {
        warnings.push(obj);
      },
      error: () => undefined,
    };
    const jsonl = createJsonlLogger({ dataDir: blocked, logger });

    expect(() => jsonl.write("tools", { tool: "read" })).not.toThrow();
    await waitFor(async () => warnings.length > 0);
    expect(warnings.length).toBeGreaterThan(0);
  });

  it("now 注入后行首 ts 固定", async () => {
    const dir = await tempDir();
    const fixed = 1_700_000_000_000;
    const jsonl = createJsonlLogger({ dataDir: dir, now: () => fixed });

    jsonl.write("answer", { grounding: "grounded" });
    const path = join(logsDir(dir), "answer.jsonl");
    await waitFor(async () => (await readLinesIfExists(path)).length === 1);

    const [line] = await readLines(path);
    if (line === undefined) throw new Error("日志文件为空");
    const iso = new Date(fixed).toISOString();
    expect(line.startsWith(`{"ts":"${iso}"`)).toBe(true);
    expect((JSON.parse(line) as { ts: string }).ts).toBe(iso);
  });
});
