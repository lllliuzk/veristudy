import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { rmSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ChatService } from "../chat/service.js";
import {
  createCourse,
  createDocument,
  listNoteProposals,
  listNoteSnapshots,
  replaceVersion,
  setDocumentPageCount,
  updateDocumentStatus,
  VectorIndex,
} from "../db/index.js";
import { IngestQueue } from "../ingest/queue.js";
import { IngestService } from "../ingest/service.js";
import { LibraryService } from "../library/service.js";
import { createMockClients } from "../llm/factory.js";
import { NotesService } from "../notes/service.js";
import { REFUSAL_COPY, TRUNCATED_COPY, validateAnswer } from "../retrieval/citation.js";
import { Retriever } from "../retrieval/retriever.js";
import { createTestConfig } from "../test-support/config.js";
import { closeAllTempDatabases, createTempDatabase, makeChunk } from "../test-support/database.js";
import { applySimulatedEdits, createPiChatEngineFactory } from "./chat-engine.js";
import type { ToolAuditRecord } from "./tool-audit.js";
import { createReadPageTool } from "./tools/read-page.js";

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    req.on("error", reject);
  });
}

async function startToolCallMockServer(params: {
  pageToRead: number;
  documentId: string;
}): Promise<{
  server: Server;
  baseUrl: string;
  toolOutputs: string[];
}> {
  const toolOutputs: string[] = [];
  let round = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const raw = await readBody(req);
      const body = JSON.parse(raw) as {
        messages?: Array<{ role: string; content: unknown }>;
      };
      for (const msg of body.messages ?? []) {
        if (msg.role === "tool") {
          toolOutputs.push(
            typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content),
          );
        }
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      if (round === 0) {
        round += 1;
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_read_1",
                      type: "function",
                      function: {
                        name: "read_page",
                        arguments: JSON.stringify({
                          documentId: params.documentId,
                          page: params.pageToRead,
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      const reply =
        "第 10 页介绍了写时复制机制。[[cite:doc_os_v1_009|写时复制从不原地覆写旧数据块]]";
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: reply } }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    })().catch((err: unknown) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: String(err) } }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("mock server 无端口");
  return { server, baseUrl: `http://127.0.0.1:${addr.port}/v1`, toolOutputs };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

const tempDirs: string[] = [];

