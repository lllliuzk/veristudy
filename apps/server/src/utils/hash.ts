import { createHash } from "node:crypto";

/** 计算 UTF-8 文本的 SHA-256 十六进制摘要。 */
export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
