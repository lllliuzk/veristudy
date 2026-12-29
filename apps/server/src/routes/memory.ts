import type { FastifyInstance } from "fastify";

import {
  conceptSelfCheckRequestSchema,
  createConceptRequestSchema,
  extractConceptsRequestSchema,
} from "@study-agent/shared";

import type { MemoryService } from "../memory/service.js";
import { parseWith } from "../utils/validate.js";

export interface MemoryRoutesOptions {
  memory: MemoryService;
}

/**
 * 原子概念、四级证据审计链与 FSRS-6 每日复习队列路由（ADR-022）。
 * 路由层只做协议校验与转发，所有业务均归 `MemoryService`。
 */
export async function memoryRoutes(
  app: FastifyInstance,
  options: MemoryRoutesOptions,
): Promise<void> {
  const { memory } = options;

  app.get<{ Params: { id: string } }>("/courses/:id/concepts", async (request) => {
    return { concepts: memory.listConcepts(request.params.id) };
  });

  app.post<{ Params: { id: string } }>("/courses/:id/concepts", async (request, reply) => {
    const body = parseWith(createConceptRequestSchema, request.body);
    const concept = memory.createManualConcept(request.params.id, body);
    return reply.code(201).send({ concept });
  });

  app.post<{ Params: { id: string } }>("/courses/:id/concepts/extract", async (request) => {
    const body = parseWith(extractConceptsRequestSchema, request.body ?? {});
    return memory.extractConcepts(request.params.id, body.documentIds);
  });

  app.delete<{ Params: { id: string } }>("/concepts/:id", async (request, reply) => {
    memory.deleteConcept(request.params.id);
    return reply.code(204).send();
  });

  app.get<{ Params: { id: string } }>("/concepts/:id/events", async (request) => {
    return memory.getConceptEvents(request.params.id);
  });

  app.post<{ Params: { id: string } }>("/concepts/:id/self-check", async (request) => {
    const body = parseWith(conceptSelfCheckRequestSchema, request.body);
    return memory.recordSelfCheck({
      conceptId: request.params.id,
      rating: body.rating,
      ...(body.note !== undefined ? { note: body.note } : {}),
    });
  });

  app.get<{ Params: { id: string } }>("/courses/:id/reviews/due", async (request) => {
    return memory.getDueReviewQueue(request.params.id);
  });
}
