import type { FastifyInstance } from "fastify";

import { parseQuestionJsonRequestSchema } from "@study-agent/shared";

import type { QuestionService, StagedQuestionFile } from "../library/question-service.js";
import { badRequest } from "../utils/errors.js";
import { parseWith } from "../utils/validate.js";

export interface QuestionRoutesOptions {
  questions: QuestionService;
  maxUploadBytes: number;
}

function parseOptionalPageField(raw: string, fieldName: string): number {
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw badRequest("invalid_page_range", `${fieldName} 必须是正整数。`);
  }
  return num;
}

export async function questionRoutes(
  app: FastifyInstance,
  options: QuestionRoutesOptions,
): Promise<void> {
  const { questions } = options;

  app.post("/questions/parse", async (request, reply) => {
    if (request.isMultipart()) {
      let courseId = "";
      let startPage: number | undefined;
      let endPage: number | undefined;
      let staged: StagedQuestionFile | null = null;
      try {
        for await (const part of request.parts()) {
          if (part.type === "file") {
            if (staged) {
              part.file.resume();
              continue;
            }
            staged = await questions.stageQuestionFile({
              filename: part.filename,
              stream: part.file,
              maxPdfBytes: options.maxUploadBytes,
            });
          } else if (typeof part.value === "string") {
            const val = part.value.trim();
            if (part.fieldname === "courseId") courseId = val;
            else if (part.fieldname === "startPage" && val) {
              startPage = parseOptionalPageField(val, "startPage");
            } else if (part.fieldname === "endPage" && val) {
              endPage = parseOptionalPageField(val, "endPage");
            }
          }
        }
        if (!staged) throw badRequest("missing_file", "请上传题目文件（PDF 或截图）。");
        if (!courseId) throw badRequest("missing_course_id", "请提供所属课程 courseId。");
        const question = await questions.commitStagedQuestion({
          staged,
          courseId,
          ...(startPage !== undefined ? { startPage } : {}),
          ...(endPage !== undefined ? { endPage } : {}),
        });
        staged = null;
        return reply.code(201).send({ question });
      } finally {
        if (staged) await staged.cleanup();
      }
    }

    const body = parseWith(parseQuestionJsonRequestSchema, request.body);
    const question = questions.parseTextQuestion(body);
    return reply.code(201).send({ question });
  });

  app.get<{ Params: { id: string } }>("/questions/:id", async (request) => {
    return { question: questions.getQuestion(request.params.id) };
  });
}
