import { describe, expect, it } from "vitest";

import { healthDiagnosticsResponseSchema } from "@study-agent/shared";

import type { FetchLike } from "../llm/types.js";
import { createTestConfig } from "../test-support/config.js";
import { probeEngineDiagnostics, sanitizeDiagnosticText } from "./diagnostics.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("health/diagnostics 零密钥引擎健康诊断（P1.5 Stage 5 / ADR-027）", () => {
  it("所有已配置角色在线时返回 ok=true、延迟与零告警", async () => {
    const config = createTestConfig({ withRerank: true });
    config.llm.chat.apiKeyEnv = "TEST_CHAT_KEY";
    config.llm.embedding = {
      protocol: "ollama",
      baseUrl: "http://127.0.0.1:11434",
      model: "bge-m3",
      dim: 1024,
      batchSize: 32,
      timeoutMs: 5_000,
    };
    config.ocr.provider = "auto";
    config.llm.vision = {
      protocol: "openai",
      baseUrl: "https://vision.example.com/v1",
      apiKeyEnv: "TEST_VISION_KEY",
      model: "qwen-vl-max",
      timeoutMs: 5_000,
      maxTokens: 2048,
      temperature: 0.1,
      maxImageDimension: 1600,
      detail: "auto",
      thinking: "auto",
    };

    const fakeFetch: FetchLike = async (url) => {
      const target = String(url);
      if (target.endsWith("/api/tags")) {
        return jsonResponse({ models: [{ name: "bge-m3:latest" }] });
      }
      if (target.endsWith("/health")) {
        return jsonResponse({ ok: true });
      }
      if (target.endsWith("/models")) {
        return jsonResponse({ data: [] });
      }
      return jsonResponse({}, 404);
    };

    const secretChatKey = "sk-test-chat-secret-do-not-leak-987654";
    const secretVisionKey = "sk-test-vision-secret-do-not-leak-123456";
    const report = await probeEngineDiagnostics({
      config,
      env: {
        TEST_CHAT_KEY: secretChatKey,
        TEST_VISION_KEY: secretVisionKey,
      },
      fetchImpl: fakeFetch,
    });

    expect(healthDiagnosticsResponseSchema.parse(report)).toEqual(report);
    expect(report.ok).toBe(true);
    expect(report.warnings).toEqual([]);
    expect(report.roles.chat).toMatchObject({ configured: true, reachable: true, model: "test-chat" });
    expect(report.roles.embedding).toMatchObject({ configured: true, reachable: true, model: "bge-m3" });
    expect(report.roles.rerank).toMatchObject({ configured: true, reachable: true });
    expect(report.roles.vision).toMatchObject({ configured: true, reachable: true, model: "qwen-vl-max" });

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(secretChatKey);
    expect(serialized).not.toContain(secretVisionKey);
    expect(serialized).not.toContain("C:\\Users\\");
    expect(serialized).not.toContain("/Users/");
  });

  it("精准识别 Ollama 离线 / 模型缺失、Rerank 不可达、Chat 鉴权失败与 Vision 未配置", async () => {
    const config = createTestConfig({ withRerank: true });
    config.llm.chat.apiKeyEnv = "TEST_CHAT_KEY";
    config.llm.embedding = {
      protocol: "ollama",
      baseUrl: "http://127.0.0.1:11434",
      model: "bge-m3",
      dim: 1024,
      batchSize: 32,
      timeoutMs: 5_000,
    };
    config.llm.vision = undefined;

    const fakeFetch: FetchLike = async (url) => {
      const target = String(url);
      if (target.endsWith("/models")) {
        return jsonResponse({ error: "invalid_api_key" }, 401);
      }
      if (target.endsWith("/api/tags")) {
        return jsonResponse({ models: [{ name: "nomic-embed-text:latest" }] });
      }
      throw new Error("ECONNREFUSED C:\\Users\\alice\\rerank\\server.py");
    };

    const secretKey = "sk-very-secret-key-xyz98765";
    const report = await probeEngineDiagnostics({
      config,
      env: { TEST_CHAT_KEY: secretKey },
      fetchImpl: fakeFetch,
    });

    expect(report.ok).toBe(false);
    expect(report.roles.chat.reachable).toBe(false);
    expect(report.roles.chat.warning).toContain("鉴权失败");
    expect(report.roles.embedding.reachable).toBe(false);
    expect(report.roles.embedding.warning).toContain("bge-m3");
    expect(report.roles.rerank.reachable).toBe(false);
    expect(report.roles.rerank.warning).toContain("RRF");
    expect(report.roles.vision.configured).toBe(false);
    expect(report.roles.vision.reachable).toBe(false);
    expect(report.warnings.length).toBe(4);

    // 严禁泄露任何 apiKey 或本机用户名绝对路径
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(secretKey);
    expect(serialized).not.toContain("alice");
    expect(serialized).not.toContain("C:\\Users\\");
    expect(serialized).not.toContain("apiKey");
  });

  it("缺少密钥环境变量时立即告警且不发网络请求，sanitizeDiagnosticText 脱敏路径与令牌", async () => {
    const config = createTestConfig({ withRerank: false });
    config.llm.chat.apiKeyEnv = "MISSING_CHAT_API_KEY";
    config.llm.embedding = undefined;
    config.ocr.provider = "none";

    let fetchCalls = 0;
    const report = await probeEngineDiagnostics({
      config,
      env: {},
      fetchImpl: async () => {
        fetchCalls += 1;
        return jsonResponse({});
      },
    });

    expect(fetchCalls).toBe(0);
    expect(report.ok).toBe(false);
    expect(report.roles.chat.reachable).toBe(false);
    expect(report.roles.chat.warning).toContain("API 密钥环境变量");
    expect(report.roles.vision.configured).toBe(false);
    expect(report.roles.vision.warning).toContain("ocr.provider=none");

    const sanitized = sanitizeDiagnosticText(
      "Failed reading C:\\Users\\bob\\project\\secret.env and /Users/alice/keys with Bearer abcdef12345678 and sk-secret999999",
      ["my-custom-secret-token"],
    );
    expect(sanitized).not.toContain("bob");
    expect(sanitized).not.toContain("alice");
    expect(sanitized).not.toContain("abcdef12345678");
    expect(sanitized).not.toContain("sk-secret999999");
  });
});
