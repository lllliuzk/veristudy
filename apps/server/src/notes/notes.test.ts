import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createCourse,
  getDocument,
  getNoteProposal,
  listDocumentsByCourse,
  VectorIndex,
} from "../db/index.js";
import type { IngestQueue } from "../ingest/queue.js";
import { IngestService } from "../ingest/service.js";
import { LibraryService } from "../library/service.js";
import { createMockClients } from "../llm/factory.js";
import { PiWorkspaceError } from "../pi/workspace.js";
import { createTestConfig } from "../test-support/config.js";
import { closeAllTempDatabases, createTempDatabase } from "../test-support/database.js";
import { NotesService, sha256Text } from "./service.js";
import {
  locateManagedPath,
  normalizeRelativeNotePath,
  resolveNoteMounts,
  resolveNotePath,
  validateNoteWorkspaceStartup,
} from "./workspace.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  closeAllTempDatabases();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function setupNotesEnv(options?: {
  readOnlyExternal?: boolean;
  maxSnapshotsPerFile?: number;
}) {
  const { db } = createTempDatabase();
  const baseDir = await makeTempDir("study-notes-");
  const dataDir = join(baseDir, "data");
  const extDir = join(baseDir, "external-obsidian");
  await mkdir(extDir, { recursive: true });

  const config = createTestConfig({ dataDir, withRerank: false });
  config.notes.maxSnapshotsPerFile = options?.maxSnapshotsPerFile ?? 20;
  config.notes.mounts = [
    {
      id: "obsidian",
      label: "个人笔记库",
      path: extDir,
      readOnly: options?.readOnlyExternal ?? false,
    },
  ];

  const clients = createMockClients({ embeddingDim: 8 });
  const vectorIndex = new VectorIndex(db);
  const ingest = new IngestService({
    db,
    config,
    embedding: clients.embedding,
    vectorIndex,
  });
  const queue = {
    enqueued: [] as string[],
    enqueue(documentId: string) {
      this.enqueued.push(documentId);
    },
  };
  const library = new LibraryService({
    db,
    config,
    queue: queue as unknown as IngestQueue,
    ingest,
    vectorIndex,
  });
  const notes = new NotesService({ db, config, library, queue });
  await notes.validateStartup();
  return { db, config, baseDir, dataDir, extDir, ingest, queue, library, notes };
}

