import { segmentForFts } from "../utils/segment.js";
import type {
  ChatRequest,
  ChatResponse,
  ChatStreamChunk,
  ChatUsage,
  EmbeddingClient,
  LlmClient,
  RerankCandidate,
  RerankClient,
  RerankParams,
  RerankResult,
  VisionClient,
  VisionRequest,
  VisionResponse,
} from "./types.js";

function chunkString(value: string, size = 4): string[] {
  if (!value) return [];
  const chunks: string[] = [];
  for (let index = 0; index < value.length; index += size) {
    chunks.push(value.slice(index, index + size));
  }
  return chunks;
}

export interface MockLlmOptions {
  model?: string;
  /** 固定回答。 */
  answer?: string;
  /** 按调用顺序返回；用完后重复最后一条。 */
  answers?: string[];
  /** 流式 token；缺省按 answer 切块。 */
  streamTokens?: string[];
  error?: Error;
  streamError?: Error;
}

export class MockLlmClient implements LlmClient {
  readonly role = "chat" as const;
  readonly model: string;
  readonly calls: ChatRequest[] = [];
  private readonly options: MockLlmOptions;
  private answerIndex = 0;

  constructor(options: MockLlmOptions = {}) {
    this.options = options;
    this.model = options.model ?? "mock-chat";
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    this.calls.push(request);
    if (this.options.error) throw this.options.error;
    return { content: this.nextAnswer(), model: this.model };
  }

  async *chatStream(request: ChatRequest): AsyncIterable<ChatStreamChunk> {
    this.calls.push(request);
    const failure = this.options.streamError ?? this.options.error;
    if (failure) throw failure;
    const tokens = this.options.streamTokens ?? chunkString(this.nextAnswer());
    for (const text of tokens) {
      yield { type: "text", text };
    }
    yield { type: "done" };
  }

  private nextAnswer(): string {
    const { answers, answer } = this.options;
    if (answers && answers.length > 0) {
      const index = Math.min(this.answerIndex, answers.length - 1);
      this.answerIndex += 1;
      return answers[index] ?? "";
    }
    return answer ?? "这是 MockLlmClient 的固定回答。";
  }
}

export interface MockEmbeddingOptions {
  model?: string;
  dim?: number;
  /** 固定错误：未设置 failures / failOnCalls 时每次调用都抛此错误。 */
  error?: Error;
  /** 前 N 次调用失败（按 1 开始计数），之后的调用成功；用于测试重试成功路径。 */
  failures?: number;
  /** 指定失败的调用序号（1 开始）；设置后只在这些调用上抛错，优先于 failures。 */
  failOnCalls?: number[];
  /** 指定文本的向量，便于测试精确断言。 */
  vectors?: Record<string, number[]>;
}

export class MockEmbeddingClient implements EmbeddingClient {
  readonly role = "embedding" as const;
  readonly model: string;
  readonly dim: number;
  readonly calls: string[][] = [];
  private readonly options: MockEmbeddingOptions;
  private callCount = 0;

  constructor(options: MockEmbeddingOptions = {}) {
    this.options = options;
    this.model = options.model ?? "mock-embedding";
    this.dim = options.dim ?? 8;
  }

  async embed(texts: string[]): Promise<number[][]> {
    this.calls.push([...texts]);
    this.callCount += 1;
    const failure = this.failureAt(this.callCount);
    if (failure) throw failure;
    return texts.map((text) => {
      const preset = this.options.vectors?.[text];
      if (preset) return [...preset];
      return hashVector(text, this.dim);
    });
  }

  /** 按调用序号决定是否抛错；保留 error 不配 failures/failOnCalls 时始终失败的旧语义。 */
  private failureAt(call: number): Error | undefined {
    const failure = this.options.error ?? new Error("mock embedding 调用失败");
    if (this.options.failOnCalls) {
      return this.options.failOnCalls.includes(call) ? failure : undefined;
    }
    if (this.options.failures !== undefined) {
      return call <= this.options.failures ? failure : undefined;
    }
    return this.options.error;
  }
}

/** 确定性单位向量：同一文本始终得到同一向量，且余弦相似度稳定。 */
export function hashVector(text: string, dim: number): number[] {
  const values: number[] = [];
  for (let index = 0; index < dim; index += 1) {
    values.push(pseudoRandom(text, index) - 0.5);
  }
  const norm = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0)) || 1;
  return values.map((value) => value / norm);
}

