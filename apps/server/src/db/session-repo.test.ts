import { afterEach, describe, expect, it } from "vitest";

import { closeAllTempDatabases, createTempDatabase } from "../test-support/database.js";
import { createCourse } from "./repositories/course-repo.js";
import {
  appendMessage,
  createSession,
  getSession,
  listMessages,
  listSessions,
} from "./repositories/session-repo.js";

afterEach(() => {
  closeAllTempDatabases();
});

function setup() {
  const { db } = createTempDatabase();
  const course = createCourse(db, { name: "机器学习" });
  return { db, course };
}

function countMessages(db: ReturnType<typeof setup>["db"]): number {
  const row = db.prepare("SELECT COUNT(*) AS total FROM messages").get() as { total: number };
  return row.total;
}

describe("会话 CRUD", () => {
  it("创建后可读取，默认字段为 null，缺省 id 带前缀", () => {
    const { db, course } = setup();

    const session = createSession(db, { courseId: course.id, title: "第一讲答疑" });
    expect(session.id).toMatch(/^session_/);
    expect(session.courseId).toBe(course.id);
    expect(session.title).toBe("第一讲答疑");
    expect(session.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(session.updatedAt).toBe(session.createdAt);
    expect(getSession(db, session.id)).toEqual(session);

    const minimal = createSession(db);
    expect(minimal.courseId).toBeNull();
    expect(minimal.title).toBeNull();

    const explicit = createSession(db, { id: "session_fixed", title: null });
    expect(explicit.id).toBe("session_fixed");
    expect(getSession(db, "missing")).toBeNull();
  });

  it("列表可按课程过滤，课程外会话不混入", () => {
    const { db, course } = setup();
    const inCourse = createSession(db, { courseId: course.id, title: "课内" });
    createSession(db, { title: "无课程" });

    expect(listSessions(db)).toHaveLength(2);
    expect(listSessions(db, course.id).map((session) => session.id)).toEqual([inCourse.id]);
    expect(listSessions(db, "missing-course")).toEqual([]);
  });
});

describe("消息追加与读取", () => {
  it("按写入顺序读取，并保留 citations / grounding", () => {
    const { db, course } = setup();
    const session = createSession(db, { courseId: course.id, title: "引用" });
    db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(
      "2000-01-01T00:00:00.000Z",
      session.id,
    );

    const citations = [
      {
        chunkId: "ch_1",
        documentId: "doc_1",
        courseId: course.id,
        documentTitle: "第一讲讲义",
        pageStart: 3,
        pageEnd: 4,
        quote: "机器学习的定义",
      },
    ];

    appendMessage(db, {
      sessionId: session.id,
      role: "assistant",
      content: "答案",
      citations,
      grounding: "grounded",
      stopReason: "length",
    });
    appendMessage(db, { sessionId: session.id, role: "user", content: "问题" });

    const messages = listMessages(db, session.id);
    expect(messages.map((message) => message.role)).toEqual(["assistant", "user"]);
    expect(messages[0]?.content).toBe("答案");
    expect(messages[0]?.citations).toEqual(citations);
    expect(messages[0]?.grounding).toBe("grounded");
    expect(messages[0]?.stopReason).toBe("length");
    expect(messages[0]?.sessionId).toBe(session.id);
    expect(messages[1]?.citations).toBeNull();
    expect(messages[1]?.grounding).toBeNull();
    expect(messages[1]?.stopReason).toBeNull();

    const updated = getSession(db, session.id);
    expect(updated?.updatedAt).not.toBe("2000-01-01T00:00:00.000Z");
    expect(listMessages(db, "missing-session")).toEqual([]);
  });

  it("会话不存在时外键报错，且不留下消息", () => {
    const { db } = setup();
    expect(() =>
      appendMessage(db, { sessionId: "missing-session", role: "user", content: "你好" }),
    ).toThrow(/FOREIGN KEY/i);
    expect(countMessages(db)).toBe(0);
  });

  it("重复消息 id 整体失败，不重复写入", () => {
    const { db } = setup();
    const session = createSession(db);
    appendMessage(db, { id: "msg_fixed", sessionId: session.id, role: "user", content: "一" });

    expect(() =>
      appendMessage(db, { id: "msg_fixed", sessionId: session.id, role: "user", content: "二" }),
    ).toThrow(/UNIQUE/i);
    expect(listMessages(db, session.id)).toHaveLength(1);
    expect(listMessages(db, session.id)[0]?.content).toBe("一");
  });

  it("删除会话时消息级联删除", () => {
    const { db } = setup();
    const session = createSession(db);
    appendMessage(db, { sessionId: session.id, role: "user", content: "一" });
    appendMessage(db, { sessionId: session.id, role: "assistant", content: "二" });

    db.prepare("DELETE FROM sessions WHERE id = ?").run(session.id);

    expect(getSession(db, session.id)).toBeNull();
    expect(listMessages(db, session.id)).toEqual([]);
    expect(countMessages(db)).toBe(0);
  });
});
