import type { ExtensionAPI, ExtensionFactory, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type {
  BeforeAgentStartEvent,
  ToolCallEvent,
  ToolCallEventResult,
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";

/**
 * 系统提示分段（docs/DESIGN.md §4.4 / ADR-006）：
 * ContextBuilder 负责“内容段”，Pi 负责“工具协议段”；
 * 这里只把内容段拼到 Pi 生成的系统提示前面，不覆盖工具说明。
 */
export function composeSystemPrompt(base: string, content: string): string {
  const injected = content.trim();
  if (!injected) return base;
  const rest = base.trim();
  return rest ? `${injected}\n\n${rest}` : injected;
}

export interface StudyExtensionOptions {
  /** 由 P0-11 / P0-14 实现的学习工具；M0 可传占位工具。 */
  tools?: ToolDefinition[];
  /**
   * 计算要注入的系统提示内容段（角色、依据、引用规则）。
   * M0 用占位实现；P0-29 接入 ContextBuilder。
   */
  systemPromptContent?: (
    event: BeforeAgentStartEvent,
  ) => string | undefined | Promise<string | undefined>;
  /** 观测钩子：会话已绑定到 extension（启动或重绑时调用）。 */
  onSessionStart?: () => void;
  /** 工具开始执行（审计用，覆盖内建工具与自定义工具）。 */
  onToolStart?: (event: ToolExecutionStartEvent) => void;
  /** 工具执行结束（审计用）。 */
  onToolEnd?: (event: ToolExecutionEndEvent) => void;
  /** 工具执行前拦截钩子（ADR-019 二期：保护已有笔记免受静默覆写）。 */
  onToolCall?: (
    event: ToolCallEvent,
  ) => Promise<ToolCallEventResult | void> | ToolCallEventResult | void;
}

/**
 * 自建 extension：注册学习工具 + 在 before_agent_start 注入 ContextBuilder 的内容段。
 * 只使用 Pi 公开 API（registerTool / on），不触碰内核。
 */
export function createStudyExtension(options: StudyExtensionOptions = {}): ExtensionFactory {
  return (pi: ExtensionAPI): void => {
    for (const tool of options.tools ?? []) {
      pi.registerTool(tool);
    }

    pi.on("session_start", () => {
      options.onSessionStart?.();
    });

    pi.on("tool_execution_start", (event) => {
      options.onToolStart?.(event);
    });

    pi.on("tool_execution_end", (event) => {
      options.onToolEnd?.(event);
    });

    if (options.onToolCall) {
      pi.on("tool_call", async (event) => {
        return options.onToolCall?.(event);
      });
    }

    pi.on("before_agent_start", async (event) => {
      const content = await options.systemPromptContent?.(event);
      if (content === undefined) return;
      return { systemPrompt: composeSystemPrompt(event.systemPrompt, content) };
    });
  };
}
