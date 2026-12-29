import type { ZodType } from "zod";

import { badRequest } from "./errors.js";

/** 路由层只做协议转换：把 zod 校验错误变成统一的 400。 */
export function parseWith<T>(schema: ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue?.path.join(".") ?? "";
    const message = issue?.message ?? "请求参数不合法。";
    throw badRequest("invalid_request", path ? `${path}: ${message}` : message);
  }
  return result.data;
}
