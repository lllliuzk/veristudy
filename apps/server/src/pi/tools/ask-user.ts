import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

export interface AskUserDeps {
  /**
   * 通过 UI 向用户提问；M0 未提供时只回显问题，由调用方在 P1 Inbox 中接入。
   */
  ask?: (question: string, options?: string[]) => Promise<string | undefined>;
}

export interface AskUserParams {
  question: string;
  options?: string[];
}

/**
 * 向用户追问（澄清需求 / 确认理解）。P1 接入 Inbox 队列。
 */
export function createAskUserTool(deps: AskUserDeps = {}): ToolDefinition {
  return defineTool({
    name: "ask_user",
    label: "追问用户",
    description: "在信息不足时向用户提一个简短问题。",
    promptSnippet: "ask_user(question, options?) — 向用户追问",
    parameters: Type.Object({
      question: Type.String(),
      options: Type.Optional(Type.Array(Type.String())),
    }),
    async execute(_toolCallId, params) {
      const answer = await deps.ask?.(params.question, params.options);
      return {
        content: [
          {
            type: "text",
            text: answer ?? "已记录问题（UI 追问在 P1 接入）。",
          },
        ],
        details: { answered: answer !== undefined },
      };
    },
  });
}
