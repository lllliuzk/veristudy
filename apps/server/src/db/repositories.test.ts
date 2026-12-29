import { afterEach, describe, expect, it } from "vitest";

import { closeAllTempDatabases, createTempDatabase, makeChunk } from "../test-support/database.js";
import { activateVersion } from "./versioning.js";
import { VectorIndex } from "./vector-index.js";
import { searchFts } from "./fts.js";
import {
  countVersionChunks,
  deleteVersion,
  getActiveHitMetadata,
  getVersionChunks,
  listActiveChunksByPage,
  replaceVersion,
} from "./repositories/chunk-repo.js";
import {
  getCoachState,
  resetCoachState,
  upsertCoachState,
} from "./repositories/coach-repo.js";
import {
  appendMasteryEvent,
  countVerifiedPasses,
  deleteConcept,
  findConceptsByChunkIds,
  getConcept,
  getConceptBySlug,
  listConceptsByCourse,
  listMasteryEventsByConcept,
  updateConceptFsrsAndMastery,
  upsertConcept,
} from "./repositories/concept-repo.js";
import { createCourse, deleteCourse, getCourse, listCourses } from "./repositories/course-repo.js";
import {
  createDocument,
  deleteDocument,
  findDocumentByNoteRef,
  getDocument,
  listDocumentsByCourse,
  listLinkedTranscripts,
  setDocumentPageCount,
  updateDocumentNoteHash,
  updateDocumentStatus,
  updateDocumentVisionPages,
} from "./repositories/document-repo.js";
import {
  createNoteProposal,
  createNoteSnapshot,
  getNoteProposal,
  getNoteSnapshot,
  listNoteProposals,
  listNoteSnapshots,
  pruneOldSnapshots,
  updateNoteProposalStatus,
} from "./repositories/note-repo.js";
import { createQuestion, getQuestion, listQuestionsByCourse } from "./repositories/question-repo.js";
import {
  appendMessage,
  createSession,
  deleteSession,
  listMessages,
} from "./repositories/session-repo.js";
import {
  getSessionCognitiveSummary,
  upsertSessionCognitiveSummary,
} from "./repositories/session-summary-repo.js";

afterEach(() => {
  closeAllTempDatabases();
});

function setup() {
  const { db } = createTempDatabase();
  const course = createCourse(db, { name: "机器学习" });
  const document = createDocument(db, {
    courseId: course.id,
    title: "第一讲讲义",
    kind: "pdf",
    sourcePath: "data/courses/lecture-1.pdf",
  });
  updateDocumentStatus(db, document.id, "ready");
  return { db, course, document };
}

describe("课程与文档 CRUD", () => {
  it("创建、读取、列表", () => {
    const { db, course, document } = setup();
    expect(getCourse(db, course.id)?.name).toBe("机器学习");
    expect(listCourses(db)).toHaveLength(1);
    expect(getDocument(db, document.id)?.activeVersion).toBe(1);
    expect(listDocumentsByCourse(db, course.id)).toHaveLength(1);

    setDocumentPageCount(db, document.id, 12);
    expect(getDocument(db, document.id)?.pageCount).toBe(12);
  });
});

describe("FTS 中文检索", () => {
  it("bigram 命中并按课程限定范围", () => {
    const { db, course, document } = setup();
    replaceVersion(db, {
      documentId: document.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({ id: "ch_1", text: "本讲介绍机器学习的基本概念。", pageStart: 1, pageEnd: 2 }),
        makeChunk({ id: "ch_2", text: "监督方法需要标注数据。", pageStart: 3, pageEnd: 3 }),
      ],
    });

    const hits = searchFts(db, { query: "机器学习", courseId: course.id, limit: 10 });
    expect(hits.map((hit) => hit.chunkId)).toEqual(["ch_1"]);
    expect(hits[0]?.pageStart).toBe(1);

    const otherCourse = createCourse(db, { name: "另一门课" });
    expect(
      searchFts(db, { query: "机器学习", courseId: otherCourse.id, limit: 10 }),
    ).toHaveLength(0);
  });

  it("空查询返回空结果", () => {
    const { db, course } = setup();
    expect(searchFts(db, { query: "   ", courseId: course.id, limit: 10 })).toHaveLength(0);
  });
});

describe("删除与 FTS 清理", () => {
  it("删除文档级联删除 chunks 与 FTS 行", () => {
    const { db, course, document } = setup();
    replaceVersion(db, {
      documentId: document.id,
      courseId: course.id,
      version: 1,
      chunks: [makeChunk({ id: "ch_1", text: "机器学习基础" })],
    });
    expect(searchFts(db, { query: "机器学习", courseId: course.id, limit: 10 })).toHaveLength(1);

    expect(deleteDocument(db, document.id)).toBe(true);
    expect(getDocument(db, document.id)).toBeNull();

    const chunkCount = db.prepare("SELECT COUNT(*) AS total FROM chunks").get() as { total: number };
    const ftsCount = db.prepare("SELECT COUNT(*) AS total FROM chunks_fts").get() as {
      total: number;
    };
    expect(chunkCount.total).toBe(0);
    expect(ftsCount.total).toBe(0);
  });

  it("deleteVersion 按 rowid 精确清理 FTS", () => {
    const { db, course, document } = setup();
    replaceVersion(db, {
      documentId: document.id,
      courseId: course.id,
      version: 1,
      chunks: [makeChunk({ id: "ch_1", text: "机器学习基础" })],
    });
    deleteVersion(db, document.id, 1);
    expect(countVersionChunks(db, document.id, 1)).toBe(0);
    const ftsCount = db.prepare("SELECT COUNT(*) AS total FROM chunks_fts").get() as {
      total: number;
    };
    expect(ftsCount.total).toBe(0);
  });
});

