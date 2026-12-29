import type { FastifyInstance } from "fastify";

import { createCourseRequestSchema, updateCourseRequestSchema } from "@study-agent/shared";

import type { LibraryService, StagedUpload } from "../library/service.js";
import { badRequest } from "../utils/errors.js";
import { parseWith } from "../utils/validate.js";

export interface CourseRoutesOptions {
  library: LibraryService;
  maxUploadBytes: number;
}

export async function courseRoutes(
  app: FastifyInstance,
  options: CourseRoutesOptions,
): Promise<void> {
  const { library } = options;

  app.get("/courses", async () => ({ courses: library.listCourses() }));

  app.post("/courses", async (request, reply) => {
    const body = parseWith(createCourseRequestSchema, request.body);
    const course = library.createCourse(body);
    return reply.code(201).send({ course });
  });

  app.get<{ Params: { id: string } }>("/courses/:id", async (request) => {
    return library.getCourseDetail(request.params.id);
  });

  app.patch<{ Params: { id: string } }>("/courses/:id", async (request) => {
    const body = parseWith(updateCourseRequestSchema, request.body);
    const course = library.updateCourse(request.params.id, body);
    return { course };
  });

  app.post<{ Params: { id: string } }>(
    "/courses/:id/documents",
    async (request, reply) => {
      const fields: {
        kind?: string;
        linkedDocumentId?: string;
        alignmentMode?: string;
        linkedDocumentIds?: string[];
        title?: string;
      } = {};
      let staged: StagedUpload | null = null;
      try {
        for await (const part of request.parts()) {
          if (part.type === "file") {
            if (staged) {
              part.file.resume();
              continue;
            }
            staged = await library.stageUploadFile({
              courseId: request.params.id,
              filename: part.filename,
              stream: part.file,
              maxBytes: options.maxUploadBytes,
            });
          } else {
            const rawVal = typeof part.value === "string" ? part.value.trim() : "";
            if (!rawVal) continue;
            if (part.fieldname === "kind") fields.kind = rawVal;
            else if (part.fieldname === "linkedDocumentId") fields.linkedDocumentId = rawVal;
            else if (part.fieldname === "alignmentMode") fields.alignmentMode = rawVal;
            else if (part.fieldname === "linkedDocumentIds") {
              if (rawVal.startsWith("[")) {
                try {
                  const parsed: unknown = JSON.parse(rawVal);
                  if (Array.isArray(parsed)) {
                    fields.linkedDocumentIds = parsed
                      .filter((item): item is string => typeof item === "string")
                      .map((item) => item.trim())
                      .filter(Boolean);
                  }
                } catch {
                  throw badRequest("invalid_linked_document", "linkedDocumentIds 不是合法 JSON 数组。");
                }
              } else {
                fields.linkedDocumentIds = rawVal
                  .split(",")
                  .map((item) => item.trim())
                  .filter(Boolean);
              }
            } else if (part.fieldname === "title") fields.title = rawVal;
          }
        }
        if (!staged) throw badRequest("missing_file", "请选择要上传的文件。");
        const document = await library.commitStagedUpload({
          staged,
          ...(fields.kind !== undefined ? { kind: fields.kind } : {}),
          ...(fields.linkedDocumentId !== undefined
            ? { linkedDocumentId: fields.linkedDocumentId }
            : {}),
          ...(fields.alignmentMode !== undefined
            ? { alignmentMode: fields.alignmentMode }
            : {}),
          ...(fields.linkedDocumentIds !== undefined
            ? { linkedDocumentIds: fields.linkedDocumentIds }
            : {}),
          ...(fields.title !== undefined ? { title: fields.title } : {}),
        });
        staged = null;
        return reply.code(201).send({ document });
      } finally {
        if (staged) await staged.cleanup();
      }
    },
  );

  app.delete<{ Params: { id: string } }>("/courses/:id", async (request, reply) => {
    await library.deleteCourse(request.params.id);
    return reply.code(204).send();
  });
}
