import { lstat, realpath } from "node:fs/promises";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";

import type { NotesConfig } from "../config/schema.js";
import {
  assertNoSecretFiles,
  isSecretFilename,
  PiWorkspaceError,
  resolvePiWorkspace,
  type WorkspaceBoundary,
} from "../pi/workspace.js";
import { badRequest } from "../utils/errors.js";
import { assertInside, PathSafetyError } from "../utils/paths.js";

/** 受管笔记工作区允许的文件扩展名白名单（ADR-019 二期）。 */
export const ALLOWED_NOTE_EXTENSIONS = new Set([".md", ".markdown", ".txt"]);

const FORBIDDEN_SEGMENTS = new Set(["node_modules", ".git"]);

export interface ResolvedNoteMount {
  id: string;
  label: string;
  /** 仅在服务端内部使用的绝对路径，严禁返回给 HTTP / SSE / 日志。 */
  rootDir: string;
  readOnly: boolean;
}

export interface ResolvedNoteTarget {
  mount: ResolvedNoteMount;
  /** 规范化的 `/` 分隔相对路径（对外可见）。 */
  relativePath: string;
  /** 内部磁盘绝对路径（严禁泄露）。 */
  absolutePath: string;
}

/**
 * 解析受管默认笔记目录（`mountId = "default"`）与全部外部挂载目录，
 * 并复用 `resolvePiWorkspace` 执行磁盘根 / 用户主目录 / 仓库根 / 仓库上级目录边界校验。
 */
export function resolveNoteMounts(
  notesConfig: NotesConfig,
  boundary: WorkspaceBoundary = {},
): ResolvedNoteMount[] {
  const mounts: ResolvedNoteMount[] = [
    {
      id: "default",
      label: "默认笔记",
      rootDir: resolvePiWorkspace(notesConfig.rootDir, boundary),
      readOnly: false,
    },
  ];
  const seen = new Set<string>(["default"]);
  for (const mount of notesConfig.mounts) {
    if (seen.has(mount.id)) {
      throw new PiWorkspaceError(`笔记挂载点 id 重复或冲突：${mount.id}`, [mount.id]);
    }
    seen.add(mount.id);
    mounts.push({
      id: mount.id,
      label: mount.label,
      rootDir: resolvePiWorkspace(mount.path, boundary),
      readOnly: mount.readOnly,
    });
  }
  return mounts;
}

/** 校验并解析独立的快照存储根目录（物理隔离于用户笔记目录，防污染 Git / 检索索引）。 */
export function resolveSnapshotsDir(
  notesConfig: NotesConfig,
  boundary: WorkspaceBoundary = {},
): string {
  return resolvePiWorkspace(notesConfig.snapshotsDir, boundary);
}

/**
 * 启动期安全断言（ADR-019 二期）：
 * 校验默认目录、快照目录与全部外部挂载点的路径边界，并扫描每个挂载目录内是否存在明显密钥文件。
 */
export async function validateNoteWorkspaceStartup(
  notesConfig: NotesConfig,
  boundary: WorkspaceBoundary = {},
): Promise<{ mounts: ResolvedNoteMount[]; snapshotsDir: string }> {
  const mounts = resolveNoteMounts(notesConfig, boundary);
  const snapshotsDir = resolveSnapshotsDir(notesConfig, boundary);
  for (const mount of mounts) {
    await assertNoSecretFiles(mount.rootDir);
  }
  return { mounts, snapshotsDir };
}

