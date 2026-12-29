import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { z } from "zod";

import type {
  ChatMode,
  Course,
  DraftProcedureRequest,
  EvolveProcedureRequest,
  Procedure,
  ProcedureDetailResponse,
  ProcedureFrictionHint,
  ProcedureListResponse,
  ProcedureProposal,
  ProcedureRecord,
  ProcedureVersionSource,
  UpsertProcedureRequest,
} from "@study-agent/shared";
import { procedureScopeSchema, chatModeSchema, procedureSchema } from "@study-agent/shared";

import type { AppConfig } from "../config/schema.js";
import type { Db } from "../db/connection.js";
import {
  clearCourseDefaultProcedure,
  clearSessionProcedure,
  countPendingProcedureProposals,
  createProcedureProposal,
  getProcedureProposal,
  getProcedureVersion,
  insertProcedureVersion,
  listMasteryEventsByCourse,
  listProcedureProposals,
  listProcedureVersions,
  supersedePendingProcedureProposals,
  updateProcedureProposalStatus,
  type SessionRecord,
} from "../db/index.js";
import type { LlmClient } from "../llm/types.js";
import { createUnifiedDiff } from "../notes/diff.js";
import { badRequest, conflict, notFound } from "../utils/errors.js";
import type { Logger } from "../utils/logger.js";
import { errorMessage, noopLogger } from "../utils/logger.js";
import { parseLlmJson } from "../utils/llm-json.js";
import { assertInside, safeJoin } from "../utils/paths.js";
import { BUILTIN_PROCEDURES } from "./builtins.js";
import {
  isValidProcedureId,
  parseProcedureMarkdown,
  serializeProcedureMarkdown,
  sha256Text,
} from "./frontmatter.js";

const DEFAULT_PROCEDURES_ROOT = "data/procedures";
const DEFAULT_HISTORY_ROOT = "data/procedures-history";
const FRICTION_ESCAPE_THRESHOLD = 3;

const llmProcedureDraftSchema = z.object({
  id: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  scope: procedureScopeSchema.optional(),
  modes: z.array(chatModeSchema).min(1).optional(),
  enabled: z.boolean().optional(),
  trigger: z.string().optional(),
  steps: z.array(z.string().min(1)).min(1),
  successCriteria: z.array(z.string()).optional(),
  body: z.string().optional(),
  rationale: z.string().optional(),
});

export interface ProcedureServiceOptions {
  db: Db;
  config: AppConfig;
  fastChat: LlmClient | null;
  logger?: Logger;
}

export interface ResolveProcedureTurnInput {
  course: Course;
  session: SessionRecord;
  requestedProcedureId?: string;
  mode: ChatMode;
  intent: "direct" | "outline" | "retrieve";
  coachRevealCitations: boolean;
}

function sanitizeDraftId(raw: string | undefined, fallbackPrefix = "custom"): string {
  if (raw) {
    const cleaned = raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/gu, "_")
      .replace(/^[^a-z0-9]+/u, "")
      .replace(/\.+$/u, "")
      .slice(0, 48);
    if (isValidProcedureId(cleaned)) return cleaned;
  }
  const stamp = Date.now().toString(36).slice(-5);
  return `${fallbackPrefix}.flow_${stamp}`;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * 可版本化演进的 Procedure 流程记忆服务（ADR-030）。
 *
 * - 活跃真相源：`data/procedures/<id>.md`（全部异步 IO + `safeJoin`/`assertInside` 路径校验）；
 * - 历史快照：`data/procedures-history/<id>/v<N>.md`（物理隔离，测试环境随 `dataDir` 自动派生）；
 * - 版本变更记录与 Diff 提案走 SQLite `procedure_versions` / `procedure_proposals`（单一写入路径）。
 */
export class ProcedureService {
  private readonly db: Db;
  private readonly config: AppConfig;
  private readonly fastChat: LlmClient | null;
  private readonly logger: Logger;
  readonly rootDir: string;
  readonly historyDir: string;
  private initialized = false;

