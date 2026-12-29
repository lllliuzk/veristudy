import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import type { ChatEngineFactory } from "../chat/types.js";
import { buildApp } from "../app.js";
import type { Db } from "../db/connection.js";
import { appendMessage, createNoteProposal, createSession, getVersionChunks } from "../db/index.js";
import { createMockClients } from "../llm/factory.js";
import { createNoopJsonlLogger } from "../logging/jsonl.js";
import { createTestConfig } from "../test-support/config.js";
import { closeAllTempDatabases, createTempDatabase } from "../test-support/database.js";
import { buildMultipartPayload } from "../test-support/http.js";
import { REFUSAL_COPY } from "../retrieval/citation.js";

const FIXTURES = fileURLToPath(new URL("../../../../fixtures/", import.meta.url));

interface TestApp {
  app: FastifyInstance;
  db: Db;
  dataDir: string;
}

const apps: TestApp[] = [];

afterEach(async () => {
  for (const item of apps.splice(0)) {
    await item.app.close();
  }
  closeAllTempDatabases();
});

async function makeApp(
  engineFactory?: ChatEngineFactory,
  answerTimeoutMs?: number,
  maxUploadBytes?: number,
): Promise<TestApp> {
  const { db, dir } = createTempDatabase();
  const dataDir = join(dir, "data");
  const app = buildApp({
    config: createTestConfig({ dataDir }),
    db,
    clients: createMockClients(),
    jsonl: createNoopJsonlLogger(),
    ...(engineFactory === undefined ? {} : { engineFactory }),
    ...(answerTimeoutMs === undefined ? {} : { answerTimeoutMs }),
    ...(maxUploadBytes === undefined ? {} : { maxUploadBytes }),
    startQueue: true,
  });
  await app.ready();
  const item = { app, db, dataDir };
  apps.push(item);
  return item;
}

function multipartBody(
  filename: string,
  data: Buffer,
  contentType: string,
): { payload: Buffer; headers: Record<string, string> } {
  return buildMultipartPayload({ filename, data, contentType });
}

async function upload(
  app: FastifyInstance,
  courseId: string,
  filename: string,
  data: Buffer,
  contentType: string,
): Promise<{ id: string; status: string }> {
  const body = multipartBody(filename, data, contentType);
  const response = await app.inject({
    method: "POST",
    url: `/api/courses/${courseId}/documents`,
    headers: body.headers,
    payload: body.payload,
  });
  expect(response.statusCode).toBe(201);
  return response.json().document as { id: string; status: string };
}

