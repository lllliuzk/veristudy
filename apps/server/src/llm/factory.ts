import {
  resolveChatRoleConfig,
  type AppConfig,
  type ChatProviderConfig,
  type EmbeddingProviderConfig,
  type RerankProviderConfig,
  type VisionProviderConfig,
} from "../config/schema.js";
import { collectConfigWarnings, resolveApiKey, type ApiKeyRole } from "../config/load.js";
import type { Logger } from "../utils/logger.js";
import { BgeRerankClient } from "./bge-rerank.js";
import {
  MockEmbeddingClient,
  MockLlmClient,
  MockRerankClient,
  MockVisionClient,
} from "./mocks.js";
import { OllamaEmbeddingClient } from "./ollama-embedding.js";
import { OpenAiEmbeddingClient } from "./openai-embedding.js";
import { OpenAiLlmClient } from "./openai-chat.js";
import { OpenAiVisionClient, VisionOcrProvider } from "./openai-vision.js";
import type {
  EmbeddingClient,
  FetchLike,
  LlmClient,
  OcrProvider,
  RerankClient,
  VisionClient,
} from "./types.js";

/** 按角色提供客户端；不可用的角色为 null，由调用方降级（docs/DESIGN.md §18）。 */
export interface RoleClients {
  chat: LlmClient;
  /** 快思考直连客户端（供查询补全、W1 摘要树等后台任务；未单独提供时回退 `chat`，ADR-023）。 */
  fastChat?: LlmClient;
  /** 慢思考直连客户端（未单独提供时回退 `chat`，ADR-023）。 */
  smartChat?: LlmClient;
  embedding: EmbeddingClient | null;
  rerank: RerankClient | null;
  /** 云端多模态视觉客户端（P1-2 / ADR-021）；未配置 `llm.vision` 时为 null。 */
  vision?: VisionClient | null;
  /** 统一页面视觉增强与题目 OCR 封装（P1-2 / ADR-021）；`ocr.provider === "none"` 或缺 `llm.vision` 时为 null。 */
  ocr?: OcrProvider | null;
  warnings: string[];
}

export interface CreateClientsOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  logger?: Logger;
}

export function createChatClient(
  config: ChatProviderConfig,
  env: NodeJS.ProcessEnv,
  fetchImpl?: FetchLike,
  role: Extract<ApiKeyRole, "chat" | "fastChat" | "smartChat"> = "chat",
  logger?: Logger,
): LlmClient {
  switch (config.protocol) {
    case "openai":
      return new OpenAiLlmClient({
        baseUrl: config.baseUrl,
        model: config.model,
        apiKey: () => resolveApiKey(role, config, env),
        fetchImpl,
        timeoutMs: config.timeoutMs,
        temperature: config.temperature,
        maxTokens: config.maxTokens,
        thinking: config.thinking,
        ...(logger === undefined ? {} : { logger }),
      });
  }
}

export function createEmbeddingClient(
  config: EmbeddingProviderConfig,
  env: NodeJS.ProcessEnv,
  fetchImpl?: FetchLike,
): EmbeddingClient {
  switch (config.protocol) {
    case "openai":
      return new OpenAiEmbeddingClient({
        baseUrl: config.baseUrl,
        model: config.model,
        apiKey: () => resolveApiKey("embedding", config, env),
        fetchImpl,
        timeoutMs: config.timeoutMs,
        batchSize: config.batchSize,
        dim: config.dim,
      });
    case "ollama":
      return new OllamaEmbeddingClient({
        baseUrl: config.baseUrl,
        model: config.model,
        fetchImpl,
        timeoutMs: config.timeoutMs,
        batchSize: config.batchSize,
        dim: config.dim,
      });
  }
}

export function createRerankClient(
  config: RerankProviderConfig,
  env: NodeJS.ProcessEnv,
  fetchImpl?: FetchLike,
): RerankClient {
  switch (config.protocol) {
    case "bge-cross-encoder":
      return new BgeRerankClient({
        baseUrl: config.baseUrl,
        model: config.model,
        apiKey: () => resolveApiKey("rerank", config, env),
        fetchImpl,
        timeoutMs: config.timeoutMs,
        topN: config.topN,
      });
  }
}

export function createVisionClient(
  config: VisionProviderConfig,
  env: NodeJS.ProcessEnv,
  fetchImpl?: FetchLike,
  logger?: Logger,
): VisionClient {
  switch (config.protocol) {
    case "openai":
      return new OpenAiVisionClient({
        baseUrl: config.baseUrl,
        model: config.model,
        apiKey: () => resolveApiKey("vision", config, env),
        fetchImpl,
        timeoutMs: config.timeoutMs,
        temperature: config.temperature,
        maxTokens: config.maxTokens,
        detail: config.detail,
        thinking: config.thinking,
        ...(logger === undefined ? {} : { logger }),
      });
  }
}

export function createClients(config: AppConfig, options: CreateClientsOptions = {}): RoleClients {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl;
  const logger = options.logger;
  const fastConfig = resolveChatRoleConfig(config.llm, "fast");
  const smartConfig = resolveChatRoleConfig(config.llm, "smart");
  const vision = config.llm.vision
    ? createVisionClient(config.llm.vision, env, fetchImpl, logger)
    : null;
  const ocr =
    config.ocr.provider !== "none" && vision !== null ? new VisionOcrProvider(vision) : null;
  return {
    chat: createChatClient(config.llm.chat, env, fetchImpl, "chat", logger),
    fastChat: createChatClient(fastConfig, env, fetchImpl, "fastChat", logger),
    smartChat: createChatClient(smartConfig, env, fetchImpl, "smartChat", logger),
    embedding: config.llm.embedding
      ? createEmbeddingClient(config.llm.embedding, env, fetchImpl)
      : null,
    rerank: config.llm.rerank ? createRerankClient(config.llm.rerank, env, fetchImpl) : null,
    vision,
    ocr,
    warnings: collectConfigWarnings(config, env),
  };
}

/** 离线 / 测试用：固定回答、固定向量、固定重排，不触网。 */
export function createMockClients(overrides: {
  answer?: string;
  embeddingDim?: number;
  rerankOrder?: string[];
  visionAnswer?: string;
  withVision?: boolean;
} = {}): RoleClients {
  const chat = new MockLlmClient({ answer: overrides.answer });
  const vision =
    overrides.withVision || overrides.visionAnswer !== undefined
      ? new MockVisionClient({ answer: overrides.visionAnswer })
      : null;
  return {
    chat,
    fastChat: chat,
    smartChat: chat,
    embedding: new MockEmbeddingClient({ dim: overrides.embeddingDim }),
    rerank: new MockRerankClient({ order: overrides.rerankOrder }),
    vision,
    ocr: vision ? new VisionOcrProvider(vision) : null,
    warnings: [],
  };
}
