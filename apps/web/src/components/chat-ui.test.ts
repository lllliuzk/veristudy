import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type {
  Citation,
  CoachState,
  Course,
  Document,
  MasteryUpdateEventData,
  SessionCognitiveSummary,
  SessionMessage,
  SseEvent,
} from "@study-agent/shared";

import { toUiMessage } from "../App";
import {
  buildCoachActionPayload,
  buildInlineCitationPlacements,
  ChatPanel,
  CitationChips,
  classifyDiffLine,
  COACH_STAGE_LABEL,
  extractQuestionFilesFromTransfer,
  groupCitations,
  NoteProposalCard,
  parseDiffLines,
  reduceCoachSseEvent,
  reduceMasteryUpdateSseEvent,
  reduceNoteProposalSseEvent,
  resolveEffectiveDocumentIds,
  sliceInlinePlacements,
  toggleScopedDocumentId,
  toUiCoachState,
} from "./ChatPanel";
import {
  injectCitationSentinels,
  isSafeHref,
  MarkdownContent,
  renderMathToHtml,
} from "./MarkdownContent";
import {
  filterUploadableDocuments,
  recommendLinkedPdf,
  Sidebar,
  sortCourseDocuments,
} from "./Sidebar";
import { formatSourceSnippet, SourcesPanel } from "./SourcesPanel";
import {
  readStoredTheme,
  resolveTheme,
  THEME_STORAGE_KEY,
  toggleResolvedTheme,
  writeStoredTheme,
} from "../theme";

function renderMd(content: string): string {
  return renderToStaticMarkup(createElement(MarkdownContent, { content }));
}

describe("MarkdownContent 安全富文本渲染（I-13）", () => {
  it("渲染标题、加粗、列表、引用块、行内代码、代码块与表格", () => {
    const md = [
      "## 核心概念",
      "",
      "这是 **梯度下降** 与 `learning_rate` 的说明：",
      "",
      "- 第一条要点",
      "- 第二条 **重点**",
      "",
      "1. 计算梯度",
      "2. 更新参数",
      "",
      "> 引用课件原话",
      "",
      "| 模式 | 特点 |",
      "| --- | --- |",
      "| 全日志 | 最强一致 |",
      "",
      "```python",
      "w = w - lr * grad",
      "```",
    ].join("\n");

    const html = renderMd(md);
    expect(html).toContain("<h3 class=\"md-heading md-h2\">核心概念</h3>");
    expect(html).toContain("<strong>梯度下降</strong>");
    expect(html).toContain("<code class=\"md-inline-code\">learning_rate</code>");
    expect(html).toContain("<ul class=\"md-list\">");
    expect(html).toContain("<ol class=\"md-list\" start=\"1\">");
    expect(html).toContain("<blockquote class=\"md-quote\">引用课件原话</blockquote>");
    expect(html).toContain("<table class=\"md-table\">");
    expect(html).toContain("<span class=\"md-code-lang\">python</span>");
    expect(html).toContain("复制代码");
    expect(html).toContain("<pre class=\"md-code-block\"><code>w = w - lr * grad</code></pre>");
  });

  it("流式生成中途未闭合的代码块也能稳定渲染，不丢失内容", () => {
    const html = renderMd("```ts\nconst x = 1;");
    expect(html).toContain("<pre class=\"md-code-block\">");
    expect(html).toContain("const x = 1;");
  });

  it("严格转义原始 HTML 标签并拦截危险协议链接，阻断 XSS", () => {
    const html = renderMd(
      "<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n[危险](javascript:alert(1)) 与 [正常](https://example.com/doc)",
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("href=\"javascript:");
    expect(html).toContain("href=\"https://example.com/doc\"");

    expect(isSafeHref("https://example.com")).toBe(true);
    expect(isSafeHref("/api/documents/d1/file#page=2")).toBe(true);
    expect(isSafeHref("//evil.example.com")).toBe(false);
    expect(isSafeHref("javascript:alert(1)")).toBe(false);
    expect(isSafeHref("data:text/html,<script>alert(1)</script>")).toBe(false);
  });
});

describe("groupCitations 引用卡片按文档页码合并去重（I-19）", () => {
  const baseCitation: Citation = {
    chunkId: "doc_1_v1_003",
    documentId: "doc_1",
    courseId: "course_1",
    documentTitle: "08_文件系统.pdf",
    pageStart: 4,
    pageEnd: 5,
    quote: "有序日志要求数据块先于元数据落盘",
  };

  it("同一文档同一页码范围多次引用合并为 1 个入口，统计次数并汇总不同摘句", () => {
    const citations: Citation[] = [
      baseCitation,
      { ...baseCitation, quote: "有序日志要求数据块先于元数据落盘" },
      { ...baseCitation, chunkId: "doc_1_v1_004", quote: "写时复制原子切换根指针" },
      { ...baseCitation, pageStart: 8, pageEnd: 8, quote: "第八页的独立引用" },
    ];
    const groups = groupCitations(citations);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      documentId: "doc_1",
      pageStart: 4,
      pageEnd: 5,
      count: 3,
      quotes: ["有序日志要求数据块先于元数据落盘", "写时复制原子切换根指针"],
    });
    expect(groups[1]).toMatchObject({
      documentId: "doc_1",
      pageStart: 8,
      pageEnd: 8,
      count: 1,
      quotes: ["第八页的独立引用"],
    });
  });
});

