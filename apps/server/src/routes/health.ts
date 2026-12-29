import type { FastifyInstance } from "fastify";

import type { HealthDiagnosticsResponse } from "@study-agent/shared";

import { probeEngineDiagnostics } from "../health/diagnostics.js";

export interface HealthRoutesOptions {
  /** 可选自定义诊断探测函数（供测试注入无网络探测）。 */
  probeDiagnostics?: () => Promise<HealthDiagnosticsResponse>;
}

export async function healthRoutes(
  app: FastifyInstance,
  options: HealthRoutesOptions = {},
): Promise<void> {
  app.get("/health", async () => ({ ok: true as const }));

  app.get("/health/diagnostics", async () => {
    if (options.probeDiagnostics) {
      return options.probeDiagnostics();
    }
    return probeEngineDiagnostics({ config: app.config });
  });
}
