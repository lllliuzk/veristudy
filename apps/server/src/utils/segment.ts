const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;
const WORD = /[\p{L}\p{N}]/u;

/**
 * 中文按 bigram 切分，其它语言按词切分，空格连接后交给 FTS5 unicode61。
 *
 * 索引与查询必须共用本函数（docs/AGENTS.md 摄入规范）：
 * "机器学习" → "机器 器学 学习"；"hello 世界" → "hello 世界"。
 */
export function segmentForFts(text: string): string {
  const tokens: string[] = [];
  let cjkRun: string[] = [];
  let word = "";

  const flushCjk = (): void => {
    if (cjkRun.length === 1) {
      tokens.push(cjkRun[0] ?? "");
    } else {
      for (let index = 0; index + 1 < cjkRun.length; index += 1) {
        tokens.push(`${cjkRun[index] ?? ""}${cjkRun[index + 1] ?? ""}`);
      }
    }
    cjkRun = [];
  };
  const flushWord = (): void => {
    if (word.length > 0) {
      tokens.push(word.toLowerCase());
      word = "";
    }
  };

  for (const char of text) {
    if (CJK.test(char)) {
      flushWord();
      cjkRun.push(char);
    } else if (WORD.test(char)) {
      flushCjk();
      word += char;
    } else {
      flushCjk();
      flushWord();
    }
  }
  flushCjk();
  flushWord();

  return tokens.join(" ");
}
