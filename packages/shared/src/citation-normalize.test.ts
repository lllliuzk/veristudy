import { describe, expect, it } from "vitest";

import {
  CITATION_COVERAGE_THRESHOLD,
  findQuote,
  locateQuoteInRuns,
  locateQuoteRanges,
  normalizeCitationText,
  splitQuoteSegments,
} from "./citation-normalize.js";

describe("citation-normalize（前后端共享引用归一化与定位）", () => {
  it("normalizeCitationText 处理全角、连字、大小写、空白与标点差异", () => {
    expect(normalizeCitationText("  ＡＢＣ—123\n\t“你好”，世界！ ")).toBe(
      "abc123你好世界",
    );
    expect(normalizeCitationText("ﬁle-system (B-Tree)")).toBe("filesystembtree");
  });

  it("splitQuoteSegments 按省略号拆分并归一化", () => {
    expect(splitQuoteSegments("有序日志要求数据块...先于元数据落盘")).toEqual([
      "有序日志要求数据块",
      "先于元数据落盘",
    ]);
    expect(splitQuoteSegments("第一段……第二段")).toEqual(["第一段", "第二段"]);
  });

  it("findQuote 支持标点/换行容错与省略号分段覆盖率校验", () => {
    const chunk =
      "文件系统在崩溃恢复时，有序日志（Ordered Journaling）要求数据块必须先于元数据事务落盘，以防止悬空指针。";
    expect(findQuote(chunk, "有序日志 Ordered Journaling 要求数据块必须先于元数据事务落盘")).toBe(
      true,
    );
    expect(findQuote(chunk, "有序日志（Ordered Journaling）...先于元数据事务落盘")).toBe(true);
    expect(
      findQuote(
        chunk,
        "有序日志要求数据块...一段完全不存在于原文中的长句子用来拉低覆盖率",
        CITATION_COVERAGE_THRESHOLD,
      ),
    ).toBe(false);
    expect(findQuote(chunk, "")).toBe(false);
    expect(findQuote(chunk, "不存在")).toBe(false);
  });

  it("locateQuoteRanges 返回原始文本中的精确字符偏移，忽略空白与标点差异", () => {
    const source = "第一段。\n有序日志（Ordered\nJournaling）要求  数据块先于元数据落盘！\n结尾。";
    const quote = "有序日志 Ordered Journaling 要求数据块先于元数据落盘";
    const ranges = locateQuoteRanges(source, quote);
    expect(ranges).toHaveLength(1);
    const extracted = source.slice(ranges[0]!.start, ranges[0]!.end);
    expect(extracted).toBe("有序日志（Ordered\nJournaling）要求  数据块先于元数据落盘");
    expect(normalizeCitationText(extracted)).toBe(normalizeCitationText(quote));
  });

  it("locateQuoteRanges 支持省略号拆段并按顺序返回各命中段", () => {
    const source = "步骤一：写入数据块到磁盘。中间略去若干说明。步骤二：提交元数据日志并原子切换指针。";
    const quote = "写入数据块到磁盘...提交元数据日志并原子切换指针";
    const ranges = locateQuoteRanges(source, quote);
    expect(ranges).toHaveLength(2);
    expect(source.slice(ranges[0]!.start, ranges[0]!.end)).toBe("写入数据块到磁盘");
    expect(source.slice(ranges[1]!.start, ranges[1]!.end)).toBe("提交元数据日志并原子切换指针");
  });

  it("locateQuoteInRuns 跨多个 PDF 文本层 span 精确定位并处理连字（ﬁ）", () => {
    const runs = [
      "Chapter 8: ",
      "The ﬁle ",
      "system uses ",
      "Copy-on-Write (CoW)",
      " to guarantee atomicity.",
    ];
    const quote = "file system uses copy on write cow";
    const ranges = locateQuoteInRuns(runs, quote);
    expect(ranges).toEqual([
      { runIndex: 1, start: 4, end: 7 },
      { runIndex: 2, start: 0, end: 11 },
      { runIndex: 3, start: 0, end: 18 },
    ]);
    const joined = ranges
      .map((r) => runs[r.runIndex]!.slice(r.start, r.end))
      .join("");
    expect(normalizeCitationText(joined)).toBe(normalizeCitationText(quote));
  });

  it("与 findQuote 保持严格一致：可验证摘句必可定位，不可验证摘句返回空数组", () => {
    const cases: Array<{ source: string; quote: string }> = [
      { source: "梯度下降通过沿负梯度方向迭代更新参数。", quote: "沿负梯度方向迭代更新参数" },
      { source: "ＡＰＩ　设计遵循单一职责。", quote: "api设计遵循单一职责" },
      { source: "缓存失效时需重新加载页面。", quote: "完全无关的伪造摘句" },
      { source: "只有四个字。", quote: "五个字不匹配" },
      { source: "前半句在原文中，中间是解释，后半句也在原文中。", quote: "前半句在原文中...后半句也在原文中" },
    ];
    for (const item of cases) {
      expect(locateQuoteRanges(item.source, item.quote).length > 0).toBe(
        findQuote(item.source, item.quote),
      );
    }
  });

  it("长摘句（≥12字）保序词项 / CJK 4-gram 高阈值覆盖（≥0.85）：容忍口语虚词与微差，严拒胡编伪造（I-37 / ADR-024）", () => {
    // 1. 课堂口语实录省略口头禅（无省略号）→ findQuote 与 locateQuoteRanges 同时命中
    const transcript =
      "那么老师讲到我们在做写入的时候呢，首先会把数据写进内存里的 MemTable，然后再追加写到预写日志里。";
    const cleanedQuote = "我们在做写入的时候首先会把数据写进内存里的 MemTable";
    expect(findQuote(transcript, cleanedQuote)).toBe(true);
    expect(locateQuoteRanges(transcript, cleanedQuote).length).toBeGreaterThan(0);

    // 2. 英文长句省略单个修饰词 → 同时命中
    const englishSlide =
      "Write amplification occurs during background compaction across multiple levels in an LSM-Tree storage engine.";
    const englishQuote =
      "Write amplification occurs during compaction across multiple levels in an LSM-Tree";
    expect(findQuote(englishSlide, englishQuote)).toBe(true);
    expect(locateQuoteRanges(englishSlide, englishQuote).length).toBeGreaterThan(0);

    // 3. 伪造长句（仅蹭个别关键词，覆盖率远低于 0.85）→ 严格拦截
    const fabricatedZh = "我们在做写入的时候会使用区块链共识算法验证全部历史交易记录";
    expect(findQuote(transcript, fabricatedZh)).toBe(false);
    expect(locateQuoteRanges(transcript, fabricatedZh)).toEqual([]);

    const fabricatedEn =
      "Write amplification guarantees zero latency in distributed consensus protocols";
    expect(findQuote(englishSlide, fabricatedEn)).toBe(false);
    expect(locateQuoteRanges(englishSlide, fabricatedEn)).toEqual([]);

    // 4. 短摘句（< 12 字）不做模糊放行
    expect(findQuote(transcript, "写入时先写日志")).toBe(false);
    expect(locateQuoteRanges(transcript, "写入时先写日志")).toEqual([]);
  });
});
