import { buildApp } from "./app.js";
import { collectConfigWarnings, ConfigError, loadConfig } from "./config/load.js";

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`配置错误：${error.message}\n`);
      for (const issue of error.issues) process.stderr.write(`  - ${issue}\n`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  const app = buildApp({ config, logger: true, warmupPi: true });
  for (const warning of collectConfigWarnings(config)) {
    app.log.warn(warning);
  }

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, "收到退出信号，关闭服务");
    try {
      await app.close();
    } catch (error) {
      app.log.error({ err: error }, "关闭失败");
    }
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  try {
    await app.listen({ host: config.server.host, port: config.server.port });
  } catch (error) {
    app.log.error({ err: error }, "启动失败");
    process.exitCode = 1;
  }
}

void main();