function pseudoRandom(text: string, salt: number): number {
  let hash = 2166136261 ^ salt;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  hash ^= hash >>> 13;
  return ((hash >>> 0) % 1_000_003) / 1_000_003;
}

export interface MockRerankOptions {
  model?: string;
  /** 显式排序：靠前的 id 得分更高。 */
  order?: string[];
  /** 指定分数；未指定的候选记 0。 */
  scores?: Record<string, number>;
  error?: Error;
}

/**
 * 确定性词汇重叠打分（Stage 1.5 / ADR-005）：
 * 在未显式传入 `order` 或 `scores` 时，按 query 与候选文本的 CJK bigram / 词元重叠率
 * 生成 `[0.05, 0.95]` 区间的模拟重排分数，替代原先失真的全 0 分。
 */
export function lexicalOverlapScore(query: string, text: string): number {
  const queryTokens = new Set(segmentForFts(query).split(/\s+/u).filter(Boolean));
  if (queryTokens.size === 0) return 0.05;
  const docTokens = new Set(segmentForFts(text).split(/\s+/u).filter(Boolean));
  let matched = 0;
  for (const token of queryTokens) {
    if (docTokens.has(token)) matched += 1;
  }
  const recall = matched / queryTokens.size;
  const precision = docTokens.size > 0 ? matched / docTokens.size : 0;
  const blended = 0.85 * recall + 0.15 * Math.min(1, precision * 4);
  const clamped = Math.min(1, Math.max(0, blended));
  return Math.round((0.05 + 0.9 * clamped) * 10_000) / 10_000;
}

export class MockRerankClient implements RerankClient {
  readonly role = "rerank" as const;
  readonly model: string;
  readonly calls: { query: string; candidates: RerankCandidate[] }[] = [];
  private readonly options: MockRerankOptions;

  constructor(options: MockRerankOptions = {}) {
    this.options = options;
    this.model = options.model ?? "mock-rerank";
  }

  async rerank(
    query: string,
    candidates: RerankCandidate[],
    params: RerankParams = {},
  ): Promise<RerankResult[]> {
    this.calls.push({ query, candidates: [...candidates] });
    if (this.options.error) throw this.options.error;
    const order = this.options.order;
    const scores = this.options.scores;
    const scored = candidates.map((candidate) => {
      let score: number;
      if (order !== undefined) {
        const orderIndex = order.indexOf(candidate.id);
        score = orderIndex >= 0 ? order.length - orderIndex : 0;
      } else if (scores !== undefined) {
        score = scores[candidate.id] ?? 0;
      } else {
        score = lexicalOverlapScore(query, candidate.text);
      }
      return { id: candidate.id, score };
    });
    scored.sort((left, right) => right.score - left.score);
    const topN = params.topN;
    return topN === undefined ? scored : scored.slice(0, topN);
  }
}

export interface MockVisionOptions {
  model?: string;
  /** 固定视觉识别输出。 */
  answer?: string;
  /** 按调用顺序返回；用完后重复最后一条。 */
  answers?: string[];
  error?: Error;
  usage?: ChatUsage;
}

export class MockVisionClient implements VisionClient {
  readonly role = "vision" as const;
  readonly model: string;
  readonly calls: VisionRequest[] = [];
  private readonly options: MockVisionOptions;
  private answerIndex = 0;

  constructor(options: MockVisionOptions = {}) {
    this.options = options;
    this.model = options.model ?? "mock-vision";
  }

  async analyze(request: VisionRequest): Promise<VisionResponse> {
    this.calls.push(request);
    if (this.options.error) throw this.options.error;
    const response: VisionResponse = {
      content: this.nextAnswer(),
      model: this.model,
      finishReason: "stop",
    };
    if (this.options.usage) response.usage = this.options.usage;
    return response;
  }

  private nextAnswer(): string {
    const { answers, answer } = this.options;
    if (answers && answers.length > 0) {
      const index = Math.min(this.answerIndex, answers.length - 1);
      this.answerIndex += 1;
      return answers[index] ?? "";
    }
    return answer ?? "MockVisionClient 视觉识别结果。";
  }
}
