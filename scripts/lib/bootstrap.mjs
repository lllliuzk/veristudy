/**
 * 统一工程脚本自举层（ADR-001）：
 * 复用 .env 加载、config/dev.local.json 读取、Node 24 自动切换、@study-agent/shared 构建与本地 rerank 管理。
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const envPath = join(repoRoot, ".env");
const localConfigPath = join(repoRoot, "config", "dev.local.json");

export function out(message) {
  process.stdout.write(`${message}\n`);
}

export function warn(message) {
  process.stderr.write(`${message}\n`);
}

export function loadEnvFile() {
  if (!existsSync(envPath)) return;
  const content = readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) continue;
    let value = line.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

export function readLocalConfig() {
  if (!existsSync(localConfigPath)) return {};
  try {
    return JSON.parse(readFileSync(localConfigPath, "utf8"));
  } catch (error) {
    warn(`无法解析 config/dev.local.json：${error instanceof Error ? error.message : String(error)}`);
    return {};
  }
}

export function createChildEnv() {
  const nodeDir = dirname(process.execPath);
  return {
    ...process.env,
    PATH: `${nodeDir}${delimiter}${process.env.PATH ?? ""}`,
  };
}

/**
 * 若当前 Node < 24 且 config/dev.local.json 配置了有效 nodeDir，则以 Node 24 重新执行当前脚本。
 * 返回 true 表示已在子进程中执行完毕（调用方应直接退出）；返回 false 表示继续当前进程执行。
 */
export function ensureNode24(scriptUrl, args = process.argv.slice(2), options = {}) {
  const {
    minMajor = 22,
    minMinor = 19,
    require24 = false,
    announceSwitch = false,
    localConfig = readLocalConfig(),
  } = options;

  const [majorStr, minorStr] = process.versions.node.split(".");
  const nodeMajor = Number(majorStr);
  const nodeMinor = Number(minorStr);

  if (nodeMajor >= 24) return false;

  const nodeDir = localConfig.nodeDir ? resolve(repoRoot, localConfig.nodeDir) : null;
  if (nodeDir) {
    const exe = process.platform === "win32" ? "node.exe" : "node";
    const candidate = join(nodeDir, exe);
    if (
      existsSync(candidate) &&
      resolve(candidate).toLowerCase() !== resolve(process.execPath).toLowerCase()
    ) {
      if (announceSwitch) {
        out(`当前 Node ${process.version} 低于 24，切换到：${candidate}`);
      }
      const result = spawnSync(candidate, [fileURLToPath(scriptUrl), ...args], {
        cwd: repoRoot,
        env: { ...process.env, PATH: `${nodeDir}${delimiter}${process.env.PATH ?? ""}` },
        stdio: "inherit",
      });
      process.exit(result.signal ? 1 : (result.status ?? 0));
    }
  }

  const belowMinimum = require24
    ? nodeMajor < 24
    : nodeMajor < minMajor || (nodeMajor === minMajor && nodeMinor < minMinor);

  if (belowMinimum) {
    const reqText = require24 ? "24" : `${minMajor}.${minMinor}.0（推荐 24 LTS）`;
    warn(
      `当前 Node ${process.version} 低于最低要求 ${reqText}。请在 config/dev.local.json 设置 nodeDir 或升级 Node。`,
    );
    process.exit(1);
  }
  return false;
}

export function buildSharedWorkspace(childEnv = createChildEnv()) {
  const tscCli = join(repoRoot, "node_modules", "typescript", "bin", "tsc");
  const result = spawnSync(
    process.execPath,
    [tscCli, "-p", join(repoRoot, "packages", "shared", "tsconfig.build.json")],
    { cwd: repoRoot, env: childEnv, stdio: "inherit" },
  );
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export async function isHealthy(url, timeoutMs = 2000) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return response.ok;
  } catch {
    return false;
  }
}

export function stopProcessTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  child.kill("SIGTERM");
}

export async function ensureRerank(config, options = {}) {
  const { fallbackHint = "检索将回退 RRF 顺序。" } = options;
  if (!config) {
    warn(`未配置本地 rerank（config/dev.local.json 的 rerank）；${fallbackHint}`);
    return null;
  }
  const healthUrl = config.healthUrl ?? "http://127.0.0.1:8000/health";
  if (await isHealthy(healthUrl)) {
    out(`rerank 已就绪：${healthUrl}`);
    return null;
  }
  if (!config.command) {
    warn(`本地 rerank 未运行（${healthUrl}），且未在 config/dev.local.json 配置启动命令；${fallbackHint}`);
    return null;
  }

  const command = resolve(repoRoot, config.command);
  const cwd = resolve(repoRoot, config.cwd ?? ".");
  if (!existsSync(command)) {
    warn(`rerank command 不存在：${command}；${fallbackHint}`);
    return null;
  }

  out(`启动本地 rerank：${command}`);
  const child = spawn(command, config.args ?? [], {
    cwd,
    env: process.env,
    stdio: "inherit",
    windowsHide: true,
  });

  let exited = false;
  child.once("error", (error) => {
    exited = true;
    warn(`rerank 启动失败：${error.message}`);
  });
  child.once("exit", (code, signal) => {
    exited = true;
    if (code !== 0 && signal === null) warn(`rerank 进程退出，code=${code}`);
  });

  const timeoutMs = config.timeoutMs ?? 180_000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (exited) {
      warn(`rerank 未能保持运行；${fallbackHint}`);
      return null;
    }
    if (await isHealthy(healthUrl)) {
      out(`rerank 就绪：${healthUrl}`);
      return child;
    }
    await sleep(1000);
  }

  warn(`等待 rerank 就绪超时（${timeoutMs}ms）；${fallbackHint}`);
  stopProcessTree(child);
  return null;
}
