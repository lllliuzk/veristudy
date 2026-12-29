import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { createStudyExtension } from "./extension.js";
import {
  registerChatProvider,
  registerChatRoleProviders,
  STUDY_FAST_CHAT_PROVIDER_ID,
  STUDY_SMART_CHAT_PROVIDER_ID,
} from "./providers.js";
import {
  findTruncatedToolCall,
  inspectLastAssistant,
  StudyRuntime,
  sumUsage,
  toPiMessage,
} from "./runtime.js";
import {
  createAnswerTool,
  createAskUserTool,
  createCourseSearchTool,
  createReadPageTool,
} from "./tools/index.js";

interface ChatCompletionChunk {
  choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }>;
}

interface RecordedRequest {
  authorization: string | undefined;
  body: {
    model?: string;
    stream?: boolean;
    thinking?: { type?: string };
    reasoning_effort?: string;
    messages?: Array<{ role: string; content: unknown }>;
    tools?: Array<{ type?: string; function?: { name?: string } }>;
  };
}

function toolNames(body: RecordedRequest["body"]): string[] {
  return (body.tools ?? [])
    .map((tool) => tool.function?.name ?? "")
    .filter((name) => name.length > 0);
}

function readJsonBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

/** 本地 OpenAI 兼容 mock：不连外网，验证 Pi 的 provider 适配与 SSE 解析。 */
async function startMockChatServer(reply: string): Promise<{
  server: Server;
  baseUrl: string;
  requests: RecordedRequest[];
}> {
  const requests: RecordedRequest[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      const raw = await readJsonBody(request);
      const body = JSON.parse(raw) as RecordedRequest["body"];
      requests.push({ authorization: request.headers.authorization, body });

      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "not found" } }));
        return;
      }

      if (body.stream === true) {
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        const delta: ChatCompletionChunk = { choices: [{ delta: { content: reply } }] };
        response.write(`data: ${JSON.stringify(delta)}\n\n`);
        response.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
          })}\n\n`,
        );
        response.write("data: [DONE]\n\n");
        response.end();
        return;
      }

      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: "chatcmpl-mock",
          object: "chat.completion",
          model: "mock-chat",
          choices: [
            { index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
        }),
      );
    })().catch((error: unknown) => {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: String(error) } }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("mock server 没有拿到端口");
  }
  return { server, baseUrl: `http://127.0.0.1:${address.port}/v1`, requests };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

const tempDirs: string[] = [];

function makeWorkdir(): string {
  const dir = mkdtempSync(join(tmpdir(), "study-agent-pi-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

describe("registerChatProvider", () => {
  it("注册 OpenAI 兼容 provider 并能取回 Model", async () => {
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: true });
    const { model, providerId } = registerChatProvider(
      runtime,
      {
        protocol: "openai",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKeyEnv: "TEST_CHAT_KEY",
        model: "mock-chat",
        timeoutMs: 5_000,
      },
      { TEST_CHAT_KEY: "secret-key" },
    );

    expect(providerId).toBe("study-agent-chat");
    expect(model.id).toBe("mock-chat");
    expect(model.api).toBe("openai-completions");
    expect(model.baseUrl).toBe("http://127.0.0.1:9/v1");
    expect(model.reasoning).toBe(false);
    expect(runtime.getModel(providerId, "mock-chat")?.id).toBe("mock-chat");
  });

  it("thinking=off 时启用 reasoning=true 与 thinkingLevel=off，并支持 fast/smart 双角色注册（ADR-023）", async () => {
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: true });
    const roles = registerChatRoleProviders(
      runtime,
      {
        chat: {
          protocol: "openai",
          baseUrl: "https://api.deepseek.com/v1",
          apiKeyEnv: "TEST_CHAT_KEY",
          model: "deepseek-flash",
          timeoutMs: 5_000,
          thinking: "auto",
        },
        smartChat: {
          thinking: "high",
        },
      },
      { TEST_CHAT_KEY: "secret-key" },
    );

    expect(roles.fast.providerId).toBe(STUDY_FAST_CHAT_PROVIDER_ID);
    expect(roles.fast.model.reasoning).toBe(true);
    expect(roles.fast.thinkingLevel).toBe("off");

    expect(roles.smart.providerId).toBe(STUDY_SMART_CHAT_PROVIDER_ID);
    expect(roles.smart.model.reasoning).toBe(true);
    expect(roles.smart.thinkingLevel).toBe("high");

    // thinking="auto" 保持 reasoning=false、thinkingLevel=undefined（兼容旧行为）
    const auto = registerChatProvider(
      runtime,
      {
        protocol: "openai",
        baseUrl: "https://api.deepseek.com/v1",
        apiKeyEnv: "TEST_CHAT_KEY",
        model: "deepseek-flash",
        timeoutMs: 5_000,
        thinking: "auto",
      },
      { TEST_CHAT_KEY: "secret-key" },
    );
    expect(auto.model.reasoning).toBe(false);
    expect(auto.thinkingLevel).toBeUndefined();
  });

  it("缺少 apiKey 环境变量时给出明确错误", async () => {
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: true });
    expect(() =>
      registerChatProvider(
        runtime,
        {
          protocol: "openai",
          baseUrl: "http://127.0.0.1:9/v1",
          apiKeyEnv: "MISSING_CHAT_KEY",
          model: "mock-chat",
          timeoutMs: 5_000,
        },
        {},
      ),
    ).toThrow(/MISSING_CHAT_KEY/);
  });
});