describe("notes/workspace 路径边界与符号链接防逃逸（ADR-019 二期）", () => {
  it("拒绝 ..、绝对路径、隐藏目录、node_modules、密钥文件与非白名单后缀", () => {
    expect(normalizeRelativeNotePath("mysql/mvcc.md")).toBe("mysql/mvcc.md");
    expect(normalizeRelativeNotePath("os\\fs.markdown")).toBe("os/fs.markdown");
    expect(normalizeRelativeNotePath("todo.txt")).toBe("todo.txt");

    for (const bad of [
      "",
      "../escape.md",
      "mysql/../../escape.md",
      "/etc/passwd.md",
      "C:\\Windows\\note.md",
      ".git/config.md",
      ".hidden/note.md",
      "node_modules/pkg/readme.md",
      ".env",
      "auth.json",
      "id_rsa.txt",
      "script.js",
      "binary.exe",
    ]) {
      expect(() => normalizeRelativeNotePath(bad), `应当拒绝 ${bad}`).toThrow();
    }
  });

  it("启动期扫描外部挂载点内明显密钥文件并拒绝启动", async () => {
    const baseDir = await makeTempDir("study-notes-secret-");
    const extDir = join(baseDir, "ext");
    await mkdir(extDir, { recursive: true });
    await writeFile(join(extDir, ".env.local"), "SECRET=1", "utf8");

    const config = createTestConfig({ dataDir: join(baseDir, "data") });
    config.notes.mounts = [{ id: "ext", label: "外部", path: extDir, readOnly: false }];

    await expect(validateNoteWorkspaceStartup(config.notes)).rejects.toThrow(PiWorkspaceError);
  });

  it("拒绝符号链接逃逸到挂载目录之外", async () => {
    const baseDir = await makeTempDir("study-notes-symlink-");
    const notesDir = join(baseDir, "notes");
    const outsideDir = join(baseDir, "outside");
    await mkdir(notesDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    const secretOutside = join(outsideDir, "outside.md");
    await writeFile(secretOutside, "# 外部敏感笔记", "utf8");

    const config = createTestConfig({ dataDir: join(baseDir, "data") });
    config.notes.rootDir = notesDir;
    const mounts = resolveNoteMounts(config.notes);

    // 创建指向外部目录的目录软链（Windows junction 无需管理员权限）
    const linkDir = join(notesDir, "linked");
    await symlink(outsideDir, linkDir, process.platform === "win32" ? "junction" : "dir");

    await expect(resolveNotePath(mounts, "default", "linked/outside.md")).rejects.toThrow(
      /符号链接越界/,
    );
    await expect(
      locateManagedPath(mounts, join(linkDir, "outside.md"), notesDir),
    ).rejects.toThrow(/符号链接越界/);
  });
});

describe("NotesService CRUD、快照回滚、Diff 提案与幂等同步（ADR-019 二期）", () => {
  it("listMounts 不泄露本机绝对路径；读写/树/只读挂载与 baseHash 并发冲突保护", async () => {
    const { notes, extDir, baseDir } = await setupNotesEnv({ readOnlyExternal: true });
    const mounts = notes.listMounts();
    expect(mounts).toEqual([
      { id: "default", label: "默认笔记", readOnly: false },
      { id: "obsidian", label: "个人笔记库", readOnly: true },
    ]);
    expect(JSON.stringify(mounts)).not.toContain(baseDir);
    expect(JSON.stringify(mounts)).not.toContain(extDir);

    await writeFile(join(extDir, "redis.md"), "# Redis\nAOF 与 RDB", "utf8");
    const extTree = await notes.listTree("obsidian");
    expect(extTree.map((n) => n.relativePath)).toEqual(["redis.md"]);

    const extFile = await notes.readNote("obsidian", "redis.md");
    expect(extFile.readOnly).toBe(true);
    expect(extFile.content).toContain("AOF 与 RDB");

    // 只读挂载禁止写入与创建提案
    await expect(
      notes.saveNote({ mountId: "obsidian", relativePath: "redis.md", content: "篡改" }),
    ).rejects.toThrow(/只读/);
    await expect(
      notes.createProposal({ mountId: "obsidian", relativePath: "redis.md", proposedContent: "篡改" }),
    ).rejects.toThrow(/只读/);

    // 默认挂载新建、保存、乐观锁冲突
    const created = await notes.saveNote({
      mountId: "default",
      relativePath: "mysql/mvcc.md",
      content: "# MVCC\n版本 1",
    });
    expect(created.snapshotId).toBeNull();
    expect(created.contentHash).toBe(sha256Text("# MVCC\n版本 1"));

    await expect(
      notes.saveNote({
        mountId: "default",
        relativePath: "mysql/mvcc.md",
        content: "# MVCC\n版本 2",
        baseHash: "wrong_hash",
      }),
    ).rejects.toThrow(/已被其他修改更新/);

    const updated = await notes.saveNote({
      mountId: "default",
      relativePath: "mysql/mvcc.md",
      content: "# MVCC\n版本 2",
      baseHash: created.contentHash,
    });
    expect(updated.snapshotId).toBeTruthy();

    const snapshots = await notes.listSnapshots("default", "mysql/mvcc.md");
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.contentHash).toBe(created.contentHash);
    expect(JSON.stringify(snapshots)).not.toContain(baseDir);
  });

  it("快照保留上限裁剪与回滚永远可逆", async () => {
    const { notes } = await setupNotesEnv({ maxSnapshotsPerFile: 2 });
    await notes.saveNote({ relativePath: "os/fs.md", content: "v1" });
    await notes.saveNote({ relativePath: "os/fs.md", content: "v2" });
    await notes.saveNote({ relativePath: "os/fs.md", content: "v3" });
    await notes.saveNote({ relativePath: "os/fs.md", content: "v4" });

    // 保留最近 2 份快照（v3、v2），v1 已被裁剪
    const snaps = await notes.listSnapshots("default", "os/fs.md");
    expect(snaps).toHaveLength(2);
    expect(snaps[0]?.contentHash).toBe(sha256Text("v3"));
    expect(snaps[1]?.contentHash).toBe(sha256Text("v2"));

    // 回滚到 v2：先将当前 v4 存为 rollback 快照，再恢复磁盘为 v2
    const rolled = await notes.rollbackSnapshot(snaps[1]!.id);
    expect(rolled.file.content).toBe("v2");
    expect(rolled.backupSnapshotId).toBeTruthy();
    expect((await notes.readNote("default", "os/fs.md")).content).toBe("v2");

    // 可再次回滚到刚才备份的 v4
    const restored = await notes.rollbackSnapshot(rolled.backupSnapshotId!);
    expect(restored.file.content).toBe("v4");
  });

  it("Diff 提案应用前留快照，若文件被手改则标 stale 并抛 409 proposal_stale", async () => {
    const { db, notes } = await setupNotesEnv();
    await notes.saveNote({
      relativePath: "mysql/index.md",
      content: "# 索引\nB+ 树按页存储。",
    });

    const p1 = await notes.createProposal({
      relativePath: "mysql/index.md",
      proposedContent: "# 索引\nB+ 树按页存储。\n叶子节点通过双向链表连接。",
      summary: "补充叶子链表",
    });
    expect(p1.status).toBe("pending");
    expect(p1.diffText).toContain("+叶子节点通过双向链表连接。");

    const applied = await notes.applyProposal(p1.id);
    expect(applied.proposal.status).toBe("applied");
    expect(applied.proposal.snapshotId).toBeTruthy();
    expect(applied.file.content).toContain("双向链表");

    // 再生成一个新提案，但在应用前用户手改了文件
    const p2 = await notes.createProposal({
      relativePath: "mysql/index.md",
      proposedContent: "# 索引\nAgent 修改版",
    });
    await notes.saveNote({
      relativePath: "mysql/index.md",
      content: "# 索引\n用户手写批注",
    });

    await expect(notes.applyProposal(p2.id)).rejects.toThrow(/已标记为失效/);
    expect(getNoteProposal(db, p2.id)?.status).toBe("stale");
    expect((await notes.readNote("default", "mysql/index.md")).content).toBe("# 索引\n用户手写批注");
  });

  it("syncToCourse 首次创建入索引、二次无变更跳过、内容修改触发原子 reindex 且不产生重复文档", async () => {
    const { db, notes, ingest, queue } = await setupNotesEnv();
    const course = createCourse(db, { name: "数据库原理", domain: "course" });

    await notes.saveNote({
      relativePath: "mysql/mvcc.md",
      content: "# MVCC 原理\n\nInnoDB 通过 ReadView 与 undo log 版本链实现快照读。",
    });

    // 首次同步 → created: 1
    const first = await notes.syncToCourse({ courseId: course.id, mountId: "default" });
    expect(first).toMatchObject({ created: 1, reindexed: 0, unchanged: 0 });
    expect(first.documentIds).toHaveLength(1);
    const docId = first.documentIds[0]!;
    expect(queue.enqueued).toEqual([docId]);
    await ingest.processDocument(docId);
    expect(getDocument(db, docId)?.activeVersion).toBe(1);
    expect(getDocument(db, docId)?.noteRef).toBe("default:mysql/mvcc.md");

    // 二次无变更 → unchanged: 1（不再入队）
    const second = await notes.syncToCourse({ courseId: course.id, mountId: "default" });
    expect(second).toMatchObject({ created: 0, reindexed: 0, unchanged: 1, documentIds: [docId] });
    expect(queue.enqueued).toEqual([docId]);

    // 修改笔记内容后同步 → reindexed: 1，复用同一 docId 且 activeVersion 原子切到 2
    await notes.saveNote({
      relativePath: "mysql/mvcc.md",
      content: "# MVCC 原理\n\n更新：可重复读在首次快照读时生成 ReadView。",
    });
    const third = await notes.syncToCourse({ courseId: course.id, mountId: "default" });
    expect(third).toMatchObject({ created: 0, reindexed: 1, unchanged: 0, documentIds: [docId] });
    expect(queue.enqueued).toEqual([docId, docId]);
    await ingest.processDocument(docId);

    const docs = listDocumentsByCourse(db, course.id);
    expect(docs).toHaveLength(1);
    expect(docs[0]?.activeVersion).toBe(2);
    const rawDisk = await readFile(join(notes.defaultRootDir, "mysql/mvcc.md"), "utf8");
    expect(rawDisk).toContain("首次快照读时生成 ReadView");
  });

  it("P1.5 Stage 2（I-34 / ADR-025）：支持 @mountId/relativePath 映射、buildContextForCourse 零绝对路径摘要与勾选单篇精确同步", async () => {
    const { db, notes, baseDir, extDir } = await setupNotesEnv();
    const course = createCourse(db, { name: "操作系统", domain: "course" });

    await notes.saveNote({
      relativePath: "courses/操作系统/deadlock.md",
      content: "# 死锁笔记\n四个必要条件。",
    });
    await notes.saveNote({
      relativePath: "other-course/unrelated.md",
      content: "# 无关课程笔记\n不应混入操作系统索引。",
    });
    await writeFile(join(extDir, "redis.md"), "# Redis 笔记\nAOF 重写。", "utf8");

    // 1. @mountId/relativePath 安全解析至外部挂载目录且继续拦截穿越
    const locatedExt = await notes.locatePath("@obsidian/redis.md");
    expect(locatedExt?.mount.id).toBe("obsidian");
    expect(locatedExt?.relativePath).toBe("redis.md");
    await expect(notes.locatePath("@obsidian/../escape.md")).rejects.toThrow();
    await expect(notes.locatePath("@unknown/a.md")).rejects.toThrow(/未找到指定的笔记挂载点/);

    // 2. buildContextForCourse 优先列本课子目录与 @obsidian 逻辑路径，绝不泄露绝对路径
    const ctx = await notes.buildContextForCourse("操作系统");
    expect(ctx.recommendedSubdir).toBe("courses/操作系统");
    expect(ctx.relatedPaths?.[0]).toBe("courses/操作系统/deadlock.md");
    expect(ctx.relatedPaths).toContain("@obsidian/redis.md");
    expect(JSON.stringify(ctx)).not.toContain(baseDir);
    expect(JSON.stringify(ctx)).not.toContain(extDir);

    // 3. 传 paths 精确同步单篇笔记：仅入库选定文件，绝不混入 other-course/unrelated.md
    const synced = await notes.syncToCourse({
      courseId: course.id,
      mountId: "default",
      paths: ["courses/操作系统/deadlock.md"],
    });
    expect(synced).toMatchObject({ created: 1, reindexed: 0, unchanged: 0 });
    const docs = listDocumentsByCourse(db, course.id);
    expect(docs).toHaveLength(1);
    expect(docs[0]?.noteRef).toBe("default:courses/操作系统/deadlock.md");

    // 4. buildContextForCourse 目录缓存命中并在 saveNote 后立即失效
    const cached1 = await notes.buildContextForCourse("操作系统");
    expect(cached1.relatedPaths).not.toContain("courses/操作系统/paging.md");
    await notes.saveNote({
      relativePath: "courses/操作系统/paging.md",
      content: "# 分页管理\n多级页表与 TLB。",
    });
    const cached2 = await notes.buildContextForCourse("操作系统");
    expect(cached2.relatedPaths).toContain("courses/操作系统/paging.md");
  });
});
