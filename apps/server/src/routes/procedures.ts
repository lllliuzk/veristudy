import type { FastifyInstance } from "fastify";

import {
  draftProcedureRequestSchema,
  evolveProcedureRequestSchema,
  procedureProposalStatusSchema,
  rollbackProcedureRequestSchema,
  upsertProcedureRequestSchema,
} from "@study-agent/shared";

import type { ProcedureService } from "../procedures/service.js";
import { parseWith } from "../utils/validate.js";

export interface ProcedureRoutesOptions {
  procedures: ProcedureService;
}

/**
 * 可版本化演进的 Procedure 流程记忆路由（ADR-030）。
 */
export async function procedureRoutes(
  app: FastifyInstance,
  options: ProcedureRoutesOptions,
): Promise<void> {
  const { procedures } = options;

  app.get("/procedures", async () => procedures.listProcedures());

  app.get<{ Querystring: { procedureId?: string; status?: string } }>(
    "/procedures/proposals",
    async (request) => {
      const status = request.query.status
        ? parseWith(procedureProposalStatusSchema, request.query.status)
        : undefined;
      return procedures.listProposals({
        ...(request.query.procedureId ? { procedureId: request.query.procedureId } : {}),
        ...(status === undefined ? {} : { status }),
      });
    },
  );

  app.post("/procedures/draft", async (request, reply) => {
    const body = parseWith(draftProcedureRequestSchema, request.body);
    const proposal = await procedures.draftProposal(body);
    return reply.code(201).send({ proposal });
  });

  app.post<{ Params: { id: string } }>(
    "/procedures/proposals/:id/apply",
    async (request) => procedures.applyProposal(request.params.id),
  );

  app.post<{ Params: { id: string } }>(
    "/procedures/proposals/:id/reject",
    async (request) => {
      const proposal = await procedures.rejectProposal(request.params.id);
      return { proposal };
    },
  );

  app.get<{ Params: { id: string }; Querystring: { courseId?: string } }>(
    "/procedures/:id",
    async (request) => procedures.getProcedureDetail(request.params.id, request.query.courseId),
  );

  app.put<{ Params: { id: string } }>("/procedures/:id", async (request) => {
    const body = parseWith(upsertProcedureRequestSchema, request.body);
    const procedure = await procedures.saveManualProcedure(request.params.id, body);
    return { procedure };
  });

  app.delete<{ Params: { id: string } }>("/procedures/:id", async (request, reply) => {
    await procedures.deleteProcedure(request.params.id);
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>("/procedures/:id/evolve", async (request, reply) => {
    const body = parseWith(evolveProcedureRequestSchema, request.body);
    const proposal = await procedures.evolveProposal(request.params.id, body);
    return reply.code(201).send({ proposal });
  });

  app.post<{ Params: { id: string } }>("/procedures/:id/rollback", async (request) => {
    const body = parseWith(rollbackProcedureRequestSchema, request.body);
    const procedure = await procedures.rollbackProcedure(
      request.params.id,
      body.targetVersion,
    );
    return { procedure };
  });
}
