import { createReadStream } from "node:fs";

import type { FastifyInstance } from "fastify";

import { reindexDocumentRequestSchema, updateDocumentRequestSchema } from "@study-agent/shared";

import type { LibraryService } from "../library/service.js";
import { badRequest } from "../utils/errors.js";
import { parseWith } from "../utils/validate.js";

export interface DocumentRoutesOptions {
  library: LibraryService;
}

const MIME_BY_KIND = {
  pdf: "application/pdf",
  markdown: "text/markdown; charset=utf-8",
  text: "text/plain; charset=utf-8",
  transcript: "text/plain; charset=utf-8",
} as const;

export async function documentRoutes(
  app: FastifyInstance,
  options: DocumentRoutesOptions,
): Promise<void> {
  const { library } = options;

  app.get<{ Params: { id: string } }>("/documents/:id", async (request) => {
    return { document: library.getDocument(request.params.id) };
  });

  app.patch<{ Params: { id: string } }>("/documents/:id", async (request) => {
    const body = parseWith(updateDocumentRequestSchema, request.body);
    const document = library.updateDocument(request.params.id, body);
    return { document };
  });

  app.post<{ Params: { id: string } }>(
    "/documents/:id/reindex",
    async (request, reply) => {
      const hasBody =
        request.body !== undefined &&
        request.body !== null &&
        (typeof request.body !== "string" || request.body.trim().length > 0);
      const parsed = hasBody ? parseWith(reindexDocumentRequestSchema, request.body) : {};
      const document = library.reindex(
        request.params.id,
        parsed.visionPages !== undefined ? { visionPages: parsed.visionPages } : undefined,
      );
      return reply.code(202).send({ document });
    },
  );

  app.get<{ Params: { id: string } }>("/documents/:id/summaries", async (request) => {
    return library.getDocumentSummaries(request.params.id);
  });

  app.post<{ Params: { id: string } }>(
    "/documents/:id/summarize",
    async (request, reply) => {
      const result = library.summarizeDocument(request.params.id);
      return reply.code(202).send(result);
    },
  );

  app.get<{ Params: { id: string; page: string } }>(
    "/documents/:id/pages/:page",
    async (request) => {
      const page = Number(request.params.page);
      if (!Number.isInteger(page) || page <= 0) {
        throw badRequest("invalid_page", "页码必须是正整数。");
      }
      const result = await library.getPage(request.params.id, page);
      return { documentId: request.params.id, ...result };
    },
  );

  app.get<{ Params: { id: string } }>("/documents/:id/file", async (request, reply) => {
    const { document, path } = await library.getFile(request.params.id);
    const filename = encodeURIComponent(document.title);
    return reply
      .type(MIME_BY_KIND[document.kind])
      .header("Content-Disposition", `inline; filename*=UTF-8''${filename}`)
      .send(createReadStream(path));
  });

  app.delete<{ Params: { id: string } }>("/documents/:id", async (request, reply) => {
    await library.deleteDocument(request.params.id);
    return reply.code(204).send();
  });
}
