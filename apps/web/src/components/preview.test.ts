import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type {
  ChunkHit,
  Concept,
  Document,
  DocumentSummariesResponse,
  DocumentSummaryNode,
} from "@study-agent/shared";
import type { PDFDocumentProxy } from "pdfjs-dist";

import { PdfDocumentCache } from "../api/pdf-cache";
import type { PreviewTarget } from "../types";
import { shouldStartNewCoachSession } from "../App";
import {
  aggregateSectionMastery,
  applyPdfTextLayerHighlight,
  buildAskPagePrompt,
  buildCoachPagePrompt,
  buildSectionActionPrompt,
  buildSelectionPrompt,
  DocumentPreviewPanel,
  isSparsePageForCoach,
  parseTranscriptPreviewSections,
  resolvePreviewTargetFromCitation,
  resolvePreviewTargetFromDocument,
  resolvePreviewTargetFromSource,
} from "./DocumentPreviewPanel";
import { MarkdownContent } from "./MarkdownContent";
import { SourcesPanel } from "./SourcesPanel";

interface FakePdfDoc {
  numPages: number;
  destroyed: boolean;
  destroy(): void;
}

function makeFakePdf(numPages = 10): FakePdfDoc {
  const doc: FakePdfDoc = {
    numPages,
    destroyed: false,
    destroy() {
      doc.destroyed = true;
    },
  };
  return doc;
}

