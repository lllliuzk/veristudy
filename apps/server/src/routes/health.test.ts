import { afterEach, describe, expect, it } from "vitest";

import { buildApp } from "../app.js";
import { createMockClients } from "../llm/factory.js";
import { createNoopJsonlLogger } from "../logging/jsonl.js";
import { closeAllTempDatabases, createTempDatabase } from "../test-support/database.js";
import { createTestConfig } from "../test-support/config.js";

afterEach(() => {
  closeAllTempDatabases();
});

function buildTestApp(): ReturnType<typeof buildApp> {
  const { db } = createTempDatabase();
  return buildApp({
    config: createTestConfig(),
    db,
    clients: createMockClients(),
    jsonl: createNoopJsonlLogger(),
    startQueue: false,
    logger: false,
  });
}

describe("GET /api/health", () => {
  it("返回 ok 且带上配置", async () => {
    const app = buildApp({
      config: createTestConfig({ port: 3100 }),
      db: createTempDatabase().db,
      clients: createMockClients(),
      jsonl: createNoopJsonlLogger(),
      startQueue: false,
      logger: false,
    });
    try {
      const response = await app.inject({ method: "GET", url: "/api/health" });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true });
      expect(app.config.server.port).toBe(3100);
    } finally {
      await app.close();
    }
  });

  it("未知路由返回 404", async () => {
    const app = buildTestApp();
    try {
      const response = await app.inject({ method: "GET", url: "/api/nope" });
      expect(response.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});
