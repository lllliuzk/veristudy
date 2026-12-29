import { basename, isAbsolute, relative, resolve, sep } from "node:path";

import type { DocumentKind } from "@study-agent/shared";

export class PathSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathSafetyError";
  }
}

const SAFE_SEGMENT = /^[\p{L}\p{N}._-]+$/u;

/**
 * 单个路径片段的白名单校验：拒绝 `..`、路径分隔符、绝对路径和空片段。
 * 课程 / 文档 ID 与文件名落盘前都必须经过这里。
 */
export function assertSafeSegment(segment: string, label = "路径片段"): string {
  if (!segment || segment === "." || segment === "..") {
    throw new PathSafetyError(`${label}非法：${segment || "(空)"}`);
  }
  if (isAbsolute(segment) || segment.includes("/") || segment.includes("\\")) {
    throw new PathSafetyError(`${label}不得包含路径分隔符：${segment}`);
  }
  if (!SAFE_SEGMENT.test(segment)) {
    throw new PathSafetyError(`${label}包含非法字符：${segment}`);
  }
  return segment;
}

/** 在 base 下安全拼接；结果必须仍位于 base 内。 */
export function safeJoin(base: string, ...segments: string[]): string {
  const resolvedBase = resolve(base);
  let current = resolvedBase;
  for (const segment of segments) {
    assertSafeSegment(segment);
    current = resolve(current, segment);
  }
  assertInside(resolvedBase, current);
  return current;
}

/** 校验 target 位于 base 目录内（含 base 自身）。 */
export function assertInside(base: string, target: string): void {
  const resolvedBase = resolve(base);
  const resolvedTarget = resolve(target);
  const rel = relative(resolvedBase, resolvedTarget);
  if (rel === "") return;
  if (rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).includes("..")) {
    throw new PathSafetyError("路径越界");
  }
}

/** 上传文件名只取 basename 并去除控制字符；实际落盘文件名由服务端 ID 决定。 */
export function safeDisplayFilename(filename: string): string {
  const name = Array.from(basename(filename))
    .filter((char) => {
      const code = char.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join("")
    .trim();
  if (!name) throw new PathSafetyError("文件名非法");
  return name.slice(0, 200);
}

export function kindFromFilename(filename: string): DocumentKind | null {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".pdf")) return "pdf";
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  if (lower.endsWith(".txt")) return "text";
  return null;
}

/** 课堂转录稿允许的文本/字幕扩展名（P1-2 / ADR-021）。 */
export function isTranscriptFilename(filename: string): boolean {
  const lower = filename.toLowerCase();
  return (
    lower.endsWith(".txt") ||
    lower.endsWith(".md") ||
    lower.endsWith(".markdown") ||
    lower.endsWith(".srt") ||
    lower.endsWith(".vtt")
  );
}

export function extensionForKind(kind: DocumentKind, filename?: string): string {
  switch (kind) {
    case "pdf":
      return ".pdf";
    case "markdown":
      return ".md";
    case "text":
      return ".txt";
    case "transcript": {
      const lower = filename?.toLowerCase() ?? "";
      if (lower.endsWith(".md") || lower.endsWith(".markdown")) return ".md";
      return ".txt";
    }
  }
}
