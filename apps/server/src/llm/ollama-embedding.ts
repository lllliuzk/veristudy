import { toVector } from "./openai-embedding.js";
import { joinUrl, postJson } from "./http.js";
import type { EmbeddingClient, EmbedParams, FetchLike } from "./types.js";
import { LlmError } from "./types.js";

export interface OllamaEmbeddingClientOptions {
  baseUrl: string;
  model: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  batchSize?: number;
  dim?: number;
}

interface OllamaEmbedResponse {
  embeddings?: unknown;
  embedding?: unknown;
}

/**
 * 本地 Ollama embedding 协议：POST /api/embed，返回 `embeddings: number[][]`。
 * 本地 provider 不需要 apiKey（docs/DESIGN.md §18）。
 */
export class OllamaEmbeddingClient implements EmbeddingClient {
  readonly role = "embedding" as const;
  readonly model: string;
  readonly dim: number | undefined;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly batchSize: number;

  constructor(options: OllamaEmbeddingClientOptions) {
    this.baseUrl = options.baseUrl;
    this.model = options.model;
    this.dim = options.dim;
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
    const response = await postJson(
      this.fetchImpl,
      joinUrl(this.baseUrl, "/api/embed"),
      { model: this.model, input: batch },
      { timeoutMs: this.timeoutMs, signal: params.signal, label: "embedding" },
    );
    const payload = (await response.json().catch(() => null)) as OllamaEmbedResponse | null;
    const raw = payload?.embeddings;
    if (Array.isArray(raw)) {
      if (raw.length !== batch.length) {
        throw new LlmError("embedding 响应格式非法（embeddings 数量与输入不一致）。");
      }
      return raw.map((item) => toVector(item, this.dim));
    }
    // 兼容旧版 /api/embed 单条返回
    if (batch.length === 1 && payload?.embedding !== undefined) {
      return [toVector(payload.embedding, this.dim)];
    }
    throw new LlmError("embedding 响应缺少 embeddings 字段。");
  }
}
