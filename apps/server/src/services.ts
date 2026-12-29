import { join } from "node:path";

import type { AppConfig } from "./config/schema.js";
import type { Db } from "./db/connection.js";
import { createDatabase, VectorIndex } from "./db/index.js";
import { IngestQueue } from "./ingest/queue.js";
import { IngestService } from "./ingest/service.js";
import { SummaryQueue, SummaryTreeService } from "./ingest/summary-tree.js";
import type { RoleClients } from "./llm/factory.js";
import { createClients } from "./llm/factory.js";
import type { JsonlLogger } from "./logging/jsonl.js";
import { createJsonlLogger } from "./logging/jsonl.js";
import { createPiChatEngineFactory } from "./pi/chat-engine.js";
import { assertNoSecretFiles, resolvePiWorkspace } from "./pi/workspace.js";
import { MemoryService } from "./memory/service.js";
import { ProfileExtractQueue } from "./memory/profile-extractor.js";
import { ProfileService } from "./memory/profile-service.js";
import { SessionSummaryQueue, SessionSummaryService } from "./memory/session-summary.js";
import { NotesService } from "./notes/service.js";
import { PlanService } from "./plan/service.js";
import { ProcedureService } from "./procedures/service.js";
import { Retriever } from "./retrieval/retriever.js";
import { LibraryService } from "./library/service.js";
import { QuestionService } from "./library/question-service.js";
import { ChatService } from "./chat/service.js";
import type { ChatEngineFactory } from "./chat/types.js";
import type { Logger } from "./utils/logger.js";
import { noopLogger } from "./utils/logger.js";

export interface ServiceOptions {
  config: AppConfig;
  db?: Db;
  clients?: RoleClients;
  logger?: Logger;
  jsonl?: JsonlLogger;
  engineFactory?: ChatEngineFactory;
  env?: NodeJS.ProcessEnv;
  /** 真实服务启动时预热 Pi 运行时（测试/评测默认关闭，避免联网与磁盘写）。 */
  warmupPi?: boolean;
}

export interface Services {
  db: Db;
  clients: RoleClients;
  vectorIndex: VectorIndex;
  ingest: IngestService;
  queue: IngestQueue;
  summaryTree: SummaryTreeService;
  summaryQueue: SummaryQueue;
  retriever: Retriever;
  library: LibraryService;
  questions: QuestionService;
  notes: NotesService;
  memory: MemoryService;
  profile: ProfileService;
  profileExtractQueue: ProfileExtractQueue;
  procedures: ProcedureService;
  plans: PlanService;
  sessionSummary: SessionSummaryService;
  sessionSummaryQueue: SessionSummaryQueue;
  chat: ChatService;
  jsonl: JsonlLogger;
  /** 启动时重新入队非终态文档 + 校验 Pi 工作目录边界；由 app onReady 或脚本调用。 */
  start(): Promise<void>;
  close(): void;
}

/**
 * 服务容器：HTTP 入口与 eval / smoke 脚本共用同一套组装，
 * 避免两边配置与检索链路出现分叉。
 */
export function createServices(options: ServiceOptions): Services {
  const logger = options.logger ?? noopLogger;
  const ownsDb = options.db === undefined;
  const db = options.db ?? createDatabase(join(options.config.paths.dataDir, "study.db"));
  const clients = options.clients ?? createClients(options.config, { env: options.env, logger });
  const jsonl = options.jsonl ?? createJsonlLogger({ dataDir: options.config.paths.dataDir, logger });
  const vectorIndex = new VectorIndex(db);
  const summaryTree = new SummaryTreeService({
    db,
    config: options.config,
    fastChat: clients.fastChat ?? clients.chat,
    logger,
    jsonl,
  });
  const summaryQueue = new SummaryQueue(summaryTree, db, { logger });
  const ingest = new IngestService({
    db,
    config: options.config,
    embedding: clients.embedding,
    fastChat: clients.fastChat ?? clients.chat,
    ocr: clients.ocr ?? null,
    vectorIndex,
    summaryQueue,
    logger,
    jsonl,
  });
  const queue = new IngestQueue(ingest, db, { logger });
  const retriever = new Retriever({ db, config: options.config, clients, vectorIndex, logger, jsonl });
  const library = new LibraryService({
    db,
    config: options.config,
    queue,
    summaryQueue,
    ingest,
    vectorIndex,
    ocr: clients.ocr ?? null,
    logger,
  });
  const questions = new QuestionService({
    db,
    config: options.config,
    ocr: clients.ocr ?? null,
  });
  const notes = new NotesService({
    db,
    config: options.config,
    library,
    queue,
    retriever,
    fastChat: clients.fastChat ?? clients.chat,
    logger,
  });
  const memory = new MemoryService({
    db,
    config: options.config,
    fastChat: clients.fastChat ?? clients.chat,
    logger,
  });
  const profile = new ProfileService(db);
  const profileExtractQueue = new ProfileExtractQueue({
    db,
    config: options.config,
    fastChat: clients.fastChat ?? clients.chat,
    logger,
    jsonl,
  });
  const procedures = new ProcedureService({
    db,
    config: options.config,
    fastChat: clients.fastChat ?? clients.chat,
    logger,
  });
  const plans = new PlanService({
    db,
    memory,
    profile,
    fastChat: clients.fastChat ?? clients.chat,
    logger,
  });
  const sessionSummary = new SessionSummaryService({
    db,
    config: options.config,
    fastChat: clients.fastChat ?? clients.chat,
    logger,
    jsonl,
  });
  const sessionSummaryQueue = new SessionSummaryQueue(
    sessionSummary,
    db,
    options.config,
    { logger },
  );
  const engineFactory =
    options.engineFactory ??
    createPiChatEngineFactory({
      config: options.config,
      db,
      retriever,
      ingest,
      notes,
      logger,
      env: options.env ?? process.env,
      onToolAudit: (record) => jsonl.write("tools", { ...record }),
      warmup: options.warmupPi === true,
    });
  const chat = new ChatService({
    db,
    config: options.config,
    retriever,
    engineFactory,
    chatClient: clients.fastChat ?? clients.chat,
    memory,
    profile,
    profileExtractQueue,
    procedures,
    plans,
    notes,
    sessionSummaryQueue,
    readExtractedPage: (documentId, page) => ingest.readExtractedPage(documentId, page),
    logger,
    jsonl,
  });
  let started = false;

  return {
    db,
    clients,
    vectorIndex,
    ingest,
    queue,
    summaryTree,
    summaryQueue,
    retriever,
    library,
    questions,
    notes,
    memory,
    profile,
    profileExtractQueue,
    procedures,
    plans,
    sessionSummary,
    sessionSummaryQueue,
    chat,
    jsonl,
    async start() {
      if (started) return;
      started = true;
      // I-08 / D-3 / ADR-019 二期：启动断言——Pi 工作目录与受管笔记挂载点边界 + 无可读密钥文件。
      const workspace = resolvePiWorkspace(options.config.pi.cwd);
      await assertNoSecretFiles(workspace);
      await notes.validateStartup();
      await procedures.initialize();
      queue.start();
      summaryQueue.start();
    },
    close() {
      queue.stop();
      summaryQueue.stop();
      sessionSummaryQueue.stop();
      profileExtractQueue.stop();
      chat.abortAll();
      if (ownsDb) db.close();
    },
  };
}
