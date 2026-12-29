import type { DiagnosticRoleStatus, HealthDiagnosticsResponse } from "@study-agent/shared";

import type { AppConfig } from "../config/schema.js";
import type { FetchLike } from "../llm/types.js";

const DEFAULT_DIAGNOSTICS_TIMEOUT_MS = 2_500;

export interface ProbeEngineDiagnosticsOptions {
  config: AppConfig;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

const WINDOWS_ABS_PATH_RE = /[A-Za-z]:\\[^\s"'`<>|]+/gu;
const UNIX_HOME_PATH_RE = /\/(?:Users|home|root)\/[^\s"'`<>|]+/gu;
const SECRET_TOKEN_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,})\b/giu;

/**
 * 脱敏诊断提示文本（ADR-003 / ADR-027）：
 * 剥离本机用户名绝对路径与任何潜在密钥片段，确保诊断接口绝不泄露隐私与凭据。
 */
export function sanitizeDiagnosticText(
  text: string,
  secretValues: readonly string[] = [],
): string {
  let cleaned = text
    .replace(WINDOWS_ABS_PATH_RE, "<path>")
    .replace(UNIX_HOME_PATH_RE, "<path>")
    .replace(SECRET_TOKEN_RE, "<redacted>");
  for (const secret of secretValues) {
    if (secret.length >= 4) {
      cleaned = cleaned.split(secret).join("<redacted>");
    }
  }
  return cleaned;
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/u, "");
}

function collectConfiguredSecrets(config: AppConfig, env: NodeJS.ProcessEnv): string[] {
  const envNames = [
    config.llm.chat.apiKeyEnv,
    config.llm.fastChat?.apiKeyEnv,
    config.llm.smartChat?.apiKeyEnv,
    config.llm.embedding?.apiKeyEnv,
    config.llm.rerank?.apiKeyEnv,
    config.llm.vision?.apiKeyEnv,
  ].filter((name): name is string => typeof name === "string" && name.length > 0);
  const secrets: string[] = [];
  for (const envName of envNames) {
    const val = env[envName]?.trim();
    if (val) secrets.push(val);
  }
  return secrets;
}

async function timedFetch(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ ok: true; status: number; latencyMs: number; json: () => Promise<unknown> } | { ok: false; latencyMs: number }> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      ...init,
      signal: controller.signal,
    });
    const latencyMs = Math.max(0, Date.now() - started);
    return {
      ok: true,
      status: response.status,
      latencyMs,
      json: () => response.json(),
    };
  } catch {
    return {
      ok: false,
      latencyMs: Math.max(0, Date.now() - started),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function probeOpenAiModels(params: {
  roleLabel: string;
  baseUrl: string;
  model: string;
  protocol: string;
  apiKeyEnv?: string;
  env: NodeJS.ProcessEnv;
  fetchImpl: FetchLike;
  timeoutMs: number;
  degradeHint?: string;
}): Promise<DiagnosticRoleStatus> {
  const apiKey = params.apiKeyEnv ? params.env[params.apiKeyEnv]?.trim() : undefined;
  if (params.apiKeyEnv && !apiKey) {
    return {
      configured: true,
      reachable: false,
      model: params.model,
      protocol: params.protocol,
      latencyMs: null,
      warning: `未检测到 ${params.roleLabel} API 密钥环境变量，请检查本地 .env 配置。`,
    };
  }
  const headers: Record<string, string> = {};
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const result = await timedFetch(
    params.fetchImpl,
    `${trimTrailingSlash(params.baseUrl)}/models`,
    { method: "GET", headers },
    params.timeoutMs,
  );
  if (!result.ok) {
    return {
      configured: true,
      reachable: false,
      model: params.model,
      protocol: params.protocol,
      latencyMs: result.latencyMs,
      warning: params.degradeHint
        ? `无法连接到 ${params.roleLabel} 服务，${params.degradeHint}`
        : `无法连接到 ${params.roleLabel} 服务（超时或网络不可达）。`,
    };
  }
  if (result.status === 401 || result.status === 403) {
    return {
      configured: true,
      reachable: false,
      model: params.model,
      protocol: params.protocol,
      latencyMs: result.latencyMs,
      warning: `${params.roleLabel} 鉴权失败（HTTP ${result.status}），请检查 API 密钥。`,
    };
  }
  // 部分 OpenAI 兼容端点不实现 GET /models 但返回 404/405，仍可视为服务可达
  if ((result.status >= 200 && result.status < 300) || result.status === 404 || result.status === 405) {
    return {
      configured: true,
      reachable: true,
      model: params.model,
      protocol: params.protocol,
      latencyMs: result.latencyMs,
      warning: null,
    };
  }
  return {
    configured: true,
    reachable: false,
    model: params.model,
    protocol: params.protocol,
    latencyMs: result.latencyMs,
    warning: `${params.roleLabel} 服务返回异常状态（HTTP ${result.status}）。`,
  };
}

function ollamaHasModel(payload: unknown, targetModel: string): boolean | null {
  if (!payload || typeof payload !== "object") return null;
  const models = (payload as { models?: unknown }).models;
  if (!Array.isArray(models)) return null;
  const normalizedTarget = targetModel.trim().toLowerCase();
  return models.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const item = entry as { name?: unknown; model?: unknown };
    const candidates = [item.name, item.model].filter(
      (value): value is string => typeof value === "string",
    );
    return candidates.some((candidate) => {
      const lower = candidate.trim().toLowerCase();
      return lower === normalizedTarget || lower.startsWith(`${normalizedTarget}:`);
    });
  });
}