/** 校验单个路径段是否属于隐藏目录/禁止目录/非法字符。 */
export function isForbiddenNoteSegment(segment: string): boolean {
  if (!segment || segment === "." || segment === "..") return true;
  if (segment.startsWith(".") || FORBIDDEN_SEGMENTS.has(segment.toLowerCase())) return true;
  for (const ch of segment) {
    const code = ch.charCodeAt(0);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/** 校验单个文件名是否在笔记白名单后缀内且非密钥文件。 */
export function isAllowedNoteFilename(filename: string): boolean {
  if (isForbiddenNoteSegment(filename)) return false;
  if (isSecretFilename(filename)) return false;
  const ext = extname(filename).toLowerCase();
  return ALLOWED_NOTE_EXTENSIONS.has(ext);
}

/**
 * 规范化并校验笔记相对路径（仅允许 `/` 分隔的相对路径，拒绝 `..`、绝对路径、隐藏目录、
 * `node_modules`、密钥文件名与非 `.md/.markdown/.txt` 后缀）。
 */
export function normalizeRelativeNotePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw badRequest("invalid_note_path", "笔记路径不能为空或包含非法字符。");
  }
  if (/^[a-zA-Z]:/u.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    throw badRequest("invalid_note_path", "笔记路径必须为相对路径，禁止绝对路径。");
  }

  const rawSegments = trimmed.split(/[\\/]/u);
  if (rawSegments.length === 0) {
    throw badRequest("invalid_note_path", "笔记路径不能为空。");
  }

  for (const segment of rawSegments) {
    if (segment === "..") {
      throw badRequest("invalid_note_path", "笔记路径禁止包含目录穿越（..）。");
    }
    if (isForbiddenNoteSegment(segment)) {
      throw badRequest(
        "invalid_note_path",
        `笔记路径包含禁止访问的目录或片段：${segment || "(空)"}。`,
      );
    }
  }

  const filename = rawSegments.at(-1)!;
  if (isSecretFilename(filename)) {
    throw badRequest("invalid_note_path", "禁止读写疑似密钥或凭据文件。");
  }
  const ext = extname(filename).toLowerCase();
  if (!ALLOWED_NOTE_EXTENSIONS.has(ext)) {
    throw badRequest(
      "unsupported_note_extension",
      "笔记工作区只允许 .md、.markdown 或 .txt 文件。",
    );
  }

  return rawSegments.join("/");
}

async function resolveRealpathOrSelf(targetPath: string): Promise<string> {
  try {
    return await realpath(targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return resolve(targetPath);
    throw error;
  }
}

/**
 * 校验目标路径及其存在的祖先目录均无符号链接逃逸到挂载根之外（ADR-019 二期）。
 */
async function assertNoSymlinkEscape(rootDir: string, candidatePath: string): Promise<void> {
  const rootReal = await resolveRealpathOrSelf(rootDir);

  // 检查目标自身是否为符号链接（即便悬空 symlink 也禁止写入）
  try {
    const stat = await lstat(candidatePath);
    if (stat.isSymbolicLink()) {
      let linkedReal: string;
      try {
        linkedReal = await realpath(candidatePath);
      } catch {
        throw badRequest("symlink_escape", "禁止访问指向外部或无效目标的符号链接。");
      }
      try {
        assertInside(rootReal, linkedReal);
      } catch {
        throw badRequest("symlink_escape", "检测到符号链接越界，已拒绝访问。");
      }
      return;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      if (error instanceof PathSafetyError) {
        throw badRequest("symlink_escape", "检测到路径越界，已拒绝访问。");
      }
      throw error;
    }
  }

  // 从目标逐级向上找最近存在的祖先目录，校验其 realpath 仍位于挂载根之内
  let cursor = candidatePath;
  const resolvedRoot = resolve(rootDir);
  while (true) {
    try {
      const real = await realpath(cursor);
      try {
        assertInside(rootReal, real);
      } catch {
        throw badRequest("symlink_escape", "检测到符号链接越界，已拒绝访问。");
      }
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw error;
      const parent = dirname(cursor);
      if (parent === cursor) return;
      if (cursor === resolvedRoot) return;
      cursor = parent;
    }
  }
}

/**
 * 在受管多根笔记工作区中安全解析 `(mountId, relativePath)`：
 * - 校验挂载点存在、路径相对且无 `..` / 隐藏目录 / 密钥名 / 非白名单后缀；
 * - 校验词法边界与 `realpath` 防符号链接逃逸。
 */
export async function resolveNotePath(
  mounts: readonly ResolvedNoteMount[],
  mountId: string,
  relativePath: string,
): Promise<ResolvedNoteTarget> {
  const mount = mounts.find((item) => item.id === mountId);
  if (!mount) {
    throw badRequest("mount_not_found", `未找到指定的笔记挂载点：${mountId}`);
  }
  const normalizedRel = normalizeRelativeNotePath(relativePath);
  const absolutePath = resolve(mount.rootDir, normalizedRel);
  try {
    assertInside(mount.rootDir, absolutePath);
  } catch {
    throw badRequest("invalid_note_path", "笔记路径超出受管挂载目录边界。");
  }
  await assertNoSymlinkEscape(mount.rootDir, absolutePath);
  return {
    mount,
    relativePath: normalizedRel,
    absolutePath,
  };
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = relative(resolve(baseDir), resolve(targetPath));
  if (rel === "") return true;
  return !rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).includes("..");
}

