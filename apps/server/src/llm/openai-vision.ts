import type { ThinkingMode, VisionDetailLevel } from "../config/schema.js";
import type { Logger } from "../utils/logger.js";
import { noopLogger } from "../utils/logger.js";
import { joinUrl, mapUsage, postJson } from "./http.js";
import type {
  FetchLike,
  OcrPageParams,
  OcrProvider,
  OcrQuestionParams,
  OcrResult,
  VisionClient,
  VisionImageInput,
  VisionRequest,
  VisionResponse,
} from "./types.js";
import { LlmError } from "./types.js";

export interface OpenAiVisionClientOptions {
  baseUrl: string;
  model: string;
  /** 惰性解析 apiKey：缺失时在调用处报明确的配置错误，而不是启动时崩溃。 */
  apiKey?: () => string | undefined;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number;
  detail?: VisionDetailLevel;
  /** 思考控制模式：`"auto"` 或省略时不附加思考参数；`"off"` 发送 `thinking: { type: "disabled" }`。 */
  thinking?: ThinkingMode;
  logger?: Logger;
}

interface OpenAiVisionChoice {
  message?: { content?: unknown };
  finish_reason?: unknown;
}

interface OpenAiVisionCompletion {
  choices?: OpenAiVisionChoice[];
  model?: unknown;
  usage?: unknown;
}

function extractMessageText(rawContent: unknown, finishReason: unknown): string | null {
  if (typeof rawContent === "string") return rawContent;
  if (Array.isArray(rawContent)) {
    const parts: string[] = [];
    for (const item of rawContent) {
      if (
        item &&
        typeof item === "object" &&
        "text" in item &&
        typeof (item as { text?: unknown }).text === "string"
      ) {
        parts.push((item as { text: string }).text);
      }
    }
    if (parts.length > 0) return parts.join("");
  }
  if (rawContent === null && finishReason === "length") return "";
  return null;
}

function toDataUri(image: VisionImageInput): string {
  const base64 = Buffer.from(image.data).toString("base64");
  return `data:${image.mimeType};base64,${base64}`;
}

/** OpenAI 兼容多模态 `/chat/completions` 客户端（P1-2 / ADR-021）。 */
export class OpenAiVisionClient implements VisionClient {
  readonly role = "vision" as const;
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: () => string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly temperature: number;
  private readonly maxTokens: number;
  private readonly detail: VisionDetailLevel;
  private readonly thinking: ThinkingMode | undefined;
  private readonly logger: Logger;
  private thinkingUnsupported = false;
  private detailUnsupported = false;

  constructor(options: OpenAiVisionClientOptions) {
    this.baseUrl = options.baseUrl;
    this.model = options.model;
    this.apiKey = options.apiKey ?? (() => undefined);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.temperature = options.temperature ?? 0.1;
    this.maxTokens = options.maxTokens ?? 2048;
    this.detail = options.detail ?? "auto";
    this.thinking = options.thinking;
    this.logger = options.logger ?? noopLogger;
  }

  private buildMessages(
    request: VisionRequest,
    includeDetail: boolean,
  ): { messages: Record<string, unknown>[]; attachedDetail: boolean } {
    const messages: Record<string, unknown>[] = [];
    if (request.systemPrompt) {
      messages.push({ role: "system", content: request.systemPrompt });
    }
    const contentParts: Record<string, unknown>[] = [{ type: "text", text: request.prompt }];
    let attachedDetail = false;
    for (const image of request.images) {
      const resolvedDetail = image.detail ?? this.detail;
      const imageUrl: Record<string, unknown> = { url: toDataUri(image) };
      if (includeDetail && !this.detailUnsupported && resolvedDetail !== "none") {
        imageUrl.detail = resolvedDetail;
        attachedDetail = true;
      }
      contentParts.push({
        type: "image_url",
        image_url: imageUrl,
      });
    }
    messages.push({ role: "user", content: contentParts });
    return { messages, attachedDetail };
  }

  private applyThinkingParams(body: Record<string, unknown>): boolean {
    if (!this.thinking || this.thinking === "auto" || this.thinkingUnsupported) {
      return false;
    }
    if (this.thinking === "off") {
      body.thinking = { type: "disabled" };
      return true;
    }
    body.thinking = { type: "enabled" };
    body.reasoning_effort = this.thinking;
    return true;
  }

