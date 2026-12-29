import { describe, expect, it } from "vitest";

import { estimateTokens } from "@study-agent/shared";

import { segmentForFts } from "../utils/segment.js";
import { chunkPages } from "./chunk.js";
import type { ExtractedPage } from "./types.js";

function paragraph(char: string, length: number): string {
  return char.repeat(length);
}

describe("chunkPages", () => {
  it("中文分块长度在 400–800，保留页码与哈希", () => {
    const pages: ExtractedPage[] = [
      { page: 1, text: `# 第一章\n\n${paragraph("甲", 900)}` },
      { page: 2, text: paragraph("乙", 900) },
      { page: 3, text: paragraph("丙", 900) },
    ];
    const chunks = chunkPages(pages);
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    for (const chunk of chunks) {
      expect(chunk.text.length).toBeGreaterThanOrEqual(400);
      expect(chunk.text.length).toBeLessThanOrEqual(800);
      expect(chunk.contentHash).toHaveLength(24);
      expect(chunk.tokenCount).toBe(estimateTokens(chunk.text));
      expect(chunk.pageStart).toBeGreaterThanOrEqual(1);
      expect(chunk.pageEnd).toBeGreaterThanOrEqual(chunk.pageStart);
      expect(chunk.pageEnd).toBeLessThanOrEqual(3);
      expect(chunk.sectionPath).toBe("第一章");
    }
    expect(chunks.map((chunk) => chunk.ordinal)).toEqual(
      chunks.map((_, index) => index),
    );
  });

  it("保留约 100 字重叠，便于跨块检索", () => {
    const text = Array.from({ length: 100 }, (_, index) => `第${index}段讲梯度下降。`).join(
      "",
    );
    const chunks = chunkPages([{ page: 1, text }]);
    expect(chunks.length).toBeGreaterThan(1);
    const firstTail = chunks[0]?.text.slice(-60) ?? "";
    const secondHead = chunks[1]?.text.slice(0, 120) ?? "";
    expect(secondHead).toContain(firstTail.slice(0, 40));
  });

  it("跨页 chunk 记录起止页", () => {
    const pages: ExtractedPage[] = [
      { page: 1, text: paragraph("甲", 350) },
      { page: 2, text: paragraph("乙", 350) },
      { page: 3, text: paragraph("丙", 350) },
    ];
    const chunks = chunkPages(pages);
    expect(chunks.some((chunk) => chunk.pageStart === 1 && chunk.pageEnd >= 2)).toBe(
      true,
    );
  });

  it("空文档返回空数组，不产生空 chunk", () => {
    expect(chunkPages([])).toEqual([]);
    expect(chunkPages([{ page: 1, text: "   \n\n  " }])).toEqual([]);
  });

  it("短文档单块且不超长", () => {
    const chunks = chunkPages([{ page: 1, text: "只有一句话。" }]);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.text.length).toBeLessThan(400);
    expect(chunks[0]?.pageStart).toBe(1);
  });

  it("中文 bigram 与索引共用 segmentForFts", () => {
    expect(segmentForFts("学习计划")).toBe("学习 习计 计划");
  });

  it("PDF 内置书签按页映射 sectionPath，无 Markdown 标题时生效（ADR-013）", () => {
    const pages: ExtractedPage[] = [
      { page: 1, text: paragraph("甲", 450) },
      { page: 2, text: paragraph("乙", 450) },
      { page: 3, text: paragraph("丙", 450) },
    ];
    const chunks = chunkPages(pages, {
      outline: [
        { page: 1, title: "第一节 磁盘布局" },
        { page: 3, title: "第二节 崩溃恢复" },
      ],
    });
    expect(chunks[0]?.sectionPath).toBe("第一节 磁盘布局");
    expect(chunks.at(-1)?.sectionPath).toBe("第二节 崩溃恢复");
  });

  it("窗口内同时存在句号与排版换行时优先在句号处切块", () => {
    const sentenceA = `${"甲".repeat(260)}\n${"乙".repeat(220)}。`;
    const sentenceB = `${"丙".repeat(240)}\n${"丁".repeat(240)}。`;
    const chunks = chunkPages([{ page: 1, text: `${sentenceA}${sentenceB}` }]);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]?.text.endsWith("。")).toBe(true);
  });

  it("英文课件分块重叠起点与兜底切分严格对齐词界/句界，杜绝英文单词腰斩（I-27 / ADR-024）", () => {
    const words = [
      "Architecture",
      "Compaction",
      "Amplification",
      "Serialization",
      "Checkpointing",
      "Virtualization",
      "Synchronization",
      "Implementation",
    ];
    const englishPages: ExtractedPage[] = Array.from({ length: 4 }, (_, pageIdx) => ({
      page: pageIdx + 1,
      text: Array.from({ length: 18 }, (__, lineIdx) => {
        const w1 = words[(pageIdx * 3 + lineIdx) % words.length]!;
        const w2 = words[(pageIdx * 5 + lineIdx + 1) % words.length]!;
        return `${w1} governs ${w2} throughput across storage subsystems and memory hierarchy`;
      }).join("\n"),
    }));

    const fullText = englishPages.map((p) => p.text).join("\n\n");
    const chunks = chunkPages(englishPages);
    expect(chunks.length).toBeGreaterThanOrEqual(4);

    const isWordChar = (ch: string | undefined): boolean =>
      ch !== undefined && /[A-Za-z0-9_]/.test(ch);

    for (const chunk of chunks) {
      const idx = fullText.indexOf(chunk.text);
      expect(idx).toBeGreaterThanOrEqual(0);
      // 块首不能落在英文单词中间
      if (idx > 0 && isWordChar(chunk.text[0])) {
        expect(isWordChar(fullText[idx - 1])).toBe(false);
      }
      // 块尾不能落在英文单词中间
      const endIdx = idx + chunk.text.length;
      if (endIdx < fullText.length && isWordChar(chunk.text.at(-1))) {
        expect(isWordChar(fullText[endIdx])).toBe(false);
      }
    }
  });
});
