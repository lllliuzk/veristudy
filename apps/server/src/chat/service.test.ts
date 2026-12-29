import { afterEach, describe, expect, it, vi } from "vitest";

import type { ChunkHit, Message, SseEvent } from "@study-agent/shared";

import {
  activateVersion,
  createCourse,
  createDocument,
  getConcept,
  getSessionCognitiveSummary,
  listMasteryEventsByConcept,
  replaceDocumentSummaries,
  replaceVersion,
  updateDocumentStatus,
  VectorIndex,
} from "../db/index.js";
import type { RoleClients } from "../llm/factory.js";
import { MockEmbeddingClient, MockLlmClient } from "../llm/mocks.js";
import type { JsonlLogger } from "../logging/jsonl.js";
import { MemoryService } from "../memory/service.js";
import { SessionSummaryQueue, SessionSummaryService } from "../memory/session-summary.js";
import { NOT_FOUND_NOTICE, REFUSAL_COPY, TRUNCATED_COPY } from "../retrieval/citation.js";
import { Retriever } from "../retrieval/retriever.js";
import { closeAllTempDatabases, createTempDatabase, makeChunk } from "../test-support/database.js";
import { createTestConfig } from "../test-support/config.js";
import { ChatService, selectChatRole } from "./service.js";
import type { ChatEngineFactory, ChatScope } from "./types.js";

const ANSWER =
  "梯度下降沿着负梯度方向更新参数。[[cite:ch_1|沿着负梯度方向更新参数]]";

const CHUNK_ONE_TEXT = "梯度下降沿着负梯度方向更新参数，学习率决定每一步的步长。";
const CHUNK_TWO_TEXT = "正则化用于抑制过拟合，常见做法包括 L1 与 L2 惩罚。";

const TOOL_HIT: ChunkHit = {
  chunkId: "ch_2",
  documentId: "doc_1",
  courseId: "course_1",
  documentTitle: "第一讲",
  pageStart: 1,
  pageEnd: 1,
  text: CHUNK_TWO_TEXT,
  score: 1,
  matchedBy: "rerank",
};

interface SetupOptions {
  answer?: string;
  /** 默认 true：引擎按 7 字符切片调用 onTextDelta，模拟真实流式。 */
  emitDeltas?: boolean;
  toolHits?: ChunkHit[];
  weakHitThreshold?: number;
  jsonl?: JsonlLogger;
  stopReason?: string;
  truncated?: boolean;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    reasoningTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    totalTokens: number;
    costUsd: number;
  };
}

function setup(options: SetupOptions = {}) {
  const { db } = createTempDatabase();
  const config = createTestConfig({ withRerank: false });
  config.retrieval.weakHitThreshold = options.weakHitThreshold ?? 1;
  const course = createCourse(db, { id: "course_1", name: "机器学习" });
  const document = createDocument(db, {
    id: "doc_1",
    courseId: course.id,
    title: "第一讲",
    kind: "markdown",
    sourcePath: `${course.id}/raw/doc_1.md`,
    status: "ready",
  });
  replaceVersion(db, {
    documentId: document.id,
    courseId: course.id,
    version: 1,
    chunks: [
      makeChunk({
        id: "ch_1",
        text: CHUNK_ONE_TEXT,
        pageStart: 2,
        sectionPath: "第一章 · 梯度下降",
        embedding: [1, 0],
      }),
      makeChunk({
        id: "ch_2",
        ordinal: 1,
        text: CHUNK_TWO_TEXT,
        pageStart: 1,
        sectionPath: "第二章 · 正则化",
        embedding: [0, 1],
      }),
    ],
  });
  updateDocumentStatus(db, document.id, "ready");

  const clients: RoleClients = {
    chat: new MockLlmClient(),
    embedding: new MockEmbeddingClient({
      dim: 2,
      vectors: { "梯度下降如何更新参数？": [1, 0] },
    }),
    rerank: null,
    warnings: [],
  };
  const vectorIndex = new VectorIndex(db);
  const retriever = new Retriever({ db, config, clients, vectorIndex });
  const scopes: ChatScope[] = [];
  const answer = options.answer ?? ANSWER;
  const engine = {
    run: async (input: {
      onTextDelta?: (delta: string) => void;
    }): Promise<{
      text: string;
      sessionId: string;
      toolHits?: ChunkHit[];
    }> => {
      if (options.emitDeltas !== false) {
        for (let index = 0; index < answer.length; index += 7) {
          input.onTextDelta?.(answer.slice(index, index + 7));
        }
      }
      return {
        text: answer,
        sessionId: "pi_session",
        ...(options.stopReason === undefined ? {} : { stopReason: options.stopReason }),
        ...(options.truncated === undefined ? {} : { truncated: options.truncated }),
        ...(options.toolHits === undefined ? {} : { toolHits: options.toolHits }),
        ...(options.usage === undefined ? {} : { usage: options.usage }),
      };
    },
    abort: () => undefined,
    dispose: async () => undefined,
  };
  const factory: ChatEngineFactory = async (scope) => {
    scopes.push(scope);
    return engine;
  };
  const service = new ChatService({
    db,
    config,
    retriever,
    engineFactory: factory,
    ...(options.jsonl === undefined ? {} : { jsonl: options.jsonl }),
  });
  return { db, config, course, service, retriever, scopes };
}

function recordJsonl(): { logger: JsonlLogger; records: { channel: string; record: Record<string, unknown> }[] } {
  const records: { channel: string; record: Record<string, unknown> }[] = [];
  return {
    records,
    logger: {
      write: (channel, record) => records.push({ channel, record }),
    },
  };
}

afterEach(() => {
  closeAllTempDatabases();
  vi.restoreAllMocks();
});

