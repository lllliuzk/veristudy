import type { ThinkingMode } from "../config/schema.js";
import type { Logger } from "../utils/logger.js";
import { noopLogger } from "../utils/logger.js";
import { joinUrl, mapUsage, postJson, readLines, toProviderMessages } from "./http.js";
import type {
  ChatRequest,
  ChatResponse,
  ChatStreamChunk,
  FetchLike,
  LlmClient,
} from "./types.js";
import { LlmError } from "./types.js";

export interface OpenAiLlmClientOptions {
  baseUrl: string;
  model: string;
  /** 惰性解析 apiKey：缺失时在调用处报明确的配置错误，而不是启动时崩溃。 */
  apiKey?: () => string | undefined;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number;
  /** 思考控制模式（ADR-023 第 3 条）：`"auto"` 或省略时不附加思考参数。 */
  thinking?: ThinkingMode;
  logger?: Logger;
}

interface OpenAiChoice {
  message?: { content?: unknown };
  delta?: { content?: unknown };
  finish_reason?: unknown;
}

interface OpenAiCompletion {
  choices?: OpenAiChoice[];
  model?: unknown;
  usage?: unknown;
}

/** OpenAI 兼容 chat 协议（docs/DESIGN.md §18）。 */
export class OpenAiLlmClient implements LlmClient {
  readonly role = "chat" as const;
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: () => string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly temperature: number | undefined;
  private readonly maxTokens: number | undefined;
  private readonly thinking: ThinkingMode | undefined;
  private readonly logger: Logger;
  private thinkingUnsupported = false;

  constructor(options: OpenAiLlmClientOptions) {
    this.baseUrl = options.baseUrl;
    this.model = options.model;
    this.apiKey = options.apiKey ?? (() => undefined);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.temperature = options.temperature;
    this.maxTokens = options.maxTokens;
    this.thinking = options.thinking;
    this.logger = options.logger ?? noopLogger;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const response = await this.request(request, false);
    const payload = (await response.json().catch(() => null)) as OpenAiCompletion | null;
    const choice = payload?.choices?.[0];
    const finishReason = choice?.finish_reason;
    const rawContent = choice?.message?.content;
    const content =
      typeof rawContent === "string"
        ? rawContent
        : rawContent === null && finishReason === "length"
          ? ""
          : null;
    if (content === null) {
      throw new LlmError("chat 响应缺少 choices[0].message.content。");
    }
    const result: ChatResponse = { content };
    if (typeof payload?.model === "string") result.model = payload.model;
    if (typeof finishReason === "string") result.finishReason = finishReason;
    const usage = mapUsage(payload?.usage);
    if (usage) result.usage = usage;
    return result;
  }

  async *chatStream(request: ChatRequest): AsyncIterable<ChatStreamChunk> {
    const response = await this.request(request, true);
    if (!response.body) {
      throw new LlmError("chat 流式响应没有 body。");
    }
    let sawText = false;
    for await (const line of readLines(response.body)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const data = trimmed.slice("data:".length).trim();
      if (data === "[DONE]") {
        if (!sawText) {
          throw new LlmError("chat 流式响应没有产生任何文本。");
        }
        yield { type: "done" };
        return;
      }
      let payload: OpenAiCompletion;
      try {
        payload = JSON.parse(data) as OpenAiCompletion;
      } catch {
        continue; // 容忍上游的坏行
      }
      const delta = payload.choices?.[0]?.delta?.content;
      if (typeof delta === "string" && delta.length > 0) {
        sawText = true;
        yield { type: "text", text: delta };
      }
      const usage = mapUsage(payload.usage);
      if (usage) yield { type: "usage", usage };
    }
    if (!sawText) {
      throw new LlmError("chat 流式响应没有产生任何文本。");
    }
    yield { type: "done" };
  }

  private applyThinkingParams(body: Record<string, unknown>): boolean {
    if (!this.thinking || this.thinking === "auto" || this.thinkingUnsupported) {
      return false;
    }
    if (this.thinking === "off") {
      body.thinking = { type: "disabled" };
      return true;
    }
    const isDeepSeek =
      this.baseUrl.toLowerCase().includes("deepseek") ||
      this.model.toLowerCase().startsWith("deepseek");
    if (isDeepSeek) {
      body.thinking = { type: "enabled" };
    }
    body.reasoning_effort = this.thinking;
    return true;
  }

  private async request(request: ChatRequest, stream: boolean): Promise<Response> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages: toProviderMessages(request.messages),
      stream,
    };
    const temperature = request.temperature ?? this.temperature;
    if (temperature !== undefined) body.temperature = temperature;
    const maxTokens = request.maxTokens ?? this.maxTokens;
    if (maxTokens !== undefined) body.max_tokens = maxTokens;
    const attachedThinking = this.applyThinkingParams(body);

    const headers: Record<string, string> = {};
    const key = this.apiKey();
    if (key) headers.authorization = `Bearer ${key}`;

    const url = joinUrl(this.baseUrl, "/chat/completions");
    const postOptions = {
      headers,
      timeoutMs: this.timeoutMs,
      signal: request.signal,
      label: "chat",
    };

    try {
      return await postJson(this.fetchImpl, url, body, postOptions);
    } catch (error) {
      if (attachedThinking && error instanceof LlmError && error.status === 400) {
        const fallbackBody = { ...body };
        delete fallbackBody.thinking;
        delete fallbackBody.reasoning_effort;
        this.logger.debug(
          { model: this.model, thinking: this.thinking },
          "chat 上游返回 HTTP 400，剥离 thinking 参数后重试 1 次",
        );
        const response = await postJson(this.fetchImpl, url, fallbackBody, postOptions);
        this.thinkingUnsupported = true;
        return response;
      }
      throw error;
    }
  }
}
