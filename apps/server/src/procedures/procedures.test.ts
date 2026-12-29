import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createCourse, createSession } from "../db/index.js";
import { createTestConfig } from "../test-support/config.js";
import { closeAllTempDatabases, createTempDatabase } from "../test-support/database.js";
import { parseProcedureMarkdown, serializeProcedureMarkdown } from "./frontmatter.js";
import { ProcedureService } from "./service.js";

const tempDirs: string[] = [];

async function makeService() {
  const dir = await mkdtemp(join(tmpdir(), "study-agent-proc-"));
  tempDirs.push(dir);
  const dataDir = join(dir, "data");
  const { db } = createTempDatabase();
  const config = createTestConfig({ dataDir });
  const service = new ProcedureService({ db, config, fastChat: null });
  await service.initialize();
  return { dir, dataDir, db, service };
}

afterEach(async () => {
  closeAllTempDatabases();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("ADR-030 可版本化演进的 Procedure 流程记忆", () => {
  it("frontmatter 序列化与反序列化双向等价，且拒绝非法 ID / 缺分隔符", () => {
    const md = serializeProcedureMarkdown({
      id: "teaching.custom",
      title: "自定义精讲",
      version: 2,
      scope: "course",
      modes: ["chat", "coach"],
      enabled: true,
      trigger: "概念拆解",
      steps: ["直觉类比", "严格定义", "边界反问"],
      successCriteria: ["有引用", "有反问"],
      body: "示例语言优先使用 TypeScript。",
    });
    const parsed = parseProcedureMarkdown(md);
    expect(parsed.id).toBe("teaching.custom");
    expect(parsed.version).toBe(2);
    expect(parsed.modes).toEqual(["chat", "coach"]);
    expect(parsed.steps).toEqual(["直觉类比", "严格定义", "边界反问"]);
    expect(parsed.body).toBe("示例语言优先使用 TypeScript。");

    expect(() => parseProcedureMarkdown("no frontmatter")).toThrow();
    expect(() =>
      parseProcedureMarkdown("---\nid: ../escape\nversion: 1\nscope: course\ntrigger: t\nsteps:\n  - a\nsuccess_criteria: []\n---\n"),
    ).toThrow();
  });

  it("自动初始化 3 套内置种子流程到隔离 dataDir，绝不污染仓库目录", async () => {
    const { dataDir, service } = await makeService();
    expect(service.rootDir).toBe(join(dataDir, "procedures"));
    expect(service.historyDir).toBe(join(dataDir, "procedures-history"));

    const listed = await service.listProcedures();
    const ids = listed.procedures.map((p) => p.id);
    expect(ids).toEqual([
      "teaching.concept_deep_dive",
      "teaching.course_default",
      "teaching.exam_cram",
    ]);
    expect(listed.procedures.every((p) => p.version === 1)).toBe(true);
  });

  it("生效优先级与模式隔离：默认不强绑、direct 永不注入、coach 隐藏态只放行显式支持流程", async () => {
    const { db, service } = await makeService();
    const course = createCourse(db, { name: "数据库" });
    const session = createSession(db, { courseId: course.id, title: "事务" });

    // 默认不强绑
    expect(
      await service.resolveForTurn({
        course,
        session,
        mode: "chat",
        intent: "retrieve",
        coachRevealCitations: true,
      }),
    ).toBeUndefined();

    // 显式指定但 intent === direct → 永不注入
    expect(
      await service.resolveForTurn({
        course,
        session,
        requestedProcedureId: "teaching.course_default",
        mode: "chat",
        intent: "direct",
        coachRevealCitations: true,
      }),
    ).toBeUndefined();

    // coach 隐藏态阻止仅含 modes: [chat] 的流程
    expect(
      await service.resolveForTurn({
        course,
        session,
        requestedProcedureId: "teaching.course_default",
        mode: "coach",
        intent: "retrieve",
        coachRevealCitations: false,
      }),
    ).toBeUndefined();

    // coach 隐藏态放行显式包含 "coach" 的 teaching.concept_deep_dive
    const coachProc = await service.resolveForTurn({
      course,
      session,
      requestedProcedureId: "teaching.concept_deep_dive",
      mode: "coach",
      intent: "retrieve",
      coachRevealCitations: false,
    });
    expect(coachProc?.id).toBe("teaching.concept_deep_dive");

    // 显式传 "none" 可覆盖会话与课程默认绑定
    expect(
      await service.resolveForTurn({
        course: { ...course, defaultProcedureId: "teaching.course_default" },
        session: { ...session, procedureId: "teaching.exam_cram" },
        requestedProcedureId: "none",
        mode: "chat",
        intent: "retrieve",
        coachRevealCitations: true,
      }),
    ).toBeUndefined();
  });

  it("Diff 提案审批升版、base_hash 乐观锁冲突 409 与可逆回滚全链路", async () => {
    const { service } = await makeService();

    const proposal = await service.evolveProposal("teaching.course_default", {
      feedback: "增加 1 条与上一节知识点的串联回顾",
    });
    expect(proposal.status).toBe("pending");
    expect(proposal.diffText).toContain("@@");

    // 应用成功升为 v2
    const applied = await service.applyProposal(proposal.id);
    expect(applied.proposal.status).toBe("applied");
    expect(applied.procedure.version).toBe(2);
    expect(applied.procedure.steps.some((s) => s.includes("串联回顾"))).toBe(true);

    // 制造 base_hash 过期冲突
    const staleProposal = await service.evolveProposal("teaching.course_default", {
      feedback: "补充英文术语对照",
    });
    const activePath = join(service.rootDir, "teaching.course_default.md");
    const raw = await readFile(activePath, "utf8");
    await writeFile(activePath, `${raw}\n<!-- external change -->\n`, "utf8");
    await expect(service.applyProposal(staleProposal.id)).rejects.toMatchObject({
      statusCode: 409,
      code: "proposal_stale",
    });

    // 回滚至 v1，生成递增 v3 并恢复 v1 步骤，同时保留完整历史
    const rolled = await service.rollbackProcedure("teaching.course_default", 1);
    expect(rolled.version).toBe(3);
    expect(rolled.steps.some((s) => s.includes("串联回顾"))).toBe(false);
    const detail = await service.getProcedureDetail("teaching.course_default");
    expect(detail.versions.map((v) => v.version)).toEqual([3, 2, 1]);
  });

  it("拒绝路径逃逸 ID（.. / 分隔符）", async () => {
    const { service } = await makeService();
    await expect(service.getProcedureRecord("../secret")).rejects.toMatchObject({
      statusCode: 400,
    });
    await expect(
      service.saveManualProcedure("bad/id", {
        steps: ["step 1"],
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});
