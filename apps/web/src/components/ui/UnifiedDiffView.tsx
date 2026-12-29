export interface UnifiedDiffLine {
  kind: "meta" | "hunk" | "add" | "del" | "context";
  text: string;
}

export function parseUnifiedDiffLines(diffText: string): UnifiedDiffLine[] {
  return diffText.split("\n").map((line) => {
    if (line.startsWith("+++") || line.startsWith("---")) {
      return { kind: "meta", text: line };
    }
    if (line.startsWith("@@")) {
      return { kind: "hunk", text: line };
    }
    if (line.startsWith("+")) {
      return { kind: "add", text: line };
    }
    if (line.startsWith("-")) {
      return { kind: "del", text: line };
    }
    return { kind: "context", text: line };
  });
}

export interface UnifiedDiffViewProps {
  diffText: string;
  className?: string;
  ariaLabel?: string;
}

/**
 * 统一的主题感知 Unified Diff 视图：
 * 共用于笔记修改提案（NoteProposalCard）与教学流程演进提案（MemoryStudioModal），
 * 全部采用 CSS 语义变量（--diff-add-bg/text、--diff-del-bg/text），确保亮/暗主题 WCAG AA 对比度。
 */
export function UnifiedDiffView({
  diffText,
  className = "diff-viewer",
  ariaLabel = "Unified Diff 预览",
}: UnifiedDiffViewProps) {
  const lines = parseUnifiedDiffLines(diffText);
  return (
    <pre className={className} aria-label={ariaLabel}>
      {lines.map((line, index) => (
        <span key={index} className={`diff-line diff-line-${line.kind} diff-${line.kind}`}>
          {line.text || " "}
        </span>
      ))}
    </pre>
  );
}
