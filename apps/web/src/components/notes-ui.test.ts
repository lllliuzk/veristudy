import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type {
  NoteFileResponse,
  NoteMount,
  NoteSnapshot,
  NoteTreeNode,
} from "@study-agent/shared";

import {
  collectTreeFilePaths,
  countTreeFiles,
  formatSyncSummary,
  normalizeNewNotePath,
  NotesPanel,
  resolveSyncSelectionPlan,
  SNAPSHOT_REASON_LABEL,
  suggestCourseNoteSubdir,
} from "./NotesPanel";
import { SourcesPanel } from "./SourcesPanel";

describe("NotesPanel 受保护笔记工作区与三标签集成（P1-3.4 / ADR-019 二期）", () => {
  const writableMount: NoteMount = {
    id: "default",
    label: "默认笔记库",
    readOnly: false,
  };
  const readOnlyMount: NoteMount = {
    id: "obsidian",
    label: "本地笔记目录",
    readOnly: true,
  };

  const sampleTree: NoteTreeNode[] = [
    {
      name: "os",
      relativePath: "os",
      kind: "directory",
      children: [
        {
          name: "deadlock.md",
          relativePath: "os/deadlock.md",
          kind: "file",
          sizeBytes: 256,
        },
        {
          name: "paging.md",
          relativePath: "os/paging.md",
          kind: "file",
          sizeBytes: 512,
        },
      ],
    },
    {
      name: "index.md",
      relativePath: "index.md",
      kind: "file",
      sizeBytes: 128,
    },
  ];

  const sampleFile: NoteFileResponse = {
    mountId: "default",
    relativePath: "os/deadlock.md",
    content: "# 死锁\n\n互斥、持有并等待、不可剥夺、循环等待。",
    contentHash: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
    readOnly: false,
  };

  const sampleSnapshots: NoteSnapshot[] = [
    {
      id: "snap_1",
      mountId: "default",
      relativePath: "os/deadlock.md",
      contentHash: "1122334455667788",
      reason: "manual_edit",
      sessionId: null,
      createdAt: "2026-12-10T10:00:00.000Z",
    },
    {
      id: "snap_2",
      mountId: "default",
      relativePath: "os/deadlock.md",
      contentHash: "9988776655443322",
      reason: "agent_proposal",
      sessionId: "sess_1",
      createdAt: "2026-12-10T09:30:00.000Z",
    },
  ];

  it("normalizeNewNotePath 规范化相对路径、自动补齐 .md 后缀并拦截路径穿越与隐藏目录", () => {
    expect(normalizeNewNotePath("os/deadlock")).toBe("os/deadlock.md");
    expect(normalizeNewNotePath("  db\\mvcc.md  ")).toBe("db/mvcc.md");
    expect(normalizeNewNotePath("/net/tcp.txt")).toBe("net/tcp.txt");
    expect(normalizeNewNotePath("")).toBeNull();
    expect(normalizeNewNotePath("../secret.md")).toBeNull();
    expect(normalizeNewNotePath("os/../secret.md")).toBeNull();
    expect(normalizeNewNotePath(".env")).toBeNull();
    expect(normalizeNewNotePath("os/.hidden/note.md")).toBeNull();
  });

  it("countTreeFiles、formatSyncSummary 与 SNAPSHOT_REASON_LABEL 输出准确", () => {
    expect(countTreeFiles(sampleTree)).toBe(3);
    expect(
      formatSyncSummary({
        courseId: "c1",
        mountId: "default",
        created: 2,
        reindexed: 1,
        unchanged: 4,
        documentIds: ["d1", "d2", "d3"],
      }),
    ).toBe("同步完成：新增 2 篇，更新 1 篇，未变更 4 篇。");
    expect(SNAPSHOT_REASON_LABEL.agent_proposal).toBe("Agent 提案应用前");
    expect(SNAPSHOT_REASON_LABEL.rollback).toBe("回滚前备份");
  });

  it("可写挂载下渲染挂载下拉、文件树、新建笔记、编辑器、历史快照回滚与同步按钮", () => {
    const html = renderToStaticMarkup(
      createElement(NotesPanel, {
        courseId: "course_1",
        courseName: "操作系统",
        initialMounts: [writableMount, readOnlyMount],
        initialTree: sampleTree,
        initialFile: sampleFile,
        initialSnapshots: sampleSnapshots,
      }),
    );

    expect(html).toContain("默认笔记库");
    expect(html).toContain("本地笔记目录（只读）");
    expect(html).toContain("同步到当前索引");
    expect(html).toContain("+ 新建笔记");
    expect(html).toContain("文件列表 (3)");
    expect(html).toContain("os/deadlock.md");
    expect(html).toContain("保存");
    expect(html).toContain("历史快照");
    expect(html).toContain("手动保存前");
    expect(html).toContain("Agent 提案应用前");
    expect(html).toContain("回滚");
    // 绝不泄露任何含盘符或用户目录的绝对路径
    expect(html).not.toMatch(/[A-Za-z]:\\/u);
  });

  it("只读挂载下标明「只读」徽标并隐藏新建、保存与回滚写操作", () => {
    const readOnlyFile: NoteFileResponse = {
      ...sampleFile,
      mountId: "obsidian",
      readOnly: true,
    };
    const html = renderToStaticMarkup(
      createElement(NotesPanel, {
        courseId: "course_1",
        initialMounts: [readOnlyMount],
        initialTree: sampleTree,
        initialFile: readOnlyFile,
        initialSnapshots: sampleSnapshots,
      }),
    );

    expect(html).toContain("notes-readonly-badge");
    expect(html).toContain(">只读<");
    expect(html).not.toContain("+ 新建笔记");
    expect(html).not.toContain(">保存<");
    expect(html).not.toContain(">回滚<");
  });

  it("SourcesPanel 右侧面板扩展为三标签「检索依据 / 原文预览 / 笔记工作区」", () => {
    const html = renderToStaticMarkup(
      createElement(SourcesPanel, {
        sources: [],
        active: false,
        activeTab: "notes",
        courseId: "course_1",
        courseName: "操作系统",
      }),
    );

    expect(html).toContain("检索依据");
    expect(html).toContain("原文预览");
    expect(html).toContain("笔记工作区");
    expect(html).toContain("aria-label=\"笔记工作区\"");
    expect(html).toContain("同步到当前索引");
  });

  it("P1.5 Stage 2（I-34 / ADR-025）：分课推荐子目录与精细勾选同步计划，不再无提示全库混同步", () => {
    expect(suggestCourseNoteSubdir("操作系统 / OS")).toBe("courses/操作系统-OS");
    expect(collectTreeFilePaths(sampleTree)).toEqual([
      "os/deadlock.md",
      "os/paging.md",
      "index.md",
    ]);

    // 1. 勾选单篇/多篇笔记 → 仅同步勾选路径
    const checkedPlan = resolveSyncSelectionPlan({
      checkedPaths: ["os/deadlock.md"],
      activePath: "index.md",
      courseSubdir: "courses/操作系统",
      tree: sampleTree,
    });
    expect(checkedPlan).toEqual({
      paths: ["os/deadlock.md"],
      mode: "checked",
      buttonLabel: "同步到当前索引（已选 1 篇）",
    });

    // 2. 未勾选但打开当前笔记 → 仅同步当前笔记
    const activePlan = resolveSyncSelectionPlan({
      checkedPaths: [],
      activePath: "os/deadlock.md",
      courseSubdir: "courses/操作系统",
      tree: sampleTree,
    });
    expect(activePlan).toEqual({
      paths: ["os/deadlock.md"],
      mode: "active",
      buttonLabel: "同步到当前索引（当前笔记）",
    });

    // 3. 既未勾选也未打开，但本课子目录有笔记 → 仅同步本课子目录
    const courseDirTree: NoteTreeNode[] = [
      {
        name: "courses",
        relativePath: "courses",
        kind: "directory",
        children: [
          {
            name: "操作系统",
            relativePath: "courses/操作系统",
            kind: "directory",
            children: [
              {
                name: "fs.md",
                relativePath: "courses/操作系统/fs.md",
                kind: "file",
              },
            ],
          },
        ],
      },
      { name: "other.md", relativePath: "other.md", kind: "file" },
    ];
    const courseDirPlan = resolveSyncSelectionPlan({
      checkedPaths: [],
      activePath: null,
      courseSubdir: "courses/操作系统",
      tree: courseDirTree,
    });
    expect(courseDirPlan).toEqual({
      paths: ["courses/操作系统/fs.md"],
      mode: "course_dir",
      buttonLabel: "同步到当前索引（本课目录 1 篇）",
    });

    // 渲染勾选态与课程推荐子目录提示
    const html = renderToStaticMarkup(
      createElement(NotesPanel, {
        courseId: "course_1",
        courseName: "操作系统",
        initialMounts: [writableMount],
        initialTree: sampleTree,
        initialCheckedPaths: ["os/deadlock.md", "os/paging.md"],
      }),
    );
    expect(html).toContain("同步到当前索引（已选 2 篇）");
    expect(html).toContain("courses/操作系统/");
    expect(html).toContain("勾选同步 os/deadlock.md");
  });
});