describe("版本切换", () => {
  it("查询只返回 active_version 的 chunks", () => {
    const { db, course, document } = setup();
    replaceVersion(db, {
      documentId: document.id,
      courseId: course.id,
      version: 1,
      chunks: [makeChunk({ id: "ch_v1", text: "第一版讲概率统计" })],
    });
    replaceVersion(db, {
      documentId: document.id,
      courseId: course.id,
      version: 2,
      chunks: [makeChunk({ id: "ch_v2", text: "第二版讲深度学习" })],
    });

    expect(searchFts(db, { query: "概率", courseId: course.id, limit: 10 })[0]?.chunkId).toBe(
      "ch_v1",
    );
    expect(searchFts(db, { query: "深度", courseId: course.id, limit: 10 })).toHaveLength(0);

    activateVersion(db, document.id, 2);

    expect(searchFts(db, { query: "概率", courseId: course.id, limit: 10 })).toHaveLength(0);
    expect(searchFts(db, { query: "深度", courseId: course.id, limit: 10 })[0]?.chunkId).toBe(
      "ch_v2",
    );
  });

  it("拒绝切到空版本", () => {
    const { db, document } = setup();
    expect(() => activateVersion(db, document.id, 2)).toThrow(/没有 chunks/);
  });
});

describe("重建幂等", () => {
  it("同版本重复写入不产生重复行或孤儿 FTS 行", () => {
    const { db, course, document } = setup();
    const chunks = [
      makeChunk({ id: "ch_1", text: "机器学习基础", ordinal: 0 }),
      makeChunk({ id: "ch_2", text: "监督方法", ordinal: 1 }),
    ];
    const params = {
      documentId: document.id,
      courseId: course.id,
      version: 1,
      chunks,
    };
    replaceVersion(db, params);
    replaceVersion(db, params);

    expect(countVersionChunks(db, document.id, 1)).toBe(2);
    expect(getVersionChunks(db, document.id, 1)).toHaveLength(2);
    const orphans = db
      .prepare("SELECT COUNT(*) AS total FROM chunks_fts f LEFT JOIN chunks c ON c.rowid = f.rowid WHERE c.rowid IS NULL")
      .get() as { total: number };
    expect(orphans.total).toBe(0);
    const hits = searchFts(db, { query: "机器学习", courseId: course.id, limit: 10 });
    expect(hits).toHaveLength(1);
  });
});

describe("向量索引", () => {
  it("只检索 active_version，并在切换后自动重载", () => {
    const { db, course, document } = setup();
    replaceVersion(db, {
      documentId: document.id,
      courseId: course.id,
      version: 1,
      chunks: [makeChunk({ id: "ch_v1", text: "向量一", embedding: [1, 0, 0, 0] })],
    });
    replaceVersion(db, {
      documentId: document.id,
      courseId: course.id,
      version: 2,
      chunks: [makeChunk({ id: "ch_v2", text: "向量二", embedding: [0, 1, 0, 0] })],
    });

    const index = new VectorIndex(db);
    const query = [0, 1, 0, 0];

    const before = index.search(query, { courseId: course.id, limit: 5 });
    expect(before.map((hit) => hit.chunkId)).toEqual(["ch_v1"]);

    activateVersion(db, document.id, 2);
    const after = index.search(query, { courseId: course.id, limit: 5 });
    expect(after.map((hit) => hit.chunkId)).toEqual(["ch_v2"]);
    expect(after[0]?.score).toBeCloseTo(1);

    index.invalidate(document.id);
    expect(index.search(query, { courseId: course.id, limit: 5 })).toHaveLength(1);
  });

  it("documentIds 限定范围", () => {
    const { db, course, document } = setup();
    const other = createDocument(db, {
      courseId: course.id,
      title: "第二讲",
      kind: "markdown",
      sourcePath: "data/courses/lecture-2.md",
    });
    updateDocumentStatus(db, other.id, "ready");
    replaceVersion(db, {
      documentId: document.id,
      courseId: course.id,
      version: 1,
      chunks: [makeChunk({ id: "ch_a", text: "甲", embedding: [1, 0] })],
    });
    replaceVersion(db, {
      documentId: other.id,
      courseId: course.id,
      version: 1,
      chunks: [makeChunk({ id: "ch_b", text: "乙", embedding: [1, 0] })],
    });

    const index = new VectorIndex(db);
    const hits = index.search([1, 0], { courseId: course.id, documentIds: [other.id], limit: 5 });
    expect(hits.map((hit) => hit.chunkId)).toEqual(["ch_b"]);
    expect(index.search([1, 0], { courseId: course.id, documentIds: ["missing"], limit: 5 })).toHaveLength(
      0,
    );
  });
});

