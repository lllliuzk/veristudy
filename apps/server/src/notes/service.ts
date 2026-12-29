import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, extname, relative, resolve, sep } from "node:path";

import type {
  ApplyNoteProposalResponse,
  ChunkHit,
  NoteFileResponse,
  NoteMount,
  NoteProposal,
  NoteProposalStatus,
  NoteRefineMode,
  NoteRefineRequest,
  NoteRefineResponse,
  NoteSnapshot,
  NoteSnapshotReason,
  NotesWorkspaceContext,
  NoteSyncRequest,
  NoteSyncResponse,
  NoteTreeNode,
  RollbackNoteSnapshotResponse,
} from "@study-agent/shared";

import type { AppConfig, NoteWriteGuard } from "../config/schema.js";
import type { Db } from "../db/connection.js";
import {
  createDocument,
  createNoteProposal,
  createNoteSnapshot,
  findDocumentByNoteRef,
  getCourse,
  getNoteProposal,
  getNoteSnapshot,
  listNoteProposals,
  listNoteSnapshots,
  pruneOldSnapshots,
  updateDocumentNoteHash,
  updateNoteProposalStatus,
  type NoteSnapshotRecord,
} from "../db/index.js";
import type { IngestQueue } from "../ingest/queue.js";
import type { LibraryService } from "../library/service.js";
import type { LlmClient } from "../llm/types.js";
import type { Retriever } from "../retrieval/retriever.js";
import { AppError, badRequest, conflict, notFound } from "../utils/errors.js";
import { sha256Text } from "../utils/hash.js";
import { newId } from "../utils/id.js";
import type { Logger } from "../utils/logger.js";
import { noopLogger } from "../utils/logger.js";
import { assertInside, extensionForKind, kindFromFilename, safeJoin } from "../utils/paths.js";
import { createUnifiedDiff } from "./diff.js";
import {
  isAllowedNoteFilename,
  isForbiddenNoteSegment,
  locateManagedPath,
  resolveNoteMounts,
  resolveNotePath,
  resolveSnapshotsDir,
  suggestCourseNoteSubdir,
  validateNoteWorkspaceStartup,
  type ResolvedNoteMount,
  type ResolvedNoteTarget,
} from "./workspace.js";

export interface NotesServiceOptions {
  db: Db;
  config: AppConfig;
  library: Pick<LibraryService, "reindex">;
  queue: Pick<IngestQueue, "enqueue">;
  /** 可选检索器与快思考模型（供 POST /api/notes/refine 选区协同精修使用，ADR-027）。 */
  retriever?: Retriever;
  fastChat?: LlmClient;
  logger?: Logger;
}

export interface SaveNoteInput {
  mountId?: string;
  relativePath: string;
  content: string;
  baseHash?: string;
  reason?: NoteSnapshotReason;
  sessionId?: string | null;
}

export interface CreateProposalInput {
  mountId?: string;
  relativePath: string;
  proposedContent: string;
  summary?: string | null;
  sessionId?: string | null;
}

export { sha256Text };

function toPublicSnapshot(record: NoteSnapshotRecord): NoteSnapshot {
  return {
    id: record.id,
    mountId: record.mountId,
    relativePath: record.relativePath,
    contentHash: record.contentHash,
    reason: record.reason,
    sessionId: record.sessionId,
    createdAt: record.createdAt,
  };
}

function forbidden(code: string, message: string): AppError {
  return new AppError(403, code, message);
}

async function readExistingText(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw error;
  }
}

