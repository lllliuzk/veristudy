import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ChatModelRole } from "@study-agent/shared";

import { resolveApiKey, type ApiKeyRole } from "../config/load.js";
import {
  DEFAULT_CHAT_MAX_TOKENS,
  resolveChatRoleConfig,
  type ChatProviderConfig,
  type LlmConfig,
  type ThinkingMode,
} from "../config/schema.js";

/**
 * Pi 里注册的 chat provider id。业务代码不直接依赖这些字符串，
 * 只从 `registerChatProvider` / `registerChatRoleProvider` 拿到 Model；切 provider 时改这里或 config。
 */
export const STUDY_CHAT_PROVIDER_ID = "study-agent-chat";
export const STUDY_FAST_CHAT_PROVIDER_ID = "study-agent-chat-fast";
export const STUDY_SMART_CHAT_PROVIDER_ID = "study-agent-chat-smart";

/** Pi 会话支持的显式思考强度档位（`"auto"` 表示不显式控制思考，保持旧行为）。 */
export type StudyThinkingLevel = "off" | "low" | "high";

/** chat 模型的上下文/输出上限在 Pi 的 ProviderModelConfig 里是必填字段。 */
const DEFAULT_CONTEXT_WINDOW = 128_000;

/** 与 Pi 内置 DeepSeek 模型目录对齐的思考级别映射（ISSUES I-20 / ADR-023 第 3 条）。 */
const DEEPSEEK_THINKING_LEVEL_MAP = {
  minimal: null,
  low: "low",
  medium: null,
  high: "high",
  max: "max",
} as const;

export type ChatProviderRegistrationConfig = Omit<ChatProviderConfig, "thinking"> & {
  thinking?: ThinkingMode;
};

export interface RegisterChatProviderOptions {
  providerId?: string;
  name?: string;
  role?: Extract<ApiKeyRole, "chat" | "fastChat" | "smartChat">;
}

export interface RegisteredChatProvider {
  providerId: string;
  model: Model<Api>;
  /** 当配置 `thinking !== "auto"` 时返回透传给 `StudyRuntime` 的显式思考档位。 */
  thinkingLevel?: StudyThinkingLevel;
}

export function resolvePiThinkingLevel(
  thinking?: ThinkingMode,
): StudyThinkingLevel | undefined {
  if (!thinking || thinking === "auto") return undefined;
  return thinking;
}

function isDeepSeekConfig(config: Pick<ChatProviderRegistrationConfig, "baseUrl" | "model">): boolean {
  return (
    config.baseUrl.toLowerCase().includes("deepseek") ||
    config.model.toLowerCase().startsWith("deepseek")
  );
}

/**
 * 按配置把 chat 角色注册进 Pi 的 ModelRuntime（OpenAI 兼容协议）。
 *
 * - 当 `config.thinking !== "auto"` 时将模型 `reasoning` 设为 `true`（激活 Pi-AI 的思考参数构造分支），
 *   并在 DeepSeek 端点/模型下对齐 `thinkingFormat: "deepseek"` 与 `thinkingLevelMap`；
 * - 当 `config.thinking === "auto"`（或未提供）时保持 `reasoning: false`，兼容非推理模型与既有行为；
 * - apiKey 只从环境变量读取：配置了 `apiKeyEnv` 但缺失时由 `resolveApiKey` 抛出明确错误。
 */
export function registerChatProvider(
  runtime: ModelRuntime,
  config: ChatProviderRegistrationConfig,
  env: NodeJS.ProcessEnv = process.env,
  options: RegisterChatProviderOptions = {},
): RegisteredChatProvider {
  const providerId = options.providerId ?? STUDY_CHAT_PROVIDER_ID;
  const role = options.role ?? "chat";
  const apiKey = resolveApiKey(role, config, env);
  const thinkingLevel = resolvePiThinkingLevel(config.thinking);
  const reasoning = thinkingLevel !== undefined;
  const deepseekCompat =
    reasoning && isDeepSeekConfig(config)
      ? {
          thinkingLevelMap: DEEPSEEK_THINKING_LEVEL_MAP,
          compat: {
            thinkingFormat: "deepseek" as const,
            requiresReasoningContentOnAssistantMessages: true,
          },
        }
      : {};

  runtime.registerProvider(providerId, {
    name: options.name ?? "study-agent chat",
    api: "openai-completions",
    baseUrl: config.baseUrl,
    ...(apiKey === undefined ? {} : { apiKey }),
    models: [
      {
        id: config.model,
        name: config.model,
        api: "openai-completions",
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: config.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
        maxTokens: config.maxTokens ?? DEFAULT_CHAT_MAX_TOKENS,
        reasoning,
        ...deepseekCompat,
      },
    ],
  });

  const model = runtime.getModel(providerId, config.model);
  if (!model) {
    throw new Error(
      `无法在 Pi 中注册 chat 模型 ${config.model}（provider ${providerId}）。`,
    );
  }
  return {
    providerId,
    model,
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
  };
}

/** 按 `fast` / `smart` 角色解析配置并注册独立 Pi provider 实例（ADR-023 第 3 条）。 */
export function registerChatRoleProvider(
  runtime: ModelRuntime,
  llmConfig: LlmConfig,
  role: ChatModelRole,
  env: NodeJS.ProcessEnv = process.env,
): RegisteredChatProvider {
  const roleConfig = resolveChatRoleConfig(llmConfig, role);
  return registerChatProvider(runtime, roleConfig, env, {
    providerId: role === "fast" ? STUDY_FAST_CHAT_PROVIDER_ID : STUDY_SMART_CHAT_PROVIDER_ID,
    name: `study-agent ${role} chat`,
    role: role === "fast" ? "fastChat" : "smartChat",
  });
}

/** 一次性注册 `fast` 与 `smart` 两个角色模型。 */
export function registerChatRoleProviders(
  runtime: ModelRuntime,
  llmConfig: LlmConfig,
  env: NodeJS.ProcessEnv = process.env,
): Record<ChatModelRole, RegisteredChatProvider> {
  return {
    fast: registerChatRoleProvider(runtime, llmConfig, "fast", env),
    smart: registerChatRoleProvider(runtime, llmConfig, "smart", env),
  };
}
