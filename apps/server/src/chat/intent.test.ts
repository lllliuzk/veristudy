import { describe, expect, it } from "vitest";

import {
  chatIntents,
  classifyIntent,
  matchOutlineDocumentIds,
  normalizeIntentInput,
  selectChatRole,
  type ChatIntent,
} from "./intent.js";

/** 断言辅助：统一检查 intent 与 reason，避免每行重复字段拼写。 */
function expectIntent(input: string, intent: ChatIntent, reason: string): void {
  expect(classifyIntent(input)).toEqual({ intent, reason });
}

describe("classifyIntent：direct（寒暄 / 致谢 / 确认 / 告别）", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["你好", "greeting"],
    ["您好！", "greeting"],
    ["hello", "greeting"],
    ["How are you?", "greeting"],
    ["嗨～", "greeting"],
    ["谢谢", "thanks"],
    ["谢谢你！", "thanks"],
    ["thanks", "thanks"],
    ["Thank you so much!", "thanks"],
    ["好的，谢谢", "thanks"],
    ["收到", "ack"],
    ["明白了。", "ack"],
    ["ok", "ack"],
    ["再见", "farewell"],
    ["bye!", "farewell"],
  ];

  for (const [input, reason] of cases) {
    it(`「${input}」→ direct（${reason}）`, () => {
      expectIntent(input, "direct", reason);
    });
  }
});

describe("classifyIntent：direct（澄清 / 能力询问）", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["你能再说清楚一点吗", "clarification"],
    ["你是什么意思", "clarification"],
    ["你能做什么", "clarification"],
    ["你是谁", "clarification"],
    ["怎么用？", "clarification"],
    ["what do you mean", "clarification"],
    ["who are you", "clarification"],
  ];

  for (const [input, reason] of cases) {
    it(`「${input}」→ direct（${reason}）`, () => {
      expectIntent(input, "direct", reason);
    });
  }
});

describe("classifyIntent：direct（纯追问 / 续写）", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["那它呢", "follow_up"],
    ["然后呢", "follow_up"],
    ["还有呢", "follow_up"],
    ["为什么", "follow_up"],
    ["举个例子", "follow_up"],
    ["继续", "continue"],
    ["接着说", "continue"],
    ["继续写", "continue"],
    ["往下讲", "continue"],
    ["continue", "continue"],
    ["go on", "continue"],
    ["再说说", "follow_up"],
    ["具体点", "follow_up"],
    ["展开讲讲", "follow_up"],
    ["具体说说", "follow_up"],
    ["why", "follow_up"],
  ];

  for (const [input, reason] of cases) {
    it(`「${input}」→ direct（${reason}）`, () => {
      expectIntent(input, "direct", reason);
    });
  }
});

describe("classifyIntent：outline（概述词 + 范围名词同时出现）", () => {
  const cases: readonly string[] = [
    "01Introduction 这个课件讲了什么",
    "总结一下第二章的重点",
    "这门课的大纲是什么",
    "第一章的目录是什么",
    "整章主要讲了什么",
    "每个章节的内容概要",
    "Chapter 3 的 summary",
    "08节主要讲了什么",
    "8章总结",
    "第3节重点",
    "第八讲概述",
    "Lec 08 讲了什么",
    "Section 3 summary",
    "02讲都讲了哪些内容",
    "第二讲有哪些内容",
    "这份课件包含哪些主题",
    "这门课涵盖了什么",
    "第三章涵盖哪些知识点",
  ];

  for (const input of cases) {
    it(`「${input}」→ outline`, () => {
      expectIntent(input, "outline", "outline_keyword");
    });
  }
});

