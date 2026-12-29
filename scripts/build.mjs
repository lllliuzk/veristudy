#!/usr/bin/env node
/**
 * 统一生产构建启动器：自动切换 Node 24 后依次构建 shared → server → web。
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { createChildEnv, ensureNode24, repoRoot } from "./lib/bootstrap.mjs";

ensureNode24(import.meta.url, process.argv.slice(2));
const childEnv = createChildEnv();
const tscCli = join(repoRoot, "node_modules", "typescript", "bin", "tsc");
const viteCli = join(repoRoot, "node_modules", "vite", "bin", "vite.js");

const steps = [
  {
    cwd: repoRoot,
    args: [tscCli, "-p", join(repoRoot, "packages", "shared", "tsconfig.build.json")],
  },
  {
    cwd: repoRoot,
    args: [tscCli, "-p", join(repoRoot, "apps", "server", "tsconfig.build.json")],
  },
  {
    cwd: join(repoRoot, "apps", "web"),
    args: [tscCli, "-p", join(repoRoot, "apps", "web", "tsconfig.json")],
  },
  {
    cwd: join(repoRoot, "apps", "web"),
    args: [viteCli, "build"],
  },
];

for (const step of steps) {
  const result = spawnSync(process.execPath, step.args, {
    cwd: step.cwd,
    env: childEnv,
    stdio: "inherit",
  });
  if (result.status !== 0) {
    process.exit(result.signal ? 1 : (result.status ?? 1));
  }
}
