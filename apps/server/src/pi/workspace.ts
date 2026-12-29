import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, parse, relative, resolve } from "node:path";

/** Pi 工作目录 / 密钥边界不满足时的错误（I-08 / D-3）。 */
export class PiWorkspaceError extends Error {
  readonly issues: string[];

  constructor(message: string, issues: string[] = []) {
    super(message);
    this.name = "PiWorkspaceError";
    this.issues = issues;
  }
}

/**
 * 明显的密钥文件：`.env*`、`*.pem|key|p12|pfx`、`id_rsa*`、`credentials*`、`auth.json`、`secrets.*`。
 * Pi 把模型凭据放在 `agentDir`，所以 `agent/auth.json` 同样会被拦下——这正是要防的情况。
 */
const SECRET_FILE = /^(\.env(\..*)?|.*\.(pem|p12|pfx|key)|id_(rsa|ed25519|ecdsa).*|credentials.*|auth\.json|secrets?\.(json|ya?ml))$/iu;

/** 判断单个文件名是否为明显密钥/凭据文件（Pi 与受管笔记工作区共用）。 */
export function isSecretFilename(filename: string): boolean {
  return SECRET_FILE.test(filename);
}

const SKIP_DIRS = new Set(["node_modules", ".git"]);

export interface WorkspaceBoundary {
  /** 允许的工作目录根（默认进程工作目录，即仓库根）。 */
  root?: string;
  /** 用户主目录（默认 os.homedir()）。 */
  home?: string;
}

/**
 * 校验并解析 Pi 工作目录（docs/DESIGN.md §4.4、I-08 / D-3）。
 *
 * 规则：不含 `..`；不等于允许根、不等于用户主目录、不是盘符根、不是允许根的上级目录。
 * 默认配置 `data/pi-workspace` 解析到仓库内；测试/评测可指向临时目录（绝对路径）。
 */
export function resolvePiWorkspace(cwd: string, boundary: WorkspaceBoundary = {}): string {
  const issues: string[] = [];
  const root = resolve(boundary.root ?? process.cwd());
  const home = resolve(boundary.home ?? homedir());
  const segments = cwd.split(/[\\/]+/u);
  if (segments.includes("..")) issues.push("工作目录不得包含 ..");
  if (cwd.trim().length === 0) issues.push("工作目录不能为空");

  const target = isAbsolute(cwd) ? resolve(cwd) : resolve(root, cwd);
  if (target === parse(target).root) issues.push("工作目录不能是磁盘根目录");
  if (target === home) issues.push("工作目录不能是用户主目录");
  if (target === root) issues.push("工作目录不能是仓库根目录");
  const rootInsideTarget = relative(target, root);
  if (
    rootInsideTarget !== "" &&
    !rootInsideTarget.startsWith("..") &&
    !isAbsolute(rootInsideTarget)
  ) {
    issues.push("工作目录不能是仓库工作目录的上级目录");
  }
  if (issues.length > 0) {
    throw new PiWorkspaceError(
      `Pi 工作目录不安全：${issues.join("；")}。请把 config.pi.cwd 设为独立子目录（默认 data/pi-workspace）。`,
      issues,
    );
  }
  return target;
}

/**
 * 扫描工作目录下明显的密钥文件（不跟随符号链接，最多 `maxDepth` 层）。
 * 返回相对路径（不含用户名的绝对路径），供启动断言与日志使用。
 */
export async function findSecretFiles(dir: string, maxDepth = 3): Promise<string[]> {
  const found: string[] = [];
  const walk = async (current: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      // 目录不存在或不可读：没有可读密钥文件，交给上层按需处理。
      return;
    }
    for (const entry of entries) {
      const name = entry.name;
      if (entry.isDirectory()) {
        if (depth >= maxDepth || SKIP_DIRS.has(name)) continue;
        await walk(join(current, name), depth + 1);
        continue;
      }
      if (entry.isFile() && SECRET_FILE.test(name)) {
        found.push(relative(dir, join(current, name)));
      }
    }
  };
  await walk(dir, 0);
  return found;
}

/** 启动断言：工作目录内不得有可读的密钥文件。 */
export async function assertNoSecretFiles(dir: string): Promise<void> {
  const files = await findSecretFiles(dir);
  if (files.length === 0) return;
  throw new PiWorkspaceError(
    `Pi 工作目录内发现疑似密钥文件：${files.join("、")}。请删除或移出该目录；apiKey 只从环境变量读取。`,
    files,
  );
}
