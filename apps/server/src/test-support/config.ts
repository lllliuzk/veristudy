import { appConfigSchema, type AppConfig } from "../config/schema.js";

/**
 * 测试用配置：不读磁盘、不触网，只验证行为。
 * （apiKeyEnv 指向的变量在测试里显式注入，见 resolveApiKey 的 env 参数。）
 */
export function createTestConfig(overrides: {
  host?: string;
  port?: number;
  withEmbedding?: boolean;
  withRerank?: boolean;
  dataDir?: string;
} = {}): AppConfig {
  const dataDir = overrides.dataDir ?? "data";
  const base = {
    server: { host: overrides.host ?? "127.0.0.1", port: overrides.port ?? 3000 },
    paths: { dataDir, coursesDir: `${dataDir}/courses` },
    pi: { cwd: `${dataDir}/pi-workspace`, sessionDir: `${dataDir}/sessions` },
    notes: {
      rootDir: `${dataDir}/notes`,
      snapshotsDir: `${dataDir}/notes-snapshots`,
      writeGuard: "confirm-diff" as const,
      maxSnapshotsPerFile: 20,
      mounts: [],
    },
    procedures: {
      rootDir: `${dataDir}/procedures`,
      historyDir: `${dataDir}/procedures-history`,
      seedBuiltins: true,
      maxHistoryVersionsPerProcedure: 30,
    },
    llm: {
      chat: {
        protocol: "openai" as const,
        baseUrl: "http://127.0.0.1:11434/v1",
        apiKeyEnv: "TEST_CHAT_KEY",
        model: "test-chat",
        timeoutMs: 5_000,
      },
      ...(overrides.withEmbedding === false
        ? {}
        : {
            embedding: {
              protocol: "openai" as const,
              baseUrl: "http://127.0.0.1:11434/v1",
              apiKeyEnv: "TEST_EMBEDDING_KEY",
              model: "test-embedding",
              dim: 8,
              batchSize: 4,
              timeoutMs: 5_000,
            },
          }),
      ...(overrides.withRerank === false
        ? {}
        : {
            rerank: {
              protocol: "bge-cross-encoder" as const,
              baseUrl: "http://127.0.0.1:8000",
              model: "test-rerank",
              timeoutMs: 5_000,
            },
          }),
    },
    retrieval: {
      topK: 6,
      bm25Candidates: 30,
      vectorCandidates: 30,
      rrfK: 60,
      rerankThreshold: null,
      rerankRelativeMargin: 0,
      parentChild: false,
    },
    ocr: { provider: "none" as const },
  };
  return appConfigSchema.parse(base);
}
