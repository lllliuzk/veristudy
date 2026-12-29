import { createHash } from "node:crypto";

/**
 * 工具审计记录（ADR-003 / I-07 D-10 / I-08 D-3）。
 *
 * 隐私边界：只记工具名、入参键名、入参字节数与摘要哈希，不记明文入参，
 * 也不记绝对路径——审计用于"谁在什么时候调了什么、耗时多少、是否失败"。
 */
export interface ToolAuditRecord {
  toolName: string;
  /** `not_run` 表示工具没有真正执行（参数非法 / 被拒绝 / 中断）。 */
  status: "ok" | "error" | "not_run";
  durationMs: number | null;
  argKeys: string[];
  argBytes: number;
  argHash: string;
  /** 是否被 `tool_call` 策略拦截（ADR-019 二期：如笔记只读/越界/Diff 提案待确认）。 */
  blocked: boolean;
  /** 拦截原因短文本（不含本机绝对路径）。 */
  blockReason?: string;
}

export type ToolAuditSink = (record: ToolAuditRecord) => void;

export interface ToolStartEventLike {
  toolCallId: string;
  toolName: string;
  args: unknown;
}

export interface ToolEndEventLike {
  toolCallId: string;
  toolName: string;
  isError: boolean;
  durationMs?: number;
}

export interface ToolBlockedEventLike {
  toolCallId: string;
  toolName: string;
  args: unknown;
  reason: string;
}

export interface ToolAudit {
  onStart(event: ToolStartEventLike): void;
  onEnd(event: ToolEndEventLike): void;
  onBlocked(event: ToolBlockedEventLike): void;
}

function summarizeArgs(args: unknown): { argKeys: string[]; argBytes: number; argHash: string } {
  let serialized: string;
  try {
    serialized = JSON.stringify(args ?? null) ?? "null";
  } catch {
    serialized = String(args);
  }
  const argKeys =
    args !== null && typeof args === "object" && !Array.isArray(args)
      ? Object.keys(args as Record<string, unknown>).sort()
      : [];
  return {
    argKeys,
    argBytes: Buffer.byteLength(serialized, "utf8"),
    argHash: createHash("sha256").update(serialized).digest("hex").slice(0, 16),
  };
}

/**
 * 把 Pi 的 tool_execution_start / tool_execution_end 事件转成审计记录。
 * 每次调用只写一条记录（在 end 时写），没跑到 end 的调用无法得知耗时。
 */
export function createToolAudit(sink: ToolAuditSink): ToolAudit {
  const pending = new Map<string, { startedAt: number; summary: ReturnType<typeof summarizeArgs> }>();
  const blockedIds = new Set<string>();
  const now = (): number => Number(performance.now().toFixed(3));

  return {
    onStart(event) {
      pending.set(event.toolCallId, {
        startedAt: now(),
        summary: summarizeArgs(event.args),
      });
    },
    onBlocked(event) {
      blockedIds.add(event.toolCallId);
      pending.delete(event.toolCallId);
      const summary = summarizeArgs(event.args);
      sink({
        toolName: event.toolName,
        status: "not_run",
        durationMs: 0,
        argKeys: summary.argKeys,
        argBytes: summary.argBytes,
        argHash: summary.argHash,
        blocked: true,
        blockReason: event.reason,
      });
    },
    onEnd(event) {
      if (blockedIds.has(event.toolCallId)) {
        blockedIds.delete(event.toolCallId);
        pending.delete(event.toolCallId);
        return;
      }
      const started = pending.get(event.toolCallId);
      pending.delete(event.toolCallId);
      const summary = started?.summary ?? summarizeArgs(undefined);
      // Pi 只在工具真正执行时给 durationMs；缺失即表示没跑到 execute（被拒绝 / 参数非法）。
      const ran = event.durationMs !== undefined;
      const durationMs = ran
        ? event.durationMs
        : started === undefined
          ? null
          : Number((now() - started.startedAt).toFixed(3));
      sink({
        toolName: event.toolName,
        status: ran ? (event.isError ? "error" : "ok") : "not_run",
        durationMs: durationMs ?? null,
        argKeys: summary.argKeys,
        argBytes: summary.argBytes,
        argHash: summary.argHash,
        blocked: false,
      });
    },
  };
}