describe("P1-2 双源文档 / chunk 扩展与题目仓库（ADR-021）", () => {
  it("文档支持 linkedDocumentId、visionPages、listLinkedTranscripts 与主 PDF 删除置空", () => {
    const { db, course, document: pdfDoc } = setup();
    expect(getDocument(db, pdfDoc.id)).toMatchObject({
      linkedDocumentId: null,
      visionPages: null,
    });

    updateDocumentVisionPages(db, pdfDoc.id, [12, 7, 7, 3]);
    expect(getDocument(db, pdfDoc.id)?.visionPages).toEqual([3, 7, 12]);
    updateDocumentVisionPages(db, pdfDoc.id, []);
    expect(getDocument(db, pdfDoc.id)?.visionPages).toBeNull();

    const linkedTranscript = createDocument(db, {
      courseId: course.id,
      title: "第一讲课堂实录",
      kind: "transcript",
      sourcePath: "data/courses/transcript-1.txt",
      linkedDocumentId: pdfDoc.id,
    });
    createDocument(db, {
      courseId: course.id,
      title: "独立讲座实录",
      kind: "transcript",
      sourcePath: "data/courses/transcript-standalone.txt",
    });

    expect(getDocument(db, linkedTranscript.id)?.linkedDocumentId).toBe(pdfDoc.id);
    expect(listLinkedTranscripts(db, pdfDoc.id).map((doc) => doc.id)).toEqual([linkedTranscript.id]);

    // 删除主 PDF：关联转录稿不被误删，外键自动 ON DELETE SET NULL
    expect(deleteDocument(db, pdfDoc.id)).toBe(true);
    expect(getDocument(db, linkedTranscript.id)?.linkedDocumentId).toBeNull();
    expect(listLinkedTranscripts(db, pdfDoc.id)).toEqual([]);
  });

  it("chunk-repo 与 fts 读写并透传双源元数据（sourceKind / alignedDocumentId / alignedDocumentTitle / 时间戳）", () => {
    const { db, course, document: pdfDoc } = setup();
    const transcriptDoc = createDocument(db, {
      courseId: course.id,
      title: "第一讲课堂实录",
      kind: "transcript",
      sourcePath: "data/courses/transcript-1.txt",
      linkedDocumentId: pdfDoc.id,
      status: "ready",
    });

    replaceVersion(db, {
      documentId: transcriptDoc.id,
      courseId: course.id,
      version: 1,
      chunks: [
        makeChunk({
          id: "ch_tr_aligned",
          ordinal: 0,
          pageStart: 4,
          pageEnd: 5,
          text: "老师补充：梯度下降步长过大容易震荡发散。",
          sourceKind: "transcript",
          timeStartSec: 0,
          timeEndSec: 95,
          alignedDocumentId: pdfDoc.id,
        }),
        makeChunk({
          id: "ch_tr_unaligned",
          ordinal: 1,
          pageStart: 1,
          pageEnd: 1,
          text: "下周三提交第一次编程作业。",
          sourceKind: "transcript",
          timeStartSec: null,
          timeEndSec: null,
          alignedDocumentId: null,
        }),
      ],
    });

    const stored = getVersionChunks(db, transcriptDoc.id, 1);
    expect(stored[0]).toMatchObject({
      id: "ch_tr_aligned",
      sourceKind: "transcript",
      timeStartSec: 0,
      timeEndSec: 95,
      alignedDocumentId: pdfDoc.id,
    });
    expect(stored[1]).toMatchObject({
      id: "ch_tr_unaligned",
      sourceKind: "transcript",
      timeStartSec: null,
      timeEndSec: null,
      alignedDocumentId: null,
    });

    const ftsHits = searchFts(db, { query: "震荡发散", courseId: course.id, limit: 5 });
    expect(ftsHits).toHaveLength(1);
    expect(ftsHits[0]).toMatchObject({
      chunkId: "ch_tr_aligned",
      sourceKind: "transcript",
      alignedDocumentId: pdfDoc.id,
      alignedDocumentTitle: "第一讲讲义",
      timeStartSec: 0,
      timeEndSec: 95,
    });

    const meta = getActiveHitMetadata(db, ["ch_tr_aligned", "ch_tr_unaligned"], course.id);
    const alignedMeta = meta.find((item) => item.chunkId === "ch_tr_aligned");
    const unalignedMeta = meta.find((item) => item.chunkId === "ch_tr_unaligned");
    expect(alignedMeta).toMatchObject({
      sourceKind: "transcript",
      alignedDocumentId: pdfDoc.id,
      alignedDocumentTitle: "第一讲讲义",
      timeStartSec: 0,
      timeEndSec: 95,
    });
    expect(unalignedMeta?.sourceKind).toBe("transcript");
    expect(unalignedMeta?.alignedDocumentId).toBeUndefined();
    expect(unalignedMeta?.alignedDocumentTitle).toBeUndefined();
    expect(unalignedMeta?.timeStartSec).toBeUndefined();

    const pageChunks = listActiveChunksByPage(db, {
      courseId: course.id,
      documentId: transcriptDoc.id,
      page: 4,
    });
    expect(pageChunks).toHaveLength(1);
    expect(pageChunks[0]).toMatchObject({
      chunkId: "ch_tr_aligned",
      sourceKind: "transcript",
      alignedDocumentId: pdfDoc.id,
      alignedDocumentTitle: "第一讲讲义",
      timeStartSec: 0,
      timeEndSec: 95,
    });

    // 删除主 PDF 后，对齐块的外键 ON DELETE SET NULL 生效，查询不再返回已删 PDF 标题
    deleteDocument(db, pdfDoc.id);
    const afterDelete = getActiveHitMetadata(db, ["ch_tr_aligned"], course.id)[0];
    expect(afterDelete?.sourceKind).toBe("transcript");
    expect(afterDelete?.alignedDocumentId).toBeUndefined();
    expect(afterDelete?.alignedDocumentTitle).toBeUndefined();
  });

  it("question-repo 支持创建、读取、按课程倒序列表与课程级联删除", () => {
    const { db, course } = setup();
    const q1 = createQuestion(db, {
      courseId: course.id,
      sourceKind: "text",
      rawText: "求 f(x)=x^2 的极小值",
      parsedText: "求 $f(x)=x^2$ 的极小值",
      status: "ready",
    });
    const q2 = createQuestion(db, {
      courseId: course.id,
      sourceKind: "image",
      assetPath: `${course.id}/questions/q_img.png`,
      parsedText: "已知矩阵 $A$，求特征值。",
      status: "ready",
      warning: "公式字迹略模糊",
      metadata: { filename: "exam.png", mimeType: "image/png", visionModel: "qwen-vl-max" },
    });

    expect(getQuestion(db, q1.id)).toEqual(q1);
    expect(getQuestion(db, q2.id)).toMatchObject({
      id: q2.id,
      sourceKind: "image",
      assetPath: `${course.id}/questions/q_img.png`,
      parsedText: "已知矩阵 $A$，求特征值。",
      warning: "公式字迹略模糊",
      metadata: { filename: "exam.png", mimeType: "image/png", visionModel: "qwen-vl-max" },
    });
    expect(getQuestion(db, "missing")).toBeNull();

    const list = listQuestionsByCourse(db, course.id);
    expect(list.map((q) => q.id)).toEqual([q2.id, q1.id]);

    // 课程级联删除清理关联题目
    expect(deleteCourse(db, course.id)).toBe(true);
    expect(getQuestion(db, q1.id)).toBeNull();
    expect(getQuestion(db, q2.id)).toBeNull();
  });
});

