import { describe, expect, it } from "vitest";

import { CitationStreamParser, parseCitationsWithOffsets } from "./citation-parser.js";

describe("CitationStreamParser", () => {
  it("标记被任意切分时也能解析且不泄漏到正文", () => {
    const parser = new CitationStreamParser();
    const pieces = [
      "梯度下降沿着",
      "负梯度方向更新参数",
      "[[ci",
      "te:ch_1|沿着负梯度",
      "方向更新参数]]",
      "。",
    ];
    let text = "";
    for (const piece of pieces) {
      text += parser.feed(piece).text;
    }
    text += parser.finish().text;
    expect(text).toBe("梯度下降沿着负梯度方向更新参数。");
    expect(parser.getMalformed()).toEqual([]);
    const result = parser.finish();
    expect(result.citations).toHaveLength(1);
    expect(result.citations[0]?.claim.chunkId).toBe("ch_1");
    expect(result.citations[0]?.claim.quote).toBe(
      "沿着负梯度方向更新参数",
    );
  });

  it("多个引用按出现顺序返回", () => {
    const parser = new CitationStreamParser();
    const result = parser.feed(
      "第一点[[cite:ch_1|引用一]]，第二点[[cite:ch_2|引用二]]。",
    );
    expect(result.text).toBe("第一点，第二点。");
    expect(result.citations.map((item) => item.claim.chunkId)).toEqual([
      "ch_1",
      "ch_2",
    ]);
  });

  it("非法标记不进入正文并被记录", () => {
    const parser = new CitationStreamParser();
    const result = parser.feed("答案[[cite:没有分隔符]]继续");
    expect(result.text).toBe("答案继续");
    expect(result.citations).toEqual([]);
    expect(parser.getMalformed()).toHaveLength(1);
  });

  it("未闭合标记在结束时被丢弃", () => {
    const parser = new CitationStreamParser();
    const first = parser.feed("答案[[cite:ch_1|未闭合");
    expect(first.text).toBe("答案");
    const finished = parser.finish();
    expect(finished.text).toBe("");
    expect(finished.citations).toEqual([]);
    expect(parser.getMalformed()).toHaveLength(1);
  });

  it("普通文本末尾的 '[' 前缀会被保留到下一次 feed", () => {
    const parser = new CitationStreamParser();
    const first = parser.feed("答案[");
    expect(first.text).toBe("答案");
    const second = parser.feed("[cite:ch_1|引用]]");
    expect(second.text).toBe("");
    expect(parser.finish().citations[0]?.claim.chunkId).toBe("ch_1");
  });

  it("输出引用标记在去标记正文中的偏移量（ADR-015）", () => {
    const raw = "  第一段结论。[[cite:ch_1|摘句一]]\n\n第二段补充说明。[[cite:ch_2|摘句二]]  ";
    const parsed = parseCitationsWithOffsets(raw);
    expect(parsed.text).toBe("第一段结论。\n\n第二段补充说明。");
    expect(parsed.citations).toHaveLength(2);
    expect(parsed.citations[0]?.offset).toBe("第一段结论。".length);
    expect(parsed.citations[1]?.offset).toBe(parsed.text.length);
  });

  it("Markdown 表格内转义管道符 [[cite:chunkId\\|quote]] 还原 chunkId 与摘句内管道符（I-30 / ADR-024）", () => {
    const raw = "| 特性 | 说明 |\n| --- | --- |\n| 索引 | 支持范围查询 [[cite:doc_02_v1_046\\|B+Tree \\| Hash Index]] |";
    const parsed = parseCitationsWithOffsets(raw);
    expect(parsed.malformed).toEqual([]);
    expect(parsed.citations).toHaveLength(1);
    expect(parsed.citations[0]?.chunkId).toBe("doc_02_v1_046");
    expect(parsed.citations[0]?.quote).toBe("B+Tree | Hash Index");
    expect(parsed.text).toContain("| 索引 | 支持范围查询  |");
  });

  it("剥离引用标记后清理残留空括号 （） / () / （、） 并同步平移偏移，保留非引用空括号 f()（I-26 / ADR-024）", () => {
    const raw =
      "函数 f() 返回空值（[[cite:ch_1|摘句一]]）。\n\n多源结论（[[cite:ch_1|摘句一]]、[[cite:ch_2|摘句二]]）。\n\nEnglish ([[cite:ch_2|quote two]]).";
    const parsed = parseCitationsWithOffsets(raw);
    expect(parsed.text).toBe("函数 f() 返回空值。\n\n多源结论。\n\nEnglish .");
    expect(parsed.text).not.toContain("（）");
    expect(parsed.text).not.toContain("（、）");
    expect(parsed.text).toContain("f()");
    expect(parsed.citations).toHaveLength(4);
    expect(parsed.citations[0]?.offset).toBe("函数 f() 返回空值".length);
    expect(parsed.citations[1]?.offset).toBe("函数 f() 返回空值。\n\n多源结论".length);
    expect(parsed.citations[2]?.offset).toBe("函数 f() 返回空值。\n\n多源结论".length);

    // 流式任意切分同样干净剥离空括号
    const streamParser = new CitationStreamParser();
    const streamedPieces = ["结论（", "[[cite:ch_1|摘", "句一]]", "、[[cite:ch_2|摘句二]]", "）。"];
    let streamed = "";
    for (const piece of streamedPieces) {
      streamed += streamParser.feed(piece).text;
    }
    streamed += streamParser.finish().text;
    expect(streamed).toBe("结论。");
  });
});