  async analyze(request: VisionRequest): Promise<VisionResponse> {
    if (request.images.length === 0) {
      throw new LlmError("vision 请求至少需要 1 张图片。");
    }

    const { messages, attachedDetail } = this.buildMessages(request, true);
    const body: Record<string, unknown> = {
      model: this.model,
      messages,
      stream: false,
      temperature: request.temperature ?? this.temperature,
      max_tokens: request.maxTokens ?? this.maxTokens,
    };
    const attachedThinking = this.applyThinkingParams(body);

    const headers: Record<string, string> = {};
    const key = this.apiKey();
    if (key) headers.authorization = `Bearer ${key}`;

    const url = joinUrl(this.baseUrl, "/chat/completions");
    const postOptions = {
      headers,
      timeoutMs: this.timeoutMs,
      signal: request.signal,
      label: "vision",
    };

    let response: Response;
    try {
      response = await postJson(this.fetchImpl, url, body, postOptions);
    } catch (error) {
      if (!(error instanceof LlmError) || error.status !== 400) {
        throw error;
      }
      if (attachedThinking) {
        const noThinkingBody = { ...body };
        delete noThinkingBody.thinking;
        delete noThinkingBody.reasoning_effort;
        this.logger.debug(
          { model: this.model, thinking: this.thinking },
          "vision 上游返回 HTTP 400，剥离 thinking 参数后重试 1 次",
        );
        try {
          response = await postJson(this.fetchImpl, url, noThinkingBody, postOptions);
          this.thinkingUnsupported = true;
        } catch (retryError) {
          if (retryError instanceof LlmError && retryError.status === 400 && attachedDetail) {
            const stripped = this.buildMessages(request, false);
            const fallbackBody = { ...noThinkingBody, messages: stripped.messages };
            this.logger.debug(
              { model: this.model, detail: this.detail },
              "vision 上游仍返回 HTTP 400，剥离 image_url.detail 参数后重试 1 次",
            );
            response = await postJson(this.fetchImpl, url, fallbackBody, postOptions);
            this.thinkingUnsupported = true;
            this.detailUnsupported = true;
          } else {
            throw retryError;
          }
        }
      } else if (attachedDetail) {
        const stripped = this.buildMessages(request, false);
        const fallbackBody = { ...body, messages: stripped.messages };
        this.logger.debug(
          { model: this.model, detail: this.detail },
          "vision 上游返回 HTTP 400，剥离 image_url.detail 参数后重试 1 次",
        );
        response = await postJson(this.fetchImpl, url, fallbackBody, postOptions);
        this.detailUnsupported = true;
      } else {
        throw error;
      }
    }

    const payload = (await response.json().catch(() => null)) as OpenAiVisionCompletion | null;
    const choice = payload?.choices?.[0];
    const finishReason = choice?.finish_reason;
    const content = extractMessageText(choice?.message?.content, finishReason);
    if (content === null) {
      throw new LlmError("vision 响应缺少 choices[0].message.content。");
    }

    const result: VisionResponse = { content };
    if (typeof payload?.model === "string") result.model = payload.model;
    if (typeof finishReason === "string") result.finishReason = finishReason;
    const usage = mapUsage(payload?.usage);
    if (usage) result.usage = usage;
    return result;
  }
}

const PAGE_TRANSCRIBE_SYSTEM_PROMPT = [
  "你是大学课程课件页面视觉解析助手。",
  "请严格忠实于图片可见内容，将页面中的数学公式、架构图、流程图、表格及关键标注转写为清晰、可检索的中文结构化文本：",
  "1. 所有数学公式使用标准 LaTeX（行内 `$...$`，独立公式 `$$...$$`），保持原符号与上下标；",
  "2. 架构图 / 流程图 / 示意图请以 `[图表语义说明]` 开头，逐项列出节点名称、箭头方向与数据/控制流关系；",
  "3. 表格转写为简洁的 Markdown 表格或要点；",
  "4. 禁止编造图片中未出现的结论、数值或文字；看不清的符号如实标注 `[难以辨认]`。",
].join("\n");

const QUESTION_TRANSCRIBE_SYSTEM_PROMPT = [
  "你是课程作业与考试题目 OCR 转写助手。",
  "请严格忠实于图片中的题目原文，输出干净的 Markdown 题干：",
  "1. 完整保留题号、小问编号、已知条件与选项；",
  "2. 所有数学公式使用标准 LaTeX（行内 `$...$`，独立公式 `$$...$$`）；",
  "3. 若题目含配图或表格，用简洁文字说明图中已知量、标注和结构；",
  "4. 只负责忠实转写题干，严禁直接作答或给出解题步骤。",
].join("\n");

/** 基于统一 `VisionClient` 的页面视觉增强与题目 OCR 封装（P1-2 / ADR-021）。 */
export class VisionOcrProvider implements OcrProvider {
  constructor(private readonly client: VisionClient) {}

  get model(): string {
    return this.client.model;
  }

  async transcribePage(image: VisionImageInput, params: OcrPageParams): Promise<OcrResult> {
    const promptLines = [
      params.documentTitle
        ? `请解析课件《${params.documentTitle}》第 ${params.pageNumber} 页图片中的公式、图表与关键文字。`
        : `请解析课件第 ${params.pageNumber} 页图片中的公式、图表与关键文字。`,
    ];
    const existing = params.existingText?.trim();
    if (existing) {
      const preview = existing.length > 600 ? `${existing.slice(0, 600)}…` : existing;
      promptLines.push(
        `参考：该页已抽取的部分文本如下（可能残缺或公式乱码），请重点补全缺失的图表信息与正确公式：\n${preview}`,
      );
    }

    const response = await this.client.analyze({
      systemPrompt: PAGE_TRANSCRIBE_SYSTEM_PROMPT,
      prompt: promptLines.join("\n\n"),
      images: [image],
      ...(params.signal ? { signal: params.signal } : {}),
    });

    return {
      text: response.content.trim(),
      model: response.model ?? this.client.model,
      ...(response.usage ? { usage: response.usage } : {}),
    };
  }

  async transcribeQuestion(
    image: VisionImageInput,
    params: OcrQuestionParams = {},
  ): Promise<OcrResult> {
    const prompt = params.filename
      ? `请将题目图片（${params.filename}）完整转写为 Markdown 题干（公式用 LaTeX），不要作答。`
      : "请将图片中的题目完整转写为 Markdown 题干（公式用 LaTeX），不要作答。";

    const response = await this.client.analyze({
      systemPrompt: QUESTION_TRANSCRIBE_SYSTEM_PROMPT,
      prompt,
      images: [image],
      ...(params.signal ? { signal: params.signal } : {}),
    });

    return {
      text: response.content.trim(),
      model: response.model ?? this.client.model,
      ...(response.usage ? { usage: response.usage } : {}),
    };
  }
}