async function writeFileAtomic(targetPath: string, content: string): Promise<void> {
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const tempPath = resolve(dir, `.study-note-tmp-${newId("tmp")}`);
  try {
    await writeFile(tempPath, content, "utf8");
    await rename(tempPath, targetPath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

function deriveNoteTitle(relativePath: string, content: string): string {
  const firstNonEmpty = content
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstNonEmpty && /^#\s+\S/u.test(firstNonEmpty)) {
    return firstNonEmpty.replace(/^#+\s*/u, "").trim().slice(0, 120);
  }
  const ext = extname(relativePath);
  return ext ? relativePath.slice(0, -ext.length) : relativePath;
}

/**
 * 受保护个人笔记工作区服务（ADR-019 二期）：
 * - 全部文件 IO 走 `node:fs/promises`（严禁热路径同步 FS API）；
 * - 全部持久化走 `note-repo` / `document-repo`（严禁直接写 SQL）；
 * - 对外接口与日志严格仅暴露 `mountId` + `/` 相对路径，绝不泄露本机绝对路径。
 */
const MOUNT_PATH_CACHE_TTL_MS = 10_000;

export class NotesService {
  private readonly mounts: ResolvedNoteMount[];
  private readonly snapshotsDir: string;
  private readonly logger: Logger;
  private readonly mountPathCache = new Map<string, { expiresAt: number; paths: string[] }>();

  constructor(private readonly options: NotesServiceOptions) {
    this.mounts = resolveNoteMounts(options.config.notes);
    this.snapshotsDir = resolveSnapshotsDir(options.config.notes);
    this.logger = options.logger ?? noopLogger;
  }

  /** 默认受管笔记目录的内部绝对路径（仅供服务端 Pi `cwd` 绑定，严禁对外暴露）。 */
  get defaultRootDir(): string {
    return this.mounts[0]!.rootDir;
  }

  get writeGuard(): NoteWriteGuard {
    return this.options.config.notes.writeGuard;
  }

  /** 启动期校验全部挂载点路径边界、密钥文件，并确保默认笔记目录与快照目录就位。 */
  async validateStartup(): Promise<void> {
    await validateNoteWorkspaceStartup(this.options.config.notes);
    await mkdir(this.defaultRootDir, { recursive: true });
    await mkdir(this.snapshotsDir, { recursive: true });
  }

  /** 列出所有逻辑挂载点元信息（仅 `id / label / readOnly`，严禁绝对路径）。 */
  listMounts(): NoteMount[] {
    return this.mounts.map(({ id, label, readOnly }) => ({ id, label, readOnly }));
  }

  /**
   * 构造供 `ContextBuilder` 注入末条 user 动态块的受管笔记工作区摘要（ADR-025 / I-34）：
   * - 严禁包含任何本机绝对路径；
   * - 优先列出当前课程推荐子目录下的已有笔记，再补充默认目录与外部挂载（`@mountId/relativePath`）近期笔记（最多 15 条）。
   */
  async buildContextForCourse(
    courseName?: string | null,
    maxPaths = 15,
  ): Promise<NotesWorkspaceContext> {
    const recommendedSubdir = suggestCourseNoteSubdir(courseName);
    const mounts = this.listMounts();
    const limit = Math.max(1, Math.floor(maxPaths));

    const prioritized: string[] = [];
    const others: string[] = [];

    for (const mount of this.mounts) {
      let files: string[];
      try {
        files = await this.listRelativePathsCached(mount);
      } catch {
        continue;
      }
      for (const rel of files) {
        const displayPath = mount.id === "default" ? rel : `@${mount.id}/${rel}`;
        if (
          mount.id === "default" &&
          recommendedSubdir &&
          (rel.startsWith(`${recommendedSubdir}/`) || rel === recommendedSubdir)
        ) {
          prioritized.push(displayPath);
        } else {
          others.push(displayPath);
        }
      }
    }

    const relatedPaths = [...prioritized, ...others].slice(0, limit);
    return {
      ...(recommendedSubdir ? { recommendedSubdir } : {}),
      ...(mounts.length > 0 ? { mounts } : {}),
      ...(relatedPaths.length > 0 ? { relatedPaths } : {}),
    };
  }

  /** 反向定位磁盘路径至受管笔记目标，供 Pi `tool_call` 钩子使用。 */
  async locatePath(rawPath: string, baseCwd?: string): Promise<ResolvedNoteTarget | null> {
    return locateManagedPath(this.mounts, rawPath, baseCwd ?? this.defaultRootDir);
  }

  /** 递归列出指定挂载点下的合法 Markdown/文本文件树（自动跳过隐藏目录、`node_modules` 与符号链接）。 */
  async listTree(mountId = "default"): Promise<NoteTreeNode[]> {
    const mount = this.mounts.find((item) => item.id === mountId);
    if (!mount) {
      throw badRequest("mount_not_found", `未找到指定的笔记挂载点：${mountId}`);
    }
    return this.walkTree(mount.rootDir, "");
  }

  private invalidateMountPathCache(mountId?: string): void {
    if (mountId === undefined) {
      this.mountPathCache.clear();
      return;
    }
    this.mountPathCache.delete(mountId);
  }

  /**
   * 轻量路径列举（跳过每文件 `stat()` 系统调用，带 10s TTL 并在写操作时即时失效），
   * 供每轮聊天 `buildContextForCourse` 避免大笔记库全量 NTFS `stat()` 延迟。
   */
  private async listRelativePathsCached(mount: ResolvedNoteMount): Promise<string[]> {
    const now = Date.now();
    const cached = this.mountPathCache.get(mount.id);
    if (cached && cached.expiresAt > now) {
      return cached.paths;
    }
    const paths = await this.walkRelativePaths(mount.rootDir, "");
    this.mountPathCache.set(mount.id, {
      expiresAt: now + MOUNT_PATH_CACHE_TTL_MS,
      paths,
    });
    return paths;
  }

  private async walkRelativePaths(currentDir: string, relPrefix: string): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return [];
      throw error;
    }

    const dirNames: string[] = [];
    const filePaths: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const name = entry.name;
      if (isForbiddenNoteSegment(name)) continue;
      if (entry.isDirectory()) {
        dirNames.push(name);
      } else if (entry.isFile() && isAllowedNoteFilename(name)) {
        filePaths.push(relPrefix ? `${relPrefix}/${name}` : name);
      }
    }

    dirNames.sort((a, b) => a.localeCompare(b));
    filePaths.sort((a, b) => a.localeCompare(b));

    const result: string[] = [];
    for (const dirName of dirNames) {
      const nextRel = relPrefix ? `${relPrefix}/${dirName}` : dirName;
      const nested = await this.walkRelativePaths(resolve(currentDir, dirName), nextRel);
      result.push(...nested);
    }
    result.push(...filePaths);
    return result;
  }

  private async walkTree(currentDir: string, relPrefix: string): Promise<NoteTreeNode[]> {
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return [];
      throw error;
    }

    const dirs: NoteTreeNode[] = [];
    const files: NoteTreeNode[] = [];

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const name = entry.name;
      if (isForbiddenNoteSegment(name)) continue;

      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      const fullPath = resolve(currentDir, name);

      if (entry.isDirectory()) {
        const children = await this.walkTree(fullPath, relPath);
        dirs.push({
          name,
          relativePath: relPath,
          kind: "directory",
          children,
        });
      } else if (entry.isFile() && isAllowedNoteFilename(name)) {
        const info = await stat(fullPath);
        files.push({
          name,
          relativePath: relPath,
          kind: "file",
          sizeBytes: info.size,
          updatedAt: info.mtime.toISOString(),
        });
      }
    }

    dirs.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => a.name.localeCompare(b.name));
    return [...dirs, ...files];
  }

  async readNote(mountId: string, relativePath: string): Promise<NoteFileResponse> {
    const target = await resolveNotePath(this.mounts, mountId, relativePath);
    const content = await readExistingText(target.absolutePath);
    if (content === null) {
      throw notFound("note_not_found", `笔记不存在：${target.mount.id}:${target.relativePath}`);
    }
    const info = await stat(target.absolutePath);
    return {
      mountId: target.mount.id,
      relativePath: target.relativePath,
      content,
      contentHash: sha256Text(content),
      readOnly: target.mount.readOnly,
      updatedAt: info.mtime.toISOString(),
    };
  }

  /**
   * 新建或保存笔记：
   * - 只读挂载拒绝写入（403）；
   * - 可选 `baseHash` 乐观锁冲突返回 `409 note_conflict`；
   * - 已有文件内容变更时，覆盖前自动写入独立快照目录并按上限裁剪旧快照。
   */
  async saveNote(input: SaveNoteInput): Promise<NoteFileResponse> {
    const mountId = input.mountId ?? "default";
    const target = await resolveNotePath(this.mounts, mountId, input.relativePath);
    if (target.mount.readOnly) {
      throw forbidden("note_mount_readonly", `笔记挂载点 ${target.mount.id} 为只读，禁止修改。`);
    }

    const existingContent = await readExistingText(target.absolutePath);
    let snapshotId: string | null = null;

    if (existingContent !== null) {
      const currentHash = sha256Text(existingContent);
      if (input.baseHash !== undefined && input.baseHash !== currentHash) {
        throw conflict("note_conflict", "笔记内容已被其他修改更新，请刷新后再保存。");
      }
      if (existingContent !== input.content) {
        const snapshot = await this.persistSnapshotFile({
          mountId: target.mount.id,
          relativePath: target.relativePath,
          content: existingContent,
          reason: input.reason ?? "manual_edit",
          sessionId: input.sessionId ?? null,
        });
        snapshotId = snapshot.id;
      }
    } else if (input.baseHash !== undefined) {
      throw conflict("note_conflict", "目标笔记尚不存在，无法基于旧哈希保存。");
    }

    await writeFileAtomic(target.absolutePath, input.content);
    this.invalidateMountPathCache(target.mount.id);
    const info = await stat(target.absolutePath);
    return {
      mountId: target.mount.id,
      relativePath: target.relativePath,
      content: input.content,
      contentHash: sha256Text(input.content),
      readOnly: false,
      updatedAt: info.mtime.toISOString(),
      snapshotId,
    };
  }

  /** 为当前磁盘上的已有笔记创建独立快照（供 `auto-snapshot` 写前护栏调用）。 */
  async createSnapshot(input: {
    mountId: string;
    relativePath: string;
    reason: NoteSnapshotReason;
    sessionId?: string | null;
  }): Promise<NoteSnapshot | null> {
    const target = await resolveNotePath(this.mounts, input.mountId, input.relativePath);
    const existingContent = await readExistingText(target.absolutePath);
    if (existingContent === null) return null;
    const record = await this.persistSnapshotFile({
      mountId: target.mount.id,
      relativePath: target.relativePath,
      content: existingContent,
      reason: input.reason,
      sessionId: input.sessionId ?? null,
    });
    return toPublicSnapshot(record);
  }

  private async persistSnapshotFile(params: {
    mountId: string;
    relativePath: string;
    content: string;
    reason: NoteSnapshotReason;
    sessionId: string | null;
  }): Promise<NoteSnapshotRecord> {
    const snapId = newId("snap");
    const ext = extname(params.relativePath).toLowerCase() || ".md";
    const snapshotRelPath = `${params.mountId}/${snapId}${ext}`;
    const snapshotAbsPath = safeJoin(this.snapshotsDir, params.mountId, `${snapId}${ext}`);
    await writeFileAtomic(snapshotAbsPath, params.content);

    const record = createNoteSnapshot(this.options.db, {
      id: snapId,
      mountId: params.mountId,
      relativePath: params.relativePath,
      contentHash: sha256Text(params.content),
      snapshotPath: snapshotRelPath,
      reason: params.reason,
      sessionId: params.sessionId,
    });

    const pruned = pruneOldSnapshots(this.options.db, {
      mountId: params.mountId,
      relativePath: params.relativePath,
      keep: this.options.config.notes.maxSnapshotsPerFile,
    });
    for (const stale of pruned) {
      const segments = stale.snapshotPath.split("/").filter(Boolean);
      if (segments.length > 0) {
        try {
          const staleAbs = safeJoin(this.snapshotsDir, ...segments);
          await unlink(staleAbs).catch(() => undefined);
        } catch {
          // 忽略异常路径的裁剪清理错误，不影响主流程
        }
      }
    }
    return record;
  }

  async listSnapshots(mountId: string, relativePath: string): Promise<NoteSnapshot[]> {
    const target = await resolveNotePath(this.mounts, mountId, relativePath);
    return listNoteSnapshots(this.options.db, {
      mountId: target.mount.id,
      relativePath: target.relativePath,
    }).map(toPublicSnapshot);
  }

  /** 回滚到指定历史快照：回滚前自动为当前线上内容留存 `reason = "rollback"` 快照，保证永远可逆。 */
  async rollbackSnapshot(snapshotId: string): Promise<RollbackNoteSnapshotResponse> {
    const snapshot = getNoteSnapshot(this.options.db, snapshotId);
    if (!snapshot) {
      throw notFound("snapshot_not_found", `历史快照不存在：${snapshotId}`);
    }
    const target = await resolveNotePath(this.mounts, snapshot.mountId, snapshot.relativePath);
    if (target.mount.readOnly) {
      throw forbidden("note_mount_readonly", `笔记挂载点 ${target.mount.id} 为只读，无法回滚。`);
    }

    const segments = snapshot.snapshotPath.split("/").filter(Boolean);
    const snapshotAbsPath = safeJoin(this.snapshotsDir, ...segments);
    const snapshotContent = await readExistingText(snapshotAbsPath);
    if (snapshotContent === null) {
      throw notFound("snapshot_file_missing", `快照备份文件已丢失：${snapshotId}`);
    }

    const file = await this.saveNote({
      mountId: target.mount.id,
      relativePath: target.relativePath,
      content: snapshotContent,
      reason: "rollback",
      sessionId: snapshot.sessionId,
    });
    return {
      file,
      backupSnapshotId: file.snapshotId ?? null,
    };
  }

  /** 为 Agent 修改已有笔记生成 Unified Diff 提案并持久化至 `note_proposals`。 */
  async createProposal(input: CreateProposalInput): Promise<NoteProposal> {
    const mountId = input.mountId ?? "default";
    const target = await resolveNotePath(this.mounts, mountId, input.relativePath);
    if (target.mount.readOnly) {
      throw forbidden("note_mount_readonly", `笔记挂载点 ${target.mount.id} 为只读，无法创建提案。`);
    }
    const currentContent = await readExistingText(target.absolutePath);
    if (currentContent === null) {
      throw notFound("note_not_found", `目标笔记不存在，无法创建修改提案：${target.mount.id}:${target.relativePath}`);
    }

    const baseHash = sha256Text(currentContent);
    const diffText = createUnifiedDiff(target.relativePath, currentContent, input.proposedContent);
    return createNoteProposal(this.options.db, {
      sessionId: input.sessionId ?? null,
      mountId: target.mount.id,
      relativePath: target.relativePath,
      baseHash,
      proposedContent: input.proposedContent,
      diffText,
      summary: input.summary ?? null,
    });
  }

  listProposals(params: { status?: NoteProposalStatus; sessionId?: string } = {}): NoteProposal[] {
    return listNoteProposals(this.options.db, params);
  }

  /**
   * 确认应用 Diff 提案：
   * 1. 校验状态为 `pending`；
   * 2. 重新计算磁盘文件哈希对比 `baseHash`：若已被手改则标 `stale` 并抛 `409 proposal_stale`；
   * 3. 留存 `reason = "agent_proposal"` 快照后原子写入新内容，更新提案状态为 `applied`。
   */
  async applyProposal(proposalId: string): Promise<ApplyNoteProposalResponse> {
    const proposal = getNoteProposal(this.options.db, proposalId);
    if (!proposal) {
      throw notFound("proposal_not_found", `笔记修改提案不存在：${proposalId}`);
    }
    if (proposal.status !== "pending") {
      throw conflict(
        "proposal_not_pending",
        `提案当前状态为 ${proposal.status}，无法重复应用。`,
      );
    }

    const target = await resolveNotePath(this.mounts, proposal.mountId, proposal.relativePath);
    if (target.mount.readOnly) {
      throw forbidden("note_mount_readonly", `笔记挂载点 ${target.mount.id} 为只读，无法应用提案。`);
    }

    const currentContent = await readExistingText(target.absolutePath);
    const currentHash = currentContent === null ? null : sha256Text(currentContent);
    if (currentHash === null || currentHash !== proposal.baseHash) {
      updateNoteProposalStatus(this.options.db, proposal.id, "stale");
      throw conflict(
        "proposal_stale",
        "笔记内容在提案生成后已发生变化，该提案已标记为失效（stale），请重新生成。",
      );
    }

    const snapshot = await this.persistSnapshotFile({
      mountId: target.mount.id,
      relativePath: target.relativePath,
      content: currentContent!,
      reason: "agent_proposal",
      sessionId: proposal.sessionId,
    });

    await writeFileAtomic(target.absolutePath, proposal.proposedContent);
    this.invalidateMountPathCache(target.mount.id);
    const info = await stat(target.absolutePath);
    const updatedProposal = updateNoteProposalStatus(this.options.db, proposal.id, "applied", {
      snapshotId: snapshot.id,
    });
    if (!updatedProposal) {
      throw new Error(`提案状态更新失败：${proposal.id}`);
    }

    return {
      proposal: updatedProposal,
      file: {
        mountId: target.mount.id,
        relativePath: target.relativePath,
        content: proposal.proposedContent,
        contentHash: sha256Text(proposal.proposedContent),
        readOnly: false,
        updatedAt: info.mtime.toISOString(),
        snapshotId: snapshot.id,
      },
    };
  }

  rejectProposal(proposalId: string): NoteProposal {
    const proposal = getNoteProposal(this.options.db, proposalId);
    if (!proposal) {
      throw notFound("proposal_not_found", `笔记修改提案不存在：${proposalId}`);
    }
    if (proposal.status !== "pending") {
      throw conflict(
        "proposal_not_pending",
        `提案当前状态为 ${proposal.status}，无法拒绝。`,
      );
    }
    const updated = updateNoteProposalStatus(this.options.db, proposal.id, "rejected");
    if (!updated) {
      throw new Error(`提案拒绝状态更新失败：${proposal.id}`);
    }
    return updated;
  }

  /**
   * 笔记选区 AI 协同精修（P1.5 Stage 5 / ADR-027，参考 HKUDS/DeepTutor Co-Writer）：
   * 1. 读取目标笔记并定位选中片段区间；
   * 2. 检索当前课程相关依据（不跨课程）；
   * 3. 调用 `fastChat` 生成局部改写；
   * 4. 严格复用 `NotesService.createProposal` 单一写入路径生成 Unified Diff 提案待用户预览确认。
   */
  async refineSelection(input: NoteRefineRequest): Promise<NoteRefineResponse> {
    const course = getCourse(this.options.db, input.courseId);
    if (!course) {
      throw notFound("course_not_found", `课程不存在：${input.courseId}`);
    }
    const fastChat = this.options.fastChat;
    if (!fastChat) {
      throw new AppError(503, "note_refine_unavailable", "未配置模型客户端，暂无法执行笔记选区精修。");
    }

    const mountId = input.mountId || "default";
    const file = await this.readNote(mountId, input.path);
    if (file.readOnly) {
      throw forbidden("note_mount_readonly", `笔记挂载点 ${file.mountId} 为只读，无法精修并生成提案。`);
    }

    const span = locateNoteSelectionSpan(
      file.content,
      input.selectedText,
      input.selectionStart,
      input.selectionEnd,
    );
    if (!span) {
      throw badRequest(
        "selection_not_found",
        "未在当前已保存的笔记内容中找到选中的片段，请先保存（Ctrl+S）或刷新后再试。",
      );
    }

    let hits: ChunkHit[] = [];
    if (this.options.retriever) {
      try {
        const searchResult = await this.options.retriever.search({
          courseId: input.courseId,
          query: input.selectedText.slice(0, 320),
          topK: 4,
          ...(input.documentIds && input.documentIds.length > 0
            ? { documentIds: input.documentIds }
            : {}),
          purpose: "tool",
        });
        hits = searchResult.hits;
      } catch (error) {
        this.logger.warn(
          { courseId: input.courseId, error: error instanceof Error ? error.message : String(error) },
          "笔记选区精修检索课程依据失败，降级为纯文本精修",
        );
      }
    }

    const contextBefore = file.content.slice(Math.max(0, span.start - 240), span.start);
    const contextAfter = file.content.slice(span.end, Math.min(file.content.length, span.end + 240));
    const prompt = buildNoteRefinePrompt({
      mode: input.mode,
      courseName: course.name,
      relativePath: file.relativePath,
      selectedText: input.selectedText,
      contextBefore,
      contextAfter,
      hits,
      instruction: input.instruction,
    });

    let rawOutput: string;
    try {
      const response = await fastChat.chat({
        messages: [
          {
            role: "system",
            content:
              "你是严谨的学术笔记协同编辑助手。只输出替换选中片段的最终 Markdown 文本，不要输出解释前后缀、不要用额外代码块包裹整段结果；所有基于课件的补充必须忠实于提供的课程依据，严禁编造课件中未出现的数字或结论。",
          },
          { role: "user", content: prompt },
        ],
        temperature: 0.2,
        maxTokens: 1_200,
      });
      rawOutput = response.content;
    } catch (error) {
      throw new AppError(
        502,
        "note_refine_failed",
        `笔记 AI 精修调用失败：${error instanceof Error ? error.message : "上游模型不可用"}`,
      );
    }

    const refinedText = unwrapMarkdownFence(rawOutput).trim();
    if (!refinedText) {
      throw new AppError(502, "note_refine_empty", "AI 未返回有效的精修内容，请重试。");
    }
    if (refinedText === input.selectedText.trim()) {
      throw badRequest("note_refine_no_change", "AI 精修结果与原选区一致，未生成修改提案。");
    }

    const proposedContent =
      file.content.slice(0, span.start) + refinedText + file.content.slice(span.end);
    const summary = formatNoteRefineSummary(input.mode, file.relativePath, hits.length);
    // 严格复用 NotesService.createProposal 单一写入路径（ADR-019 / ADR-027）
    const proposal = await this.createProposal({
      mountId: file.mountId,
      relativePath: file.relativePath,
      proposedContent,
      summary,
      sessionId: input.sessionId ?? null,
    });

    return {
      proposal,
      sources: hits,
    };
  }

  /**
   * 按 `documents.note_ref = "<mountId>:<relativePath>"` + SHA-256 幂等同步笔记至课程索引（ADR-019 二期）：
   * - 首次同步：落盘至 `coursesDir/<courseId>/raw/<docId><ext>` 并入主摄入队列（`created += 1`）；
   * - 内容未变：直接跳过（`unchanged += 1`）；
   * - 内容变更：覆盖 raw 快照、更新 `note_content_hash` 并触发原子 `reindex`（不产生重复文档，`reindexed += 1`）。
   */
  async syncToCourse(input: NoteSyncRequest): Promise<NoteSyncResponse> {
    const course = getCourse(this.options.db, input.courseId);
    if (!course) {
      throw notFound("course_not_found", `课程不存在：${input.courseId}`);
    }
    const mountId = input.mountId || "default";
    const mount = this.mounts.find((item) => item.id === mountId);
    if (!mount) {
      throw badRequest("mount_not_found", `未找到指定的笔记挂载点：${mountId}`);
    }

    let targets: ResolvedNoteTarget[];
    if (input.paths && input.paths.length > 0) {
      targets = [];
      for (const pathItem of input.paths) {
        targets.push(await resolveNotePath(this.mounts, mount.id, pathItem));
      }
    } else {
      const tree = await this.listTree(mount.id);
      const flatPaths = flattenTreeFiles(tree);
      targets = [];
      for (const relPath of flatPaths) {
        targets.push(await resolveNotePath(this.mounts, mount.id, relPath));
      }
    }

    const coursesDir = this.options.config.paths.coursesDir;
    let created = 0;
    let reindexed = 0;
    let unchanged = 0;
    const documentIds: string[] = [];

    for (const target of targets) {
      const content = await readExistingText(target.absolutePath);
      if (content === null) {
        throw notFound(
          "note_not_found",
          `待同步的笔记不存在：${target.mount.id}:${target.relativePath}`,
        );
      }

      const currentHash = sha256Text(content);
      const noteRef = `${target.mount.id}:${target.relativePath}`;
      const existing = findDocumentByNoteRef(this.options.db, input.courseId, noteRef);

      if (!existing) {
        const documentId = newId("doc");
        const kind = kindFromFilename(target.relativePath) ?? "markdown";
        const ext = extensionForKind(kind, target.relativePath);
        const rawDir = safeJoin(coursesDir, input.courseId, "raw");
        await mkdir(rawDir, { recursive: true });
        const rawPath = safeJoin(rawDir, `${documentId}${ext}`);
        await writeFileAtomic(rawPath, content);

        const doc = createDocument(this.options.db, {
          id: documentId,
          courseId: input.courseId,
          title: deriveNoteTitle(target.relativePath, content),
          kind,
          sourcePath: relative(coursesDir, rawPath).split(sep).join("/"),
          status: "queued",
          noteRef,
          noteContentHash: currentHash,
        });
        this.options.queue.enqueue(doc.id);
        created += 1;
        documentIds.push(doc.id);
      } else if (existing.noteContentHash === currentHash) {
        unchanged += 1;
        documentIds.push(existing.id);
      } else {
        const rawPath = resolve(coursesDir, existing.sourcePath);
        assertInside(coursesDir, rawPath);
        await writeFileAtomic(rawPath, content);
        updateDocumentNoteHash(this.options.db, existing.id, currentHash);
        this.options.library.reindex(existing.id);
        reindexed += 1;
        documentIds.push(existing.id);
      }
    }

    this.logger.info(
      {
        courseId: input.courseId,
        mountId: mount.id,
        created,
        reindexed,
        unchanged,
      },
      "笔记同步至课程索引完成",
    );

    return {
      courseId: input.courseId,
      mountId: mount.id,
      created,
      reindexed,
      unchanged,
      documentIds,
    };
  }
}

