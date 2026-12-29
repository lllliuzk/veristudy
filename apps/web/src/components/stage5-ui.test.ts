import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type {
  Concept,
  Course,
  Document,
  NoteFileResponse,
  NoteMount,
  NoteTreeNode,
  Session,
} from "@study-agent/shared";

import {
  clampLeftWidth,
  clampRightWidth,
  DEFAULT_LEFT_WIDTH,
  DEFAULT_RIGHT_WIDTH,
  LAYOUT_STORAGE_KEY,
  matchGlobalShortcut,
  MAX_LEFT_WIDTH,
  MAX_RIGHT_WIDTH,
  MIN_LEFT_WIDTH,
  MIN_RIGHT_WIDTH,
  readStoredLayout,
  resolveWorkspaceCssVars,
  resolveWorkspaceGridTemplate,
  writeStoredLayout,
} from "../layout";
import type { UiMessage, UiNoteProposal } from "../types";
import {
  buildAddToReviewPayload,
  buildSaveToNotePayload,
  ChatPanel,
  collectMessageEvidenceChunkIds,
  formatToolActivityLabel,
} from "./ChatPanel";
import { CommandPalette, filterCommandPaletteItems } from "./CommandPalette";
import { extractEditorSelection, NotesPanel } from "./NotesPanel";

