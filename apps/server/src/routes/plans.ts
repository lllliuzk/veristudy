import type { FastifyInstance } from "fastify";
import { z } from "zod";

import {
  createStudyPlanTaskRequestSchema,
  generateStudyPlanRequestSchema,
  isoCalendarDateSchema,
  rebalanceStudyPlanRequestSchema,
  updateStudyPlanRequestSchema,
  updateStudyPlanTaskRequestSchema,
} from "@study-agent/shared";

import type { PlanService } from "../plan/service.js";
import { parseWith } from "../utils/validate.js";

const dateQuerySchema = z.object({
  date: isoCalendarDateSchema.optional(),
  tzOffset: z.coerce.number().int().min(-840).max(840).optional(),
});

export interface PlanRoutesOptions {
  plans: PlanService;
}

/**
 * 课程级 AI 辅助动态学习计划与跨课程「今日总览」路由（ADR-028）。
 * 路由层仅做参数校验与转发，所有业务逻辑归 `PlanService`。
 */
export async function planRoutes(
  app: FastifyInstance,
  options: PlanRoutesOptions,
): Promise<void> {
  const { plans } = options;

  app.get("/today", async (request) => {
    const query = parseWith(dateQuerySchema, request.query ?? {});
    return plans.getTodayOverview({
      date: query.date,
      tzOffset: query.tzOffset,
    });
  });

  app.get<{ Params: { id: string } }>("/courses/:id/plan", async (request) => {
    const query = parseWith(dateQuerySchema, request.query ?? {});
    return plans.getCoursePlan(request.params.id, {
      date: query.date,
      tzOffset: query.tzOffset,
    });
  });

  app.post<{ Params: { id: string } }>("/courses/:id/plan/generate", async (request) => {
    const body = parseWith(generateStudyPlanRequestSchema, request.body);
    return plans.generatePlan(request.params.id, body);
  });

  app.patch<{ Params: { id: string } }>("/courses/:id/plan", async (request) => {
    const body = parseWith(updateStudyPlanRequestSchema, request.body);
    return plans.updatePlan(request.params.id, body);
  });

  app.post<{ Params: { id: string } }>("/courses/:id/plan/rebalance", async (request) => {
    const body = parseWith(rebalanceStudyPlanRequestSchema, request.body ?? {});
    return plans.rebalancePlan(request.params.id, body);
  });

  app.delete<{ Params: { id: string } }>("/courses/:id/plan", async (request, reply) => {
    plans.deletePlan(request.params.id);
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>("/courses/:id/plan/tasks", async (request, reply) => {
    const body = parseWith(createStudyPlanTaskRequestSchema, request.body);
    const task = plans.createManualTask(request.params.id, body);
    return reply.code(201).send({ task });
  });

  app.patch<{ Params: { id: string } }>("/plan-tasks/:id", async (request) => {
    const body = parseWith(updateStudyPlanTaskRequestSchema, request.body);
    return { task: plans.updateTask(request.params.id, body) };
  });

  app.delete<{ Params: { id: string } }>("/plan-tasks/:id", async (request, reply) => {
    plans.deleteTask(request.params.id);
    return reply.code(204).send();
  });
}