async function probeEmbedding(
  config: AppConfig,
  env: NodeJS.ProcessEnv,
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<DiagnosticRoleStatus> {
  const embedding = config.llm.embedding;
  if (!embedding) {
    return {
      configured: false,
      reachable: false,
      model: null,
      protocol: null,
      latencyMs: null,
      warning: "未配置向量模型，检索将降级为 BM25 关键词模式。",
    };
  }
  if (embedding.protocol === "openai") {
    return probeOpenAiModels({
      roleLabel: "向量（Embedding）",
      baseUrl: embedding.baseUrl,
      model: embedding.model,
      protocol: embedding.protocol,
      ...(embedding.apiKeyEnv === undefined ? {} : { apiKeyEnv: embedding.apiKeyEnv }),
      env,
      fetchImpl,
      timeoutMs,
      degradeHint: "检索将降级为 BM25 关键词模式。",
    });
  }

  // Ollama 原生 /api/tags 探测（零计算开销）
  const result = await timedFetch(
    fetchImpl,
    `${trimTrailingSlash(embedding.baseUrl)}/api/tags`,
    { method: "GET" },
    timeoutMs,
  );
  if (!result.ok) {
    return {
      configured: true,
      reachable: false,
      model: embedding.model,
      protocol: embedding.protocol,
      latencyMs: result.latencyMs,
      warning: "本地 Ollama 向量服务未启动或不可达，检索将降级为 BM25-only。",
    };
  }
  if (result.status < 200 || result.status >= 300) {
    return {
      configured: true,
      reachable: false,
      model: embedding.model,
      protocol: embedding.protocol,
      latencyMs: result.latencyMs,
      warning: `Ollama 向量服务返回异常状态（HTTP ${result.status}），检索将降级为 BM25-only。`,
    };
  }
  try {
    const payload = await result.json();
    const hasModel = ollamaHasModel(payload, embedding.model);
    if (hasModel === false) {
      return {
        configured: true,
        reachable: false,
        model: embedding.model,
        protocol: embedding.protocol,
        latencyMs: result.latencyMs,
        warning: `Ollama 已连接，但未检测到已拉取的模型 ${embedding.model}，检索将降级为 BM25-only。`,
      };
    }
  } catch {
    // 响应非 JSON 时视为连通
  }
  return {
    configured: true,
    reachable: true,
    model: embedding.model,
    protocol: embedding.protocol,
    latencyMs: result.latencyMs,
    warning: null,
  };
}

async function probeRerank(
  config: AppConfig,
  env: NodeJS.ProcessEnv,
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<DiagnosticRoleStatus> {
  const rerank = config.llm.rerank;
  if (!rerank) {
    return {
      configured: false,
      reachable: false,
      model: null,
      protocol: null,
      latencyMs: null,
      warning: "未配置重排模型，检索将回退至 RRF 融合排序。",
    };
  }
  const apiKey = rerank.apiKeyEnv ? env[rerank.apiKeyEnv]?.trim() : undefined;
  if (rerank.apiKeyEnv && !apiKey) {
    return {
      configured: true,
      reachable: false,
      model: rerank.model,
      protocol: rerank.protocol,
      latencyMs: null,
      warning: "未检测到重排服务 API 密钥环境变量，检索将回退至 RRF 融合排序。",
    };
  }
  const headers: Record<string, string> = {};
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const result = await timedFetch(
    fetchImpl,
    `${trimTrailingSlash(rerank.baseUrl)}/health`,
    { method: "GET", headers },
    timeoutMs,
  );
  if (!result.ok) {
    return {
      configured: true,
      reachable: false,
      model: rerank.model,
      protocol: rerank.protocol,
      latencyMs: result.latencyMs,
      warning: "本地重排服务未启动或不可达，检索将自动回退至 RRF 顺序。",
    };
  }
  if (result.status >= 200 && result.status < 300) {
    return {
      configured: true,
      reachable: true,
      model: rerank.model,
      protocol: rerank.protocol,
      latencyMs: result.latencyMs,
      warning: null,
    };
  }
  return {
    configured: true,
    reachable: false,
    model: rerank.model,
    protocol: rerank.protocol,
    latencyMs: result.latencyMs,
    warning: `重排服务返回异常状态（HTTP ${result.status}），检索将自动回退至 RRF 顺序。`,
  };
}

async function probeVision(
  config: AppConfig,
  env: NodeJS.ProcessEnv,
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<DiagnosticRoleStatus> {
  const vision = config.llm.vision;
  if (config.ocr.provider === "none") {
    return {
      configured: false,
      reachable: false,
      model: vision?.model ?? null,
      protocol: vision?.protocol ?? null,
      latencyMs: null,
      warning: "OCR/视觉增强已关闭（ocr.provider=none），截图识题与图表增强暂不可用。",
    };
  }
  if (!vision) {
    return {
      configured: false,
      reachable: false,
      model: null,
      protocol: null,
      latencyMs: null,
      warning: "未配置视觉模型，截图 OCR 识题与 PDF 图表增强暂不可用。",
    };
  }
  return probeOpenAiModels({
    roleLabel: "视觉（Vision）",
    baseUrl: vision.baseUrl,
    model: vision.model,
    protocol: vision.protocol,
    ...(vision.apiKeyEnv === undefined ? {} : { apiKeyEnv: vision.apiKeyEnv }),
    env,
    fetchImpl,
    timeoutMs,
    degradeHint: "截图 OCR 与图表增强暂不可用。",
  });
}

/**
 * 零密钥引擎健康诊断（ADR-027）：
 * 并行探测 Chat / Embedding / Rerank / Vision 四大角色连通与降级状态，
 * 严禁返回任何 apiKey、原始 baseUrl 凭据或本机用户名绝对路径。
 */
export async function probeEngineDiagnostics(
  options: ProbeEngineDiagnosticsOptions,
): Promise<HealthDiagnosticsResponse> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_DIAGNOSTICS_TIMEOUT_MS;
  const secrets = collectConfiguredSecrets(options.config, env);

  const [chat, embedding, rerank, vision] = await Promise.all([
    probeOpenAiModels({
      roleLabel: "对话（Chat）",
      baseUrl: options.config.llm.chat.baseUrl,
      model: options.config.llm.chat.model,
      protocol: options.config.llm.chat.protocol,
      ...(options.config.llm.chat.apiKeyEnv === undefined
        ? {}
        : { apiKeyEnv: options.config.llm.chat.apiKeyEnv }),
      env,
      fetchImpl,
      timeoutMs,
    }),
    probeEmbedding(options.config, env, fetchImpl, timeoutMs),
    probeRerank(options.config, env, fetchImpl, timeoutMs),
    probeVision(options.config, env, fetchImpl, timeoutMs),
  ]);

  const sanitizeRole = (role: DiagnosticRoleStatus): DiagnosticRoleStatus => ({
    ...role,
    ...(role.warning ? { warning: sanitizeDiagnosticText(role.warning, secrets) } : {}),
  });

  const roles = {
    chat: sanitizeRole(chat),
    embedding: sanitizeRole(embedding),
    rerank: sanitizeRole(rerank),
    vision: sanitizeRole(vision),
  };

  const warnings = [
    roles.chat.warning,
    roles.embedding.warning,
    roles.rerank.warning,
    roles.vision.warning,
  ].filter((item): item is string => typeof item === "string" && item.length > 0);

  const ok =
    roles.chat.reachable &&
    (!roles.embedding.configured || roles.embedding.reachable) &&
    (!roles.rerank.configured || roles.rerank.reachable);

  return {
    ok,
    checkedAt: new Date().toISOString(),
    roles,
    warnings,
  };
}
