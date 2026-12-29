#!/usr/bin/env node
/**
 * 本地开发启动器：
 * 1. 从仓库根目录的 .env 加载本地密钥；
 * 2. 若当前 Node < 24 且 config/dev.local.json 配置了 nodeDir，自动切换至 Node 24；
 * 3. 检查并在需要时拉起本地 rerank 服务；
 * 4. 启动 server + web（dev:core）。
 */
import { spawn } from "node:child_process";

import {
  createChildEnv,
  ensureNode24,
  ensureRerank,
  loadEnvFile,
  out,
  readLocalConfig,
  repoRoot,
  stopProcessTree,
  warn,
} from "./lib/bootstrap.mjs";

const noRerank = process.argv.includes("--no-rerank");

async function main() {
  const local = readLocalConfig();
  loadEnvFile();
  ensureNode24(import.meta.url, process.argv.slice(2), {
    require24: true,
    announceSwitch: true,
    localConfig: local,
  });

  if (!process.env.DEEPSEEK_API_KEY) {
    warn("未找到 DEEPSEEK_API_KEY：课程上传 / 检索可用，但聊天回答会失败。请在 .env 中配置。");
  }

  const rerank = noRerank ? null : await ensureRerank(local.rerank);
  const childEnv = createChildEnv();

  out(`启动开发服务器（Node ${process.versions.node}）：http://127.0.0.1:5173`);
  const dev =
    process.platform === "win32"
      ? spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", "npm run dev:core"], {
          cwd: repoRoot,
          env: childEnv,
          stdio: "inherit",
          windowsHide: true,
        })
      : spawn("npm", ["run", "dev:core"], {
          cwd: repoRoot,
          env: childEnv,
          stdio: "inherit",
        });

  let stopping = false;
  const stop = (code) => {
    if (stopping) return;
    stopping = true;
    if (rerank) stopProcessTree(rerank);
    process.exit(code);
  };

  dev.once("error", (error) => {
    warn(`无法启动 dev:core：${error.message}`);
    stop(1);
  });
  dev.once("exit", (code, signal) => {
    stop(signal ? 0 : (code ?? 0));
  });
  process.once("SIGINT", () => {
    stopProcessTree(dev);
    stop(0);
  });
  process.once("SIGTERM", () => {
    stopProcessTree(dev);
    stop(0);
  });
}

await main();
