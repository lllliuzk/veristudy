import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { isToolCallEventType, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type {
  ToolCallEvent,
  ToolCallEventResult,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { estimateTokens, type ChatModelRole, type ChunkHit } from "@study-agent/shared";

import type {
  ChatEngine,
  ChatEngineFactory,
  ChatEngineRunInput,
  ChatEngineRunResult,
  ChatScope,
} from "../chat/types.js";
import type { AppConfig } from "../config/schema.js";
import { formatReadPageEvidence } from "../context/builder.js";
import type { Db } from "../db/connection.js";
import { getDocument, listActiveChunksByPage } from "../db/index.js";
import type { IngestService } from "../ingest/service.js";
import type { NotesService } from "../notes/service.js";
import type { Retriever } from "../retrieval/retriever.js";
import { AppError } from "../utils/errors.js";
import type { Logger } from "../utils/logger.js";
import { noopLogger } from "../utils/logger.js";
import { PathSafetyError } from "../utils/paths.js";
import { createStudyExtension } from "./extension.js";
import {
  registerChatRoleProvider,
  type RegisteredChatProvider,
} from "./providers.js";
import { StudyRuntime, type StudySessionEvent } from "./runtime.js";
import { createToolAudit, type ToolAuditSink } from "./tool-audit.js";
import { createCourseSearchTool, createReadPageTool } from "./tools/index.js";
import { PiWorkspaceError, resolvePiWorkspace } from "./workspace.js";

export interface PiChatEngineOptions {
  config: AppConfig;
  db: Db;
  retriever: Retriever;
  ingest: IngestService;
  /** 可选受保护笔记服务（ADR-019 二期）：传入后启用 write/edit 的 tool_call Diff/快照护栏。 */
  notes?: NotesService;
  logger?: Logger;
  env?: NodeJS.ProcessEnv;
  /** 工具审计（写入 data/logs/tools.jsonl）；缺省不审计。 */
  onToolAudit?: ToolAuditSink;
  /** 进程启动时预热 ModelRuntime（真实服务开启；测试/评测保持关闭以免联网）。 */
  warmup?: boolean;
}

const READ_PAGE_MAX_CHUNKS = 8;
const READ_PAGE_MAX_TOKENS = 4_000;

interface SimulatedEditResult {
  ok: true;
  content: string;
}

interface SimulatedEditError {
  ok: false;
  error: string;
}

/** 模拟应用 Pi `edit` 工具的文本替换，供 `tool_call` 护栏计算修改后内容并生成 Unified Diff。 */
export function applySimulatedEdits(
  original: string,
  edits: readonly { oldText: string; newText: string }[],
): SimulatedEditResult | SimulatedEditError {
  if (edits.length === 0) {
    return { ok: false, error: "编辑操作列表不能为空。" };
  }
  const hasCrlf = original.includes("\r\n");
  let working = hasCrlf ? original.replace(/\r\n/gu, "\n") : original;

  for (const edit of edits) {
    const oldText = hasCrlf ? edit.oldText.replace(/\r\n/gu, "\n") : edit.oldText;
    const newText = hasCrlf ? edit.newText.replace(/\r\n/gu, "\n") : edit.newText;
    if (!oldText) {
      return { ok: false, error: "待替换文本 oldText 不能为空。" };
    }
    const firstIdx = working.indexOf(oldText);
    if (firstIdx < 0) {
      return { ok: false, error: "目标笔记中未找到待替换的 oldText，请重新读取后再编辑。" };
    }
    const secondIdx = working.indexOf(oldText, firstIdx + 1);
    if (secondIdx >= 0) {
      return { ok: false, error: "目标笔记中存在多处相同的 oldText，请补充上下文使其唯一匹配。" };
    }
    working = working.slice(0, firstIdx) + newText + working.slice(firstIdx + oldText.length);
  }

  return { ok: true, content: hasCrlf ? working.replace(/\n/gu, "\r\n") : working };
}

async function readExistingNoteForGuard(absPath: string): Promise<string | null> {
  try {
    return await readFile(absPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw error;
  }
}

interface PiServices {
  modelRuntime: ModelRuntime;
  getRoleProvider: (role: ChatModelRole) => RegisteredChatProvider;
}

class PiChatEngine implements ChatEngine {
  private runtime: StudyRuntime | null = null;
  private disposed = false;

  constructor(
    private readonly options: PiChatEngineOptions & {
      scope: ChatScope;
      services: PiServices;
    },
  ) {}

  async run(input: ChatEngineRunInput): Promise<ChatEngineRunResult> {
    if (this.disposed) throw new Error("聊天引擎已释放。");
    const { config, scope, services } = this.options;
    const toolHits = new Map<string, ChunkHit>();
    const searchCache = new Map<string, ChunkHit[]>();
    const prefetched = scope.prefetched;

    const record = (hits: readonly ChunkHit[]): ChunkHit[] => {
      for (const hit of hits) toolHits.set(hit.chunkId, hit);
      return [...hits];
    };

    const tools: ToolDefinition[] = [];
    // D-1 方案 C：预检索足够时不注册 course_search，常规问答只有一条检索管线。
    if (scope.enableCourseSearch) {
      tools.push(
        createCourseSearchTool({
          search: async (params) => {
            const query = params.query.trim();
            const topK = params.topK ?? 6;
            scope.onToolActivity?.({
              toolName: "course_search",
              label: "正在二次检索课程资料…",
            });
            const key = `${query}\u0000${String(topK)}`;
            const cached = searchCache.get(key);
            if (cached) return cached;
            // 同 query + 同 scope 复用预检索结果，避免第二次重排（D-11）。
            if (prefetched && query === prefetched.query.trim()) {
              const hits = record(prefetched.hits);
              searchCache.set(key, hits);
              return hits;
            }
            const result = await this.options.retriever.search({
              courseId: scope.courseId,
              query,
              topK,
              documentIds: scope.documentIds,
              signal: input.signal,
              purpose: "tool",
            });
            const hits = record(result.hits);
            searchCache.set(key, hits);
            return hits;
          },
        }),
      );
    }
    tools.push(
      createReadPageTool({
        readPage: async ({ documentId, page, chunkOffset }) => {
          const document = getDocument(this.options.db, documentId);
          if (!document || document.courseId !== scope.courseId) return null;
          if (
            scope.documentIds &&
            scope.documentIds.length > 0 &&
            !scope.documentIds.includes(documentId)
          ) {
            return {
              ok: false,
              error: `文档 ${documentId} 不在当前问答限定的文档范围内。`,
            };
          }
          if (document.pageCount !== null && page > document.pageCount) {
            return {
              ok: false,
              error: `文档《${document.title}》共有 ${document.pageCount} 页，请求的第 ${page} 页超出范围（有效页码 1-${document.pageCount}）。`,
            };
          }
          scope.onToolActivity?.({
            toolName: "read_page",
            label: `正在翻阅《${document.title}》第 ${page} 页`,
            documentTitle: document.title,
            page,
          });
          const pageChunks = listActiveChunksByPage(this.options.db, {
            courseId: scope.courseId,
            documentId,
            page,
          });
          if (pageChunks.length > 0) {
            const offset =
              chunkOffset !== undefined && Number.isFinite(chunkOffset)
                ? Math.max(0, Math.floor(chunkOffset))
                : 0;
            if (offset >= pageChunks.length) {
              return {
                ok: false,
                error: `文档《${document.title}》第 ${page} 页共有 ${pageChunks.length} 个片段（有效 chunkOffset 为 0-${pageChunks.length - 1}），请求的 chunkOffset=${offset} 超出范围。`,
              };
            }
            // ADR-024 / I-29：单次最多返回 8 块且控制在 ~4,000 tokens 内（至少返回 1 块），防单页长实录爆仓。
            const selectedChunks = [];
            let usedTokens = 0;
            for (
              let idx = offset;
              idx < pageChunks.length && selectedChunks.length < READ_PAGE_MAX_CHUNKS;
              idx += 1
            ) {
              const candidate = pageChunks[idx]!;
              const cost = estimateTokens(candidate.text) + 30;
              if (selectedChunks.length > 0 && usedTokens + cost > READ_PAGE_MAX_TOKENS) {
                break;
              }
              selectedChunks.push(candidate);
              usedTokens += cost;
            }
            const nextChunkOffset = offset + selectedChunks.length;
            record(
              selectedChunks.map((meta) => ({
                ...meta,
                score: 1,
                matchedBy: "read_page" as const,
              })),
            );
            return {
              text: formatReadPageEvidence({
                documentId: document.id,
                documentTitle: document.title,
                page,
                pageCount: document.pageCount,
                chunks: selectedChunks,
                chunkOffset: offset,
                totalChunks: pageChunks.length,
                ...(nextChunkOffset < pageChunks.length ? { nextChunkOffset } : {}),
              }),
            };
          }
          const fallbackText = await this.options.ingest.readExtractedPage(
            documentId,
            page,
          );
          if (fallbackText === null) return null;
          return {
            text: formatReadPageEvidence({
              documentId: document.id,
              documentTitle: document.title,
              page,
              pageCount: document.pageCount,
              chunks: [],
              fallbackText,
            }),
          };
        },
      }),
    );

    const audit = createToolAudit((record_) => this.options.onToolAudit?.(record_));
    const notes = this.options.notes;
    const runtimeCwd = notes ? notes.defaultRootDir : config.pi.cwd;
    if (notes) {
      await mkdir(runtimeCwd, { recursive: true });
    }

    const onToolCall = notes
      ? async (event: ToolCallEvent): Promise<ToolCallEventResult | void> => {
          const isRead = isToolCallEventType("read", event);
          const isWrite = !isRead && isToolCallEventType("write", event);
          const isEdit = !isRead && !isWrite && isToolCallEventType("edit", event);
          if (!isRead && !isWrite && !isEdit) return undefined;

          const blockWithAudit = (reason: string): ToolCallEventResult => {
            audit.onBlocked({
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              args: event.input,
              reason,
            });
            return { block: true, reason };
          };

          const rawPath = event.input.path;
          const isMountPrefixed = rawPath.trim().startsWith("@");

          // ADR-025 / I-29 / I-34：阻止模型误用内建 read 尝试读已入库 PDF 课件，并支持 @mountId/relativePath 逻辑映射
          if (isRead) {
            if (/\.pdf$/iu.test(rawPath.trim())) {
              return blockWithAudit(
                "已入库的课程 PDF 课件请使用 read_page 或 course_search 工具查阅，内建 read 工具仅用于受管个人笔记工作区。",
              );
            }
            if (isMountPrefixed) {
              let readTarget;
              try {
                readTarget = await notes.locatePath(rawPath, runtimeCwd);
              } catch (error) {
                if (
                  error instanceof AppError ||
                  error instanceof PathSafetyError ||
                  error instanceof PiWorkspaceError
                ) {
                  return blockWithAudit(error.message);
                }
                return blockWithAudit("目标笔记路径校验失败，已阻止读取。");
              }
              if (!readTarget) {
                return blockWithAudit("目标路径不在受管笔记工作区或允许的挂载目录内，禁止读取。");
              }
              event.input.path = readTarget.absolutePath;
              scope.onToolActivity?.({
                toolName: "note_read",
                label: `正在阅读笔记 ${readTarget.relativePath}`,
              });
              return undefined;
            }
            const resolvedRead = await notes.locatePath(rawPath, runtimeCwd).catch(() => null);
            scope.onToolActivity?.({
              toolName: "note_read",
              label: resolvedRead
                ? `正在阅读笔记 ${resolvedRead.relativePath}`
                : "正在阅读个人笔记…",
            });
            return undefined;
          }

          let target;
          try {
            target = await notes.locatePath(rawPath, runtimeCwd);
          } catch (error) {
            if (
              error instanceof AppError ||
              error instanceof PathSafetyError ||
              error instanceof PiWorkspaceError
            ) {
              return blockWithAudit(error.message);
            }
            return blockWithAudit("目标笔记路径校验失败，已阻止写入。");
          }

          if (!target) {
            return blockWithAudit("目标路径不在受管笔记工作区或允许的挂载目录内，禁止写入。");
          }
          if (target.mount.readOnly) {
            return blockWithAudit(`笔记挂载点 ${target.mount.id} 为只读，禁止写入或修改。`);
          }
          scope.onToolActivity?.({
            toolName: "note_write",
            label: `正在整理笔记 ${target.relativePath}`,
          });

          const existing = await readExistingNoteForGuard(target.absolutePath);
          if (existing === null) {
            // 新建笔记：已完成路径安全与后缀白名单校验，write 直接放行落盘。
            if (isEdit) {
              return blockWithAudit("目标笔记尚不存在，无法执行 edit，请先使用 write 创建。");
            }
            if (isMountPrefixed) {
              event.input.path = target.absolutePath;
            }
            return undefined;
          }

          let proposedContent: string;
          if (isWrite) {
            proposedContent = event.input.content;
          } else {
            const rawEdits = Array.isArray(event.input.edits)
              ? event.input.edits
              : (() => {
                  const legacy = event.input as unknown as {
                    oldText?: unknown;
                    newText?: unknown;
                  };
                  return typeof legacy.oldText === "string" && typeof legacy.newText === "string"
                    ? [{ oldText: legacy.oldText, newText: legacy.newText }]
                    : [];
                })();
            const simulated = applySimulatedEdits(existing, rawEdits);
            if (!simulated.ok) {
              return blockWithAudit(simulated.error);
            }
            proposedContent = simulated.content;
          }

          if (notes.writeGuard === "confirm-diff") {
            if (proposedContent === existing) {
              return blockWithAudit("目标笔记内容未发生变化，未生成 Diff 提案。");
            }
            const proposal = await notes.createProposal({
              mountId: target.mount.id,
              relativePath: target.relativePath,
              proposedContent,
              summary: isWrite
                ? `Agent 提议更新笔记 ${target.relativePath}`
                : `Agent 提议编辑笔记 ${target.relativePath}`,
              sessionId: scope.sessionId ?? null,
            });
            scope.onNoteProposal?.(proposal);
            return blockWithAudit(
              `已生成笔记修改 Diff 提案（proposalId=${proposal.id}，文件=${target.mount.id}:${target.relativePath}），等待用户在界面确认后落盘，请向用户说明修改摘要。`,
            );
          }

          // auto-snapshot 模式：覆写前自动备份原文件至独立快照目录，再放行写入。
          if (proposedContent !== existing) {
            await notes.createSnapshot({
              mountId: target.mount.id,
              relativePath: target.relativePath,
              reason: "agent_write",
              sessionId: scope.sessionId ?? null,
            });
          }
          if (isMountPrefixed) {
            event.input.path = target.absolutePath;
          }
          return undefined;
        }
      : undefined;

    const extension = createStudyExtension({
      tools,
      systemPromptContent: () => input.systemPrompt,
      onToolStart: audit.onStart,
      onToolEnd: audit.onEnd,
      ...(onToolCall === undefined ? {} : { onToolCall }),
    });

    const chatRole: ChatModelRole = scope.chatRole ?? "fast";
    const roleProvider = services.getRoleProvider(chatRole);

    const runtime = await StudyRuntime.create({
      cwd: runtimeCwd,
      agentDir: join(config.pi.cwd, "agent"),
      sessionDir: config.pi.sessionDir,
      modelRuntime: services.modelRuntime,
      model: roleProvider.model,
      ...(roleProvider.thinkingLevel === undefined
        ? {}
        : { thinkingLevel: roleProvider.thinkingLevel }),
      extensionFactories: [extension],
    });
    this.runtime = runtime;
    try {
      const result = await runtime.runTurn({
        history: input.history,
        userMessage: input.userMessage,
        signal: input.signal,
        onEvent: (event: StudySessionEvent) => {
          // I-02：生成层流式——把模型的 text_delta 原样转给上层（标记剥离由 ChatService 做）。
          if (
            event.type === "message_update" &&
            event.assistantMessageEvent.type === "text_delta"
          ) {
            input.onTextDelta?.(event.assistantMessageEvent.delta);
          }
          input.onEvent?.(event);
        },
      });
      return {
        text: result.assistantText,
        sessionId: result.sessionId,
        model: roleProvider.model.id,
        stopReason: result.stopReason,
        truncated: result.truncated,
        toolHits: [...toolHits.values()],
        ...(result.usage === undefined ? {} : { usage: result.usage }),
      };
    } finally {
      this.runtime = null;
      await runtime.dispose();
    }
  }

  abort(): void {
    this.runtime?.abort();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.abort();
  }
}

/**
 * Pi 聊天引擎工厂：进程内复用同一个 ModelRuntime / chat Model，
 * 每次请求创建独立 in-memory 会话（SQLite 是历史事实来源）。
 *
 * I-08 / D-3：工作目录在创建时校验（仓库内子目录），内建工具保持启用。
 */
export function createPiChatEngineFactory(
  options: PiChatEngineOptions,
): ChatEngineFactory {
  const logger = options.logger ?? noopLogger;
  const workspace = resolvePiWorkspace(options.config.pi.cwd);
  const config: AppConfig = {
    ...options.config,
    pi: { ...options.config.pi, cwd: workspace },
  };

  let servicesPromise: Promise<PiServices> | null = null;
  const loadServices = (): Promise<PiServices> => {
    servicesPromise ??= (async () => {
      const modelRuntime = await ModelRuntime.create({
        modelsPath: null,
        refreshOnCreate: true,
      });
      const env = options.env ?? process.env;
      const roleProviders = new Map<ChatModelRole, RegisteredChatProvider>();
      const getRoleProvider = (role: ChatModelRole): RegisteredChatProvider => {
        const existing = roleProviders.get(role);
        if (existing) return existing;
        const registered = registerChatRoleProvider(modelRuntime, config.llm, role, env);
        roleProviders.set(role, registered);
        logger.info(
          {
            chatRole: role,
            model: registered.model.id,
            thinkingLevel: registered.thinkingLevel ?? "auto",
          },
          "Pi chat provider 已注册",
        );
        return registered;
      };
      return { modelRuntime, getRoleProvider };
    })().catch((error: unknown) => {
      // 失败后允许下次请求重试，而不是把坏 Promise 永久缓存。
      servicesPromise = null;
      throw error;
    });
    return servicesPromise;
  };

  // 预热：把首次请求的 ModelRuntime 初始化（含 models.dev 拉取）挪到进程启动阶段。
  if (options.warmup === true) {
    void mkdir(config.pi.cwd, { recursive: true })
      .then(() => mkdir(config.pi.sessionDir, { recursive: true }))
      .then(() => loadServices())
      .then((services) => {
        services.getRoleProvider("fast");
        services.getRoleProvider("smart");
      })
      .catch((error: unknown) => {
        logger.warn(
          { error: error instanceof Error ? error.message : String(error) },
          "Pi 运行时预热失败，将在首次提问时重试",
        );
      });
  }

  return async (scope: ChatScope): Promise<ChatEngine> => {
    await mkdir(config.pi.cwd, { recursive: true });
    await mkdir(config.pi.sessionDir, { recursive: true });
    const services = await loadServices();
    return new PiChatEngine({
      ...options,
      config,
      scope,
      services,
    });
  };
}
