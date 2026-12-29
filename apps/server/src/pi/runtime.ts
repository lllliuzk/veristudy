import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
  AgentSessionRuntime,
  CreateAgentSessionRuntimeFactory,
  CreateAgentSessionRuntimeResult,
  ExtensionFactory,
  ModelRuntime,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Api, AssistantMessage, Message as PiMessage, Model } from "@earendil-works/pi-ai";
import type { Message } from "@study-agent/shared";

import type { StudyThinkingLevel } from "./providers.js";

/** 一轮内所有 assistant 消息的 token / 成本合计（I-07 / ADR-016 / ADR-023 记录用）。 */
export interface StudyTurnUsage {
  inputTokens: number;
  outputTokens: number;
  /** 思考链 token 数（属于 outputTokens 子集；provider 报告 > 0 时透传，ADR-016）。 */
  reasoningTokens?: number;
  /** 上游命中的前缀缓存读取 token 数（> 0 时透传，ADR-023）。 */
  cacheReadTokens?: number;
  /** 上游写入前缀缓存的 token 数（> 0 时透传，ADR-023）。 */
  cacheWriteTokens?: number;
  totalTokens: number;
  costUsd: number;
}

/** Pi 会话事件；从 subscribe 的参数推导，避免额外导出名。 */
export type StudySessionEvent = Parameters<
  Parameters<AgentSessionRuntime["session"]["subscribe"]>[0]
>[0];

/**
 * 默认禁用的 Pi 终端命令执行工具（ADR-019 第一步 / Stage 5）：
 * 保留文件读写（read / write / edit）供个人学习笔记使用，但默认排除 bash / powershell，
 * 防止课件不可信输入通过 Prompt Injection 执行本机系统命令。
 */
export const DEFAULT_EXCLUDED_BUILTIN_TOOLS = ["bash", "powershell"] as const;

export interface StudyRuntimeOptions {
  /** Pi 工作目录（docs/DESIGN.md §4.4：data/pi-workspace），必须已通过 workspace 边界校验。 */
  cwd: string;
  /** Pi agent 目录（凭据/设置等）；与 cwd 分离。 */
  agentDir: string;
  /** 会话文件目录；缺省用 Pi 默认。 */
  sessionDir?: string;
  modelRuntime: ModelRuntime;
  model: Model<Api>;
  /** 显式思考强度档位（ADR-023 第 3 条）：传 `"off"` 时向 DeepSeek 下发 `thinking: { type: "disabled" }`。 */
  thinkingLevel?: StudyThinkingLevel;
  /** 注入的 extension（工具 + before_agent_start 提示注入）。 */
  extensionFactories: ExtensionFactory[];
  /** 额外通过 customTools 提供的工具（目前 extension 已经注册，保留入口）。 */
  tools?: ToolDefinition[];
  /**
   * 是否启用 Pi 内建工具（read / write / edit 等），默认 true。
   *
   * ADR-019 修订 ADR-003：保留文件读写供学习笔记使用，但默认排除终端执行工具（见 `excludeTools`）。
   * 只有测试或显式收窄场景才置 false。
   */
  enableBuiltinTools?: boolean;
  /**
   * 禁用的内建工具名列表，默认 `DEFAULT_EXCLUDED_BUILTIN_TOOLS`（`["bash", "powershell"]`）。
   */
  excludeTools?: readonly string[];
}

export interface StudyTurnInput {
  /** 来自 SQLite 的历史消息（Pi 是唯一允许 import 的目录，这里做一次转换）。 */
  history: readonly Message[];
  userMessage: string;
  signal?: AbortSignal;
  onEvent?: (event: StudySessionEvent) => void;
}

export interface StudyTurnResult {
  sessionId: string;
  assistantText: string;
  /** 末条 assistant 消息的结束原因（如 "stop" | "length"，ADR-016）。 */
  stopReason: string;
  /** 是否因达到输出上限而截断（`stopReason === "length"`，ADR-016）。 */
  truncated: boolean;
  /** 本轮 token / 成本合计；Pi 报告 usage 时才有。 */
  usage?: StudyTurnUsage;
}

/**
 * 学习 agent 的 Pi 运行时封装（M0）。
 *
 * 约束：
 * - 不修改 Pi 内核，只用公开 SDK（createAgentSessionRuntime / extension / registerProvider）。
 * - 每回合用新的 in-memory 逻辑会话重放 SQLite 历史（docs/DESIGN.md §4.3），
 *   避免 Pi 自己的会话文件成为事实来源。
 * - compaction 与自动重试关闭（ADR-004）：P0 的上下文预算由 ContextBuilder 负责。
 */
export class StudyRuntime {
  private readonly runtime: AgentSessionRuntime;
  private readonly model: Model<Api>;

  private constructor(runtime: AgentSessionRuntime, model: Model<Api>) {
    this.runtime = runtime;
    this.model = model;
  }

  get sessionId(): string {
    return this.runtime.session.sessionId;
  }

  get session(): AgentSessionRuntime["session"] {
    return this.runtime.session;
  }

