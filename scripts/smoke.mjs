#!/usr/bin/env node
/**
 * P0-25 冒烟启动器：
 * 自动切换 Node 24 → 构建 @study-agent/shared → 执行 apps/server/src/smoke/cli.ts。
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import {
  buildSharedWorkspace,
  createChildEnv,
  ensureNode24,
  repoRoot,
} from "./lib/bootstrap.mjs";

ensureNode24(import.meta.url, process.argv.slice(2));
const childEnv = createChildEnv();
buildSharedWorkspace(childEnv);

const smoke = spawnSync(
  process.execPath,
  ["--import", "tsx", join(repoRoot, "apps", "server", "src", "smoke", "cli.ts")],
  { cwd: repoRoot, env: childEnv, stdio: "inherit" },
);
process.exit(smoke.status ?? 1);
