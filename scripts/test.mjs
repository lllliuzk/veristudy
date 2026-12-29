#!/usr/bin/env node
/**
 * 统一测试启动器：自动从 config/dev.local.json 切换 Node 24 后运行 Vitest。
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { createChildEnv, ensureNode24, repoRoot } from "./lib/bootstrap.mjs";

const rawArgs = process.argv.slice(2);
ensureNode24(import.meta.url, rawArgs);

const vitestCli = join(repoRoot, "node_modules", "vitest", "vitest.mjs");
const result = spawnSync(process.execPath, [vitestCli, "run", ...rawArgs], {
  cwd: repoRoot,
  env: createChildEnv(),
  stdio: "inherit",
});
process.exit(result.signal ? 1 : (result.status ?? 1));