function flattenTreeFiles(nodes: readonly NoteTreeNode[]): string[] {
  const result: string[] = [];
  for (const node of nodes) {
    if (node.kind === "file") {
      result.push(node.relativePath);
    } else if (node.children) {
      result.push(...flattenTreeFiles(node.children));
    }
  }
  return result;
}

function locateNoteSelectionSpan(
  content: string,
  selectedText: string,
  selectionStart?: number,
  selectionEnd?: number,
): { start: number; end: number } | null {
  if (!selectedText) return null;
  if (
    selectionStart !== undefined &&
    selectionEnd !== undefined &&
    selectionStart >= 0 &&
    selectionEnd >= selectionStart &&
    selectionEnd <= content.length &&
    content.slice(selectionStart, selectionEnd) === selectedText
  ) {
    return { start: selectionStart, end: selectionEnd };
  }
  const exactIndex = content.indexOf(selectedText);
  if (exactIndex >= 0) {
    return { start: exactIndex, end: exactIndex + selectedText.length };
  }
  // 兼容行尾 \r\n 差异
  const normalizedSelected = selectedText.replace(/\r\n/gu, "\n");
  const normalizedContent = content.replace(/\r\n/gu, "\n");
  const normIndex = normalizedContent.indexOf(normalizedSelected);
  if (normIndex < 0) return null;
  // 映射回原字符串位置
  let origStart = 0;
  let normPos = 0;
  while (normPos < normIndex && origStart < content.length) {
    if (content[origStart] === "\r" && content[origStart + 1] === "\n") {
      origStart += 2;
    } else {
      origStart += 1;
    }
    normPos += 1;
  }
  let origEnd = origStart;
  let remaining = normalizedSelected.length;
  while (remaining > 0 && origEnd < content.length) {
    if (content[origEnd] === "\r" && content[origEnd + 1] === "\n") {
      origEnd += 2;
    } else {
      origEnd += 1;
    }
    remaining -= 1;
  }
  return { start: origStart, end: origEnd };
}

function unwrapMarkdownFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:markdown|md)?\s*\r?\n([\s\S]*?)\r?\n```$/iu.exec(trimmed);
  return match ? match[1]! : trimmed;
}

const NOTE_REFINE_MODE_INSTRUCTION: Record<NoteRefineMode, string> = {
  expand_from_course:
    "结合下方课程依据，对选中笔记片段进行补充完善（补齐关键定义、推导要点或边界条件，可标注来源页码如 `(p.X)`），保持原笔记的 Markdown 风格与上下文衔接。",
  concise:
    "对选中笔记片段进行精简提炼，去除冗余口水话，保留核心结论、关键术语与清晰层级结构。",
  fact_check:
    "对照下方课程依据仔细核对选中笔记片段中的概念、条件与公式表述；若发现偏差请直接修正并补充简洁说明，若表述正确则微调使其更严谨精确。",
};

const NOTE_REFINE_MODE_LABEL: Record<NoteRefineMode, string> = {
  expand_from_course: "结合课件补全",
  concise: "精简提炼",
  fact_check: "核对纠错",
};

function formatNoteRefineSummary(
  mode: NoteRefineMode,
  relativePath: string,
  sourceCount: number,
): string {
  const label = NOTE_REFINE_MODE_LABEL[mode];
  return sourceCount > 0
    ? `AI 选区精修（${label} · 参考 ${sourceCount} 条课程依据）：${relativePath}`
    : `AI 选区精修（${label}）：${relativePath}`;
}

function buildNoteRefinePrompt(params: {
  mode: NoteRefineMode;
  courseName: string;
  relativePath: string;
  selectedText: string;
  contextBefore: string;
  contextAfter: string;
  hits: readonly ChunkHit[];
  instruction?: string;
}): string {
  const parts: string[] = [
    `课程：${params.courseName}`,
    `笔记路径：${params.relativePath}`,
    `任务要求：${NOTE_REFINE_MODE_INSTRUCTION[params.mode]}`,
  ];
  if (params.instruction?.trim()) {
    parts.push(`用户补充指示：${params.instruction.trim()}`);
  }
  if (params.hits.length > 0) {
    const evidenceLines = params.hits.map((hit, idx) => {
      const pageLabel =
        hit.pageStart === hit.pageEnd ? `p.${hit.pageStart}` : `p.${hit.pageStart}-${hit.pageEnd}`;
      return `[依据 ${idx + 1}] 《${hit.documentTitle}》(${pageLabel})\n${hit.text.slice(0, 600)}`;
    });
    parts.push(`相关课程依据：\n${evidenceLines.join("\n\n")}`);
  } else {
    parts.push("相关课程依据：（当前课程未检索到直接相关片段，请严格基于原笔记内容谨慎处理，勿编造未验证细节）");
  }
  if (params.contextBefore.trim()) {
    parts.push(`选区前文参考：\n${params.contextBefore.trim()}`);
  }
  parts.push(`待修改的选中片段：\n<<<SELECTION_BEGIN>>>\n${params.selectedText}\n<<<SELECTION_END>>>`);
  if (params.contextAfter.trim()) {
    parts.push(`选区后文参考：\n${params.contextAfter.trim()}`);
  }
  parts.push("请直接输出用于替换选中片段的新 Markdown 内容（仅输出替换正文，不要包含标记或解释）。");
  return parts.join("\n\n");
}
