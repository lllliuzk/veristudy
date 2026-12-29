import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  assertNoSecretFiles,
  findSecretFiles,
  PiWorkspaceError,
  resolvePiWorkspace,
} from "./workspace.js";

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "study-agent-workspace-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("resolvePiWorkspace", () => {
  it("默认的相对路径解析到仓库工作目录下的子目录", () => {
    const root = join(tmpdir(), "repo");
    expect(resolvePiWorkspace("data/pi-workspace", { root, home: join(tmpdir(), "home") })).toBe(
      resolve(root, "data", "pi-workspace"),
    );
  });

  it("拒绝 .. / 仓库根 / 用户主目录 / 盘符根", () => {
    const root = join(tmpdir(), "repo");
    const home = join(tmpdir(), "home");
    expect(() => resolvePiWorkspace("../escape", { root, home })).toThrow(/\.\./);
    expect(() => resolvePiWorkspace(".", { root, home })).toThrow(PiWorkspaceError);
    expect(() => resolvePiWorkspace(home, { root, home })).toThrow(/用户主目录/);
    expect(() => resolvePiWorkspace(resolve(root, ".."), { root, home })).toThrow(
      /上级目录/,
    );
    expect(() => resolvePiWorkspace("   ", { root, home })).toThrow(PiWorkspaceError);
  });

  it("接受仓库外的绝对工作目录（测试 / 评测临时目录）", async () => {
    const dir = await tempDir();
    const root = join(tmpdir(), "repo");
    expect(resolvePiWorkspace(dir, { root, home: join(tmpdir(), "home") })).toBe(
      resolve(dir),
    );
  });
});

describe("findSecretFiles / assertNoSecretFiles", () => {
  it("找出 .env / auth.json / 私钥等明显密钥文件", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, ".env"), "DEEPSEEK_API_KEY=sk-1", "utf8");
    await mkdir(join(dir, "agent"), { recursive: true });
    await writeFile(join(dir, "agent", "auth.json"), "{}", "utf8");
    await writeFile(join(dir, "id_rsa"), "key", "utf8");
    await writeFile(join(dir, "notes.md"), "普通产物", "utf8");
    await mkdir(join(dir, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(dir, "node_modules", "pkg", ".env"), "x", "utf8");

    const files = await findSecretFiles(dir);
    expect(files.sort()).toEqual([".env", join("agent", "auth.json"), "id_rsa"].sort());
    expect(files.join("\n")).not.toContain(dir);

    await expect(assertNoSecretFiles(dir)).rejects.toThrow(/疑似密钥文件/);
  });

  it("目录不存在或没有密钥文件时通过", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "summary.md"), "# 总结", "utf8");
    await expect(assertNoSecretFiles(dir)).resolves.toBeUndefined();
    await expect(assertNoSecretFiles(join(dir, "missing"))).resolves.toBeUndefined();
  });
});