const sampleCourse: Course = {
  id: "course_1",
  name: "数据库系统",
  description: "存储引擎与事务",
  domain: "course",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

const sampleUserMessage: UiMessage = {
  id: "msg_u1",
  role: "user",
  content: "什么是写放大？",
  citations: [],
  grounding: null,
  mode: "chat",
  pending: false,
};

const sampleAssistantMessage: UiMessage = {
  id: "msg_a1",
  role: "assistant",
  content: "写放大（Write Amplification）是指实际写入磁盘的数据量与逻辑写入量之比。\n\n在 LSM-Tree 中，Compaction 合并 SSTable 会引发写放大。",
  citations: [
    {
      chunkId: "doc_1_v1_005",
      documentId: "doc_1",
      courseId: "course_1",
      documentTitle: "02_Storage.pdf",
      pageStart: 12,
      pageEnd: 12,
      quote: "Compaction merges sorted runs and causes write amplification",
    },
  ],
  evidenceChunkIds: ["doc_1_v1_005", "doc_1_v1_006"],
  grounding: "grounded",
  mode: "chat",
  pending: false,
};

describe("Stage 5 学记练一键闭环载荷构造与工具进度胶囊（ADR-027）", () => {
  it("buildSaveToNotePayload 构造带文档页码引用的 Markdown 与课程子目录路径", () => {
    const payload = buildSaveToNotePayload(sampleAssistantMessage, {
      userPrompt: sampleUserMessage.content,
      courseName: sampleCourse.name,
    });
    expect(payload.title).toBe("什么是写放大？");
    expect(payload.suggestedPath).toMatch(/^courses\/数据库系统\/.*\.md$/u);
    expect(payload.markdown).toContain("## 什么是写放大？");
    expect(payload.markdown).toContain("LSM-Tree");
    expect(payload.markdown).toContain("《02_Storage.pdf》（p.12）");
  });

  it("buildAddToReviewPayload 预填概念标题、要点、主文档与去重 chunkIds", () => {
    const payload = buildAddToReviewPayload(sampleAssistantMessage, {
      userPrompt: sampleUserMessage.content,
    });
    expect(payload.title).toBe("什么是写放大？");
    expect(payload.description).toContain("Write Amplification");
    expect(payload.documentId).toBe("doc_1");
    expect(payload.chunkIds).toEqual(["doc_1_v1_005"]);
  });

  it("collectMessageEvidenceChunkIds 按引用优先去重合并 evidenceChunkIds", () => {
    expect(collectMessageEvidenceChunkIds(sampleAssistantMessage)).toEqual([
      "doc_1_v1_005",
      "doc_1_v1_006",
    ]);
  });

  it("formatToolActivityLabel 输出工具翻页与检索进度标签", () => {
    expect(
      formatToolActivityLabel({
        toolName: "read_page",
        label: "正在翻阅《02_Storage.pdf》第 6 页",
        documentTitle: "02_Storage.pdf",
        page: 6,
      }),
    ).toBe("正在翻阅《02_Storage.pdf》第 6 页");
    expect(
      formatToolActivityLabel({
        toolName: "course_search",
        label: "",
      }),
    ).toBe("正在检索课程资料…");
  });

  it("ChatPanel 渲染实时工具进度胶囊、思考深度切换、重新生成、编辑重发、查看依据与一键存笔记/加复习", () => {
    const html = renderToStaticMarkup(
      createElement(ChatPanel, {
        course: sampleCourse,
        messages: [sampleUserMessage, sampleAssistantMessage],
        streaming: true,
        phase: "generating",
        toolActivity: {
          toolName: "read_page",
          label: "正在翻阅《02_Storage.pdf》第 6 页",
          documentTitle: "02_Storage.pdf",
          page: 6,
        },
        thinkingRole: "smart",
        onThinkingRoleChange: () => undefined,
        inspectedMessageId: sampleAssistantMessage.id,
        onInspectEvidence: () => undefined,
        onRegenerate: () => undefined,
        onEditResend: () => undefined,
        onSaveToNote: () => undefined,
        onAddToReview: () => undefined,
        error: null,
        loading: false,
        draft: "",
        onDraftChange: () => undefined,
        onSend: () => undefined,
        onStop: () => undefined,
        onNewSession: () => undefined,
        onPickPrompt: () => undefined,
      }),
    );

    expect(html).toContain("正在翻阅《02_Storage.pdf》第 6 页");
    expect(html).toContain("tool-activity-pill");
    expect(html).toContain("深度思考");
    expect(html).toContain("快速");
    expect(html).toContain("重新生成");
    expect(html).toContain("编辑重发");
    expect(html).toContain("查看依据 (2)");
    expect(html).toContain("存入笔记");
    expect(html).toContain("加入复习");
  });
});

describe("Stage 5 笔记选区 AI 协同精修（Co-Writer）与 Diff 提案渲染（ADR-027）", () => {
  const mount: NoteMount = { id: "default", label: "默认笔记库", readOnly: false };
  const tree: NoteTreeNode[] = [
    { name: "storage.md", relativePath: "storage.md", kind: "file", sizeBytes: 120 },
  ];
  const file: NoteFileResponse = {
    mountId: "default",
    relativePath: "storage.md",
    content: "# 存储引擎\n\nLSM-Tree 采用追加写，读取需要查多层 SSTable。",
    contentHash: "a".repeat(64),
    readOnly: false,
  };
  const proposal: UiNoteProposal = {
    id: "prop_refine_1",
    mountId: "default",
    relativePath: "storage.md",
    summary: "AI 选区精修（结合课件补全 · 参考 2 条课程依据）：storage.md",
    diffText:
      "--- a/storage.md\n+++ b/storage.md\n@@ -1,3 +1,3 @@\n # 存储引擎\n \n-LSM-Tree 采用追加写，读取需要查多层 SSTable。\n+LSM-Tree 采用顺序追加写并结合 Bloom Filter 加速多层 SSTable 查询。",
    status: "pending",
    error: null,
    busy: false,
  };

  it("extractEditorSelection 过滤过短选区并准确返回有效区间", () => {
    expect(extractEditorSelection(file.content, 0, 2)).toBeNull();
    expect(extractEditorSelection(file.content, 10, 5)).toBeNull();
    const sel = extractEditorSelection(file.content, 8, 22);
    expect(sel).toEqual({
      start: 8,
      end: 22,
      text: file.content.slice(8, 22),
    });
  });

  it("NotesPanel 在有选区与精修提案时渲染 Co-Writer 浮条与 Unified Diff 确认卡片", () => {
    const html = renderToStaticMarkup(
      createElement(NotesPanel, {
        courseId: sampleCourse.id,
        courseName: sampleCourse.name,
        initialMounts: [mount],
        initialTree: tree,
        initialFile: file,
        initialSelection: {
          start: 8,
          end: file.content.length,
          text: file.content.slice(8),
        },
        initialRefineProposal: proposal,
      }),
    );

    expect(html).toContain("notes-cowriter-bar");
    expect(html).toContain("结合课件补全");
    expect(html).toContain("精简提炼");
    expect(html).toContain("核对纠错");
    expect(html).toContain("AI 选区精修（结合课件补全");
    expect(html).toContain("确认应用");
    expect(html).toContain("拒绝");
  });
});

describe("Stage 5 三栏折叠/拖拽调宽持久化、高频快捷键与 CommandPalette（ADR-027）", () => {
  it("宽度夹紧、localStorage 读写与折叠网格模板计算准确", () => {
    expect(clampLeftWidth(100)).toBe(MIN_LEFT_WIDTH);
    expect(clampLeftWidth(999)).toBe(MAX_LEFT_WIDTH);
    expect(clampRightWidth(120)).toBe(MIN_RIGHT_WIDTH);
    expect(clampRightWidth(1200)).toBe(MAX_RIGHT_WIDTH);

    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };

    expect(
      resolveWorkspaceCssVars({
        leftWidth: 300,
        rightWidth: 500,
        leftCollapsed: false,
        rightCollapsed: false,
      }),
    ).toEqual({
      "--left-pane-w": "300px",
      "--right-pane-w": "500px",
    });

    expect(readStoredLayout(fakeStorage)).toEqual({
      leftWidth: DEFAULT_LEFT_WIDTH,
      rightWidth: DEFAULT_RIGHT_WIDTH,
      leftCollapsed: false,
      rightCollapsed: false,
    });

    writeStoredLayout(
      { leftWidth: 300, rightWidth: 500, leftCollapsed: true, rightCollapsed: false },
      fakeStorage,
    );
    expect(store.has(LAYOUT_STORAGE_KEY)).toBe(true);
    expect(
      resolveWorkspaceCssVars({
        leftWidth: 300,
        rightWidth: 500,
        leftCollapsed: false,
        rightCollapsed: false,
      }),
    ).toEqual({
      "--left-pane-w": "300px",
      "--right-pane-w": "500px",
    });

    expect(readStoredLayout(fakeStorage)).toEqual({
      leftWidth: 300,
      rightWidth: 500,
      leftCollapsed: true,
      rightCollapsed: false,
    });

    expect(
      resolveWorkspaceGridTemplate({
        leftWidth: 260,
        rightWidth: 440,
        leftCollapsed: false,
        rightCollapsed: false,
      }),
    ).toBe("260px 5px minmax(0, 1fr) 5px 440px");
    expect(
      resolveWorkspaceGridTemplate({
        leftWidth: 260,
        rightWidth: 440,
        leftCollapsed: true,
        rightCollapsed: true,
      }),
    ).toBe("minmax(0, 1fr)");
  });

  it("matchGlobalShortcut 准确匹配 Ctrl/Cmd + S / B / \\ / K 并忽略无关按键", () => {
    expect(matchGlobalShortcut({ key: "s", ctrlKey: true, metaKey: false })).toBe("save-note");
    expect(matchGlobalShortcut({ key: "S", ctrlKey: false, metaKey: true })).toBe("save-note");
    expect(matchGlobalShortcut({ key: "b", ctrlKey: true, metaKey: false })).toBe("toggle-left");
    expect(matchGlobalShortcut({ key: "\\", ctrlKey: true, metaKey: false })).toBe("toggle-right");
    expect(
      matchGlobalShortcut({ key: "Dead", code: "Backslash", ctrlKey: false, metaKey: true }),
    ).toBe("toggle-right");
    expect(matchGlobalShortcut({ key: "k", ctrlKey: true, metaKey: false })).toBe("command-palette");
    expect(matchGlobalShortcut({ key: "k", ctrlKey: false, metaKey: false })).toBeNull();
    expect(
      matchGlobalShortcut({ key: "b", ctrlKey: true, metaKey: false, altKey: true }),
    ).toBeNull();
  });

  it("CommandPalette 跨文档、概念、对话与课程过滤并渲染对话框", () => {
    const docs: Document[] = [
      {
        id: "d1",
        courseId: "course_1",
        title: "02_LSM_Storage.pdf",
        kind: "pdf",
        sourcePath: "course_1/raw/d1.pdf",
        status: "ready",
        activeVersion: 1,
        pageCount: 38,
        error: null,
        warning: null,
        summaryStatus: "ready",
        summaryError: null,
        linkedDocumentId: null,
        visionPages: null,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    ];
    const sessions: Session[] = [
      {
        id: "s1",
        courseId: "course_1",
        title: "讨论 LSM 写放大",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    ];
    const concepts: Concept[] = [
      {
        id: "c1",
        courseId: "course_1",
        slug: "lsm-compaction",
        title: "LSM Compaction",
        description: "归并排序文件以减少读放大",
        documentId: "d1",
        documentTitle: "02_LSM_Storage.pdf",
        pageStart: 12,
        pageEnd: 14,
        sourceSummaryId: null,
        chunkIds: ["ch1"],
        prerequisites: [],
        masteryLevel: "developing",
        fsrs: {
          state: 2,
          due: null,
          stability: 2.5,
          difficulty: 5.0,
          elapsedDays: 0,
          scheduledDays: 3,
          learningSteps: 0,
          reps: 1,
          lapses: 0,
          lastReview: null,
        },
        retrievability: 0.92,
        lastEvidenceTier: "hinted_pass",
        lastEvidenceAt: null,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    ];

    const matched = filterCommandPaletteItems("lsm", {
      courses: [sampleCourse],
      documents: docs,
      sessions,
      concepts,
    });
    expect(matched.map((item) => item.kind)).toEqual(["document", "concept", "session"]);

    const html = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: true,
        courses: [sampleCourse],
        documents: docs,
        sessions,
        concepts,
        onClose: () => undefined,
        onSelectCourse: () => undefined,
        onSelectDocument: () => undefined,
        onSelectSession: () => undefined,
        onSelectConcept: () => undefined,
      }),
    );
    expect(html).toContain("02_LSM_Storage.pdf");
    expect(html).toContain("LSM Compaction");
    expect(html).toContain("讨论 LSM 写放大");
    expect(html).toContain("Ctrl/Cmd + K");
  });
});
