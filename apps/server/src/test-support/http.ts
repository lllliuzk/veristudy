import type { FastifyInstance } from "fastify";

/** 构造 multipart/form-data 请求体，供 Fastify `app.inject` 上传测试复用。 */
export function buildMultipartPayload(params: {
  filename: string;
  data: Buffer;
  contentType: string;
  fieldName?: string;
  fields?: Record<string, string>;
}): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----study-agent-${Math.random().toString(16).slice(2)}`;
  const parts: Buffer[] = [];
  if (params.fields) {
    for (const [key, value] of Object.entries(params.fields)) {
      parts.push(
        Buffer.from(
          `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="${key}"\r\n\r\n` +
            `${value}\r\n`,
          "utf8",
        ),
      );
    }
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${params.fieldName ?? "file"}"; filename="${params.filename}"\r\n` +
        `Content-Type: ${params.contentType}\r\n\r\n`,
      "utf8",
    ),
    params.data,
    Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"),
  );
  return {
    payload: Buffer.concat(parts),
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  };
}

/** 轮询文档状态直至达到目标终态或超时。 */
export async function waitForDocumentStatus(
  app: FastifyInstance,
  documentId: string,
  targetStatuses: readonly string[] = ["ready", "failed"],
  timeoutMs = 10_000,
): Promise<{ status: string; [key: string]: unknown }> {
  const deadline = Date.now() + timeoutMs;
  const targetSet = new Set(targetStatuses);
  while (Date.now() < deadline) {
    const res = await app.inject({
      method: "GET",
      url: `/api/documents/${documentId}`,
    });
    if (res.statusCode === 200) {
      const body = res.json() as { document?: { status: string; [key: string]: unknown } };
      if (body.document && targetSet.has(body.document.status)) {
        return body.document;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`Timed out waiting for document ${documentId} to reach ${targetStatuses.join("/")}`);
}
