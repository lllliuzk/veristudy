import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";

import { DEFAULT_CONTEXT_LIMIT } from "../context/builder.js";
import { appConfigSchema, DEFAULT_CHAT_MAX_TOKENS, type AppConfig } from "./schema.js";

/** 配置问题一律用这个错误类型，消息里不出现密钥。 */
export class ConfigError extends Error {
  readonly issues: string[];

  constructor(message: string, issues: string[] = []) {
    super(message);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

export interface LoadConfigOptions {
  configPath?: string;
  cwd?: string;
}

/**
 * 只显示相对路径 / 文件名，避免把含用户名的绝对路径写进日志或错误信息。
 */
export function displayPath(target: string, cwd: string): string {
  const rel = relative(cwd, target);
  // 日志统一用 /，避免 Windows 反斜杠在本机与 CI 之间产生不稳定输出。
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel.replaceAll("\\", "/");
  return basename(target);
}

export function resolveConfigPath(options: LoadConfigOptions = {}): string {
  const cwd = options.cwd ?? process.cwd();
  if (options.configPath) {
    return isAbsolute(options.configPath)
      ? options.configPath
      : resolve(cwd, options.configPath);
  }
  // 从 cwd 向上找 config/config.json：仓库根启动、workspace 目录启动（npm run dev -w）
  // 都能命中同一份配置；找不到时回落到 cwd/config/config.json，由 loadConfig 给出明确提示。
  let dir = cwd;
  for (let depth = 0; depth < 4; depth += 1) {
    const candidate = resolve(dir, "config", "config.json");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(cwd, "config", "config.json");
}

export function formatIssues(error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.map((part) => String(part)).join(".");
    return path ? `${path}: ${issue.message}` : issue.message;
  });
}

const INLINE_API_KEY = /^api[-_]?key$/iu;

/**
 * 找出配置里内联的 apiKey 字段路径（I-08 / D-3 启动断言）。
 *
 * `apiKeyEnv` 是允许的（只存环境变量名）；内联的 `apiKey` / `api_key` 一律拒绝，
 * 避免密钥落进 config.json 又被 Pi 内建工具读到。返回值只含字段路径，不含值。
 */
export function findInlineApiKeys(value: unknown, path: readonly string[] = []): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => findInlineApiKeys(item, [...path, String(index)]));
  }
  if (value === null || typeof value !== "object") return [];
  const found: string[] = [];
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const next = [...path, key];
    // `apiKeyEnv`（以及任何 *Env 字段）只存变量名，不算密钥。
    if (!/env$/iu.test(key) && INLINE_API_KEY.test(key)) found.push(next.join("."));
    found.push(...findInlineApiKeys(child, next));
  }
  return found;
}

export function loadConfig(options: LoadConfigOptions = {}): AppConfig {
  const cwd = options.cwd ?? process.cwd();
  const configPath = resolveConfigPath({ ...options, cwd });
  const shown = displayPath(configPath, cwd);

  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new ConfigError(
        `未找到配置文件 ${shown}。请复制 config/config.example.json 为 config/config.json 后按需修改；apiKey 只放环境变量。`,
      );
    }
    throw new ConfigError(`读取配置文件 ${shown} 失败：${(error as Error).message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigError(`配置文件 ${shown} 不是合法 JSON。`);
  }

  const result = appConfigSchema.safeParse(parsed);
  if (!result.success) {
    throw new ConfigError(`配置文件 ${shown} 校验失败：`, formatIssues(result.error));
  }
  const inlineKeys = findInlineApiKeys(parsed);
  if (inlineKeys.length > 0) {
    throw new ConfigError(
      `配置文件 ${shown} 含有内联 apiKey 字段（${inlineKeys.join("、")}）。apiKey 只允许通过环境变量提供：请改为 apiKeyEnv 指向环境变量名，并删除配置文件里的密钥。`,
      inlineKeys,
    );
  }
  return result.data;
}

export interface RoleProviderConfig {
  apiKeyEnv?: string | undefined;
}

export type ApiKeyRole = "chat" | "fastChat" | "smartChat" | "embedding" | "rerank" | "vision";

/**
 * 按角色解析 apiKey：只在请求真正发起时调用，缺 key 给出明确错误而不是崩溃。
 */
export function resolveApiKey(
  role: ApiKeyRole,
  provider: RoleProviderConfig,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!provider.apiKeyEnv) return undefined;
  const value = env[provider.apiKeyEnv];
  if (!value) {
    throw new ConfigError(
      `${role} provider 需要环境变量 ${provider.apiKeyEnv}，但当前进程未设置。请设置后重启；apiKey 不写入 config/config.json。`,
    );
  }
  return value;
}

/**
 * 启动期提示：缺失的 apiKey / 可选角色不会让进程崩溃，只降级并给出警告。
 */
export function collectConfigWarnings(
  config: AppConfig,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const warnings: string[] = [];
  const roles: { name: ApiKeyRole; provider: RoleProviderConfig | undefined }[] = [
    { name: "chat", provider: config.llm.chat },
    { name: "fastChat", provider: config.llm.fastChat },
    { name: "smartChat", provider: config.llm.smartChat },
    { name: "embedding", provider: config.llm.embedding },
    { name: "rerank", provider: config.llm.rerank },
    { name: "vision", provider: config.llm.vision },
  ];
  for (const role of roles) {
    if (role.provider?.apiKeyEnv && !env[role.provider.apiKeyEnv]) {
      warnings.push(
        `${role.name} provider 缺少环境变量 ${role.provider.apiKeyEnv}；调用时会报错。`,
      );
    }
  }
  if (config.llm.chat.contextWindow !== undefined) {
    const maxTokens = config.llm.chat.maxTokens ?? DEFAULT_CHAT_MAX_TOKENS;
    const requiredWindow = DEFAULT_CONTEXT_LIMIT + maxTokens;
    if (requiredWindow > config.llm.chat.contextWindow) {
      warnings.push(
        `chat 上下文预算可能超出模型窗口：ContextBuilder 输入上限（${DEFAULT_CONTEXT_LIMIT}）+ maxTokens（${maxTokens}）= ${requiredWindow} > contextWindow（${config.llm.chat.contextWindow}）。`,
      );
    }
  }
  if (!config.llm.embedding) {
    warnings.push("未配置 embedding provider：检索降级为 BM25-only。");
  }
  if (!config.llm.rerank) {
    warnings.push("未配置 rerank provider：检索结果保持 RRF 顺序。");
  }
  if (config.ocr.provider === "vision" && !config.llm.vision) {
    warnings.push("ocr.provider 设为 vision 但未配置 llm.vision：图片题目 OCR 与 PDF 视觉增强不可用。");
  }
  if (config.ingest.vision.enabled && !config.llm.vision) {
    warnings.push("ingest.vision.enabled 为 true 但未配置 llm.vision：PDF 摄入将跳过视觉增强。");
  } else if (config.ingest.vision.enabled && config.ocr.provider === "none") {
    warnings.push("ingest.vision.enabled 为 true 但 ocr.provider 为 none：PDF 摄入将跳过视觉增强。");
  }
  return warnings;
}