async function waitForStatus(
  app: FastifyInstance,
  documentId: string,
  expected: "ready" | "failed",
  timeoutMs = 15_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await app.inject({
      method: "GET",
      url: `/api/documents/${documentId}`,
    });
    expect(response.statusCode).toBe(200);
    const document = response.json().document as Record<string, unknown>;
    if (document.status === expected) return document;
    if (document.status === "failed") {
      throw new Error(`文档处理失败：${String(document.error)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`等待文档 ${documentId} 超时`);
}

describe("HTTP integration: 课程 / 上传 / 检索", () => {
  it("上传 3 页 PDF，处理为 ready，可按页读取并检索中文笔记", async () => {
    const { app } = await makeApp();

    const created = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "机器学习", description: "P0 集成测试" },
    });
    expect(created.statusCode).toBe(201);
    const course = created.json().course as { id: string };

    const pdf = await readFile(join(FIXTURES, "lecture.pdf"));
    const uploaded = await upload(
      app,
      course.id,
      "lecture.pdf",
      pdf,
      "application/pdf",
    );
    expect(uploaded.status).toBe("queued");

    const ready = await waitForStatus(app, uploaded.id, "ready");
    expect(ready.pageCount).toBe(3);
    expect(ready.activeVersion).toBe(1);

    const detail = await app.inject({
      method: "GET",
      url: `/api/courses/${course.id}`,
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().documents).toHaveLength(1);

    const page = await app.inject({
      method: "GET",
      url: `/api/documents/${uploaded.id}/pages/2`,
    });
    expect(page.statusCode).toBe(200);
    expect(page.json().text).toContain("negative gradient");

    const file = await app.inject({
      method: "GET",
      url: `/api/documents/${uploaded.id}/file`,
    });
    expect(file.statusCode).toBe(200);
    expect(file.headers["content-type"]).toContain("application/pdf");

    const search = await app.inject({
      method: "GET",
      url: `/api/search?courseId=${course.id}&q=${encodeURIComponent("negative gradient")}&mode=bm25`,
    });
    expect(search.statusCode).toBe(200);
    const hits = search.json().hits as { pageStart: number; pageEnd: number }[];
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((hit) => hit.pageStart <= 2 && hit.pageEnd >= 2)).toBe(true);

    const notes = await readFile(join(FIXTURES, "machine-learning.md"));
    const noteDocument = await upload(
      app,
      course.id,
      "machine-learning.md",
      notes,
      "text/markdown",
    );
    await waitForStatus(app, noteDocument.id, "ready");
    const chinese = await app.inject({
      method: "GET",
      url: `/api/search?courseId=${course.id}&q=${encodeURIComponent("正则化")}&mode=bm25`,
    });
    expect(chinese.statusCode).toBe(200);
    expect((chinese.json().hits as unknown[]).length).toBeGreaterThan(0);

    const reindexed = await app.inject({
      method: "POST",
      url: `/api/documents/${uploaded.id}/reindex`,
    });
    expect(reindexed.statusCode).toBe(202);
    const versionTwo = await waitForStatus(app, uploaded.id, "ready");
    expect(versionTwo.activeVersion).toBe(2);
  }, 40_000);

  it("拒绝不支持的文件类型与路径穿越文件名", async () => {
    const { app } = await makeApp();
    const created = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "安全测试" },
    });
    const courseId = created.json().course.id as string;

    const unsupported = multipartBody(
      "notes.exe",
      Buffer.from("not a document"),
      "application/octet-stream",
    );
    const rejected = await app.inject({
      method: "POST",
      url: `/api/courses/${courseId}/documents`,
      headers: unsupported.headers,
      payload: unsupported.payload,
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error.code).toBe("unsupported_file_type");

    const notes = await readFile(join(FIXTURES, "machine-learning.md"));
    const traversal = await upload(
      app,
      courseId,
      "../../escape.md",
      notes,
      "text/markdown",
    );
    const ready = await waitForStatus(app, traversal.id, "ready");
    expect(String(ready.title)).not.toContain("..");
    expect(ready.sourcePath).not.toContain("..");
    expect(ready.sourcePath).toBe(`${courseId}/raw/${traversal.id}.md`);
  }, 30_000);

  it("超过上传大小限制时返回 413 且不创建文档", async () => {
    const { app } = await makeApp(undefined, undefined, 1024);
    const created = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "限额测试" },
    });
    const courseId = created.json().course.id as string;
    const body = multipartBody(
      "large.md",
      Buffer.alloc(2048, 0x61),
      "text/markdown",
    );
    const response = await app.inject({
      method: "POST",
      url: `/api/courses/${courseId}/documents`,
      headers: body.headers,
      payload: body.payload,
    });
    expect(response.statusCode).toBe(413);
    expect(response.json().error.code).toBe("file_too_large");

    const detail = await app.inject({
      method: "GET",
      url: `/api/courses/${courseId}`,
    });
    expect(detail.json().documents).toHaveLength(0);
  });

  it("未知课程 / 非法参数返回可读错误", async () => {
    const { app } = await makeApp();
    const missing = await app.inject({ method: "GET", url: "/api/courses/nope" });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe("course_not_found");

    const invalid = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "" },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe("invalid_request");

    const search = await app.inject({
      method: "GET",
      url: "/api/search?courseId=nope&q=x",
    });
    expect(search.statusCode).toBe(404);
  });
});

describe("HTTP integration: 删除接口", () => {
  function countRows(db: Db, table: string): number {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
    return row.n;
  }

  async function expectMissing(target: string): Promise<void> {
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  }

  it("删除文档后文档、chunks、FTS 与磁盘文件都不再存在", async () => {
    const { app, db, dataDir } = await makeApp();
    const created = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "删除文档" },
    });
    const courseId = created.json().course.id as string;
    const notes = await readFile(join(FIXTURES, "machine-learning.md"));
    const document = await upload(app, courseId, "ml.md", notes, "text/markdown");
    await waitForStatus(app, document.id, "ready");

    const rawPath = join(dataDir, "courses", courseId, "raw", `${document.id}.md`);
    const extractedPath = join(
      dataDir,
      "courses",
      courseId,
      "extracted",
      `${document.id}.json`,
    );
    expect(countRows(db, "chunks")).toBeGreaterThan(0);
    expect(countRows(db, "chunks_fts")).toBeGreaterThan(0);
    await expect(stat(rawPath)).resolves.toBeTruthy();

    const removed = await app.inject({
      method: "DELETE",
      url: `/api/documents/${document.id}`,
    });
    expect(removed.statusCode).toBe(204);

    expect(countRows(db, "documents")).toBe(0);
    expect(countRows(db, "chunks")).toBe(0);
    expect(countRows(db, "chunks_fts")).toBe(0);
    await expectMissing(rawPath);
    await expectMissing(extractedPath);

    const missing = await app.inject({
      method: "GET",
      url: `/api/documents/${document.id}`,
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe("document_not_found");

    const search = await app.inject({
      method: "GET",
      url: `/api/search?courseId=${courseId}&q=${encodeURIComponent("正则化")}&mode=bm25`,
    });
    expect(search.statusCode).toBe(200);
    expect(search.json().hits).toHaveLength(0);

    const again = await app.inject({
      method: "DELETE",
      url: `/api/documents/${document.id}`,
    });
    expect(again.statusCode).toBe(404);
  }, 30_000);

  it("删除课程连带删除其文档、FTS 行与课程目录", async () => {
    const { app, db, dataDir } = await makeApp();
    const created = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "删除课程" },
    });
    const courseId = created.json().course.id as string;
    const notes = await readFile(join(FIXTURES, "machine-learning.md"));
    const document = await upload(app, courseId, "ml.md", notes, "text/markdown");
    await waitForStatus(app, document.id, "ready");

    const courseDir = join(dataDir, "courses", courseId);
    await expect(stat(courseDir)).resolves.toBeTruthy();

    const session = createSession(db, { courseId, title: "待删会话" });
    appendMessage(db, { sessionId: session.id, role: "user", content: "这条会被一起删掉" });
    expect(countRows(db, "sessions")).toBe(1);
    expect(countRows(db, "messages")).toBe(1);

    const removed = await app.inject({
      method: "DELETE",
      url: `/api/courses/${courseId}`,
    });
    expect(removed.statusCode).toBe(204);

    expect(countRows(db, "courses")).toBe(0);
    expect(countRows(db, "documents")).toBe(0);
    expect(countRows(db, "chunks")).toBe(0);
    expect(countRows(db, "chunks_fts")).toBe(0);
    expect(countRows(db, "sessions")).toBe(0);
    expect(countRows(db, "messages")).toBe(0);
    await expectMissing(courseDir);

    const missing = await app.inject({
      method: "GET",
      url: `/api/courses/${courseId}`,
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe("course_not_found");

    const again = await app.inject({
      method: "DELETE",
      url: `/api/courses/${courseId}`,
    });
    expect(again.statusCode).toBe(404);
  }, 30_000);
});

describe("HTTP integration: 会话与 SSE 回答", () => {
  function parseSse(body: string): { event: string; data: unknown }[] {
    return body
      .split("\n\n")
      .map((block) => block.trim())
      .filter((block) => block.startsWith("event:"))
      .map((block) => {
        const event = block.match(/^event: (.+)$/mu)?.[1] ?? "";
        const data = block.match(/^data: (.+)$/mu)?.[1] ?? "{}";
        return { event, data: JSON.parse(data) as unknown };
      });
  }

  it("流式返回引用、token 并持久化会话", async () => {
    let answerWithMarker = "";
    const engineFactory: ChatEngineFactory = async () => ({
      run: async () => ({
        text: answerWithMarker,
        sessionId: "fake-session",
      }),
      abort: () => undefined,
      dispose: async () => undefined,
    });

    const { app, db } = await makeApp(engineFactory);
    const created = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "RAG" },
    });
    const courseId = created.json().course.id as string;
    const notes = await readFile(join(FIXTURES, "machine-learning.md"));
    const document = await upload(app, courseId, "ml.md", notes, "text/markdown");
    const ready = await waitForStatus(app, document.id, "ready");
    const chunks = getVersionChunks(
      db,
      document.id,
      ready.activeVersion as number,
    );
    expect(chunks.length).toBeGreaterThan(0);
    const first = chunks[0]!;
    answerWithMarker = `梯度下降沿负梯度方向更新参数。[[cite:${first.id}|${first.text.slice(0, 20)}]]`;

    const response = await app.inject({
      method: "POST",
      url: "/api/chat/stream",
      payload: { courseId, message: "梯度下降如何更新参数？" },
    });
    expect(response.statusCode).toBe(200);
    const events = parseSse(response.body);
    const names = events.map((item) => item.event);
    expect(names).toContain("status");
    expect(names).toContain("sources");
    expect(names).toContain("citation");
    expect(names).toContain("token");
    expect(names).toContain("done");
    expect(response.body).not.toContain("[[cite:");

    const done = events.find((item) => item.event === "done")?.data as {
      sessionId: string;
      grounding: string;
    };
    expect(done.grounding).toBe("grounded");
    const citation = events.find((item) => item.event === "citation")?.data as {
      citation: { chunkId: string };
    };
    expect(citation.citation.chunkId).toBe(first.id);

    const sessions = await app.inject({
      method: "GET",
      url: `/api/sessions?courseId=${courseId}`,
    });
    expect(sessions.statusCode).toBe(200);
    expect(sessions.json().sessions).toHaveLength(1);

    const detail = await app.inject({
      method: "GET",
      url: `/api/sessions/${done.sessionId}`,
    });
    expect(detail.statusCode).toBe(200);
    const messages = detail.json().messages as {
      role: string;
      content: string;
      citations: unknown[] | null;
      grounding: string | null;
    }[];
    expect(messages).toHaveLength(2);
    expect(messages[0]?.role).toBe("user");
    expect(messages[1]?.role).toBe("assistant");
    expect(messages[1]?.citations).toHaveLength(1);
    expect(messages[1]?.grounding).toBe("grounded");
  }, 30_000);

  it("回答超时会中止引擎并返回可读错误", async () => {
    const engineFactory: ChatEngineFactory = async () => ({
      run: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("aborted", "AbortError")),
            { once: true },
          );
        }),
      abort: () => undefined,
      dispose: async () => undefined,
    });
    const { app } = await makeApp(engineFactory, 30);
    const created = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "超时" },
    });
    const courseId = created.json().course.id as string;

    const response = await app.inject({
      method: "POST",
      url: "/api/chat/stream",
      payload: { courseId, message: "会超时的问题" },
    });
    const events = parseSse(response.body);
    const failure = events.find((item) => item.event === "error")?.data as {
      message: string;
    };
    expect(failure.message).toContain("超时");
    expect(events.some((item) => item.event === "done")).toBe(false);
  }, 10_000);

  it("没有可验证引用时拒答并返回拒答文案", async () => {
    const engineFactory: ChatEngineFactory = async () => ({
      run: async () => ({
        text: "这是一个没有引用依据的通用回答。",
        sessionId: "fake-session",
      }),
      abort: () => undefined,
      dispose: async () => undefined,
    });
    const { app } = await makeApp(engineFactory);
    const created = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "拒答" },
    });
    const courseId = created.json().course.id as string;
    const notes = await readFile(join(FIXTURES, "machine-learning.md"));
    const document = await upload(app, courseId, "ml.md", notes, "text/markdown");
    await waitForStatus(app, document.id, "ready");

    const response = await app.inject({
      method: "POST",
      url: "/api/chat/stream",
      payload: { courseId, message: "第二讲讲了什么？", groundingPolicy: "strict" },
    });
    expect(response.statusCode).toBe(200);
    const events = parseSse(response.body);
    expect(events.some((item) => item.event === "citation")).toBe(false);
    const done = events.find((item) => item.event === "done")?.data as {
      grounding: string;
      answer: string;
      refused: boolean;
    };
    expect(done.grounding).toBe("insufficient");
    // D-7：strict 模式下真流式原文流出后，校验失败用 done.answer 下发拒答文案，由前端覆盖。
    expect(done.refused).toBe(true);
    expect(done.answer).toBe(REFUSAL_COPY);
    const streamed = events
      .filter((item) => item.event === "token")
      .map((item) => (item.data as { text: string }).text)
      .join("");
    expect(streamed).toContain("这是一个没有引用依据的通用回答。");

    // ADR-015：默认 allow-supplement 下不拒答，插入未找到声明并持久化段落标注 segments
    const supplementRes = await app.inject({
      method: "POST",
      url: "/api/chat/stream",
      payload: { courseId, message: "第二讲讲了什么？" },
    });
    expect(supplementRes.statusCode).toBe(200);
    const suppEvents = parseSse(supplementRes.body);
    const suppDone = suppEvents.find((item) => item.event === "done")?.data as {
      sessionId?: string;
      grounding: string;
      answer: string;
      refused: boolean;
      notFound?: boolean;
      segments?: { status: string }[];
    };
    expect(suppDone.refused).toBe(false);
    expect(suppDone.notFound).toBe(true);
    expect(suppDone.grounding).toBe("insufficient");
    expect(suppDone.answer).toContain("课件中未找到与该问题直接相关的内容");
    expect(suppDone.answer).toContain("这是一个没有引用依据的通用回答。");
    expect(suppDone.segments?.map((seg) => seg.status)).toEqual(["structural", "uncited"]);

    const sessionDetail = await app.inject({
      method: "GET",
      url: `/api/sessions/${suppDone.sessionId}`,
    });
    expect(sessionDetail.statusCode).toBe(200);
    const savedAssistant = (sessionDetail.json().messages as { role: string; segments?: { status: string }[] | null }[])
      .find((msg) => msg.role === "assistant");
    expect(savedAssistant?.segments?.map((seg) => seg.status)).toEqual(["structural", "uncited"]);
  }, 30_000);

  it("支持会话首条消息自动回填标题、PATCH 重命名与 DELETE 级联删除（I-17）", async () => {
    const { app, db } = await makeApp(async () => ({
      run: async ({ onTextDelta }) => {
        const reply = "你好！";
        onTextDelta?.(reply);
        return { text: reply, sessionId: "fake-s" };
      },
      abort: () => undefined,
      dispose: async () => undefined,
    }));

    const courseRes = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "会话管理课程" },
    });
    const courseId = courseRes.json().course.id as string;

    // 1. 先创建未传 title 的空会话（模拟前端首轮发消息前 POST /api/sessions）
    const createRes = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { courseId },
    });
    expect(createRes.statusCode).toBe(201);
    const sessionId = createRes.json().session.id as string;
    expect(createRes.json().session.title).toBeNull();

    // 2. 发送首条消息后，空标题自动回填为首条消息摘要
    const streamRes = await app.inject({
      method: "POST",
      url: "/api/chat/stream",
      payload: { sessionId, courseId, message: "你好" },
    });
    expect(streamRes.statusCode).toBe(200);

    const detailAfterChat = await app.inject({
      method: "GET",
      url: `/api/sessions/${sessionId}`,
    });
    expect(detailAfterChat.statusCode).toBe(200);
    expect(detailAfterChat.json().session.title).toBe("你好");
    expect(detailAfterChat.json().messages).toHaveLength(2);

    // 3. PATCH 重命名会话（含非法空白标题校验与 404）
    const badPatch = await app.inject({
      method: "PATCH",
      url: `/api/sessions/${sessionId}`,
      payload: { title: "   " },
    });
    expect(badPatch.statusCode).toBe(400);

    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/sessions/${sessionId}`,
      payload: { title: "第八节复习笔记" },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().session.title).toBe("第八节复习笔记");

    const missingPatch = await app.inject({
      method: "PATCH",
      url: "/api/sessions/session_missing",
      payload: { title: "新标题" },
    });
    expect(missingPatch.statusCode).toBe(404);

    // 4. DELETE 删除会话：级联清空 messages，重复删除返回 404
    const delRes = await app.inject({
      method: "DELETE",
      url: `/api/sessions/${sessionId}`,
    });
    expect(delRes.statusCode).toBe(204);

    const msgCount = db
      .prepare("SELECT COUNT(*) AS count FROM messages WHERE session_id = ?")
      .get(sessionId) as { count: number };
    expect(msgCount.count).toBe(0);

    const repeatDel = await app.inject({
      method: "DELETE",
      url: `/api/sessions/${sessionId}`,
    });
    expect(repeatDel.statusCode).toBe(404);
  });

  it("P0-26 边界查漏：空课程问答与搜索、损坏 PDF 上传失败、超长 query 不崩溃且不泄露敏感路径", async () => {
    const { app } = await makeApp(async () => ({
      run: async ({ onTextDelta }) => {
        const reply = "当前没有检索到课件片段，这是通用解释。";
        onTextDelta?.(reply);
        return { text: reply, sessionId: "fake-edge" };
      },
      abort: () => undefined,
      dispose: async () => undefined,
    }));

    const courseRes = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "边界测试空课程" },
    });
    expect(courseRes.statusCode).toBe(201);
    const courseId = courseRes.json().course.id as string;

    // 1. 空课程搜索：返回空命中而非 500
    const emptySearch = await app.inject({
      method: "GET",
      url: `/api/search?courseId=${encodeURIComponent(courseId)}&q=${encodeURIComponent("梯度下降")}`,
    });
    expect(emptySearch.statusCode).toBe(200);
    expect(emptySearch.json().hits).toEqual([]);

    // 2. 空课程问答：allow-supplement 返回未找到声明；strict 拒答
    const emptyChatSupp = await app.inject({
      method: "POST",
      url: "/api/chat/stream",
      payload: { courseId, message: "什么是梯度下降？" },
    });
    expect(emptyChatSupp.statusCode).toBe(200);
    const suppDone = parseSse(emptyChatSupp.body).find((e) => e.event === "done")?.data as {
      notFound?: boolean;
      refused: boolean;
      answer: string;
    };
    expect(suppDone.notFound).toBe(true);
    expect(suppDone.refused).toBe(false);
    expect(suppDone.answer).toContain("课件中未找到");

    const emptyChatStrict = await app.inject({
      method: "POST",
      url: "/api/chat/stream",
      payload: { courseId, message: "什么是梯度下降？", groundingPolicy: "strict" },
    });
    expect(emptyChatStrict.statusCode).toBe(200);
    const strictDone = parseSse(emptyChatStrict.body).find((e) => e.event === "done")?.data as {
      refused: boolean;
      grounding: string;
    };
    expect(strictDone.refused).toBe(true);
    expect(strictDone.grounding).toBe("insufficient");

    // 3. 超长 query（10,000 字符）：搜索与聊天均正常完成不崩溃
    const longQuery = "梯度下降与正则化分析".repeat(1000);
    const longSearch = await app.inject({
      method: "GET",
      url: `/api/search?courseId=${encodeURIComponent(courseId)}&q=${encodeURIComponent(longQuery.slice(0, 2000))}`,
    });
    expect(longSearch.statusCode).toBe(200);
    expect(longSearch.json().hits).toEqual([]);

    const longChat = await app.inject({
      method: "POST",
      url: "/api/chat/stream",
      payload: { courseId, message: longQuery },
    });
    expect(longChat.statusCode).toBe(200);
    const longDone = parseSse(longChat.body).find((e) => e.event === "done");
    expect(longDone).toBeDefined();

    // 4. 损坏 PDF 通过 HTTP 上传：状态落入 failed 并给出可读错误，且不泄露本机绝对路径
    const brokenPdf = Buffer.from("%PDF-1.4\nnot-a-valid-pdf-stream-%%%broken", "utf8");
    const brokenDoc = await upload(app, courseId, "broken.pdf", brokenPdf, "application/pdf");
    const failed = await waitForStatus(app, brokenDoc.id, "failed");
    expect(failed.status).toBe("failed");
    expect(typeof failed.error).toBe("string");
    expect((failed.error as string).length).toBeGreaterThan(0);
    expect(failed.error as string).not.toMatch(/[A-Za-z]:\\Users\\|\/Users\/|\/home\//u);
  }, 30_000);

  it("W1 摘要树按需构建 API：POST /summarize 幂等排队、完成后 GET /summaries 返回两层节点、空文档报 409（ADR-014）", async () => {
    const { db, dir } = createTempDatabase();
    const dataDir = join(dir, "data");
    let fastCalls = 0;
    const baseClients = createMockClients();
    const dynamicFastChat = {
      role: "chat" as const,
      model: "mock-fast",
      async chat(request: { messages: { role: string; content: string }[] }) {
        fastCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 35));
        const userText = request.messages.at(-1)?.content ?? "";
        const match = userText.match(/\[原文片段 \d+\] chunkId=([^\s｜]+)[^\n]*\n([^\n]+)/u);
        const chunkId = match?.[1] ?? "unknown";
        const snippet = (match?.[2] ?? "").trim().slice(0, 32);
        return {
          content: `- 核心要点总结。[[cite:${chunkId}|${snippet}]]`,
          usage: { promptTokens: 50, completionTokens: 15, totalTokens: 65 },
        };
      },
      async *chatStream() {
        yield { type: "done" as const };
      },
    };
    const app = buildApp({
      config: createTestConfig({ dataDir }),
      db,
      clients: { ...baseClients, fastChat: dynamicFastChat },
      jsonl: createNoopJsonlLogger(),
      startQueue: true,
    });
    await app.ready();
    apps.push({ app, db, dataDir });

    const created = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "W1 按需摘要" },
    });
    const courseId = created.json().course.id as string;

    // 1. 上传损坏 PDF 落入 failed（无 active_version chunks）→ POST /summarize 返回 409
    const broken = await upload(
      app,
      courseId,
      "bad.pdf",
      Buffer.from("%PDF-1.4\nbroken", "utf8"),
      "application/pdf",
    );
    await waitForStatus(app, broken.id, "failed");
    const notReadyRes = await app.inject({
      method: "POST",
      url: `/api/documents/${broken.id}/summarize`,
    });
    expect(notReadyRes.statusCode).toBe(409);
    expect(notReadyRes.json().error.code).toBe("document_not_ready");

    // 2. 上传正常 Markdown 文档等待 ready；默认 summaryStatus = "none" 且不自动调 LLM
    const notes = await readFile(join(FIXTURES, "machine-learning.md"));
    const doc = await upload(app, courseId, "ml.md", notes, "text/markdown");
    await waitForStatus(app, doc.id, "ready");
    expect(fastCalls).toBe(0);

    const beforeRes = await app.inject({
      method: "GET",
      url: `/api/documents/${doc.id}/summaries`,
    });
    expect(beforeRes.statusCode).toBe(200);
    expect(beforeRes.json()).toMatchObject({
      documentId: doc.id,
      activeVersion: 1,
      summaryStatus: "none",
      summaryError: null,
      documentOverview: null,
      sections: [],
    });

    // 3. POST /summarize 触发后台构建（202），紧接着重复 POST 保持幂等（queued: false）
    const firstTrigger = await app.inject({
      method: "POST",
      url: `/api/documents/${doc.id}/summarize`,
    });
    expect(firstTrigger.statusCode).toBe(202);
    expect(firstTrigger.json()).toMatchObject({
      documentId: doc.id,
      activeVersion: 1,
      summaryStatus: "queued",
      queued: true,
    });

    const dupTrigger = await app.inject({
      method: "POST",
      url: `/api/documents/${doc.id}/summarize`,
    });
    expect(dupTrigger.statusCode).toBe(202);
    expect(dupTrigger.json().queued).toBe(false);
    expect(["queued", "building"]).toContain(dupTrigger.json().summaryStatus);

    // 4. 轮询等待 summaryStatus 变为 ready，GET /summaries 返回整章概览与节要点
    const deadline = Date.now() + 10_000;
    let finalSummary: Record<string, unknown> = {};
    while (Date.now() < deadline) {
      const poll = await app.inject({
        method: "GET",
        url: `/api/documents/${doc.id}/summaries`,
      });
      expect(poll.statusCode).toBe(200);
      finalSummary = poll.json() as Record<string, unknown>;
      if (finalSummary.summaryStatus === "ready" || finalSummary.summaryStatus === "failed") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    expect(finalSummary.summaryStatus).toBe("ready");
    expect(finalSummary.documentOverview).not.toBeNull();
    expect((finalSummary.sections as unknown[]).length).toBeGreaterThan(0);
    expect(fastCalls).toBeGreaterThanOrEqual(2);
  }, 30_000);

  it("课堂实录三态 multipart 上传（兼容字段在文件前后）、对齐检索与引用校验（P1-2.2 / ADR-021）", async () => {
    const { app, db } = await makeApp();
    const courseRes = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "双源对齐测试课" },
    });
    const courseId = courseRes.json().course.id as string;

    // 1. 先上传并摄入主 PDF（fixtures/lecture.pdf）
    const pdfBytes = await readFile(join(FIXTURES, "lecture.pdf"));
    const pdfDoc = await upload(app, courseId, "lecture.pdf", pdfBytes, "application/pdf");
    await waitForStatus(app, pdfDoc.id, "ready");

    // 辅助构造带文本字段的 multipart（支持字段在文件前或文件后）
    const buildMultipartWithFields = (opts: {
      filename: string;
      data: Buffer;
      contentType: string;
      fieldsBefore?: Record<string, string>;
      fieldsAfter?: Record<string, string>;
    }) => {
      const boundary = `----study-agent-tr-${Math.random().toString(16).slice(2)}`;
      const parts: Buffer[] = [];
      const pushField = (name: string, value: string) => {
        parts.push(
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
            "utf8",
          ),
        );
      };
      for (const [k, v] of Object.entries(opts.fieldsBefore ?? {})) pushField(k, v);
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${opts.filename}"\r\nContent-Type: ${opts.contentType}\r\n\r\n`,
          "utf8",
        ),
      );
      parts.push(opts.data);
      parts.push(Buffer.from("\r\n", "utf8"));
      for (const [k, v] of Object.entries(opts.fieldsAfter ?? {})) pushField(k, v);
      parts.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
      return {
        payload: Buffer.concat(parts),
        headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      };
    };

    // 2. 字段放在文件之后上传关联课堂实录
    const transcriptText = [
      "[00:05] 大家先签到，今天考勤严格。",
      "[00:45] 这里重点解释 gradient descent updates parameters along the negative gradient 和 learning rate。",
      "[01:30] 接下来强调 L2 regularization adds a penalty term to reduce overfitting。",
    ].join("\n");
    const linkedBody = buildMultipartWithFields({
      filename: "lecture-transcript.txt",
      data: Buffer.from(transcriptText, "utf8"),
      contentType: "text/plain",
      fieldsAfter: {
        kind: "transcript",
        linkedDocumentId: pdfDoc.id,
        title: "第一讲课堂实录",
      },
    });
    const linkedRes = await app.inject({
      method: "POST",
      url: `/api/courses/${courseId}/documents`,
      headers: linkedBody.headers,
      payload: linkedBody.payload,
    });
    expect(linkedRes.statusCode).toBe(201);
    const linkedDoc = linkedRes.json().document as {
      id: string;
      kind: string;
      title: string;
      linkedDocumentId: string | null;
    };
    expect(linkedDoc.kind).toBe("transcript");
    expect(linkedDoc.title).toBe("第一讲课堂实录");
    expect(linkedDoc.linkedDocumentId).toBe(pdfDoc.id);
    await waitForStatus(app, linkedDoc.id, "ready");

    const alignedChunks = getVersionChunks(db, linkedDoc.id, 1);
    expect(alignedChunks.some((c) => c.alignedDocumentId === pdfDoc.id)).toBe(true);

    // 检索能命中课堂实录并携带双源元数据
    const searchRes = await app.inject({
      method: "GET",
      url: `/api/search?courseId=${encodeURIComponent(courseId)}&q=${encodeURIComponent("negative gradient")}&mode=bm25`,
    });
    expect(searchRes.statusCode).toBe(200);
    const hits = searchRes.json().hits as {
      documentId: string;
      sourceKind?: string;
      alignedDocumentId?: string;
      alignedDocumentTitle?: string;
    }[];
    const trHit = hits.find((h) => h.documentId === linkedDoc.id);
    expect(trHit).toMatchObject({
      sourceKind: "transcript",
      alignedDocumentId: pdfDoc.id,
      alignedDocumentTitle: "lecture",
    });

    // 3. 字段放在文件之前上传独立转录稿（不关联 PDF）
    const soloBody = buildMultipartWithFields({
      filename: "guest-talk.md",
      data: Buffer.from("特邀讲座分享分布式事务两阶段提交协议。", "utf8"),
      contentType: "text/markdown",
      fieldsBefore: { kind: "transcript" },
    });
    const soloRes = await app.inject({
      method: "POST",
      url: `/api/courses/${courseId}/documents`,
      headers: soloBody.headers,
      payload: soloBody.payload,
    });
    expect(soloRes.statusCode).toBe(201);
    const soloDoc = soloRes.json().document as { id: string; linkedDocumentId: string | null };
    expect(soloDoc.linkedDocumentId).toBeNull();
    await waitForStatus(app, soloDoc.id, "ready");

    // 4. linkedDocumentId 指向非 PDF 文档时返回 400
    const badLinkBody = buildMultipartWithFields({
      filename: "bad.txt",
      data: Buffer.from("非法关联测试", "utf8"),
      contentType: "text/plain",
      fieldsBefore: { kind: "transcript", linkedDocumentId: soloDoc.id },
    });
    const badLinkRes = await app.inject({
      method: "POST",
      url: `/api/courses/${courseId}/documents`,
      headers: badLinkBody.headers,
      payload: badLinkBody.payload,
    });
    expect(badLinkRes.statusCode).toBe(400);
  }, 30_000);

  it("POST /api/documents/:id/reindex 支持可选 { visionPages }：未配视觉报 400，配置后持久化生效并可检索（P1-2.3 / ADR-021）", async () => {
    // 1. 未配置 vision 时传非空 visionPages 返回 400 vision_not_configured
    const noVision = await makeApp();
    const c1 = (
      await noVision.app.inject({
        method: "POST",
        url: "/api/courses",
        payload: { name: "无视觉课程" },
      })
    ).json().course.id as string;
    const pdfBytes = await readFile(join(FIXTURES, "lecture.pdf"));
    const d1 = await upload(noVision.app, c1, "lecture.pdf", pdfBytes, "application/pdf");
    await waitForStatus(noVision.app, d1.id, "ready");

    const rejected = await noVision.app.inject({
      method: "POST",
      url: `/api/documents/${d1.id}/reindex`,
      payload: { visionPages: [1] },
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error.code).toBe("vision_not_configured");

    // 空 body 调用保持完全兼容
    const compatReindex = await noVision.app.inject({
      method: "POST",
      url: `/api/documents/${d1.id}/reindex`,
    });
    expect(compatReindex.statusCode).toBe(202);
    await waitForStatus(noVision.app, d1.id, "ready");

    // 2. 配置 MockVisionClient 后传 { visionPages: [1] } 持久化生效，重建索引后视觉说明可被 BM25 命中
    const { db, dir } = createTempDatabase();
    const dataDir = join(dir, "data");
    const appWithVision = buildApp({
      config: createTestConfig({ dataDir }),
      db,
      clients: createMockClients({
        visionAnswer: "[图表语义说明]\nResNet 残差跳跃连接有效缓解深层网络梯度消失。",
      }),
      jsonl: createNoopJsonlLogger(),
      startQueue: true,
    });
    await appWithVision.ready();
    apps.push({ app: appWithVision, db, dataDir });

    const c2 = (
      await appWithVision.inject({
        method: "POST",
        url: "/api/courses",
        payload: { name: "视觉增强课程" },
      })
    ).json().course.id as string;
    const d2 = await upload(appWithVision, c2, "lecture.pdf", pdfBytes, "application/pdf");
    await waitForStatus(appWithVision, d2.id, "ready");

    const reindexRes = await appWithVision.inject({
      method: "POST",
      url: `/api/documents/${d2.id}/reindex`,
      payload: { visionPages: [1] },
    });
    expect(reindexRes.statusCode).toBe(202);
    expect(reindexRes.json().document.visionPages).toEqual([1]);

    const readyDoc = await waitForStatus(appWithVision, d2.id, "ready");
    expect(readyDoc.visionPages).toEqual([1]);

    const searchRes = await appWithVision.inject({
      method: "GET",
      url: `/api/search?courseId=${encodeURIComponent(c2)}&q=${encodeURIComponent("残差跳跃连接")}&mode=bm25`,
    });
    expect(searchRes.statusCode).toBe(200);
    const hits = searchRes.json().hits as { documentId: string; text: string }[];
    expect(hits.some((h) => h.documentId === d2.id && h.text.includes("残差跳跃连接"))).toBe(true);
  }, 30_000);

  it("POST /api/questions/parse（JSON/PDF/截图 OCR/异常边界）与 GET /api/questions/:id 全闭环（P1-2.4 / ADR-021）", async () => {
    const buildQuestionMultipart = (opts: {
      courseId: string;
      filename: string;
      data: Buffer;
      contentType: string;
      courseIdAfterFile?: boolean;
    }) => {
      const boundary = `----study-agent-q-${Math.random().toString(16).slice(2)}`;
      const coursePart = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="courseId"\r\n\r\n${opts.courseId}\r\n`,
        "utf8",
      );
      const fileHead = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${opts.filename}"\r\nContent-Type: ${opts.contentType}\r\n\r\n`,
        "utf8",
      );
      const fileFoot = Buffer.from("\r\n", "utf8");
      const end = Buffer.from(`--${boundary}--\r\n`, "utf8");
      const chunks = opts.courseIdAfterFile
        ? [fileHead, opts.data, fileFoot, coursePart, end]
        : [coursePart, fileHead, opts.data, fileFoot, end];
      return {
        payload: Buffer.concat(chunks),
        headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      };
    };

    const validPng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);

    // 1. 未配置 vision 的实例：JSON 文本、PDF 正常，图片题明确返回 400 vision_not_configured
    const noVision = await makeApp();
    const course1 = (
      await noVision.app.inject({
        method: "POST",
        url: "/api/courses",
        payload: { name: "题目解析无视觉课" },
      })
    ).json().course.id as string;

    const textRes = await noVision.app.inject({
      method: "POST",
      url: "/api/questions/parse",
      payload: { courseId: course1, text: "  已知 f(x) = x^2，求极小值点。  " },
    });
    expect(textRes.statusCode).toBe(201);
    const textQ = textRes.json().question as {
      id: string;
      sourceKind: string;
      parsedText: string;
    };
    expect(textQ.sourceKind).toBe("text");
    expect(textQ.parsedText).toBe("已知 f(x) = x^2，求极小值点。");

    const getRes = await noVision.app.inject({
      method: "GET",
      url: `/api/questions/${textQ.id}`,
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().question.id).toBe(textQ.id);

    const missingGet = await noVision.app.inject({
      method: "GET",
      url: "/api/questions/q_missing",
    });
    expect(missingGet.statusCode).toBe(404);

    // PDF 题目（courseId 放在 file 之后同样兼容）
    const pdfBytes = await readFile(join(FIXTURES, "lecture.pdf"));
    const pdfMp = buildQuestionMultipart({
      courseId: course1,
      filename: "hw1.pdf",
      data: pdfBytes,
      contentType: "application/pdf",
      courseIdAfterFile: true,
    });
    const pdfQRes = await noVision.app.inject({
      method: "POST",
      url: "/api/questions/parse",
      headers: pdfMp.headers,
      payload: pdfMp.payload,
    });
    expect(pdfQRes.statusCode).toBe(201);
    expect(pdfQRes.json().question).toMatchObject({
      sourceKind: "pdf",
      status: "ready",
      metadata: { filename: "hw1.pdf", mimeType: "application/pdf", pageCount: 3 },
    });
    expect(pdfQRes.json().question.parsedText).toContain("Gradient descent");

    // 未配置 vision 传图 → 400 vision_not_configured
    const noVisionImgMp = buildQuestionMultipart({
      courseId: course1,
      filename: "exam.png",
      data: validPng,
      contentType: "image/png",
    });
    const noVisionImgRes = await noVision.app.inject({
      method: "POST",
      url: "/api/questions/parse",
      headers: noVisionImgMp.headers,
      payload: noVisionImgMp.payload,
    });
    expect(noVisionImgRes.statusCode).toBe(400);
    expect(noVisionImgRes.json().error.code).toBe("vision_not_configured");

    // 2. 配置 MockVisionClient 的实例：合法 PNG 成功转写、假 PNG 坏魔数报 400、超 10 MB 报 413
    const { db, dir } = createTempDatabase();
    const dataDir = join(dir, "data");
    const recordedLogs: Record<string, unknown>[] = [];
    const appWithVision = buildApp({
      config: createTestConfig({ dataDir }),
      db,
      clients: createMockClients({
        visionAnswer: "1. 已知 $f(x) = x^2 + 2x$，求驻点与最小值。",
      }),
      engineFactory: async () => ({
        run: async (input) => {
          const text = "### 题目条件\n已知二次函数。\n\n### 课件依据核对\n课件中未找到直接依据。\n\n### 分步解答\n求导得 $2x+2=0$，驻点 $x=-1$。";
          input.onTextDelta?.(text);
          return { text, sessionId: "s_q" };
        },
        abort: () => undefined,
        dispose: async () => undefined,
      }),
      jsonl: {
        write: (channel, record) => {
          if (channel === "answer") recordedLogs.push(record);
        },
      },
      startQueue: true,
    });
    await appWithVision.ready();
    apps.push({ app: appWithVision, db, dataDir });

    const course2 = (
      await appWithVision.inject({
        method: "POST",
        url: "/api/courses",
        payload: { name: "题目解析视觉课" },
      })
    ).json().course.id as string;

    // 合法 PNG 截图
    const imgMp = buildQuestionMultipart({
      courseId: course2,
      filename: "exam-q1.png",
      data: validPng,
      contentType: "image/png",
    });
    const imgRes = await appWithVision.inject({
      method: "POST",
      url: "/api/questions/parse",
      headers: imgMp.headers,
      payload: imgMp.payload,
    });
    expect(imgRes.statusCode).toBe(201);
    const imgQ = imgRes.json().question as {
      id: string;
      sourceKind: string;
      parsedText: string;
      metadata: { visionModel?: string };
    };
    expect(imgQ.sourceKind).toBe("image");
    expect(imgQ.parsedText).toContain("求驻点与最小值");
    expect(imgQ.metadata.visionModel).toBe("mock-vision");

    // 伪造扩展名坏魔数 → 400 invalid_image_file
    const badMagicMp = buildQuestionMultipart({
      courseId: course2,
      filename: "fake.png",
      data: Buffer.from("this is plain text pretending to be png", "utf8"),
      contentType: "image/png",
    });
    const badMagicRes = await appWithVision.inject({
      method: "POST",
      url: "/api/questions/parse",
      headers: badMagicMp.headers,
      payload: badMagicMp.payload,
    });
    expect(badMagicRes.statusCode).toBe(400);
    expect(badMagicRes.json().error.code).toBe("invalid_image_file");

    // 超过 10 MB 的图片 → 413 file_too_large
    const oversizedPng = Buffer.alloc(10 * 1024 * 1024 + 64, 0);
    validPng.copy(oversizedPng, 0);
    const hugeMp = buildQuestionMultipart({
      courseId: course2,
      filename: "huge.png",
      data: oversizedPng,
      contentType: "image/png",
    });
    const hugeRes = await appWithVision.inject({
      method: "POST",
      url: "/api/questions/parse",
      headers: hugeMp.headers,
      payload: hugeMp.payload,
    });
    expect(hugeRes.statusCode).toBe(413);
    expect(hugeRes.json().error.code).toBe("file_too_large");

    // POST /api/chat/stream 携带合法 questionId 可留痕至 answer.jsonl
    const chatRes = await appWithVision.inject({
      method: "POST",
      url: "/api/chat/stream",
      payload: {
        courseId: course2,
        message: imgQ.parsedText,
        mode: "solve",
        questionId: imgQ.id,
      },
    });
    expect(chatRes.statusCode).toBe(200);
    expect(recordedLogs.some((entry) => entry.questionId === imgQ.id)).toBe(true);
  }, 30_000);

  it("ADR-031 / I-49：POST /api/questions/parse 支持 PDF 页码范围并拦截越界/超限参数", async () => {
    const { app } = await makeApp();
    const courseId = (
      await app.inject({
        method: "POST",
        url: "/api/courses",
        payload: { name: "试卷范围测试课" },
      })
    ).json().course.id as string;
    const pdfBytes = await readFile(new URL("../../../../fixtures/lecture.pdf", import.meta.url));

    const buildRangeMp = (fields: Record<string, string>) => {
      const boundary = "----StudyAgentRangeBoundary";
      const chunks: Buffer[] = [];
      for (const [k, v] of Object.entries({ courseId, ...fields })) {
        chunks.push(
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
            "utf8",
          ),
        );
      }
      chunks.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="lecture.pdf"\r\nContent-Type: application/pdf\r\n\r\n`,
          "utf8",
        ),
        pdfBytes,
        Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"),
      );
      return {
        headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
        payload: Buffer.concat(chunks),
      };
    };

    // 正常指定 2–3 页
    const okMp = buildRangeMp({ startPage: "2", endPage: "3" });
    const okRes = await app.inject({
      method: "POST",
      url: "/api/questions/parse",
      headers: okMp.headers,
      payload: okMp.payload,
    });
    expect(okRes.statusCode).toBe(201);
    const okQ = okRes.json().question as {
      parsedText: string;
      metadata: { pageStart?: number; pageEnd?: number; pageCount?: number };
    };
    expect(okQ.metadata.pageStart).toBe(2);
    expect(okQ.metadata.pageEnd).toBe(3);
    expect(okQ.metadata.pageCount).toBe(3);
    expect(okQ.parsedText).toContain("Gradient descent");

    // 结束页小于起始页 → 400 invalid_page_range
    const badOrderMp = buildRangeMp({ startPage: "3", endPage: "1" });
    const badOrderRes = await app.inject({
      method: "POST",
      url: "/api/questions/parse",
      headers: badOrderMp.headers,
      payload: badOrderMp.payload,
    });
    expect(badOrderRes.statusCode).toBe(400);
    expect(badOrderRes.json().error.code).toBe("invalid_page_range");

    // 跨度超过 5 页 → 400 page_range_too_large
    const tooLargeMp = buildRangeMp({ startPage: "1", endPage: "8" });
    const tooLargeRes = await app.inject({
      method: "POST",
      url: "/api/questions/parse",
      headers: tooLargeMp.headers,
      payload: tooLargeMp.payload,
    });
    expect(tooLargeRes.statusCode).toBe(400);
    expect(tooLargeRes.json().error.code).toBe("page_range_too_large");

    // 起始页超出总页数 → 400 page_out_of_range
    const outMp = buildRangeMp({ startPage: "9", endPage: "10" });
    const outRes = await app.inject({
      method: "POST",
      url: "/api/questions/parse",
      headers: outMp.headers,
      payload: outMp.payload,
    });
    expect(outRes.statusCode).toBe(400);
    expect(outRes.json().error.code).toBe("page_out_of_range");
  }, 30_000);

  it("P1-3.2：POST /api/courses 仅接受 domain='course' 并拒绝 'interview'（ADR-032），coach 隐藏/揭晓 SSE 隔离与 GET /api/sessions/:id/coach 全闭环", async () => {
    let callCount = 0;
    const { app } = await makeApp(async () => ({
      run: async ({ userMessage, onTextDelta }) => {
        callCount += 1;
        if (callCount === 1) {
          expect(userMessage).toContain("<<<HIDDEN_GROUNDING_BEGIN>>>");
          return {
            text: "先想想，InnoDB 在并发快照读时依靠什么结构判断某行版本是否可见？",
            sessionId: "pi_coach_int_1",
          };
        }
        expect(userMessage).toContain("<<<COURSE_CONTEXT_BEGIN>>>");
        const chunkMatch = userMessage.match(/chunkId=([^\s｜]+)/u);
        const chunkId = chunkMatch?.[1] ?? "chunk_missing";
        const reply = `复盘解析：MVCC 依赖 ReadView 与 undo log 版本链。[[cite:${chunkId}|ReadView 与 undo log 版本链]]`;
        onTextDelta?.(reply);
        return { text: reply, sessionId: "pi_coach_int_2" };
      },
      abort: () => undefined,
      dispose: async () => undefined,
    }));

    // 1. 显式传 domain='interview' 必须返回 400（ADR-032）
    const rejectedCourseRes = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "旧分类", domain: "interview" },
    });
    expect(rejectedCourseRes.statusCode).toBe(400);

    // 2. 新建纯学习 course 课程
    const createCourseRes = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "数据库系统", description: "MySQL / 事务", domain: "course" },
    });
    expect(createCourseRes.statusCode).toBe(201);
    const course = createCourseRes.json().course as { id: string; domain: string };
    expect(course.domain).toBe("course");

    // 2. 上传一篇 Markdown 笔记并等待 ready
    const doc = await upload(
      app,
      course.id,
      "mvcc.md",
      Buffer.from("# MVCC 原理\n\nInnoDB 的 MVCC 通过 ReadView 与 undo log 版本链实现非锁定快照读。", "utf8"),
      "text/markdown",
    );
    await waitForStatus(app, doc.id, "ready");

    // 3. 新建会话：尚无教练记录时 GET /api/sessions/:id/coach 返回 null
    const sessionRes = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { courseId: course.id, title: "MVCC 教练抽查" },
    });
    expect(sessionRes.statusCode).toBe(201);
    const sessionId = (sessionRes.json().session as { id: string }).id;

    const emptyCoachRes = await app.inject({
      method: "GET",
      url: `/api/sessions/${sessionId}/coach`,
    });
    expect(emptyCoachRes.statusCode).toBe(200);
    expect(emptyCoachRes.json()).toEqual({ coachState: null });

    const missingCoachRes = await app.inject({
      method: "GET",
      url: "/api/sessions/session_not_exists/coach",
    });
    expect(missingCoachRes.statusCode).toBe(404);

    // 4. 第 1 轮 coach 提问（隐藏引导阶段：不下发 sources，下发 coach_state）
    const hiddenRes = await app.inject({
      method: "POST",
      url: "/api/chat/stream",
      payload: {
        sessionId,
        courseId: course.id,
        message: "请考我 MVCC 原理",
        mode: "coach",
      },
    });
    expect(hiddenRes.statusCode).toBe(200);
    const hiddenEvents = parseSse(hiddenRes.body);
    expect(hiddenEvents.some((e) => e.event === "sources")).toBe(false);
    expect(hiddenEvents.some((e) => e.event === "coach_state")).toBe(true);
    const coachAfterTurn1 = await app.inject({
      method: "GET",
      url: `/api/sessions/${sessionId}/coach`,
    });
    expect(coachAfterTurn1.statusCode).toBe(200);
    expect(coachAfterTurn1.json().coachState).toMatchObject({
      sessionId,
      courseId: course.id,
      stage: "diagnose",
      usedEscapeHatch: false,
      lastOutcome: null,
    });

    // 5. 第 2 轮显式逃生阀 reveal → 下发 sources + 校验通过的 citation，并更新 coach_states
    const revealRes = await app.inject({
      method: "POST",
      url: "/api/chat/stream",
      payload: {
        sessionId,
        courseId: course.id,
        message: "直接看解析",
        mode: "coach",
        coachAction: "reveal",
      },
    });
    expect(revealRes.statusCode).toBe(200);
    const revealEvents = parseSse(revealRes.body);
    expect(revealEvents.some((e) => e.event === "sources")).toBe(true);
    expect(revealEvents.some((e) => e.event === "citation")).toBe(true);

    const coachAfterReveal = await app.inject({
      method: "GET",
      url: `/api/sessions/${sessionId}/coach`,
    });
    expect(coachAfterReveal.statusCode).toBe(200);
    expect(coachAfterReveal.json().coachState).toMatchObject({
      sessionId,
      stage: "revealed",
      usedEscapeHatch: true,
      lastOutcome: "revealed",
    });
  }, 20_000);

  it("P1-3.3：/api/notes/* 全端点闭环（读写、快照可逆回滚、提案应用与 409 proposal_stale、幂等同步与增量 reindex）", async () => {
    const { app, db, dataDir } = await makeApp();

    // 1. 列出挂载点（严禁泄露本机绝对路径）
    const mountsRes = await app.inject({ method: "GET", url: "/api/notes/mounts" });
    expect(mountsRes.statusCode).toBe(200);
    expect(mountsRes.json().mounts).toEqual([
      { id: "default", label: "默认笔记", readOnly: false },
    ]);
    expect(mountsRes.body).not.toContain(dataDir);

    // 2. 新建并保存笔记
    const put1 = await app.inject({
      method: "PUT",
      url: "/api/notes/file",
      payload: {
        mountId: "default",
        path: "mysql/mvcc.md",
        content: "# MVCC 原理\n\nInnoDB 通过 ReadView 与 undo log 实现快照读。",
      },
    });
    expect(put1.statusCode).toBe(200);
    const file1 = put1.json() as { contentHash: string; snapshotId: string | null };
    expect(file1.snapshotId).toBeNull();

    // 3. 查询文件树与读取单篇笔记
    const treeRes = await app.inject({ method: "GET", url: "/api/notes/tree?mountId=default" });
    expect(treeRes.statusCode).toBe(200);
    expect(treeRes.json().nodes[0]?.relativePath).toBe("mysql");

    const getRes = await app.inject({
      method: "GET",
      url: "/api/notes/file?mountId=default&path=mysql/mvcc.md",
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().contentHash).toBe(file1.contentHash);

    // 4. 提案正常应用并自动留快照；并发修改后再应用另一个提案返回 409 proposal_stale
    const propOk = createNoteProposal(db, {
      mountId: "default",
      relativePath: "mysql/mvcc.md",
      baseHash: file1.contentHash,
      proposedContent: "# MVCC 原理\n\nInnoDB 通过 ReadView 与 undo log 实现快照读。\n补充：RC 每次查询生成新 ReadView。",
      diffText: "--- a/mysql/mvcc.md\n+++ b/mysql/mvcc.md\n+补充：RC 每次查询生成新 ReadView。",
      summary: "补充 RC 隔离级别行为",
    });
    const propStale = createNoteProposal(db, {
      mountId: "default",
      relativePath: "mysql/mvcc.md",
      baseHash: file1.contentHash,
      proposedContent: "# MVCC 原理\n\n冲突提案内容",
      diffText: "--- a/mysql/mvcc.md\n+++ b/mysql/mvcc.md\n+冲突提案内容",
    });
    const propReject = createNoteProposal(db, {
      mountId: "default",
      relativePath: "mysql/mvcc.md",
      baseHash: file1.contentHash,
      proposedContent: "# MVCC 原理\n\n被拒绝的内容",
      diffText: "--- a/mysql/mvcc.md\n+++ b/mysql/mvcc.md\n+被拒绝的内容",
    });

    const listPending = await app.inject({
      method: "GET",
      url: "/api/notes/proposals?status=pending",
    });
    expect(listPending.statusCode).toBe(200);
    expect(listPending.json().proposals).toHaveLength(3);

    const applyOkRes = await app.inject({
      method: "POST",
      url: `/api/notes/proposals/${propOk.id}/apply`,
    });
    expect(applyOkRes.statusCode).toBe(200);
    expect(applyOkRes.json().proposal.status).toBe("applied");
    const preApplySnapshotId = applyOkRes.json().proposal.snapshotId as string;
    expect(preApplySnapshotId).toBeTruthy();

    // 期间文件已被 propOk 修改 → propStale 返回 409 proposal_stale
    const applyStaleRes = await app.inject({
      method: "POST",
      url: `/api/notes/proposals/${propStale.id}/apply`,
    });
    expect(applyStaleRes.statusCode).toBe(409);
    expect(applyStaleRes.json().error.code).toBe("proposal_stale");

    // 拒绝提案
    const rejectRes = await app.inject({
      method: "POST",
      url: `/api/notes/proposals/${propReject.id}/reject`,
    });
    expect(rejectRes.statusCode).toBe(200);
    expect(rejectRes.json().proposal.status).toBe("rejected");

    // 5. 快照列表与可逆回滚
    const snapsRes = await app.inject({
      method: "GET",
      url: "/api/notes/snapshots?mountId=default&path=mysql/mvcc.md",
    });
    expect(snapsRes.statusCode).toBe(200);
    expect(snapsRes.json().snapshots).toHaveLength(1);
    expect(snapsRes.body).not.toContain(dataDir);

    const rollbackRes = await app.inject({
      method: "POST",
      url: `/api/notes/snapshots/${preApplySnapshotId}/rollback`,
    });
    expect(rollbackRes.statusCode).toBe(200);
    expect(rollbackRes.json().file.content).not.toContain("RC 每次查询");
    expect(rollbackRes.json().backupSnapshotId).toBeTruthy();

    // 6. POST /api/notes/sync 幂等同步与内容变更后增量 reindex（不产生重复文档）
    const courseRes = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "数据库笔记库", domain: "course" },
    });
    const courseId = (courseRes.json().course as { id: string }).id;

    const sync1 = await app.inject({
      method: "POST",
      url: "/api/notes/sync",
      payload: { courseId, mountId: "default" },
    });
    expect(sync1.statusCode).toBe(200);
    expect(sync1.json()).toMatchObject({ created: 1, reindexed: 0, unchanged: 0 });
    const syncedDocId = (sync1.json().documentIds as string[])[0]!;
    await waitForStatus(app, syncedDocId, "ready");

    // 二次无修改 → unchanged: 1
    const sync2 = await app.inject({
      method: "POST",
      url: "/api/notes/sync",
      payload: { courseId, mountId: "default" },
    });
    expect(sync2.statusCode).toBe(200);
    expect(sync2.json()).toMatchObject({
      created: 0,
      reindexed: 0,
      unchanged: 1,
      documentIds: [syncedDocId],
    });

    // 修改内容后再次同步 → reindexed: 1 且课程下文档总数仍为 1
    await app.inject({
      method: "PUT",
      url: "/api/notes/file",
      payload: {
        mountId: "default",
        path: "mysql/mvcc.md",
        content: "# MVCC 原理\n\n二次更新内容：可重复读复用首次 ReadView。",
      },
    });
    const sync3 = await app.inject({
      method: "POST",
      url: "/api/notes/sync",
      payload: { courseId, mountId: "default" },
    });
    expect(sync3.statusCode).toBe(200);
    expect(sync3.json()).toMatchObject({
      created: 0,
      reindexed: 1,
      unchanged: 0,
      documentIds: [syncedDocId],
    });
    await waitForStatus(app, syncedDocId, "ready");

    const courseDetail = await app.inject({ method: "GET", url: `/api/courses/${courseId}` });
    expect(courseDetail.statusCode).toBe(200);
    const docs = courseDetail.json().documents as Array<{ id: string; activeVersion: number }>;
    expect(docs).toHaveLength(1);
    expect(docs[0]?.id).toBe(syncedDocId);
    expect(docs[0]?.activeVersion).toBe(2);
  }, 20_000);
});

describe("HTTP integration: 原子概念、四级证据自评与每日复习队列（P1-4.2）", () => {
  it("覆盖全部 7 个概念/复习接口：手动创建、抽取、自评防虚增、事件血缘、队列排序、删除与 404/400", async () => {
    const { app } = await makeApp();

    // 0. 不存在课程 / 概念严格返回 404
    const missingList = await app.inject({ method: "GET", url: "/api/courses/crs_none/concepts" });
    expect(missingList.statusCode).toBe(404);
    expect(missingList.json().error.code).toBe("course_not_found");

    const missingDue = await app.inject({
      method: "GET",
      url: "/api/courses/crs_none/reviews/due",
    });
    expect(missingDue.statusCode).toBe(404);

    const missingEvents = await app.inject({
      method: "GET",
      url: "/api/concepts/con_none/events",
    });
    expect(missingEvents.statusCode).toBe(404);
    expect(missingEvents.json().error.code).toBe("concept_not_found");

    const missingDelete = await app.inject({
      method: "DELETE",
      url: "/api/concepts/con_none",
    });
    expect(missingDelete.statusCode).toBe(404);

    // 1. 创建课程并上传一份带多节标题的 Markdown 笔记，等待 ready
    const courseRes = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "计算机网络", domain: "course" },
    });
    expect(courseRes.statusCode).toBe(201);
    const courseId = (courseRes.json().course as { id: string }).id;

    const mdContent = [
      "# 传输层高频考点",
      "",
      "## TCP 三次握手",
      "客户端发送 SYN，服务端回 SYN-ACK，客户端再发 ACK 完成双端序列号同步。",
      "",
      "## TCP 拥塞控制",
      "包括慢启动、拥塞避免、快重传和快恢复四个阶段。",
    ].join("\n");
    const uploaded = await upload(
      app,
      courseId,
      "tcp.md",
      Buffer.from(mdContent, "utf8"),
      "text/markdown",
    );
    await waitForStatus(app, uploaded.id, "ready");

    // 2. POST /api/courses/:id/concepts/extract（mock chat 返回非 JSON 时自动走规则标题抽取兜底）
    const extract1 = await app.inject({
      method: "POST",
      url: `/api/courses/${courseId}/concepts/extract`,
      payload: {},
    });
    expect(extract1.statusCode).toBe(200);
    const extractBody1 = extract1.json() as {
      courseId: string;
      extracted: number;
      created: number;
      updated: number;
      concepts: Array<{ id: string; title: string; chunkIds: string[]; masteryLevel: string }>;
    };
    expect(extractBody1.courseId).toBe(courseId);
    expect(extractBody1.extracted).toBeGreaterThanOrEqual(2);
    expect(extractBody1.created).toBe(extractBody1.extracted);
    expect(extractBody1.updated).toBe(0);

    const tcpHandshake = extractBody1.concepts.find((c) => c.title === "TCP 三次握手");
    expect(tcpHandshake).toBeDefined();
    expect(tcpHandshake!.chunkIds.length).toBeGreaterThan(0);

    // 3. POST /api/courses/:id/concepts 手动新建概念 + 400 校验
    const badCreate = await app.inject({
      method: "POST",
      url: `/api/courses/${courseId}/concepts`,
      payload: { title: "   " },
    });
    expect(badCreate.statusCode).toBe(400);
    expect(badCreate.json().error.code).toBe("invalid_request");

    const manualRes = await app.inject({
      method: "POST",
      url: `/api/courses/${courseId}/concepts`,
      payload: {
        title: "HTTPS TLS 握手",
        description: "非对称密钥交换与对称会话密钥协商",
      },
    });
    expect(manualRes.statusCode).toBe(201);
    const manualConcept = manualRes.json().concept as {
      id: string;
      title: string;
      masteryLevel: string;
      retrievability: number | null;
    };
    expect(manualConcept.masteryLevel).toBe("unseen");
    expect(manualConcept.retrievability).toBeNull();

    // 4. POST /api/concepts/:id/self-check：自评 known 停留在 claimed 且 FSRS 零改动（防虚增）
    const knownRes = await app.inject({
      method: "POST",
      url: `/api/concepts/${tcpHandshake!.id}/self-check`,
      payload: { rating: "known", note: "读了一遍觉得会了" },
    });
    expect(knownRes.statusCode).toBe(200);
    const knownBody = knownRes.json() as {
      concept: { masteryLevel: string; fsrs: { stability: number; reps: number; due: string | null } };
      event: { evidenceTier: string; fsrsRating: number | null };
    };
    expect(knownBody.concept.masteryLevel).toBe("claimed");
    expect(knownBody.concept.fsrs.stability).toBe(0);
    expect(knownBody.concept.fsrs.reps).toBe(0);
    expect(knownBody.concept.fsrs.due).toBeNull();
    expect(knownBody.event.evidenceTier).toBe("self_claim");
    expect(knownBody.event.fsrsRating).toBeNull();

    // 自评 forgot → 触发 Again 并立即进入今日到期复习队列首位
    const forgotRes = await app.inject({
      method: "POST",
      url: `/api/concepts/${manualConcept.id}/self-check`,
      payload: { rating: "forgot", note: "忘了证书链验证顺序" },
    });
    expect(forgotRes.statusCode).toBe(200);
    const forgotBody = forgotRes.json() as {
      concept: { fsrs: { reps: number; due: string | null }; retrievability: number | null };
      event: { evidenceTier: string; fsrsRating: number | null };
    };
    expect(forgotBody.concept.fsrs.reps).toBe(1);
    expect(forgotBody.concept.fsrs.due).toBeTruthy();
    expect(forgotBody.concept.retrievability).not.toBeNull();
    expect(forgotBody.event.evidenceTier).toBe("self_claim");
    expect(forgotBody.event.fsrsRating).toBe(1);

    // 5. GET /api/concepts/:id/events 返回审计事件链
    const eventsRes = await app.inject({
      method: "GET",
      url: `/api/concepts/${manualConcept.id}/events`,
    });
    expect(eventsRes.statusCode).toBe(200);
    const eventsBody = eventsRes.json() as {
      conceptId: string;
      events: Array<{ evidenceTier: string; fsrsRating: number | null; note: string | null }>;
    };
    expect(eventsBody.conceptId).toBe(manualConcept.id);
    expect(eventsBody.events).toHaveLength(1);
    expect(eventsBody.events[0]!.note).toBe("忘了证书链验证顺序");

    // 6. GET /api/courses/:id/reviews/due 验证排序：overdue（forgot）排在 weak（claimed）与 new（unseen）之前
    const dueRes = await app.inject({
      method: "GET",
      url: `/api/courses/${courseId}/reviews/due`,
    });
    expect(dueRes.statusCode).toBe(200);
    const dueBody = dueRes.json() as {
      stats: { totalConcepts: number; overdueCount: number; dueCount: number };
      items: Array<{ concept: { id: string }; reason: string; overdue: boolean }>;
    };
    expect(dueBody.stats.overdueCount).toBe(1);
    expect(dueBody.items[0]!.concept.id).toBe(manualConcept.id);
    expect(dueBody.items[0]!.reason).toBe("overdue");
    expect(dueBody.items[0]!.overdue).toBe(true);

    const claimedIdx = dueBody.items.findIndex((item) => item.concept.id === tcpHandshake!.id);
    const newIdx = dueBody.items.findIndex((item) => item.reason === "new");
    expect(claimedIdx).toBeGreaterThan(0);
    expect(dueBody.items[claimedIdx]!.reason).toBe("weak");
    expect(newIdx).toBeGreaterThan(claimedIdx);

    // 7. GET /api/courses/:id/concepts 与重复抽取保留已有掌握等级
    const extract2 = await app.inject({
      method: "POST",
      url: `/api/courses/${courseId}/concepts/extract`,
      payload: {},
    });
    expect(extract2.statusCode).toBe(200);
    expect(extract2.json().created).toBe(0);

    const listRes = await app.inject({
      method: "GET",
      url: `/api/courses/${courseId}/concepts`,
    });
    expect(listRes.statusCode).toBe(200);
    const listedConcepts = listRes.json().concepts as Array<{ id: string; masteryLevel: string }>;
    expect(listedConcepts.find((c) => c.id === tcpHandshake!.id)?.masteryLevel).toBe("claimed");

    // 8. DELETE /api/concepts/:id 成功删除并级联清理事件
    const deleteRes = await app.inject({
      method: "DELETE",
      url: `/api/concepts/${manualConcept.id}`,
    });
    expect(deleteRes.statusCode).toBe(204);

    const eventsAfterDelete = await app.inject({
      method: "GET",
      url: `/api/concepts/${manualConcept.id}/events`,
    });
    expect(eventsAfterDelete.statusCode).toBe(404);
  }, 20_000);

  it("P1-4.3 闭环：POST /api/chat/stream 透传 conceptId（校验 404/400）、coach 推送 mastery_update、chat 写 exposure 与 GET /api/sessions/:id/memory（ADR-022 / ADR-023）", async () => {
    let chunkIdForAnswer = "";
    const engineFactory: ChatEngineFactory = async () => ({
      run: async ({ onTextDelta }) => {
        const text = `客户端发送 SYN 完成握手机制。[[cite:${chunkIdForAnswer}|客户端发送 SYN]]`;
        onTextDelta?.(text);
        return { text, sessionId: "pi_p1_4_3" };
      },
      abort: () => undefined,
      dispose: async () => undefined,
    });
    const { app, db } = await makeApp(engineFactory);

    const parseSse = (body: string): { event: string; data: unknown }[] =>
      body
        .split("\n\n")
        .map((block) => block.trim())
        .filter((block) => block.startsWith("event:"))
        .map((block) => {
          const event = block.match(/^event: (.+)$/mu)?.[1] ?? "";
          const data = block.match(/^data: (.+)$/mu)?.[1] ?? "{}";
          return { event, data: JSON.parse(data) as unknown };
        });

    // 准备两门课、文档与概念
    const courseRes = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "网络协议精讲" },
    });
    const courseId = (courseRes.json().course as { id: string }).id;
    const otherCourseRes = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "其他课程" },
    });
    const otherCourseId = (otherCourseRes.json().course as { id: string }).id;

    const uploaded = await upload(
      app,
      courseId,
      "handshake.md",
      Buffer.from(
        "# 传输层\n\n## TCP 三次握手\n客户端发送 SYN，服务端回复 SYN-ACK，客户端再发 ACK。",
        "utf8",
      ),
      "text/markdown",
    );
    await waitForStatus(app, uploaded.id, "ready");
    const chunks = getVersionChunks(db, uploaded.id, 1);
    expect(chunks.length).toBeGreaterThan(0);
    chunkIdForAnswer = chunks[0]!.id;

    const conceptRes = await app.inject({
      method: "POST",
      url: `/api/courses/${courseId}/concepts`,
      payload: { title: "TCP 三次握手", chunkIds: [chunkIdForAnswer] },
    });
    expect(conceptRes.statusCode).toBe(201);
    const conceptId = (conceptRes.json().concept as { id: string }).id;

    const otherConceptRes = await app.inject({
      method: "POST",
      url: `/api/courses/${otherCourseId}/concepts`,
      payload: { title: "无关概念" },
    });
    const otherConceptId = (otherConceptRes.json().concept as { id: string }).id;

    // 1. 无效 conceptId 返回 404，跨课程 conceptId 返回 400
    const badMissing = await app.inject({
      method: "POST",
      url: "/api/chat/stream",
      payload: { courseId, message: "抽查", mode: "coach", conceptId: "con_nope" },
    });
    expect(badMissing.statusCode).toBe(404);
    expect(badMissing.json().error.code).toBe("concept_not_found");

    const badCrossCourse = await app.inject({
      method: "POST",
      url: "/api/chat/stream",
      payload: { courseId, message: "抽查", mode: "coach", conceptId: otherConceptId },
    });
    expect(badCrossCourse.statusCode).toBe(400);
    expect(badCrossCourse.json().error.code).toBe("concept_course_mismatch");

    // 2. chat 模式仅记录 exposure，FSRS stability 保持 0
    const chatRes = await app.inject({
      method: "POST",
      url: "/api/chat/stream",
      payload: { courseId, message: "什么是 TCP 三次握手？", mode: "chat" },
    });
    expect(chatRes.statusCode).toBe(200);
    const chatEvents = parseSse(chatRes.body);
    const chatDone = chatEvents.find((e) => e.event === "done")?.data as { sessionId: string };
    expect(chatDone.sessionId).toBeTruthy();

    const conceptsAfterChat = (
      await app.inject({ method: "GET", url: `/api/courses/${courseId}/concepts` })
    ).json().concepts as Array<{ id: string; masteryLevel: string; fsrs: { stability: number } }>;
    const targetAfterChat = conceptsAfterChat.find((c) => c.id === conceptId)!;
    expect(targetAfterChat.masteryLevel).toBe("exposed");
    expect(targetAfterChat.fsrs.stability).toBe(0);

    // 3. coach 绑定 conceptId + reveal 逃生阀：SSE 推送 coach_state(conceptId) 与 mastery_update，并落库 mastery_events
    const coachRes = await app.inject({
      method: "POST",
      url: "/api/chat/stream",
      payload: {
        courseId,
        message: "直接看解析",
        mode: "coach",
        coachAction: "reveal",
        conceptId,
      },
    });
    expect(coachRes.statusCode).toBe(200);
    const coachEvents = parseSse(coachRes.body);
    const coachStateEvt = coachEvents.find((e) => e.event === "coach_state")?.data as {
      stage: string;
      conceptId: string | null;
      usedEscapeHatch: boolean;
    };
    const masteryEvt = coachEvents.find((e) => e.event === "mastery_update")?.data as {
      conceptId: string;
      evidenceTier: string;
      usedEscapeHatch: boolean;
    };
    expect(coachStateEvt).toMatchObject({
      stage: "revealed",
      conceptId,
      usedEscapeHatch: true,
    });
    expect(masteryEvt).toMatchObject({
      conceptId,
      evidenceTier: "exposure",
      usedEscapeHatch: true,
    });

    const eventsRes = await app.inject({
      method: "GET",
      url: `/api/concepts/${conceptId}/events`,
    });
    expect(eventsRes.statusCode).toBe(200);
    const eventsList = eventsRes.json().events as Array<{
      evidenceTier: string;
      fsrsRating: number | null;
      usedEscapeHatch: boolean;
    }>;
    // 最新事件是 coach reveal（exposure + Again=1 + usedEscapeHatch=true），更早一条是 chat exposure（fsrsRating=null）
    expect(eventsList).toHaveLength(2);
    expect(eventsList[0]).toMatchObject({
      evidenceTier: "exposure",
      fsrsRating: 1,
      usedEscapeHatch: true,
    });
    expect(eventsList[1]).toMatchObject({
      evidenceTier: "exposure",
      fsrsRating: null,
      usedEscapeHatch: false,
    });

    // 4. GET /api/sessions/:id/memory：404 / 初始 null / 写入后返回结构化摘要
    const missingMem = await app.inject({
      method: "GET",
      url: "/api/sessions/session_none/memory",
    });
    expect(missingMem.statusCode).toBe(404);

    const emptyMem = await app.inject({
      method: "GET",
      url: `/api/sessions/${chatDone.sessionId}/memory`,
    });
    expect(emptyMem.statusCode).toBe(200);
    expect(emptyMem.json()).toEqual({
      sessionId: chatDone.sessionId,
      summary: null,
    });

    // 发送多轮达到默认阈值（6 轮窗口 + 4 条滑出 = 16 条 = 8 轮，目前已有 1 轮，再发 7 轮）
    for (let turn = 2; turn <= 8; turn += 1) {
      const turnRes = await app.inject({
        method: "POST",
        url: "/api/chat/stream",
        payload: {
          sessionId: chatDone.sessionId,
          courseId,
          message: `第 ${turn} 轮追问：我误以为 TCP 两次握手就够了，为什么必须三次？`,
          mode: "chat",
        },
      });
      expect(turnRes.statusCode).toBe(200);
    }

    // 等待后台异步 SessionSummaryQueue 完成（MockLlmClient 非 JSON 时自动走确定性规则兜底）
    const deadline = Date.now() + 5_000;
    let memBody: { sessionId: string; summary: Record<string, unknown> | null } = {
      sessionId: chatDone.sessionId,
      summary: null,
    };
    while (Date.now() < deadline) {
      const res = await app.inject({
        method: "GET",
        url: `/api/sessions/${chatDone.sessionId}/memory`,
      });
      expect(res.statusCode).toBe(200);
      memBody = res.json() as typeof memBody;
      if (memBody.summary !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(memBody.sessionId).toBe(chatDone.sessionId);
    expect(memBody.summary).not.toBeNull();
    expect(memBody.summary?.coveredMessageCount).toBe(4);
    expect(typeof memBody.summary?.currentGoal).toBe("string");
    expect((memBody.summary?.currentGoal as string).length).toBeGreaterThan(0);
  }, 30_000);

  it("P1.5 Stage 4：PATCH /api/courses/:id 与 PATCH /api/documents/:id（重命名、实录补绑/解绑触发对齐重索引）及 DELETE 级联（ADR-027）", async () => {
    const { app, db } = await makeApp();

    // 1. 创建两门课程用于测试重命名与跨课拦截
    const c1Res = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "初始课程名", description: "初始简介" },
    });
    expect(c1Res.statusCode).toBe(201);
    const course1Id = c1Res.json().course.id as string;

    const c2Res = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "另一门课" },
    });
    expect(c2Res.statusCode).toBe(201);
    const course2Id = c2Res.json().course.id as string;

    // 2. PATCH /api/courses/:id：改名 + 改简介 + 清空简介 + 异常校验
    const badEmptyCoursePatch = await app.inject({
      method: "PATCH",
      url: `/api/courses/${course1Id}`,
      payload: {},
    });
    expect(badEmptyCoursePatch.statusCode).toBe(400);

    const badBlankName = await app.inject({
      method: "PATCH",
      url: `/api/courses/${course1Id}`,
      payload: { name: "   " },
    });
    expect(badBlankName.statusCode).toBe(400);

    const missingCoursePatch = await app.inject({
      method: "PATCH",
      url: "/api/courses/course_missing",
      payload: { name: "不存在" },
    });
    expect(missingCoursePatch.statusCode).toBe(404);

    const patchedCourse = await app.inject({
      method: "PATCH",
      url: `/api/courses/${course1Id}`,
      payload: { name: "数据库系统进阶", description: "存储引擎与事务并发" },
    });
    expect(patchedCourse.statusCode).toBe(200);
    expect(patchedCourse.json().course).toMatchObject({
      id: course1Id,
      name: "数据库系统进阶",
      description: "存储引擎与事务并发",
    });

    const clearedDesc = await app.inject({
      method: "PATCH",
      url: `/api/courses/${course1Id}`,
      payload: { description: null },
    });
    expect(clearedDesc.statusCode).toBe(200);
    expect(clearedDesc.json().course.description).toBeNull();
    expect(clearedDesc.json().course.name).toBe("数据库系统进阶");

    // 3. 上传主 PDF、Markdown 笔记、另一门课 PDF 与独立课堂实录
    const pdfBytes = await readFile(join(FIXTURES, "lecture.pdf"));
    const pdfDoc = await upload(app, course1Id, "lecture.pdf", pdfBytes, "application/pdf");
    await waitForStatus(app, pdfDoc.id, "ready");

    const mdBytes = await readFile(join(FIXTURES, "machine-learning.md"));
    const mdDoc = await upload(app, course1Id, "ml.md", mdBytes, "text/markdown");
    await waitForStatus(app, mdDoc.id, "ready");

    const otherPdf = await upload(app, course2Id, "other.pdf", pdfBytes, "application/pdf");
    await waitForStatus(app, otherPdf.id, "ready");

    const boundary = `----study-agent-s4-${Math.random().toString(16).slice(2)}`;
    const transcriptContent = [
      "[00:05] 大家先签到。",
      "[00:40] 这一页讲 gradient descent updates parameters along the negative gradient 与 learning rate。",
      "[01:20] 后面看 L2 regularization adds a penalty term to reduce overfitting。",
    ].join("\n");
    const trPayload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="kind"\r\n\r\ntranscript\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="lec01-raw.txt"\r\n` +
          `Content-Type: text/plain\r\n\r\n`,
        "utf8",
      ),
      Buffer.from(transcriptContent, "utf8"),
      Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"),
    ]);
    const trUploadRes = await app.inject({
      method: "POST",
      url: `/api/courses/${course1Id}/documents`,
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: trPayload,
    });
    expect(trUploadRes.statusCode).toBe(201);
    const trDoc = trUploadRes.json().document as { id: string; linkedDocumentId: string | null };
    expect(trDoc.linkedDocumentId).toBeNull();
    await waitForStatus(app, trDoc.id, "ready");

    // 4. PATCH /api/documents/:id 仅重命名 PDF 不触发重建（activeVersion 仍为 1）
    const renamePdfRes = await app.inject({
      method: "PATCH",
      url: `/api/documents/${pdfDoc.id}`,
      payload: { title: "01_梯度下降与正则化.pdf" },
    });
    expect(renamePdfRes.statusCode).toBe(200);
    expect(renamePdfRes.json().document).toMatchObject({
      id: pdfDoc.id,
      title: "01_梯度下降与正则化.pdf",
      activeVersion: 1,
      status: "ready",
    });

    // 非法校验：非实录文档禁止设 linkedDocumentId、跨课禁止关联、关联非 PDF 禁止、空对象/404
    const nonTranscriptLink = await app.inject({
      method: "PATCH",
      url: `/api/documents/${pdfDoc.id}`,
      payload: { linkedDocumentId: mdDoc.id },
    });
    expect(nonTranscriptLink.statusCode).toBe(400);
    expect(nonTranscriptLink.json().error.code).toBe("invalid_linked_document");

    const crossCourseLink = await app.inject({
      method: "PATCH",
      url: `/api/documents/${trDoc.id}`,
      payload: { linkedDocumentId: otherPdf.id },
    });
    expect(crossCourseLink.statusCode).toBe(400);
    expect(crossCourseLink.json().error.code).toBe("invalid_linked_document");

    const nonPdfLink = await app.inject({
      method: "PATCH",
      url: `/api/documents/${trDoc.id}`,
      payload: { linkedDocumentId: mdDoc.id },
    });
    expect(nonPdfLink.statusCode).toBe(400);
    expect(nonPdfLink.json().error.code).toBe("invalid_linked_document");

    const missingDocPatch = await app.inject({
      method: "PATCH",
      url: "/api/documents/doc_missing",
      payload: { title: "不存在" },
    });
    expect(missingDocPatch.statusCode).toBe(404);

    // 5. 为独立实录补绑主课件 PDF + 重命名 → 自动触发重新排队对齐（activeVersion 升为 2）
    const waitForReadyVersion = async (
      documentId: string,
      minVersion: number,
      timeoutMs = 15_000,
    ): Promise<Record<string, unknown>> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const res = await app.inject({ method: "GET", url: `/api/documents/${documentId}` });
        expect(res.statusCode).toBe(200);
        const doc = res.json().document as Record<string, unknown>;
        if (doc.status === "failed") {
          throw new Error(`文档处理失败：${String(doc.error)}`);
        }
        if (doc.status === "ready" && (doc.activeVersion as number) >= minVersion) return doc;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`等待文档 ${documentId} 版本 >= ${minVersion} 超时`);
    };

    const bindRes = await app.inject({
      method: "PATCH",
      url: `/api/documents/${trDoc.id}`,
      payload: { title: "01_课堂实录", linkedDocumentId: pdfDoc.id },
    });
    expect(bindRes.statusCode).toBe(200);
    expect(bindRes.json().document).toMatchObject({
      id: trDoc.id,
      title: "01_课堂实录",
      linkedDocumentId: pdfDoc.id,
    });
    expect(["queued", "parsing", "chunking", "embedding", "indexing", "ready"]).toContain(
      bindRes.json().document.status,
    );
    const alignedReady = await waitForReadyVersion(trDoc.id, 2);
    expect(alignedReady.activeVersion).toBe(2);
    const v2Chunks = getVersionChunks(db, trDoc.id, 2);
    expect(v2Chunks.some((chunk) => chunk.alignedDocumentId === pdfDoc.id)).toBe(true);

    // 6. 解绑实录（linkedDocumentId: null）→ 自动触发重索引至 v3 且清除 alignedDocumentId
    const unbindRes = await app.inject({
      method: "PATCH",
      url: `/api/documents/${trDoc.id}`,
      payload: { linkedDocumentId: null },
    });
    expect(unbindRes.statusCode).toBe(200);
    expect(unbindRes.json().document.linkedDocumentId).toBeNull();
    const unalignedReady = await waitForReadyVersion(trDoc.id, 3);
    expect(unalignedReady.activeVersion).toBe(3);
    const v3Chunks = getVersionChunks(db, trDoc.id, 3);
    expect(v3Chunks.every((chunk) => chunk.alignedDocumentId === null)).toBe(true);

    // 7. DELETE 级联清理：先删单文档，再删整个课程
    const delMd = await app.inject({ method: "DELETE", url: `/api/documents/${mdDoc.id}` });
    expect(delMd.statusCode).toBe(204);
    const detailAfterDelMd = await app.inject({ method: "GET", url: `/api/courses/${course1Id}` });
    expect((detailAfterDelMd.json().documents as { id: string }[]).map((d) => d.id)).not.toContain(
      mdDoc.id,
    );

    const delCourse1 = await app.inject({ method: "DELETE", url: `/api/courses/${course1Id}` });
    expect(delCourse1.statusCode).toBe(204);
    const remainingDocs = db
      .prepare("SELECT COUNT(*) AS n FROM documents WHERE course_id = ?")
      .get(course1Id) as { n: number };
    expect(remainingDocs.n).toBe(0);
    const course2StillExists = await app.inject({ method: "GET", url: `/api/courses/${course2Id}` });
    expect(course2StillExists.statusCode).toBe(200);
  }, 40_000);
});

