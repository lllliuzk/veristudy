import multipart from "@fastify/multipart";
import Fastify, { type FastifyInstance } from "fastify";
import type { HealthDiagnosticsResponse } from "@study-agent/shared";

import type { ChatEngineFactory } from "./chat/types.js";
import type { AppConfig } from "./config/schema.js";
import type { Db } from "./db/connection.js";
import type { RoleClients } from "./llm/factory.js";
import type { JsonlLogger } from "./logging/jsonl.js";
import { MAX_UPLOAD_BYTES } from "./library/service.js";
import { chatRoutes } from "./routes/chat.js";
import { courseRoutes } from "./routes/courses.js";
import { documentRoutes } from "./routes/documents.js";
import { healthRoutes } from "./routes/health.js";
import { memoryRoutes } from "./routes/memory.js";
import { noteRoutes } from "./routes/notes.js";
import { planRoutes } from "./routes/plans.js";
import { procedureRoutes } from "./routes/procedures.js";
import { profileRoutes } from "./routes/profile.js";
import { questionRoutes } from "./routes/questions.js";
import { searchRoutes } from "./routes/search.js";
import { sessionRoutes } from "./routes/sessions.js";
import { createServices } from "./services.js";
import type { Logger } from "./utils/logger.js";
import { noopLogger } from "./utils/logger.js";

declare module "fastify" {
  interface FastifyInstance {
    config: AppConfig;
  }
}

export interface BuildAppOptions {
  config: AppConfig;
  /** 测试里传 false 关掉 Fastify 请求日志。 */
  logger?: boolean;
  /** 测试注入临时数据库 / mock clients，避免真实网络与磁盘写。 */
  db?: Db;
  clients?: RoleClients;
  jsonl?: JsonlLogger;
  engineFactory?: ChatEngineFactory;
  serviceLogger?: Logger;
  /** 测试里可关闭启动时的非终态文档重入队。 */
  startQueue?: boolean;
  /** 单次回答超时，默认 120s；测试可缩短。 */
  answerTimeoutMs?: number;
  /** 上传大小上限，默认 50MB；测试可调小以验证拒绝逻辑。 */
  maxUploadBytes?: number;
  /** 启动即预热 Pi 运行时（I-01：把首次提问的模型初始化成本挪出问答路径）。 */
  warmupPi?: boolean;
  /** 可选自定义诊断探测函数（供测试注入无网络探测，ADR-027）。 */
  probeDiagnostics?: () => Promise<HealthDiagnosticsResponse>;
}

/**
 * 组装 Fastify 实例：路由只做协议转换，业务逻辑在 service / repository 层
 * （docs/AGENTS.md 模块边界）。
 */
export function buildApp(options: BuildAppOptions): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? false });
  app.decorate("config", options.config);
  const serviceLogger =
    options.serviceLogger ??
    (options.logger ? (app.log as unknown as Logger) : noopLogger);
  const services = createServices({
    config: options.config,
    ...(options.db === undefined ? {} : { db: options.db }),
    ...(options.clients === undefined ? {} : { clients: options.clients }),
    ...(options.jsonl === undefined ? {} : { jsonl: options.jsonl }),
    ...(options.engineFactory === undefined
      ? {}
      : { engineFactory: options.engineFactory }),
    ...(options.warmupPi === undefined ? {} : { warmupPi: options.warmupPi }),
    logger: serviceLogger,
  });
  const maxUploadBytes = options.maxUploadBytes ?? MAX_UPLOAD_BYTES;

  app.register(multipart, {
    limits: {
      // 多留 1 字节，让业务层的字节计数先于 multipart 截断发现问题。
      fileSize: maxUploadBytes + 1,
      files: 1,
      fields: 10,
    },
  });
  app.register(healthRoutes, {
    prefix: "/api",
    ...(options.probeDiagnostics === undefined
      ? {}
      : { probeDiagnostics: options.probeDiagnostics }),
  });
  app.register(courseRoutes, {
    prefix: "/api",
    library: services.library,
    maxUploadBytes,
  });
  app.register(documentRoutes, { prefix: "/api", library: services.library });
  app.register(questionRoutes, {
    prefix: "/api",
    questions: services.questions,
    maxUploadBytes,
  });
  app.register(noteRoutes, {
    prefix: "/api",
    notes: services.notes,
  });
  app.register(memoryRoutes, {
    prefix: "/api",
    memory: services.memory,
  });
  app.register(planRoutes, {
    prefix: "/api",
    plans: services.plans,
  });
  app.register(profileRoutes, {
    prefix: "/api",
    profile: services.profile,
  });
  app.register(procedureRoutes, {
    prefix: "/api",
    procedures: services.procedures,
  });
  app.register(searchRoutes, {
    prefix: "/api",
    retriever: services.retriever,
    library: services.library,
  });
  app.register(sessionRoutes, { prefix: "/api", chat: services.chat });
  app.register(chatRoutes, {
    prefix: "/api",
    chat: services.chat,
    ...(options.answerTimeoutMs === undefined
      ? {}
      : { answerTimeoutMs: options.answerTimeoutMs }),
  });

  app.setErrorHandler((error, request, reply) => {
    const known = error as { statusCode?: number; code?: string; message?: string };
    const statusCode = known.statusCode ?? 500;
    if (statusCode >= 500) {
      request.log.error({ err: error }, "request failed");
    }
    if (known.code === "FST_REQ_FILE_TOO_LARGE") {
      return reply.code(413).send({
        error: { code: "file_too_large", message: "文件超过上传大小限制。" },
      });
    }
    if (known.code?.startsWith("FST_")) {
      return reply.code(400).send({
        error: { code: "upload_failed", message: known.message ?? "上传请求不合法。" },
      });
    }
    return reply.code(statusCode).send({
      error: {
        code: known.code ?? "internal_error",
        message:
          statusCode >= 500
            ? "服务内部错误。"
            : (known.message ?? "请求处理失败。"),
      },
    });
  });

  app.addHook("onReady", async () => {
    if (options.startQueue !== false) await services.start();
  });
  app.addHook("onClose", async () => {
    services.close();
  });

  return app;
}
