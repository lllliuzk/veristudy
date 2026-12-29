import type { FetchLike } from "../llm/types.js";

export interface FetchCall {
  url: string;
  init: RequestInit;
  body: unknown;
  headers: Record<string, string>;
}

/** 注入 fetch：记录请求，绝不触网（docs/AGENTS.md 测试要求）。 */
export function createFakeFetch(
  handler: (call: FetchCall) => Response | Promise<Response>,
): { fetchImpl: FetchLike; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([key, value]) => [
        key.toLowerCase(),
        value,
      ]),
    );
    const call: FetchCall = {
      url,
      init: init ?? {},
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
      headers,
    };
    calls.push(call);
    return handler(call);
  };
  return { fetchImpl, calls };
}

/** 把若干文本块拼成 SSE / 流式响应体。 */
export function streamBody(parts: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
}