afterEach(() => {
  closeAllTempDatabases();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("read_page 工具与 PiChatEngine 证据对齐（I-12 / I-16 / ADR-012）", () => {
  it("createReadPageTool 透出明确的越界与范围错误", async () => {
    const tool = createReadPageTool({
      readPage: async ({ page }) =>
        page > 45
          ? { ok: false, error: "文档《08_文件系统.pdf》共有 45 页，请求的第 46 页超出范围。" }
          : { text: "正常页内容" },
    });
    const outOfBounds = await tool.execute("tc_1", { documentId: "doc_1", page: 46 }, undefined, undefined, {} as never);
    expect(outOfBounds.isError).toBe(true);
    expect(JSON.stringify(outOfBounds.content)).toContain("共有 45 页");

    const ok = await tool.execute("tc_2", { documentId: "doc_1", page: 10 }, undefined, undefined, {} as never);
    expect(ok.isError).toBeUndefined();
    expect(JSON.stringify(ok.content)).toContain("正常页内容");
  });

  it("PiChatEngine 调用 read_page 返回同构 chunkId 片段并并入 toolHits，引用校验 grounded", async () => {
    const { db } = createTempDatabase();
    const course = createCourse(db, { id: "course_os", name: "操作系统" });
    const doc = createDocument(db, {
      id: "doc_os",
      courseId: course.id,
      title: "08_文件系统.pdf",
      kind: "pdf",
      sourcePath: "course_os/raw/doc_os.pdf",
      status: "ready",
      pageCount: 25,
    });
    setDocumentPageCount(db, doc.id, 25);
    replaceVersion(db, {
      documentId: doc.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "doc_os_v1_009",
          ordinal: 9,
          pageStart: 9,
          pageEnd: 10,
          text: "写时复制从不原地覆写旧数据块，而是写入新空闲块后原子切换根指针。",
        }),
      ],
    });
    updateDocumentStatus(db, doc.id, "ready");

    const { server, baseUrl, toolOutputs } = await startToolCallMockServer({
      documentId: doc.id,
      pageToRead: 10,
    });
    const dataDir = join(process.cwd(), "data", `test-pi-${Date.now()}`);
    tempDirs.push(dataDir);
    const config = createTestConfig({ dataDir, withRerank: false });
    config.llm.chat.baseUrl = baseUrl;

    try {
      const clients = createMockClients({ embeddingDim: 8 });
      const vectorIndex = new VectorIndex(db);
      const retriever = new Retriever({ db, config, clients, vectorIndex });
      const ingest = new IngestService({
        db,
        config,
        embedding: clients.embedding,
        vectorIndex,
      });
      const factory = createPiChatEngineFactory({
        config,
        db,
        retriever,
        ingest,
        env: { TEST_CHAT_KEY: "mock-key" },
      });
      const engine = await factory({
        courseId: course.id,
        enableCourseSearch: false,
      });
      try {
        const result = await engine.run({
          systemPrompt: "测试系统提示",
          history: [],
          userMessage: "请看第 10 页",
        });

        expect(toolOutputs).toHaveLength(1);
        expect(toolOutputs[0]).toContain("文档：《08_文件系统.pdf》（第 10 / 25 页）");
        expect(toolOutputs[0]).toContain("chunkId=doc_os_v1_009");
        expect(result.toolHits?.map((h) => h.chunkId)).toEqual(["doc_os_v1_009"]);
        expect(result.toolHits?.[0]?.matchedBy).toBe("read_page");

        const validated = validateAnswer(
          {
            answer: "第 10 页介绍了写时复制机制。",
            citations: [{ chunkId: "doc_os_v1_009", quote: "写时复制从不原地覆写旧数据块" }],
          },
          result.toolHits ?? [],
        );
        expect(validated.grounding).toBe("grounded");
        expect(validated.refused).toBe(false);
        expect(validated.rejectedCitations).toEqual([]);
      } finally {
        await engine.dispose();
      }
    } finally {
      await closeServer(server);
    }
  }, 30_000);

  it("PiChatEngine 在 read_page 页码越界时向模型返回包含总页数的错误信息", async () => {
    const { db } = createTempDatabase();
    const course = createCourse(db, { id: "course_os2", name: "操作系统" });
    const doc = createDocument(db, {
      id: "doc_os2",
      courseId: course.id,
      title: "08_文件系统.pdf",
      kind: "pdf",
      sourcePath: "course_os2/raw/doc_os2.pdf",
      status: "ready",
      pageCount: 12,
    });
    setDocumentPageCount(db, doc.id, 12);

    const { server, baseUrl, toolOutputs } = await startToolCallMockServer({
      documentId: doc.id,
      pageToRead: 13,
    });
    const dataDir = join(process.cwd(), "data", `test-pi-oob-${Date.now()}`);
    tempDirs.push(dataDir);
    const config = createTestConfig({ dataDir, withRerank: false });
    config.llm.chat.baseUrl = baseUrl;

    try {
      const clients = createMockClients({ embeddingDim: 8 });
      const vectorIndex = new VectorIndex(db);
      const retriever = new Retriever({ db, config, clients, vectorIndex });
      const ingest = new IngestService({
        db,
        config,
        embedding: clients.embedding,
        vectorIndex,
      });
      const factory = createPiChatEngineFactory({
        config,
        db,
        retriever,
        ingest,
        env: { TEST_CHAT_KEY: "mock-key" },
      });
      const engine = await factory({
        courseId: course.id,
        enableCourseSearch: false,
      });
      try {
        await engine.run({
          systemPrompt: "测试系统提示",
          history: [],
          userMessage: "请看第 13 页",
        });
        expect(toolOutputs).toHaveLength(1);
        expect(toolOutputs[0]).toContain("共有 12 页");
        expect(toolOutputs[0]).toContain("第 13 页超出范围");
      } finally {
        await engine.dispose();
      }
    } finally {
      await closeServer(server);
    }
  }, 30_000);

  it("全链路：runtime stopReason=length 透传到 done.truncated、messages.stop_reason 与 answer.jsonl，且首引前截断不走拒答（ADR-016）", async () => {
    const { db } = createTempDatabase();
    const course = createCourse(db, { id: "course_trunc", name: "操作系统" });
    const doc = createDocument(db, {
      id: "doc_trunc",
      courseId: course.id,
      title: "08_文件系统.pdf",
      kind: "pdf",
      sourcePath: "course_trunc/raw/doc_trunc.pdf",
      status: "ready",
      pageCount: 5,
    });
    setDocumentPageCount(db, doc.id, 5);
    replaceVersion(db, {
      documentId: doc.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "doc_trunc_v1_000",
          ordinal: 0,
          pageStart: 1,
          pageEnd: 1,
          text: "超级块记录文件系统魔数、逻辑块大小与空闲块计数。",
        }),
      ],
    });
    updateDocumentStatus(db, doc.id, "ready");

    const server = createServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                reasoning_content: "先梳理整章结构……",
                content: "一、本章总体脉络（尚未写到第一处引用就被截断",
              },
            },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: "length" }],
          usage: {
            prompt_tokens: 200,
            completion_tokens: 4096,
            completion_tokens_details: { reasoning_tokens: 3211 },
            total_tokens: 4296,
          },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("无端口");
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    const dataDir = join(process.cwd(), "data", `test-pi-trunc-${Date.now()}`);
    tempDirs.push(dataDir);
    const config = createTestConfig({ dataDir, withRerank: false });
    config.llm.chat.baseUrl = baseUrl;

    try {
      const clients = createMockClients({ embeddingDim: 8 });
      const vectorIndex = new VectorIndex(db);
      const retriever = new Retriever({ db, config, clients, vectorIndex });
      const ingest = new IngestService({
        db,
        config,
        embedding: clients.embedding,
        vectorIndex,
      });
      const jsonlRecords: Array<{ channel: string; record: Record<string, unknown> }> = [];
      const factory = createPiChatEngineFactory({
        config,
        db,
        retriever,
        ingest,
        env: { TEST_CHAT_KEY: "mock-key" },
      });
      const chat = new ChatService({
        db,
        config,
        retriever,
        engineFactory: factory,
        jsonl: {
          write: (channel, record) => jsonlRecords.push({ channel, record }),
        },
      });

      const events: Array<{ event: string; data: unknown }> = [];
      await chat.streamAnswer(
        { courseId: course.id, message: "超级块记录了什么", groundingPolicy: "strict" },
        (event) => events.push(event),
      );

      const done = events.find((e) => e.event === "done") as
        | {
            event: "done";
            data: {
              answer: string;
              refused: boolean;
              truncated?: boolean;
              grounding: string;
              sessionId?: string;
            };
          }
        | undefined;
      expect(done).toBeDefined();
      expect(done?.data.truncated).toBe(true);
      expect(done?.data.refused).toBe(false);
      expect(done?.data.answer).toBe(TRUNCATED_COPY);
      expect(done?.data.answer).not.toBe(REFUSAL_COPY);

      const detail = chat.getSessionDetail(done!.data.sessionId!);
      expect(detail.messages[1]?.stopReason).toBe("length");

      const answerLog = jsonlRecords.find((r) => r.channel === "answer");
      expect(answerLog?.record.stopReason).toBe("length");
      expect(answerLog?.record.truncated).toBe(true);
      expect(answerLog?.record.refused).toBe(false);
      expect(answerLog?.record.usage).toMatchObject({
        outputTokens: 4096,
        reasoningTokens: 3211,
      });
    } finally {
      await closeServer(server);
    }
  }, 30_000);

  it("PiChatEngine 按 chatRole 分流 fastChat / smartChat 模型与思考参数，并透传 model 与 cacheReadTokens（ADR-023）", async () => {
    const { db } = createTempDatabase();
    const course = createCourse(db, { id: "course_roles", name: "操作系统" });
    const received: Array<{
      model?: string;
      thinking?: { type?: string };
      reasoning_effort?: string;
    }> = [];
    const server = createServer((req, res) => {
      void (async () => {
        const body = JSON.parse(await readBody(req)) as {
          model?: string;
          thinking?: { type?: string };
          reasoning_effort?: string;
        };
        received.push(body);
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "收到。" } }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: "stop" }],
            usage: {
              prompt_tokens: 400,
              prompt_cache_hit_tokens: 300,
              prompt_cache_miss_tokens: 100,
              completion_tokens: 10,
              total_tokens: 410,
            },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      })();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("无端口");
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    const dataDir = join(process.cwd(), "data", `test-pi-roles-${Date.now()}`);
    tempDirs.push(dataDir);
    const config = createTestConfig({ dataDir, withRerank: false });
    config.llm.chat.baseUrl = baseUrl;
    config.llm.chat.model = "deepseek-flash";
    config.llm.fastChat = { thinking: "off" };
    config.llm.smartChat = { model: "deepseek-v4-pro", thinking: "high" };

    try {
      const clients = createMockClients({ embeddingDim: 8 });
      const vectorIndex = new VectorIndex(db);
      const retriever = new Retriever({ db, config, clients, vectorIndex });
      const ingest = new IngestService({
        db,
        config,
        embedding: clients.embedding,
        vectorIndex,
      });
      const factory = createPiChatEngineFactory({
        config,
        db,
        retriever,
        ingest,
        env: { TEST_CHAT_KEY: "mock-key" },
      });

      const fastEngine = await factory({
        courseId: course.id,
        enableCourseSearch: false,
        chatRole: "fast",
      });
      try {
        const fastRes = await fastEngine.run({
          systemPrompt: "系统提示",
          history: [],
          userMessage: "常规问答",
        });
        expect(fastRes.model).toBe("deepseek-flash");
        expect(fastRes.usage).toMatchObject({ cacheReadTokens: 300 });
      } finally {
        await fastEngine.dispose();
      }

      const smartEngine = await factory({
        courseId: course.id,
        enableCourseSearch: false,
        chatRole: "smart",
      });
      try {
        const smartRes = await smartEngine.run({
          systemPrompt: "系统提示",
          history: [],
          userMessage: "复杂解题",
        });
        expect(smartRes.model).toBe("deepseek-v4-pro");
        expect(smartRes.usage).toMatchObject({ cacheReadTokens: 300 });
      } finally {
        await smartEngine.dispose();
      }

      expect(received).toHaveLength(2);
      expect(received[0]).toMatchObject({
        model: "deepseek-flash",
        thinking: { type: "disabled" },
      });
      expect(received[1]).toMatchObject({
        model: "deepseek-v4-pro",
        thinking: { type: "enabled" },
        reasoning_effort: "high",
      });
    } finally {
      await closeServer(server);
    }
  }, 30_000);

  it("applySimulatedEdits 精确应用多处替换并在匹配缺失或重复时报错", () => {
    const ok = applySimulatedEdits("# 标题\n旧行 A\n旧行 B\n", [
      { oldText: "旧行 A", newText: "新行 A" },
      { oldText: "旧行 B", newText: "新行 B" },
    ]);
    expect(ok).toEqual({ ok: true, content: "# 标题\n新行 A\n新行 B\n" });

    expect(applySimulatedEdits("abc", [{ oldText: "xyz", newText: "1" }]).ok).toBe(false);
    expect(applySimulatedEdits("dup\ndup", [{ oldText: "dup", newText: "1" }]).ok).toBe(false);
  });

  it("Pi tool_call 护栏（ADR-019 二期）：confirm-diff 拦截已有笔记 write/edit 生成提案并推 SSE，新建文件放行，且继续禁用 bash/powershell", async () => {
    const { db } = createTempDatabase();
    const course = createCourse(db, { id: "course_notes_guard", name: "数据库原理", domain: "course" });
    const dataDir = join(process.cwd(), "data", `test-pi-notes-guard-${Date.now()}`);
    tempDirs.push(dataDir);
    const config = createTestConfig({ dataDir, withRerank: false });

    const seenToolNames: string[][] = [];
    let callStep = 0;
    const toolPlan = [
      // 第 1 步：新建笔记 → 允许落盘
      {
        id: "call_w_new",
        name: "write",
        arguments: { path: "redis/new-note.md", content: "# 新笔记\n由 Agent 创建。\n" },
      },
      // 第 2 步：覆写已有笔记 → 拦截并生成 Diff 提案，原磁盘文件保持字节级不变
      {
        id: "call_w_existing",
        name: "write",
        arguments: { path: "mysql/mvcc.md", content: "# MVCC\n被 Agent 提议更新的新内容。\n" },
      },
      // 第 3 步：编辑已有笔记 → 拦截并生成 Diff 提案，原磁盘文件保持字节级不变
      {
        id: "call_e_existing",
        name: "edit",
        arguments: {
          path: "mysql/mvcc.md",
          edits: [{ oldText: "手写原版内容。", newText: "手写原版内容 + 补充 ReadView。" }],
        },
      },
    ];

    const server = createServer((req, res) => {
      void (async () => {
        const body = JSON.parse(await readBody(req)) as {
          tools?: Array<{ function?: { name?: string } }>;
        };
        const names = (body.tools ?? [])
          .map((t) => t.function?.name)
          .filter((name): name is string => typeof name === "string");
        seenToolNames.push(names);

        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });

        const nextTool = toolPlan[callStep];
        callStep += 1;
        if (nextTool) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: nextTool.id,
                        type: "function",
                        function: {
                          name: nextTool.name,
                          arguments: JSON.stringify(nextTool.arguments),
                        },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: {}, finish_reason: "tool_calls" }],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "已新建笔记并为已有笔记生成修改提案，请审核确认。" } }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: "stop" }],
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      })();
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("无端口");
    config.llm.chat.baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    try {
      const clients = createMockClients({ embeddingDim: 8 });
      const vectorIndex = new VectorIndex(db);
      const retriever = new Retriever({ db, config, clients, vectorIndex });
      const ingest = new IngestService({ db, config, embedding: clients.embedding, vectorIndex });
      const queue = new IngestQueue(ingest, db);
      const library = new LibraryService({ db, config, queue, ingest, vectorIndex });
      const notes = new NotesService({ db, config, library, queue });
      await notes.validateStartup();

      const originalContent = "# MVCC\n手写原版内容。\n";
      await notes.saveNote({
        mountId: "default",
        relativePath: "mysql/mvcc.md",
        content: originalContent,
      });

      const audits: ToolAuditRecord[] = [];
      const factory = createPiChatEngineFactory({
        config,
        db,
        retriever,
        ingest,
        notes,
        env: { TEST_CHAT_KEY: "mock-key" },
        onToolAudit: (record) => audits.push(record),
      });
      const chat = new ChatService({
        db,
        config,
        retriever,
        engineFactory: factory,
      });

      const events: Array<{ event: string; data: unknown }> = [];
      await chat.streamAnswer(
        { courseId: course.id, message: "帮我整理笔记" },
        (event) => events.push(event),
      );

      // 1. Pi 依然严格禁用 bash / powershell（ADR-019 第一步零退化）
      expect(seenToolNames.length).toBeGreaterThan(0);
      expect(seenToolNames[0]).toContain("write");
      expect(seenToolNames[0]).toContain("edit");
      expect(seenToolNames[0]).not.toContain("bash");
      expect(seenToolNames[0]).not.toContain("powershell");

      // 2. 新建笔记成功落盘
      const newDisk = await readFile(join(notes.defaultRootDir, "redis/new-note.md"), "utf8");
      expect(newDisk).toBe("# 新笔记\n由 Agent 创建。\n");

      // 3. 已有笔记在磁盘上字节级未被静默覆写
      const existingDisk = await readFile(join(notes.defaultRootDir, "mysql/mvcc.md"), "utf8");
      expect(existingDisk).toBe(originalContent);

      // 4. 数据库已生成 2 条 pending Diff 提案，且 SSE 推送了 2 条 note_proposal 事件
      const proposals = listNoteProposals(db, { status: "pending" });
      expect(proposals).toHaveLength(2);
      expect(proposals.every((p) => p.diffText.includes("--- a/mysql/mvcc.md"))).toBe(true);

      const sseProposals = events.filter((e) => e.event === "note_proposal");
      expect(sseProposals).toHaveLength(2);

      // 5. 审计日志记录了 2 次被拦截调用
      const blockedAudits = audits.filter((a) => a.blocked);
      expect(blockedAudits).toHaveLength(2);
      expect(blockedAudits.map((a) => a.toolName).sort()).toEqual(["edit", "write"]);
    } finally {
      await closeServer(server);
    }
  }, 30_000);

  it("Pi tool_call 护栏：auto-snapshot 模式覆写前自动落快照再放行落盘", async () => {
    const { db } = createTempDatabase();
    const course = createCourse(db, { id: "course_notes_auto", name: "数据库原理", domain: "course" });
    const dataDir = join(process.cwd(), "data", `test-pi-notes-auto-${Date.now()}`);
    tempDirs.push(dataDir);
    const config = createTestConfig({ dataDir, withRerank: false });
    config.notes.writeGuard = "auto-snapshot";

    let round = 0;
    const server = createServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      if (round === 0) {
        round += 1;
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_edit_auto",
                      type: "function",
                      function: {
                        name: "edit",
                        arguments: JSON.stringify({
                          path: "os/page.md",
                          edits: [{ oldText: "旧版页表笔记", newText: "新版多级页表笔记" }],
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: "tool_calls" }],
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "已自动备份并更新笔记。" } }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: "stop" }],
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("无端口");
    config.llm.chat.baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    try {
      const clients = createMockClients({ embeddingDim: 8 });
      const vectorIndex = new VectorIndex(db);
      const retriever = new Retriever({ db, config, clients, vectorIndex });
      const ingest = new IngestService({ db, config, embedding: clients.embedding, vectorIndex });
      const queue = new IngestQueue(ingest, db);
      const library = new LibraryService({ db, config, queue, ingest, vectorIndex });
      const notes = new NotesService({ db, config, library, queue });
      await notes.validateStartup();

      await notes.saveNote({
        mountId: "default",
        relativePath: "os/page.md",
        content: "# 页表\n旧版页表笔记\n",
      });

      const factory = createPiChatEngineFactory({
        config,
        db,
        retriever,
        ingest,
        notes,
        env: { TEST_CHAT_KEY: "mock-key" },
      });
      const engine = await factory({
        courseId: course.id,
        enableCourseSearch: false,
      });
      try {
        await engine.run({
          systemPrompt: "测试提示",
          history: [],
          userMessage: "更新页表笔记",
        });
      } finally {
        await engine.dispose();
      }

      const updatedDisk = await readFile(join(notes.defaultRootDir, "os/page.md"), "utf8");
      expect(updatedDisk).toContain("新版多级页表笔记");
      const snaps = listNoteSnapshots(db, { mountId: "default", relativePath: "os/page.md" });
      expect(snaps).toHaveLength(1);
      expect(snaps[0]?.reason).toBe("agent_write");
    } finally {
      await closeServer(server);
    }
  }, 30_000);

  it("194 块单页长实录调用 read_page(docId, 1) 单次最多返回 8 块并提示 chunkOffset 续读（I-29 / ADR-024）", async () => {
    const { db } = createTempDatabase();
    const course = createCourse(db, { id: "course_long_tr", name: "数据库系统" });
    const doc = createDocument(db, {
      id: "doc_long_tr",
      courseId: course.id,
      title: "第二讲完整实录.txt",
      kind: "transcript",
      sourcePath: "course_long_tr/raw/doc_long_tr.txt",
      status: "ready",
      pageCount: 1,
    });
    setDocumentPageCount(db, doc.id, 1);
    replaceVersion(db, {
      documentId: doc.id,
      courseId: course.id,
      version: 1,
      chunks: Array.from({ length: 194 }, (_, idx) =>
        makeChunk({
          id: `tr_chunk_${String(idx).padStart(3, "0")}`,
          ordinal: idx,
          pageStart: 1,
          pageEnd: 1,
          sourceKind: "transcript",
          text: `第 ${idx + 1} 段课堂口述内容：解释页布局与缓冲池替换机制。`,
        }),
      ),
    });
    updateDocumentStatus(db, doc.id, "ready");

    const toolOutputs: string[] = [];
    let round = 0;
    const server = createServer((req, res) => {
      void (async () => {
        const raw = await readBody(req);
        const body = JSON.parse(raw) as {
          messages?: Array<{ role: string; content: unknown }>;
        };
        for (const msg of body.messages ?? []) {
          if (msg.role === "tool") {
            const txt = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
            if (!toolOutputs.includes(txt)) toolOutputs.push(txt);
          }
        }
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        if (round === 0 || round === 1) {
          const offsetArgs = round === 0 ? {} : { chunkOffset: 8 };
          const callId = `call_rp_${round}`;
          round += 1;
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: callId,
                        type: "function",
                        function: {
                          name: "read_page",
                          arguments: JSON.stringify({
                            documentId: doc.id,
                            page: 1,
                            ...offsetArgs,
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "已按分页读完前 16 段实录。" } }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      })();
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("无端口");
    const dataDir = join(process.cwd(), "data", `test-pi-rp-page-${Date.now()}`);
    tempDirs.push(dataDir);
    const config = createTestConfig({ dataDir, withRerank: false });
    config.llm.chat.baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    try {
      const clients = createMockClients({ embeddingDim: 8 });
      const vectorIndex = new VectorIndex(db);
      const retriever = new Retriever({ db, config, clients, vectorIndex });
      const ingest = new IngestService({ db, config, embedding: clients.embedding, vectorIndex });
      const factory = createPiChatEngineFactory({
        config,
        db,
        retriever,
        ingest,
        env: { TEST_CHAT_KEY: "mock-key" },
      });
      const engine = await factory({
        courseId: course.id,
        enableCourseSearch: false,
      });
      try {
        const result = await engine.run({
          systemPrompt: "测试系统提示",
          history: [],
          userMessage: "请分页阅读实录",
        });

        expect(toolOutputs).toHaveLength(2);
        // 第 1 次 read_page(docId, 1)：返回 8 块（0..7），绝不返回全部 194 块，并提示 chunkOffset=8
        const firstChunkIds = toolOutputs[0]!.match(/chunkId=tr_chunk_\d{3}/gu) ?? [];
        expect(firstChunkIds).toHaveLength(8);
        expect(firstChunkIds[0]).toBe("chunkId=tr_chunk_000");
        expect(firstChunkIds[7]).toBe("chunkId=tr_chunk_007");
        expect(toolOutputs[0]).toContain("本页共 194 个片段");
        expect(toolOutputs[0]).toContain("chunkOffset=8");

        // 第 2 次 read_page(docId, 1, chunkOffset=8)：返回接下来 8 块（8..15）并提示 chunkOffset=16
        const secondChunkIds = toolOutputs[1]!.match(/chunkId=tr_chunk_\d{3}/gu) ?? [];
        expect(secondChunkIds).toHaveLength(8);
        expect(secondChunkIds[0]).toBe("chunkId=tr_chunk_008");
        expect(secondChunkIds[7]).toBe("chunkId=tr_chunk_015");
        expect(toolOutputs[1]).toContain("chunkOffset=16");

        // toolHits 仅记录实际返回给模型的 16 块
        expect(result.toolHits).toHaveLength(16);
      } finally {
        await engine.dispose();
      }
    } finally {
      await closeServer(server);
    }
  }, 30_000);

  it("P1.5 Stage 2（I-34 / ADR-025）：对话要求整理笔记时注入推荐目录与挂载源、阻止 read 读 PDF、支持 @mountId 读写并推送 Diff 提案", async () => {
    const { db } = createTempDatabase();
    const course = createCourse(db, { id: "course_notes_e2e", name: "操作系统", domain: "course" });
    const dataDir = join(process.cwd(), "data", `test-pi-notes-s2-${Date.now()}`);
    const extDir = join(dataDir, "ext-obsidian");
    tempDirs.push(dataDir);
    await mkdir(extDir, { recursive: true });
    await writeFile(join(extDir, "cow.md"), "# 写时复制\n旧版手写笔记。\n", "utf8");

    const config = createTestConfig({ dataDir, withRerank: false });
    config.notes.mounts = [
      { id: "obsidian", label: "个人笔记库", path: extDir, readOnly: false },
    ];

    const capturedPrompts: string[] = [];
    const toolOutputs: string[] = [];
    let step = 0;
    const toolPlan = [
      // 1. 尝试误用 read 读 PDF → 必须被拦并返回引导信息
      { id: "tc_pdf", name: "read", arguments: { path: "08_filesystem.pdf" } },
      // 2. 通过 @obsidian/cow.md 读取外部挂载笔记 → 映射到真实路径并读出内容
      { id: "tc_read_ext", name: "read", arguments: { path: "@obsidian/cow.md" } },
      // 3. 在推荐课程子目录新建笔记 → 直接落盘
      {
        id: "tc_new_course_note",
        name: "write",
        arguments: {
          path: "courses/操作系统/summary.md",
          content: "# 操作系统要点\n整理自对话总结。\n",
        },
      },
      // 4. 通过 @obsidian/cow.md 修改已有外部笔记 → 拦截并生成 Diff 提案且推送 SSE note_proposal
      {
        id: "tc_edit_ext",
        name: "edit",
        arguments: {
          path: "@obsidian/cow.md",
          edits: [{ oldText: "旧版手写笔记。", newText: "旧版手写笔记 + 缺页异常触发拷贝。" }],
        },
      },
    ];

    const server = createServer((req, res) => {
      void (async () => {
        const body = JSON.parse(await readBody(req)) as {
          messages?: Array<{ role: string; content: unknown }>;
        };
        if (step === 0) {
          capturedPrompts.push(
            (body.messages ?? [])
              .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
              .join("\n"),
          );
        }
        for (const msg of body.messages ?? []) {
          if (msg.role === "tool") {
            toolOutputs.push(
              typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content),
            );
          }
        }
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        const nextTool = toolPlan[step];
        step += 1;
        if (nextTool) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: nextTool.id,
                        type: "function",
                        function: {
                          name: nextTool.name,
                          arguments: JSON.stringify(nextTool.arguments),
                        },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: {}, finish_reason: "tool_calls" }],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.write(
          `data: ${JSON.stringify({
            choices: [
              { delta: { content: "已将要点整理进 courses/操作系统/summary.md，并为 @obsidian/cow.md 生成了 Diff 提案。" } },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: "stop" }],
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      })();
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("无端口");
    config.llm.chat.baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    try {
      const clients = createMockClients({ embeddingDim: 8 });
      const vectorIndex = new VectorIndex(db);
      const retriever = new Retriever({ db, config, clients, vectorIndex });
      const ingest = new IngestService({ db, config, embedding: clients.embedding, vectorIndex });
      const queue = new IngestQueue(ingest, db);
      const library = new LibraryService({ db, config, queue, ingest, vectorIndex });
      const notes = new NotesService({ db, config, library, queue });
      await notes.validateStartup();

      const factory = createPiChatEngineFactory({
        config,
        db,
        retriever,
        ingest,
        notes,
        env: { TEST_CHAT_KEY: "mock-key" },
      });
      const chat = new ChatService({
        db,
        config,
        retriever,
        notes,
        engineFactory: factory,
      });

      const events: Array<{ event: string; data: unknown }> = [];
      await chat.streamAnswer(
        { courseId: course.id, message: "把刚才讲的要点整理进笔记" },
        (e) => events.push(e),
      );

      // 1. Prompt 中正确注入了笔记工作区能力、推荐目录与 @obsidian 路径且无绝对路径泄露
      expect(capturedPrompts[0]).toContain("工具分工：");
      expect(capturedPrompts[0]).toContain("本课推荐笔记目录：courses/操作系统/");
      expect(capturedPrompts[0]).toContain("@obsidian/cow.md");
      expect(capturedPrompts[0]).not.toContain(extDir);

      // 2. 误读 PDF 被拦截，@obsidian/cow.md 成功读出原内容
      expect(toolOutputs.some((out) => out.includes("请使用 read_page 或 course_search"))).toBe(
        true,
      );
      expect(toolOutputs.some((out) => out.includes("旧版手写笔记"))).toBe(true);

      // 3. 新建课程笔记成功落盘
      const savedNew = await readFile(
        join(notes.defaultRootDir, "courses/操作系统/summary.md"),
        "utf8",
      );
      expect(savedNew).toContain("整理自对话总结");

      // 4. 修改 @obsidian/cow.md 生成 pending Diff 提案、推送 SSE note_proposal，且原文件保持未被静默覆写
      const extDisk = await readFile(join(extDir, "cow.md"), "utf8");
      expect(extDisk).toBe("# 写时复制\n旧版手写笔记。\n");
      const proposals = listNoteProposals(db, { status: "pending" });
      expect(proposals).toHaveLength(1);
      expect(proposals[0]).toMatchObject({
        mountId: "obsidian",
        relativePath: "cow.md",
      });
      expect(events.some((e) => e.event === "note_proposal")).toBe(true);
    } finally {
      await closeServer(server);
    }
  }, 30_000);
});
