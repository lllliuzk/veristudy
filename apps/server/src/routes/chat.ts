import type { FastifyInstance } from "fastify";

import { chatStreamRequestSchema } from "@study-agent/shared";

import type { ChatService, SseSink } from "../chat/service.js";
import { AppError } from "../utils/errors.js";
import { errorMessage } from "../utils/logger.js";
import { parseWith } from "../utils/validate.js";
import { badRequest } from "../utils/errors.js";

export interface ChatRoutesOptions {
  chat: ChatService;
  answerTimeoutMs?: number;
}

const HEARTBEAT_MS = 15_000;
const DEFAULT_ANSWER_TIMEOUT_MS = 120_000;

export async function chatRoutes(
  app: FastifyInstance,
  options: ChatRoutesOptions,
): Promise<void> {
  const { chat } = options;
  const answerTimeoutMs = options.answerTimeoutMs ?? DEFAULT_ANSWER_TIMEOUT_MS;

  app.post("/chat/stream", async (request, reply) => {
    const body = parseWith(chatStreamRequestSchema, request.body);
    if (body.attachments && body.attachments.length > 0) {
      throw badRequest(
        "attachments_unsupported",
        "P0 暂不支持聊天附件，请先上传到课程文档。",
      );
    }
    chat.validateConceptScope(body.courseId, body.conceptId);

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    raw.flushHeaders?.();

    const controller = new AbortController();
    let closed = false;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, answerTimeoutMs);
    const onClose = (): void => {
      if (!raw.writableEnded) {
        closed = true;
        controller.abort();
      }
    };
    raw.on("close", onClose);

    const heartbeat = setInterval(() => {
      if (!closed && !raw.writableEnded) raw.write(": ping\n\n");
    }, HEARTBEAT_MS);

    const sink: SseSink = (event) => {
      if (closed || raw.writableEnded) return;
      raw.write(`event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`);
    };

    try {
      await chat.streamAnswer(
        {
          ...(body.sessionId === undefined ? {} : { sessionId: body.sessionId }),
          courseId: body.courseId,
          message: body.message,
          ...(body.documentIds === undefined ? {} : { documentIds: body.documentIds }),
          ...(body.groundingPolicy === undefined
            ? {}
            : { groundingPolicy: body.groundingPolicy }),
          ...(body.mode === undefined ? {} : { mode: body.mode }),
          ...(body.coachAction === undefined ? {} : { coachAction: body.coachAction }),
          ...(body.conceptId === undefined ? {} : { conceptId: body.conceptId }),
          ...(body.thinking === undefined ? {} : { thinking: body.thinking }),
          ...(body.procedureId === undefined ? {} : { procedureId: body.procedureId }),
          ...(body.pageRange === undefined ? {} : { pageRange: body.pageRange }),
          ...(body.questionId === undefined ? {} : { questionId: body.questionId }),
        },
        sink,
        controller.signal,
      );
    } catch (error) {
      request.log.warn({ err: error, detail: errorMessage(error) }, "chat stream failed");
      if (!closed && !raw.writableEnded) {
        sink({
          event: "error",
          data: {
            message: timedOut
              ? "回答生成超时，请重试。"
              : error instanceof AppError
                ? error.message
                : "回答生成失败，请稍后重试。",
          },
        });
      }
    } finally {
      clearTimeout(timeout);
      clearInterval(heartbeat);
      raw.off("close", onClose);
      if (!raw.writableEnded) raw.end();
    }
  });
}