describe("输出截断提示、继续按钮与会话重载恢复（Stage 0.5 / ADR-016）", () => {
  const course: Course = {
    id: "course_1",
    name: "操作系统",
    description: null,
    domain: "course",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };

  it("toUiMessage 根据持久化 stopReason='length' 恢复截断状态", () => {
    const truncatedMsg: SessionMessage = {
      id: "msg_1",
      sessionId: "sess_1",
      role: "assistant",
      content: "第三节 写到一半",
      citations: null,
      grounding: "partial",
      stopReason: "length",
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    const normalMsg: SessionMessage = {
      ...truncatedMsg,
      id: "msg_2",
      stopReason: "stop",
    };
    expect(toUiMessage(truncatedMsg)?.truncated).toBe(true);
    expect(toUiMessage(normalMsg)?.truncated).toBe(false);
  });

  it("truncated 消息气泡底部渲染提示与继续按钮，生成中自动禁用继续按钮", () => {
    const idleHtml = renderToStaticMarkup(
      createElement(ChatPanel, {
        course,
        messages: [
          {
            id: "m_trunc",
            role: "assistant",
            content: "第三节 写到一半",
            citations: [],
            grounding: "partial",
            truncated: true,
            pending: false,
          },
        ],
        streaming: false,
        phase: null,
        error: null,
        loading: false,
        draft: "",
        onDraftChange: () => undefined,
        onSend: () => undefined,
        onContinue: () => undefined,
        onStop: () => undefined,
        onNewSession: () => undefined,
        onPickPrompt: () => undefined,
      }),
    );
    expect(idleHtml).toContain("输出已截断");
    expect(idleHtml).toContain("回答达到单次输出上限");
    expect(idleHtml).toContain("class=\"continue-button\"");
    expect(idleHtml).not.toContain("class=\"continue-button\" disabled=\"\"");

    const streamingHtml = renderToStaticMarkup(
      createElement(ChatPanel, {
        course,
        messages: [
          {
            id: "m_trunc",
            role: "assistant",
            content: "第三节 写到一半",
            citations: [],
            grounding: "partial",
            truncated: true,
            pending: false,
          },
        ],
        streaming: true,
        phase: "generating",
        error: null,
        loading: false,
        draft: "",
        onDraftChange: () => undefined,
        onSend: () => undefined,
        onContinue: () => undefined,
        onStop: () => undefined,
        onNewSession: () => undefined,
        onPickPrompt: () => undefined,
      }),
    );
    expect(streamingHtml).toContain("disabled=\"\"");
  });
});

describe("依据策略标注与严格模式开关（Stage 2.3 / ADR-015）", () => {
  const course: Course = {
    id: "course_1",
    name: "操作系统",
    description: null,
    domain: "course",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };

  it("toUiMessage 刷新会话后恢复 segments 与 notFound 状态", () => {
    const content =
      "课件中未找到与该问题直接相关的内容。以下为课件外的通用解释，未经课件验证：\n\n这是一段课件外的通用背景解释内容。";
    const noticeEnd = "课件中未找到与该问题直接相关的内容。以下为课件外的通用解释，未经课件验证：".length;
    const msg: SessionMessage = {
      id: "msg_nf",
      sessionId: "sess_1",
      role: "assistant",
      content,
      citations: [],
      grounding: "insufficient",
      segments: [
        { start: 0, end: noticeEnd, status: "structural" },
        { start: noticeEnd + 2, end: content.length, status: "uncited" },
      ],
      stopReason: "stop",
      createdAt: "2026-12-02T00:00:00.000Z",
    };
    const ui = toUiMessage(msg);
    expect(ui?.notFound).toBe(true);
    expect(ui?.segments).toHaveLength(2);
    expect(ui?.segments?.[1]?.status).toBe("uncited");
  });

  it("uncited 段渲染“课件外 / 未验证”标签与弱化背景，direct 档不显示，且输入区有严格模式开关", () => {
    const content = "梯度下降沿负梯度方向更新参数。\n\n课件外补充说明：工程中常配合动量项使用。";
    const seg1End = "梯度下降沿负梯度方向更新参数。".length;
    const html = renderToStaticMarkup(
      createElement(ChatPanel, {
        course,
        messages: [
          {
            id: "m_partial",
            role: "assistant",
            content,
            citations: [],
            grounding: "partial",
            segments: [
              { start: 0, end: seg1End, status: "cited", chunkIds: ["ch_1"] },
              { start: seg1End + 2, end: content.length, status: "uncited" },
            ],
            pending: false,
          },
          {
            id: "m_direct",
            role: "assistant",
            content: "你好，我可以帮你复习课件内容。",
            citations: [],
            grounding: "insufficient",
            segments: null,
            pending: false,
          },
        ],
        streaming: false,
        phase: null,
        error: null,
        loading: false,
        draft: "",
        strictMode: true,
        onStrictModeChange: () => undefined,
        onDraftChange: () => undefined,
        onSend: () => undefined,
        onStop: () => undefined,
        onNewSession: () => undefined,
        onPickPrompt: () => undefined,
      }),
    );

    expect(html).toContain("部分已验证");
    expect(html).toContain("answer-segment-uncited");
    expect(html).toContain("课件外 / 未验证");
    expect(html).toContain("严格模式");
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-checked="true"');
    expect(html).not.toContain('type="checkbox"');
    // 只有 partial 消息中的 1 个 uncited 段渲染了未验证标签，direct 寒暄未渲染
    expect(html.match(/课件外 \/ 未验证/gu)).toHaveLength(1);
  });

  it("轻量解题模式：输入区展示“解题模式”开关，消息气泡展示“解题”标识且重载保留（Stage 4）", () => {
    const storedUser: SessionMessage = {
      id: "m_solve_u",
      sessionId: "s_1",
      role: "user",
      content: "已知损失函数可微，求梯度下降更新方向。",
      citations: null,
      grounding: null,
      segments: null,
      stopReason: null,
      mode: "solve",
      createdAt: "2026-12-02T00:00:00.000Z",
    };
    const storedAssistant: SessionMessage = {
      id: "m_solve_a",
      sessionId: "s_1",
      role: "assistant",
      content: "### 题目条件\n已知损失函数可微。\n\n### 课件依据核对\n梯度下降沿负梯度方向更新。",
      citations: [],
      grounding: "grounded",
      segments: null,
      stopReason: "stop",
      mode: "solve",
      createdAt: "2026-12-02T00:00:01.000Z",
    };
    const uiUser = toUiMessage(storedUser);
    const uiAssistant = toUiMessage(storedAssistant);
    expect(uiUser?.mode).toBe("solve");
    expect(uiAssistant?.mode).toBe("solve");

    const html = renderToStaticMarkup(
      createElement(ChatPanel, {
        course,
        messages: [uiUser!, uiAssistant!],
        streaming: false,
        phase: null,
        error: null,
        loading: false,
        draft: "",
        solveMode: true,
        onSolveModeChange: () => undefined,
        onDraftChange: () => undefined,
        onSend: () => undefined,
        onStop: () => undefined,
        onNewSession: () => undefined,
        onPickPrompt: () => undefined,
      }),
    );

    expect(html).toContain("解题模式");
    expect(html).toContain("输入题目条件或作业题");
    expect(html).toContain('class="mode-badge mode-badge-solve">解题<');
    expect(html.match(/mode-badge-solve/gu)).toHaveLength(2);
  });
});

describe("Sidebar W1 章节概览状态与触发按钮（P1-1.4 / ADR-014）", () => {
  const course: Course = {
    id: "course_1",
    name: "操作系统",
    description: null,
    domain: "course",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };

  it("ready 文档按 summaryStatus 分别渲染生成概览、概览生成中、已建概览与概览失败重试", () => {
    const baseDoc = {
      courseId: course.id,
      kind: "pdf" as const,
      sourcePath: "c1/raw/d.pdf",
      status: "ready" as const,
      activeVersion: 1,
      pageCount: 10,
      error: null,
      warning: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    const html = renderToStaticMarkup(
      createElement(Sidebar, {
        courses: [course],
        detail: {
          course,
          documents: [
            { ...baseDoc, id: "d1", title: "01.pdf", summaryStatus: "none", summaryError: null },
            { ...baseDoc, id: "d2", title: "02.pdf", summaryStatus: "building", summaryError: null },
            { ...baseDoc, id: "d3", title: "03.pdf", summaryStatus: "ready", summaryError: null },
            {
              ...baseDoc,
              id: "d4",
              title: "04.pdf",
              summaryStatus: "failed",
              summaryError: "模型超时",
            },
          ],
        },
        sessions: [],
        selectedCourseId: course.id,
        selectedSessionId: null,
        loadingCourses: false,
        loadingCourse: false,
        uploading: false,
        onSelectCourse: () => undefined,
        onSelectSession: () => undefined,
        onNewSession: () => undefined,
        onRenameSession: async () => true,
        onDeleteSession: async () => undefined,
        onCreateCourse: async () => true,
        onUpload: async () => undefined,
        onReindex: async () => undefined,
        onSummarize: async () => undefined,
      }),
    );

    expect(html).toContain("生成概览");
    expect(html).toContain("概览生成中…");
    expect(html).toContain("已建概览");
    expect(html).toContain("概览失败·重试");
  });

  it("支持课堂实录上传入口，并在文档行清晰标注「实录 · 关联《...》」与「独立实录」（P1-2.4 / ADR-021）", () => {
    const baseDoc = {
      courseId: course.id,
      sourcePath: "c1/raw/f.txt",
      status: "ready" as const,
      activeVersion: 1,
      pageCount: 1,
      error: null,
      warning: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    const html = renderToStaticMarkup(
      createElement(Sidebar, {
        courses: [course],
        detail: {
          course,
          documents: [
            { ...baseDoc, id: "pdf_1", title: "03_梯度下降.pdf", kind: "pdf", pageCount: 20 },
            {
              ...baseDoc,
              id: "tr_1",
              title: "第三讲课堂实录",
              kind: "transcript",
              linkedDocumentId: "pdf_1",
            },
            {
              ...baseDoc,
              id: "tr_solo",
              title: "独立专题讲座",
              kind: "transcript",
              linkedDocumentId: null,
            },
          ],
        },
        sessions: [],
        selectedCourseId: course.id,
        selectedSessionId: null,
        loadingCourses: false,
        loadingCourse: false,
        uploading: false,
        onSelectCourse: () => undefined,
        onSelectSession: () => undefined,
        onNewSession: () => undefined,
        onRenameSession: async () => true,
        onDeleteSession: async () => undefined,
        onCreateCourse: async () => true,
        onUpload: async () => undefined,
        onReindex: async () => undefined,
      }),
    );

    expect(html).toContain("+ 课堂实录");
    expect(html).toContain("实录 · 关联《03_梯度下降.pdf》");
    expect(html).toContain("独立实录");
  });
});

describe("P1-2.4 双源引用芯片与解题题目上传按钮（ADR-021）", () => {
  const course: Course = {
    id: "course_1",
    name: "机器学习",
    description: null,
    domain: "course",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };

  it("groupCitations 正确区分课件、对齐实录与独立实录，ChatPanel 渲染双源徽标与 solve 传题按钮", () => {
    const citations: Citation[] = [
      {
        chunkId: "ch_slide",
        documentId: "doc_pdf",
        courseId: "course_1",
        documentTitle: "03_梯度下降.pdf",
        pageStart: 4,
        pageEnd: 4,
        quote: "沿负梯度方向迭代",
        sourceKind: "slide",
      },
      {
        chunkId: "ch_tr_aligned",
        documentId: "doc_tr",
        courseId: "course_1",
        documentTitle: "第三讲课堂实录",
        pageStart: 4,
        pageEnd: 4,
        quote: "步长太大会震荡发散",
        sourceKind: "transcript",
        alignedDocumentId: "doc_pdf",
        alignedDocumentTitle: "03_梯度下降.pdf",
        timeStartSec: 75,
        timeEndSec: 120,
      },
      {
        chunkId: "ch_tr_solo",
        documentId: "doc_solo",
        courseId: "course_1",
        documentTitle: "独立讲座实录",
        pageStart: 1,
        pageEnd: 1,
        quote: "工程中常用 warmup 预热",
        sourceKind: "transcript",
        timeStartSec: 10,
        timeEndSec: 35,
      },
    ];

    const groups = groupCitations(citations);
    expect(groups).toHaveLength(3);
    expect(groups[0]).toMatchObject({ documentId: "doc_pdf", sourceKind: "slide", pageStart: 4 });
    expect(groups[1]).toMatchObject({
      documentId: "doc_tr",
      sourceKind: "transcript",
      alignedDocumentId: "doc_pdf",
      pageStart: 4,
      timeStartSec: 75,
      timeEndSec: 120,
    });
    expect(groups[2]).toMatchObject({
      documentId: "doc_solo",
      sourceKind: "transcript",
      timeStartSec: 10,
      timeEndSec: 35,
    });
    expect(groups[2]?.alignedDocumentId).toBeUndefined();

    const html = renderToStaticMarkup(
      createElement(ChatPanel, {
        course,
        messages: [
          {
            id: "m_dual",
            role: "assistant",
            content: "梯度下降需控制学习率并可结合预热策略。",
            citations,
            grounding: "grounded",
            pending: false,
          },
        ],
        streaming: false,
        phase: null,
        error: null,
        loading: false,
        draft: "",
        solveMode: true,
        questionWarning: "题目 PDF 共 8 页，已截取前 5 页。",
        onUploadQuestion: async () => undefined,
        onDraftChange: () => undefined,
        onSend: () => undefined,
        onStop: () => undefined,
        onNewSession: () => undefined,
        onPickPrompt: () => undefined,
      }),
    );

    // ADR-031 / I-48：默认折叠为单行摘要条并警示未对齐实录，展开后完整渲染双源徽标与跳页链接
    expect(html).toContain("引用来源（3 处）");
    expect(html).toContain("1 处实录未对齐");
    expect(html).toContain('aria-expanded="false"');
    const expandedHtml = renderToStaticMarkup(
      createElement(CitationChips, { groups, defaultExpanded: true }),
    );
    expect(expandedHtml).toContain("课堂实录");
    expect(expandedHtml).toContain("→ 对应课件 p.4");
    expect(expandedHtml).toContain("01:15–02:00");
    expect(expandedHtml).toContain("00:10–00:35");
    expect(expandedHtml).toContain('href="/api/documents/doc_pdf/file#page=4"');
    expect(expandedHtml).toContain('href="/api/documents/doc_solo/file"');
    expect(html).toContain("上传题目（PDF/截图）");
    expect(html).toContain("题目 PDF 共 8 页，已截取前 5 页。");
  });
});

describe("P1-3.4 教练三态交互、逃生阀与 Diff 审阅卡片（ADR-020 / ADR-019 / ADR-032）", () => {
  const studyCourse: Course = {
    id: "course_db",
    name: "数据库原理 · OS / DB",
    description: null,
    domain: "course",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };

  it("教练六阶段中文标签、逃生阀动作组装与 SSE coach_state / note_proposal 状态归约正确", () => {
    expect(COACH_STAGE_LABEL).toEqual({
      diagnose: "诊断中",
      probe: "追问中",
      hint: "已给提示",
      stretch: "边界深挖",
      resolved: "已通关",
      revealed: "已揭晓",
    });

    expect(buildCoachActionPayload("hint", "")).toEqual({
      message: "请给我一点提示",
      coachAction: "hint",
    });
    expect(buildCoachActionPayload("reveal", "  ")).toEqual({
      message: "直接看解析",
      coachAction: "reveal",
    });
    expect(buildCoachActionPayload("reset", "聊聊 MVCC 可见性")).toEqual({
      message: "聊聊 MVCC 可见性",
      coachAction: "reset",
    });

    const coachEvent: SseEvent = {
      event: "coach_state",
      data: {
        stage: "hint",
        stuckCount: 2,
        hintCount: 1,
        stretchCount: 0,
        usedEscapeHatch: true,
        outcome: null,
        revealCitations: false,
      },
    };
    const nextCoach = reduceCoachSseEvent(null, coachEvent);
    expect(nextCoach).toMatchObject({
      stage: "hint",
      stuckCount: 2,
      hintCount: 1,
      usedEscapeHatch: true,
      revealCitations: false,
    });

    const doneEvent: SseEvent = {
      event: "done",
      data: {
        messageId: "m_resolved",
        grounding: "grounded",
        answer: "复盘总结",
        refused: false,
        mode: "coach",
        coachMeta: {
          stage: "stretch",
          nextStage: "resolved",
          action: "answer",
          revealCitations: true,
          stuckCount: 0,
          hintCount: 1,
          stretchCount: 1,
          usedEscapeHatch: true,
          outcome: "hinted_pass",
        },
      },
    };
    const resolvedCoach = reduceCoachSseEvent(nextCoach, doneEvent);
    expect(resolvedCoach).toMatchObject({
      stage: "resolved",
      outcome: "hinted_pass",
      revealCitations: true,
    });

    const proposalEvent: SseEvent = {
      event: "note_proposal",
      data: {
        proposalId: "prop_1",
        mountId: "default",
        relativePath: "os/deadlock.md",
        summary: "补充死锁四个必要条件",
        diffText: "--- a/os/deadlock.md\n+++ b/os/deadlock.md\n@@ -1,1 +1,2 @@\n # 死锁\n+互斥、占有并等待",
      },
    };
    const afterAdd = reduceNoteProposalSseEvent([], proposalEvent);
    expect(afterAdd).toHaveLength(1);
    expect(afterAdd[0]).toMatchObject({
      id: "prop_1",
      mountId: "default",
      relativePath: "os/deadlock.md",
      status: "pending",
    });
    // 同 proposalId 去重更新不重复追加
    expect(reduceNoteProposalSseEvent(afterAdd, proposalEvent)).toHaveLength(1);
  });

  it("Unified Diff 行分类准确覆盖 meta / hunk / add / del / context", () => {
    const diff = [
      "--- a/db/mvcc.md",
      "+++ b/db/mvcc.md",
      "@@ -1,2 +1,2 @@",
      " # MVCC",
      "-旧版本说明",
      "+通过 ReadView 与 Undo Log 版本链实现可见性判断",
    ].join("\n");

    expect(classifyDiffLine("--- a/db/mvcc.md")).toBe("meta");
    expect(classifyDiffLine("+++ b/db/mvcc.md")).toBe("meta");
    expect(classifyDiffLine("@@ -1,2 +1,2 @@")).toBe("hunk");
    expect(classifyDiffLine("+新增行")).toBe("add");
    expect(classifyDiffLine("-删除行")).toBe("del");
    expect(classifyDiffLine(" 上下文")).toBe("context");

    const parsed = parseDiffLines(diff);
    expect(parsed.map((line) => line.kind)).toEqual([
      "meta",
      "meta",
      "hunk",
      "context",
      "del",
      "add",
    ]);

    const cardHtml = renderToStaticMarkup(
      createElement(NoteProposalCard, {
        proposal: {
          id: "prop_2",
          mountId: "default",
          relativePath: "db/mvcc.md",
          summary: "修正 MVCC 可见性描述",
          diffText: diff,
          status: "pending",
        },
        onApply: () => undefined,
        onReject: () => undefined,
      }),
    );
    expect(cardHtml).toContain("笔记修改提案");
    expect(cardHtml).toContain("db/mvcc.md");
    expect(cardHtml).toContain("diff-line-add");
    expect(cardHtml).toContain("diff-line-del");
    expect(cardHtml).toContain("diff-line-hunk");
    expect(cardHtml).toContain("确认应用");
    expect(cardHtml).toContain("拒绝");
  });

  it("教练模式渲染三态开关、阶段徽标、逃生阀按钮、核验阶段提示，并屏蔽隐藏阶段未验证噪音标签", () => {
    const hiddenMsg = toUiMessage({
      id: "m_coach_hidden",
      sessionId: "s_coach",
      role: "assistant",
      content: "你提到锁竞争，那发生死锁必须同时满足哪几个条件里的哪一条最容易打破？",
      citations: [],
      grounding: "insufficient",
      segments: [{ start: 0, end: 34, status: "uncited" }],
      stopReason: "stop",
      mode: "coach",
      coachMeta: {
        stage: "probe",
        nextStage: "probe",
        action: "answer",
        revealCitations: false,
        stuckCount: 1,
        hintCount: 0,
        usedEscapeHatch: false,
      },
      createdAt: "2026-12-03T00:00:00.000Z",
    })!;

    const revealedMsg = toUiMessage({
      id: "m_coach_reveal",
      sessionId: "s_coach",
      role: "assistant",
      content: "完整复盘：死锁需要互斥、持有并等待、不可剥夺与循环等待。",
      citations: [
        {
          chunkId: "ch_deadlock",
          documentId: "doc_os",
          courseId: studyCourse.id,
          documentTitle: "os/deadlock.md",
          pageStart: 1,
          pageEnd: 1,
          quote: "死锁需要互斥、持有并等待、不可剥夺与循环等待",
        },
      ],
      grounding: "grounded",
      segments: [{ start: 0, end: 27, status: "cited", chunkIds: ["ch_deadlock"] }],
      stopReason: "stop",
      mode: "coach",
      coachMeta: {
        stage: "revealed",
        nextStage: "revealed",
        action: "reveal",
        revealCitations: true,
        stuckCount: 1,
        hintCount: 0,
        usedEscapeHatch: true,
        outcome: "revealed",
      },
      createdAt: "2026-12-03T00:01:00.000Z",
    })!;

    const activeCoachHtml = renderToStaticMarkup(
      createElement(ChatPanel, {
        course: studyCourse,
        messages: [hiddenMsg, revealedMsg],
        streaming: true,
        phase: "critiquing",
        error: null,
        loading: false,
        draft: "",
        chatMode: "coach",
        onChatModeChange: () => undefined,
        coachState: {
          stage: "probe",
          stuckCount: 1,
          hintCount: 0,
          stretchCount: 0,
          usedEscapeHatch: false,
          outcome: null,
          revealCitations: false,
        },
        onCoachAction: () => undefined,
        onDraftChange: () => undefined,
        onSend: () => undefined,
        onStop: () => undefined,
        onNewSession: () => undefined,
        onPickPrompt: () => undefined,
      }),
    );

    expect(activeCoachHtml).not.toContain("八股面试");
    expect(activeCoachHtml).toContain("查阅");
    expect(activeCoachHtml).toContain("解题");
    expect(activeCoachHtml).toContain(">教练<");
    expect(activeCoachHtml).not.toContain("教练（模拟面试）");
    expect(activeCoachHtml).toContain("核验引导质量…");
    expect(activeCoachHtml).toContain("追问中");
    expect(activeCoachHtml).toContain("给点提示");
    expect(activeCoachHtml).toContain("直接看解析");
    // 隐藏引导消息绝不渲染“课件外 / 未验证”与“未引用课程资料”噪音标签
    expect(activeCoachHtml).not.toContain("课件外 / 未验证");
    expect(activeCoachHtml).not.toContain("未引用课程资料");
    // 揭晓复盘消息默认折叠引用摘要条，展开后正常展示引用 chip 与已揭晓解析结果
    expect(activeCoachHtml).toContain("引用来源（1 处）");
    expect(activeCoachHtml).toContain('aria-expanded="false"');
    const revealedExpandedHtml = renderToStaticMarkup(
      createElement(CitationChips, {
        groups: groupCitations(revealedMsg.citations),
        defaultExpanded: true,
      }),
    );
    expect(revealedExpandedHtml).toContain("os/deadlock.md");
    expect(activeCoachHtml).toContain("已揭晓解析");

    const finishedCoachHtml = renderToStaticMarkup(
      createElement(ChatPanel, {
        course: studyCourse,
        messages: [revealedMsg],
        streaming: false,
        phase: null,
        error: null,
        loading: false,
        draft: "",
        chatMode: "coach",
        onChatModeChange: () => undefined,
        coachState: {
          stage: "resolved",
          stuckCount: 0,
          hintCount: 0,
          stretchCount: 1,
          usedEscapeHatch: false,
          outcome: "verified_pass",
          revealCitations: true,
        },
        onCoachAction: () => undefined,
        onDraftChange: () => undefined,
        onSend: () => undefined,
        onStop: () => undefined,
        onNewSession: () => undefined,
        onPickPrompt: () => undefined,
      }),
    );
    expect(finishedCoachHtml).toContain("已通关");
    expect(finishedCoachHtml).toContain("独立通关");
    expect(finishedCoachHtml).toContain("重置/新题");
  });

  it("Sidebar 渲染纯学习课程列表且不含求职/八股标签（ADR-032）", () => {
    const normalCourse: Course = {
      ...studyCourse,
      id: "course_normal",
      name: "操作系统",
      domain: "course",
    };
    const html = renderToStaticMarkup(
      createElement(Sidebar, {
        courses: [normalCourse, studyCourse],
        detail: null,
        sessions: [],
        selectedCourseId: studyCourse.id,
        selectedSessionId: null,
        loadingCourses: false,
        loadingCourse: false,
        uploading: false,
        onSelectCourse: () => undefined,
        onSelectSession: () => undefined,
        onNewSession: () => undefined,
        onRenameSession: async () => true,
        onDeleteSession: async () => undefined,
        onCreateCourse: async () => true,
        onUpload: async () => undefined,
        onReindex: async () => undefined,
      }),
    );
    expect(html).not.toContain("八股面试");
    expect(html).not.toContain("八股");
    expect(html).toContain("操作系统");
    expect(html).toContain("数据库原理 · OS / DB");
  });
});

describe("P1-4.4 概念抽查绑定、SSE mastery_update 归约与会话认知摘要胶囊", () => {
  const course: Course = {
    id: "course_db",
    name: "数据库原理",
    description: null,
    domain: "course",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };

  it("toUiCoachState / reduceCoachSseEvent 正确同步 conceptId，reduceMasteryUpdateSseEvent 正确归约", () => {
    const persisted: CoachState = {
      sessionId: "s_1",
      courseId: course.id,
      stage: "probe",
      targetTopic: "MVCC ReadView 可见性",
      questionId: null,
      conceptId: "concept_mvcc",
      anchorChunkIds: ["ch_1"],
      stuckCount: 0,
      hintCount: 0,
      stretchCount: 0,
      usedEscapeHatch: false,
      lastOutcome: null,
      updatedAt: "2026-12-13T10:00:00.000Z",
    };
    const uiCoach = toUiCoachState(persisted);
    expect(uiCoach?.conceptId).toBe("concept_mvcc");

    const switchedCoach = reduceCoachSseEvent(uiCoach, {
      event: "coach_state",
      data: {
        stage: "diagnose",
        stuckCount: 0,
        hintCount: 0,
        stretchCount: 0,
        usedEscapeHatch: false,
        outcome: null,
        revealCitations: false,
        conceptId: "concept_btree",
      },
    });
    expect(switchedCoach?.conceptId).toBe("concept_btree");

    const afterDone = reduceCoachSseEvent(switchedCoach, {
      event: "done",
      data: {
        messageId: "m_1",
        grounding: "grounded",
        answer: "复盘总结",
        refused: false,
        mode: "coach",
        coachMeta: {
          stage: "stretch",
          nextStage: "resolved",
          action: "answer",
          revealCitations: true,
          stuckCount: 0,
          hintCount: 0,
          stretchCount: 1,
          usedEscapeHatch: false,
          outcome: "verified_pass",
        },
      },
    });
    expect(afterDone?.conceptId).toBe("concept_btree");
    expect(afterDone?.stage).toBe("resolved");

    const updatePayload: MasteryUpdateEventData = {
      conceptId: "concept_btree",
      conceptTitle: "B+ 树分裂",
      evidenceTier: "verified_pass",
      masteryLevel: "mastered",
      previousMasteryLevel: "developing",
      fsrsDue: "2026-12-17T10:00:00.000Z",
      scheduledDays: 4,
      retrievability: 1,
      usedEscapeHatch: false,
    };
    const reduced = reduceMasteryUpdateSseEvent(null, {
      event: "mastery_update",
      data: updatePayload,
    });
    expect(reduced).toEqual(updatePayload);
    // 非 mastery_update 事件保持原值不变
    expect(
      reduceMasteryUpdateSseEvent(reduced, { event: "token", data: { text: "hi" } }),
    ).toEqual(updatePayload);
  });

  it("ChatPanel 渲染可折叠会话认知记忆胶囊、气泡掌握变化徽标与教练栏抽查概念名", () => {
    const summary: SessionCognitiveSummary = {
      sessionId: "s_long",
      coveredUntilMessageId: "m_8",
      coveredMessageCount: 8,
      currentGoal: "搞懂 InnoDB RR 隔离级别下 MVCC 与间隙锁如何防止幻读",
      confirmedMastery: ["Undo Log 版本链结构"],
      exposedMisconceptions: ["误以为快照读会加间隙锁"],
      openQuestions: ["当前读与快照读在 RR 下的边界差异"],
      updatedAt: "2026-12-13T11:00:00.000Z",
    };

    const promotedUpdate: MasteryUpdateEventData = {
      conceptId: "c_mvcc",
      conceptTitle: "MVCC ReadView",
      evidenceTier: "verified_pass",
      masteryLevel: "mastered",
      previousMasteryLevel: "developing",
      fsrsDue: "2026-12-17T11:00:00.000Z",
      scheduledDays: 4,
      retrievability: 1,
      usedEscapeHatch: false,
    };

    const escapeUpdate: MasteryUpdateEventData = {
      conceptId: "c_gap",
      conceptTitle: "间隙锁",
      evidenceTier: "exposure",
      masteryLevel: "exposed",
      previousMasteryLevel: "exposed",
      fsrsDue: "2026-12-13T11:00:00.000Z",
      scheduledDays: 0,
      retrievability: 0.4,
      usedEscapeHatch: true,
    };

    const collapsedHtml = renderToStaticMarkup(
      createElement(ChatPanel, {
        course,
        messages: [
          {
            id: "m_ok",
            role: "assistant",
            content: "独立通关复盘。",
            citations: [],
            grounding: "grounded",
            mode: "coach",
            coachMeta: {
              stage: "resolved",
              nextStage: "resolved",
              action: "answer",
              revealCitations: true,
              stuckCount: 0,
              hintCount: 0,
              usedEscapeHatch: false,
              outcome: "verified_pass",
            },
            masteryUpdate: promotedUpdate,
            pending: false,
          },
          {
            id: "m_esc",
            role: "assistant",
            content: "完整解析已揭晓。",
            citations: [],
            grounding: "grounded",
            mode: "coach",
            coachMeta: {
              stage: "revealed",
              nextStage: "revealed",
              action: "reveal",
              revealCitations: true,
              stuckCount: 2,
              hintCount: 1,
              usedEscapeHatch: true,
              outcome: "revealed",
            },
            masteryUpdate: escapeUpdate,
            pending: false,
          },
        ],
        streaming: false,
        phase: null,
        error: null,
        loading: false,
        draft: "",
        chatMode: "coach",
        activeConceptTitle: "MVCC ReadView",
        sessionSummary: summary,
        onDraftChange: () => undefined,
        onSend: () => undefined,
        onStop: () => undefined,
        onNewSession: () => undefined,
        onPickPrompt: () => undefined,
      }),
    );

    expect(collapsedHtml).toContain("已压缩早期对话记忆（8 条）");
    expect(collapsedHtml).toContain('aria-expanded="false"');
    expect(collapsedHtml).not.toContain("误以为快照读会加间隙锁");
    expect(collapsedHtml).toContain("抽查：MVCC ReadView");
    expect(collapsedHtml).toContain("巩固中 → 已掌握 · 下次复习 4 天后");
    expect(collapsedHtml).toContain("mastery-update-promoted");
    expect(collapsedHtml).toContain("已记录逃生阀 · 今日重练");
    expect(collapsedHtml).toContain("mastery-update-escape");

    const expandedHtml = renderToStaticMarkup(
      createElement(ChatPanel, {
        course,
        messages: [],
        streaming: false,
        phase: null,
        error: null,
        loading: false,
        draft: "",
        sessionSummary: summary,
        defaultSummaryExpanded: true,
        onDraftChange: () => undefined,
        onSend: () => undefined,
        onStop: () => undefined,
        onNewSession: () => undefined,
        onPickPrompt: () => undefined,
      }),
    );

    expect(expandedHtml).toContain('aria-expanded="true"');
    expect(expandedHtml).toContain("搞懂 InnoDB RR 隔离级别下 MVCC 与间隙锁如何防止幻读");
    expect(expandedHtml).toContain("Undo Log 版本链结构");
    expect(expandedHtml).toContain("误以为快照读会加间隙锁");
    expect(expandedHtml).toContain("当前读与快照读在 RR 下的边界差异");
  });
});

describe("P1.5 Stage 3 视觉焕新、双主题、本地 KaTeX、嵌套列表与行内 [1] 引用角标（I-41 / I-42 / ADR-026）", () => {
  const course: Course = {
    id: "course_ml",
    name: "机器学习",
    description: "统计学习与优化基础",
    domain: "course",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };

  it("本地 KaTeX 渲染行内与块级公式（$...$ / \\(...\\) / $$...$$ / \\[...\\]），流式半截与异常公式安全回退且不误伤货币", () => {
    const md = [
      "行内公式 $L(\\theta) = \\frac{1}{2}\\|y - X\\theta\\|_2^2$ 与 \\(E = mc^2\\)。",
      "",
      "价格 $10 和 $20 应保持普通文本。",
      "",
      "$$",
      "\\nabla_\\theta L(\\theta) = -X^\\top (y - X\\theta)",
      "$$",
      "",
      "\\[ \\sum_{i=1}^n x_i = S \\]",
    ].join("\n");

    const html = renderMd(md);
    expect(html).toContain('data-math-mode="inline"');
    expect(html).toContain('data-math-mode="display"');
    expect(html).toContain("class=\"katex\"");
    expect(html).toContain("class=\"katex-display\"");
    expect(html).toContain("价格 $10 和 $20 应保持普通文本。");

    // 流式半截未闭合公式不崩溃、完整保留可读文本
    const streamingInline = renderMd("正在推导 $L(\\theta) = \\frac{1}{2");
    expect(streamingInline).toContain("正在推导 $L(\\theta) = \\frac{1}{2");

    const streamingBlock = renderMd("推导如下：\n\n$$\n\\sum_{i=1}^n x_i");
    expect(streamingBlock).toContain("md-math-pending");
    expect(streamingBlock).toContain("\\sum_{i=1}^n x_i");

    // 非法 LaTeX 语法在 throwOnError: false 下安全返回而不抛异常
    expect(() => renderMd("错误公式 $\\frac{1}{$ 与正常文字")).not.toThrow();
    expect(renderMathToHtml("x^2 + y^2", false)).toContain("katex");
    expect(renderMathToHtml("   ", false)).toBeNull();
  });

  it("递归缩进嵌套列表完整保留多层 <ul> / <ol> 层级结构", () => {
    const md = [
      "- 一级无序 A",
      "  - 二级无序 A1",
      "    1. 三级有序 A1-1",
      "    2. 三级有序 A1-2",
      "  - 二级无序 A2",
      "- 一级无序 B",
    ].join("\n");

    const html = renderMd(md);
    expect(html).toContain('<ul class="md-list">');
    expect(html).toContain('<ul class="md-list md-list-nested">');
    expect(html).toContain('<ol class="md-list md-list-nested" start="1">');
    expect(html).toContain("<li>三级有序 A1-1</li>");
    expect(html).toContain("<li>三级有序 A1-2</li>");
    // 确认三级有序列表嵌套在二级项内而非被拍扁到顶层
    expect(html).toContain("二级无序 A1<ol class=\"md-list md-list-nested\" start=\"1\">");
  });

  it("正文行内 [1][2] 引用角标按 offsets 精准插入，不破坏公式/代码块，并与底部来源序号一致", () => {
    const content =
      "更新规则为 $w \\leftarrow w - \\eta \\nabla L$。并且步长由学习率控制。\n\n课件外补充说明：工程上常结合余弦退火调整步长。";
    const offset1 = "更新规则为 $w \\leftarrow w - \\eta \\nabla L$。".length;
    const offset2 = "更新规则为 $w \\leftarrow w - \\eta \\nabla L$。并且步长由学习率控制。".length;
    const seg1End = offset2;

    const citations: Citation[] = [
      {
        chunkId: "ch_1",
        documentId: "doc_1",
        courseId: course.id,
        documentTitle: "03_梯度下降.pdf",
        pageStart: 4,
        pageEnd: 4,
        quote: "沿负梯度方向迭代更新参数",
        offsets: [offset1],
      },
      {
        chunkId: "ch_2",
        documentId: "doc_1",
        courseId: course.id,
        documentTitle: "03_梯度下降.pdf",
        pageStart: 7,
        pageEnd: 7,
        quote: "学习率控制每一步更新的步长",
        offsets: [offset2],
      },
    ];

    const groups = groupCitations(citations);
    const placements = buildInlineCitationPlacements(citations, groups);
    expect(placements).toHaveLength(2);
    expect(placements[0]?.markers[0]?.index).toBe(1);
    expect(placements[1]?.markers[0]?.index).toBe(2);

    // 偏移若误落入行内公式内部，injectCitationSentinels 会安全吸附到公式闭合之后
    const insideMathOffset = "更新规则为 $w \\left".length;
    const snapped = injectCitationSentinels(content, [
      {
        offset: insideMathOffset,
        markers: placements[0]!.markers,
      },
    ]);
    const snappedHtml = renderToStaticMarkup(
      createElement(MarkdownContent, {
        content,
        inlineCitations: [{ offset: insideMathOffset, markers: placements[0]!.markers }],
      }),
    );
    expect(snapped.text).toContain("$w \\leftarrow w - \\eta \\nabla L$\uE000CITE:0\uE001");
    expect(snappedHtml).toContain("class=\"katex\"");
    expect(snappedHtml).toContain('data-cite-index="1"');

    // 分段裁剪偏移校验
    expect(sliceInlinePlacements(placements, 0, seg1End)).toHaveLength(2);
    expect(sliceInlinePlacements(placements, seg1End + 2, content.length)).toEqual([]);

    // ChatPanel 整条消息端到端渲染：行内角标 + 悬浮摘句预览 + 底部编号来源 + 复制按钮
    const html = renderToStaticMarkup(
      createElement(ChatPanel, {
        course,
        messages: [
          {
            id: "m_inline_cite",
            role: "assistant",
            content,
            citations,
            grounding: "partial",
            segments: [
              { start: 0, end: seg1End, status: "cited", chunkIds: ["ch_1", "ch_2"] },
              { start: seg1End + 2, end: content.length, status: "uncited" },
            ],
            pending: false,
          },
        ],
        streaming: false,
        phase: null,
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

    expect(html).toContain('data-cite-index="1">[1]</button>');
    expect(html).toContain('data-cite-index="2">[2]</button>');
    expect(html).toContain("inline-cite-popover");
    expect(html).toContain("沿负梯度方向迭代更新参数");
    expect(html).toContain("学习率控制每一步更新的步长");
    expect(html).toContain("引用来源（2 处）");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('<span class="citation-chip-index">1</span>');

    const expandedCitationsHtml = renderToStaticMarkup(
      createElement(CitationChips, {
        groups,
        defaultExpanded: true,
      }),
    );
    expect(expandedCitationsHtml).toContain('<span class="citation-chip-index">1</span>');
    expect(expandedCitationsHtml).toContain('<span class="citation-chip-index">2</span>');
    expect(html).toContain("class=\"katex\"");
    expect(html).toContain("aria-label=\"复制回答\"");
    // 顶部模式说明书废话已移除
    expect(html).not.toContain("原文优先：优先依据课件并附页码引用");
  });

  it("双主题 Warm Paper / Obsidian Ink 持久化与解析正确", () => {
    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };

    expect(readStoredTheme(fakeStorage)).toBe("system");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("system", true)).toBe("dark");
    expect(toggleResolvedTheme("light")).toBe("dark");
    expect(toggleResolvedTheme("dark")).toBe("light");

    writeStoredTheme("dark", fakeStorage);
    expect(store.get(THEME_STORAGE_KEY)).toBe("dark");
    expect(readStoredTheme(fakeStorage)).toBe("dark");
    expect(resolveTheme("dark", false)).toBe("dark");
  });

  it("去彩虹药丸规范与词界摘要截断：就绪 PDF 隐去绿药丸，右侧依据按词界截断并提供展开按钮", () => {
    const readyDoc = {
      id: "doc_1",
      courseId: course.id,
      title: "01_Introduction.pdf",
      kind: "pdf" as const,
      sourcePath: "c/raw/1.pdf",
      status: "ready" as const,
      activeVersion: 1,
      pageCount: 46,
      error: null,
      warning: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    const sidebarHtml = renderToStaticMarkup(
      createElement(Sidebar, {
        courses: [course],
        detail: { course, documents: [readyDoc] },
        sessions: [],
        selectedCourseId: course.id,
        selectedSessionId: null,
        loadingCourses: false,
        loadingCourse: false,
        uploading: false,
        onSelectCourse: () => undefined,
        onSelectSession: () => undefined,
        onNewSession: () => undefined,
        onRenameSession: async () => true,
        onDeleteSession: async () => undefined,
        onCreateCourse: async () => true,
        onUpload: async () => undefined,
        onReindex: async () => undefined,
      }),
    );
    expect(sidebarHtml).toContain("course-switcher-trigger");
    expect(sidebarHtml).toContain("46p");
    expect(sidebarHtml).not.toContain("已就绪");

    // I-27：英文长片段按词界截断不腰斩单词
    const longEnglish =
      "Buffer pool management ensures that frequently accessed pages remain resident in main memory while minimizing random disk operations across concurrent database transactions using sophisticated replacement policies like LRU-K and clock sweep algorithms in modern relational storage engines.";
    const formatted = formatSourceSnippet(longEnglish, 140);
    expect(formatted.truncated).toBe(true);
    expect(formatted.text.endsWith("…")).toBe(true);
    expect(formatted.text.length).toBeLessThanOrEqual(141);
    // 截断点后的最后一个词是完整英文单词
    const lastWord = formatted.text.slice(0, -1).split(/\s+/u).pop() ?? "";
    expect(longEnglish.split(/\s+/u)).toContain(lastWord);

    const sourcesHtml = renderToStaticMarkup(
      createElement(SourcesPanel, {
        sources: [
          {
            chunkId: "ch_long",
            documentId: "doc_1",
            courseId: course.id,
            documentTitle: "01_Introduction.pdf",
            pageStart: 2,
            pageEnd: 2,
            text: longEnglish,
            score: 0.9,
            matchedBy: "rerank",
          },
        ],
        active: false,
        activeTab: "sources",
      }),
    );
    // 右栏四标签精简为 2 字短签，且去除常驻免责脚注
    expect(sourcesHtml).toContain("<span>依据</span>");
    expect(sourcesHtml).toContain("<span>原文</span>");
    expect(sourcesHtml).toContain("<span>笔记</span>");
    expect(sourcesHtml).toContain("<span>复习</span>");
    expect(sourcesHtml).not.toContain("sources-note");
    expect(sourcesHtml).toContain(">展开<");
  });
});

describe("P1.5 Stage 4：范围聚焦、Ctrl+V 贴图、实录推荐关联与资产管理（ADR-027）", () => {
  const course: Course = {
    id: "course_s4",
    name: "数据库系统",
    description: "CMU 15-445",
    domain: "course",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };

  const docPdf1: Document = {
    id: "doc_pdf_1",
    courseId: course.id,
    title: "01_Relational_Model.pdf",
    kind: "pdf",
    sourcePath: "courses/course_s4/raw/01.pdf",
    pageCount: 30,
    status: "ready",
    activeVersion: 1,
    summaryStatus: "ready",
    summaryError: null,
    error: null,
    warning: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };

  const docPdf2: Document = {
    id: "doc_pdf_2",
    courseId: course.id,
    title: "02_Storage_Engine.pdf",
    kind: "pdf",
    sourcePath: "courses/course_s4/raw/02.pdf",
    pageCount: 46,
    status: "ready",
    activeVersion: 1,
    summaryStatus: "none",
    summaryError: null,
    error: null,
    warning: null,
    createdAt: "2026-12-02T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
  };

  const docTranscript: Document = {
    id: "doc_tr_2",
    courseId: course.id,
    title: "lec02_transcript",
    kind: "transcript",
    sourcePath: "courses/course_s4/raw/lec02.txt",
    pageCount: 1,
    status: "ready",
    activeVersion: 1,
    linkedDocumentId: null,
    error: null,
    warning: null,
    createdAt: "2026-12-03T00:00:00.000Z",
    updatedAt: "2026-12-03T00:00:00.000Z",
  };

  it("toggleScopedDocumentId 与 resolveEffectiveDocumentIds 正确切换并过滤已删文档", () => {
    const afterAdd = toggleScopedDocumentId([], "doc_pdf_1");
    expect(afterAdd).toEqual(["doc_pdf_1"]);
    const afterAddSecond = toggleScopedDocumentId(afterAdd, "doc_pdf_2");
    expect(afterAddSecond).toEqual(["doc_pdf_1", "doc_pdf_2"]);
    const afterRemove = toggleScopedDocumentId(afterAddSecond, "doc_pdf_1");
    expect(afterRemove).toEqual(["doc_pdf_2"]);

    expect(resolveEffectiveDocumentIds([], [docPdf1, docPdf2])).toBeUndefined();
    expect(resolveEffectiveDocumentIds(["doc_deleted"], [docPdf1, docPdf2])).toBeUndefined();
    expect(resolveEffectiveDocumentIds(["doc_pdf_2", "doc_deleted"], [docPdf1, docPdf2])).toEqual([
      "doc_pdf_2",
    ]);
  });

  it("ChatPanel 渲染文档范围聚焦胶囊、一键锁定当前预览课件、页码上下文与 Ctrl+V 贴图缩略图状态流", () => {
    const scopedHtml = renderToStaticMarkup(
      createElement(ChatPanel, {
        course,
        messages: [],
        streaming: false,
        phase: null,
        error: null,
        loading: false,
        draft: "",
        chatMode: "chat",
        scopedDocuments: [docPdf2],
        pageContextChip: {
          documentId: docPdf2.id,
          documentTitle: docPdf2.title,
          page: 12,
          label: "问第 12 页 · 02_Storage_Engine.pdf",
        },
        questionAttachment: {
          id: "att_1",
          filename: "hw2_prob3.png",
          previewUrl: "blob:preview-1",
          status: "parsing",
        },
        onUploadQuestion: async () => undefined,
        onRemoveScopeDocument: () => undefined,
        onClearScope: () => undefined,
        onClearPageContext: () => undefined,
        onRemoveQuestionAttachment: () => undefined,
        onDraftChange: () => undefined,
        onSend: () => undefined,
        onStop: () => undefined,
        onNewSession: () => undefined,
        onPickPrompt: () => undefined,
      }),
    );

    expect(scopedHtml).toContain("仅问《02_Storage_Engine.pdf》");
    expect(scopedHtml).toContain("切回全课程");
    expect(scopedHtml).toContain("问第 12 页 · 02_Storage_Engine.pdf");
    expect(scopedHtml).toContain("hw2_prob3.png");
    expect(scopedHtml).toContain("OCR 解析题干中…");
    expect(scopedHtml).toContain("贴图/题干");

    // 未聚焦但右侧打开了预览文档时，展示一键「仅问当前预览」提示按钮；且展示已识别回填状态
    const suggestHtml = renderToStaticMarkup(
      createElement(ChatPanel, {
        course,
        messages: [],
        streaming: false,
        phase: null,
        error: null,
        loading: false,
        draft: "",
        chatMode: "chat",
        scopedDocuments: [],
        previewDocument: { id: docPdf1.id, title: docPdf1.title },
        questionAttachment: {
          id: "att_2",
          filename: "hw2_prob3.png",
          previewUrl: null,
          status: "ready",
          questionId: "q_1",
        },
        onFocusPreviewDocument: () => undefined,
        onDraftChange: () => undefined,
        onSend: () => undefined,
        onStop: () => undefined,
        onNewSession: () => undefined,
        onPickPrompt: () => undefined,
      }),
    );
    expect(suggestHtml).toContain("仅问当前预览《01_Relational_Model.pdf》");
    expect(suggestHtml).toContain("已解析回填");
  });

  it("extractQuestionFilesFromTransfer 正确从剪贴板与拖拽载荷识别图片与 PDF 题目文件", () => {
    const imgFile = new File([new Uint8Array([1, 2, 3])], "clip.png", { type: "image/png" });
    const pdfFile = new File([new Uint8Array([4, 5, 6])], "exam.pdf", { type: "application/pdf" });
    const txtFile = new File(["hello"], "note.txt", { type: "text/plain" });

    // 剪贴板仅识别图片（imagesOnly: true）
    const pasted = extractQuestionFilesFromTransfer(
      {
        items: [
          { kind: "string", type: "text/plain", getAsFile: () => null },
          { kind: "file", type: "image/png", getAsFile: () => imgFile },
          { kind: "file", type: "application/pdf", getAsFile: () => pdfFile },
        ],
      },
      { imagesOnly: true },
    );
    expect(pasted).toEqual([imgFile]);

    // 拖拽输入舱同时接受图片与 PDF，过滤无关文本
    const dropped = extractQuestionFilesFromTransfer({
      files: [txtFile, pdfFile, imgFile],
    });
    expect(dropped).toEqual([pdfFile, imgFile]);
  });

  it("recommendLinkedPdf 按文件名章节序号或关键词自动推荐关联主课件 PDF（I-45）", () => {
    const pdfs = [docPdf1, docPdf2];
    expect(recommendLinkedPdf("lec02_audio_notes.srt", pdfs)?.id).toBe("doc_pdf_2");
    expect(recommendLinkedPdf("第1讲课堂实录.txt", pdfs)?.id).toBe("doc_pdf_1");
    expect(recommendLinkedPdf("storage_engine_talk.txt", pdfs)?.id).toBe("doc_pdf_2");
    expect(recommendLinkedPdf("guest_random_talk.txt", pdfs)).toBeNull();
  });

  it("filterUploadableDocuments 与 Sidebar 渲染可点击预览、章节导览、范围勾选、批量上传与删改关联操作", () => {
    const valid = filterUploadableDocuments([
      new File(["a"], "lec1.pdf"),
      new File(["b"], "notes.md"),
      new File(["c"], "skip.exe"),
    ]);
    expect(valid.map((f) => f.name)).toEqual(["lec1.pdf", "notes.md"]);

    const html = renderToStaticMarkup(
      createElement(Sidebar, {
        courses: [course],
        detail: { course, documents: [docPdf1, docPdf2, docTranscript] },
        sessions: [],
        selectedCourseId: course.id,
        selectedSessionId: null,
        loadingCourses: false,
        loadingCourse: false,
        uploading: false,
        activePreviewDocumentId: docPdf1.id,
        scopedDocumentIds: [docPdf2.id],
        onSelectCourse: () => undefined,
        onSelectSession: () => undefined,
        onNewSession: () => undefined,
        onRenameSession: async () => true,
        onDeleteSession: async () => undefined,
        onCreateCourse: async () => true,
        onUpdateCourse: async () => true,
        onDeleteCourse: async () => undefined,
        onUpload: async () => undefined,
        onUploadBatch: async () => undefined,
        onPreviewDocument: () => undefined,
        onToggleScopeDocument: () => undefined,
        onClearScope: () => undefined,
        onUpdateDocument: async () => true,
        onDeleteDocument: async () => undefined,
        onReindex: async () => undefined,
        onReindexAllDocuments: async () => undefined,
      }),
    );

    expect(html).toContain("multiple");
    expect(html).toContain("active-preview");
    expect(html).toContain("已聚焦 1 份资料");
    expect(html).toContain("章节导览");
    expect(html).toContain("关联课件");
    expect(html).toContain("重命名文档 01_Relational_Model.pdf");
    expect(html).toContain("删除文档 01_Relational_Model.pdf");
    expect(html).toContain("全部重建");
  });

  it("ADR-031 / I-47, I-49, I-51：PDF 题目页码范围切换、资料排序折叠与多课件实录标签", () => {
    const parsingPdfHtml = renderToStaticMarkup(
      createElement(ChatPanel, {
        course,
        messages: [],
        streaming: false,
        phase: null,
        error: null,
        loading: false,
        draft: "",
        chatMode: "solve",
        questionAttachment: {
          id: "att_pdf_1",
          filename: "midterm.pdf",
          previewUrl: null,
          status: "parsing",
          fileKind: "pdf",
        },
        onDraftChange: () => undefined,
        onSend: () => undefined,
        onStop: () => undefined,
        onNewSession: () => undefined,
        onPickPrompt: () => undefined,
      }),
    );
    expect(parsingPdfHtml).toContain("正在提取 PDF 题干…");

    const readyPdfHtml = renderToStaticMarkup(
      createElement(ChatPanel, {
        course,
        messages: [],
        streaming: false,
        phase: null,
        error: null,
        loading: false,
        draft: "",
        chatMode: "solve",
        questionAttachment: {
          id: "att_pdf_2",
          filename: "midterm.pdf",
          previewUrl: null,
          status: "ready",
          questionId: "q_pdf_1",
          fileKind: "pdf",
          pageStart: 1,
          pageEnd: 2,
          pageCount: 6,
        },
        onReparseQuestionPdf: async () => undefined,
        onDraftChange: () => undefined,
        onSend: () => undefined,
        onStop: () => undefined,
        onNewSession: () => undefined,
        onPickPrompt: () => undefined,
      }),
    );
    expect(readyPdfHtml).toContain("已提取 p.1–2 / 6p");
    expect(readyPdfHtml).toContain("切换题目 PDF 页码范围");

    const unsorted: Document[] = [
      { ...docPdf1, id: "d_9", title: "09_B.pdf", createdAt: "2026-12-03T00:00:00.000Z" },
      { ...docPdf1, id: "d_10", title: "10_C.pdf", createdAt: "2026-12-01T00:00:00.000Z" },
      { ...docPdf1, id: "d_8", title: "08_A.pdf", createdAt: "2026-12-02T00:00:00.000Z" },
    ];
    expect(sortCourseDocuments(unsorted, "name").map((d) => d.title)).toEqual([
      "08_A.pdf",
      "09_B.pdf",
      "10_C.pdf",
    ]);
    expect(sortCourseDocuments(unsorted, "created").map((d) => d.title)).toEqual([
      "10_C.pdf",
      "08_A.pdf",
      "09_B.pdf",
    ]);

    const autoTranscript: Document = {
      ...docTranscript,
      id: "doc_tr_auto",
      title: "自动对齐实录",
      linkedDocumentId: null,
      alignmentMode: "auto",
    };
    const multiTranscript: Document = {
      ...docTranscript,
      id: "doc_tr_multi",
      title: "多课件实录",
      linkedDocumentId: null,
      alignmentMode: "multi",
      linkedDocumentIds: [docPdf1.id, docPdf2.id],
    };

    const expandedSidebarHtml = renderToStaticMarkup(
      createElement(Sidebar, {
        courses: [course],
        detail: { course, documents: [docPdf1, docPdf2, autoTranscript, multiTranscript] },
        sessions: [],
        selectedCourseId: course.id,
        selectedSessionId: null,
        loadingCourses: false,
        loadingCourse: false,
        uploading: false,
        activePreviewDocumentId: null,
        scopedDocumentIds: [],
        onSelectCourse: () => undefined,
        onSelectSession: () => undefined,
        onNewSession: () => undefined,
        onRenameSession: async () => true,
        onDeleteSession: async () => undefined,
        onCreateCourse: async () => true,
        onUpdateCourse: async () => true,
        onDeleteCourse: async () => undefined,
        onUpload: async () => undefined,
        onPreviewDocument: () => undefined,
        onToggleScopeDocument: () => undefined,
        onClearScope: () => undefined,
        onUpdateDocument: async () => true,
        onDeleteDocument: async () => undefined,
        onReindex: async () => undefined,
      }),
    );
    expect(expandedSidebarHtml).toContain("实录 · 自动对齐全部课件");
    expect(expandedSidebarHtml).toContain("实录 · 关联 2 份课件");

    const collapsedSidebarHtml = renderToStaticMarkup(
      createElement(Sidebar, {
        courses: [course],
        detail: { course, documents: [docPdf1, docPdf2] },
        sessions: [],
        selectedCourseId: course.id,
        selectedSessionId: null,
        loadingCourses: false,
        loadingCourse: false,
        uploading: false,
        defaultDocsCollapsed: true,
        activePreviewDocumentId: null,
        scopedDocumentIds: [],
        onSelectCourse: () => undefined,
        onSelectSession: () => undefined,
        onNewSession: () => undefined,
        onRenameSession: async () => true,
        onDeleteSession: async () => undefined,
        onCreateCourse: async () => true,
        onUpdateCourse: async () => true,
        onDeleteCourse: async () => undefined,
        onUpload: async () => undefined,
        onPreviewDocument: () => undefined,
        onToggleScopeDocument: () => undefined,
        onClearScope: () => undefined,
        onUpdateDocument: async () => true,
        onDeleteDocument: async () => undefined,
        onReindex: async () => undefined,
      }),
    );
    expect(collapsedSidebarHtml).not.toContain("01_Relational_Model.pdf");
    expect(collapsedSidebarHtml).toContain("上传");
  });
});
