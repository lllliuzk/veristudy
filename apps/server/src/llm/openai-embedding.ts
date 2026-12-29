import { joinUrl, postJson } from "./http.js";
import type { EmbeddingClient, EmbedParams, FetchLike } from "./types.js";
import { LlmError } from "./types.js";

export interface OpenAiEmbeddingClientOptions {
  baseUrl: string;
  model: string;
  apiKey?: () => string | undefined;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  batchSize?: number;
  dim?: number;
}

interface OpenAiEmbeddingResponse {
  data?: { embedding?: unknown; index?: unknown }[];
}

/** OpenAI 兼容 embedding 协议（/embeddings）。 */
export class OpenAiEmbeddingClient implements EmbeddingClient {
  readonly role = "embedding" as const;
  readonly model: string;
  readonly dim: number | undefined;
  private readonly baseUrl: string;
  private readonly apiKey: () => string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly batchSize: number;

  constructor(options: OpenAiEmbeddingClientOptions) {
    this.baseUrl = options.baseUrl;
    this.model = options.model;
    this.dim = options.dim;
    this.apiKey = options.apiKey ?? (() => undefined);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.batchSize = options.batchSize ?? 32;
  }

  async embed(texts: string[], params: EmbedParams = {}): Promise<number[][]> {
    if (texts.length === 0) return [];
    const vectors: number[][] = [];
    for (let start = 0; start < texts.length; start += this.batchSize) {
      const batch = texts.slice(start, start + this.batchSize);
      vectors.push(...(await this.embedBatch(batch, params)));
    }
    return vectors;
  }

  private async embedBatch(batch: string[], params: EmbedParams): Promise<number[][]> {
    const headers: Record<string, string> = {};
    const key = this.apiKey();
    if (key) headers.authorization = `Bearer ${key}`;

    const response = await postJson(
      this.fetchImpl,
      joinUrl(this.baseUrl, "/embeddings"),
      { model: this.model, input: batch },
      { headers, timeoutMs: this.timeoutMs, signal: params.signal, label: "embedding" },
    );
    const payload = (await response.json().catch(() => null)) as OpenAiEmbeddingResponse | null;
    const data = payload?.data;
    if (!Array.isArray(data) || data.length !== batch.length) {
      throw new LlmError("embedding 响应格式非法（data 数量与输入不一致）。");
    }
    const ordered = [...data].sort((a, b) => {
      const left = typeof a.index === "number" ? a.index : 0;
      const right = typeof b.index === "number" ? b.index : 0;
      return left - right;
    });
    return ordered.map((item) => {
      const vector = toVector(item.embedding, this.dim);
      return vector;
    });
  }
}

/** 校验向量：数值有限、维度一致。 */
export function toVector(input: unknown, expectedDim?: number): number[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new LlmError("embedding 响应缺少向量数据。");
  }
  const vector = input.map((value) => {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new LlmError("embedding 向量包含非数值。");
    }
    return value;
  });
  if (expectedDim !== undefined && vector.length !== expectedDim) {
    throw new LlmError(`embedding 维度不一致：期望 ${expectedDim}，实际 ${vector.length}。`);
  }
  return vector;
}