describe("P1-3 course 领域、coach-repo、session coachMeta 与 note-repo（ADR-019 / ADR-020 / ADR-032）", () => {
  it("createCourse 支持默认与显式持久化 domain='course'", () => {
    const { db } = createTempDatabase();
    const defaultCourse = createCourse(db, { name: "操作系统" });
    const explicitCourse = createCourse(db, {
      name: "数据库系统",
      description: "MySQL / 事务 / 索引",
      domain: "course",
    });

    expect(defaultCourse.domain).toBe("course");
    expect(explicitCourse.domain).toBe("course");
    expect(getCourse(db, explicitCourse.id)).toMatchObject({
      id: explicitCourse.id,
      name: "数据库系统",
      domain: "course",
    });
  });

  it("document-repo 支持 noteRef / noteContentHash、findDocumentByNoteRef 与 updateDocumentNoteHash", () => {
    const { db } = createTempDatabase();
    const courseA = createCourse(db, { name: "数据库专题 A", domain: "course" });
    const courseB = createCourse(db, { name: "数据库专题 B", domain: "course" });

    const doc = createDocument(db, {
      courseId: courseA.id,
      title: "MVCC 原理",
      kind: "markdown",
      sourcePath: `${courseA.id}/raw/doc_mvcc.md`,
      noteRef: "default:mysql/mvcc.md",
      noteContentHash: "hash_v1",
    });

    expect(getDocument(db, doc.id)).toMatchObject({
      noteRef: "default:mysql/mvcc.md",
      noteContentHash: "hash_v1",
    });
    expect(findDocumentByNoteRef(db, courseA.id, "default:mysql/mvcc.md")?.id).toBe(doc.id);
    expect(findDocumentByNoteRef(db, courseB.id, "default:mysql/mvcc.md")).toBeNull();
    expect(findDocumentByNoteRef(db, courseA.id, "default:missing.md")).toBeNull();

    updateDocumentNoteHash(db, doc.id, "hash_v2");
    expect(findDocumentByNoteRef(db, courseA.id, "default:mysql/mvcc.md")?.noteContentHash).toBe(
      "hash_v2",
    );
  });

  it("session-repo 读写 messages.coachMeta 且旧消息/普通消息为 null", () => {
    const { db, course } = setup();
    const session = createSession(db, { courseId: course.id, title: "教练演练" });

    appendMessage(db, {
      sessionId: session.id,
      role: "user",
      content: "MVCC 的 ReadView 怎么判断可见性？",
      mode: "coach",
    });
    appendMessage(db, {
      sessionId: session.id,
      role: "assistant",
      content: "先想一下，一个事务创建 ReadView 时会记录哪几个关键字段？",
      mode: "coach",
      coachMeta: {
        stage: "diagnose",
        nextStage: "probe",
        action: "answer",
        revealCitations: false,
        stuckCount: 0,
        hintCount: 0,
        stretchCount: 0,
        usedEscapeHatch: false,
        criticPassedFirstTry: true,
        criticRewrites: 0,
      },
    });

    const messages = listMessages(db, session.id);
    expect(messages).toHaveLength(2);
    expect(messages[0]?.coachMeta).toBeNull();
    expect(messages[1]?.mode).toBe("coach");
    expect(messages[1]?.coachMeta).toEqual({
      stage: "diagnose",
      nextStage: "probe",
      action: "answer",
      revealCitations: false,
      stuckCount: 0,
      hintCount: 0,
      stretchCount: 0,
      usedEscapeHatch: false,
      criticPassedFirstTry: true,
      criticRewrites: 0,
    });
  });

  it("coach-repo 支持 upsert、reset、question SET NULL 与 session/course 级联删除", () => {
    const { db, course } = setup();
    const session = createSession(db, { courseId: course.id, title: "Redis 教练抽查" });
    const question = createQuestion(db, {
      courseId: course.id,
      sourceKind: "text",
      rawText: "Redis 跳表为什么不用红黑树？",
      parsedText: "Redis 跳表为什么不用红黑树？",
    });

    expect(getCoachState(db, session.id)).toBeNull();
    expect(resetCoachState(db, session.id)).toBeNull();

    const created = upsertCoachState(db, {
      sessionId: session.id,
      courseId: course.id,
      stage: "probe",
      targetTopic: "Redis 跳表",
      questionId: question.id,
      anchorChunkIds: ["ch_1", "ch_2", "ch_1"],
      stuckCount: 1,
      hintCount: 0,
      stretchCount: 0,
      usedEscapeHatch: false,
      lastOutcome: null,
    });
    expect(created).toMatchObject({
      sessionId: session.id,
      courseId: course.id,
      stage: "probe",
      targetTopic: "Redis 跳表",
      questionId: question.id,
      anchorChunkIds: ["ch_1", "ch_2"],
      stuckCount: 1,
      hintCount: 0,
      stretchCount: 0,
      usedEscapeHatch: false,
      lastOutcome: null,
    });

    // 同 sessionId 幂等覆盖更新
    const updated = upsertCoachState(db, {
      sessionId: session.id,
      courseId: course.id,
      stage: "resolved",
      targetTopic: "Redis 跳表",
      questionId: question.id,
      anchorChunkIds: ["ch_1", "ch_2", "ch_3"],
      stuckCount: 1,
      hintCount: 1,
      stretchCount: 1,
      usedEscapeHatch: true,
      lastOutcome: "hinted_pass",
    });
    expect(updated).toMatchObject({
      stage: "resolved",
      anchorChunkIds: ["ch_1", "ch_2", "ch_3"],
      hintCount: 1,
      stretchCount: 1,
      usedEscapeHatch: true,
      lastOutcome: "hinted_pass",
    });

    // resetCoachState 重置回 diagnose 并清零计数
    const reset = resetCoachState(db, session.id);
    expect(reset).toMatchObject({
      sessionId: session.id,
      courseId: course.id,
      stage: "diagnose",
      targetTopic: null,
      questionId: null,
      anchorChunkIds: [],
      stuckCount: 0,
      hintCount: 0,
      stretchCount: 0,
      usedEscapeHatch: false,
      lastOutcome: null,
    });

    // 删除 session 级联删除 coach_states
    expect(deleteSession(db, session.id)).toBe(true);
    expect(getCoachState(db, session.id)).toBeNull();

    // 删除 course 级联删除 coach_states
    const session2 = createSession(db, { courseId: course.id, title: "会话 2" });
    upsertCoachState(db, { sessionId: session2.id, courseId: course.id, stage: "hint" });
    expect(getCoachState(db, session2.id)?.stage).toBe("hint");
    expect(deleteCourse(db, course.id)).toBe(true);
    expect(getCoachState(db, session2.id)).toBeNull();
  });

  it("note-repo 支持快照 CRUD、裁剪淘汰与提案状态流转及外键 SET NULL", () => {
    const { db, course } = setup();
    const session = createSession(db, { courseId: course.id, title: "整理笔记" });

    const s1 = createNoteSnapshot(db, {
      mountId: "default",
      relativePath: "mysql/mvcc.md",
      contentHash: "h1",
      snapshotPath: "default/s1.md",
      reason: "manual_edit",
      sessionId: session.id,
    });
    const s2 = createNoteSnapshot(db, {
      mountId: "default",
      relativePath: "mysql/mvcc.md",
      contentHash: "h2",
      snapshotPath: "default/s2.md",
      reason: "agent_proposal",
      sessionId: session.id,
    });
    const s3 = createNoteSnapshot(db, {
      mountId: "default",
      relativePath: "mysql/mvcc.md",
      contentHash: "h3",
      snapshotPath: "default/s3.md",
      reason: "rollback",
    });

    expect(getNoteSnapshot(db, s2.id)).toEqual(s2);
    expect(getNoteSnapshot(db, "missing")).toBeNull();
    expect(
      listNoteSnapshots(db, { mountId: "default", relativePath: "mysql/mvcc.md" }).map((s) => s.id),
    ).toEqual([s3.id, s2.id, s1.id]);

    // 保留最近 2 份，返回被裁剪的旧快照 s1
    const pruned = pruneOldSnapshots(db, {
      mountId: "default",
      relativePath: "mysql/mvcc.md",
      keep: 2,
    });
    expect(pruned.map((s) => s.id)).toEqual([s1.id]);
    expect(getNoteSnapshot(db, s1.id)).toBeNull();
    expect(
      listNoteSnapshots(db, { mountId: "default", relativePath: "mysql/mvcc.md" }).map((s) => s.id),
    ).toEqual([s3.id, s2.id]);

    // 创建与查询提案
    const p1 = createNoteProposal(db, {
      sessionId: session.id,
      mountId: "default",
      relativePath: "mysql/mvcc.md",
      baseHash: "h2",
      proposedContent: "# MVCC\n新增内容",
      diffText: "--- a/mysql/mvcc.md\n+++ b/mysql/mvcc.md\n@@ -1 +1,2 @@\n # MVCC\n+新增内容",
      summary: "补充 ReadView 规则",
    });
    const p2 = createNoteProposal(db, {
      mountId: "default",
      relativePath: "redis/aof.md",
      baseHash: "h_aof",
      proposedContent: "# AOF",
      diffText: "--- a/redis/aof.md\n+++ b/redis/aof.md",
    });

    expect(getNoteProposal(db, p1.id)).toMatchObject({
      id: p1.id,
      status: "pending",
      snapshotId: null,
      resolvedAt: null,
    });
    expect(listNoteProposals(db, { status: "pending" }).map((p) => p.id)).toEqual([p2.id, p1.id]);
    expect(listNoteProposals(db, { sessionId: session.id }).map((p) => p.id)).toEqual([p1.id]);

    const applied = updateNoteProposalStatus(db, p1.id, "applied", { snapshotId: s2.id });
    expect(applied).toMatchObject({
      id: p1.id,
      status: "applied",
      snapshotId: s2.id,
    });
    expect(applied?.resolvedAt).not.toBeNull();

    const rejected = updateNoteProposalStatus(db, p2.id, "rejected");
    expect(rejected?.status).toBe("rejected");
    expect(listNoteProposals(db, { status: "pending" })).toHaveLength(0);
    expect(listNoteProposals(db, { status: "applied" }).map((p) => p.id)).toEqual([p1.id]);
    expect(updateNoteProposalStatus(db, "missing", "stale")).toBeNull();

    // 删除 session 后，快照与提案记录保留且 sessionId 经 ON DELETE SET NULL 置空
    expect(deleteSession(db, session.id)).toBe(true);
    expect(getNoteSnapshot(db, s2.id)?.sessionId).toBeNull();
    expect(getNoteProposal(db, p1.id)?.sessionId).toBeNull();
  });
});