describe("PdfDocumentCache（同文档复用与生命周期释放）", () => {
  it("同文档多次 get 复用同一个 PDFDocumentProxy，不重复触发下载", async () => {
    const loader = vi.fn(async (_id: string) => makeFakePdf(12));
    const cache = new PdfDocumentCache<FakePdfDoc>(loader);

    const first = await cache.get("doc_1");
    const second = await cache.get("doc_1");
    expect(second).toBe(first);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(cache.has("doc_1")).toBe(true);
  });

  it("并发请求同一 documentId 时合并为单次下载", async () => {
    let resolveLoad: ((doc: FakePdfDoc) => void) | null = null;
    const loader = vi.fn(
      () =>
        new Promise<FakePdfDoc>((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const cache = new PdfDocumentCache<FakePdfDoc>(loader);

    const p1 = cache.get("doc_concurrent");
    const p2 = cache.get("doc_concurrent");
    expect(loader).toHaveBeenCalledTimes(1);

    const fake = makeFakePdf(5);
    resolveLoad!(fake);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(fake);
    expect(r2).toBe(fake);
  });

  it("下载失败不污染缓存，重试时可重新拉取", async () => {
    const loader = vi
      .fn<(id: string) => Promise<FakePdfDoc>>()
      .mockRejectedValueOnce(new Error("网络超时"))
      .mockResolvedValueOnce(makeFakePdf(8));
    const cache = new PdfDocumentCache<FakePdfDoc>(loader);

    await expect(cache.get("doc_flaky")).rejects.toThrow("网络超时");
    expect(cache.has("doc_flaky")).toBe(false);

    const recovered = await cache.get("doc_flaky");
    expect(recovered.numPages).toBe(8);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("evict 与 clear 会销毁已加载实例，且 clear 后迟到的并发加载也会被立即释放", async () => {
    const docA = makeFakePdf(4);
    let resolvePending: ((doc: FakePdfDoc) => void) | null = null;
    const loader = vi.fn((id: string) => {
      if (id === "doc_a") return Promise.resolve(docA);
      return new Promise<FakePdfDoc>((resolve) => {
        resolvePending = resolve;
      });
    });
    const cache = new PdfDocumentCache<FakePdfDoc>(loader);

    await cache.get("doc_a");
    const inflightB = cache.get("doc_b");
    cache.clear();

    expect(docA.destroyed).toBe(true);
    expect(cache.has("doc_a")).toBe(false);

    const docB = makeFakePdf(6);
    resolvePending!(docB);
    await inflightB;
    expect(docB.destroyed).toBe(true);
    expect(cache.has("doc_b")).toBe(false);
  });
});

describe("MarkdownContent 摘句高亮（Stage 3）", () => {
  it("跨加粗/行内代码与标点差异精准插入 <mark> 高亮，同时保持安全转义", () => {
    const md = "核心结论：**有序日志**要求 `data_block` 先于元数据落盘！\n\n<script>alert(1)</script>";
    const html = renderToStaticMarkup(
      createElement(MarkdownContent, {
        content: md,
        highlightQuote: "有序日志要求 data_block 先于元数据落盘",
      }),
    );
    expect(html).toContain('class="quote-highlight" data-quote-hit="true"');
    expect(html).toContain("<mark class=\"quote-highlight\" data-quote-hit=\"true\">有序日志</mark>");
    expect(html).toContain("<mark class=\"quote-highlight\" data-quote-hit=\"true\">data_block</mark>");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("摘句未能定位时不产生 <mark>，正常渲染原文", () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownContent, {
        content: "这是 Markdown 原文内容。",
        highlightQuote: "一段不存在于当前页的摘句",
      }),
    );
    expect(html).not.toContain("<mark");
    expect(html).toContain("这是 Markdown 原文内容。");
  });
});

describe("applyPdfTextLayerHighlight（PDF 文本层纯 DOM 高亮）", () => {
  it("跨多个 span 插入 <mark class='pdf-quote-highlight'> 并在未命中时保持原状", () => {
    interface MockNode {
      nodeType: "text" | "element" | "fragment";
      tagName?: string;
      className?: string;
      dataset: Record<string, string>;
      textContent: string;
      children: MockNode[];
      appendChild(child: MockNode): MockNode;
      replaceChildren(...nodes: MockNode[]): void;
    }

    const createNode = (
      nodeType: MockNode["nodeType"],
      tagName?: string,
      text = "",
    ): MockNode => {
      const node: MockNode = {
        nodeType,
        tagName,
        className: "",
        dataset: {},
        textContent: text,
        children: [],
        appendChild(child: MockNode) {
          if (child.nodeType === "fragment") {
            node.children.push(...child.children);
          } else {
            node.children.push(child);
          }
          return child;
        },
        replaceChildren(...nodes: MockNode[]) {
          node.children = [];
          for (const item of nodes) {
            node.appendChild(item);
          }
        },
      };
      return node;
    };

    const previousDocument = globalThis.document;
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      writable: true,
      value: {
        createDocumentFragment: () => createNode("fragment"),
        createTextNode: (text: string) => createNode("text", undefined, text),
        createElement: (tag: string) => createNode("element", tag),
      },
    });

    try {
      const span1 = createNode("element", "span", "前言：有序日志");
      const span2 = createNode("element", "span", "要求数据块先于元数据落盘。尾部");
      const divs = [span1, span2] as unknown as HTMLElement[];

      const firstMark = applyPdfTextLayerHighlight(divs, "有序日志要求数据块先于元数据落盘");
      expect(firstMark).not.toBeNull();
      expect(span1.children.map((c) => `${c.tagName ?? "#text"}:${c.textContent}`)).toEqual([
        "#text:前言：",
        "mark:有序日志",
      ]);
      expect(span2.children.map((c) => `${c.tagName ?? "#text"}:${c.textContent}`)).toEqual([
        "mark:要求数据块先于元数据落盘",
        "#text:。尾部",
      ]);
      expect(span1.children[1]?.className).toBe("pdf-quote-highlight");
      expect(span1.children[1]?.dataset.quoteHit).toBe("true");

      const untouched = createNode("element", "span", "不相关的文本");
      const miss = applyPdfTextLayerHighlight(
        [untouched] as unknown as HTMLElement[],
        "完全不存在的摘句",
      );
      expect(miss).toBeNull();
      expect(untouched.children).toHaveLength(0);
    } finally {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        writable: true,
        value: previousDocument,
      });
    }
  });
});