describe("StudyRuntime", () => {
  it("用 mock provider 完成一次无工具 prompt，并注入系统提示内容段", async () => {
    const { server, baseUrl, requests } = await startMockChatServer("你好，我在。");
    const workdir = makeWorkdir();
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: true });

    try {
      const { model } = registerChatProvider(
        runtime,
        {
          protocol: "openai",
          baseUrl,
          apiKeyEnv: "TEST_CHAT_KEY",
          model: "mock-chat",
          timeoutMs: 5_000,
        },
        { TEST_CHAT_KEY: "test-key" },
      );

      const extension = createStudyExtension({
        tools: [
          createCourseSearchTool(),
          createReadPageTool(),
          createAnswerTool(),
          createAskUserTool(),
        ],
        systemPromptContent: () => "【内容段】只依据检索到的课程原文回答。",
      });

      const study = await StudyRuntime.create({
        cwd: workdir,
        agentDir: join(workdir, "agent"),
        sessionDir: join(workdir, "sessions"),
        modelRuntime: runtime,
        model,
        extensionFactories: [extension],
      });

      try {
        const result = await study.runTurn({
          history: [{ role: "user", content: "上一轮的问题" }],
          userMessage: "现在的问题",
        });

        expect(result.assistantText).toBe("你好，我在。");
        expect(result.sessionId).toMatch(/[0-9a-z-]+/i);
        expect(requests).toHaveLength(1);

        const request = requests[0];
        if (request === undefined) throw new Error("没有记录到请求");
        expect(request.authorization).toBe("Bearer test-key");
        expect(request.body.model).toBe("mock-chat");
        expect(request.body.stream).toBe(true);

        const messages = request.body.messages ?? [];
        const roles = messages.map((message) => message.role);
        expect(roles[0]).toBe("system");
        expect(roles.slice(1)).toEqual(["user", "user"]);

        const systemText = JSON.stringify(messages[0]?.content);
        expect(systemText).toContain("【内容段】");
        expect(JSON.stringify(messages[1]?.content)).toContain("上一轮的问题");
        expect(JSON.stringify(messages[2]?.content)).toContain("现在的问题");

        // ADR-019 / Stage 5：默认保留文件读写内建工具，但必须禁用 bash / powershell 终端执行工具。
        const names = toolNames(request.body);
        expect(names).toContain("course_search");
        expect(names.some((name) => ["read", "write", "edit"].includes(name))).toBe(true);
        expect(names).not.toContain("bash");
        expect(names).not.toContain("powershell");
      } finally {
        await study.dispose();
      }
    } finally {
      await closeServer(server);
    }
  }, 30_000);

  it("enableBuiltinTools=false 时只注册自定义工具", async () => {
    const { server, baseUrl, requests } = await startMockChatServer("好的。");
    const workdir = makeWorkdir();
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: true });
    try {
      const { model } = registerChatProvider(
        runtime,
        {
          protocol: "openai",
          baseUrl,
          apiKeyEnv: "TEST_CHAT_KEY",
          model: "mock-chat",
          timeoutMs: 5_000,
        },
        { TEST_CHAT_KEY: "test-key" },
      );
      const extension = createStudyExtension({ tools: [createCourseSearchTool()] });
      const study = await StudyRuntime.create({
        cwd: workdir,
        agentDir: join(workdir, "agent"),
        sessionDir: join(workdir, "sessions"),
        modelRuntime: runtime,
        model,
        extensionFactories: [extension],
        enableBuiltinTools: false,
      });
      try {
        await study.runTurn({ history: [], userMessage: "上课" });
        const request = requests[0];
        if (request === undefined) throw new Error("没有记录到请求");
        const names = toolNames(request.body);
        expect(names).toContain("course_search");
        expect(names).not.toContain("read");
        expect(names).not.toContain("bash");
        expect(names).not.toContain("write");
      } finally {
        await study.dispose();
      }
    } finally {
      await closeServer(server);
    }
  }, 30_000);

  it("thinking=off 时向 DeepSeek 兼容模型发送 thinking={type:'disabled'}，thinking=high 发送 enabled + reasoning_effort（ADR-023）", async () => {
    const { server, baseUrl, requests } = await startMockChatServer("快慢思考测试完成。");
    const workdir = makeWorkdir();
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: true });
    try {
      const fast = registerChatProvider(
        runtime,
        {
          protocol: "openai",
          baseUrl,
          apiKeyEnv: "TEST_CHAT_KEY",
          model: "deepseek-flash",
          timeoutMs: 5_000,
          thinking: "off",
        },
        { TEST_CHAT_KEY: "test-key" },
        { providerId: STUDY_FAST_CHAT_PROVIDER_ID, role: "fastChat" },
      );
      const fastStudy = await StudyRuntime.create({
        cwd: workdir,
        agentDir: join(workdir, "agent-fast"),
        sessionDir: join(workdir, "sessions-fast"),
        modelRuntime: runtime,
        model: fast.model,
        thinkingLevel: fast.thinkingLevel,
        extensionFactories: [],
        enableBuiltinTools: false,
      });
      try {
        await fastStudy.runTurn({ history: [], userMessage: "快思考问题" });
      } finally {
        await fastStudy.dispose();
      }

      const smart = registerChatProvider(
        runtime,
        {
          protocol: "openai",
          baseUrl,
          apiKeyEnv: "TEST_CHAT_KEY",
          model: "deepseek-flash",
          timeoutMs: 5_000,
          thinking: "high",
        },
        { TEST_CHAT_KEY: "test-key" },
        { providerId: STUDY_SMART_CHAT_PROVIDER_ID, role: "smartChat" },
      );
      const smartStudy = await StudyRuntime.create({
        cwd: workdir,
        agentDir: join(workdir, "agent-smart"),
        sessionDir: join(workdir, "sessions-smart"),
        modelRuntime: runtime,
        model: smart.model,
        thinkingLevel: smart.thinkingLevel,
        extensionFactories: [],
        enableBuiltinTools: false,
      });
      try {
        await smartStudy.runTurn({ history: [], userMessage: "慢思考问题" });
      } finally {
        await smartStudy.dispose();
      }

      expect(requests).toHaveLength(2);
      expect(requests[0]?.body.thinking).toEqual({ type: "disabled" });
      expect(requests[0]?.body.reasoning_effort).toBeUndefined();
      expect(requests[1]?.body.thinking).toEqual({ type: "enabled" });
      expect(requests[1]?.body.reasoning_effort).toBe("high");
    } finally {
      await closeServer(server);
    }
  }, 30_000);

  it("runTurn 与 sumUsage 正确汇总 cacheReadTokens 与 cacheWriteTokens（ADR-023）", async () => {
    expect(
      sumUsage([
        {
          role: "assistant",
          usage: {
            input: 100,
            output: 20,
            cacheRead: 800,
            cacheWrite: 50,
            reasoning: 10,
            totalTokens: 970,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 },
          },
        },
        {
          role: "assistant",
          usage: {
            input: 40,
            output: 30,
            cacheRead: 900,
            cacheWrite: 0,
            totalTokens: 970,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.002 },
          },
        },
      ]),
    ).toEqual({
      inputTokens: 140,
      outputTokens: 50,
      reasoningTokens: 10,
      cacheReadTokens: 1700,
      cacheWriteTokens: 50,
      totalTokens: 1940,
      costUsd: 0.003,
    });

    const server = createServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "命中缓存" } }] })}\n\n`);
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 1000,
            prompt_cache_hit_tokens: 750,
            prompt_cache_miss_tokens: 250,
            completion_tokens: 30,
            total_tokens: 1030,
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
    const workdir = makeWorkdir();
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: true });
    try {
      const { model } = registerChatProvider(
        runtime,
        {
          protocol: "openai",
          baseUrl,
          apiKeyEnv: "TEST_CHAT_KEY",
          model: "deepseek-flash",
          timeoutMs: 5_000,
        },
        { TEST_CHAT_KEY: "test-key" },
      );
      const study = await StudyRuntime.create({
        cwd: workdir,
        agentDir: join(workdir, "agent"),
        sessionDir: join(workdir, "sessions"),
        modelRuntime: runtime,
        model,
        extensionFactories: [],
        enableBuiltinTools: false,
      });
      try {
        const result = await study.runTurn({ history: [], userMessage: "缓存命中测试" });
        expect(result.usage).toMatchObject({
          inputTokens: 250,
          cacheReadTokens: 750,
          outputTokens: 30,
          totalTokens: 1030,
        });
      } finally {
        await study.dispose();
      }
    } finally {
      await closeServer(server);
    }
  }, 30_000);
});

describe("toPiMessage", () => {
  it("把 user / assistant / system 转成 Pi 消息", async () => {
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: true });
    const { model } = registerChatProvider(
      runtime,
      {
        protocol: "openai",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKeyEnv: "TEST_CHAT_KEY",
        model: "mock-chat",
        timeoutMs: 5_000,
      },
      { TEST_CHAT_KEY: "k" },
    );

    expect(toPiMessage({ role: "user", content: "问" }, model)).toMatchObject({
      role: "user",
      content: "问",
    });
    expect(toPiMessage({ role: "system", content: "规则" }, model)).toMatchObject({
      role: "system",
      content: "规则",
    });

    const assistant = toPiMessage({ role: "assistant", content: "答" }, model);
    expect(assistant).toMatchObject({
      role: "assistant",
      api: "openai-completions",
      provider: "study-agent-chat",
      model: "mock-chat",
      stopReason: "stop",
    });
    expect(assistant.role === "assistant" ? assistant.content : []).toEqual([
      { type: "text", text: "答" },
    ]);

    expect(() => toPiMessage({ role: "tool", content: "结果" }, model)).toThrow(/tool 消息/);
  });
});

describe("inspectLastAssistant 与错误原因透出（I-15）", () => {
  it("提取末条 assistant 的真实 stopReason 与 errorMessage，并脱敏密钥令牌", () => {
    const diag = inspectLastAssistant([
      { role: "user", content: "你好" },
      {
        role: "assistant",
        stopReason: "error",
        errorMessage: "Connection error. Authorization: Bearer sk-secret12345678",
      },
    ]);
    expect(diag).toEqual({
      stopReason: "error",
      errorMessage: "Connection error. Authorization: Bearer [REDACTED]",
    });
    expect(inspectLastAssistant([{ role: "user", content: "无回复" }])).toBeNull();
  });

  it("上游 API 返回 500 时，runTurn 透出真实 stopReason=error 与错误详情而非“未知”", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Upstream gateway timeout" } }));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("无端口");
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    const workdir = makeWorkdir();
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: true });
    try {
      const { model } = registerChatProvider(
        runtime,
        {
          protocol: "openai",
          baseUrl,
          apiKeyEnv: "TEST_CHAT_KEY",
          model: "mock-chat",
          timeoutMs: 5_000,
        },
        { TEST_CHAT_KEY: "test-key" },
      );
      const study = await StudyRuntime.create({
        cwd: workdir,
        agentDir: join(workdir, "agent"),
        sessionDir: join(workdir, "sessions"),
        modelRuntime: runtime,
        model,
        extensionFactories: [],
        enableBuiltinTools: false,
      });
      try {
        await expect(
          study.runTurn({ history: [], userMessage: "测试断连" }),
        ).rejects.toThrow(/stopReason=error.*Upstream gateway timeout/);
      } finally {
        await study.dispose();
      }
    } finally {
      await closeServer(server);
    }
  }, 30_000);

  it("finish_reason=length 时透传 stopReason=length、truncated=true 与 usage.reasoningTokens（ADR-016）", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { reasoning_content: "先思考整章结构……", content: "第三节 写到一半" } }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: "length" }],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 4096,
            completion_tokens_details: { reasoning_tokens: 3211 },
            total_tokens: 4216,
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

    const workdir = makeWorkdir();
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: true });
    try {
      const { model } = registerChatProvider(
        runtime,
        {
          protocol: "openai",
          baseUrl,
          apiKeyEnv: "TEST_CHAT_KEY",
          model: "mock-chat",
          timeoutMs: 5_000,
        },
        { TEST_CHAT_KEY: "test-key" },
      );
      const study = await StudyRuntime.create({
        cwd: workdir,
        agentDir: join(workdir, "agent"),
        sessionDir: join(workdir, "sessions"),
        modelRuntime: runtime,
        model,
        extensionFactories: [],
        enableBuiltinTools: false,
      });
      try {
        const result = await study.runTurn({ history: [], userMessage: "长讲解" });
        expect(result.assistantText).toBe("第三节 写到一半");
        expect(result.stopReason).toBe("length");
        expect(result.truncated).toBe(true);
        expect(result.usage).toMatchObject({
          inputTokens: 120,
          outputTokens: 4096,
          reasoningTokens: 3211,
          totalTokens: 4216,
        });
      } finally {
        await study.dispose();
      }
    } finally {
      await closeServer(server);
    }
  }, 30_000);

  it("工具调用参数生成中被截断时，错误信息显式带上 stopReason=length（ADR-016 第 6 条）", async () => {
    let round = 0;
    const server = createServer((_req, res) => {
      if (round === 0) {
        round += 1;
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_trunc_1",
                      type: "function",
                      function: { name: "course_search", arguments: '{"query":"未闭合参数' },
                    },
                  ],
                },
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: "length" }],
            usage: { prompt_tokens: 50, completion_tokens: 4096, total_tokens: 4146 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid tool call history" } }));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("无端口");
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    const workdir = makeWorkdir();
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: true });
    try {
      const { model } = registerChatProvider(
        runtime,
        {
          protocol: "openai",
          baseUrl,
          apiKeyEnv: "TEST_CHAT_KEY",
          model: "mock-chat",
          timeoutMs: 5_000,
        },
        { TEST_CHAT_KEY: "test-key" },
      );
      const extension = createStudyExtension({ tools: [createCourseSearchTool()] });
      const study = await StudyRuntime.create({
        cwd: workdir,
        agentDir: join(workdir, "agent"),
        sessionDir: join(workdir, "sessions"),
        modelRuntime: runtime,
        model,
        extensionFactories: [extension],
        enableBuiltinTools: false,
      });
      try {
        await expect(
          study.runTurn({ history: [], userMessage: "调用工具时截断" }),
        ).rejects.toThrow(/course_search.*stopReason=length/);
      } finally {
        await study.dispose();
      }
    } finally {
      await closeServer(server);
    }
  }, 30_000);

  it("findTruncatedToolCall 识别 stopReason=length 下的工具调用块", () => {
    expect(
      findTruncatedToolCall([
        {
          role: "assistant",
          stopReason: "length",
          content: [{ type: "toolCall", name: "read_page", argumentsError: "Unexpected EOF" }],
        },
      ]),
    ).toEqual({ toolName: "read_page", argumentsError: "Unexpected EOF" });
    expect(
      findTruncatedToolCall([
        {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "toolCall", name: "read_page" }],
        },
      ]),
    ).toBeNull();
  });
});