/**
 * 为课程生成安全的推荐笔记相对子目录（如 `"courses/操作系统"`，ADR-025 / I-34）。
 * 绝不含 `..`、盘符或前导 `.`。
 */
export function suggestCourseNoteSubdir(courseName?: string | null): string | undefined {
  const raw = courseName?.normalize("NFKC").trim();
  if (!raw) return undefined;
  const cleaned = raw
    .replace(/[\\/:*?"<>|]/gu, "-")
    .replace(/\s+/gu, "-")
    .replace(/\.+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  if (!cleaned || isForbiddenNoteSegment(cleaned)) return undefined;
  return `courses/${cleaned}`;
}

/**
 * 解析 `@mountId/relativePath` 逻辑挂载路径（ADR-025 / I-34）。
 * 例如 `"@obsidian/mysql/mvcc.md"` → `{ mountId: "obsidian", relativePath: "mysql/mvcc.md" }`。
 */
export function parseMountPrefixedPath(
  rawPath: string,
): { mountId: string; relativePath: string } | null {
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith("@")) return null;
  const match = /^@([A-Za-z0-9_-]+)[\\/](.+)$/u.exec(trimmed);
  if (!match?.[1] || !match[2]) {
    throw badRequest(
      "invalid_note_path",
      "挂载笔记路径格式应为 @mountId/relativePath.md（例如 @obsidian/mysql/mvcc.md）。",
    );
  }
  return {
    mountId: match[1],
    relativePath: match[2],
  };
}

/**
 * 反向定位：供 Pi `tool_call` 钩子将工具传入的逻辑挂载路径（`@mountId/relativePath`）或相对/绝对路径
 * 映射回受管 `{ mount, relativePath, absolutePath }`。
 * 若路径不在任何受管挂载点内返回 `null`；若在挂载点内但违反后缀/隐藏目录/符号链接安全规则则抛出可读错误。
 */
export async function locateManagedPath(
  mounts: readonly ResolvedNoteMount[],
  rawPath: string,
  baseCwd: string,
): Promise<ResolvedNoteTarget | null> {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw badRequest("invalid_note_path", "工具传入的文件路径为空或包含非法字符。");
  }

  // ADR-025：优先解析 `@mountId/relativePath` 逻辑挂载路径
  const mountPrefixed = parseMountPrefixedPath(trimmed);
  if (mountPrefixed) {
    return resolveNotePath(mounts, mountPrefixed.mountId, mountPrefixed.relativePath);
  }

  const candidateAbs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseCwd, trimmed);

  for (const mount of mounts) {
    if (isInsideDir(mount.rootDir, candidateAbs)) {
      const rel = relative(mount.rootDir, candidateAbs).split(sep).join("/");
      return resolveNotePath(mounts, mount.id, rel);
    }
    const mountReal = await resolveRealpathOrSelf(mount.rootDir);
    if (mountReal !== mount.rootDir && isInsideDir(mountReal, candidateAbs)) {
      const rel = relative(mountReal, candidateAbs).split(sep).join("/");
      return resolveNotePath(mounts, mount.id, rel);
    }
  }

  return null;
}
