import type { FastifyInstance } from "fastify";

import { searchQuerySchema } from "@study-agent/shared";

import type { LibraryService } from "../library/service.js";
import type { Retriever } from "../retrieval/retriever.js";
import { parseWith } from "../utils/validate.js";

export interface SearchRoutesOptions {
  retriever: Retriever;
  library: LibraryService;
}

/** 调试用检索接口：不启用 query rewrite，避免每次调试都调用模型。 */
export async function searchRoutes(
  app: FastifyInstance,
  options: SearchRoutesOptions,
): Promise<void> {
  const { retriever, library } = options;

  app.get("/search", async (request) => {
    const query = parseWith(searchQuerySchema, request.query);
    library.getCourseDetail(query.courseId);
    const documentIds = query.documentIds
      ?.split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    const result = await retriever.search({
      courseId: query.courseId,
      query: query.q,
      mode: query.mode ?? "hybrid",
      ...(documentIds && documentIds.length > 0 ? { documentIds } : {}),
      ...(query.topK === undefined ? {} : { topK: query.topK }),
      rewrite: false,
    });
    return {
      hits: result.hits,
      warnings: result.warnings,
      queryVariants: result.queryVariants,
    };
  });
}
