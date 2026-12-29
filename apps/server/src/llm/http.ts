import type { ChatMessage, ChatUsage, FetchLike } from "./types.js";
import { LlmError } from "./types.js";

export function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

export function buildSignals(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function firstNumber(...values: readonly unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

export function mapUsage(usage: unknown): ChatUsage | undefined {
  const record = asRecord(usage);
  if (!record) return undefined;
  const promptDetails = asRecord(record.prompt_tokens_details);
  const completionDetails = asRecord(record.completion_tokens_details);

  const result: ChatUsage = {};
  const cacheHit = firstNumber(
    promptDetails?.cached_tokens,
    record.prompt_cache_hit_tokens,
    record.cached_tokens,
  );
  const cacheMiss = firstNumber(record.prompt_cache_miss_tokens);
  const cacheWrite = firstNumber(
    promptDetails?.cache_write_tokens,
    record.cache_creation_input_tokens,
  );
  const reasoning = firstNumber(
    completionDetails?.reasoning_tokens,
    record.reasoning_tokens,
  );
  const prompt = firstNumber(
    record.prompt_tokens,
    record.input_tokens,
    cacheHit !== undefined && cacheMiss !== undefined ? cacheHit + cacheMiss : undefined,
  );
  const completion = firstNumber(record.completion_tokens, record.output_tokens);
  const total = firstNumber(record.total_tokens);

  if (prompt !== undefined) result.promptTokens = prompt;
  if (completion !== undefined) result.completionTokens = completion;
  if (total !== undefined) result.totalTokens = total;
  if (cacheHit !== undefined) result.cacheReadTokens = cacheHit;
  if (cacheWrite !== undefined) result.cacheWriteTokens = cacheWrite;
  if (reasoning !== undefined) result.reasoningTokens = reasoning;
  return Object.keys(result).length > 0 ? result : undefined;
}

export function toProviderMessages(messages: ChatMessage[]): { role: string; content: string }[] {
  return messages.map((message) => ({
    role: message.role === "tool" ? "user" : message.role,
    content: message.content,
  }));
}

/** 响应体快照：只用于错误信息，截断且不含请求头。 */
export async function errorSnippet(response: Response, limit = 300): Promise<string> {
  try {
    const text = (await response.text()).replace(/\s+/g, " ").trim();
    return text.length > limit ? `${text.slice(0, limit)}…` : text;
  } catch {
    return "";
  }
}

export async function postJson(
  fetchImpl: FetchLike,
  url: string,
  body: unknown,
  options: {
    headers?: Record<string, string>;
    timeoutMs: number;
    signal?: AbortSignal;
    label: string;
  },
): Promise<Response> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...options.headers },
      body: JSON.stringify(body),
      signal: buildSignals(options.timeoutMs, options.signal),
    });
  } catch (error) {
    const name = (error as Error).name;
    if (name === "AbortError") {
      throw new LlmError(`${options.label} 请求被取消或超时（${options.timeoutMs}ms）。`);
    }
    throw new LlmError(`${options.label} 请求失败：${(error as Error).message}`);
  }
  if (!response.ok) {
    const snippet = await errorSnippet(response);
    throw new LlmError(
      `${options.label} 返回 HTTP ${response.status}${snippet ? `：${snippet}` : ""}`,
      response.status,
    );
  }
  return response;
}

/** 把 web stream 解成文本块，供 SSE / JSONL 解析使用。 */
export async function* readTextChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) yield decoder.decode(value, { stream: true });
    }
    const tail = decoder.decode();
    if (tail) yield tail;
  } finally {
    reader.releaseLock();
  }
}

/** 按行切分文本块，保留未完结的尾巴。 */
export async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  let buffer = "";
  for await (const chunk of readTextChunks(body)) {
    buffer += chunk;
    for (;;) {
      const index = buffer.indexOf("\n");
      if (index < 0) break;
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      yield line;
    }
  }
  if (buffer.length > 0) yield buffer.replace(/\r$/, "");
}
