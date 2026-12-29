import {
  healthDiagnosticsResponseSchema,
  healthResponseSchema,
  type HealthDiagnosticsResponse,
  type HealthResponse,
} from "@study-agent/shared";

/** api 访问集中在 apps/web/src/api（docs/AGENTS.md 模块边界）。 */
export async function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  const response = await fetch("/api/health", { signal });
  if (!response.ok) {
    throw new Error(`健康检查失败：HTTP ${response.status}`);
  }
  return healthResponseSchema.parse(await response.json());
}

/** 零密钥引擎健康诊断：探测 Chat / Embedding / Rerank / Vision 连通与降级状态（ADR-027）。 */
export async function fetchHealthDiagnostics(
  signal?: AbortSignal,
): Promise<HealthDiagnosticsResponse> {
  const response = await fetch("/api/health/diagnostics", { signal });
  if (!response.ok) {
    throw new Error(`引擎诊断失败：HTTP ${response.status}`);
  }
  return healthDiagnosticsResponseSchema.parse(await response.json());
}
