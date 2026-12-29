#!/usr/bin/env node
/**
 * 统一评测启动器（Stage 1.1 / ADR-005）。
 */
import { spawn } from "node:child_process";
import { join } from "node:path";

import {
  buildSharedWorkspace,
  createChildEnv,
  ensureNode24,
  ensureRerank,
  loadEnvFile,
  readLocalConfig,
  repoRoot,
  stopProcessTree,
  warn,
} from "./lib/bootstrap.mjs";

const rawArgs = process.argv.slice(2);

function hasFlagOrOption(args, name) {
  const prefix = `--${name}=`;
  return args.some((arg) => arg === `--${name}` || arg.startsWith(prefix));
}

function getOptionValue(args, name) {
  const prefix = `--${name}=`;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
    if (arg === `--${name}` && index + 1 < args.length && !args[index + 1].startsWith("--")) {
      return args[index + 1];
    }
  }
  return undefined;
}

function shouldEnsureRerank(args) {
  if (args.includes("--no-rerank")) return false;
  const usesRealEnv =
    hasFlagOrOption(args, "db") || getOptionValue(args, "provider") === "config";
  if (!usesRealEnv) return false;
  if (args.includes("--rerank")) return true;
  const retrieval = getOptionValue(args, "retrieval");
  if (retrieval === "all") return true;
  if (hasFlagOrOption(args, "db") && retrieval === undefined) return true;
  return false;
}

async function main() {
  const local = readLocalConfig();
  loadEnvFile();
  ensureNode24(import.meta.url, rawArgs, { localConfig: local });

  const childEnv = createChildEnv();
  buildSharedWorkspace(childEnv);

  const rerankChild = shouldEnsureRerank(rawArgs)
    ? await ensureRerank(local.rerank, { fallbackHint: "重排将自动降级。" })
    : null;

  let stopping = false;
  const cleanupAndExit = (code) => {
    if (stopping) return;
    stopping = true;
    if (rerankChild) stopProcessTree(rerankChild);
    process.exit(code);
  };

  const evalChild = spawn(
    process.execPath,
    ["--import", "tsx", join(repoRoot, "apps", "server", "src", "eval", "cli.ts"), ...rawArgs],
    {
      cwd: repoRoot,
      env: childEnv,
      stdio: "inherit",
    },
  );

  evalChild.once("error", (error) => {
    warn(`启动评测失败：${error.message}`);
    cleanupAndExit(1);
  });
  evalChild.once("exit", (code, signal) => {
    cleanupAndExit(signal ? 1 : (code ?? 0));
  });
  process.once("SIGINT", () => {
    stopProcessTree(evalChild);
    cleanupAndExit(130);
  });
  process.once("SIGTERM", () => {
    stopProcessTree(evalChild);
    cleanupAndExit(143);
  });
}

await main();
