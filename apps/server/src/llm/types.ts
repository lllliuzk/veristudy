export type LlmRole = "chat" | "embedding" | "rerank" | "vision";

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
}

export interface ChatRequest {
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface ChatUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  /** 上游命中的前缀缓存 token 数（DeepSeek `prompt_cache_hit_tokens` / OpenAI `cached_tokens`）。 */
  cacheReadTokens?: number;
  /** 上游写入缓存的 token 数（如 `prompt_tokens_details.cache_write_tokens`）。 */
  cacheWriteTokens?: number;
  /** 思考链 token 数（如 `completion_tokens_details.reasoning_tokens`）。 */
  reasoningTokens?: number;
}

export interface ChatResponse {
  content: string;
  model?: string;
  finishReason?: string;
  usage?: ChatUsage;
}

export type ChatStreamChunk =
  | { type: "text"; text: string }
  | { type: "usage"; usage: ChatUsage }
  | { type: "done" };

export interface LlmClient {
  readonly role: "chat";
  readonly model: string;
  chat(request: ChatRequest): Promise<ChatResponse>;
  chatStream(request: ChatRequest): AsyncIterable<ChatStreamChunk>;
}

export interface EmbedParams {
  signal?: AbortSignal;
}

export interface EmbeddingClient {
  readonly role: "embedding";
  readonly model: string;
  readonly dim?: number;
  embed(texts: string[], params?: EmbedParams): Promise<number[][]>;
}

export interface RerankCandidate {
  id: string;
  text: string;
}

export interface RerankResult {
  id: string;
  /** 原始 logit 分数，适配层不做归一化（docs/DESIGN.md §7.4）。 */
  score: number;
}

export interface RerankParams {
  topN?: number;
  signal?: AbortSignal;
}

export interface RerankClient {
  readonly role: "rerank";
  readonly model: string;
  rerank(query: string, candidates: RerankCandidate[], params?: RerankParams): Promise<RerankResult[]>;
}

export type VisionImageMimeType = "image/png" | "image/jpeg" | "image/webp";

export interface VisionImageInput {
  mimeType: VisionImageMimeType;
  /** 原始图片字节，由视觉适配层内部编码为 data URI 发送。 */
  data: Uint8Array;
  width?: number;
  height?: number;
  detail?: "low" | "high" | "auto" | "none";
}

export interface VisionRequest {
  systemPrompt?: string;
  prompt: string;
  images: VisionImageInput[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface VisionResponse {
  content: string;
  model?: string;
  finishReason?: string;
  usage?: ChatUsage;
}

/** 统一云端多模态视觉客户端接口（P1-2 / ADR-021）。 */
export interface VisionClient {
  readonly role: "vision";
  readonly model: string;
  analyze(request: VisionRequest): Promise<VisionResponse>;
}

export interface OcrPageParams {
  pageNumber: number;
  documentTitle?: string;
  existingText?: string;
  signal?: AbortSignal;
}

export interface OcrQuestionParams {
  filename?: string;
  signal?: AbortSignal;
}

export interface OcrResult {
  text: string;
  model?: string;
  usage?: ChatUsage;
}

/** 统一页面视觉增强与题目截图 OCR 抽象（P1-2 / ADR-021）。 */
export interface OcrProvider {
  readonly model: string;
  transcribePage(image: VisionImageInput, params: OcrPageParams): Promise<OcrResult>;
  transcribeQuestion(image: VisionImageInput, params?: OcrQuestionParams): Promise<OcrResult>;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** 模型调用失败：区分“配置缺失”与“上游失败”，便于降级。 */
export class LlmError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "LlmError";
    this.status = status;
  }
}
