import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { appConfigSchema, resolveChatRoleConfig } from "./schema.js";
import {
  collectConfigWarnings,
  ConfigError,
  displayPath,
  loadConfig,
  resolveApiKey,
  resolveConfigPath,
} from "./load.js";

const dirs: string[] = [];

function tempProject(config?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "study-agent-config-"));
  dirs.push(dir);
  if (config !== undefined) {
    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(join(dir, "config", "config.json"), JSON.stringify(config), "utf8");
  }
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("loadConfig", () => {
  it("缺配置时给出明确提示且不含绝对路径", () => {
    const dir = tempProject();
    try {
      loadConfig({ cwd: dir });
      expect.unreachable("应当抛出 ConfigError");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const message = (error as ConfigError).message;
      expect(message).toContain("未找到配置文件");
      expect(message).toContain("config/config.example.json");
      expect(message).not.toContain(dir);
    }
  });

  it("坏 JSON 报 ConfigError", () => {
    const dir = tempProject();
    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(join(dir, "config", "config.json"), "{ nope", "utf8");
    expect(() => loadConfig({ cwd: dir })).toThrow(/不是合法 JSON/);
  });

  it("缺必填字段时列出字段路径", () => {
    const dir = tempProject({ llm: { chat: { baseUrl: "http://127.0.0.1:11434/v1" } } });
    try {
      loadConfig({ cwd: dir });
      expect.unreachable("应当抛出 ConfigError");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const issues = (error as ConfigError).issues.join("\n");
      expect(issues).toContain("llm.chat.model");
    }
  });

  it("填充默认值", () => {
    const dir = tempProject({
      llm: { chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" } },
    });
    const config = loadConfig({ cwd: dir });
    expect(config.server).toEqual({ host: "127.0.0.1", port: 3000 });
    expect(config.pi.cwd).toBe("data/pi-workspace");
    expect(config.retrieval).toMatchObject({
      topK: 6,
      rrfK: 60,
      rerankThreshold: null,
      rerankWeakTopScore: 0.05,
      autoRewrite: "cross-lingual",
    });
    expect(config.knowledge).toEqual({ summaryTree: false, summaryGroupPages: 5 });
    expect(config.ingest).toEqual({
      vision: {
        enabled: false,
        maxPagesPerDoc: 15,
        sparseMaxChars: 80,
        minImageAreaRatio: 0.12,
        garbledRatioThreshold: 0.08,
        renderScale: 1.5,
      },
      transcript: {
        llmDisambiguate: false,
        allowSmallBacktrackPages: 2,
        minAlignmentConfidence: 0.12,
      },
    });
    expect(config.ocr).toEqual({ provider: "auto" });
    expect(config.coach).toEqual({
      criticEnabled: true,
      maxRewrites: 2,
      stuckThresholdForHint: 2,
      maxHiddenReplyChars: 360,
      enableStretch: true,
    });
    expect(config.notes).toEqual({
      rootDir: "data/notes",
      snapshotsDir: "data/notes-snapshots",
      writeGuard: "confirm-diff",
      maxSnapshotsPerFile: 20,
      mounts: [],
    });
    expect(config.memory).toEqual({
      fsrsRequestRetention: 0.9,
      fsrsMaximumInterval: 365,
      dailyNewLimit: 10,
      sessionSummaryEnabled: true,
      recentWindowTurns: 6,
      summaryTriggerMessages: 4,
      profileExtractEnabled: true,
      profileMinConfidence: 0.7,
      profileAutoAcceptExplicit: false,
    });
    expect(config.procedures).toEqual({
      rootDir: "data/procedures",
      historyDir: "data/procedures-history",
      seedBuiltins: true,
      maxHistoryVersionsPerProcedure: 30,
    });
    expect(config.llm.embedding).toBeUndefined();
    expect(config.llm.vision).toBeUndefined();
  });

  it("旧 config.json（不含 llm.vision / ingest 且 ocr.provider=none）零改动正常加载（ADR-021）", () => {
    const dir = tempProject({
      llm: { chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" } },
      ocr: { provider: "none" },
    });
    const config = loadConfig({ cwd: dir });
    expect(config.ocr.provider).toBe("none");
    expect(config.llm.vision).toBeUndefined();
    expect(config.ingest.vision.enabled).toBe(false);
    expect(config.ingest.transcript.llmDisambiguate).toBe(false);
  });

  it("llm.vision 缺省 detail/thinking 为 auto，且支持智谱 detail=none / thinking=off / maxTokens=4096", () => {
    const defaultVision = appConfigSchema.parse({
      llm: {
        chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" },
        vision: {
          baseUrl: "https://api.example.com/v1",
          model: "qwen-vl-max",
        },
      },
    });
    expect(defaultVision.llm.vision?.detail).toBe("auto");
    expect(defaultVision.llm.vision?.thinking).toBe("auto");

    const zhipuVision = appConfigSchema.parse({
      llm: {
        chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" },
        vision: {
          protocol: "openai",
          baseUrl: "https://open.bigmodel.cn/api/paas/v4",
          apiKeyEnv: "ZHIPU_API_KEY",
          model: "glm-4.6v-flash",
          maxTokens: 4096,
          detail: "none",
          thinking: "off",
        },
      },
      ocr: { provider: "auto" },
    });
    expect(zhipuVision.llm.vision).toMatchObject({
      protocol: "openai",
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      apiKeyEnv: "ZHIPU_API_KEY",
      model: "glm-4.6v-flash",
      maxTokens: 4096,
      detail: "none",
      thinking: "off",
    });
    expect(zhipuVision.ocr.provider).toBe("auto");
  });

  it("config/config.example.json 本身合法", () => {
    const config = appConfigSchema.parse(
      JSON.parse(loadExampleConfigText()),
    );
    expect(config.llm.chat.protocol).toBe("openai");
    expect(config.llm.chat.thinking).toBe("auto");
    expect(resolveChatRoleConfig(config.llm, "fast").thinking).toBe("off");
    expect(resolveChatRoleConfig(config.llm, "smart").thinking).toBe("high");
    expect(config.llm.embedding?.protocol).toBe("ollama");
    expect(config.llm.rerank?.protocol).toBe("bge-cross-encoder");
    expect(config.llm.vision?.protocol).toBe("openai");
    expect(config.ingest.vision.enabled).toBe(false);
    expect(config.coach).toEqual({
      criticEnabled: true,
      maxRewrites: 2,
      stuckThresholdForHint: 2,
      maxHiddenReplyChars: 360,
      enableStretch: true,
    });
    expect(config.notes).toEqual({
      rootDir: "data/notes",
      snapshotsDir: "data/notes-snapshots",
      writeGuard: "confirm-diff",
      maxSnapshotsPerFile: 20,
      mounts: [],
    });
    expect(config.memory).toEqual({
      fsrsRequestRetention: 0.9,
      fsrsMaximumInterval: 365,
      dailyNewLimit: 10,
      sessionSummaryEnabled: true,
      recentWindowTurns: 6,
      summaryTriggerMessages: 4,
      profileExtractEnabled: true,
      profileMinConfidence: 0.7,
      profileAutoAcceptExplicit: false,
    });
    expect(config.procedures).toEqual({
      rootDir: "data/procedures",
      historyDir: "data/procedures-history",
      seedBuiltins: true,
      maxHistoryVersionsPerProcedure: 30,
    });
    expect(config.ocr.provider).toBe("auto");
    expect(config.retrieval.autoRewrite).toBe("cross-lingual");
    expect(config.retrieval.rerankWeakTopScore).toBe(0.05);
  });

  it("P1.5 Stage 1 校验 retrieval.autoRewrite 与 rerankWeakTopScore 默认值及显式 null 兼容（ADR-024）", () => {
    const defaults = appConfigSchema.parse({
      llm: { chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" } },
    });
    expect(defaults.retrieval.autoRewrite).toBe("cross-lingual");
    expect(defaults.retrieval.rerankWeakTopScore).toBe(0.05);

    const disabled = appConfigSchema.parse({
      llm: { chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" } },
      retrieval: { autoRewrite: "off", rerankWeakTopScore: null },
    });
    expect(disabled.retrieval.autoRewrite).toBe("off");
    expect(disabled.retrieval.rerankWeakTopScore).toBeNull();

    const invalid = appConfigSchema.safeParse({
      llm: { chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" } },
      retrieval: { autoRewrite: "invalid-mode" },
    });
    expect(invalid.success).toBe(false);
  });

  it("P1-3 校验 coach 与 notes 配置：向后兼容旧配置，拒绝保留名 default、非法字符与重复 mount id", () => {
    const legacyDir = tempProject({
      llm: { chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" } },
    });
    const legacy = loadConfig({ cwd: legacyDir });
    expect(legacy.coach.criticEnabled).toBe(true);
    expect(legacy.notes.writeGuard).toBe("confirm-diff");
    expect(legacy.notes.mounts).toEqual([]);

    // 合法外部挂载点
    const valid = appConfigSchema.parse({
      llm: { chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" } },
      notes: {
        writeGuard: "auto-snapshot",
        mounts: [
          { id: "obsidian_2026", label: "课程笔记", path: "data/external-obsidian", readOnly: true },
          { id: "algo-notes", label: "算法笔记", path: "data/external-algo" },
        ],
      },
    });
    expect(valid.notes.writeGuard).toBe("auto-snapshot");
    expect(valid.notes.mounts).toEqual([
      { id: "obsidian_2026", label: "课程笔记", path: "data/external-obsidian", readOnly: true },
      { id: "algo-notes", label: "算法笔记", path: "data/external-algo", readOnly: false },
    ]);

    // 保留名 "default" 被拒绝
    const reservedResult = appConfigSchema.safeParse({
      llm: { chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" } },
      notes: {
        mounts: [{ id: "default", label: "冲突", path: "data/other" }],
      },
    });
    expect(reservedResult.success).toBe(false);

    // 含大写或空格的非法 mount id 被拒绝
    const invalidIdResult = appConfigSchema.safeParse({
      llm: { chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" } },
      notes: {
        mounts: [{ id: "My Notes", label: "非法", path: "data/other" }],
      },
    });
    expect(invalidIdResult.success).toBe(false);

    // 重复 mount id 被拒绝
    const duplicateResult = appConfigSchema.safeParse({
      llm: { chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" } },
      notes: {
        mounts: [
          { id: "obsidian", label: "笔记 A", path: "data/a" },
          { id: "obsidian", label: "笔记 B", path: "data/b" },
        ],
      },
    });
    expect(duplicateResult.success).toBe(false);
    if (!duplicateResult.success) {
      expect(duplicateResult.error.issues.some((issue) => issue.path.join(".") === "notes.mounts.1.id")).toBe(
        true,
      );
    }
  });

  it("P1-4 校验 memory 配置：旧 config.json 零改动兼容，并拦截非法 FSRS / 滑动窗口阈值", () => {
    const legacyDir = tempProject({
      llm: { chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" } },
    });
    const legacy = loadConfig({ cwd: legacyDir });
    expect(legacy.memory).toEqual({
      fsrsRequestRetention: 0.9,
      fsrsMaximumInterval: 365,
      dailyNewLimit: 10,
      sessionSummaryEnabled: true,
      recentWindowTurns: 6,
      summaryTriggerMessages: 4,
      profileExtractEnabled: true,
      profileMinConfidence: 0.7,
      profileAutoAcceptExplicit: false,
    });

    const custom = appConfigSchema.parse({
      llm: { chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" } },
      memory: {
        fsrsRequestRetention: 0.85,
        fsrsMaximumInterval: 180,
        dailyNewLimit: 15,
        sessionSummaryEnabled: false,
        recentWindowTurns: 8,
        summaryTriggerMessages: 6,
      },
    });
    expect(custom.memory).toEqual({
      fsrsRequestRetention: 0.85,
      fsrsMaximumInterval: 180,
      dailyNewLimit: 15,
      sessionSummaryEnabled: false,
      recentWindowTurns: 8,
      summaryTriggerMessages: 6,
      profileExtractEnabled: true,
      profileMinConfidence: 0.7,
      profileAutoAcceptExplicit: false,
    });

    expect(
      appConfigSchema.safeParse({
        llm: { chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" } },
        memory: { fsrsRequestRetention: 1.05 },
      }).success,
    ).toBe(false);
    expect(
      appConfigSchema.safeParse({
        llm: { chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" } },
        memory: { recentWindowTurns: 0 },
      }).success,
    ).toBe(false);
    expect(
      appConfigSchema.safeParse({
        llm: { chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" } },
        memory: { summaryTriggerMessages: 1 },
      }).success,
    ).toBe(false);
  });

  it("旧 config.json（不含 thinking / fastChat / smartChat）零修改加载，且 fast 默认 thinking=off（ADR-023）", () => {
    const dir = tempProject({
      llm: {
        chat: {
          baseUrl: "https://api.deepseek.com/v1",
          apiKeyEnv: "DEEPSEEK_API_KEY",
          model: "deepseek-flash",
          timeoutMs: 90_000,
          temperature: 0.2,
          maxTokens: 8192,
        },
      },
    });
    const config = loadConfig({ cwd: dir });
    expect(config.llm.chat.thinking).toBe("auto");
    expect(config.llm.fastChat).toBeUndefined();
    expect(config.llm.smartChat).toBeUndefined();

    const fast = resolveChatRoleConfig(config.llm, "fast");
    expect(fast).toMatchObject({
      baseUrl: "https://api.deepseek.com/v1",
      apiKeyEnv: "DEEPSEEK_API_KEY",
      model: "deepseek-flash",
      timeoutMs: 90_000,
      temperature: 0.2,
      maxTokens: 8192,
      thinking: "off",
    });

    const smart = resolveChatRoleConfig(config.llm, "smart");
    expect(smart).toMatchObject({
      baseUrl: "https://api.deepseek.com/v1",
      apiKeyEnv: "DEEPSEEK_API_KEY",
      model: "deepseek-flash",
      timeoutMs: 90_000,
      thinking: "auto",
    });
  });

  it("fastChat / smartChat 支持部分字段覆盖并继承 chat 未覆盖字段（ADR-023）", () => {
    const config = appConfigSchema.parse({
      llm: {
        chat: {
          baseUrl: "https://api.deepseek.com/v1",
          apiKeyEnv: "DEEPSEEK_API_KEY",
          model: "deepseek-flash",
          timeoutMs: 90_000,
          temperature: 0.3,
          thinking: "low",
        },
        fastChat: {
          model: "deepseek-chat",
        },
        smartChat: {
          model: "deepseek-v4-pro",
          thinking: "high",
          maxTokens: 16_384,
        },
      },
    });

    const fast = resolveChatRoleConfig(config.llm, "fast");
    expect(fast.model).toBe("deepseek-chat");
    expect(fast.baseUrl).toBe("https://api.deepseek.com/v1");
    expect(fast.timeoutMs).toBe(90_000);
    expect(fast.temperature).toBe(0.3);
    // fastChat 未显式指定 thinking 时默认取 "off"，而不是沿用 chat.thinking="low"
    expect(fast.thinking).toBe("off");

    const smart = resolveChatRoleConfig(config.llm, "smart");
    expect(smart.model).toBe("deepseek-v4-pro");
    expect(smart.timeoutMs).toBe(90_000);
    expect(smart.maxTokens).toBe(16_384);
    expect(smart.thinking).toBe("high");

    // smartChat 未显式指定 thinking 时继承 chat.thinking
    const inheritSmart = appConfigSchema.parse({
      llm: {
        chat: {
          baseUrl: "https://api.deepseek.com/v1",
          model: "deepseek-flash",
          thinking: "low",
        },
        smartChat: {
          maxTokens: 12_000,
        },
      },
    });
    expect(resolveChatRoleConfig(inheritSmart.llm, "smart").thinking).toBe("low");
  });

  it("拒绝 fastChat / smartChat / vision 里的内联 apiKey", () => {
    const dir = tempProject({
      llm: {
        chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" },
        fastChat: { apiKey: "sk-inline-fast" },
      },
    });
    expect(() => loadConfig({ cwd: dir })).toThrow(/llm\.fastChat\.apiKey/);

    const visionDir = tempProject({
      llm: {
        chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" },
        vision: {
          baseUrl: "https://api.example.com/v1",
          model: "qwen-vl-max",
          apiKey: "sk-inline-vision",
        },
      },
    });
    expect(() => loadConfig({ cwd: visionDir })).toThrow(/llm\.vision\.apiKey/);
  });

  it("拒绝配置文件里的内联 apiKey（I-08 / D-3 启动断言）", () => {
    const dir = tempProject({
      llm: {
        chat: {
          baseUrl: "http://127.0.0.1:11434/v1",
          model: "test",
          apiKey: "sk-should-not-be-here",
        },
      },
    });
    try {
      loadConfig({ cwd: dir });
      expect.unreachable("应当抛出 ConfigError");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const message = (error as ConfigError).message;
      expect(message).toContain("内联 apiKey");
      expect(message).toContain("llm.chat.apiKey");
      // 密钥值绝不能出现在错误信息里。
      expect(message).not.toContain("sk-should-not-be-here");
    }
  });

  it("apiKeyEnv 只是变量名，不算内联密钥", () => {
    const dir = tempProject({
      llm: {
        chat: {
          baseUrl: "http://127.0.0.1:11434/v1",
          model: "test",
          apiKeyEnv: "DEEPSEEK_API_KEY",
        },
      },
    });
    const config = loadConfig({ cwd: dir });
    expect(config.llm.chat.apiKeyEnv).toBe("DEEPSEEK_API_KEY");
  });
});

function loadExampleConfigText(): string {
  // 从仓库根读取示例配置，保证示例与 schema 同步。
  const path = resolve(process.cwd(), "config", "config.example.json");
  return readFileSync(path, "utf8");
}

describe("resolveApiKey", () => {
  it("缺环境变量时报明确的角色与变量名", () => {
    expect(() =>
      resolveApiKey("chat", { apiKeyEnv: "DEEPSEEK_API_KEY" }, {}),
    ).toThrow(/chat provider 需要环境变量 DEEPSEEK_API_KEY/);
  });

  it("有环境变量时返回值", () => {
    expect(resolveApiKey("chat", { apiKeyEnv: "K" }, { K: "sk-1" })).toBe("sk-1");
  });

  it("未配置 apiKeyEnv 时返回 undefined", () => {
    expect(resolveApiKey("embedding", {}, {})).toBeUndefined();
  });
});

describe("collectConfigWarnings", () => {
  it("缺 embedding/rerank 时提示降级", () => {
    const config = appConfigSchema.parse({
      llm: { chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" } },
    });
    const warnings = collectConfigWarnings(config, {});
    expect(warnings.join("\n")).toContain("BM25-only");
    expect(warnings.join("\n")).toContain("RRF");
  });

  it("缺 key 时警告但不抛错", () => {
    const config = appConfigSchema.parse({
      llm: {
        chat: {
          baseUrl: "http://127.0.0.1:11434/v1",
          apiKeyEnv: "MISSING_KEY",
          model: "test",
        },
      },
    });
    const warnings = collectConfigWarnings(config, {});
    expect(warnings.join("\n")).toContain("MISSING_KEY");
  });

  it("ContextBuilder 输入上限 + maxTokens 超出 contextWindow 时告警（ADR-016）", () => {
    const tooSmall = appConfigSchema.parse({
      llm: {
        chat: {
          baseUrl: "http://127.0.0.1:11434/v1",
          model: "test",
          maxTokens: 8_192,
          contextWindow: 20_000,
        },
      },
    });
    expect(collectConfigWarnings(tooSmall, {}).join("\n")).toContain("contextWindow");

    const enough = appConfigSchema.parse({
      llm: {
        chat: {
          baseUrl: "http://127.0.0.1:11434/v1",
          model: "test",
          maxTokens: 8_192,
          contextWindow: 64_000,
        },
      },
    });
    expect(collectConfigWarnings(enough, {}).join("\n")).not.toContain("contextWindow");
  });

  it("vision 缺环境变量或 ocr.provider=vision 缺 llm.vision 时告警但不抛错（ADR-021）", () => {
    const missingVisionEnv = appConfigSchema.parse({
      llm: {
        chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" },
        vision: {
          baseUrl: "https://api.example.com/v1",
          apiKeyEnv: "VISION_API_KEY",
          model: "qwen-vl-max",
        },
      },
    });
    expect(collectConfigWarnings(missingVisionEnv, {}).join("\n")).toContain("VISION_API_KEY");
    expect(
      collectConfigWarnings(missingVisionEnv, { VISION_API_KEY: "sk-v" }).join("\n"),
    ).not.toContain("VISION_API_KEY");

    const ocrWithoutVision = appConfigSchema.parse({
      llm: { chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" } },
      ocr: { provider: "vision" },
    });
    expect(collectConfigWarnings(ocrWithoutVision, {}).join("\n")).toContain("ocr.provider 设为 vision");

    const ingestVisionWithoutModel = appConfigSchema.parse({
      llm: { chat: { baseUrl: "http://127.0.0.1:11434/v1", model: "test" } },
      ingest: { vision: { enabled: true } },
    });
    expect(collectConfigWarnings(ingestVisionWithoutModel, {}).join("\n")).toContain(
      "ingest.vision.enabled",
    );
  });
});

describe("path helpers", () => {
  it("displayPath 不泄露用户主目录", () => {
    const cwd = join(tmpdir(), "proj");
    expect(displayPath(join(cwd, "config", "config.json"), cwd)).toBe("config/config.json");
    expect(displayPath("D:/elsewhere/app.db", cwd)).toBe("app.db");
  });

  it("resolveConfigPath 默认 config/config.json", () => {
    const cwd = join(tmpdir(), "proj");
    expect(resolveConfigPath({ cwd })).toBe(join(cwd, "config", "config.json"));
  });

  it("从子目录向上找到仓库根的 config/config.json", () => {
    const root = tempProject({});
    const nested = join(root, "apps", "server");
    mkdirSync(nested, { recursive: true });
    expect(resolveConfigPath({ cwd: nested })).toBe(join(root, "config", "config.json"));
  });
});