  static async create(options: StudyRuntimeOptions): Promise<StudyRuntime> {
    const settingsManager = SettingsManager.create(options.cwd, options.agentDir);
    settingsManager.setCompactionEnabled(false);
    settingsManager.setRetryEnabled(false);

    const createRuntime: CreateAgentSessionRuntimeFactory = async ({
      cwd,
      agentDir,
      sessionManager,
    }): Promise<CreateAgentSessionRuntimeResult> => {
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        settingsManager,
        modelRuntime: options.modelRuntime,
        resourceLoaderOptions: {
          extensionFactories: options.extensionFactories,
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
        },
      });

      const excludedTools =
        options.enableBuiltinTools === false
          ? undefined
          : [...(options.excludeTools ?? DEFAULT_EXCLUDED_BUILTIN_TOOLS)];

      const result = await createAgentSessionFromServices({
        services,
        sessionManager,
        model: options.model,
        ...(options.thinkingLevel === undefined ? {} : { thinkingLevel: options.thinkingLevel }),
        ...(options.enableBuiltinTools === false ? { noTools: "builtin" as const } : {}),
        ...(excludedTools && excludedTools.length > 0 ? { excludeTools: excludedTools } : {}),
        ...(options.tools === undefined ? {} : { customTools: options.tools }),
      });

      return { ...result, services, diagnostics: services.diagnostics };
    };

    const sessionManager = SessionManager.create(options.cwd, options.sessionDir);
    const runtime = await createAgentSessionRuntime(createRuntime, {
      cwd: options.cwd,
      agentDir: options.agentDir,
      sessionManager,
    });

    const diagnostics = runtime.diagnostics.filter((item) => item.type !== "info");
    if (diagnostics.length > 0) {
      const messages = diagnostics.map((item) => `${item.type}: ${item.message}`).join("; ");
      throw new Error(`Pi 运行时初始化诊断异常：${messages}`);
    }

    return new StudyRuntime(runtime, options.model);
  }

  /** 执行一轮 prompt：重建会话 → 重放历史 → 等待 assistant 文本。 */
  async runTurn(input: StudyTurnInput): Promise<StudyTurnResult> {
    input.signal?.throwIfAborted();

    await this.runtime.newSession({
      setup: async (sessionManager) => {
        for (const message of input.history) {
          sessionManager.appendMessage(toPiMessage(message, this.model));
        }
      },
    });

    const session = this.runtime.session;
    const unsubscribe =
      input.onEvent === undefined ? undefined : session.subscribe(input.onEvent);

    try {
      try {
        await session.prompt(input.userMessage);
        await session.waitForIdle();
      } catch (error) {
        if (!input.signal?.aborted) {
          const truncatedTool = findTruncatedToolCall(session.messages);
          const diag = inspectLastAssistant(session.messages);
          if (truncatedTool || diag?.stopReason === "length") {
            const reason =
              error instanceof Error ? sanitizeDiagnosticText(error.message) : String(error);
            const toolHint = truncatedTool ? `（工具 ${truncatedTool.toolName}）` : "";
            throw new Error(
              `Pi 工具调用或生成在达到输出上限时中断${toolHint}（session ${session.sessionId}，stopReason=length，error=${reason}）。`,
            );
          }
        }
        throw error;
      }
      const assistantDiag = inspectLastAssistant(session.messages);
      const stopReason = assistantDiag?.stopReason ?? "未知";
      const truncated = stopReason === "length";
      const text = session.getLastAssistantText();
      if (stopReason === "error") {
        const truncatedTool = findTruncatedToolCall(session.messages);
        const detail = assistantDiag?.errorMessage
          ? `，error=${assistantDiag.errorMessage}`
          : "";
        if (truncatedTool) {
          throw new Error(
            `Pi 工具调用 ${truncatedTool.toolName} 参数生成被输出上限截断后回合失败（session ${session.sessionId}，stopReason=length -> error${detail}）。`,
          );
        }
        throw new Error(
          `Pi 没有返回有效 assistant 文本（session ${session.sessionId}，stopReason=${stopReason}${detail}）。`,
        );
      }
      if (text === undefined) {
        const truncatedTool = findTruncatedToolCall(session.messages);
        if (truncatedTool) {
          const argDetail = truncatedTool.argumentsError
            ? `，argumentsError=${truncatedTool.argumentsError}`
            : "";
          throw new Error(
            `Pi 工具调用 ${truncatedTool.toolName} 参数生成达到输出上限被截断（session ${session.sessionId}，stopReason=length${argDetail}）。`,
          );
        }
        if (!truncated) {
          const detail = assistantDiag?.errorMessage
            ? `，error=${assistantDiag.errorMessage}`
            : "";
          throw new Error(
            `Pi 没有返回有效 assistant 文本（session ${session.sessionId}，stopReason=${stopReason}${detail}）。`,
          );
        }
      }
      const usage = sumUsage(session.messages);
      return {
        sessionId: session.sessionId,
        assistantText: text ?? "",
        stopReason,
        truncated,
        ...(usage === undefined ? {} : { usage }),
      };
    } finally {
      unsubscribe?.();
    }
  }

  /** 中断当前回合。 */
  abort(): void {
    this.runtime.session.abort();
  }

  async dispose(): Promise<void> {
    await this.runtime.dispose();
  }
}