describe("SourcesPanel 双标签与 DocumentPreviewPanel 渲染状态（Stage 3）", () => {
  const dummyCache = new PdfDocumentCache<PDFDocumentProxy>(() =>
    Promise.reject(new Error("SSR 中不会触发 PDF 下载")),
  );

  const docs: Document[] = [
    {
      id: "doc_pdf",
      courseId: "course_1",
      title: "08_存储系统.pdf",
      kind: "pdf",
      sourcePath: "courses/course_1/raw/08_storage.pdf",
      pageCount: 24,
      status: "ready",
      activeVersion: 1,
      error: null,
      warning: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
    {
      id: "doc_md",
      courseId: "course_1",
      title: "ml_notes.md",
      kind: "markdown",
      sourcePath: "courses/course_1/raw/ml_notes.md",
      pageCount: 1,
      status: "ready",
      activeVersion: 1,
      error: null,
      warning: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
  ];

  const sampleHit: ChunkHit = {
    chunkId: "doc_pdf_v1_001",
    documentId: "doc_pdf",
    courseId: "course_1",
    documentTitle: "08_存储系统.pdf",
    pageStart: 3,
    pageEnd: 3,
    sectionPath: "8.2 日志",
    text: "有序日志要求数据块先于元数据落盘。",
    score: 0.92,
    matchedBy: "rrf",
  };

  it("右侧栏支持「检索依据」与「原文预览」双标签，依据卡片提供预览入口", () => {
    const html = renderToStaticMarkup(
      createElement(SourcesPanel, {
        sources: [sampleHit],
        active: false,
        activeTab: "sources",
        documents: docs,
        pdfCache: dummyCache,
        onOpenSource: () => undefined,
      }),
    );
    expect(html).toContain("检索依据");
    expect(html).toContain("原文预览");
    expect(html).toContain("预览原文");
    expect(html).toContain("08_存储系统.pdf");
  });

  it("未选中引用时，原文预览标签渲染清晰空状态提示", () => {
    const html = renderToStaticMarkup(
      createElement(SourcesPanel, {
        sources: [],
        active: false,
        activeTab: "preview",
        previewTarget: null,
        documents: docs,
        pdfCache: dummyCache,
      }),
    );
    expect(html).toContain("点击回答中的引用标签或「检索依据」卡片");
  });

  it("PDF 预览态展示文档标题、多摘句切换条、翻页缩放工具栏与新窗口兜底链接", () => {
    const target: PreviewTarget = {
      documentId: "doc_pdf",
      documentTitle: "08_存储系统.pdf",
      kind: "pdf",
      page: 3,
      quotes: ["有序日志要求数据块先于元数据落盘", "写时复制保证元数据原子切换"],
      requestId: 1,
    };
    const html = renderToStaticMarkup(
      createElement(DocumentPreviewPanel, {
        target,
        documents: docs,
        pdfCache: dummyCache,
      }),
    );
    expect(html).toContain("08_存储系统.pdf");
    expect(html).toContain(">PDF<");
    expect(html).toContain('href="/api/documents/doc_pdf/file#page=3"');
    expect(html).toContain("新窗口打开原文件");
    expect(html).toContain("引用摘句");
    expect(html).toContain("有序日志要求数据块先于元数据落盘");
    expect(html).toContain("摘句 1");
    expect(html).toContain("摘句 2");
    expect(html).toContain("上一页");
    expect(html).toContain("下一页");
    expect(html).toContain("放大");
    expect(html).toContain("缩小");
  });

  it("Markdown 预览态展示 MARKDOWN 标识、固定摘句条与兜底链接，不渲染 PDF 缩放控件", () => {
    const target: PreviewTarget = {
      documentId: "doc_md",
      documentTitle: "ml_notes.md",
      kind: "markdown",
      page: 1,
      quotes: ["正则化通过惩罚参数范数防止过拟合"],
      requestId: 2,
    };
    const html = renderToStaticMarkup(
      createElement(DocumentPreviewPanel, {
        target,
        documents: docs,
        pdfCache: dummyCache,
      }),
    );
    expect(html).toContain("ml_notes.md");
    expect(html).toContain(">MARKDOWN<");
    expect(html).toContain("正则化通过惩罚参数范数防止过拟合");
    expect(html).toContain('href="/api/documents/doc_md/file#page=1"');
    expect(html).not.toContain("放大");
  });

  it("双源预览目标解析：对齐实录跳转主 PDF 第 N 页并附讲稿摘录，独立实录跳转转录稿自身（P1-2.4 / ADR-021）", () => {
    const alignedTarget = resolvePreviewTargetFromCitation(
      {
        key: "k1",
        documentId: "doc_tr_1",
        documentTitle: "第八讲课堂实录",
        pageStart: 6,
        pageEnd: 6,
        quotes: ["老师强调这里数据块必须先于元数据落盘"],
        count: 1,
        sourceKind: "transcript",
        alignedDocumentId: "doc_pdf",
        alignedDocumentTitle: "08_存储系统.pdf",
        timeStartSec: 80,
        timeEndSec: 125,
      },
      docs,
      10,
    );
    expect(alignedTarget).toEqual({
      documentId: "doc_pdf",
      documentTitle: "08_存储系统.pdf",
      page: 6,
      pageEnd: 6,
      quotes: [],
      kind: "pdf",
      transcriptExcerpt: {
        documentId: "doc_tr_1",
        documentTitle: "第八讲课堂实录",
        timeStartSec: 80,
        timeEndSec: 125,
        quote: "老师强调这里数据块必须先于元数据落盘",
      },
      requestId: 10,
    });

    const soloTarget = resolvePreviewTargetFromSource(
      {
        chunkId: "ch_solo",
        documentId: "doc_tr_solo",
        courseId: "course_1",
        documentTitle: "独立讲座实录",
        pageStart: 1,
        pageEnd: 1,
        text: "分布式事务中的两阶段提交协议讲解。",
        score: 0.88,
        matchedBy: "bm25",
        sourceKind: "transcript",
        timeStartSec: 15,
        timeEndSec: 45,
      },
      docs,
      11,
    );
    expect(soloTarget).toEqual({
      documentId: "doc_tr_solo",
      documentTitle: "独立讲座实录",
      page: 1,
      quotes: ["分布式事务中的两阶段提交协议讲解。"],
      kind: "transcript",
      requestId: 11,
    });

    // 渲染对齐实录联动预览态：顶部显示讲稿摘录与“查看实录全文”切换按钮
    const linkedHtml = renderToStaticMarkup(
      createElement(DocumentPreviewPanel, {
        target: alignedTarget,
        documents: docs,
        pdfCache: dummyCache,
        onOpenTranscript: () => undefined,
      }),
    );
    expect(linkedHtml).toContain("08_存储系统.pdf");
    expect(linkedHtml).toContain("课堂实录摘录");
    expect(linkedHtml).toContain("第八讲课堂实录");
    expect(linkedHtml).toContain("01:20–02:05");
    expect(linkedHtml).toContain("老师强调这里数据块必须先于元数据落盘");
    expect(linkedHtml).toContain("查看实录全文");

    // 渲染独立实录预览态：展示“课堂实录”徽标，不展示 PDF 缩放控件
    const soloHtml = renderToStaticMarkup(
      createElement(DocumentPreviewPanel, {
        target: soloTarget,
        documents: docs,
        pdfCache: dummyCache,
      }),
    );
    expect(soloHtml).toContain("独立讲座实录");
    expect(soloHtml).toContain(">课堂实录<");
    expect(soloHtml).not.toContain("放大");
  });
});

describe("P1.5 Stage 4：主动看课、W1 章节掌握度路径、长实录分段与反向提问（ADR-027）", () => {
  const dummyCache = new PdfDocumentCache<PDFDocumentProxy>(() =>
    Promise.reject(new Error("SSR 中不会触发 PDF 下载")),
  );

  const pdfDoc: Document = {
    id: "doc_pdf_s4",
    courseId: "course_1",
    title: "02_Storage_Engine.pdf",
    kind: "pdf",
    sourcePath: "courses/course_1/raw/02.pdf",
    pageCount: 20,
    status: "ready",
    activeVersion: 1,
    summaryStatus: "ready",
    summaryError: null,
    visionPages: [5],
    error: null,
    warning: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };

  function makeConcept(partial: Partial<Concept> & Pick<Concept, "id" | "title" | "masteryLevel">): Concept {
    return {
      courseId: "course_1",
      slug: partial.id,
      description: null,
      documentId: pdfDoc.id,
      sourceSummaryId: null,
      chunkIds: [],
      prerequisites: [],
      documentTitle: pdfDoc.title,
      pageStart: null,
      pageEnd: null,
      fsrs: {
        state: 0,
        due: null,
        stability: 0,
        difficulty: 0,
        elapsedDays: 0,
        scheduledDays: 0,
        learningSteps: 0,
        reps: 0,
        lapses: 0,
        lastReview: null,
      },
      retrievability: null,
      lastEvidenceTier: null,
      lastEvidenceAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      ...partial,
    };
  }

  const sections: DocumentSummaryNode[] = [
    {
      id: "sum_sec_1",
      documentId: pdfDoc.id,
      courseId: "course_1",
      version: 1,
      level: "section",
      ordinal: 1,
      title: "页式存储与 Slotted Page",
      pageStart: 1,
      pageEnd: 5,
      text: "- Slotted Page 用页头槽数组与页尾记录区相向增长。",
      citations: [],
      chunkIds: ["ch_1", "ch_2"],
      createdAt: "2026-12-01T00:00:00.000Z",
    },
    {
      id: "sum_sec_2",
      documentId: pdfDoc.id,
      courseId: "course_1",
      version: 1,
      level: "section",
      ordinal: 2,
      title: "LSM-Tree 与 Compaction",
      pageStart: 6,
      pageEnd: 12,
      text: "- LSM-Tree 通过顺序追加写减少随机 IO。",
      citations: [],
      chunkIds: ["ch_6", "ch_7"],
      createdAt: "2026-12-01T00:00:00.000Z",
    },
    {
      id: "sum_sec_3",
      documentId: pdfDoc.id,
      courseId: "course_1",
      version: 1,
      level: "section",
      ordinal: 3,
      title: "Buffer Pool 替换策略",
      pageStart: 13,
      pageEnd: 20,
      text: "- LRU-K 通过记录最近 K 次访问抵抗顺序扫描污染。",
      citations: [],
      chunkIds: ["ch_13"],
      createdAt: "2026-12-01T00:00:00.000Z",
    },
  ];

  const summaries: DocumentSummariesResponse = {
    documentId: pdfDoc.id,
    activeVersion: 1,
    summaryStatus: "ready",
    summaryError: null,
    documentOverview: {
      id: "sum_doc",
      documentId: pdfDoc.id,
      courseId: "course_1",
      version: 1,
      level: "document",
      ordinal: 0,
      title: "整章概览",
      pageStart: 1,
      pageEnd: 20,
      text: "本章系统介绍页式存储、LSM-Tree 与缓冲池管理。",
      citations: [],
      chunkIds: ["ch_1", "ch_6", "ch_13"],
      createdAt: "2026-12-01T00:00:00.000Z",
    },
    sections,
  };

  it("resolvePreviewTargetFromDocument 将左侧任意文档直接转为可预览目标（支持 openOutline）", () => {
    const target = resolvePreviewTargetFromDocument(pdfDoc, 7, { page: 5, openOutline: true });
    expect(target).toEqual({
      documentId: pdfDoc.id,
      documentTitle: pdfDoc.title,
      page: 5,
      quotes: [],
      kind: "pdf",
      openOutline: true,
      requestId: 7,
    });
  });

  it("aggregateSectionMastery 按页码区间/chunkIds/sourceSummaryId 聚合掌握度状态（已掌握/学习中/未学/空）", () => {
    const concepts: Concept[] = [
      makeConcept({ id: "c1", title: "Slotted Page", masteryLevel: "mastered", pageStart: 2, pageEnd: 3 }),
      makeConcept({ id: "c2", title: "MemTable", masteryLevel: "developing", chunkIds: ["ch_6"] }),
      makeConcept({ id: "c3", title: "Compaction", masteryLevel: "mastered", pageStart: 10, pageEnd: 11 }),
      makeConcept({ id: "c4", title: "LRU-K", masteryLevel: "unseen", sourceSummaryId: "sum_sec_3" }),
    ];

    expect(aggregateSectionMastery(sections[0]!, concepts)).toMatchObject({
      total: 1,
      masteredCount: 1,
      status: "mastered",
      label: "已掌握",
    });
    expect(aggregateSectionMastery(sections[1]!, concepts)).toMatchObject({
      total: 2,
      masteredCount: 1,
      learningCount: 1,
      status: "learning",
      label: "学习中",
    });
    expect(aggregateSectionMastery(sections[2]!, concepts)).toMatchObject({
      total: 1,
      unseenCount: 1,
      status: "unseen",
      label: "未学",
    });
    expect(aggregateSectionMastery(sections[0]!, [])).toMatchObject({
      total: 0,
      status: "empty",
      label: null,
    });
  });

  it("DocumentPreviewPanel 渲染 W1 章节导览抽屉、掌握度微标、导读/考我本节按钮及工具栏问本页/视觉增强按钮", () => {
    const concepts: Concept[] = [
      makeConcept({ id: "c1", title: "Slotted Page", masteryLevel: "mastered", pageStart: 2, pageEnd: 3 }),
      makeConcept({ id: "c2", title: "MemTable", masteryLevel: "developing", pageStart: 8, pageEnd: 9 }),
      makeConcept({ id: "c3", title: "LRU-K", masteryLevel: "unseen", pageStart: 15, pageEnd: 16 }),
    ];
    const target = resolvePreviewTargetFromDocument(pdfDoc, 1, { page: 5, openOutline: true });
    const html = renderToStaticMarkup(
      createElement(DocumentPreviewPanel, {
        target,
        documents: [pdfDoc],
        concepts,
        initialSummaries: summaries,
        pdfCache: dummyCache,
        onAskPage: () => undefined,
        onAskSection: () => undefined,
        onEnhanceVisionPage: async () => undefined,
      }),
    );

    expect(html).toContain("章节导览");
    expect(html).toContain("章节脉络与掌握度路径");
    expect(html).toContain("整章概览");
    expect(html).toContain("页式存储与 Slotted Page");
    expect(html).toContain("已掌握");
    expect(html).toContain("学习中");
    expect(html).toContain("未学");
    expect(html).toContain("导读本节");
    expect(html).toContain("考我本节");
    expect(html).toContain("问本页（p.5）");
    expect(html).toContain("考我本页");
    // 第 5 页已在 visionPages 中，展示已视觉增强状态
    expect(html).toContain("已视觉增强 p.5");
  });

  it("parseTranscriptPreviewSections 解析带时间戳与纯文本长实录为可导航分段", () => {
    const timedRaw = [
      "[00:05] 欢迎来到数据库存储引擎课程，今天我们先讲磁盘页组织方式。",
      "[00:35] 这一段补充 Slotted Page 的槽偏移结构。",
      "[03:10] 接下来进入 LSM-Tree 的写路径，先写 WAL 再写 MemTable。",
      "[06:40] 最后总结 Compaction 对写放大的权衡。",
    ].join("\n");
    const timedSections = parseTranscriptPreviewSections(timedRaw);
    expect(timedSections.length).toBeGreaterThanOrEqual(3);
    expect(timedSections[0]?.timeLabel).toBe("00:05");
    expect(timedSections.some((sec) => sec.timeLabel === "03:10")).toBe(true);
    expect(timedSections.some((sec) => sec.timeLabel === "06:40")).toBe(true);

    const longPlain = [
      "第一部分讲解页式存储结构。".repeat(35),
      "第二部分讲解 B+ 树并发闩锁协议。".repeat(35),
    ].join("\n\n");
    const plainSections = parseTranscriptPreviewSections(longPlain);
    expect(plainSections.length).toBeGreaterThanOrEqual(2);
    expect(plainSections[0]?.timeLabel).toBeUndefined();
  });

  it("反向提问提示语构造（问本页 / 考我本页 / 导读本节 / 考我本节 / 划词解释与追问）", () => {
    expect(buildAskPagePrompt("02_Storage.pdf", 8, "pdf")).toContain("第 8 页");
    expect(buildCoachPagePrompt("02_Storage.pdf", 8, "pdf")).toContain("教练模式");
    expect(buildSectionActionPrompt("02_Storage.pdf", sections[1]!, "guide")).toContain(
      "LSM-Tree 与 Compaction",
    );
    expect(buildSectionActionPrompt("02_Storage.pdf", sections[1]!, "coach")).toContain("第 6–12 页");
    expect(
      buildSelectionPrompt("02_Storage.pdf", 8, "Write amplification occurs during compaction", "explain", "pdf"),
    ).toContain("Write amplification occurs during compaction");
    expect(
      buildSelectionPrompt("02_Storage.pdf", 8, "Write amplification", "followup", "pdf"),
    ).toContain("追问");
  });

  it("ADR-031 / I-52 & I-53：稀疏页禁用考我本页、问本页句末为句号、非空会话新建独立 coach 会话", () => {
    expect(isSparsePageForCoach(null)).toBe(false);
    expect(isSparsePageForCoach(0)).toBe(true);
    expect(isSparsePageForCoach(29)).toBe(true);
    expect(isSparsePageForCoach(30)).toBe(false);
    expect(isSparsePageForCoach(120)).toBe(false);

    const askPrompt = buildAskPagePrompt("02_Storage.pdf", 8, "pdf");
    expect(askPrompt.endsWith("。")).toBe(true);
    expect(askPrompt.endsWith("：")).toBe(false);

    expect(shouldStartNewCoachSession({ sessionId: null, messages: [] })).toBe(false);
    expect(shouldStartNewCoachSession({ sessionId: "s_1", messages: [] })).toBe(false);
    expect(
      shouldStartNewCoachSession({ sessionId: "s_1", messages: [{ id: "m_1" }] }),
    ).toBe(true);
  });
});
