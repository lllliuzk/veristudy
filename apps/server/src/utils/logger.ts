/** 业务层只依赖这个结构，Fastify 的 pino 实例与测试 no-op 都满足它。 */
export interface Logger {
  debug(obj: unknown, message?: string): void;
  info(obj: unknown, message?: string): void;
  warn(obj: unknown, message?: string): void;
  error(obj: unknown, message?: string): void;
}

export const noopLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** 把未知异常转成可读且不泄露绝对路径的错误信息。 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
