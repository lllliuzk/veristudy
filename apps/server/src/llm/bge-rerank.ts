import { joinUrl, postJson } from "./http.js";
import type { FetchLike, RerankCandidate, RerankClient, RerankParams, RerankResult } from "./types.js";
import { LlmError } from "./types.js";

export interface BgeRerankClientOptions {
  baseUrl: string;
  model: string;
  apiKey?: () => string | undefined;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  topN?: number;
}

function extractResults(payload: unknown): { index: unknown; score: unknown }[] {
  if (Array.isArray(payload)) {
    return payload.map((item) => ({
      index: (item as Record<string, unknown>)?.index,
      score: (item as Record<string, unknown>)?.score,
    }));
  }
  const results = (payload as Record<string, unknown> | null)?.results;
  if (!Array.isArray(results)) return [];
  return results.map((item) => {
    const record = item as Record<string, unknown>;
    return {
      index: record.index,
      // bge 服务可能用 score 或 relevance_score；都是原始分数，原样透传。
      score: record.score ?? record.relevance_score,
    };
  });
}

/**
 * 本地 bge cross-encoder rerank：POST /rerank，返回原始 logit 分数。
 * 适配层不归一化、不猜测阈值（docs/DESIGN.md §7.4）。
 */
export class BgeRerankClient implements RerankClient {
  readonly role = "rerank" as const;
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: () => string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly defaultTopN: number | undefined;

  constructor(options: BgeRerankClientOptions) {
    this.baseUrl = options.baseUrl;
    this.model = options.model;
    this.apiKey = options.apiKey ?? (() => undefined);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.defaultTopN = options.topN;
  }

  async rerank(
    query: string,
    candidates: RerankCandidate[],
    params: RerankParams = {},
  ): Promise<RerankResult[]> {
    if (candidates.length === 0) return [];
    const headers: Record<string, string> = {};
    const key = this.apiKey();
    if (key) headers.authorization = `Bearer ${key}`;

    const body: Record<string, unknown> = {
      model: this.model,
      query,
      documents: candidates.map((candidate) => candidate.text),
    };
    const topN = params.topN ?? this.defaultTopN;
    if (topN !== undefined) body.top_n = topN;

    const response = await postJson(this.fetchImpl, joinUrl(this.baseUrl, "/rerank"), body, {
      headers,
      timeoutMs: this.timeoutMs,
      signal: params.signal,
      label: "rerank",
    });
    const payload: unknown = await response.json().catch(() => null);
    const results = extractResults(payload);
    if (results.length === 0) {
      throw new LlmError("rerank 响应非法：缺少 results。");
    }

    const mapped: RerankResult[] = [];
    for (const item of results) {
      const index = typeof item.index === "number" ? item.index : Number(item.index);
      const score = typeof item.score === "number" ? item.score : Number(item.score);
      if (!Number.isInteger(index) || index < 0 || index >= candidates.length) {
        throw new LlmError("rerank 响应非法：index 越界。");
      }
      if (!Number.isFinite(score)) {
        throw new LlmError("rerank 响应非法：score 不是有限数值。");
      }
      const candidate = candidates[index];
      if (!candidate) throw new LlmError("rerank 响应非法：index 越界。");
      mapped.push({ id: candidate.id, score });
    }
    return mapped.sort((left, right) => right.score - left.score);
  }
}