  constructor(options: ProcedureServiceOptions) {
    this.db = options.db;
    this.config = options.config;
    this.fastChat = options.fastChat;
    this.logger = options.logger ?? noopLogger;

    const dataDir = options.config.paths.dataDir;
    const rawRoot = options.config.procedures.rootDir;
    const rawHistory = options.config.procedures.historyDir;

    // 若测试改写了 dataDir 且未显式覆盖 procedures 目录，自动派生至临时 dataDir 下防止污染仓库
    this.rootDir =
      rawRoot === DEFAULT_PROCEDURES_ROOT && dataDir !== "data"
        ? resolve(join(dataDir, "procedures"))
        : resolve(rawRoot);
    this.historyDir =
      rawHistory === DEFAULT_HISTORY_ROOT && dataDir !== "data"
        ? resolve(join(dataDir, "procedures-history"))
        : resolve(rawHistory);
  }

  private assertValidId(id: string): string {
    const trimmed = id.trim();
    if (!isValidProcedureId(trimmed)) {
      throw badRequest(
        "invalid_procedure_id",
        "流程 ID 仅允许小写字母、数字、点、下划线与短横线（长度 2–64，不得含 ..）。",
      );
    }
    return trimmed;
  }

  private activeFilePath(id: string): string {
    const safeId = this.assertValidId(id);
    const target = safeJoin(this.rootDir, `${safeId}.md`);
    assertInside(this.rootDir, target);
    return target;
  }

  private snapshotRelativePath(id: string, version: number): string {
    const safeId = this.assertValidId(id);
    return `${safeId}/v${Math.max(1, Math.floor(version))}.md`;
  }

  private snapshotAbsolutePath(id: string, version: number): string {
    const safeId = this.assertValidId(id);
    const target = safeJoin(this.historyDir, safeId, `v${Math.max(1, Math.floor(version))}.md`);
    assertInside(this.historyDir, target);
    return target;
  }

  private async writeSnapshot(params: {
    procedureId: string;
    version: number;
    rawMarkdown: string;
    source: ProcedureVersionSource;
    changeSummary?: string | null;
    sessionId?: string | null;
  }): Promise<void> {
    const snapDir = safeJoin(this.historyDir, params.procedureId);
    await mkdir(snapDir, { recursive: true });
    const absPath = this.snapshotAbsolutePath(params.procedureId, params.version);
    const relPath = this.snapshotRelativePath(params.procedureId, params.version);
    await writeFile(absPath, params.rawMarkdown, "utf8");
    insertProcedureVersion(this.db, {
      procedureId: params.procedureId,
      version: params.version,
      contentHash: sha256Text(params.rawMarkdown),
      snapshotPath: relPath,
      changeSummary: params.changeSummary ?? null,
      source: params.source,
      sessionId: params.sessionId ?? null,
    });
  }

  private async readActiveRecord(id: string): Promise<ProcedureRecord | null> {
    const filePath = this.activeFilePath(id);
    try {
      const [rawMarkdown, fileStat] = await Promise.all([
        readFile(filePath, "utf8"),
        stat(filePath),
      ]);
      const parsed = parseProcedureMarkdown(rawMarkdown);
      return {
        ...parsed,
        contentHash: sha256Text(rawMarkdown),
        rawMarkdown,
        updatedAt: fileStat.mtime.toISOString(),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.initialized) await this.initialize();
  }

  /** 启动期幂等创建目录并初始化 3 套内置 v1 种子流程（ADR-030）。 */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    await mkdir(this.rootDir, { recursive: true });
    await mkdir(this.historyDir, { recursive: true });

    if (this.config.procedures.seedBuiltins) {
      for (const seed of BUILTIN_PROCEDURES) {
        const filePath = this.activeFilePath(seed.id);
        if (await exists(filePath)) continue;
        const raw = serializeProcedureMarkdown(seed);
        await writeFile(filePath, raw, "utf8");
        await this.writeSnapshot({
          procedureId: seed.id,
          version: seed.version,
          rawMarkdown: raw,
          source: "builtin",
          changeSummary: "初始化内置默认流程",
        });
      }
    }
    this.initialized = true;
  }