function zeroUsage(): AssistantMessage["usage"] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/**
 * 汇总本轮所有 assistant 消息的 usage（工具循环会产生多条消息）。
 * Pi 未报告 usage 时返回 undefined，而不是伪造 0 成本。
 */
export function sumUsage(messages: readonly unknown[]): StudyTurnUsage | undefined {
  let seen = false;
  let reasoningTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  const total: StudyTurnUsage = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
  };
  for (const message of messages) {
    const candidate = message as { role?: unknown; usage?: AssistantMessage["usage"] };
    if (candidate.role !== "assistant" || !candidate.usage) continue;
    seen = true;
    total.inputTokens += candidate.usage.input ?? 0;
    total.outputTokens += candidate.usage.output ?? 0;
    reasoningTokens += candidate.usage.reasoning ?? 0;
    cacheReadTokens += candidate.usage.cacheRead ?? 0;
    cacheWriteTokens += candidate.usage.cacheWrite ?? 0;
    total.totalTokens += candidate.usage.totalTokens ?? 0;
    total.costUsd += candidate.usage.cost?.total ?? 0;
  }
  if (!seen) return undefined;
  if (reasoningTokens > 0) {
    total.reasoningTokens = reasoningTokens;
  }
  if (cacheReadTokens > 0) {
    total.cacheReadTokens = cacheReadTokens;
  }
  if (cacheWriteTokens > 0) {
    total.cacheWriteTokens = cacheWriteTokens;
  }
  return total;
}

function sanitizeDiagnosticText(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._-]+/giu, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{6,}/gu, "sk-[REDACTED]")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 300);
}

/**
 * 提取会话末条 assistant 消息的真实结束原因与错误信息（I-15）。
 * 过滤可能误带入的 Bearer / sk- 令牌片段，避免把密钥写入日志。
 */
export function inspectLastAssistant(
  messages: readonly unknown[],
): { stopReason: string; errorMessage?: string } | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const candidate = messages[index] as {
      role?: unknown;
      stopReason?: unknown;
      errorMessage?: unknown;
    };
    if (candidate?.role !== "assistant") continue;
    const stopReason =
      typeof candidate.stopReason === "string" && candidate.stopReason.trim().length > 0
        ? candidate.stopReason.trim()
        : "未知";
    let errorMessage: string | undefined;
    if (
      typeof candidate.errorMessage === "string" &&
      candidate.errorMessage.trim().length > 0
    ) {
      errorMessage = sanitizeDiagnosticText(candidate.errorMessage);
    }
    return errorMessage === undefined ? { stopReason } : { stopReason, errorMessage };
  }
  return null;
}

/**
 * 检测本轮是否存在因输出上限（`stopReason === "length"`）而被截断的工具调用（ADR-016 第 6 条）。
 */
export function findTruncatedToolCall(
  messages: readonly unknown[],
): { toolName: string; argumentsError?: string } | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const candidate = messages[index] as {
      role?: unknown;
      stopReason?: unknown;
      content?: unknown;
    };
    if (candidate?.role !== "assistant" || candidate.stopReason !== "length") continue;
    if (!Array.isArray(candidate.content)) continue;
    for (const block of candidate.content) {
      const item = block as { type?: unknown; name?: unknown; argumentsError?: unknown };
      if (item?.type !== "toolCall") continue;
      const toolName =
        typeof item.name === "string" && item.name.trim().length > 0
          ? item.name.trim()
          : "未知工具";
      const argumentsError =
        typeof item.argumentsError === "string" && item.argumentsError.trim().length > 0
          ? sanitizeDiagnosticText(item.argumentsError)
          : undefined;
      return argumentsError === undefined ? { toolName } : { toolName, argumentsError };
    }
  }
  return null;
}

/**
 * 把 SQLite 里存的 role/content 历史转成 Pi 的 Message。
 *
 * P0 只回放 user/assistant/system 三种；tool 结果依赖 toolCallId，由 P0-13 之后
 * 的回合内流程提供，M0 遇到直接报错而不是伪造。
 */
export function toPiMessage(message: Message, model: Model<Api>): PiMessage {
  switch (message.role) {
    case "user":
      return { role: "user", content: message.content, timestamp: Date.now() };
    case "system":
      return { role: "system", content: message.content, timestamp: Date.now() };
    case "assistant":
      return {
        role: "assistant",
        content: [{ type: "text", text: message.content }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: zeroUsage(),
        stopReason: "stop",
        timestamp: Date.now(),
      };
    case "tool":
      throw new Error("M0 不支持从 SQLite 回放 tool 消息（缺少 toolCallId）。");
    default:
      throw new Error(`未知消息角色：${String((message as { role?: unknown }).role)}`);
  }
}
