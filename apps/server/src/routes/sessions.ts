import type { FastifyInstance } from "fastify";

import {
  chunkLookupRequestSchema,
  createSessionRequestSchema,
  updateSessionRequestSchema,
} from "@study-agent/shared";

import type { ChatService } from "../chat/service.js";
import { parseWith } from "../utils/validate.js";

export interface SessionRoutesOptions {
  chat: ChatService;
}

export async function sessionRoutes(
  app: FastifyInstance,
  options: SessionRoutesOptions,
): Promise<void> {
  const { chat } = options;

  app.get<{ Querystring: { courseId?: string } }>("/sessions", async (request) => {
    return { sessions: chat.listSessions(request.query.courseId) };
  });

  app.post("/sessions", async (request, reply) => {
    const body = parseWith(createSessionRequestSchema, request.body);
    const session = chat.createSession(body);
    return reply.code(201).send({ session });
  });

  app.get<{ Params: { id: string } }>("/sessions/:id", async (request) => {
    return chat.getSessionDetail(request.params.id);
  });

  app.get<{ Params: { id: string } }>("/sessions/:id/coach", async (request) => {
    return { coachState: chat.getCoachState(request.params.id) };
  });

  app.get<{ Params: { id: string } }>("/sessions/:id/memory", async (request) => {
    return chat.getSessionMemory(request.params.id);
  });

  app.patch<{ Params: { id: string } }>("/sessions/:id", async (request) => {
    const body = parseWith(updateSessionRequestSchema, request.body);
    return {
      session: chat.updateSession(request.params.id, {
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.procedureId !== undefined ? { procedureId: body.procedureId } : {}),
      }),
    };
  });

  app.delete<{ Params: { id: string } }>("/sessions/:id", async (request, reply) => {
    chat.deleteSession(request.params.id);
    return reply.code(204).send();
  });

  app.post("/chunks/lookup", async (request) => {
    const body = parseWith(chunkLookupRequestSchema, request.body);
    return { hits: chat.lookupActiveChunks(body.courseId, body.chunkIds) };
  });
}
