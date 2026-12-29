import { afterEach, describe, expect, it } from "vitest";

import {
  activateVersion,
  createCourse,
  createDocument,
  replaceVersion,
  updateDocumentStatus,
  type Db,
} from "../db/index.js";
import { closeAllTempDatabases, createTempDatabase, makeChunk } from "../test-support/database.js";
import { buildOutlineHits, buildOutlineSkeleton, collectSkeletonChunkIds } from "./outline.js";

afterEach(() => {
  closeAllTempDatabases();
});

function setupCourse(db: Db): { courseId: string } {
  const course = createCourse(db, { id: "course_1", name: "机器学习" });
  return { courseId: course.id };
}

function addDocument(
  db: Db,
  params: { id: string; courseId: string; title: string; status?: "ready" | "failed" },
): string {
  const document = createDocument(db, {
    id: params.id,
    courseId: params.courseId,
    title: params.title,
    kind: "markdown",
    sourcePath: `${params.courseId}/raw/${params.id}.md`,
    status: params.status ?? "ready",
  });
  return document.id;
}

describe("buildOutlineHits", () => {
  it("每个 section 只保留首个 chunk，并按文档创建序 + ordinal 排序", async () => {
    const { db } = createTempDatabase();
    const { courseId } = setupCourse(db);
    const first = addDocument(db, { id: "doc_1", courseId, title: "第一讲" });
    replaceVersion(db, {
      documentId: first,
      courseId,
      version: 1,
      chunks: [
        makeChunk({ id: "ch_1a", ordinal: 0, sectionPath: "1 绪论", text: "绪论第一段。" }),
        makeChunk({ id: "ch_1b", ordinal: 1, sectionPath: "1 绪论", text: "绪论第二段。" }),
        makeChunk({ id: "ch_1c", ordinal: 2, sectionPath: "2 方法", text: "方法第一段。" }),
        makeChunk({ id: "ch_1d", ordinal: 3, text: "附录。" }),
        makeChunk({ id: "ch_1e", ordinal: 4, text: "附录续。" }),
      ],
    });
    updateDocumentStatus(db, first, "ready");

    // created_at 为毫秒精度，隔开一点才能稳定验证“文档创建序”。
    await new Promise<void>((resolve) => setTimeout(resolve, 5));

    const second = addDocument(db, { id: "doc_2", courseId, title: "第二讲" });
    replaceVersion(db, {
      documentId: second,
      courseId,
      version: 1,
      chunks: [
        makeChunk({ id: "ch_2a", ordinal: 0, sectionPath: "1 绪论", text: "第二讲的绪论。" }),
      ],
    });
    updateDocumentStatus(db, second, "ready");

    const hits = buildOutlineHits(db, { courseId });

    expect(hits.map((hit) => hit.chunkId)).toEqual(["ch_1a", "ch_1c", "ch_1d", "ch_2a"]);
    expect(hits.map((hit) => hit.matchedBy)).toEqual([
      "outline",
      "outline",
      "outline",
      "outline",
    ]);
    expect(hits.map((hit) => hit.score)).toEqual([40, 39, 38, 37]);
    expect(hits[0]?.documentTitle).toBe("第一讲");
    expect(hits[3]?.documentTitle).toBe("第二讲");
    expect(hits[0]?.sectionPath).toBe("1 绪论");
    // 同一文档中 sectionPath 为空的多个 chunk 只保留第一个，且不输出 sectionPath。
    expect(hits[2]?.sectionPath).toBeUndefined();
    expect(hits[2]?.text).toBe("附录。");
  });

  it("按 sectionChars 截断并加省略号，默认 160", () => {
    const { db } = createTempDatabase();
    const { courseId } = setupCourse(db);
    const documentId = addDocument(db, { id: "doc_1", courseId, title: "第一讲" });
    replaceVersion(db, {
      documentId,
      courseId,
      version: 1,
      chunks: [
        makeChunk({ id: "ch_long", ordinal: 0, sectionPath: "长段", text: "a".repeat(200) }),
        makeChunk({ id: "ch_short", ordinal: 1, sectionPath: "短段", text: "abc" }),
      ],
    });
    updateDocumentStatus(db, documentId, "ready");

    const defaultHits = buildOutlineHits(db, { courseId });
    expect(defaultHits[0]?.text).toBe(`${"a".repeat(160)}…`);
    expect(defaultHits[0]?.text).toHaveLength(161);
    expect(defaultHits[1]?.text).toBe("abc");

    const shortHits = buildOutlineHits(db, { courseId }, { sectionChars: 4 });
    expect(shortHits[0]?.text).toBe("aaaa…");
    expect(shortHits[0]?.text.endsWith("…")).toBe(true);
    // 未超长的正文保持原样，不加省略号。
    expect(shortHits[1]?.text).toBe("abc");
  });

  it("maxSections 限制输出条数，score 为递减正整数", () => {
    const { db } = createTempDatabase();
    const { courseId } = setupCourse(db);
    const documentId = addDocument(db, { id: "doc_1", courseId, title: "第一讲" });
    replaceVersion(db, {
      documentId,
      courseId,
      version: 1,
      chunks: [
        makeChunk({ id: "ch_1", ordinal: 0, sectionPath: "第一节", text: "一" }),
        makeChunk({ id: "ch_2", ordinal: 1, sectionPath: "第二节", text: "二" }),
        makeChunk({ id: "ch_3", ordinal: 2, sectionPath: "第三节", text: "三" }),
      ],
    });
    updateDocumentStatus(db, documentId, "ready");

    // ADR-017：有命名章节超配额时按保头保尾均匀采样，不再只取前 N 节。
    const hits = buildOutlineHits(db, { courseId }, { maxSections: 2 });
    expect(hits).toHaveLength(2);
    expect(hits.map((hit) => hit.chunkId)).toEqual(["ch_1", "ch_3"]);
    expect(hits.map((hit) => hit.score)).toEqual([2, 1]);
  });

  it("documentIds 限定只返回指定文档，空数组返回 []", () => {
    const { db } = createTempDatabase();
    const { courseId } = setupCourse(db);
    const first = addDocument(db, { id: "doc_1", courseId, title: "第一讲" });
    replaceVersion(db, {
      documentId: first,
      courseId,
      version: 1,
      chunks: [makeChunk({ id: "ch_1", ordinal: 0, sectionPath: "第一节", text: "一" })],
    });
    const second = addDocument(db, { id: "doc_2", courseId, title: "第二讲" });
    replaceVersion(db, {
      documentId: second,
      courseId,
      version: 1,
      chunks: [makeChunk({ id: "ch_2", ordinal: 0, sectionPath: "第一节", text: "二" })],
    });

    const onlySecond = buildOutlineHits(db, { courseId, documentIds: [second] });
    expect(onlySecond.map((hit) => hit.documentId)).toEqual([second]);
    expect(onlySecond.map((hit) => hit.chunkId)).toEqual(["ch_2"]);

    const both = buildOutlineHits(db, { courseId, documentIds: [first, second] });
    expect(both).toHaveLength(2);

    expect(buildOutlineHits(db, { courseId, documentIds: [] })).toEqual([]);
  });

  it("同一 chunk 内有多个 Markdown 标题时逐节切条，且跨 chunk 重叠不重复", () => {
    const { db } = createTempDatabase();
    const { courseId } = setupCourse(db);
    const documentId = addDocument(db, { id: "doc_1", courseId, title: "第一讲" });
    replaceVersion(db, {
      documentId,
      courseId,
      version: 1,
      chunks: [
        makeChunk({
          id: "ch_1",
          ordinal: 0,
          sectionPath: "第一讲 监督学习",
          text: "## 第一讲 监督学习\n监督学习的定义。\n\n## 第二讲 梯度下降\n梯度下降的做法。",
        }),
        // 滚动重叠：第二个 chunk 以第二节开头，标题已在前一个 chunk 出现。
        makeChunk({
          id: "ch_2",
          ordinal: 1,
          sectionPath: "第二讲 梯度下降",
          text: "## 第二讲 梯度下降\n梯度下降的做法。\n\n## 第三讲 正则化\n正则化抑制过拟合。",
        }),
      ],
    });
    updateDocumentStatus(db, documentId, "ready");

    const hits = buildOutlineHits(db, { courseId });
    expect(hits.map((hit) => hit.sectionPath)).toEqual([
      "第一讲 监督学习",
      "第二讲 梯度下降",
      "第三讲 正则化",
    ]);
    expect(hits.map((hit) => hit.chunkId)).toEqual(["ch_1", "ch_1", "ch_2"]);
    expect(hits[0]?.text).toContain("## 第一讲 监督学习");
    expect(hits[0]?.text).toContain("监督学习的定义。");
    expect(hits[0]?.text).not.toContain("梯度下降的做法。");
  });

  it("无 chunk 的课程返回 []", () => {
    const { db } = createTempDatabase();
    const { courseId } = setupCourse(db);
    addDocument(db, { id: "doc_1", courseId, title: "尚未索引" });

    expect(buildOutlineHits(db, { courseId })).toEqual([]);
  });

  it("只返回 active_version 的 chunk，旧版本不出现", () => {
    const { db } = createTempDatabase();
    const { courseId } = setupCourse(db);
    const documentId = addDocument(db, { id: "doc_1", courseId, title: "第一讲" });
    replaceVersion(db, {
      documentId,
      courseId,
      version: 1,
      chunks: [makeChunk({ id: "ch_old", ordinal: 0, sectionPath: "旧版", text: "旧版本内容。" })],
    });
    replaceVersion(db, {
      documentId,
      courseId,
      version: 2,
      chunks: [makeChunk({ id: "ch_new", ordinal: 0, sectionPath: "新版", text: "新版本内容。" })],
    });
    activateVersion(db, documentId, 2);
    updateDocumentStatus(db, documentId, "ready");

    const hits = buildOutlineHits(db, { courseId });
    expect(hits.map((hit) => hit.chunkId)).toEqual(["ch_new"]);
    expect(hits[0]?.text).toBe("新版本内容。");
  });

  it("文档 status 为 failed 时 active_version 仍可返回", () => {
    const { db } = createTempDatabase();
    const { courseId } = setupCourse(db);
    const documentId = addDocument(db, { id: "doc_1", courseId, title: "第一讲" });
    replaceVersion(db, {
      documentId,
      courseId,
      version: 1,
      chunks: [makeChunk({ id: "ch_1", ordinal: 0, sectionPath: "第一节", text: "仍可检索。" })],
    });
    updateDocumentStatus(db, documentId, "failed", "解析失败");

    const hits = buildOutlineHits(db, { courseId });
    expect(hits.map((hit) => hit.chunkId)).toEqual(["ch_1"]);
  });

  it("无 Markdown 标题的多页 PDF 在首、中、尾均匀采样，不再坍缩为第 1 个 chunk（I-11 / ADR-013）", () => {
    const { db } = createTempDatabase();
    const { courseId } = setupCourse(db);
    const pdfDoc = createDocument(db, {
      id: "doc_pdf",
      courseId,
      title: "08_文件系统.pdf",
      kind: "pdf",
      sourcePath: `${courseId}/raw/doc_pdf.pdf`,
      status: "ready",
    });
    replaceVersion(db, {
      documentId: pdfDoc.id,
      courseId,
      version: 1,
      chunks: Array.from({ length: 20 }, (_, index) =>
        makeChunk({
          id: `pdf_ch_${String(index).padStart(2, "0")}`,
          ordinal: index,
          pageStart: index + 1,
          pageEnd: index + 1,
          text: `第 ${index + 1} 页正文内容。`,
        }),
      ),
    });

    // 单文档 40 槽上限下，20 个无标题 chunk 全量保留
    const fullHits = buildOutlineHits(db, { courseId });
    expect(fullHits).toHaveLength(20);
    expect(fullHits[0]?.pageStart).toBe(1);
    expect(fullHits.at(-1)?.pageStart).toBe(20);

    // 限制 6 槽时均匀覆盖首、中、尾页
    const sampledHits = buildOutlineHits(db, { courseId }, { maxSections: 6 });
    expect(sampledHits).toHaveLength(6);
    expect(sampledHits[0]?.pageStart).toBe(1);
    expect(sampledHits.at(-1)?.pageStart).toBe(20);
    expect(sampledHits.some((hit) => hit.pageStart >= 8 && hit.pageStart <= 13)).toBe(true);
  });

  it("多份无标题 PDF 共享 maxSections 时按配额覆盖每份文档首尾（ADR-013）", async () => {
    const { db } = createTempDatabase();
    const { courseId } = setupCourse(db);
    for (const [id, title] of [
      ["pdf_1", "01_导论.pdf"],
      ["pdf_2", "02_进程.pdf"],
    ] as const) {
      createDocument(db, {
        id,
        courseId,
        title,
        kind: "pdf",
        sourcePath: `${courseId}/raw/${id}.pdf`,
        status: "ready",
      });
      replaceVersion(db, {
        documentId: id,
        courseId,
        version: 1,
        chunks: Array.from({ length: 10 }, (_, idx) =>
          makeChunk({
            id: `${id}_${idx}`,
            ordinal: idx,
            pageStart: idx + 1,
            pageEnd: idx + 1,
            text: `${title} 第 ${idx + 1} 页`,
          }),
        ),
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }

    const hits = buildOutlineHits(db, { courseId }, { maxSections: 6 });
    expect(hits).toHaveLength(6);
    const pdf1Pages = hits.filter((h) => h.documentId === "pdf_1").map((h) => h.pageStart);
    const pdf2Pages = hits.filter((h) => h.documentId === "pdf_2").map((h) => h.pageStart);
    expect(pdf1Pages[0]).toBe(1);
    expect(pdf1Pages.at(-1)).toBe(10);
    expect(pdf2Pages[0]).toBe(1);
    expect(pdf2Pages.at(-1)).toBe(10);
  });

  it("30 节书签文档、配额 10 时按首、中、尾均匀抽样（ADR-017 / I-21）", () => {
    const { db } = createTempDatabase();
    const { courseId } = setupCourse(db);
    const doc = createDocument(db, {
      id: "doc_30",
      courseId,
      title: "05_完整讲义.pdf",
      kind: "pdf",
      sourcePath: `${courseId}/raw/doc_30.pdf`,
      status: "ready",
      pageCount: 30,
    });
    replaceVersion(db, {
      documentId: doc.id,
      courseId,
      version: 1,
      chunks: Array.from({ length: 30 }, (_, index) =>
        makeChunk({
          id: `sec_${String(index + 1).padStart(2, "0")}`,
          ordinal: index,
          pageStart: index + 1,
          pageEnd: index + 1,
          sectionPath: `第 ${index + 1} 节 主题${index + 1}`,
          text: `第 ${index + 1} 节正文内容。`,
        }),
      ),
    });

    const hits = buildOutlineHits(db, { courseId }, { maxSections: 10 });
    expect(hits).toHaveLength(10);
    expect(hits[0]?.sectionPath).toBe("第 1 节 主题1");
    expect(hits.at(-1)?.sectionPath).toBe("第 30 节 主题30");
    // 中段（第 12–19 节）必有代表
    expect(hits.some((hit) => hit.pageStart >= 12 && hit.pageStart <= 19)).toBe(true);
  });
});

describe("buildOutlineSkeleton（ADR-017）", () => {
  it("无标题 PDF 覆盖全部页、首行截 40 字、连续同标题页合并为页段、书签优先", () => {
    const { db } = createTempDatabase();
    const { courseId } = setupCourse(db);
    const doc = createDocument(db, {
      id: "doc_skel",
      courseId,
      title: "09_网络协议.pdf",
      kind: "pdf",
      sourcePath: `${courseId}/raw/doc_skel.pdf`,
      status: "ready",
      pageCount: 6,
    });
    const longFirstLine = "这是一个超过四十个字符的非常长的无书签幻灯片首行标题用于验证截断行为是否按预期生效";
    replaceVersion(db, {
      documentId: doc.id,
      courseId,
      version: 1,
      chunks: [
        makeChunk({
          id: "sk_p1_a",
          ordinal: 0,
          pageStart: 1,
          pageEnd: 1,
          text: `${longFirstLine}\n正文第二行`,
        }),
        makeChunk({
          id: "sk_p1_b",
          ordinal: 1,
          pageStart: 1,
          pageEnd: 1,
          text: "同一页第二个块不应覆盖首个块",
        }),
        makeChunk({
          id: "sk_p2",
          ordinal: 2,
          pageStart: 2,
          pageEnd: 2,
          text: "12\nTCP 拥塞控制\n慢启动与拥塞避免",
        }),
        makeChunk({
          id: "sk_p3",
          ordinal: 3,
          pageStart: 3,
          pageEnd: 3,
          text: "TCP 拥塞控制\n快速重传与快速恢复",
        }),
        makeChunk({
          id: "sk_p4",
          ordinal: 4,
          pageStart: 4,
          pageEnd: 4,
          text: "TCP 拥塞控制\nAIMD 锯齿曲线",
        }),
        makeChunk({
          id: "sk_p5",
          ordinal: 5,
          pageStart: 5,
          pageEnd: 5,
          sectionPath: "书签优先标题",
          text: "正文首行不应替代书签标题",
        }),
        makeChunk({
          id: "sk_p6",
          ordinal: 6,
          pageStart: 6,
          pageEnd: 6,
          sectionPath: "书签优先标题",
          text: "第二页相同书签应当合并",
        }),
      ],
    });

    const skeletons = buildOutlineSkeleton(db, { courseId });
    expect(skeletons).toHaveLength(1);
    const pages = skeletons[0]!.pages;
    expect(pages).toHaveLength(3);
    // 第 1 页无书签：取首个块首行并截断到 40 字 + 省略号
    expect(pages[0]).toEqual({
      pageStart: 1,
      pageEnd: 1,
      heading: `${longFirstLine.slice(0, 40)}…`,
      chunkId: "sk_p1_a",
    });
    // 第 2-4 页跳过纯页码行后标题一致，合并为 p2-4，保留首块 chunkId
    expect(pages[1]).toEqual({
      pageStart: 2,
      pageEnd: 4,
      heading: "TCP 拥塞控制",
      chunkId: "sk_p2",
    });
    // 第 5-6 页书签优先并合并为 p5-6
    expect(pages[2]).toEqual({
      pageStart: 5,
      pageEnd: 6,
      heading: "书签优先标题",
      chunkId: "sk_p5",
    });

    // 校验池收集全部骨架 chunkId
    expect(collectSkeletonChunkIds(skeletons)).toEqual(["sk_p1_a", "sk_p2", "sk_p5"]);
  });

  it("骨架只读取 active_version，重建失败时旧版本仍可构建", () => {
    const { db } = createTempDatabase();
    const { courseId } = setupCourse(db);
    const doc = addDocument(db, { id: "doc_v", courseId, title: "版本测试", status: "failed" });
    replaceVersion(db, {
      documentId: doc,
      courseId,
      version: 1,
      chunks: [makeChunk({ id: "v1_p1", ordinal: 0, pageStart: 1, pageEnd: 1, text: "旧版第1页" })],
    });
    replaceVersion(db, {
      documentId: doc,
      courseId,
      version: 2,
      chunks: [makeChunk({ id: "v2_p1", ordinal: 0, pageStart: 1, pageEnd: 1, text: "新版第1页" })],
    });
    activateVersion(db, doc, 2);

    const skeletons = buildOutlineSkeleton(db, { courseId });
    expect(skeletons[0]?.pages[0]?.chunkId).toBe("v2_p1");
    expect(skeletons[0]?.pages[0]?.heading).toBe("新版第1页");
  });

  it("大纲骨架跳过已关联主 PDF 的课堂实录，同时保留独立课堂实录（ADR-021）", () => {
    const { db } = createTempDatabase();
    const { courseId } = setupCourse(db);
    const pdfDoc = createDocument(db, {
      id: "doc_pdf_main",
      courseId,
      title: "01_导论.pdf",
      kind: "pdf",
      sourcePath: `${courseId}/raw/doc_pdf_main.pdf`,
      status: "ready",
      pageCount: 2,
    });
    replaceVersion(db, {
      documentId: pdfDoc.id,
      courseId,
      version: 1,
      chunks: [
        makeChunk({ id: "pdf_p1", ordinal: 0, pageStart: 1, pageEnd: 1, text: "第一页主课件标题" }),
        makeChunk({ id: "pdf_p2", ordinal: 1, pageStart: 2, pageEnd: 2, text: "第二页主课件标题" }),
      ],
    });

    const linkedTr = createDocument(db, {
      id: "doc_tr_linked",
      courseId,
      title: "01_导论_课堂实录.txt",
      kind: "transcript",
      sourcePath: `${courseId}/raw/doc_tr_linked.txt`,
      status: "ready",
      pageCount: 1,
      linkedDocumentId: pdfDoc.id,
    });
    replaceVersion(db, {
      documentId: linkedTr.id,
      courseId,
      version: 1,
      chunks: [
        makeChunk({
          id: "tr_linked_1",
          ordinal: 0,
          pageStart: 1,
          pageEnd: 1,
          text: "老师口述第一页补充",
          sourceKind: "transcript",
          alignedDocumentId: pdfDoc.id,
        }),
      ],
    });

    const standaloneTr = createDocument(db, {
      id: "doc_tr_solo",
      courseId,
      title: "特邀讲座实录.txt",
      kind: "transcript",
      sourcePath: `${courseId}/raw/doc_tr_solo.txt`,
      status: "ready",
      pageCount: 1,
    });
    replaceVersion(db, {
      documentId: standaloneTr.id,
      courseId,
      version: 1,
      chunks: [
        makeChunk({
          id: "tr_solo_1",
          ordinal: 0,
          pageStart: 1,
          pageEnd: 1,
          text: "独立讲座主题：系统演进",
          sourceKind: "transcript",
        }),
      ],
    });

    const skeletons = buildOutlineSkeleton(db, { courseId });
    expect(skeletons.map((s) => s.documentId)).toEqual(["doc_pdf_main", "doc_tr_solo"]);
    const outlineHits = buildOutlineHits(db, { courseId });
    expect(outlineHits.some((h) => h.documentId === "doc_tr_linked")).toBe(false);
    expect(outlineHits.some((h) => h.documentId === "doc_tr_solo")).toBe(true);
  });
});