describe("P1-4 concept-repo、session-summary-repo 与 coach_states.conceptId（ADR-022 / ADR-023 第 1 条）", () => {
  it("upsertConcept 重复抽取同一 slug 保留已有 mastery_level 与 FSRS 参数，并支持按 chunkIds 匹配", () => {
    const { db, course, document } = setup();

    const first = upsertConcept(db, {
      courseId: course.id,
      slug: "gradient-descent",
      title: "梯度下降法",
      description: "初始描述",
      documentId: document.id,
      sourceSummaryId: "sum_1",
      chunkIds: ["ch_1", "ch_2", "ch_1"],
      prerequisites: ["con_linear_algebra"],
    });
    expect(first.created).toBe(true);
    expect(first.concept).toMatchObject({
      courseId: course.id,
      slug: "gradient-descent",
      title: "梯度下降法",
      description: "初始描述",
      documentId: document.id,
      sourceSummaryId: "sum_1",
      chunkIds: ["ch_1", "ch_2"],
      prerequisites: ["con_linear_algebra"],
      masteryLevel: "unseen",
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
      lastEvidenceTier: null,
      lastEvidenceAt: null,
    });

    // 模拟已掌握的 FSRS 状态
    const progressed = updateConceptFsrsAndMastery(db, {
      conceptId: first.concept.id,
      masteryLevel: "mastered",
      fsrs: {
        state: 2,
        due: "2026-12-20T00:00:00.000Z",
        stability: 6.4,
        difficulty: 4.8,
        elapsedDays: 2,
        scheduledDays: 7,
        learningSteps: 0,
        reps: 3,
        lapses: 0,
        lastReview: "2026-12-13T00:00:00.000Z",
      },
      lastEvidenceTier: "verified_pass",
      lastEvidenceAt: "2026-12-13T00:00:00.000Z",
    });
    expect(progressed?.masteryLevel).toBe("mastered");
    expect(progressed?.fsrs.stability).toBeCloseTo(6.4);

    // 重复抽取同一 slug：更新元信息但严禁覆盖掌握度与 FSRS 参数
    const reExtracted = upsertConcept(db, {
      courseId: course.id,
      slug: "gradient-descent",
      title: "梯度下降法（更新版）",
      description: "补充了学习率收敛条件",
      documentId: document.id,
      chunkIds: ["ch_1", "ch_2", "ch_3"],
      prerequisites: ["con_calculus"],
    });
    expect(reExtracted.created).toBe(false);
    expect(reExtracted.concept.id).toBe(first.concept.id);
    expect(reExtracted.concept.title).toBe("梯度下降法（更新版）");
    expect(reExtracted.concept.description).toBe("补充了学习率收敛条件");
    expect(reExtracted.concept.chunkIds).toEqual(["ch_1", "ch_2", "ch_3"]);
    expect(reExtracted.concept.prerequisites).toEqual(["con_calculus"]);
    expect(reExtracted.concept.masteryLevel).toBe("mastered");
    expect(reExtracted.concept.fsrs).toEqual(progressed?.fsrs);
    expect(reExtracted.concept.lastEvidenceTier).toBe("verified_pass");
    expect(reExtracted.concept.lastEvidenceAt).toBe("2026-12-13T00:00:00.000Z");

    const second = upsertConcept(db, {
      courseId: course.id,
      slug: "sgd",
      title: "随机梯度下降",
      chunkIds: ["ch_3"],
    });
    expect(getConceptBySlug(db, course.id, "sgd")?.id).toBe(second.concept.id);
    expect(listConceptsByCourse(db, course.id).map((c) => c.id)).toEqual([
      first.concept.id,
      second.concept.id,
    ]);

    // findConceptsByChunkIds 按重合块数降序排序
    const matched = findConceptsByChunkIds(db, course.id, ["ch_2", "ch_3"]);
    expect(matched.map((c) => c.id)).toEqual([first.concept.id, second.concept.id]);
    expect(findConceptsByChunkIds(db, course.id, [])).toEqual([]);

    // 删除文档时 concept.documentId 经 ON DELETE SET NULL 置空而非级联删除概念
    expect(deleteDocument(db, document.id)).toBe(true);
    expect(getConcept(db, first.concept.id)?.documentId).toBeNull();
  });

  it("mastery_events 血缘读写、countVerifiedPasses 与 coach_states.conceptId 级联行为", () => {
    const { db, course } = setup();
    const session = createSession(db, { courseId: course.id, title: "复习抽查" });
    const msgId = appendMessage(db, {
      sessionId: session.id,
      role: "assistant",
      content: "恭喜独立答对！",
      mode: "coach",
    });

    const { concept } = upsertConcept(db, {
      courseId: course.id,
      slug: "mvcc",
      title: "MVCC ReadView",
      chunkIds: ["ch_1"],
    });

    const e1 = appendMasteryEvent(db, {
      courseId: course.id,
      conceptId: concept.id,
      evidenceTier: "exposure",
      sourceKind: "chat_explain",
      fsrsRating: null,
      sessionId: session.id,
      messageId: msgId,
      usedEscapeHatch: false,
      prevStability: 0,
      nextStability: 0,
      createdAt: "2026-12-13T08:00:00.000Z",
    });
    const e2 = appendMasteryEvent(db, {
      courseId: course.id,
      conceptId: concept.id,
      evidenceTier: "hinted_pass",
      sourceKind: "coach_turn",
      fsrsRating: 2,
      sessionId: session.id,
      messageId: msgId,
      usedEscapeHatch: false,
      prevStability: 0,
      nextStability: 1.2,
      prevDifficulty: 0,
      nextDifficulty: 6.1,
      createdAt: "2026-12-13T09:00:00.000Z",
    });
    const e3 = appendMasteryEvent(db, {
      courseId: course.id,
      conceptId: concept.id,
      evidenceTier: "verified_pass",
      sourceKind: "coach_turn",
      fsrsRating: 3,
      sessionId: session.id,
      messageId: msgId,
      usedEscapeHatch: false,
      prevStability: 1.2,
      nextStability: 3.5,
      prevDifficulty: 6.1,
      nextDifficulty: 5.5,
      note: "无提示独立通关",
      createdAt: "2026-12-13T10:00:00.000Z",
    });

    expect(countVerifiedPasses(db, concept.id)).toBe(1);
    const events = listMasteryEventsByConcept(db, concept.id);
    expect(events.map((e) => e.id)).toEqual([e3.id, e2.id, e1.id]);
    expect(events[0]).toMatchObject({
      evidenceTier: "verified_pass",
      fsrsRating: 3,
      usedEscapeHatch: false,
      prevStability: 1.2,
      nextStability: 3.5,
      note: "无提示独立通关",
    });

    // coach_states 绑定 conceptId 并在 resetCoachState 清空
    const coach = upsertCoachState(db, {
      sessionId: session.id,
      courseId: course.id,
      stage: "probe",
      conceptId: concept.id,
      anchorChunkIds: ["ch_1"],
    });
    expect(coach.conceptId).toBe(concept.id);

    const reset = resetCoachState(db, session.id);
    expect(reset?.conceptId).toBeNull();

    // 重新绑定后删除 concept：coach_states.conceptId 置空，mastery_events 级联删除
    upsertCoachState(db, {
      sessionId: session.id,
      courseId: course.id,
      stage: "probe",
      conceptId: concept.id,
    });
    expect(deleteConcept(db, concept.id)).toBe(true);
    expect(getConcept(db, concept.id)).toBeNull();
    expect(getCoachState(db, session.id)?.conceptId).toBeNull();
    expect(listMasteryEventsByConcept(db, concept.id)).toEqual([]);

    // 删除 session 时 mastery_events 保留且 session_id/message_id 置空；删除 course 级联清空概念与事件
    const { concept: concept2 } = upsertConcept(db, {
      courseId: course.id,
      slug: "b-plus-tree",
      title: "B+ 树",
    });
    const session2 = createSession(db, { courseId: course.id, title: "B+ 树抽查" });
    const msg2Id = appendMessage(db, {
      sessionId: session2.id,
      role: "assistant",
      content: "回答正确",
    });
    appendMasteryEvent(db, {
      courseId: course.id,
      conceptId: concept2.id,
      evidenceTier: "verified_pass",
      sourceKind: "coach_turn",
      fsrsRating: 3,
      sessionId: session2.id,
      messageId: msg2Id,
    });
    expect(deleteSession(db, session2.id)).toBe(true);
    const eventsAfterSessionDelete = listMasteryEventsByConcept(db, concept2.id);
    expect(eventsAfterSessionDelete).toHaveLength(1);
    expect(eventsAfterSessionDelete[0]?.sessionId).toBeNull();
    expect(eventsAfterSessionDelete[0]?.messageId).toBeNull();

    expect(deleteCourse(db, course.id)).toBe(true);
    expect(getConcept(db, concept2.id)).toBeNull();
    expect(listMasteryEventsByConcept(db, concept2.id)).toEqual([]);
  });

  it("session-summary-repo 支持读写、幂等覆盖与 session 级联删除", () => {
    const { db, course } = setup();
    const session = createSession(db, { courseId: course.id, title: "长对话复习" });

    expect(getSessionCognitiveSummary(db, session.id)).toBeNull();

    const created = upsertSessionCognitiveSummary(db, {
      sessionId: session.id,
      coveredUntilMessageId: "msg_8",
      coveredMessageCount: 8,
      currentGoal: "搞清 B+ 树索引与聚簇索引差异",
      confirmedMastery: ["叶子节点双向链表"],
      exposedMisconceptions: ["误以为非聚簇索引保存整行记录"],
      openQuestions: ["覆盖索引如何避免回表？"],
      updatedAt: "2026-12-13T10:00:00.000Z",
    });
    expect(created).toEqual({
      sessionId: session.id,
      coveredUntilMessageId: "msg_8",
      coveredMessageCount: 8,
      currentGoal: "搞清 B+ 树索引与聚簇索引差异",
      confirmedMastery: ["叶子节点双向链表"],
      exposedMisconceptions: ["误以为非聚簇索引保存整行记录"],
      openQuestions: ["覆盖索引如何避免回表？"],
      updatedAt: "2026-12-13T10:00:00.000Z",
    });

    const updated = upsertSessionCognitiveSummary(db, {
      sessionId: session.id,
      coveredUntilMessageId: "msg_12",
      coveredMessageCount: 12,
      currentGoal: "掌握覆盖索引与最左前缀原则",
      confirmedMastery: ["叶子节点双向链表", "覆盖索引避免回表"],
      exposedMisconceptions: ["范围查询后联合索引失效条件混淆"],
      openQuestions: [],
      updatedAt: "2026-12-13T11:00:00.000Z",
    });
    expect(updated.coveredUntilMessageId).toBe("msg_12");
    expect(updated.coveredMessageCount).toBe(12);
    expect(updated.confirmedMastery).toEqual(["叶子节点双向链表", "覆盖索引避免回表"]);
    expect(getSessionCognitiveSummary(db, session.id)).toEqual(updated);

    // 删除 session 级联清理 session_cognitive_summaries
    expect(deleteSession(db, session.id)).toBe(true);
    expect(getSessionCognitiveSummary(db, session.id)).toBeNull();
  });
});
