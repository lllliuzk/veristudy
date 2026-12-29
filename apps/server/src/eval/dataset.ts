import { readFile } from "node:fs/promises";

import { evalQuerySchema, type EvalQuery } from "@study-agent/shared";

export interface EvalDataset {
  path: string;
  queries: EvalQuery[];
}

/** 读取 JSONL 评测集；空行忽略，逐行做契约校验。 */
export async function loadEvalQueries(path: string): Promise<EvalDataset> {
  const raw = await readFile(path, "utf8");
  const queries: EvalQuery[] = [];
  const seen = new Set<string>();
  const lines = raw.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]?.trim() ?? "";
    if (!line || line.startsWith("#")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(`评测集第 ${index + 1} 行不是合法 JSON。`);
    }
    const result = evalQuerySchema.safeParse(parsed);
    if (!result.success) {
      throw new Error(
        `评测集第 ${index + 1} 行不符合 evalQuerySchema：${result.error.issues[0]?.message ?? "未知错误"}`,
      );
    }
    if (seen.has(result.data.id)) {
      throw new Error(`评测集存在重复 id：${result.data.id}`);
    }
    seen.add(result.data.id);
    queries.push(result.data);
  }
  if (queries.length === 0) throw new Error("评测集为空。");
  return { path, queries };
}