  async listProcedures(): Promise<ProcedureListResponse> {
    await this.ensureInitialized();
    let entries: string[] = [];
    try {
      entries = await readdir(this.rootDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const procedures: ProcedureRecord[] = [];
    for (const filename of entries.sort()) {
      if (!filename.endsWith(".md")) continue;
      const id = filename.slice(0, -3);
      if (!isValidProcedureId(id)) continue;
      try {
        const record = await this.readActiveRecord(id);
        if (record) procedures.push(record);
      } catch (error) {
        this.logger.warn(
          { procedureId: id, error: errorMessage(error) },
          "解析 Procedure 文件失败，已跳过",
        );
      }
    }

    return {
      procedures,
      pendingProposalCount: countPendingProcedureProposals(this.db),
    };
  }

  async getProcedureRecord(id: string): Promise<ProcedureRecord | null> {
    await this.ensureInitialized();
    const safeId = this.assertValidId(id);
    return this.readActiveRecord(safeId);
  }

  async getProcedureDetail(
    id: string,
    courseId?: string,
  ): Promise<ProcedureDetailResponse> {
    const safeId = this.assertValidId(id);
    const procedure = await this.getProcedureRecord(safeId);
    if (!procedure) {
      throw notFound("procedure_not_found", `教学流程不存在：${safeId}`);
    }
    const versions = listProcedureVersions(this.db, safeId);
    const pendingProposals = listProcedureProposals(this.db, {
      procedureId: safeId,
      status: "pending",
    });
    const frictionHint = courseId ? this.getCourseFrictionHint(courseId) : null;
    return { procedure, versions, pendingProposals, frictionHint };
  }

  getCourseFrictionHint(courseId: string): ProcedureFrictionHint | null {
    const events = listMasteryEventsByCourse(this.db, courseId, 50);
    const escapeCount = events.filter((ev) => ev.usedEscapeHatch || ev.fsrsRating === 1).length;
    if (escapeCount < FRICTION_ESCAPE_THRESHOLD) return null;
    return {
      courseId,
      escapeCount,
      message: `本课近期出现 ${escapeCount} 次主动看解析或遗忘卡壳，可基于反馈生成流程改进建议。`,
    };
  }

  listProposals(options: { procedureId?: string; status?: ProcedureProposal["status"] } = {}) {
    const proposals = listProcedureProposals(this.db, options);
    return {
      proposals,
      pendingCount: countPendingProcedureProposals(this.db),
    };
  }

  /** 手动新建或保存流程（覆盖前备份旧版快照并递增版本号，旧 pending 提案标为 stale）。 */
  async saveManualProcedure(
    id: string,
    input: UpsertProcedureRequest,
  ): Promise<ProcedureRecord> {
    await this.ensureInitialized();
    const safeId = this.assertValidId(id);
    const existing = await this.readActiveRecord(safeId);

    let nextProc: Procedure;
    if (input.rawMarkdown !== undefined) {
      let parsed: Procedure;
      try {
        parsed = parseProcedureMarkdown(input.rawMarkdown);
      } catch (error) {
        throw badRequest("invalid_procedure_markdown", errorMessage(error));
      }
      nextProc = {
        ...parsed,
        id: safeId,
        version: existing ? existing.version + 1 : 1,
      };
    } else {
      const merged: Procedure = {
        id: safeId,
        version: existing ? existing.version + 1 : 1,
        scope: input.scope ?? existing?.scope ?? "course",
        trigger: input.trigger ?? existing?.trigger ?? "按需手动启用",
        steps: input.steps ?? existing?.steps ?? ["检索课程资料并给出带引用解答"],
        successCriteria: input.successCriteria ?? existing?.successCriteria ?? [],
        ...(input.title ?? existing?.title ? { title: input.title ?? existing?.title } : {}),
        ...(input.modes ?? existing?.modes ? { modes: input.modes ?? existing?.modes } : {}),
        enabled: input.enabled ?? existing?.enabled ?? true,
        ...(input.body !== undefined
          ? input.body.trim()
            ? { body: input.body.trim() }
            : {}
          : existing?.body
            ? { body: existing.body }
            : {}),
      };
      const check = procedureSchema.safeParse(merged);
      if (!check.success) {
        throw badRequest(
          "invalid_procedure",
          check.error.issues[0]?.message ?? "流程字段不合法。",
        );
      }
      nextProc = check.data;
    }

    if (existing) {
      const existingSnap = getProcedureVersion(this.db, safeId, existing.version);
      if (!existingSnap) {
        await this.writeSnapshot({
          procedureId: safeId,
          version: existing.version,
          rawMarkdown: existing.rawMarkdown,
          source: "manual",
          changeSummary: "覆盖前自动备份",
        });
      }
    }

    const serialized = serializeProcedureMarkdown(nextProc);
    await writeFile(this.activeFilePath(safeId), serialized, "utf8");
    await this.writeSnapshot({
      procedureId: safeId,
      version: nextProc.version,
      rawMarkdown: serialized,
      source: "manual",
      changeSummary:
        input.changeSummary ?? (existing ? `手动更新至 v${nextProc.version}` : "手动创建 v1"),
    });
    if (existing) {
      supersedePendingProcedureProposals(this.db, safeId);
    }
    const saved = await this.readActiveRecord(safeId);
    if (!saved) throw new Error(`流程落盘后读取失败：${safeId}`);
    return saved;
  }

  /** 删除流程：先保留最终快照再删除活跃文件，同时清理课程与会话中的失效引用。 */
  async deleteProcedure(id: string): Promise<void> {
    await this.ensureInitialized();
    const safeId = this.assertValidId(id);
    const existing = await this.readActiveRecord(safeId);
    if (!existing) {
      throw notFound("procedure_not_found", `教学流程不存在：${safeId}`);
    }
    if (!getProcedureVersion(this.db, safeId, existing.version)) {
      await this.writeSnapshot({
        procedureId: safeId,
        version: existing.version,
        rawMarkdown: existing.rawMarkdown,
        source: "manual",
        changeSummary: "删除前自动备份",
      });
    }
    await rm(this.activeFilePath(safeId), { force: true });
    supersedePendingProcedureProposals(this.db, safeId);
    clearCourseDefaultProcedure(this.db, safeId);
    clearSessionProcedure(this.db, safeId);
  }

  /**
   * 解析本轮应注入 `ContextBuilder` 的流程（ADR-030，确定性零 LLM 延迟）：
   * - `direct` 寒暄/续写档永不注入；
   * - 优先级：请求显式 `procedureId`（`"none"` 可禁用）→ `session.procedureId` → `course.defaultProcedureId` → 无流程；
   * - `coach` 未揭晓隐藏阶段仅放行 `modes` 显式包含 `"coach"` 的流程。
   */
  async resolveForTurn(input: ResolveProcedureTurnInput): Promise<Procedure | undefined> {
    if (input.intent === "direct") return undefined;

    let targetId: string | null = null;
    if (input.requestedProcedureId !== undefined) {
      if (input.requestedProcedureId === "none") return undefined;
      targetId = input.requestedProcedureId;
    } else if (input.session.procedureId) {
      if (input.session.procedureId === "none") return undefined;
      targetId = input.session.procedureId;
    } else if (input.course.defaultProcedureId) {
      targetId = input.course.defaultProcedureId;
    }
    if (!targetId || !isValidProcedureId(targetId)) return undefined;

    const record = await this.getProcedureRecord(targetId);
    if (!record || record.enabled === false) return undefined;

    const allowedModes = record.modes;
    if (input.mode === "coach" && !input.coachRevealCitations) {
      if (!allowedModes || !allowedModes.includes("coach")) return undefined;
    } else if (allowedModes && !allowedModes.includes(input.mode)) {
      return undefined;
    }

    return {
      id: record.id,
      version: record.version,
      scope: record.scope,
      trigger: record.trigger,
      steps: record.steps,
      successCriteria: record.successCriteria,
      ...(record.title ? { title: record.title } : {}),
      ...(record.modes ? { modes: record.modes } : {}),
      ...(record.enabled !== undefined ? { enabled: record.enabled } : {}),
      ...(record.body ? { body: record.body } : {}),
    };
  }

  /** AI 起草新流程或修订现有流程，生成 Unified Diff 提案待用户审批（ADR-030）。 */
  async draftProposal(input: DraftProcedureRequest): Promise<ProcedureProposal> {
    await this.ensureInitialized();
    const existing = input.procedureId
      ? await this.getProcedureRecord(input.procedureId)
      : null;
    const procedureId = existing
      ? existing.id
      : sanitizeDraftId(input.procedureId, input.scope === "global" ? "global" : "teaching");
    const baseVersion = existing?.version ?? 0;
    const baseHash = existing?.contentHash ?? null;
    const baseRaw = existing?.rawMarkdown ?? "";

    const draft = await this.generateDraftWithLlm({
      procedureId,
      existing,
      instruction: input.instruction,
      scope: input.scope ?? existing?.scope ?? "course",
      modes: input.modes ?? existing?.modes ?? ["chat"],
      mode: "draft",
    });

    const nextProc: Procedure = {
      ...draft.procedure,
      id: procedureId,
      version: baseVersion + 1,
    };
    const proposedRawMd = serializeProcedureMarkdown(nextProc);
    const diffText = createUnifiedDiff(`${procedureId}.md`, baseRaw, proposedRawMd);
    if (!diffText) {
      throw badRequest("no_procedure_changes", "生成的流程与当前版本完全一致，无需创建提案。");
    }

    return createProcedureProposal(this.db, {
      procedureId,
      baseVersion,
      baseHash,
      proposedRawMd,
      diffText,
      rationale: draft.rationale,
      triggerKind: input.sessionId ? "chat_draft" : "manual_ai",
      sessionId: input.sessionId ?? null,
    });
  }

  /** 基于用户反馈提议流程演进 Unified Diff（绝不静默自改，ADR-030）。 */
  async evolveProposal(
    id: string,
    input: EvolveProcedureRequest,
  ): Promise<ProcedureProposal> {
    await this.ensureInitialized();
    const safeId = this.assertValidId(id);
    const existing = await this.readActiveRecord(safeId);
    if (!existing) {
      throw notFound("procedure_not_found", `教学流程不存在：${safeId}`);
    }

    const draft = await this.generateDraftWithLlm({
      procedureId: safeId,
      existing,
      instruction: input.feedback,
      scope: existing.scope,
      modes: existing.modes ?? ["chat"],
      mode: "evolve",
    });

    const nextProc: Procedure = {
      ...draft.procedure,
      id: safeId,
      version: existing.version + 1,
    };
    const proposedRawMd = serializeProcedureMarkdown(nextProc);
    const diffText = createUnifiedDiff(`${safeId}.md`, existing.rawMarkdown, proposedRawMd);
    if (!diffText) {
      throw badRequest("no_procedure_changes", "改进后的流程与当前版本一致。");
    }

    return createProcedureProposal(this.db, {
      procedureId: safeId,
      baseVersion: existing.version,
      baseHash: existing.contentHash,
      proposedRawMd,
      diffText,
      rationale: draft.rationale,
      triggerKind: "feedback_evolve",
      sessionId: input.sessionId ?? null,
    });
  }

  private async generateDraftWithLlm(params: {
    procedureId: string;
    existing: ProcedureRecord | null;
    instruction: string;
    scope: Procedure["scope"];
    modes: ChatMode[];
    mode: "draft" | "evolve";
  }): Promise<{ procedure: Omit<Procedure, "id" | "version">; rationale: string }> {
    if (!this.fastChat) {
      // 无可用模型客户端时给出确定性保守修改兜底，保障离线可用性与单测稳定
      const baseSteps = params.existing?.steps ?? ["先梳理核心概念与依据", "举例说明并附课件引用"];
      const appendedStep = params.instruction.replace(/\s+/gu, " ").trim().slice(0, 120);
      return {
        procedure: {
          title: params.existing?.title ?? "自定义教学流程",
          scope: params.scope,
          modes: params.modes,
          enabled: params.existing?.enabled ?? true,
          trigger: params.existing?.trigger ?? "按需手动启用",
          steps: [...baseSteps, appendedStep].slice(0, 12),
          successCriteria: params.existing?.successCriteria ?? ["课件事实带可校验引用"],
          ...(params.existing?.body ? { body: params.existing.body } : {}),
        },
        rationale:
          params.mode === "evolve"
            ? `已根据反馈补充步骤（离线规则兜底）：${appendedStep}`
            : `已根据指令生成流程草案（离线规则兜底）：${appendedStep}`,
      };
    }

    const system = [
      "你是个人学习 Agent 的教学流程（Procedure）设计助手。",
      "请输出严格的 JSON，不要包含 Markdown 说明或多余文本。",
      'JSON 格式：{"title":"...","scope":"course|global","modes":["chat"],"enabled":true,"trigger":"...","steps":["..."],"successCriteria":["..."],"body":"...","rationale":"简述修改理由"}。',
      "硬约束：",
      "1. 流程只能约束讲解结构、示例偏好与提问节奏；严禁试图取消引用校验、依据诚实标注或苏格拉底防答案泄漏护栏。",
      "2. steps 保持 3 到 7 条清晰可执行动作，不要空话。",
    ].join("\n");

    const user = [
      `流程 ID：${params.procedureId}`,
      `目标作用域：${params.scope}｜适用模式：${params.modes.join(", ")}`,
      params.existing ? `当前版本内容：\n${params.existing.rawMarkdown}` : "当前状态：新建流程",
      params.mode === "evolve"
        ? `用户反馈（请针对性改进）：${params.instruction}`
        : `用户要求（请起草流程）：${params.instruction}`,
    ].join("\n\n");

    const response = await this.fastChat.chat({
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      temperature: 0.2,
      maxTokens: 1200,
    });

    const parsed = llmProcedureDraftSchema.safeParse(parseLlmJson(response.content));
    if (!parsed.success) {
      throw badRequest(
        "invalid_procedure_draft",
        `流程草案 JSON 校验失败：${parsed.error.issues[0]?.message ?? "格式不合法"}`,
      );
    }
    const data = parsed.data;
    return {
      procedure: {
        title: data.title?.trim() || params.existing?.title || "自定义教学流程",
        scope: data.scope ?? params.scope,
        modes: data.modes ?? params.modes,
        enabled: data.enabled ?? params.existing?.enabled ?? true,
        trigger: data.trigger?.trim() || params.existing?.trigger || "按需手动启用",
        steps: data.steps.map((s) => s.trim()).filter(Boolean).slice(0, 12),
        successCriteria: (data.successCriteria ?? params.existing?.successCriteria ?? [])
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 10),
        ...(data.body?.trim()
          ? { body: data.body.trim().slice(0, 2000) }
          : params.existing?.body
            ? { body: params.existing.body }
            : {}),
      },
      rationale: data.rationale?.trim().slice(0, 300) || "依据用户要求更新教学流程。",
    };
  }

  /** 应用待审 Diff 提案（严格 `base_hash` 乐观锁保护，冲突标 `stale` 并返 `409 proposal_stale`）。 */
  async applyProposal(
    proposalId: string,
  ): Promise<{ proposal: ProcedureProposal; procedure: ProcedureRecord }> {
    await this.ensureInitialized();
    const proposal = getProcedureProposal(this.db, proposalId);
    if (!proposal) {
      throw notFound("procedure_proposal_not_found", "流程提案不存在。");
    }
    if (proposal.status !== "pending") {
      throw conflict("procedure_proposal_resolved", `该流程提案已处于 ${proposal.status} 状态。`);
    }

    const existing = await this.readActiveRecord(proposal.procedureId);
    const currentHash = existing?.contentHash ?? null;
    if (currentHash !== proposal.baseHash) {
      updateProcedureProposalStatus(this.db, proposalId, "stale");
      throw conflict(
        "proposal_stale",
        "流程文件在提案生成后已被修改，提案已过期，请重新生成 Diff。",
      );
    }

    const parsed = parseProcedureMarkdown(proposal.proposedRawMd);
    const nextVersion = existing ? existing.version + 1 : 1;
    const nextProc: Procedure = { ...parsed, id: proposal.procedureId, version: nextVersion };
    const serialized = serializeProcedureMarkdown(nextProc);

    if (existing && !getProcedureVersion(this.db, existing.id, existing.version)) {
      await this.writeSnapshot({
        procedureId: existing.id,
        version: existing.version,
        rawMarkdown: existing.rawMarkdown,
        source: "manual",
        changeSummary: "应用提案前自动备份",
      });
    }

    await writeFile(this.activeFilePath(proposal.procedureId), serialized, "utf8");
    const versionSource: ProcedureVersionSource =
      proposal.triggerKind === "feedback_evolve" ? "feedback_evolve" : "chat_draft";
    await this.writeSnapshot({
      procedureId: proposal.procedureId,
      version: nextVersion,
      rawMarkdown: serialized,
      source: versionSource,
      changeSummary: proposal.rationale ?? `应用提案升至 v${nextVersion}`,
      sessionId: proposal.sessionId,
    });

    const applied = updateProcedureProposalStatus(this.db, proposalId, "applied");
    if (!applied) {
      throw conflict("procedure_proposal_resolved", "该流程提案已被处理。");
    }
    supersedePendingProcedureProposals(this.db, proposal.procedureId);

    const saved = await this.readActiveRecord(proposal.procedureId);
    if (!saved) throw new Error(`流程应用后读取失败：${proposal.procedureId}`);
    return { proposal: applied, procedure: saved };
  }

  async rejectProposal(proposalId: string): Promise<ProcedureProposal> {
    const proposal = getProcedureProposal(this.db, proposalId);
    if (!proposal) {
      throw notFound("procedure_proposal_not_found", "流程提案不存在。");
    }
    if (proposal.status !== "pending") {
      throw conflict("procedure_proposal_resolved", `该流程提案已处于 ${proposal.status} 状态。`);
    }
    const rejected = updateProcedureProposalStatus(this.db, proposalId, "rejected");
    if (!rejected) {
      throw conflict("procedure_proposal_resolved", "该流程提案已被处理。");
    }
    return rejected;
  }

  /** 一键可逆回滚到指定历史版本：先备份当前版本，再以递增新版本写入恢复内容。 */
  async rollbackProcedure(
    id: string,
    targetVersion: number,
  ): Promise<ProcedureRecord> {
    await this.ensureInitialized();
    const safeId = this.assertValidId(id);
    const snapMeta = getProcedureVersion(this.db, safeId, targetVersion);
    if (!snapMeta) {
      throw notFound("procedure_version_not_found", `未找到流程 ${safeId} 的历史版本 v${targetVersion}。`);
    }

    const snapAbsPath = this.snapshotAbsolutePath(safeId, targetVersion);
    let snapRaw: string;
    try {
      snapRaw = await readFile(snapAbsPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw notFound("procedure_snapshot_missing", `历史版本 v${targetVersion} 快照文件不存在。`);
      }
      throw error;
    }

    const existing = await this.readActiveRecord(safeId);
    if (existing && !getProcedureVersion(this.db, safeId, existing.version)) {
      await this.writeSnapshot({
        procedureId: safeId,
        version: existing.version,
        rawMarkdown: existing.rawMarkdown,
        source: "manual",
        changeSummary: "回滚前自动备份",
      });
    }

    const parsedTarget = parseProcedureMarkdown(snapRaw);
    const latestRecorded = listProcedureVersions(this.db, safeId, 1)[0]?.version ?? 0;
    const nextVersion = Math.max(existing?.version ?? 0, latestRecorded) + 1;
    const restoredProc: Procedure = {
      ...parsedTarget,
      id: safeId,
      version: nextVersion,
    };
    const serialized = serializeProcedureMarkdown(restoredProc);
    await writeFile(this.activeFilePath(safeId), serialized, "utf8");
    await this.writeSnapshot({
      procedureId: safeId,
      version: nextVersion,
      rawMarkdown: serialized,
      source: "rollback",
      changeSummary: `从 v${targetVersion} 可逆回滚生成 v${nextVersion}`,
    });
    supersedePendingProcedureProposals(this.db, safeId);

    const saved = await this.readActiveRecord(safeId);
    if (!saved) throw new Error(`流程回滚后读取失败：${safeId}`);
    return saved;
  }
}
