import type { FastifyInstance } from "fastify";

import {
  acceptProfileProposalRequestSchema,
  createProfileItemRequestSchema,
  profileProposalStatusSchema,
  updateProfileItemRequestSchema,
} from "@study-agent/shared";

import type { ProfileService } from "../memory/profile-service.js";
import { parseWith } from "../utils/validate.js";

export interface ProfileRoutesOptions {
  profile: ProfileService;
}

/**
 * 跨课程全局用户长期画像路由（ADR-029）。
 */
export async function profileRoutes(
  app: FastifyInstance,
  options: ProfileRoutesOptions,
): Promise<void> {
  const { profile } = options;

  app.get("/profile", async () => profile.getOverview());

  app.post("/profile/items", async (request, reply) => {
    const body = parseWith(createProfileItemRequestSchema, request.body);
    const item = profile.createItem(body);
    return reply.code(201).send({ item });
  });

  app.patch<{ Params: { id: string } }>("/profile/items/:id", async (request) => {
    const body = parseWith(updateProfileItemRequestSchema, request.body);
    const item = profile.updateItem(request.params.id, body);
    return { item };
  });

  app.delete<{ Params: { id: string } }>("/profile/items/:id", async (request, reply) => {
    profile.deleteItem(request.params.id);
    return reply.code(204).send();
  });

  app.get<{ Querystring: { status?: string } }>("/profile/proposals", async (request) => {
    const status = request.query.status
      ? parseWith(profileProposalStatusSchema, request.query.status)
      : undefined;
    return profile.listProposals(status);
  });

  app.post<{ Params: { id: string } }>("/profile/proposals/:id/accept", async (request) => {
    const body = parseWith(acceptProfileProposalRequestSchema, request.body ?? {});
    return profile.acceptProposal(request.params.id, body);
  });

  app.post<{ Params: { id: string } }>("/profile/proposals/:id/reject", async (request) => {
    const proposal = profile.rejectProposal(request.params.id);
    return { proposal };
  });
}
