/**
 * P0-25 冒烟脚本实现（临时 SQLite + mock 客户端，零外网依赖）。
 *
 * 链路：启动真实 Fastify 服务 → GET /api/health → 建课 → 上传夹具 PDF（3 页）
 * → 轮询至 ready → 问课件内问题（断言有效引用与页码）
 * → 问课件外问题（allow-supplement 断言 notFound=true；strict 断言拒答）
 * → 清理临时目录，退出码 0。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  courseResponseSchema,
  documentResponseSchema,
  healthResponseSchema,
  sseEventSchema,
  type ChunkHit,
  type SseEvent,
} from "@study-agent/shared";

import { buildApp } from "../app.js";
import type { ChatEngineFactory } from "../chat/types.js";
import { appConfigSchema } from "../config/schema.js";
import { createDatabase } from "../db/index.js";
import { createMockClients } from "../llm/factory.js";
import { createNoopJsonlLogger } from "../logging/jsonl.js";

const FIXTURES_DIR = fileURLToPath(new URL("../../../../fixtures/", import.meta.url));

function log(line: string): void {
  process.stdout.write(`${line}\n`);
}

function parseSseStream(raw: string): SseEvent[] {
  const events: SseEvent[] = [];
  for (const block of raw.split(/\r?\n\r?\n/u)) {
    const trimmed = block.trim();
    if (!trimmed || trimmed.startsWith(":")) continue;
    let eventName = "";
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/u)) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (!eventName || dataLines.length === 0) continue;
    const parsed = sseEventSchema.safeParse({
      event: eventName,
      data: JSON.parse(dataLines.join("\n")) as unknown,
    });
    if (parsed.success) events.push(parsed.data);
  }
  return events;
}

function pickBestMatchingHit(query: string, hits: readonly ChunkHit[]): ChunkHit | null {
  const tokens = query
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/u)
    .filter((token) => token.length >= 3);
  if (tokens.length === 0) return null;
  let best: { hit: ChunkHit; score: number } | null = null;
  for (const hit of hits) {
    const lower = hit.text.toLowerCase();
    const matched = tokens.filter((token) => lower.includes(token)).length;
    if (matched >= 2 && (!best || matched > best.score)) {
      best = { hit, score: matched };
    }
  }
  return best?.hit ?? null;
}

function createSmokeEngineFactory(): ChatEngineFactory {
  return async ({ prefetched }) => ({
    run: async ({ userMessage, onTextDelta }) => {
      // ADR-023 第 2 条：userMessage 含前置动态课程块，冒烟 mock 按原始问题匹配命中片段。
      const question = prefetched?.query ?? userMessage;
      const matched = pickBestMatchingHit(question, prefetched?.hits ?? []);
      const reply = matched
        ? `依据课件内容，相关原句如下：[[cite:${matched.chunkId}|${matched.text.slice(0, 60).trim()}]]`
        : "拉格朗日定理指出有限群中任意子群的阶整除母群的阶。";
      onTextDelta?.(reply);
      return { text: reply, sessionId: "smoke-pi-session", stopReason: "stop" };
    },
    abort: () => undefined,
    dispose: async () => undefined,
  });
}

async function runSmoke(): Promise<void> {
  const startedAt = Date.now();
  const tempRoot = mkdtempSync(join(tmpdir(), "study-agent-smoke-"));
  const dataDir = join(tempRoot, "data");
  const db = createDatabase(join(dataDir, "study.db"));

  const config = appConfigSchema.parse({
    server: { host: "127.0.0.1", port: 3000 },
    paths: { dataDir, coursesDir: join(dataDir, "courses") },
    pi: { cwd: join(dataDir, "pi-workspace"), sessionDir: join(dataDir, "sessions") },
    llm: {
      chat: {
        protocol: "openai",
        baseUrl: "http://127.0.0.1:11434/v1",
        apiKeyEnv: "SMOKE_CHAT_KEY",
        model: "smoke-chat",
        timeoutMs: 5_000,
      },
      embedding: {
        protocol: "openai",
        baseUrl: "http://127.0.0.1:11434/v1",
        apiKeyEnv: "SMOKE_EMBEDDING_KEY",
        model: "smoke-embedding",
        dim: 8,
        batchSize: 4,
        timeoutMs: 5_000,
      },
    },
  });

  const app = buildApp({
    config,
    db,
    clients: createMockClients(),
    jsonl: createNoopJsonlLogger(),
    engineFactory: createSmokeEngineFactory(),
    startQueue: true,
    logger: false,
  });

  try {
    const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    log(`[smoke] 1/6 服务已启动：${baseUrl}`);

    // 1. GET /api/health
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200, "GET /api/health 应返回 200");
    const health = healthResponseSchema.parse(await healthRes.json());
    assert.equal(health.ok, true);
    log("[smoke] 2/6 /api/health 检查通过");

    // 2. 创建课程
    const courseRes = await fetch(`${baseUrl}/api/courses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Smoke Test Course", description: "P0-25 automated smoke" }),
    });
    assert.equal(courseRes.status, 201, "POST /api/courses 应返回 201");
    const { course } = courseResponseSchema.parse(await courseRes.json());

    // 3. 上传 3 页夹具 PDF 并轮询至 ready
    const pdfBytes = await readFile(join(FIXTURES_DIR, "lecture.pdf"));
    const form = new FormData();
    form.append("file", new Blob([pdfBytes], { type: "application/pdf" }), "lecture.pdf");
    const uploadRes = await fetch(`${baseUrl}/api/courses/${course.id}/documents`, {
      method: "POST",
      body: form,
    });
    assert.equal(uploadRes.status, 201, "上传 PDF 应返回 201");
    const { document: uploaded } = documentResponseSchema.parse(await uploadRes.json());

    let readyDoc = uploaded;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const pollRes = await fetch(`${baseUrl}/api/documents/${uploaded.id}`);
      assert.equal(pollRes.status, 200);
      readyDoc = documentResponseSchema.parse(await pollRes.json()).document;
      if (readyDoc.status === "ready") break;
      assert.notEqual(readyDoc.status, "failed", `文档摄入失败：${readyDoc.error ?? "unknown"}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(readyDoc.status, "ready", "文档应在超时前进入 ready");
    assert.equal(readyDoc.pageCount, 3, "lecture.pdf 应解析出 3 页");
    log(`[smoke] 3/6 建课并摄入夹具 PDF 通过（doc=${readyDoc.id}, pages=${readyDoc.pageCount}）`);

    // 4. 问课件内问题，断言有效引用与页码
    const inCourseRes = await fetch(`${baseUrl}/api/chat/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        courseId: course.id,
        message: "How does gradient descent update parameters with the negative gradient?",
      }),
    });
    assert.equal(inCourseRes.status, 200);
    const inCourseEvents = parseSseStream(await inCourseRes.text());
    const inCourseCitations = inCourseEvents.filter((event) => event.event === "citation");
    const inCourseDone = inCourseEvents.find((event) => event.event === "done");
    assert.ok(inCourseDone && inCourseDone.event === "done", "课件内问答缺少 done 事件");
    assert.ok(inCourseCitations.length >= 1, "课件内问答应至少返回 1 条有效引用");
    const firstCite = inCourseCitations[0];
    assert.ok(firstCite && firstCite.event === "citation");
    assert.equal(firstCite.data.citation.documentId, readyDoc.id);
    assert.ok(
      firstCite.data.citation.pageStart >= 1 &&
        firstCite.data.citation.pageStart <= 2 &&
        firstCite.data.citation.pageEnd >= 2,
      `梯度下降引用页码范围应覆盖第 2 页，实际 ${firstCite.data.citation.pageStart}-${firstCite.data.citation.pageEnd}`,
    );
    assert.equal(inCourseDone.data.grounding, "grounded");
    assert.equal(inCourseDone.data.refused, false);
    assert.equal(inCourseDone.data.notFound, false);
    log(
      `[smoke] 4/6 课件内问答引用校验通过（page=${firstCite.data.citation.pageStart}, grounding=${inCourseDone.data.grounding}）`,
    );

    // 5. 问课件外问题（默认 allow-supplement）：断言 notFound=true 且未验证标注
    const outSupplementRes = await fetch(`${baseUrl}/api/chat/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        courseId: course.id,
        message: "请用拉格朗日定理证明有限群子群的阶整除母群的阶",
      }),
    });
    assert.equal(outSupplementRes.status, 200);
    const outSupplementEvents = parseSseStream(await outSupplementRes.text());
    const outSupplementDone = outSupplementEvents.find((event) => event.event === "done");
    assert.ok(outSupplementDone && outSupplementDone.event === "done");
    assert.equal(outSupplementDone.data.notFound, true, "allow-supplement 课件外问题应返回 notFound=true");
    assert.equal(outSupplementDone.data.refused, false);
    assert.ok(
      outSupplementDone.data.answer.includes("课件中未找到"),
      "allow-supplement 课件外问题应包含未找到声明",
    );
    assert.ok(
      outSupplementDone.data.segments?.some((segment) => segment.status === "uncited"),
      "allow-supplement 课件外补充应标为 uncited",
    );
    log("[smoke] 5/6 课件外问答（allow-supplement）未找到声明与未验证标注通过");

    // 6. 问课件外问题（strict）：断言拒答
    const outStrictRes = await fetch(`${baseUrl}/api/chat/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        courseId: course.id,
        message: "请用拉格朗日定理证明有限群子群的阶整除母群的阶",
        groundingPolicy: "strict",
      }),
    });
    assert.equal(outStrictRes.status, 200);
    const outStrictEvents = parseSseStream(await outStrictRes.text());
    const outStrictDone = outStrictEvents.find((event) => event.event === "done");
    assert.ok(outStrictDone && outStrictDone.event === "done");
    assert.equal(outStrictDone.data.refused, true, "strict 模式下无依据应拒答");
    assert.equal(outStrictDone.data.grounding, "insufficient");
    assert.equal(
      outStrictEvents.filter((event) => event.event === "citation").length,
      0,
      "strict 拒答不应包含引用",
    );
    log(`[smoke] 6/6 课件外问答（strict）拒答通过；全流程耗时 ${Date.now() - startedAt}ms`);
  } finally {
    await app.close().catch(() => undefined);
    db.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

runSmoke().catch((error: unknown) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`[smoke] 失败：${message}\n`);
  process.exitCode = 1;
});