describe("classifyIntent：outline 反例与 retrieve 默认档", () => {
  it("「总结一下梯度下降的步骤」没有范围名词 → retrieve", () => {
    expectIntent("总结一下梯度下降的步骤", "retrieve", "default");
  });

  it("普通数字量词或“节点”名词不误触发章号匹配（ADR-013）", () => {
    expectIntent("总结一下梯度下降的3个步骤", "retrieve", "default");
    expectIntent("总结一下二叉树8节点的性质", "retrieve", "default");
    expectIntent("图8讲了什么", "retrieve", "default");
  });

  it("支持课程文档标题感知与单章自动聚焦匹配（I-14 / ADR-013）", () => {
    const titles = ["01_导论.pdf", "03_正则化.pdf", "08_文件系统.pdf"];
    expect(classifyIntent("文件系统主要讲了什么", { documentTitles: titles })).toEqual({
      intent: "outline",
      reason: "outline_document_title",
    });
    expect(classifyIntent("08讲了什么", { documentTitles: titles })).toEqual({
      intent: "outline",
      reason: "outline_document_title",
    });
    // 未命中任何文档名且无范围词时仍走 retrieve
    expect(classifyIntent("梯度下降主要讲了什么", { documentTitles: titles })).toEqual({
      intent: "retrieve",
      reason: "default",
    });

    const docs = [
      { documentId: "doc_01", title: "01_导论.pdf" },
      { documentId: "doc_03", title: "03_正则化.pdf" },
      { documentId: "doc_08", title: "08_文件系统.pdf" },
    ];
    expect(matchOutlineDocumentIds("08节主要讲了什么", docs)).toEqual(["doc_08"]);
    expect(matchOutlineDocumentIds("文件系统总结", docs)).toEqual(["doc_08"]);
    // 全局范围提问 + 裸数量词“3个”不得误聚焦到 03_正则化.pdf
    expect(matchOutlineDocumentIds("这门课的3个重点是什么", docs)).toEqual([]);
  });

  it("「梯度下降讲了什么原理」没有范围名词 → retrieve", () => {
    expectIntent("梯度下降讲了什么原理", "retrieve", "default");
  });

  it("「这门课怎么考试」有范围名词但没有概述词 → retrieve", () => {
    expectIntent("这门课怎么考试", "retrieve", "default");
  });

  it.each([
    "什么是梯度下降",
    "正则化为什么能防止过拟合",
    "what is gradient descent",
    "how does backpropagation work",
  ])("普通事实问题「%s」→ retrieve", (input) => {
    expectIntent(input, "retrieve", "default");
  });

  it("空字符串 → retrieve 且不抛错", () => {
    expect(() => classifyIntent("")).not.toThrow();
    expectIntent("", "retrieve", "default");
  });

  it("纯空白（半角 / 全角 / 换行）→ retrieve 且不抛错", () => {
    expectIntent("   ", "retrieve", "default");
    expectIntent("\n\t", "retrieve", "default");
    expectIntent("　　", "retrieve", "default");
  });
});

describe("classifyIntent：追问词在长句中不误判", () => {
  it("「刚才那个公式里的那它呢」虽然 ≤12 字符，但不是整句追问 → retrieve", () => {
    expectIntent("刚才那个公式里的那它呢", "retrieve", "default");
  });

  it("「为什么梯度下降会震荡」含“为什么”但非整句 → retrieve", () => {
    expectIntent("为什么梯度下降会震荡", "retrieve", "default");
  });

  it("「举个例子说明梯度下降」含“举个例子”但非整句 → retrieve", () => {
    expectIntent("举个例子说明梯度下降", "retrieve", "default");
  });
});

describe("归一化与接口约定", () => {
  it("NFKC + 小写 + 空白压缩", () => {
    expect(normalizeIntentInput("  ＨＥＬＬＯ　Ｗｏｒｌｄ！ ")).toBe(
      "hello world!",
    );
  });

  it("全角写法的文档标识仍能命中 outline", () => {
    expectIntent(
      "０１ＩＮＴＲＯＤＵＣＴＩＯＮ 这个课件讲了什么",
      "outline",
      "outline_keyword",
    );
  });

  it("中文全角问号不影响 direct 判定", () => {
    expectIntent("谢谢你！", "direct", "thanks");
  });

  it("三档枚举与接口约定一致", () => {
    expect(chatIntents).toEqual(["direct", "outline", "retrieve"]);
    const decision = classifyIntent("你好");
    expect(chatIntents).toContain(decision.intent);
    expect(typeof decision.reason).toBe("string");
  });
});

describe("solve 模式强制 retrieve（Stage 4 / ADR-020）", () => {
  it("任何本会被判为 direct 或 outline 的输入，在 mode=solve 下均强制走 retrieve", () => {
    const cases = [
      "你好",
      "谢谢",
      "为什么？",
      "继续",
      "请总结一下这门课的主要内容",
      "08_存储系统 这一章讲了什么",
      "   ",
    ];
    for (const message of cases) {
      const decision = classifyIntent(message, {
        documentTitles: ["08_存储系统.pdf"],
        mode: "solve",
      });
      expect(decision).toEqual({ intent: "retrieve", reason: "solve_mode" });
    }
  });

  it("mode=chat 维持原有 direct / outline / retrieve 规则不变", () => {
    expect(classifyIntent("你好", { mode: "chat" }).intent).toBe("direct");
    expect(classifyIntent("总结一下这门课的主要内容", { mode: "chat" }).intent).toBe("outline");
  });

  it("mode=coach 强制走 retrieve（reason=coach_mode），且 selectChatRole 默认路由至 smart（ADR-020）", () => {
    for (const message of ["你好", "给点提示", "总结一下这门课的主要内容", "什么是 MVCC"]) {
      expect(
        classifyIntent(message, {
          documentTitles: ["08_存储系统.pdf"],
          mode: "coach",
        }),
      ).toEqual({ intent: "retrieve", reason: "coach_mode" });
    }
    expect(selectChatRole({ intent: "retrieve", mode: "coach" })).toBe("smart");
    expect(selectChatRole({ intent: "retrieve", mode: "coach", requestedThinking: "fast" })).toBe(
      "fast",
    );
  });
});
