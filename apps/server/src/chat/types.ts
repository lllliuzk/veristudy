import type {
  ChatModelRole,
  ChunkHit,
  Message,
  NoteProposal,
  ToolActivityData,
} from "@study-agent/shared";

import type { StudySessionEvent } from "../pi/runtime.js";

/** 本轮模型调用的 token 成本（I-07 / ADR-016 / ADR-023：写入 answer.jsonl）。 */
export interface ChatTokenUsage {
  inputTokens: number;
  outputTokens: number;
  /** 思考链 token 数（属于 outputTokens 子集；provider 报告 > 0 时存在，ADR-016）。 */
  reasoningTokens?: number;
  /** 上游命中的前缀缓存读取 token 数（> 0 时透传，ADR-023）。 */
  cacheReadTokens?: number;
  /** 上游写入前缀缓存的 token 数（> 0 时透传，ADR-023）。 */
  cacheWriteTokens?: number;
  totalTokens: number;
  costUsd: number;
}

export interface ChatEngineRunInput {
  systemPrompt: string;
  history: readonly Message[];
  userMessage: string;
  signal?: AbortSignal;
  /** 原始事件流（诊断 / 审计用）。 */
  onEvent?: (event: StudySessionEvent) => void;
  /**
   * 生成层流式增量（I-02）。
   * 引擎把模型正文的 `text_delta` 原样转出，引用标记的剥离由 ChatService 负责。
   */
  onTextDelta?: (delta: string) => void;
}

export interface ChatEngineRunResult {
  /** 本轮权威正文（最后一条 assistant 消息，可能仍带 `[[cite:…]]` 标记）。 */
  text: string;
  sessionId: string;
  /** 本轮实际调用的模型 ID（用于 answer.jsonl 观测，ADR-023）。 */
  model?: string;
  /** 末条 assistant 消息的结束原因（如 "stop" | "length"，ADR-016；测试 fake 未提供时缺省 "stop"）。 */
  stopReason?: string;
  /** 是否因达到输出上限被截断（`stopReason === "length"`，ADR-016）。 */
  truncated?: boolean;
  /** 本轮通过 `course_search` / `read_page` 取得的 chunk，进入回合级引用校验池（I-03 / ADR-012）。 */
  toolHits?: ChunkHit[];
  /** 本轮 token 成本；引擎无法统计时缺省。 */
  usage?: ChatTokenUsage;
}

/** 聊天引擎：默认实现是 Pi（apps/server/src/pi/chat-engine.ts），测试可注入 fake。 */
export interface ChatEngine {
  run(input: ChatEngineRunInput): Promise<ChatEngineRunResult>;
  abort(): void;
  dispose(): Promise<void>;
}

export interface ChatScope {
  courseId: string;
  sessionId?: string;
  documentIds?: readonly string[];
  /**
   * 是否注册 `course_search`（I-03 / D-1 方案 C）。
   * 预检索足够时为 false：常规问答只跑一条检索管线。
   */
  enableCourseSearch: boolean;
  /** 本轮路由到的快/慢思考角色（ADR-023 第 3 条；缺省按 `"fast"` 处理）。 */
  chatRole?: ChatModelRole;
  /** 回合级预检索结果：工具同 query 时直接复用，避免第二次管线与第二次重排。 */
  prefetched?: { query: string; hits: readonly ChunkHit[] };
  /** Agent 修改已有笔记触发 Diff 提案时的回调（由 ChatService 转为 SSE `note_proposal` 事件，ADR-019 二期）。 */
  onNoteProposal?: (proposal: NoteProposal) => void;
  /** 工具执行实时进度回调（由 ChatService 转为 SSE `tool_activity` 事件，P1.5 Stage 5 / ADR-027）。 */
  onToolActivity?: (activity: ToolActivityData) => void;
}

export type ChatEngineFactory = (scope: ChatScope) => Promise<ChatEngine>;