describe("ChatService", () => {
  it("真流式：token 先于 citation/done，标记不泄漏，done 携带权威正文", async () => {
    const { service, course } = setup();
    const events: SseEvent[] = [];
    await service.streamAnswer(
      { courseId: course.id, message: "梯度下降如何更新参数？" },
      (event) => events.push(event),
    );

    const names = events.map((event) => event.event);
    expect(names[0]).toBe("status");
    expect(names).toContain("sources");
    expect(names.at(-1)).toBe("done");

    const firstToken = names.indexOf("token");
    const firstCitation = names.indexOf("citation");
    expect(firstToken).toBeGreaterThan(-1);
    // 生成层流式：token 必须在校验产物（citation / done）之前出现。
    expect(firstToken).toBeLessThan(firstCitation);
    expect(firstToken).toBeLessThan(names.length - 1);

    const tokens = events
      .filter((event) => event.event === "token")
      .map((event) => event.data.text)
      .join("");
    // 修复隐藏流式重复推送 bug：流式已发过 delta 时，token 拼接必须恰好是一遍正文，不能重复两遍。
    expect(tokens).toBe("梯度下降沿着负梯度方向更新参数。");
    expect(tokens).not.toContain("[[cite:");

    const done = events.at(-1);
    if (done?.event !== "done") throw new Error("缺少 done");
    expect(done.data.grounding).toBe("grounded");
    expect(done.data.refused).toBe(false);
    expect(done.data.answer).toBe("梯度下降沿着负梯度方向更新参数。");

    const sessionId = done.data.sessionId;
    if (!sessionId) throw new Error("缺少 sessionId");
    const detail = service.getSessionDetail(sessionId);
    expect(detail.messages).toHaveLength(2);
    expect(detail.messages[1]?.content).toBe("梯度下降沿着负梯度方向更新参数。");
    expect(detail.messages[1]?.citations?.[0]?.chunkId).toBe("ch_1");
  });

  it("引擎没有事件流时退化为一次性回吐，正文仍然正确", async () => {
    const { service, course } = setup({ emitDeltas: false });
    const events: SseEvent[] = [];
    await service.streamAnswer(
      { courseId: course.id, message: "梯度下降如何更新参数？" },
      (event) => events.push(event),
    );
    const tokens = events
      .filter((event) => event.event === "token")
      .map((event) => event.data.text)
      .join("");
    expect(tokens).toContain("梯度下降沿着负梯度方向更新参数。");
    const done = events.at(-1);
    if (done?.event !== "done") throw new Error("缺少 done");
    expect(done.data.answer).toBe("梯度下降沿着负梯度方向更新参数。");
  });

  it("strict 模式下无有效引用的事实回答被替换为拒答，done.refused 为 true", async () => {
    const { service, course } = setup({
      answer: "梯度下降是一种优化算法，它在机器学习中很常用。",
    });
    const events: SseEvent[] = [];
    await service.streamAnswer(
      { courseId: course.id, message: "梯度下降是什么？", groundingPolicy: "strict" },
      (event) => events.push(event),
    );
    const done = events.at(-1);
    if (done?.event !== "done") throw new Error("缺少 done");
    expect(done.data.grounding).toBe("insufficient");
    expect(done.data.refused).toBe(true);
    // D-7：校验失败时下发最终拒答文案，前端据此覆盖已流式显示的原文。
    expect(done.data.answer).toBe(REFUSAL_COPY);
    const sessionId = done.data.sessionId;
    if (!sessionId) throw new Error("缺少 sessionId");
    const detail = service.getSessionDetail(sessionId);
    expect(detail.messages[1]?.content).toBe(REFUSAL_COPY);
    expect(detail.messages[1]?.citations).toEqual([]);
    expect(events.some((event) => event.event === "citation")).toBe(false);
  });

  it("allow-supplement 默认策略：无引用插入未找到声明且持久化 segments_json；部分引用标 partial（ADR-015）", async () => {
    const jsonl = recordJsonl();
    const { service, course } = setup({
      answer: "量子纠缠是量子力学中的非局域关联现象，常见于贝尔不等式实验。",
      jsonl: jsonl.logger,
    });
    const e1: SseEvent[] = [];
    await service.streamAnswer(
      { courseId: course.id, message: "什么是量子纠缠？" },
      (event) => e1.push(event),
    );
    const done1 = e1.at(-1);
    if (done1?.event !== "done" || !done1.data.sessionId) throw new Error("缺少 done1");
    expect(done1.data.refused).toBe(false);
    expect(done1.data.notFound).toBe(true);
    expect(done1.data.grounding).toBe("insufficient");
    expect(done1.data.answer.startsWith(`${NOT_FOUND_NOTICE}\n\n`)).toBe(true);
    expect(done1.data.segments?.map((seg) => seg.status)).toEqual(["structural", "uncited"]);

    const detail = service.getSessionDetail(done1.data.sessionId);
    expect(detail.messages[1]?.segments?.map((seg) => seg.status)).toEqual(["structural", "uncited"]);

    const log1 = jsonl.records.find((item) => item.channel === "answer");
    expect(log1?.record.groundingPolicy).toBe("allow-supplement");
    expect(log1?.record.notFound).toBe(true);
    expect(log1?.record.segmentStats).toEqual({ cited: 0, uncited: 1, structural: 1 });

    // 部分段落有引用 → partial，正文不被插入未找到声明
    const mixed = setup({
      answer:
        "梯度下降沿着负梯度方向更新参数。[[cite:ch_1|沿着负梯度方向更新参数]]\n\n实际工程中还可以结合学习率预热与动量优化来提升收敛稳定性。",
    });
    const e2: SseEvent[] = [];
    await mixed.service.streamAnswer(
      { courseId: mixed.course.id, message: "梯度下降如何更新参数？" },
      (event) => e2.push(event),
    );
    const done2 = e2.at(-1);
    if (done2?.event !== "done") throw new Error("缺少 done2");
    expect(done2.data.notFound).toBe(false);
    expect(done2.data.refused).toBe(false);
    expect(done2.data.grounding).toBe("partial");
    expect(done2.data.segments?.map((seg) => seg.status)).toEqual(["cited", "uncited"]);
  });

  it("direct 意图不检索，也不强制拒答", async () => {
    const { service, course, retriever } = setup({
      answer: "你好！我是课程学习助手，可以帮你复习课件内容。",
    });
    const search = vi.spyOn(retriever, "search");
    const events: SseEvent[] = [];
    await service.streamAnswer(
      { courseId: course.id, message: "你好" },
      (event) => events.push(event),
    );
    expect(search).not.toHaveBeenCalled();
    expect(events.some((event) => event.event === "sources")).toBe(false);
    const done = events.at(-1);
    if (done?.event !== "done") throw new Error("缺少 done");
    expect(done.data.refused).toBe(false);
    expect(done.data.answer).toBe("你好！我是课程学习助手，可以帮你复习课件内容。");
    expect(done.data.grounding).toBe("insufficient");
  });

  it("outline 意图走章节大纲，不触发混合检索", async () => {
    const { service, course, retriever } = setup({
      answer: "第二章讲的是正则化。[[cite:ch_2|正则化用于抑制过拟合]]",
    });
    const search = vi.spyOn(retriever, "search");
    const events: SseEvent[] = [];
    await service.streamAnswer(
      { courseId: course.id, message: "总结一下第二章的重点" },
      (event) => events.push(event),
    );
    expect(search).not.toHaveBeenCalled();
    const sources = events.find((event) => event.event === "sources");
    if (sources?.event !== "sources") throw new Error("缺少 sources");
    expect(sources.data.hits.map((hit) => hit.chunkId)).toEqual(["ch_1", "ch_2"]);
    expect(sources.data.hits.every((hit) => hit.matchedBy === "outline")).toBe(true);

    const done = events.at(-1);
    if (done?.event !== "done") throw new Error("缺少 done");
    expect(done.data.grounding).toBe("grounded");
    expect(done.data.refused).toBe(false);
  });

  it("强检索不注册 course_search，弱检索才注册（D-1）", async () => {
    const strong = setup();
    await strong.service.streamAnswer(
      { courseId: strong.course.id, message: "梯度下降如何更新参数？" },
      () => undefined,
    );
    expect(strong.scopes.at(-1)?.enableCourseSearch).toBe(false);

    const weak = setup({ weakHitThreshold: 5 });
    await weak.service.streamAnswer(
      { courseId: weak.course.id, message: "梯度下降如何更新参数？" },
      () => undefined,
    );
    expect(weak.scopes.at(-1)?.enableCourseSearch).toBe(true);
  });

  it("工具返回的 chunk 进入回合校验池，引用不被丢弃（I-03）", async () => {
    const { service, course, scopes } = setup({
      answer: "正则化用于抑制过拟合。[[cite:ch_2|正则化用于抑制过拟合]]",
      weakHitThreshold: 5,
      toolHits: [TOOL_HIT],
    });
    const events: SseEvent[] = [];
    await service.streamAnswer(
      { courseId: course.id, message: "梯度下降如何更新参数？" },
      (event) => events.push(event),
    );
    expect(scopes.at(-1)?.enableCourseSearch).toBe(true);
    const done = events.at(-1);
    if (done?.event !== "done") throw new Error("缺少 done");
    expect(done.data.grounding).toBe("grounded");
    expect(done.data.refused).toBe(false);
    const citation = events.find((event) => event.event === "citation");
    expect(citation?.data.citation.chunkId).toBe("ch_2");
  });

  it("answer.jsonl 记录意图、检索池、耗时与 token 成本（I-07）", async () => {
    const jsonl = recordJsonl();
    const { service, course } = setup({ jsonl: jsonl.logger });
    await service.streamAnswer(
      { courseId: course.id, message: "梯度下降如何更新参数？" },
      () => undefined,
    );
    const answerLog = jsonl.records.find((item) => item.channel === "answer");
    expect(answerLog).toBeDefined();
    expect(answerLog?.record.intent).toBe("retrieve");
    expect(answerLog?.record.hitChunkIds).toContain("ch_1");
    expect(answerLog?.record.citedChunkIds).toEqual(["ch_1"]);
    expect(answerLog?.record.firstTokenMs).toBeTypeOf("number");
    const timings = answerLog?.record.timings as Record<string, number>;
    expect(timings.generationMs).toBeTypeOf("number");
    expect(timings.totalMs).toBeTypeOf("number");
  });

  it("拒绝不属于当前课程的文档范围", async () => {
    const { service, course } = setup();
    await expect(
      service.streamAnswer(
        { courseId: course.id, message: "问题", documentIds: ["doc_other"] },
        () => undefined,
      ),
    ).rejects.toThrow(/文档不属于当前课程/);
  });

  it("拒绝不属于当前课程的会话", async () => {
    const { service, course } = setup();
    const session = service.createSession({ courseId: course.id });
    await expect(
      service.streamAnswer(
        { sessionId: session.id, courseId: "course_other", message: "问题" },
        () => undefined,
      ),
    ).rejects.toThrow(/课程不存在/);
  });

  it("空消息被拒绝", async () => {
    const { service, course } = setup();
    await expect(
      service.streamAnswer({ courseId: course.id, message: "   " }, () => undefined),
    ).rejects.toThrow(/消息不能为空/);
  });

  it("outline 展示文本被截断后，模型引用截断位置之后的原文仍校验通过（I-12 / ADR-012）", async () => {
    const tailQuote = "有序日志模式强制要求数据块先于元数据提交落盘";
    const longText = `${"铺垫说明文字。".repeat(45)}${tailQuote}，从而避免暴露旧块残留数据。`;
    const { db, config, course, retriever } = setup();
    replaceVersion(db, {
      documentId: "doc_1",
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "ch_long",
          ordinal: 0,
          pageStart: 5,
          pageEnd: 5,
          sectionPath: "第五节 日志模式",
          text: longText,
        }),
      ],
    });
    const service = new ChatService({
      db,
      config,
      retriever,
      engineFactory: async () => ({
        run: async ({ onTextDelta }) => {
          const reply = `有序日志兼顾性能与安全。[[cite:ch_long|${tailQuote}]]`;
          onTextDelta?.(reply);
          return { text: reply, sessionId: "pi_outline_long" };
        },
        abort: () => undefined,
        dispose: async () => undefined,
      }),
    });

    const events: SseEvent[] = [];
    await service.streamAnswer(
      { courseId: course.id, message: "这门课的大纲是什么" },
      (event) => events.push(event),
    );
    const sources = events.find((e) => e.event === "sources");
    if (sources?.event !== "sources") throw new Error("缺少 sources");
    // 展示用 hit 已被截断，不包含 300 字之后的 tailQuote
    expect(sources.data.hits[0]?.text).not.toContain(tailQuote);

    const done = events.at(-1);
    if (done?.event !== "done") throw new Error("缺少 done");
    expect(done.data.grounding).toBe("grounded");
    expect(done.data.refused).toBe(false);
    const citation = events.find((e) => e.event === "citation");
    expect(citation?.data.citation.chunkId).toBe("ch_long");
  });

  it("多文档课程问单章大纲时自动聚焦目标文档，并注入已索引文档清单（I-11 / I-14 / I-16）", async () => {
    const { db, config, course, retriever } = setup();
    const doc8 = createDocument(db, {
      id: "doc_8",
      courseId: course.id,
      title: "08_文件系统.pdf",
      kind: "pdf",
      sourcePath: `${course.id}/raw/doc_8.pdf`,
      status: "ready",
      pageCount: 45,
    });
    replaceVersion(db, {
      documentId: doc8.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "doc8_0",
          ordinal: 0,
          pageStart: 1,
          pageEnd: 1,
          text: "超级块记录文件系统全局元数据。",
        }),
        makeChunk({
          id: "doc8_1",
          ordinal: 1,
          pageStart: 45,
          pageEnd: 45,
          text: "写时复制通过原子切换根指针保证一致性。",
        }),
      ],
    });
    // 尚未完成首次入块的排队空文档（active_version 默认 1，但无 chunk）不应混入文档清单
    createDocument(db, {
      id: "doc_queued",
      courseId: course.id,
      title: "09_排队中空文档.pdf",
      kind: "pdf",
      sourcePath: `${course.id}/raw/doc_queued.pdf`,
      status: "queued",
    });

    let capturedSystemPrompt = "";
    let capturedUserMessage = "";
    const service = new ChatService({
      db,
      config,
      retriever,
      engineFactory: async () => ({
        run: async (runInput) => {
          capturedSystemPrompt = runInput.systemPrompt;
          capturedUserMessage = runInput.userMessage;
          const reply =
            "本章涵盖超级块与写时复制。[[cite:doc8_0|超级块记录文件系统全局元数据]][[cite:doc8_1|写时复制通过原子切换根指针保证一致性]]";
          runInput.onTextDelta?.(reply);
          return { text: reply, sessionId: "pi_focus" };
        },
        abort: () => undefined,
        dispose: async () => undefined,
      }),
    });

    const events: SseEvent[] = [];
    await service.streamAnswer(
      { courseId: course.id, message: "08节主要讲了什么" },
      (event) => events.push(event),
    );

    const sources = events.find((e) => e.event === "sources");
    if (sources?.event !== "sources") throw new Error("缺少 sources");
    // 自动聚焦到 doc_8，且无标题 PDF 的首尾页均被保留
    expect(sources.data.hits.map((h) => h.chunkId)).toEqual(["doc8_0", "doc8_1"]);
    // 静态全局已索引文档清单保留在 systemPrompt，且排除尚未索引的 doc_queued
    expect(capturedSystemPrompt).toContain("[课程文档清单]");
    expect(capturedSystemPrompt).toContain("《第一讲》");
    expect(capturedSystemPrompt).toContain("《08_文件系统.pdf》｜共 45 页");
    expect(capturedSystemPrompt).not.toContain("09_排队中空文档.pdf");
    // 单轮自动聚焦提示下沉到末条 user 消息动态块（ADR-023 第 2 条）
    expect(capturedSystemPrompt).not.toContain("当前大纲已自动聚焦到文档");
    expect(capturedUserMessage).toContain("当前大纲已自动聚焦到文档：《08_文件系统.pdf》");

    const done = events.at(-1);
    if (done?.event !== "done") throw new Error("缺少 done");
    expect(done.data.grounding).toBe("grounded");
    expect(done.data.refused).toBe(false);
  });

  it("输出上限截断（stopReason=length）：首引前截断不走拒答，已有引用降为 partial，落库 stopReason 并写入 answer.jsonl（ADR-016）", async () => {
    const jsonl = recordJsonl();
    const beforeCitation = setup({
      answer: "一、本章结构概览（尚未输出引用即被截断",
      stopReason: "length",
      truncated: true,
      usage: {
        inputTokens: 150,
        outputTokens: 4096,
        reasoningTokens: 3211,
        totalTokens: 4246,
        costUsd: 0.002,
      },
      jsonl: jsonl.logger,
    });
    const events1: SseEvent[] = [];
    await beforeCitation.service.streamAnswer(
      {
        courseId: beforeCitation.course.id,
        message: "梯度下降如何更新参数？",
        groundingPolicy: "strict",
      },
      (event) => events1.push(event),
    );
    const done1 = events1.at(-1);
    if (done1?.event !== "done") throw new Error("缺少 done");
    expect(done1.data.truncated).toBe(true);
    expect(done1.data.refused).toBe(false);
    expect(done1.data.answer).toBe(TRUNCATED_COPY);
    expect(done1.data.answer).not.toBe(REFUSAL_COPY);

    const detail1 = beforeCitation.service.getSessionDetail(done1.data.sessionId!);
    expect(detail1.messages[1]?.stopReason).toBe("length");

    const log1 = jsonl.records.find((item) => item.channel === "answer");
    expect(log1?.record.stopReason).toBe("length");
    expect(log1?.record.truncated).toBe(true);
    expect(log1?.record.usage).toMatchObject({ reasoningTokens: 3211 });

    // 已有有效引用后中途截断：保留已生成正文与引用，grounding 为 partial
    const afterCitation = setup({
      answer: `${ANSWER} 下面继续展开第三节`,
      stopReason: "length",
      truncated: true,
    });
    const events2: SseEvent[] = [];
    await afterCitation.service.streamAnswer(
      { courseId: afterCitation.course.id, message: "梯度下降如何更新参数？" },
      (event) => events2.push(event),
    );
    const done2 = events2.at(-1);
    if (done2?.event !== "done") throw new Error("缺少 done");
    expect(done2.data.truncated).toBe(true);
    expect(done2.data.refused).toBe(false);
    expect(done2.data.grounding).toBe("partial");
    expect(done2.data.answer).toBe("梯度下降沿着负梯度方向更新参数。 下面继续展开第三节");
    expect(events2.some((e) => e.event === "citation")).toBe(true);
  });

  it("outline 回合注入全页骨架、骨架 chunkId 进入校验池可引用、answer.jsonl 记录 outlinePageCoverage（ADR-017）", async () => {
    const jsonl = recordJsonl();
    const { db, config, course, retriever } = setup();
    const pdf = createDocument(db, {
      id: "doc_big",
      courseId: course.id,
      title: "10_分布式存储.pdf",
      kind: "pdf",
      sourcePath: `${course.id}/raw/doc_big.pdf`,
      status: "ready",
      pageCount: 5,
    });
    replaceVersion(db, {
      documentId: pdf.id,
      courseId: course.id,
      version: 1,
      chunks: Array.from({ length: 5 }, (_, idx) =>
        makeChunk({
          id: `big_p${idx + 1}`,
          ordinal: idx,
          pageStart: idx + 1,
          pageEnd: idx + 1,
          text: `主题${idx + 1}标题\n第 ${idx + 1} 页核心要点是数据分片与一致性协议。`,
        }),
      ),
    });

    let capturedPrompt = "";
    let capturedUser = "";
    const service = new ChatService({
      db,
      config,
      retriever,
      jsonl: jsonl.logger,
      engineFactory: async () => ({
        run: async (runInput) => {
          capturedPrompt = runInput.systemPrompt;
          capturedUser = runInput.userMessage;
          const reply =
            "第 4 页介绍了数据分片。[[cite:big_p4|第 4 页核心要点是数据分片与一致性协议]]";
          runInput.onTextDelta?.(reply);
          return { text: reply, sessionId: "pi_skel" };
        },
        abort: () => undefined,
        dispose: async () => undefined,
      }),
    });

    const events: SseEvent[] = [];
    await service.streamAnswer(
      { courseId: course.id, documentIds: [pdf.id], message: "这份课件讲了什么？" },
      (event) => events.push(event),
    );

    expect(capturedPrompt).not.toContain("[课程全页标题骨架");
    expect(capturedUser).toContain("[课程全页标题骨架");
    expect(capturedUser).toContain("p4 主题4标题 (chunkId=big_p4)");
    const done = events.at(-1);
    if (done?.event !== "done") throw new Error("缺少 done");
    expect(done.data.grounding).toBe("grounded");
    expect(done.data.refused).toBe(false);

    const log = jsonl.records.find((item) => item.channel === "answer");
    expect(log?.record.outlinePageCoverage).toBe(1);
  });

  it("多轮追问（follow_up）与续写（continue）沿用上一轮 evidence_json 且不再使用 allowUncited（ADR-018 / ADR-016）", async () => {
    const jsonl = recordJsonl();
    const { db, config, course, retriever } = setup();
    const replies = [
      // 第 1 轮：截断前已命中 ch_1
      { text: "先概述梯度下降的方向（截断", stopReason: "length", truncated: true },
      // 第 2 轮：“继续”续写，引用上一轮的 ch_1
      { text: "接着上文，学习率决定每一步的步长。[[cite:ch_1|学习率决定每一步的步长]]" },
      // 第 3 轮：“为什么”短追问，引用 ch_1
      { text: "因为沿着负梯度方向更新参数能降低损失。[[cite:ch_1|沿着负梯度方向更新参数]]" },
      // 第 4 轮：“再说说”短追问，未给引用 → 沿用证据后不再 allowUncited，strict 下应拒答
      { text: "这是一句没有任何引用的补充解释。" },
    ];
    let turn = 0;
    const searchSpy = vi.spyOn(retriever, "search");
    const service = new ChatService({
      db,
      config,
      retriever,
      jsonl: jsonl.logger,
      engineFactory: async () => ({
        run: async ({ onTextDelta }) => {
          const item = replies[turn++]!;
          onTextDelta?.(item.text);
          return {
            text: item.text,
            sessionId: `pi_turn_${turn}`,
            ...(item.stopReason ? { stopReason: item.stopReason } : {}),
            ...(item.truncated ? { truncated: item.truncated } : {}),
          };
        },
        abort: () => undefined,
        dispose: async () => undefined,
      }),
    });

    // 第 1 轮提问
    const e1: SseEvent[] = [];
    await service.streamAnswer(
      { courseId: course.id, message: "梯度下降如何更新参数？" },
      (event) => e1.push(event),
    );
    const done1 = e1.at(-1);
    if (done1?.event !== "done" || !done1.data.sessionId) throw new Error("缺少 done1");
    const sessionId = done1.data.sessionId;
    expect(done1.data.truncated).toBe(true);
    expect(searchSpy).toHaveBeenCalledTimes(1);

    // 验证 evidence_json 已持久化
    const detailAfter1 = service.getSessionDetail(sessionId);
    expect(detailAfter1.messages[1]?.evidenceChunkIds).toContain("ch_1");

    // 第 2 轮：“继续”续写，不重新检索但能引用上一轮 ch_1
    const e2: SseEvent[] = [];
    await service.streamAnswer({ sessionId, courseId: course.id, message: "继续" }, (e) => e2.push(e));
    expect(searchSpy).toHaveBeenCalledTimes(1);
    const done2 = e2.at(-1);
    if (done2?.event !== "done") throw new Error("缺少 done2");
    expect(done2.data.grounding).toBe("grounded");
    expect(done2.data.refused).toBe(false);
    expect(e2.some((e) => e.event === "citation" && e.data.citation.chunkId === "ch_1")).toBe(true);

    // 第 3 轮：“为什么？”短追问，不重新检索但引用上一轮 ch_1 通过校验
    const e3: SseEvent[] = [];
    await service.streamAnswer({ sessionId, courseId: course.id, message: "为什么？" }, (e) => e3.push(e));
    expect(searchSpy).toHaveBeenCalledTimes(1);
    const done3 = e3.at(-1);
    if (done3?.event !== "done") throw new Error("缺少 done3");
    expect(done3.data.grounding).toBe("grounded");
    expect(done3.data.refused).toBe(false);

    // 第 4 轮：“再说说”短追问有上一轮证据但未给引用 → 不再 allowUncited（strict 拒答 / allow-supplement 插未找到声明）
    const e4: SseEvent[] = [];
    await service.streamAnswer(
      { sessionId, courseId: course.id, message: "再说说", groundingPolicy: "strict" },
      (e) => e4.push(e),
    );
    const done4 = e4.at(-1);
    if (done4?.event !== "done") throw new Error("缺少 done4");
    expect(done4.data.refused).toBe(true);
  });

  it("上一轮 chunk 被 reindex 换版本后自动跳过不崩溃，回退原 direct 行为（ADR-018）", async () => {
    const { db, config, course, retriever } = setup();
    let call = 0;
    const service = new ChatService({
      db,
      config,
      retriever,
      engineFactory: async () => ({
        run: async ({ onTextDelta }) => {
          call += 1;
          const reply =
            call === 1
              ? ANSWER
              : "文档刚重建过索引，我可以帮你重新查一下。";
          onTextDelta?.(reply);
          return { text: reply, sessionId: `pi_reindex_${call}` };
        },
        abort: () => undefined,
        dispose: async () => undefined,
      }),
    });

    const e1: SseEvent[] = [];
    await service.streamAnswer(
      { courseId: course.id, message: "梯度下降如何更新参数？" },
      (e) => e1.push(e),
    );
    const done1 = e1.at(-1);
    if (done1?.event !== "done" || !done1.data.sessionId) throw new Error("缺少 done1");

    // 模拟文档 reindex 切换到 version 2（旧 ch_1 / ch_2 不再属于 active_version）
    replaceVersion(db, {
      documentId: "doc_1",
      courseId: course.id,
      version: 2,
      chunks: [
        makeChunk({
          id: "ch_v2_only",
          ordinal: 0,
          text: "新版本内容。",
        }),
      ],
    });
    activateVersion(db, "doc_1", 2);

    const e2: SseEvent[] = [];
    await service.streamAnswer(
      { sessionId: done1.data.sessionId, courseId: course.id, message: "为什么？" },
      (e) => e2.push(e),
    );
    const done2 = e2.at(-1);
    if (done2?.event !== "done") throw new Error("缺少 done2");
    // 旧 chunk 已被安全跳过，因上一轮无可用证据维持原 direct 放行行为
    expect(done2.data.refused).toBe(false);
    expect(done2.data.answer).toContain("重新查一下");
  });

  it("含指代词的 retrieve 追问使用补全后的 query 检索，校验池并入上一轮证据并写日志哈希（ADR-018）", async () => {
    const jsonl = recordJsonl();
    const { db, config, course, retriever } = setup();
    const searchSpy = vi.spyOn(retriever, "search");
    let turn = 0;
    const service = new ChatService({
      db,
      config,
      retriever,
      jsonl: jsonl.logger,
      engineFactory: async () => ({
        run: async ({ onTextDelta }) => {
          turn += 1;
          const reply =
            turn === 1
              ? ANSWER
              : "梯度下降更新参数，而正则化用于抑制过拟合。[[cite:ch_1|沿着负梯度方向更新参数]][[cite:ch_2|正则化用于抑制过拟合]]";
          onTextDelta?.(reply);
          return { text: reply, sessionId: `pi_condense_${turn}` };
        },
        abort: () => undefined,
        dispose: async () => undefined,
      }),
    });

    const e1: SseEvent[] = [];
    await service.streamAnswer(
      { courseId: course.id, message: "梯度下降如何更新参数？" },
      (e) => e1.push(e),
    );
    const done1 = e1.at(-1);
    if (done1?.event !== "done" || !done1.data.sessionId) throw new Error("缺少 done1");

    const e2: SseEvent[] = [];
    await service.streamAnswer(
      {
        sessionId: done1.data.sessionId,
        courseId: course.id,
        message: "它和正则化在训练中分别起什么作用？",
      },
      (e) => e2.push(e),
    );
    expect(searchSpy).toHaveBeenCalledTimes(2);
    const secondQuery = searchSpy.mock.calls[1]?.[0]?.query ?? "";
    expect(secondQuery).toContain("梯度下降如何更新参数？");
    expect(secondQuery).toContain("它和正则化在训练中分别起什么作用？");

    const done2 = e2.at(-1);
    if (done2?.event !== "done") throw new Error("缺少 done2");
    expect(done2.data.grounding).toBe("grounded");
    expect(done2.data.refused).toBe(false);

    const secondLog = jsonl.records.filter((r) => r.channel === "answer")[1];
    expect(secondLog?.record.condensed).toBe(true);
    expect(secondLog?.record.condensedQueryHash).toBeTypeOf("string");
    // 日志不泄露明文 query
    expect(JSON.stringify(secondLog?.record)).not.toContain("分别起什么作用");
  });

  it("solve 模式强制走 retrieve、用题干检索、注入解题指令与题目分隔符并持久化 mode（Stage 4）", async () => {
    const jsonl = recordJsonl();
    const { db, config, course, retriever } = setup();
    const searchSpy = vi.spyOn(retriever, "search");
    let capturedSystem = "";
    let capturedUser = "";

    const service = new ChatService({
      db,
      config,
      retriever,
      jsonl: jsonl.logger,
      engineFactory: async () => ({
        run: async ({ systemPrompt, userMessage, onTextDelta }) => {
          capturedSystem = systemPrompt;
          capturedUser = userMessage;
          const reply = [
            "### 题目条件",
            "已知损失函数可微，需要确定参数更新方向。",
            "",
            "### 课件依据核对",
            "梯度下降通过计算梯度并沿着负梯度方向更新参数。[[cite:ch_1|沿着负梯度方向更新参数]]",
            "",
            "### 分步解答",
            "第一步，对参数求偏导得到梯度；第二步，按负梯度方向迭代更新即可降低损失。[[cite:ch_1|沿着负梯度方向更新参数]]",
          ].join("\n");
          onTextDelta?.(reply);
          return { text: reply, sessionId: "pi_solve_1" };
        },
        abort: () => undefined,
        dispose: async () => undefined,
      }),
    });

    // 先跑一轮普通聊天，验证 solve 模式下一轮含“其”的短题干不会被上一轮 query 污染
    const e0: SseEvent[] = [];
    await service.streamAnswer(
      { courseId: course.id, message: "正则化的作用是什么？" },
      (e) => e0.push(e),
    );
    const done0 = e0.at(-1);
    if (done0?.event !== "done" || !done0.data.sessionId) throw new Error("缺少 done0");

    // 刻意用含“总结”“这门课”和指代词“其”的题干，验证不会被判成 outline 且直接使用题干检索
    const problemStem = "综合题：总结这门课中梯度下降的方法，并求其更新方向。";
    const events: SseEvent[] = [];
    await service.streamAnswer(
      {
        sessionId: done0.data.sessionId,
        courseId: course.id,
        message: problemStem,
        mode: "solve",
      },
      (e) => events.push(e),
    );

    expect(searchSpy).toHaveBeenCalledTimes(2);
    expect(searchSpy.mock.calls[1]?.[0]?.query).toBe(problemStem);
    expect(capturedSystem).toContain("[解题模式指令]");
    expect(capturedUser).toContain("<<<PROBLEM_STATEMENT_BEGIN>>>");
    expect(capturedUser).toContain(problemStem);
    expect(capturedUser).toContain("<<<PROBLEM_STATEMENT_END>>>");

    const done = events.at(-1);
    if (done?.event !== "done") throw new Error("缺少 done");
    expect(done.data.mode).toBe("solve");
    expect(done.data.refused).toBe(false);
    expect(done.data.notFound).toBe(false);
    expect(events.some((e) => e.event === "citation" && e.data.citation.chunkId === "ch_1")).toBe(
      true,
    );

    // 验证落库 messages 保留 mode="solve"，且用户输入落库为干净题干（不含内部包装分隔符）
    const stored = service.getSessionDetail(done0.data.sessionId).messages;
    const solveUser = stored[2];
    const solveAssistant = stored[3];
    expect(solveUser?.mode).toBe("solve");
    expect(solveUser?.content).toBe(problemStem);
    expect(solveAssistant?.mode).toBe("solve");

    const solveLog = jsonl.records.filter((r) => r.channel === "answer")[1];
    expect(solveLog?.record.mode).toBe("solve");
    expect(solveLog?.record.intent).toBe("retrieve");
    expect(solveLog?.record.intentReason).toBe("solve_mode");
  });

  it("solve 模式遇到超出课件范围的题目：allow-supplement 插入未找到声明并标注课件外推导未验证，strict 拒答（Stage 4）", async () => {
    const { db, config, course, retriever } = setup();
    const service = new ChatService({
      db,
      config,
      retriever,
      engineFactory: async () => ({
        run: async ({ onTextDelta }) => {
          const reply = [
            "### 题目条件",
            "求群论中拉格朗日定理在有限群子群阶数上的推论。",
            "",
            "### 分步解答",
            "由群的陪集分解可知，子群的阶整除母群的阶，因此任一元素的阶也整除群的阶。",
          ].join("\n");
          onTextDelta?.(reply);
          return { text: reply, sessionId: "pi_solve_out" };
        },
        abort: () => undefined,
        dispose: async () => undefined,
      }),
    });

    // allow-supplement（默认）：插入“课件中未找到”声明，课件外推导标为 uncited
    const eSupp: SseEvent[] = [];
    await service.streamAnswer(
      {
        courseId: course.id,
        message: "用拉格朗日定理证明有限群元素阶整除群阶",
        mode: "solve",
        groundingPolicy: "allow-supplement",
      },
      (e) => eSupp.push(e),
    );
    const doneSupp = eSupp.at(-1);
    if (doneSupp?.event !== "done") throw new Error("缺少 doneSupp");
    expect(doneSupp.data.mode).toBe("solve");
    expect(doneSupp.data.notFound).toBe(true);
    expect(doneSupp.data.refused).toBe(false);
    expect(doneSupp.data.answer).toContain("课件中未找到");
    expect(doneSupp.data.segments?.some((seg) => seg.status === "uncited")).toBe(true);

    // strict：依据不足时拒答
    const eStrict: SseEvent[] = [];
    await service.streamAnswer(
      {
        courseId: course.id,
        message: "用拉格朗日定理证明有限群元素阶整除群阶",
        mode: "solve",
        groundingPolicy: "strict",
      },
      (e) => eStrict.push(e),
    );
    const doneStrict = eStrict.at(-1);
    if (doneStrict?.event !== "done") throw new Error("缺少 doneStrict");
    expect(doneStrict.data.refused).toBe(true);
    expect(doneStrict.data.grounding).toBe("insufficient");
  });

  it("快/慢角色确定性路由：chat/outline/direct 走 fast，solve 或 thinking=smart 走 smart，answer.jsonl 记录 chatRole/model/cacheReadTokens（ADR-023）", async () => {
    expect(selectChatRole({ intent: "direct", mode: "chat" })).toBe("fast");
    expect(selectChatRole({ intent: "outline", mode: "chat" })).toBe("fast");
    expect(selectChatRole({ intent: "retrieve", mode: "chat" })).toBe("fast");
    expect(selectChatRole({ intent: "retrieve", mode: "solve" })).toBe("smart");
    expect(selectChatRole({ intent: "retrieve", mode: "chat", requestedThinking: "smart" })).toBe(
      "smart",
    );
    expect(selectChatRole({ intent: "retrieve", mode: "solve", requestedThinking: "fast" })).toBe(
      "fast",
    );

    const jsonl = recordJsonl();
    const { service, config, course, scopes } = setup({
      jsonl: jsonl.logger,
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 640,
        cacheWriteTokens: 32,
        totalTokens: 792,
        costUsd: 0.001,
      },
    });
    config.llm.fastChat = { model: "fast-model", thinking: "off" };
    config.llm.smartChat = { model: "smart-model", thinking: "high" };

    // 1. direct 寒暄 → fast
    await service.streamAnswer({ courseId: course.id, message: "你好" }, () => undefined);
    // 2. outline 大纲 → fast
    await service.streamAnswer({ courseId: course.id, message: "这门课讲了什么" }, () => undefined);
    // 3. 常规 chat retrieve → fast
    await service.streamAnswer(
      { courseId: course.id, message: "梯度下降如何更新参数？" },
      () => undefined,
    );
    // 4. solve 模式 → smart
    await service.streamAnswer(
      { courseId: course.id, message: "请证明梯度下降收敛条件", mode: "solve" },
      () => undefined,
    );
    // 5. 常规 chat + 显式 thinking="smart" → smart
    await service.streamAnswer(
      { courseId: course.id, message: "梯度下降如何更新参数？", thinking: "smart" },
      () => undefined,
    );

    expect(scopes.map((scope) => scope.chatRole)).toEqual([
      "fast",
      "fast",
      "fast",
      "smart",
      "smart",
    ]);

    const answerLogs = jsonl.records.filter((r) => r.channel === "answer");
    expect(answerLogs).toHaveLength(5);
    expect(answerLogs.map((r) => r.record.chatRole)).toEqual([
      "fast",
      "fast",
      "fast",
      "smart",
      "smart",
    ]);
    expect(answerLogs.map((r) => r.record.model)).toEqual([
      "fast-model",
      "fast-model",
      "fast-model",
      "smart-model",
      "smart-model",
    ]);
    expect(answerLogs[0]?.record.usage).toMatchObject({
      cacheReadTokens: 640,
      cacheWriteTokens: 32,
    });
  });

  it("outline 档注入 W1 派生摘要导航并记录 usedSummaryTree=true，且硬隔离校验池拦截摘要概括句伪造引用（ADR-014）", async () => {
    const jsonl = recordJsonl();
    const { db, config, course, retriever } = setup();
    replaceDocumentSummaries(db, {
      documentId: "doc_1",
      courseId: course.id,
      version: 1,
      nodes: [
        {
          id: "sum_doc_overview",
          level: "document",
          ordinal: 0,
          title: "第一讲",
          pageStart: 1,
          pageEnd: 2,
          text: "这是仅供导航的派生高度凝练总览句。",
          citations: [
            {
              chunkId: "ch_1",
              documentId: "doc_1",
              courseId: course.id,
              documentTitle: "第一讲",
              pageStart: 2,
              pageEnd: 2,
              quote: "梯度下降沿着负梯度方向更新参数",
            },
          ],
          chunkIds: ["ch_1"],
        },
        {
          id: "sum_sec_0",
          level: "section",
          ordinal: 0,
          title: "第一章 · 梯度下降",
          pageStart: 2,
          pageEnd: 2,
          text: "- 派生概括：优化器通过梯度迭代降低经验风险。",
          citations: [
            {
              chunkId: "ch_1",
              documentId: "doc_1",
              courseId: course.id,
              documentTitle: "第一讲",
              pageStart: 2,
              pageEnd: 2,
              quote: "梯度下降沿着负梯度方向更新参数",
            },
          ],
          chunkIds: ["ch_1"],
        },
      ],
    });

    let capturedUser = "";
    const service = new ChatService({
      db,
      config,
      retriever,
      jsonl: jsonl.logger,
      engineFactory: async () => ({
        run: async ({ userMessage, onTextDelta }) => {
          capturedUser = userMessage;
          // 刻意混合：1 条拿摘要节点 ID 伪造 + 1 条拿真实 chunkId 但引用派生概括句（不在原文中）+ 1 条真实原文引用
          const reply = [
            "整讲概括了优化方法。[[cite:sum_doc_overview|这是仅供导航的派生高度凝练总览句]]",
            "还概括了优化器原理。[[cite:ch_1|派生概括：优化器通过梯度迭代降低经验风险]]",
            "原文明确提到参数沿负梯度方向更新。[[cite:ch_1|梯度下降沿着负梯度方向更新参数]]",
          ].join("\n\n");
          onTextDelta?.(reply);
          return { text: reply, sessionId: "pi_w1_outline" };
        },
        abort: () => undefined,
        dispose: async () => undefined,
      }),
    });

    const events: SseEvent[] = [];
    await service.streamAnswer(
      { courseId: course.id, message: "这门课讲了什么？" },
      (event) => events.push(event),
    );

    expect(capturedUser).toContain("[课程章节内容概览（派生导航");
    expect(capturedUser).toContain("这是仅供导航的派生高度凝练总览句");

    const citations = events
      .filter((e) => e.event === "citation")
      .map((e) => e.data.citation);
    // 只有第 3 条真实原文引用通过校验；摘要节点 ID 与派生概括句均被拦截丢弃！
    expect(citations).toHaveLength(1);
    expect(citations[0]?.chunkId).toBe("ch_1");
    expect(citations[0]?.quote).toBe("梯度下降沿着负梯度方向更新参数");

    const answerLog = jsonl.records.find((r) => r.channel === "answer");
    expect(answerLog?.record.usedSummaryTree).toBe(true);
    expect((answerLog?.record.rejectedCitations as unknown[]).length).toBe(2);
  });

  it("coach 隐藏引导阶段屏蔽 sources、不提前流式泄底、Critic 重写后输出并持久化状态；reveal 逃生阀恢复 sources 与严格引用校验（ADR-020）", async () => {
    const { db, config, retriever, course } = setup();
    const jsonl = recordJsonl();
    const scopes: ChatScope[] = [];

    let criticCall = 0;
    const fastChat = {
      role: "chat" as const,
      model: "mock-fast-critic",
      async chat() {
        criticCall += 1;
        if (criticCall === 1) {
          return {
            content: JSON.stringify({
              pass: false,
              violations: ["answer_leakage"],
              studentAssessment: "asking_question",
              shouldAdvanceTo: "diagnose",
              reason: "直接泄露了负梯度更新公式",
            }),
          };
        }
        if (criticCall === 2) {
          return {
            content: "我们先从直觉出发：如果你站在山坡上想最快下到谷底，应该朝哪个方向迈步？",
          };
        }
        return {
          content: JSON.stringify({
            pass: true,
            violations: [],
            studentAssessment: "asking_question",
            shouldAdvanceTo: "diagnose",
            reason: "ok",
          }),
        };
      },
      async *chatStream() {
        yield { type: "done" as const };
      },
    };

    let engineCall = 0;
    const service = new ChatService({
      db,
      config,
      retriever,
      chatClient: fastChat,
      jsonl: jsonl.logger,
      engineFactory: async (scope) => {
        scopes.push(scope);
        engineCall += 1;
        const callNo = engineCall;
        return {
          run: async ({ onTextDelta }) => {
            if (callNo === 1) {
              // 模拟主模型在隐藏阶段违规泄露标准答案并试图流式推送
              const leakyDraft =
                "标准答案：梯度下降沿着负梯度方向更新参数。[[cite:ch_1|沿着负梯度方向更新参数]]";
              onTextDelta?.(leakyDraft);
              return { text: leakyDraft, sessionId: "pi_coach_1" };
            }
            // 第 2 轮 reveal：混合 1 条合法引用与 1 条伪造引用
            const revealAnswer =
              "梯度下降沿负梯度方向更新。[[cite:ch_1|沿着负梯度方向更新参数]][[cite:ch_fake|伪造摘句]]";
            onTextDelta?.(revealAnswer);
            return { text: revealAnswer, sessionId: "pi_coach_2" };
          },
          abort: () => undefined,
          dispose: async () => undefined,
        };
      },
    });

    // 第 1 轮：隐藏引导阶段
    const turn1Events: SseEvent[] = [];
    await service.streamAnswer(
      { courseId: course.id, message: "梯度下降如何更新参数？", mode: "coach" },
      (event) => turn1Events.push(event),
    );

    // ADR-025 / I-33：隐藏引导短回合默认采用低思考开销 fast 角色，逃生阀复盘保持 smart 角色
    expect(scopes[0]?.chatRole).toBe("fast");
    // 隐藏阶段严禁下发 sources 原文与 citation，且不得提前流式输出泄底草稿
    expect(turn1Events.some((e) => e.event === "sources")).toBe(false);
    expect(turn1Events.some((e) => e.event === "citation")).toBe(false);
    expect(
      turn1Events.some((e) => e.event === "status" && e.data.phase === "critiquing"),
    ).toBe(true);

    const turn1Tokens = turn1Events
      .filter((e) => e.event === "token")
      .map((e) => e.data.text)
      .join("");
    expect(turn1Tokens).not.toContain("标准答案");
    expect(turn1Tokens).toContain("应该朝哪个方向迈步？");

    const turn1CoachState = turn1Events.find((e) => e.event === "coach_state");
    expect(turn1CoachState?.event).toBe("coach_state");
    if (turn1CoachState?.event === "coach_state") {
      expect(turn1CoachState.data).toMatchObject({
        stage: "diagnose",
        revealCitations: false,
        usedEscapeHatch: false,
      });
    }

    const turn1Done = turn1Events.find((e) => e.event === "done");
    expect(turn1Done?.event).toBe("done");
    const sessionId =
      turn1Done?.event === "done" ? (turn1Done.data.sessionId ?? "") : "";
    expect(sessionId).toBeTruthy();
    if (turn1Done?.event === "done") {
      expect(turn1Done.data.mode).toBe("coach");
      expect(turn1Done.data.notFound).toBe(false);
      expect(turn1Done.data.refused).toBe(false);
      expect(turn1Done.data.coachMeta).toMatchObject({
        stage: "diagnose",
        nextStage: "diagnose",
        action: "answer",
        revealCitations: false,
        criticPassedFirstTry: false,
        criticRewrites: 1,
        fallbackUsed: false,
      });
    }

    expect(service.getCoachState(sessionId)).toMatchObject({
      sessionId,
      stage: "diagnose",
      usedEscapeHatch: false,
      lastOutcome: null,
    });

    // 第 2 轮：自然语言逃生阀“直接看解析” → 恢复 sources + 严格引用校验（丢弃伪造引用）
    const turn2Events: SseEvent[] = [];
    await service.streamAnswer(
      {
        sessionId,
        courseId: course.id,
        message: "直接看解析",
        mode: "coach",
      },
      (event) => turn2Events.push(event),
    );

    expect(turn2Events.some((e) => e.event === "sources")).toBe(true);
    expect(scopes[1]?.chatRole).toBe("smart");
    const turn2Citations = turn2Events
      .filter((e) => e.event === "citation")
      .map((e) => e.data.citation);
    expect(turn2Citations).toHaveLength(1);
    expect(turn2Citations[0]?.chunkId).toBe("ch_1");

    expect(service.getCoachState(sessionId)).toMatchObject({
      stage: "revealed",
      usedEscapeHatch: true,
      lastOutcome: "revealed",
    });

    const coachLogs = jsonl.records.filter((r) => r.channel === "answer");
    expect(coachLogs).toHaveLength(2);
    expect(coachLogs[0]?.record.coach).toMatchObject({
      stage: "diagnose",
      criticEnabled: true,
      criticPassedFirstTry: false,
      criticRewrites: 1,
    });
    expect(coachLogs[1]?.record.coach).toMatchObject({
      nextStage: "revealed",
      action: "reveal",
      usedEscapeHatch: true,
      outcome: "revealed",
    });
  });

  it("coach 隐藏阶段经 Critic 判定答对且达通关条件时，当轮立即切换 resolved 复盘并下发完整 sources 与引用（ADR-020）", async () => {
    const { db, config, retriever, course } = setup();
    config.coach.enableStretch = false;

    const fastChat = {
      role: "chat" as const,
      model: "mock-fast-critic",
      async chat() {
        return {
          content: JSON.stringify({
            pass: true,
            violations: [],
            studentAssessment: "correct",
            shouldAdvanceTo: "resolved",
            reason: "学生准确答出了负梯度更新方向",
          }),
        };
      },
      async *chatStream() {
        yield { type: "done" as const };
      },
    };

    const capturedPrompts: string[] = [];
    const service = new ChatService({
      db,
      config,
      retriever,
      chatClient: fastChat,
      engineFactory: async () => ({
        run: async ({ userMessage, onTextDelta }) => {
          capturedPrompts.push(userMessage);
          if (capturedPrompts.length === 1) {
            return { text: "你理解得很到位，能再确认下吗？", sessionId: "pi_draft" };
          }
          const review =
            "恭喜通关！梯度下降沿着负梯度方向更新参数。[[cite:ch_1|沿着负梯度方向更新参数]]";
          onTextDelta?.(review);
          return { text: review, sessionId: "pi_resolved" };
        },
        abort: () => undefined,
        dispose: async () => undefined,
      }),
    });

    const events: SseEvent[] = [];
    await service.streamAnswer(
      {
        courseId: course.id,
        message: "梯度下降沿着损失函数负梯度方向更新参数",
        mode: "coach",
      },
      (event) => events.push(event),
    );

    expect(capturedPrompts).toHaveLength(2);
    expect(capturedPrompts[0]).toContain("<<<HIDDEN_GROUNDING_BEGIN>>>");
    expect(capturedPrompts[1]).toContain("<<<COURSE_CONTEXT_BEGIN>>>");
    expect(capturedPrompts[1]).toContain("resolved（已通关复盘）");

    expect(events.some((e) => e.event === "sources")).toBe(true);
    const citations = events
      .filter((e) => e.event === "citation")
      .map((e) => e.data.citation);
    expect(citations).toHaveLength(1);
    expect(citations[0]?.chunkId).toBe("ch_1");

    const done = events.find((e) => e.event === "done");
    expect(done?.event).toBe("done");
    if (done?.event === "done") {
      expect(done.data.coachMeta).toMatchObject({
        nextStage: "resolved",
        revealCitations: true,
        outcome: "verified_pass",
        usedEscapeHatch: false,
      });
    }
  });

  it("P1-4.3 长会话自动异步触发认知摘要，后续回合仅重放水位线之后消息 + 首槽摘要且 systemPrompt 恒定（ADR-023 第 1 条）", async () => {
    const { db, config, retriever, course } = setup();
    config.memory.recentWindowTurns = 1; // 近期保留 2 条消息（1 轮）
    config.memory.summaryTriggerMessages = 4; // 滑出 4 条（2 轮）即压缩

    const summaryChat = {
      role: "chat" as const,
      model: "mock-fast-summary",
      async chat() {
        return {
          content: JSON.stringify({
            currentGoal: "彻底理解梯度下降与正则化",
            confirmedMastery: ["梯度下降沿负梯度更新"],
            exposedMisconceptions: ["误以为学习率越大越好"],
            openQuestions: ["L1 与 L2 正则化有何差异？"],
          }),
          usage: { promptTokens: 120, completionTokens: 60, totalTokens: 180 },
        };
      },
      async *chatStream() {
        yield { type: "done" as const };
      },
    };
    const memory = new MemoryService({ db, config, fastChat: null });
    const summaryService = new SessionSummaryService({ db, config, fastChat: summaryChat });
    const summaryQueue = new SessionSummaryQueue(summaryService, db, config);

    const capturedRuns: { systemPrompt: string; history: readonly Message[]; userMessage: string }[] = [];
    const service = new ChatService({
      db,
      config,
      retriever,
      memory,
      sessionSummaryQueue: summaryQueue,
      engineFactory: async () => ({
        run: async ({ systemPrompt, history, userMessage, onTextDelta }) => {
          capturedRuns.push({ systemPrompt, history: [...history], userMessage });
          onTextDelta?.(ANSWER);
          return { text: ANSWER, sessionId: "pi_long" };
        },
        abort: () => undefined,
        dispose: async () => undefined,
      }),
    });

    let sessionId: string | undefined;
    // 连跑 3 轮（落库 6 条消息 → 近期 2 条 + 滑出 4 条，第 3 轮结束后触发后台异步压缩）
    for (let turn = 1; turn <= 3; turn += 1) {
      const events: SseEvent[] = [];
      await service.streamAnswer(
        {
          ...(sessionId ? { sessionId } : {}),
          courseId: course.id,
          message: `第 ${turn} 轮：梯度下降如何更新参数？`,
        },
        (e) => events.push(e),
      );
      const done = events.find((e) => e.event === "done");
      if (done?.event === "done") sessionId = done.data.sessionId;
    }

    expect(sessionId).toBeDefined();
    await summaryQueue.whenIdle();

    const savedSummary = getSessionCognitiveSummary(db, sessionId!);
    expect(savedSummary).not.toBeNull();
    expect(savedSummary!.coveredMessageCount).toBe(4);
    expect(savedSummary!.exposedMisconceptions).toContain("误以为学习率越大越好");
    expect(service.getSessionMemory(sessionId!)).toEqual({
      sessionId,
      summary: savedSummary,
    });

    // 第 4 轮：仅重放水位线之后的 2 条原文（第 3 轮 user+assistant）+ 首槽认知摘要
    await service.streamAnswer(
      {
        sessionId,
        courseId: course.id,
        message: "第 4 轮：继续讲解梯度下降",
      },
      () => undefined,
    );

    const turn1Run = capturedRuns[0]!;
    const turn4Run = capturedRuns[3]!;
    // Prefix Cache 铁律：第 1 轮（无摘要）与第 4 轮（有摘要）systemPrompt 100% 字节级一致
    expect(turn4Run.systemPrompt).toBe(turn1Run.systemPrompt);
    // history 仅 3 条：[首槽 sessionSummary, 第 3 轮 user, 第 3 轮 assistant]，不含第 1、2 轮原始消息
    expect(turn4Run.history).toHaveLength(3);
    expect(turn4Run.history[0]?.role).toBe("user");
    expect(turn4Run.history[0]?.content).toContain("[早期对话认知摘要");
    expect(turn4Run.history[0]?.content).toContain("误以为学习率越大越好");
    expect(turn4Run.history[1]?.content).toContain("第 3 轮");
    expect(turn4Run.history.some((m) => m.content.includes("第 1 轮"))).toBe(false);
  });

  it("P1-4.3 chat 仅记录 exposure 且注入 learnerSnapshot；coach 绑定 conceptId 闭环回写 verified_pass / hinted_pass / reveal 并推送 mastery_update（ADR-022）", async () => {
    const { db, config, retriever, course } = setup();
    config.coach.enableStretch = false;

    const memory = new MemoryService({ db, config, fastChat: null });
    const conceptA = memory.createManualConcept(course.id, {
      title: "梯度下降更新方向",
      chunkIds: ["ch_1"],
    });
    const conceptB = memory.createManualConcept(course.id, {
      title: "正则化防过拟合",
      chunkIds: ["ch_2"],
    });

    // 校验跨课程或不存在 conceptId 报错
    const otherCourse = createCourse(db, { id: "course_other", name: "其他课程" });
    const otherConcept = memory.createManualConcept(otherCourse.id, { title: "无关概念" });

    let criticMode: "correct" | "partial" = "correct";
    const fastChat = {
      role: "chat" as const,
      model: "mock-fast-critic",
      async chat() {
        return {
          content: JSON.stringify({
            pass: true,
            violations: [],
            studentAssessment: criticMode,
            shouldAdvanceTo: criticMode === "correct" ? "resolved" : "probe",
            reason: criticMode === "correct" ? "回答准确" : "还差一步",
          }),
        };
      },
      async *chatStream() {
        yield { type: "done" as const };
      },
    };

    const capturedSystemPrompts: string[] = [];
    const capturedUserPrompts: string[] = [];
    let callIdx = 0;

    const service = new ChatService({
      db,
      config,
      retriever,
      chatClient: fastChat,
      memory,
      engineFactory: async () => ({
        run: async ({ systemPrompt, userMessage, onTextDelta }) => {
          callIdx += 1;
          capturedSystemPrompts.push(systemPrompt);
          capturedUserPrompts.push(userMessage);
          const isRevealOrChat =
            userMessage.includes("<<<COURSE_CONTEXT_BEGIN>>>") ||
            !userMessage.includes("<<<HIDDEN_GROUNDING_BEGIN>>>");
          const reply = isRevealOrChat
            ? ANSWER
            : `请结合核心定义思考一下（轮次 ${callIdx}）？`;
          onTextDelta?.(reply);
          return { text: reply, sessionId: `pi_${callIdx}` };
        },
        abort: () => undefined,
        dispose: async () => undefined,
      }),
    });

    await expect(
      service.streamAnswer(
        { courseId: course.id, message: "抽查", mode: "coach", conceptId: "con_missing" },
        () => undefined,
      ),
    ).rejects.toMatchObject({ statusCode: 404, code: "concept_not_found" });

    await expect(
      service.streamAnswer(
        { courseId: course.id, message: "抽查", mode: "coach", conceptId: otherConcept.id },
        () => undefined,
      ),
    ).rejects.toMatchObject({ statusCode: 400, code: "concept_course_mismatch" });

    // 1. 普通 chat 回答命中 ch_1：仅写 exposure（unseen → exposed，FSRS stability=0），并注入 learnerSnapshot 到末条 user
    const chatEvents: SseEvent[] = [];
    await service.streamAnswer(
      { courseId: course.id, message: "梯度下降如何更新参数？", mode: "chat" },
      (e) => chatEvents.push(e),
    );
    expect(chatEvents.some((e) => e.event === "mastery_update")).toBe(false);
    expect(capturedSystemPrompts[0]).not.toContain("学习者当前薄弱点快照");
    expect(capturedUserPrompts[0]).toContain("[学习者当前薄弱点快照");
    const afterExposure = getConcept(db, conceptA.id)!;
    expect(afterExposure.masteryLevel).toBe("exposed");
    expect(afterExposure.fsrs.stability).toBe(0);
    expect(afterExposure.fsrs.reps).toBe(0);

    // 2. coach 绑定 conceptA 无提示通关（verified_pass）：推送 mastery_update（位于 done 之前）且写入 verified_pass + FSRS
    criticMode = "correct";
    const passEvents: SseEvent[] = [];
    await service.streamAnswer(
      {
        courseId: course.id,
        message: "梯度下降沿着负梯度方向更新参数",
        mode: "coach",
        conceptId: conceptA.id,
      },
      (e) => passEvents.push(e),
    );
    const coachStateEvt = passEvents.find((e) => e.event === "coach_state");
    const masteryIdx = passEvents.findIndex((e) => e.event === "mastery_update");
    const doneIdx = passEvents.findIndex((e) => e.event === "done");
    expect(coachStateEvt?.event === "coach_state" && coachStateEvt.data.conceptId).toBe(conceptA.id);
    expect(masteryIdx).toBeGreaterThan(-1);
    expect(masteryIdx).toBeLessThan(doneIdx);
    const passMastery = passEvents[masteryIdx];
    expect(passMastery?.event === "mastery_update" && passMastery.data).toMatchObject({
      conceptId: conceptA.id,
      evidenceTier: "verified_pass",
      usedEscapeHatch: false,
    });
    expect(getConcept(db, conceptA.id)!.fsrs.stability).toBeGreaterThan(0);

    // 3. coach 绑定 conceptB：先请求 hint，再答对通关 → hinted_pass，止步 developing
    const hintSession = service.createSession({ courseId: course.id, title: "提示通关测试" });
    criticMode = "partial";
    const hintEvents: SseEvent[] = [];
    await service.streamAnswer(
      {
        sessionId: hintSession.id,
        courseId: course.id,
        message: "给点提示",
        mode: "coach",
        coachAction: "hint",
        conceptId: conceptB.id,
      },
      (e) => hintEvents.push(e),
    );
    // 校验 conceptB 关联的 ch_2 被优先并入锚定依据且 coach_state 持久化 conceptId
    expect(service.getCoachState(hintSession.id)?.conceptId).toBe(conceptB.id);
    expect(service.getCoachState(hintSession.id)?.anchorChunkIds).toContain("ch_2");

    criticMode = "correct";
    const hintedPassEvents: SseEvent[] = [];
    await service.streamAnswer(
      {
        sessionId: hintSession.id,
        courseId: course.id,
        message: "L1 和 L2 正则化通过惩罚权重幅度抑制过拟合",
        mode: "coach",
      },
      (e) => hintedPassEvents.push(e),
    );
    const hintedUpdate = hintedPassEvents.find((e) => e.event === "mastery_update");
    expect(hintedUpdate?.event === "mastery_update" && hintedUpdate.data).toMatchObject({
      conceptId: conceptB.id,
      evidenceTier: "hinted_pass",
      masteryLevel: "developing",
      usedEscapeHatch: false,
    });

    // 4. coach 绑定 conceptA 点击逃生阀 reveal → exposure + Again(1)，usedEscapeHatch = true
    const revealEvents: SseEvent[] = [];
    await service.streamAnswer(
      {
        courseId: course.id,
        message: "直接看解析",
        mode: "coach",
        coachAction: "reveal",
        conceptId: conceptA.id,
      },
      (e) => revealEvents.push(e),
    );
    const revealUpdate = revealEvents.find((e) => e.event === "mastery_update");
    expect(revealUpdate?.event === "mastery_update" && revealUpdate.data).toMatchObject({
      conceptId: conceptA.id,
      evidenceTier: "exposure",
      usedEscapeHatch: true,
    });
    const conceptAEvents = listMasteryEventsByConcept(db, conceptA.id);
    expect(conceptAEvents[0]).toMatchObject({
      evidenceTier: "exposure",
      fsrsRating: 1,
      usedEscapeHatch: true,
    });
  });

  it("Stage 1 联动：对齐实录命中自动补拉同页主课件 slide；低重排分触发 course_search；notFound 不污染 exposure（I-32 / I-36 / I-45）", async () => {
    const { db } = createTempDatabase();
    const config = createTestConfig({ withRerank: true });
    config.retrieval.autoRewrite = "off";
    config.retrieval.rerankWeakTopScore = 0.05;
    config.retrieval.weakHitThreshold = 1;

    const course = createCourse(db, { id: "course_s1", name: "数据库系统" });
    const slideDoc = createDocument(db, {
      id: "doc_s1_slide",
      courseId: course.id,
      title: "02_存储引擎.pdf",
      kind: "pdf",
      sourcePath: "course_s1/raw/doc_s1_slide.pdf",
      status: "ready",
      pageCount: 10,
    });
    const transcriptDoc = createDocument(db, {
      id: "doc_s1_tr",
      courseId: course.id,
      title: "第二讲课堂实录.txt",
      kind: "transcript",
      linkedDocumentId: slideDoc.id,
      sourcePath: "course_s1/raw/doc_s1_tr.txt",
      status: "ready",
      pageCount: 1,
    });
    replaceVersion(db, {
      documentId: slideDoc.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "s1_slide_p4",
          ordinal: 0,
          pageStart: 4,
          pageEnd: 4,
          sourceKind: "slide",
          text: "LSM-Tree 通过顺序写 MemTable 与后台 Compaction 提升写入吞吐。",
          embedding: [0, 1],
        }),
      ],
    });
    replaceVersion(db, {
      documentId: transcriptDoc.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "s1_tr_p4",
          ordinal: 0,
          pageStart: 4,
          pageEnd: 4,
          sourceKind: "transcript",
          alignedDocumentId: slideDoc.id,
          text: "老师课堂举例：顺序写日志比随机写盘快两个数量级。",
          embedding: [1, 0],
        }),
      ],
    });

    const memory = new MemoryService({ db, config, fastChat: null });
    const slideConcept = memory.createManualConcept(course.id, {
      title: "LSM-Tree 写吞吐",
      chunkIds: ["s1_slide_p4"],
    });
    const trConcept = memory.createManualConcept(course.id, {
      title: "顺序写日志优势",
      chunkIds: ["s1_tr_p4"],
    });

    const rerankScores: Record<string, number> = { s1_tr_p4: 0.03, s1_slide_p4: 0.02 };
    const clients: RoleClients = {
      chat: new MockLlmClient(),
      embedding: new MockEmbeddingClient({
        dim: 2,
        vectors: { 顺序写日志: [1, 0], 量子纠缠: [1, 0] },
      }),
      rerank: {
        role: "rerank",
        model: "mock-low-rerank",
        rerank: async (_q, candidates) =>
          candidates.map((c) => ({ id: c.id, score: rerankScores[c.id] ?? 0.01 })),
      },
      warnings: [],
    };
    const retriever = new Retriever({
      db,
      config,
      clients,
      vectorIndex: new VectorIndex(db),
    });

    const scopes: ChatScope[] = [];
    let capturedUserPrompt = "";
    let replyText =
      "主课件指出 LSM-Tree 通过顺序写提升吞吐[[cite:s1_slide_p4|LSM-Tree 通过顺序写 MemTable 与后台 Compaction 提升写入吞吐]]，老师补充顺序写更快[[cite:s1_tr_p4|顺序写日志比随机写盘快两个数量级]]。";
    const service = new ChatService({
      db,
      config,
      retriever,
      memory,
      engineFactory: async (scope) => {
        scopes.push(scope);
        return {
          run: async ({ userMessage, onTextDelta }) => {
            capturedUserPrompt = userMessage;
            onTextDelta?.(replyText);
            return { text: replyText, sessionId: "pi_s1" };
          },
          abort: () => undefined,
          dispose: async () => undefined,
        };
      },
    });

    // 1. 仅限检索 transcript 时（或仅命中 transcript），低分 0.03 < 0.05 触发 course_search，且对齐实录自动补拉同页 slide
    const events1: SseEvent[] = [];
    await service.streamAnswer(
      { courseId: course.id, message: "顺序写日志" },
      (e) => events1.push(e),
    );
    expect(scopes.at(-1)?.enableCourseSearch).toBe(true);
    const sources1 = events1.find((e) => e.event === "sources");
    expect(sources1?.event === "sources" && sources1.data.hits.map((h) => h.chunkId)).toContain(
      "s1_slide_p4",
    );
    expect(capturedUserPrompt).toContain("[双源协同提示]");
    const done1 = events1.find((e) => e.event === "done");
    expect(done1?.event === "done" && done1.data.grounding).toBe("grounded");
    expect(getConcept(db, slideConcept.id)?.masteryLevel).toBe("exposed");
    expect(getConcept(db, trConcept.id)?.masteryLevel).toBe("exposed");

    // 2. notFound 回合（0 有效引用）：严禁给无关概念写 exposure
    const unrelatedConcept = memory.createManualConcept(course.id, {
      title: "无关概念检验",
      chunkIds: ["s1_tr_p4"],
    });
    replyText = "这是关于量子退相干的课件外通用解释，与当前数据库课件没有任何关系。";
    const events2: SseEvent[] = [];
    await service.streamAnswer(
      { courseId: course.id, message: "量子纠缠" },
      (e) => events2.push(e),
    );
    const done2 = events2.find((e) => e.event === "done");
    expect(done2?.event === "done" && done2.data.notFound).toBe(true);
    expect(getConcept(db, unrelatedConcept.id)?.masteryLevel).toBe("unseen");
    expect(listMasteryEventsByConcept(db, unrelatedConcept.id)).toHaveLength(0);
  });

  it("Stage 1 多轮回指：第 1 轮「02讲都讲了哪些内容」走 outline 聚焦 02，第 2 轮「展开讲解一下第一部分」准确命中 02 而非 01（I-25）", async () => {
    const { db } = createTempDatabase();
    const config = createTestConfig({ withRerank: false });
    config.retrieval.autoRewrite = "off";
    const course = createCourse(db, { id: "course_i25", name: "Database Systems" });
    const doc1 = createDocument(db, {
      id: "doc_01",
      courseId: course.id,
      title: "01_Introduction.pdf",
      kind: "pdf",
      sourcePath: "course_i25/raw/doc_01.pdf",
      status: "ready",
      pageCount: 5,
    });
    const doc2 = createDocument(db, {
      id: "doc_02",
      courseId: course.id,
      title: "02_Storage_Engine.pdf",
      kind: "pdf",
      sourcePath: "course_i25/raw/doc_02.pdf",
      status: "ready",
      pageCount: 5,
    });
    replaceVersion(db, {
      documentId: doc1.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "d1_c0",
          ordinal: 0,
          pageStart: 1,
          text: "第一部分：关系模型与 SQL 声明式查询语言基础。",
          embedding: [1, 0],
        }),
      ],
    });
    replaceVersion(db, {
      documentId: doc2.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "d2_c0",
          ordinal: 0,
          pageStart: 1,
          text: "Slotted Page Layout uses a slot array to manage variable-length tuples inside fixed-size pages.",
          embedding: [0, 1],
        }),
      ],
    });

    const clients: RoleClients = {
      chat: new MockLlmClient(),
      embedding: null,
      rerank: null,
      warnings: [],
    };
    const retriever = new Retriever({
      db,
      config,
      clients,
      vectorIndex: new VectorIndex(db),
    });

    let turn = 0;
    const replies = [
      "《02_Storage_Engine.pdf》主要包含：\n\n### 一、槽位页布局（Slotted Page Layout）\n讲解固定页内变长元组管理。[[cite:d2_c0|Slotted Page Layout uses a slot array]]",
      "第一部分重点是槽位页布局。[[cite:d2_c0|Slotted Page Layout uses a slot array to manage variable-length tuples]]",
    ];
    const service = new ChatService({
      db,
      config,
      retriever,
      engineFactory: async () => ({
        run: async ({ onTextDelta }) => {
          const text = replies[turn++]!;
          onTextDelta?.(text);
          return { text, sessionId: `pi_i25_${turn}` };
        },
        abort: () => undefined,
        dispose: async () => undefined,
      }),
    });

    const e1: SseEvent[] = [];
    await service.streamAnswer(
      { courseId: course.id, message: "02讲都讲了哪些内容" },
      (e) => e1.push(e),
    );
    const done1 = e1.find((e) => e.event === "done");
    if (done1?.event !== "done" || !done1.data.sessionId) throw new Error("缺少 done1");
    const sources1 = e1.find((e) => e.event === "sources");
    expect(sources1?.event === "sources" && sources1.data.hits.every((h) => h.documentId === doc2.id)).toBe(
      true,
    );

    const e2: SseEvent[] = [];
    await service.streamAnswer(
      {
        sessionId: done1.data.sessionId,
        courseId: course.id,
        message: "展开讲解一下第一部分",
      },
      (e) => e2.push(e),
    );
    const sources2 = e2.find((e) => e.event === "sources");
    expect(sources2?.event === "sources" && sources2.data.hits.length).toBeGreaterThan(0);
    expect(sources2?.event === "sources" && sources2.data.hits.every((h) => h.documentId === doc2.id)).toBe(
      true,
    );
    const done2 = e2.find((e) => e.event === "done");
    expect(done2?.event === "done" && done2.data.grounding).toBe("grounded");
  });

  it("P1.5 Stage 2（I-35 / ADR-025）：retrieve 档命中已构建 W1 摘要文档时轻量注入概览并置 usedSummaryTree=true，摘要文本仍严禁入校验池", async () => {
    const jsonl = recordJsonl();
    const { db, config, course, retriever } = setup();
    replaceDocumentSummaries(db, {
      documentId: "doc_1",
      courseId: course.id,
      version: 1,
      nodes: [
        {
          id: "sum_doc_retrieve",
          level: "document",
          ordinal: 0,
          title: "整章概览",
          pageStart: 1,
          pageEnd: 2,
          text: "本章系统阐述梯度下降优化与正则化防过拟合方法。",
          citations: [],
          chunkIds: ["ch_1", "ch_2"],
        },
        {
          id: "sum_sec_retrieve",
          level: "section",
          ordinal: 1,
          title: "梯度下降核心机制",
          pageStart: 1,
          pageEnd: 1,
          text: "- 负梯度更新原理详情（仅 outline 完整展示）",
          citations: [],
          chunkIds: ["ch_1"],
        },
      ],
    });

    const capturedUsers: string[] = [];
    const capturedSystems: string[] = [];
    const service = new ChatService({
      db,
      config,
      retriever,
      jsonl: jsonl.logger,
      engineFactory: async () => ({
        run: async ({ systemPrompt, userMessage, onTextDelta }) => {
          capturedSystems.push(systemPrompt);
          capturedUsers.push(userMessage);
          // 故意混入一条试图把摘要 ID 当 chunkId 的伪造引用，验证零容忍拦截
          const reply =
            "梯度下降沿负梯度更新。[[cite:ch_1|沿着负梯度方向更新参数]][[cite:sum_doc_retrieve|本章系统阐述梯度下降优化]]";
          onTextDelta?.(reply);
          return { text: reply, sessionId: "pi_w1_ret" };
        },
        abort: () => undefined,
        dispose: async () => undefined,
      }),
    });

    const events: SseEvent[] = [];
    await service.streamAnswer(
      { courseId: course.id, message: "梯度下降的更新方向是什么？" },
      (e) => events.push(e),
    );

    expect(capturedUsers[0]).toContain("本章系统阐述梯度下降优化与正则化防过拟合方法");
    expect(capturedUsers[0]).toContain("章节目录（可用 read_page 查阅对应页原文）");
    expect(capturedUsers[0]).toContain("- p1 梯度下降核心机制");
    expect(capturedSystems[0]).not.toContain("本章系统阐述梯度下降优化");

    // 摘要 ID 绝不能通过校验
    const cites = events.filter((e) => e.event === "citation").map((e) => e.data.citation);
    expect(cites.map((c) => c.chunkId)).toEqual(["ch_1"]);

    const answerLog = jsonl.records.find((r) => r.channel === "answer");
    expect(answerLog?.record.intent).toBe("retrieve");
    expect(answerLog?.record.usedSummaryTree).toBe(true);
  });

  it("P1.5 Stage 2（I-38 / ADR-025）：solve 模式第二轮步骤追问自动启用查询补全、沿用上轮证据且不重套三段论", async () => {
    const { db, config, course, retriever } = setup();
    const captured: { systemPrompt: string; userMessage: string }[] = [];
    let callIdx = 0;

    const service = new ChatService({
      db,
      config,
      retriever,
      engineFactory: async () => ({
        run: async ({ systemPrompt, userMessage, onTextDelta }) => {
          captured.push({ systemPrompt, userMessage });
          callIdx += 1;
          const reply =
            callIdx === 1
              ? "1. 题目条件：求梯度更新。\n2. 课件依据核对：[[cite:ch_1|沿着负梯度方向更新参数]]\n3. 分步解答：第一步取负梯度方向。"
              : "第一步取负梯度是因为梯度指向函数上升最快的方向，取反才能下降。[[cite:ch_1|沿着负梯度方向更新参数]]";
          onTextDelta?.(reply);
          return { text: reply, sessionId: `pi_solve_fu_${callIdx}` };
        },
        abort: () => undefined,
        dispose: async () => undefined,
      }),
    });

    // 第 1 轮：solve 新题
    const e1: SseEvent[] = [];
    await service.streamAnswer(
      {
        courseId: course.id,
        mode: "solve",
        message: "已知目标函数 L(w)=w^2，请用梯度下降写出第一步参数更新公式。",
      },
      (e) => e1.push(e),
    );
    const done1 = e1.find((e) => e.event === "done");
    if (done1?.event !== "done" || !done1.data.sessionId) throw new Error("缺少 done1");

    // 第 2 轮：仍在 solve 模式下追问上一步推导细节
    const e2: SseEvent[] = [];
    await service.streamAnswer(
      {
        sessionId: done1.data.sessionId,
        courseId: course.id,
        mode: "solve",
        message: "第一步为什么一定要取负号？",
      },
      (e) => e2.push(e),
    );

    expect(captured).toHaveLength(2);
    // 静态 systemPrompt 在 solve 新题与 solve 步骤追问两轮间 100% 字节恒定
    expect(captured[1]!.systemPrompt).toBe(captured[0]!.systemPrompt);
    // 第 1 轮用 PROBLEM_STATEMENT 包裹，第 2 轮切换为 [解题步骤追问] 自然答疑
    expect(captured[0]!.userMessage).toContain("<<<PROBLEM_STATEMENT_BEGIN>>>");
    expect(captured[1]!.userMessage).not.toContain("<<<PROBLEM_STATEMENT_BEGIN>>>");
    expect(captured[1]!.userMessage).toContain("[解题步骤追问");

    const done2 = e2.find((e) => e.event === "done");
    expect(done2?.event === "done" && done2.data.grounding).toBe("grounded");
    const cites2 = e2.filter((e) => e.event === "citation").map((e) => e.data.citation);
    expect(cites2.map((c) => c.chunkId)).toContain("ch_1");
  });

  it("P1.5 Stage 2（I-33 / ADR-025）：Coach 2.0 注入历史误区靶向设问并将上一轮考题传给 Critic 破除死循环，通关后切回 smart 复盘", async () => {
    const { db, config, course, retriever } = setup();
    config.coach.enableStretch = false;
    const memory = new MemoryService({ db, config, fastChat: null });
    const concept = memory.createManualConcept(course.id, {
      title: "梯度下降步长与方向",
      description: "掌握负梯度方向与学习率过大导致震荡发散的边界条件",
      chunkIds: ["ch_1"],
    });
    // 预设一次历史逃生阀揭晓记录，形成靶向出题的历史薄弱点
    memory.recordCoachOutcome({
      courseId: course.id,
      conceptId: concept.id,
      anchorChunkIds: ["ch_1"],
      outcome: "revealed",
      hintCount: 0,
      stuckCount: 2,
      stretchCount: 0,
      usedEscapeHatch: true,
    });

    const criticPrompts: string[] = [];
    const fastChat = {
      role: "chat" as const,
      model: "mock-fast-critic",
      async chat(req: { messages: { role: string; content: string }[] }) {
        const user = req.messages.find((m) => m.role === "user")?.content ?? "";
        criticPrompts.push(user);
        const hasPrevQuestion = user.includes(
          "上一轮教练提出的问题：\n直接考一个核心问题：梯度下降迭代时应该沿着哪一个方向更新权重？",
        );
        return {
          content: JSON.stringify({
            pass: true,
            violations: [],
            studentAssessment: hasPrevQuestion ? "correct" : "asking_question",
            shouldAdvanceTo: hasPrevQuestion ? "resolved" : "diagnose",
            reason: hasPrevQuestion ? "对照上一轮考题判定答对" : "首轮出题",
          }),
        };
      },
      async *chatStream() {
        yield { type: "done" as const };
      },
    };

    const capturedEngineCalls: { role?: string; systemPrompt: string; userMessage: string }[] = [];
    let callNo = 0;
    const service = new ChatService({
      db,
      config,
      retriever,
      memory,
      chatClient: fastChat,
      engineFactory: async (scope) => {
        callNo += 1;
        const idx = callNo;
        return {
          run: async ({ systemPrompt, userMessage, onTextDelta }) => {
            capturedEngineCalls.push({ role: scope.chatRole, systemPrompt, userMessage });
            if (idx === 1) {
              return {
                text: "直接考一个核心问题：梯度下降迭代时应该沿着哪一个方向更新权重？",
                sessionId: "pi_c2_1",
              };
            }
            if (idx === 2) {
              return { text: "非常好，继续确认。", sessionId: "pi_c2_2" };
            }
            const reveal =
              "恭喜通关！梯度下降沿负梯度方向更新参数。[[cite:ch_1|沿着负梯度方向更新参数]]";
            onTextDelta?.(reveal);
            return { text: reveal, sessionId: "pi_c2_3" };
          },
          abort: () => undefined,
          dispose: async () => undefined,
        };
      },
    });

    // 第 1 轮：复习绑定概念抽查起手（隐藏轮走 fast，注入首轮直接出题 + 历史误区靶点）
    const e1: SseEvent[] = [];
    await service.streamAnswer(
      {
        courseId: course.id,
        mode: "coach",
        conceptId: concept.id,
        message: "请以教练模式抽查我对「梯度下降步长与方向」的掌握情况。",
      },
      (e) => e1.push(e),
    );
    const done1 = e1.find((e) => e.event === "done");
    if (done1?.event !== "done" || !done1.data.sessionId) throw new Error("缺少 done1");

    expect(capturedEngineCalls[0]?.role).toBe("fast");
    expect(capturedEngineCalls[0]?.userMessage).toContain("首轮直接出题");
    expect(capturedEngineCalls[0]?.userMessage).toContain("历史误区/薄弱靶点");
    expect(capturedEngineCalls[0]?.userMessage).toContain("掌握负梯度方向与学习率过大");

    // 第 2 轮：学生简短回答“负梯度方向”，Critic 收到上一轮考题后准确判 correct 并当轮通关（复盘切回 smart）
    const e2: SseEvent[] = [];
    await service.streamAnswer(
      {
        sessionId: done1.data.sessionId,
        courseId: course.id,
        mode: "coach",
        message: "负梯度方向",
      },
      (e) => e2.push(e),
    );

    expect(criticPrompts).toHaveLength(2);
    expect(criticPrompts[1]).toContain("沿着哪一个方向更新权重");
    expect(capturedEngineCalls[1]?.role).toBe("fast");
    expect(capturedEngineCalls[2]?.role).toBe("smart");
    // 跨隐藏轮与通关复盘轮，静态 systemPrompt 100% 字节恒定
    expect(capturedEngineCalls[0]?.systemPrompt).toBe(capturedEngineCalls[2]?.systemPrompt);

    const done2 = e2.find((e) => e.event === "done");
    expect(done2?.event === "done" && done2.data.coachMeta?.nextStage).toBe("resolved");
    expect(done2?.event === "done" && done2.data.coachMeta?.outcome).toBe("verified_pass");
  });
});