describe("HTTP integration: P1.5 Stage 5（tool_activity / chunks lookup / notes refine / health diagnostics）", () => {
  it("POST /api/notes/refine 结合课程依据生成改写并严格复用 NotesService.createProposal 产出 Diff 提案", async () => {
    const { db, dir } = createTempDatabase();
    const dataDir = join(dir, "data");
    const app = buildApp({
      config: createTestConfig({ dataDir }),
      db,
      clients: createMockClients({
        answer: "梯度下降沿负梯度方向迭代更新参数，学习率过大会导致震荡发散（结合课件 p.1）。",
      }),
      jsonl: createNoopJsonlLogger(),
      startQueue: true,
    });
    await app.ready();
    apps.push({ app, db, dataDir });

    const courseRes = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "机器学习精学" },
    });
    expect(courseRes.statusCode).toBe(201);
    const courseId = courseRes.json().course.id as string;

    const mdContent = Buffer.from(
      "# 梯度下降\n\n梯度下降通过计算损失函数对参数的梯度，并沿负梯度方向按学习率迭代更新参数。学习率过大会导致震荡，过小收敛慢。",
      "utf8",
    );
    const uploaded = await upload(app, courseId, "gd.md", mdContent, "text/markdown");
    await waitForStatus(app, uploaded.id, "ready");

    // 1. 先创建一篇个人笔记
    const originalNote = "# 梯度下降笔记\n\n梯度下降会更新参数。\n\n## 后续思考\n待补充。";
    const saveRes = await app.inject({
      method: "PUT",
      url: "/api/notes/file",
      payload: {
        mountId: "default",
        path: "courses/ml/gd.md",
        content: originalNote,
      },
    });
    expect(saveRes.statusCode).toBe(200);
    const savedHash = saveRes.json().contentHash as string;

    // 2. 调用 POST /api/notes/refine 选区协同精修
    const selectedText = "梯度下降会更新参数。";
    const selStart = originalNote.indexOf(selectedText);
    const refineRes = await app.inject({
      method: "POST",
      url: "/api/notes/refine",
      payload: {
        courseId,
        mountId: "default",
        path: "courses/ml/gd.md",
        selectedText,
        selectionStart: selStart,
        selectionEnd: selStart + selectedText.length,
        mode: "expand_from_course",
      },
    });
    expect(refineRes.statusCode).toBe(200);
    const refineBody = refineRes.json() as {
      proposal: {
        id: string;
        status: string;
        baseHash: string;
        diffText: string;
        proposedContent: string;
        summary: string | null;
      };
      sources: { chunkId: string }[];
    };
    expect(refineBody.proposal.status).toBe("pending");
    expect(refineBody.proposal.baseHash).toBe(savedHash);
    expect(refineBody.proposal.diffText).toContain("-梯度下降会更新参数。");
    expect(refineBody.proposal.diffText).toContain("+梯度下降沿负梯度方向迭代更新参数");
    expect(refineBody.proposal.proposedContent).toContain("## 后续思考");
    expect(refineBody.proposal.summary).toContain("结合课件补全");
    expect(refineBody.sources.length).toBeGreaterThan(0);

    // 确认落库在 note_proposals 且磁盘原文件尚未被修改（严格走 Diff 确认护栏）
    const listPropRes = await app.inject({
      method: "GET",
      url: "/api/notes/proposals?status=pending",
    });
    expect(listPropRes.statusCode).toBe(200);
    expect(
      (listPropRes.json().proposals as { id: string }[]).some(
        (p) => p.id === refineBody.proposal.id,
      ),
    ).toBe(true);

    const readBeforeApply = await app.inject({
      method: "GET",
      url: "/api/notes/file?mountId=default&path=courses/ml/gd.md",
    });
    expect(readBeforeApply.json().content).toBe(originalNote);

    // 3. 确认应用提案 → 留快照 + 落盘
    const applyRes = await app.inject({
      method: "POST",
      url: `/api/notes/proposals/${refineBody.proposal.id}/apply`,
    });
    expect(applyRes.statusCode).toBe(200);
    expect(applyRes.json().proposal.status).toBe("applied");
    expect(applyRes.json().file.content).toContain("学习率过大会导致震荡发散");
    expect(applyRes.json().file.snapshotId).toBeTruthy();

    // 4. 选区不在文件中返回 400 selection_not_found
    const missingSelRes = await app.inject({
      method: "POST",
      url: "/api/notes/refine",
      payload: {
        courseId,
        mountId: "default",
        path: "courses/ml/gd.md",
        selectedText: "这段文字完全不存在于笔记中",
        mode: "concise",
      },
    });
    expect(missingSelRes.statusCode).toBe(400);
    expect(missingSelRes.json().error.code).toBe("selection_not_found");
  });

  it("POST /api/chunks/lookup 按请求顺序回查 active_version 片段，SSE 推送 tool_activity 且会话详情携带 evidenceChunkIds", async () => {
    const fakeEngineFactory: ChatEngineFactory = async (scope) => ({
      async run() {
        scope.onToolActivity?.({
          toolName: "read_page",
          label: "正在翻阅《notes.md》第 1 页",
          documentTitle: "notes.md",
          page: 1,
        });
        const firstHit = scope.prefetched?.hits[0];
        const quote = firstHit ? firstHit.text.slice(0, 18) : "";
        return {
          text: firstHit
            ? `梯度下降沿负梯度方向迭代更新参数 [[cite:${firstHit.chunkId}|${quote}]]。`
            : "暂无依据。",
          sessionId: scope.sessionId ?? "fake",
        };
      },
      abort() {},
      async dispose() {},
    });

    const { app, db } = await makeApp(fakeEngineFactory);
    const courseRes = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "算法课" },
    });
    const courseId = courseRes.json().course.id as string;

    const uploaded = await upload(
      app,
      courseId,
      "notes.md",
      Buffer.from("# 梯度下降\n\n梯度下降法沿负梯度方向迭代更新参数，用于最小化损失函数。", "utf8"),
      "text/markdown",
    );
    await waitForStatus(app, uploaded.id, "ready");
    const chunks = getVersionChunks(db, uploaded.id, 1);
    expect(chunks.length).toBeGreaterThan(0);

    // 1. SSE 流包含 tool_activity 事件
    const streamRes = await app.inject({
      method: "POST",
      url: "/api/chat/stream",
      payload: {
        courseId,
        message: "梯度下降法是如何更新参数的？",
      },
    });
    expect(streamRes.statusCode).toBe(200);
    expect(streamRes.body).toContain("event: tool_activity");
    expect(streamRes.body).toContain("正在翻阅《notes.md》第 1 页");

    // 从 done 事件提取 sessionId
    const doneMatch = /event: done\ndata: (.+)\n/u.exec(streamRes.body);
    expect(doneMatch).toBeTruthy();
    const donePayload = JSON.parse(doneMatch![1]!) as { sessionId?: string };
    expect(donePayload.sessionId).toBeTruthy();

    // 2. GET /api/sessions/:id 返回消息包含 evidenceChunkIds
    const detailRes = await app.inject({
      method: "GET",
      url: `/api/sessions/${donePayload.sessionId!}`,
    });
    expect(detailRes.statusCode).toBe(200);
    const assistantMsg = (
      detailRes.json().messages as { role: string; evidenceChunkIds?: string[] | null }[]
    ).find((m) => m.role === "assistant");
    expect(assistantMsg?.evidenceChunkIds?.length).toBeGreaterThan(0);

    // 3. POST /api/chunks/lookup 按序返回存活 chunk，自动忽略不存在 ID
    const lookupRes = await app.inject({
      method: "POST",
      url: "/api/chunks/lookup",
      payload: {
        courseId,
        chunkIds: ["nonexistent_chunk_id", chunks[0]!.id],
      },
    });
    expect(lookupRes.statusCode).toBe(200);
    const hits = lookupRes.json().hits as { chunkId: string; documentTitle: string }[];
    expect(hits).toHaveLength(1);
    expect(hits[0]?.chunkId).toBe(chunks[0]!.id);
    expect(hits[0]?.documentTitle).toBe("notes");

    // 课程不存在返 404
    const missingCourse = await app.inject({
      method: "POST",
      url: "/api/chunks/lookup",
      payload: { courseId: "course_missing", chunkIds: [chunks[0]!.id] },
    });
    expect(missingCourse.statusCode).toBe(404);
  });

  it("GET /api/health/diagnostics 返回零密钥诊断结构且不包含任何 apiKey 或本机用户名绝对路径", async () => {
    const { db, dir } = createTempDatabase();
    const dataDir = join(dir, "data");
    const app = buildApp({
      config: createTestConfig({ dataDir }),
      db,
      clients: createMockClients(),
      jsonl: createNoopJsonlLogger(),
      startQueue: false,
      probeDiagnostics: async () => ({
        ok: false,
        checkedAt: "2026-12-25T00:00:00.000Z",
        roles: {
          chat: { configured: true, reachable: true, model: "deepseek-flash", protocol: "openai", latencyMs: 42, warning: null },
          embedding: { configured: true, reachable: false, model: "bge-m3", protocol: "ollama", latencyMs: 12, warning: "本地 Ollama 向量服务未启动或不可达，检索将降级为 BM25-only。" },
          rerank: { configured: true, reachable: true, model: "bge-reranker-v2-m3", protocol: "bge-cross-encoder", latencyMs: 9, warning: null },
          vision: { configured: false, reachable: false, model: null, protocol: null, latencyMs: null, warning: "未配置视觉模型，截图 OCR 识题与 PDF 图表增强暂不可用。" },
        },
        warnings: [
          "本地 Ollama 向量服务未启动或不可达，检索将降级为 BM25-only。",
          "未配置视觉模型，截图 OCR 识题与 PDF 图表增强暂不可用。",
        ],
      }),
    });
    await app.ready();
    apps.push({ app, db, dataDir });

    const res = await app.inject({
      method: "GET",
      url: "/api/health/diagnostics",
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(false);
    expect(body.roles.chat.reachable).toBe(true);
    expect(body.roles.embedding.reachable).toBe(false);
    expect(body.roles.rerank.reachable).toBe(true);
    expect(body.roles.vision.configured).toBe(false);
    expect(res.body).not.toContain("apiKey");
    expect(res.body).not.toContain(dir);
    expect(res.body).not.toMatch(/[A-Za-z]:\\Users\\/u);
  });

  it("ADR-028：学习计划生成/逾期顺延/节奏切换/手动任务防虚增/跨课程今日总览全链路", async () => {
    const { app, db } = await makeApp();

    // 创建两门课程：A 建计划与概念，B 无概念但今天有问答活动
    const courseARes = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "操作系统", domain: "course" },
    });
    const courseAId = courseARes.json().course.id as string;

    const courseBRes = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "计算机网络", domain: "course" },
    });
    const courseBId = courseBRes.json().course.id as string;

    // 给 A 上传文档并抽取概念
    const docA = await upload(
      app,
      courseAId,
      "fs.md",
      Buffer.from("# 文件系统\n\n超级块记录文件系统的全局元数据信息。", "utf8"),
      "text/markdown",
    );
    await waitForStatus(app, docA.id, "ready");

    const conceptRes = await app.inject({
      method: "POST",
      url: `/api/courses/${courseAId}/concepts`,
      payload: { title: "超级块结构", documentId: docA.id },
    });
    expect(conceptRes.statusCode).toBe(201);
    const conceptId = conceptRes.json().concept.id as string;

    // 给 B 创建一条今日会话与消息（即使 B 没有概念也要在 /api/today 出现）
    const sessionBRes = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { courseId: courseBId, title: "TCP 拥塞控制" },
    });
    const sessionBId = sessionBRes.json().session.id as string;
    db.prepare(
      `INSERT INTO messages (id, session_id, role, content, created_at)
       VALUES ('msg_b_today', ?, 'user', '什么是慢启动？', ?)`,
    ).run(sessionBId, new Date().toISOString());

    // 1. 生成课程 A 计划（强制 rule 模式确保确定性）
    const now = new Date();
    const tzOffset = now.getTimezoneOffset();
    const pad = (n: number) => String(n).padStart(2, "0");
    const todayStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const future = new Date(now.getTime() + 5 * 86_400_000);
    const targetStr = `${future.getFullYear()}-${pad(future.getMonth() + 1)}-${pad(future.getDate())}`;

    const genRes = await app.inject({
      method: "POST",
      url: `/api/courses/${courseAId}/plan/generate`,
      payload: {
        goal: "掌握文件系统核心结构",
        targetDate: targetStr,
        dailyMinutes: 60,
        paceMode: "normal",
        useAi: false,
        date: todayStr,
        tzOffset,
      },
    });
    expect(genRes.statusCode).toBe(200);
    const genBody = genRes.json();
    expect(genBody.plan.generationMode).toBe("rule");
    expect(genBody.tasks.length).toBeGreaterThanOrEqual(2);

    // 2. 手动添加自定义任务
    const addTaskRes = await app.inject({
      method: "POST",
      url: `/api/courses/${courseAId}/plan/tasks`,
      payload: {
        title: "整理思维导图",
        scheduledDate: todayStr,
        estimatedMinutes: 20,
        taskKind: "custom",
      },
    });
    expect(addTaskRes.statusCode).toBe(201);
    const customTaskId = addTaskRes.json().task.id as string;
    expect(addTaskRes.json().task.manualPinned).toBe(true);

    // 3. 把一条关联概念的任务改成昨天以验证读取时自动顺延
    const conceptTask = (genBody.tasks as { id: string; conceptId: string | null }[]).find(
      (t) => t.conceptId === conceptId,
    )!;
    db.prepare("UPDATE study_plan_tasks SET scheduled_date = '2026-01-01' WHERE id = ?").run(
      conceptTask.id,
    );

    const getPlanRes = await app.inject({
      method: "GET",
      url: `/api/courses/${courseAId}/plan?date=${todayStr}&tzOffset=${tzOffset}`,
    });
    expect(getPlanRes.statusCode).toBe(200);
    expect(getPlanRes.json().rebalanced).toBe(true);
    const rolledTask = (
      getPlanRes.json().tasks as { id: string; scheduledDate: string; rolloverCount: number }[]
    ).find((t) => t.id === conceptTask.id)!;
    expect(rolledTask.scheduledDate >= todayStr).toBe(true);
    expect(rolledTask.rolloverCount).toBe(1);

    // 4. 手动将概念任务标 done → 绝不虚增概念 masteryLevel
    const patchDoneRes = await app.inject({
      method: "PATCH",
      url: `/api/plan-tasks/${conceptTask.id}`,
      payload: { status: "done" },
    });
    expect(patchDoneRes.statusCode).toBe(200);
    expect(patchDoneRes.json().task.status).toBe("done");
    const conceptsAfterRes = await app.inject({
      method: "GET",
      url: `/api/courses/${courseAId}/concepts`,
    });
    const conceptAfter = (
      conceptsAfterRes.json().concepts as { id: string; masteryLevel: string }[]
    ).find((c) => c.id === conceptId)!;
    expect(conceptAfter.masteryLevel).toBe("unseen");

    // 5. 节奏切换为 sprint + 删除自定义任务
    const rebalanceRes = await app.inject({
      method: "POST",
      url: `/api/courses/${courseAId}/plan/rebalance`,
      payload: { paceMode: "sprint", date: todayStr, tzOffset },
    });
    expect(rebalanceRes.statusCode).toBe(200);
    expect(rebalanceRes.json().plan.paceMode).toBe("sprint");

    const delTaskRes = await app.inject({
      method: "DELETE",
      url: `/api/plan-tasks/${customTaskId}`,
    });
    expect(delTaskRes.statusCode).toBe(204);

    // 6. 跨课程 GET /api/today 校验两门课程均完整返回
    const todayRes = await app.inject({
      method: "GET",
      url: `/api/today?date=${todayStr}&tzOffset=${tzOffset}`,
    });
    expect(todayRes.statusCode).toBe(200);
    const todayBody = todayRes.json();
    expect(todayBody.courses).toHaveLength(2);
    const sectionB = (
      todayBody.courses as {
        courseId: string;
        todayActivity: { sessions: { title: string }[] };
      }[]
    ).find((c) => c.courseId === courseBId)!;
    expect(sectionB.todayActivity.sessions.map((s) => s.title)).toContain("TCP 拥塞控制");

    // 7. 删除课程 A 计划
    const delPlanRes = await app.inject({
      method: "DELETE",
      url: `/api/courses/${courseAId}/plan`,
    });
    expect(delPlanRes.statusCode).toBe(204);
  });

  it("ADR-029 & ADR-030 端到端集成测试：/api/profile/*、/api/procedures/*、课程与会话流程绑定及路径脱敏", async () => {
    const { app, dataDir } = await makeApp();

    // 1. 创建课程与会话
    const courseRes = await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "编译原理", domain: "course" },
    });
    expect(courseRes.statusCode).toBe(201);
    const courseId = courseRes.json().course.id as string;

    const sessionRes = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { courseId, title: "词法分析" },
    });
    expect(sessionRes.statusCode).toBe(201);
    const sessionId = sessionRes.json().session.id as string;

    // 2. 全局画像手动 CRUD
    const createItemRes = await app.inject({
      method: "POST",
      url: "/api/profile/items",
      payload: {
        category: "goal",
        content: "本学期系统掌握编译原理",
        pinned: true,
      },
    });
    expect(createItemRes.statusCode).toBe(201);
    const itemId = createItemRes.json().item.id as string;

    const overviewRes = await app.inject({ method: "GET", url: "/api/profile" });
    expect(overviewRes.statusCode).toBe(200);
    expect(overviewRes.json().items).toHaveLength(1);
    expect(overviewRes.json().pendingCount).toBe(0);

    const patchItemRes = await app.inject({
      method: "PATCH",
      url: `/api/profile/items/${itemId}`,
      payload: { content: "夯实编译原理与操作系统基础" },
    });
    expect(patchItemRes.statusCode).toBe(200);
    expect(patchItemRes.json().item.content).toBe("夯实编译原理与操作系统基础");

    // 3. 教学流程内置初始化、零绝对路径泄露、绑定课程/会话、编辑升版与回滚
    const listProcRes = await app.inject({ method: "GET", url: "/api/procedures" });
    expect(listProcRes.statusCode).toBe(200);
    expect(listProcRes.body).not.toContain(dataDir);
    const procIds = (listProcRes.json().procedures as { id: string }[]).map((p) => p.id);
    expect(procIds).toContain("teaching.course_default");
    expect(procIds).toContain("teaching.exam_cram");
    expect(procIds).toContain("teaching.concept_deep_dive");

    const bindCourseRes = await app.inject({
      method: "PATCH",
      url: `/api/courses/${courseId}`,
      payload: { defaultProcedureId: "teaching.course_default" },
    });
    expect(bindCourseRes.statusCode).toBe(200);
    expect(bindCourseRes.json().course.defaultProcedureId).toBe("teaching.course_default");

    const bindSessionRes = await app.inject({
      method: "PATCH",
      url: `/api/sessions/${sessionId}`,
      payload: { procedureId: "teaching.exam_cram" },
    });
    expect(bindSessionRes.statusCode).toBe(200);
    expect(bindSessionRes.json().session.procedureId).toBe("teaching.exam_cram");

    const putProcRes = await app.inject({
      method: "PUT",
      url: "/api/procedures/teaching.course_default",
      payload: {
        steps: ["先用一句话总结直觉", "结合课件严格定义并引用", "给出 1 道易错反例题"],
        changeSummary: "集成测试手动升版",
      },
    });
    expect(putProcRes.statusCode).toBe(200);
    expect(putProcRes.json().procedure.version).toBe(2);

    const rollbackRes = await app.inject({
      method: "POST",
      url: "/api/procedures/teaching.course_default/rollback",
      payload: { targetVersion: 1 },
    });
    expect(rollbackRes.statusCode).toBe(200);
    expect(rollbackRes.json().procedure.version).toBe(3);

    const detailProcRes = await app.inject({
      method: "GET",
      url: `/api/procedures/teaching.course_default?courseId=${courseId}`,
    });
    expect(detailProcRes.statusCode).toBe(200);
    expect(detailProcRes.body).not.toContain(dataDir);
    expect(detailProcRes.json().versions).toHaveLength(3);

    // 4. 删除画像条目
    const delItemRes = await app.inject({
      method: "DELETE",
      url: `/api/profile/items/${itemId}`,
    });
    expect(delItemRes.statusCode).toBe(204);
  });
});
