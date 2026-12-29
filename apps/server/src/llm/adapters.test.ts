import { describe, expect, it } from "vitest";

import { appConfigSchema } from "../config/schema.js";
import { createFakeFetch, streamBody } from "../test-support/fake-fetch.js";
import { BgeRerankClient } from "./bge-rerank.js";
import { createClients, createMockClients } from "./factory.js";
import {
  lexicalOverlapScore,
  MockEmbeddingClient,
  MockLlmClient,
  MockRerankClient,
  MockVisionClient,
} from "./mocks.js";
import { OllamaEmbeddingClient } from "./ollama-embedding.js";
import { OpenAiEmbeddingClient } from "./openai-embedding.js";
import { OpenAiLlmClient } from "./openai-chat.js";
import { OpenAiVisionClient, VisionOcrProvider } from "./openai-vision.js";
import { LlmError } from "./types.js";

function sseResponse(parts: readonly string[]): Response {
  return new Response(streamBody(parts), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("OpenAiLlmClient", () => {
  it("chat 发请求并解析正文 / usage", async () => {
    const { fetchImpl, calls } = createFakeFetch(() =>
      Response.json({
        model: "deepseek-flash",
        choices: [{ message: { content: " 你好 " }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      }),
    );
    const client = new OpenAiLlmClient({
      baseUrl: "http://chat.local/v1/",
      model: "deepseek-flash",
      apiKey: () => "sk-test",
      fetchImpl,
    });

    const response = await client.chat({
      messages: [
        { role: "system", content: "s" },
        { role: "tool", content: "t" },
      ],
      temperature: 0.3,
      maxTokens: 128,
    });

    expect(response.content).toBe(" 你好 ");
    expect(response.model).toBe("deepseek-flash");
    expect(response.finishReason).toBe("stop");
    expect(response.usage).toEqual({ promptTokens: 3, completionTokens: 4, totalTokens: 7 });

    const call = calls[0]!;
    expect(call.url).toBe("http://chat.local/v1/chat/completions");
    expect(call.headers.authorization).toBe("Bearer sk-test");
    expect(call.body).toMatchObject({
      model: "deepseek-flash",
      stream: false,
      temperature: 0.3,
      max_tokens: 128,
      messages: [
        { role: "system", content: "s" },
        { role: "user", content: "t" },
      ],
    });
  });

  it("非 2xx 抛 LlmError 且带状态码", async () => {
    const { fetchImpl } = createFakeFetch(
      () => new Response("bad key", { status: 401, statusText: "Unauthorized" }),
    );
    const client = new OpenAiLlmClient({ baseUrl: "http://chat.local", model: "m", fetchImpl });

    await expect(client.chat({ messages: [{ role: "user", content: "hi" }] })).rejects.toMatchObject({
      name: "LlmError",
      status: 401,
    });
  });

  it("缺少 content 时报错，但 finish_reason=length 且 content=null 时透传空串与截断原因", async () => {
    const { fetchImpl } = createFakeFetch(() => Response.json({ choices: [{}] }));
    const client = new OpenAiLlmClient({ baseUrl: "http://chat.local", model: "m", fetchImpl });
    await expect(client.chat({ messages: [] })).rejects.toThrow(/choices\[0\]\.message\.content/);

    const { fetchImpl: truncatedFetch } = createFakeFetch(() =>
      Response.json({
        choices: [{ message: { content: null }, finish_reason: "length" }],
      }),
    );
    const truncClient = new OpenAiLlmClient({
      baseUrl: "http://chat.local",
      model: "m",
      fetchImpl: truncatedFetch,
    });
    const res = await truncClient.chat({ messages: [{ role: "user", content: "hi" }] });
    expect(res.content).toBe("");
    expect(res.finishReason).toBe("length");
  });

  it("chatStream 拼接 token、跳过坏行、以 done 结束", async () => {
    const { fetchImpl, calls } = createFakeFetch(() =>
      sseResponse([
        'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"好"}}]}\n\ndata: not-json\n\n',
        'data: {"usage":{"total_tokens":5}}\n\n',
        "data: [DONE]\n\n",
      ]),
    );
    const client = new OpenAiLlmClient({ baseUrl: "http://chat.local", model: "m", fetchImpl });

    const chunks: string[] = [];
    let done = 0;
    for await (const chunk of client.chatStream({ messages: [{ role: "user", content: "hi" }] })) {
      if (chunk.type === "text") chunks.push(chunk.text);
      if (chunk.type === "done") done += 1;
    }

    expect(chunks.join("")).toBe("你好");
    expect(done).toBe(1);
    expect(calls[0]!.body).toMatchObject({ stream: true });
  });

  it("解析 DeepSeek prompt_cache_hit_tokens 与 OpenAI cached_tokens / reasoning_tokens（ADR-023）", async () => {
    const deepseek = createFakeFetch(() =>
      Response.json({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 1000,
          prompt_cache_hit_tokens: 800,
          prompt_cache_miss_tokens: 200,
          completion_tokens: 150,
          completion_tokens_details: { reasoning_tokens: 50 },
          total_tokens: 1150,
        },
      }),
    );
    const dsClient = new OpenAiLlmClient({
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-flash",
      fetchImpl: deepseek.fetchImpl,
    });
    const dsRes = await dsClient.chat({ messages: [{ role: "user", content: "hi" }] });
    expect(dsRes.usage).toEqual({
      promptTokens: 1000,
      completionTokens: 150,
      totalTokens: 1150,
      cacheReadTokens: 800,
      reasoningTokens: 50,
    });

    const openai = createFakeFetch(() =>
      Response.json({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 500,
          prompt_tokens_details: { cached_tokens: 320, cache_write_tokens: 40 },
          completion_tokens: 80,
          total_tokens: 580,
        },
      }),
    );
    const oaiClient = new OpenAiLlmClient({
      baseUrl: "http://chat.local/v1",
      model: "gpt-test",
      fetchImpl: openai.fetchImpl,
    });
    const oaiRes = await oaiClient.chat({ messages: [{ role: "user", content: "hi" }] });
    expect(oaiRes.usage).toEqual({
      promptTokens: 500,
      completionTokens: 80,
      totalTokens: 580,
      cacheReadTokens: 320,
      cacheWriteTokens: 40,
    });
  });

  it("thinking=off 附加 thinking.type=disabled，遇到上游 400 自动剥离重试 1 次并记 debug 日志（ADR-023）", async () => {
    const debugLogs: unknown[] = [];
    const { fetchImpl, calls } = createFakeFetch((call) => {
      const body = call.body as Record<string, unknown>;
      if ("thinking" in body) {
        return new Response('{"error":{"message":"unknown parameter: thinking"}}', {
          status: 400,
        });
      }
      return Response.json({
        choices: [{ message: { content: "回退成功" }, finish_reason: "stop" }],
      });
    });

    const client = new OpenAiLlmClient({
      baseUrl: "http://compat.local/v1",
      model: "local-chat",
      thinking: "off",
      fetchImpl,
      logger: {
        debug: (...args) => debugLogs.push(args),
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      },
    });

    const first = await client.chat({ messages: [{ role: "user", content: "第一轮" }] });
    expect(first.content).toBe("回退成功");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body).toMatchObject({ thinking: { type: "disabled" } });
    expect(calls[1]!.body).not.toHaveProperty("thinking");
    expect(debugLogs).toHaveLength(1);

    // 确认该端点已标记不支持 thinking，后续请求直接不带 thinking，不再浪费一次 400 往返。
    const second = await client.chat({ messages: [{ role: "user", content: "第二轮" }] });
    expect(second.content).toBe("回退成功");
    expect(calls).toHaveLength(3);
    expect(calls[2]!.body).not.toHaveProperty("thinking");
  });

  it("thinking=high 在 DeepSeek 端点附加 thinking.type=enabled 与 reasoning_effort=high", async () => {
    const { fetchImpl, calls } = createFakeFetch(() =>
      Response.json({
        choices: [{ message: { content: "深入推导" }, finish_reason: "stop" }],
      }),
    );
    const client = new OpenAiLlmClient({
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-flash",
      thinking: "high",
      fetchImpl,
    });
    await client.chat({ messages: [{ role: "user", content: "证明" }] });
    expect(calls[0]!.body).toMatchObject({
      thinking: { type: "enabled" },
      reasoning_effort: "high",
    });
  });

  it("chatStream 没有 body 或没有文本时报错", async () => {
    const empty = createFakeFetch(() => new Response(null, { status: 200 }));
    const client = new OpenAiLlmClient({
      baseUrl: "http://chat.local",
      model: "m",
      fetchImpl: empty.fetchImpl,
    });
    await expect(collectText(client.chatStream({ messages: [] }))).rejects.toThrow(/没有 body/);

    const emptyStream = createFakeFetch(() => sseResponse(["data: [DONE]\n\n"]));
    const client2 = new OpenAiLlmClient({
      baseUrl: "http://chat.local",
      model: "m",
      fetchImpl: emptyStream.fetchImpl,
    });
    await expect(collectText(client2.chatStream({ messages: [] }))).rejects.toThrow(
      /没有产生任何文本/,
    );
  });
});

async function collectText(iterable: AsyncIterable<unknown>): Promise<unknown[]> {
  const items: unknown[] = [];
  for await (const item of iterable) items.push(item);
  return items;
}

describe("embedding clients", () => {
  it("OpenAI embedding 按 batchSize 分批并按 index 还原顺序", async () => {
    const { fetchImpl, calls } = createFakeFetch((call) => {
      const input = (call.body as { input: string[] }).input;
      // 故意倒序返回，验证按 index 重排
      return Response.json({
        data: [...input]
          .map((text, index) => ({ embedding: [index, text.length], index }))
          .reverse(),
      });
    });
    const client = new OpenAiEmbeddingClient({
      baseUrl: "http://embed.local/v1",
      model: "text-embedding",
      batchSize: 2,
      fetchImpl,
    });

    const vectors = await client.embed(["aa", "bbb", "c"]);

    expect(vectors).toEqual([
      [0, 2],
      [1, 3],
      [0, 1],
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe("http://embed.local/v1/embeddings");
    expect((calls[0]!.body as { input: string[] }).input).toEqual(["aa", "bbb"]);
  });

  it("embedding 维度不一致或空数组时报错", async () => {
    const wrongDim = createFakeFetch(() => Response.json({ data: [{ embedding: [1, 2] }] }));
    const client = new OpenAiEmbeddingClient({
      baseUrl: "http://embed.local",
      model: "m",
      dim: 3,
      fetchImpl: wrongDim.fetchImpl,
    });
    await expect(client.embed(["x"])).rejects.toThrow(/维度不一致/);

    const empty = createFakeFetch(() => Response.json({ data: [] }));
    const client2 = new OpenAiEmbeddingClient({
      baseUrl: "http://embed.local",
      model: "m",
      fetchImpl: empty.fetchImpl,
    });
    await expect(client2.embed(["x"])).rejects.toThrow(/data 数量/);
  });

  it("Ollama embedding 走 /api/embed 且不带 Authorization", async () => {
    const { fetchImpl, calls } = createFakeFetch(() =>
      Response.json({ embeddings: [[1, 2], [3, 4]] }),
    );
    const client = new OllamaEmbeddingClient({
      baseUrl: "http://127.0.0.1:11434",
      model: "bge-m3",
      dim: 2,
      fetchImpl,
    });

    const vectors = await client.embed(["甲", "乙"]);

    expect(vectors).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(calls[0]!.url).toBe("http://127.0.0.1:11434/api/embed");
    expect(calls[0]!.headers.authorization).toBeUndefined();
    expect(calls[0]!.body).toMatchObject({ model: "bge-m3", input: ["甲", "乙"] });
  });
});

describe("BgeRerankClient", () => {
  it("按原始分数降序返回并按 index 映射 id", async () => {
    const { fetchImpl, calls } = createFakeFetch(() =>
      Response.json({
        results: [
          { index: 1, score: -1.5 },
          { index: 0, relevance_score: 2.25 },
          { index: 2, score: 0.5 },
        ],
      }),
    );
    const client = new BgeRerankClient({
      baseUrl: "http://rerank.local/",
      model: "bge-reranker-v2-m3",
      topN: 2,
      fetchImpl,
    });

    const results = await client.rerank("问题", [
      { id: "a", text: "A" },
      { id: "b", text: "B" },
      { id: "c", text: "C" },
    ]);

    expect(results).toEqual([
      { id: "a", score: 2.25 },
      { id: "c", score: 0.5 },
      { id: "b", score: -1.5 },
    ]);
    const call = calls[0]!;
    expect(call.url).toBe("http://rerank.local/rerank");
    expect(call.body).toMatchObject({ model: "bge-reranker-v2-m3", query: "问题", top_n: 2 });
  });

  it("index 越界或缺少 results 时报错", async () => {
    const badIndex = createFakeFetch(() => Response.json([{ index: 5, score: 1 }]));
    const client = new BgeRerankClient({
      baseUrl: "http://rerank.local",
      model: "m",
      fetchImpl: badIndex.fetchImpl,
    });
    await expect(client.rerank("q", [{ id: "a", text: "A" }])).rejects.toThrow(/index 越界/);

    const empty = createFakeFetch(() => Response.json({ results: [] }));
    const client2 = new BgeRerankClient({
      baseUrl: "http://rerank.local",
      model: "m",
      fetchImpl: empty.fetchImpl,
    });
    await expect(client2.rerank("q", [{ id: "a", text: "A" }])).rejects.toThrow(/缺少 results/);
  });
});

describe("createClients", () => {
  const config = appConfigSchema.parse({
    llm: {
      chat: { baseUrl: "http://chat.local/v1", apiKeyEnv: "CHAT_KEY", model: "chat-model" },
      embedding: { protocol: "ollama", baseUrl: "http://embed.local", model: "bge-m3" },
      rerank: { baseUrl: "http://rerank.local", model: "rerank-model" },
    },
  });

  it("按协议选择实现，三角色与 fastChat/smartChat 独立配置", async () => {
    const { fetchImpl, calls } = createFakeFetch(() =>
      Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }),
    );
    const splitConfig = appConfigSchema.parse({
      llm: {
        chat: { baseUrl: "http://chat.local/v1", apiKeyEnv: "CHAT_KEY", model: "chat-model" },
        fastChat: { model: "fast-model" },
        smartChat: { model: "smart-model", thinking: "high" },
        embedding: { protocol: "ollama", baseUrl: "http://embed.local", model: "bge-m3" },
        rerank: { baseUrl: "http://rerank.local", model: "rerank-model" },
      },
    });
    const clients = createClients(splitConfig, { env: { CHAT_KEY: "k" }, fetchImpl });
    expect(clients.chat).toBeInstanceOf(OpenAiLlmClient);
    expect(clients.chat.model).toBe("chat-model");
    expect(clients.fastChat?.model).toBe("fast-model");
    expect(clients.smartChat?.model).toBe("smart-model");
    expect(clients.embedding).toBeInstanceOf(OllamaEmbeddingClient);
    expect(clients.embedding?.model).toBe("bge-m3");
    expect(clients.rerank).toBeInstanceOf(BgeRerankClient);
    expect(clients.rerank?.model).toBe("rerank-model");
    expect(clients.warnings).toEqual([]);

    await clients.fastChat!.chat({ messages: [{ role: "user", content: "快" }] });
    expect(calls[0]!.body).toMatchObject({ model: "fast-model", thinking: { type: "disabled" } });
  });

  it("缺 apiKey 时构造不崩溃，调用时报明确错误", async () => {
    const clients = createClients(config, { env: {} });
    expect(clients.warnings.join("\n")).toContain("CHAT_KEY");
    await expect(clients.chat.chat({ messages: [] })).rejects.toThrow(/CHAT_KEY/);
  });

  it("未配置 embedding/rerank 时降级为 null", () => {
    const minimal = appConfigSchema.parse({
      llm: { chat: { baseUrl: "http://chat.local/v1", model: "chat-model" } },
    });
    const clients = createClients(minimal, { env: {} });
    expect(clients.embedding).toBeNull();
    expect(clients.rerank).toBeNull();
    expect(clients.vision).toBeNull();
    expect(clients.ocr).toBeNull();
    expect(clients.warnings.join("\n")).toContain("BM25-only");
  });

  it("按 ocr.provider 与 llm.vision 组合规则初始化 vision 与 ocr（ADR-021）", () => {
    const withVisionAuto = appConfigSchema.parse({
      llm: {
        chat: { baseUrl: "http://chat.local/v1", model: "chat-model" },
        vision: {
          baseUrl: "http://vision.local/v1",
          apiKeyEnv: "VISION_KEY",
          model: "qwen-vl-max",
        },
      },
      ocr: { provider: "auto" },
    });
    const autoClients = createClients(withVisionAuto, { env: { VISION_KEY: "sk-v" } });
    expect(autoClients.vision).toBeInstanceOf(OpenAiVisionClient);
    expect(autoClients.vision?.model).toBe("qwen-vl-max");
    expect(autoClients.ocr).toBeInstanceOf(VisionOcrProvider);
    expect(autoClients.ocr?.model).toBe("qwen-vl-max");

    // ocr.provider = "none" 显式禁用 ocr，即使配置了 llm.vision
    const disabledOcr = appConfigSchema.parse({
      llm: {
        chat: { baseUrl: "http://chat.local/v1", model: "chat-model" },
        vision: { baseUrl: "http://vision.local/v1", model: "qwen-vl-max" },
      },
      ocr: { provider: "none" },
    });
    const disabledClients = createClients(disabledOcr, { env: {} });
    expect(disabledClients.vision).toBeInstanceOf(OpenAiVisionClient);
    expect(disabledClients.ocr).toBeNull();

    // ocr.provider = "vision" 但未配置 llm.vision 时告警且两者皆为 null
    const missingVision = appConfigSchema.parse({
      llm: { chat: { baseUrl: "http://chat.local/v1", model: "chat-model" } },
      ocr: { provider: "vision" },
    });
    const missingClients = createClients(missingVision, { env: {} });
    expect(missingClients.vision).toBeNull();
    expect(missingClients.ocr).toBeNull();
    expect(missingClients.warnings.join("\n")).toContain("ocr.provider 设为 vision");
  });

  it("createClients 透传 llm.vision.detail=none 与 llm.vision.thinking=off（智谱兼容）", async () => {
    const { fetchImpl, calls } = createFakeFetch(() =>
      Response.json({
        model: "glm-4.6v-flash",
        choices: [{ message: { content: "识别完成" }, finish_reason: "stop" }],
      }),
    );
    const zhipuConfig = appConfigSchema.parse({
      llm: {
        chat: { baseUrl: "http://chat.local/v1", model: "chat-model" },
        vision: {
          baseUrl: "https://open.bigmodel.cn/api/paas/v4",
          apiKeyEnv: "ZHIPU_API_KEY",
          model: "glm-4.6v-flash",
          maxTokens: 4096,
          detail: "none",
          thinking: "off",
        },
      },
      ocr: { provider: "auto" },
    });
    const clients = createClients(zhipuConfig, {
      env: { ZHIPU_API_KEY: "sk-zhipu" },
      fetchImpl,
    });
    await clients.vision!.analyze({
      prompt: "转写题目",
      images: [
        {
          mimeType: "image/png",
          data: Uint8Array.from([0x89, 0x50, 0x4e, 0x47]),
        },
      ],
    });
    const body = calls[0]!.body as {
      model: string;
      max_tokens: number;
      thinking?: unknown;
      messages: Array<{ role: string; content: Array<{ type: string; image_url?: Record<string, unknown> }> }>;
    };
    expect(body.model).toBe("glm-4.6v-flash");
    expect(body.max_tokens).toBe(4096);
    expect(body.thinking).toEqual({ type: "disabled" });
    const imagePart = body.messages[0]!.content.find((part) => part.type === "image_url");
    expect(imagePart?.image_url).toBeDefined();
    expect(imagePart?.image_url).not.toHaveProperty("detail");
  });
});

describe("OpenAiVisionClient / VisionOcrProvider / MockVisionClient（ADR-021）", () => {
  const sampleImage = {
    mimeType: "image/png" as const,
    data: Uint8Array.from([0x89, 0x50, 0x4e, 0x47]),
    width: 800,
    height: 600,
  };

  it("构造 data URI 多模态请求体、携带鉴权头并解析 usage 与 finishReason", async () => {
    const { fetchImpl, calls } = createFakeFetch(() =>
      Response.json({
        model: "qwen-vl-max",
        choices: [
          {
            message: { content: "[图表语义说明]\n输入层 -> 隐藏层 -> 输出层" },
            finish_reason: "stop",
          },
        ],
        usage: {
          prompt_tokens: 420,
          completion_tokens: 65,
          total_tokens: 485,
        },
      }),
    );

    const client = new OpenAiVisionClient({
      baseUrl: "https://vision.local/v1/",
      model: "qwen-vl-max",
      apiKey: () => "sk-vision",
      detail: "high",
      temperature: 0.1,
      maxTokens: 1024,
      fetchImpl,
    });

    const response = await client.analyze({
      systemPrompt: "你是视觉解析助手",
      prompt: "解析架构图",
      images: [sampleImage],
    });

    expect(response).toEqual({
      content: "[图表语义说明]\n输入层 -> 隐藏层 -> 输出层",
      model: "qwen-vl-max",
      finishReason: "stop",
      usage: {
        promptTokens: 420,
        completionTokens: 65,
        totalTokens: 485,
      },
    });

    const call = calls[0]!;
    expect(call.url).toBe("https://vision.local/v1/chat/completions");
    expect(call.headers.authorization).toBe("Bearer sk-vision");
    const expectedUri = `data:image/png;base64,${Buffer.from(sampleImage.data).toString("base64")}`;
    expect(call.body).toMatchObject({
      model: "qwen-vl-max",
      stream: false,
      temperature: 0.1,
      max_tokens: 1024,
      messages: [
        { role: "system", content: "你是视觉解析助手" },
        {
          role: "user",
          content: [
            { type: "text", text: "解析架构图" },
            {
              type: "image_url",
              image_url: { url: expectedUri, detail: "high" },
            },
          ],
        },
      ],
    });
  });

  it("支持 content 数组片段响应，并处理空图片、HTTP 错误与超时中止", async () => {
    const arrayFetch = createFakeFetch(() =>
      Response.json({
        choices: [
          {
            message: {
              content: [
                { type: "text", text: "公式：" },
                { type: "text", text: "$E = mc^2$" },
              ],
            },
            finish_reason: "stop",
          },
        ],
      }),
    );
    const client = new OpenAiVisionClient({
      baseUrl: "https://vision.local/v1",
      model: "vl-1",
      fetchImpl: arrayFetch.fetchImpl,
    });
    const parsed = await client.analyze({ prompt: "识别公式", images: [sampleImage] });
    expect(parsed.content).toBe("公式：$E = mc^2$");

    await expect(client.analyze({ prompt: "无图", images: [] })).rejects.toThrow(/至少需要 1 张图片/);

    const errFetch = createFakeFetch(() => new Response("rate limit", { status: 429 }));
    const errClient = new OpenAiVisionClient({
      baseUrl: "https://vision.local/v1",
      model: "vl-1",
      fetchImpl: errFetch.fetchImpl,
    });
    await expect(errClient.analyze({ prompt: "识别", images: [sampleImage] })).rejects.toMatchObject({
      name: "LlmError",
      status: 429,
    });

    const timeoutClient = new OpenAiVisionClient({
      baseUrl: "https://vision.local/v1",
      model: "vl-1",
      timeoutMs: 50,
      fetchImpl: async () => {
        const abortErr = new Error("The operation was aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      },
    });
    await expect(timeoutClient.analyze({ prompt: "超时", images: [sampleImage] })).rejects.toThrow(
      /超时/,
    );
  });

  it("VisionOcrProvider 复用 MockVisionClient 完成页面视觉增强与题目 OCR", async () => {
    const mockVision = new MockVisionClient({
      model: "mock-vl",
      answers: [
        "  [图表语义说明]\nLoss 曲线单调下降  ",
        "  1. 已知 $A = \\begin{pmatrix}1 & 0\\\\0 & 2\\end{pmatrix}$，求特征值。  ",
      ],
      usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
    });
    const ocr = new VisionOcrProvider(mockVision);
    expect(ocr.model).toBe("mock-vl");

    const pageRes = await ocr.transcribePage(sampleImage, {
      pageNumber: 7,
      documentTitle: "03_梯度下降.pdf",
      existingText: "Loss",
    });
    expect(pageRes).toEqual({
      text: "[图表语义说明]\nLoss 曲线单调下降",
      model: "mock-vl",
      usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
    });
    expect(mockVision.calls[0]?.prompt).toContain("第 7 页");
    expect(mockVision.calls[0]?.prompt).toContain("03_梯度下降.pdf");
    expect(mockVision.calls[0]?.images).toEqual([sampleImage]);

    const qRes = await ocr.transcribeQuestion(sampleImage, { filename: "hw1.png" });
    expect(qRes.text).toContain("求特征值");
    expect(mockVision.calls[1]?.prompt).toContain("hw1.png");
    expect(mockVision.calls[1]?.systemPrompt).toContain("严禁直接作答");
  });

  it("detail=none 省略 image_url.detail，thinking=off 附带 thinking.type=disabled", async () => {
    const { fetchImpl, calls } = createFakeFetch(() =>
      Response.json({
        model: "glm-4.6v-flash",
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      }),
    );
    const client = new OpenAiVisionClient({
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      model: "glm-4.6v-flash",
      detail: "none",
      thinking: "off",
      fetchImpl,
    });

    const result = await client.analyze({ prompt: "识图", images: [sampleImage] });
    expect(result.content).toBe("ok");
    const body = calls[0]!.body as {
      thinking?: unknown;
      messages: Array<{ content: Array<{ type: string; image_url?: Record<string, unknown> }> }>;
    };
    expect(body.thinking).toEqual({ type: "disabled" });
    const imagePart = body.messages[0]!.content.find((part) => part.type === "image_url");
    expect(imagePart?.image_url).not.toHaveProperty("detail");
  });

  it("上游因 image_url.detail 报 HTTP 400 时自动剥离重试一次并缓存降级", async () => {
    const debugLogs: unknown[] = [];
    const { fetchImpl, calls } = createFakeFetch((call) => {
      const body = call.body as {
        messages: Array<{ content: Array<{ type: string; image_url?: Record<string, unknown> }> }>;
      };
      const hasDetail = body.messages.some((m) =>
        m.content.some((part) => part.image_url !== undefined && "detail" in part.image_url),
      );
      if (hasDetail) {
        return new Response('{"error":{"message":"invalid parameter: detail"}}', { status: 400 });
      }
      return Response.json({
        choices: [{ message: { content: "剥离 detail 成功" }, finish_reason: "stop" }],
      });
    });

    const client = new OpenAiVisionClient({
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      model: "glm-4.6v-flash",
      detail: "auto",
      fetchImpl,
      logger: {
        debug: (...args) => debugLogs.push(args),
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      },
    });

    const first = await client.analyze({ prompt: "第一轮", images: [sampleImage] });
    expect(first.content).toBe("剥离 detail 成功");
    expect(calls).toHaveLength(2);
    expect(debugLogs).toHaveLength(1);

    const firstImg = (
      calls[0]!.body as { messages: Array<{ content: Array<{ type: string; image_url?: Record<string, unknown> }> }> }
    ).messages[0]!.content.find((p) => p.type === "image_url");
    const retryImg = (
      calls[1]!.body as { messages: Array<{ content: Array<{ type: string; image_url?: Record<string, unknown> }> }> }
    ).messages[0]!.content.find((p) => p.type === "image_url");
    expect(firstImg?.image_url).toHaveProperty("detail", "auto");
    expect(retryImg?.image_url).not.toHaveProperty("detail");

    const second = await client.analyze({ prompt: "第二轮", images: [sampleImage] });
    expect(second.content).toBe("剥离 detail 成功");
    expect(calls).toHaveLength(3);
    const secondImg = (
      calls[2]!.body as { messages: Array<{ content: Array<{ type: string; image_url?: Record<string, unknown> }> }> }
    ).messages[0]!.content.find((p) => p.type === "image_url");
    expect(secondImg?.image_url).not.toHaveProperty("detail");
  });

  it("上游因 thinking 报 HTTP 400 时自动剥离重试一次并缓存降级", async () => {
    const debugLogs: unknown[] = [];
    const { fetchImpl, calls } = createFakeFetch((call) => {
      const body = call.body as Record<string, unknown>;
      if ("thinking" in body) {
        return new Response('{"error":{"message":"unknown parameter: thinking"}}', { status: 400 });
      }
      return Response.json({
        choices: [{ message: { content: "剥离 thinking 成功" }, finish_reason: "stop" }],
      });
    });

    const client = new OpenAiVisionClient({
      baseUrl: "https://compat.local/v1",
      model: "vl-compat",
      detail: "none",
      thinking: "off",
      fetchImpl,
      logger: {
        debug: (...args) => debugLogs.push(args),
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      },
    });

    const first = await client.analyze({ prompt: "第一轮", images: [sampleImage] });
    expect(first.content).toBe("剥离 thinking 成功");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body).toMatchObject({ thinking: { type: "disabled" } });
    expect(calls[1]!.body).not.toHaveProperty("thinking");
    expect(debugLogs).toHaveLength(1);

    const second = await client.analyze({ prompt: "第二轮", images: [sampleImage] });
    expect(second.content).toBe("剥离 thinking 成功");
    expect(calls).toHaveLength(3);
    expect(calls[2]!.body).not.toHaveProperty("thinking");
  });
});

describe("mock clients", () => {
  it("MockLlmClient 按顺序回答并记录调用", async () => {
    const client = new MockLlmClient({ answers: ["一", "二"] });
    expect((await client.chat({ messages: [] })).content).toBe("一");
    expect((await client.chat({ messages: [] })).content).toBe("二");
    expect((await client.chat({ messages: [] })).content).toBe("二");
    expect(client.calls).toHaveLength(3);

    const streamed: string[] = [];
    for await (const chunk of client.chatStream({ messages: [] })) {
      if (chunk.type === "text") streamed.push(chunk.text);
    }
    expect(streamed.join("")).toBe("二");
  });

  it("MockEmbeddingClient 确定且 MockRerankClient 按 order 降分", async () => {
    const embedding = new MockEmbeddingClient({ dim: 4 });
    const first = await embedding.embed(["机器"]);
    const second = await embedding.embed(["机器"]);
    expect(first).toEqual(second);
    expect(first[0]).toHaveLength(4);

    const rerank = new MockRerankClient({ order: ["c", "a"] });
    const results = await rerank.rerank("q", [
      { id: "a", text: "A" },
      { id: "b", text: "B" },
      { id: "c", text: "C" },
    ]);
    expect(results.map((item) => item.id)).toEqual(["c", "a", "b"]);
    expect(results[0]!.score).toBe(2);

    // Stage 1.5：未指定 order / scores 时按确定性词汇重叠打分，不再一律返回 0
    const lexicalRerank = new MockRerankClient();
    const lexicalResults = await lexicalRerank.rerank("超级块记录元数据", [
      { id: "irrelevant", text: "今天北京天气晴朗，适合出游。" },
      { id: "relevant", text: "超级块记录文件系统魔数与全局元数据。" },
    ]);
    expect(lexicalResults[0]?.id).toBe("relevant");
    expect(lexicalResults[0]!.score).toBeGreaterThan(lexicalResults[1]!.score);
    expect(lexicalOverlapScore("超级块", "超级块记录元数据")).toBeGreaterThan(0.5);
    expect(lexicalOverlapScore("超级块", "完全无关文本")).toBe(0.05);
  });

  it("createMockClients 提供完整角色并支持按需开启 MockVisionClient", () => {
    const clients = createMockClients({ answer: "ok", rerankOrder: ["x"] });
    expect(clients.chat).toBeInstanceOf(MockLlmClient);
    expect(clients.embedding).not.toBeNull();
    expect(clients.rerank).not.toBeNull();
    expect(clients.vision).toBeNull();
    expect(clients.ocr).toBeNull();

    const withVision = createMockClients({ visionAnswer: "识别题干" });
    expect(withVision.vision).toBeInstanceOf(MockVisionClient);
    expect(withVision.ocr).toBeInstanceOf(VisionOcrProvider);
  });
});

describe("LlmError", () => {
  it("携带可选状态码", () => {
    const error = new LlmError("boom", 503);
    expect(error).toBeInstanceOf(Error);
    expect(error.status).toBe(503);
  });
});
