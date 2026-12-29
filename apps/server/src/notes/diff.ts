/**
 * 纯 TypeScript 行级 Unified Diff 生成器（零外部依赖，ADR-019 二期）。
 *
 * 采用公共前后缀裁剪 + 行级 LCS DP，对大文件做矩阵面积上限保护防止 OOM。
 */

interface DiffOp {
  type: "equal" | "delete" | "insert";
  line: string;
  oldLine: number; // 1-based line number in old (or anchor for insert)
  newLine: number; // 1-based line number in new (or anchor for delete)
}

const MAX_LCS_CELLS = 2_000_000;

function splitLines(text: string): string[] {
  const normalized = text.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
  if (normalized.length === 0) return [];
  const trimmedTrailing = normalized.endsWith("\n")
    ? normalized.slice(0, -1)
    : normalized;
  return trimmedTrailing.split("\n");
}

function computeLineOps(oldLines: readonly string[], newLines: readonly string[]): DiffOp[] {
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const ops: DiffOp[] = [];
  let oldIdx = 1;
  let newIdx = 1;

  for (let i = 0; i < prefix; i += 1) {
    ops.push({ type: "equal", line: oldLines[i]!, oldLine: oldIdx, newLine: newIdx });
    oldIdx += 1;
    newIdx += 1;
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);

  if (midOld.length > 0 || midNew.length > 0) {
    const m = midOld.length;
    const n = midNew.length;
    if (m === 0) {
      for (const line of midNew) {
        ops.push({ type: "insert", line, oldLine: oldIdx, newLine: newIdx });
        newIdx += 1;
      }
    } else if (n === 0) {
      for (const line of midOld) {
        ops.push({ type: "delete", line, oldLine: oldIdx, newLine: newIdx });
        oldIdx += 1;
      }
    } else if (m * n > MAX_LCS_CELLS) {
      for (const line of midOld) {
        ops.push({ type: "delete", line, oldLine: oldIdx, newLine: newIdx });
        oldIdx += 1;
      }
      for (const line of midNew) {
        ops.push({ type: "insert", line, oldLine: oldIdx, newLine: newIdx });
        newIdx += 1;
      }
    } else {
      const cols = n + 1;
      const dp = new Int32Array((m + 1) * cols);
      for (let i = m - 1; i >= 0; i -= 1) {
        const rowOffset = i * cols;
        const nextRowOffset = (i + 1) * cols;
        for (let j = n - 1; j >= 0; j -= 1) {
          if (midOld[i] === midNew[j]) {
            dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
          } else {
            const down = dp[nextRowOffset + j]!;
            const right = dp[rowOffset + j + 1]!;
            dp[rowOffset + j] = down >= right ? down : right;
          }
        }
      }

      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (midOld[i] === midNew[j]) {
          ops.push({ type: "equal", line: midOld[i]!, oldLine: oldIdx, newLine: newIdx });
          i += 1;
          j += 1;
          oldIdx += 1;
          newIdx += 1;
        } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
          ops.push({ type: "delete", line: midOld[i]!, oldLine: oldIdx, newLine: newIdx });
          i += 1;
          oldIdx += 1;
        } else {
          ops.push({ type: "insert", line: midNew[j]!, oldLine: oldIdx, newLine: newIdx });
          j += 1;
          newIdx += 1;
        }
      }
      while (i < m) {
        ops.push({ type: "delete", line: midOld[i]!, oldLine: oldIdx, newLine: newIdx });
        i += 1;
        oldIdx += 1;
      }
      while (j < n) {
        ops.push({ type: "insert", line: midNew[j]!, oldLine: oldIdx, newLine: newIdx });
        j += 1;
        newIdx += 1;
      }
    }
  }

  for (let i = oldLines.length - suffix; i < oldLines.length; i += 1) {
    ops.push({ type: "equal", line: oldLines[i]!, oldLine: oldIdx, newLine: newIdx });
    oldIdx += 1;
    newIdx += 1;
  }

  return ops;
}

/**
 * 生成标准 Unified Diff 文本（`--- a/...`、`+++ b/...`、`@@ -s,c +s,c @@`）。
 * 若两份文本按行完全相同，返回空字符串 `""`。
 */
export function createUnifiedDiff(
  relativePath: string,
  oldText: string,
  newText: string,
  contextLines = 3,
): string {
  const safePath = relativePath.replaceAll("\\", "/");
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const ops = computeLineOps(oldLines, newLines);

  const changeIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx]!.type !== "equal") {
      changeIndices.push(idx);
    }
  }
  if (changeIndices.length === 0) return "";

  const ctx = Math.max(0, Math.floor(contextLines));
  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - ctx);
    const end = Math.min(ops.length - 1, idx + ctx);
    const prev = ranges.at(-1);
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const output: string[] = [`--- a/${safePath}`, `+++ b/${safePath}`];

  for (const range of ranges) {
    const slice = ops.slice(range.start, range.end + 1);
    let oldCount = 0;
    let newCount = 0;
    for (const op of slice) {
      if (op.type !== "insert") oldCount += 1;
      if (op.type !== "delete") newCount += 1;
    }

    const firstOp = slice[0]!;
    const oldStart = oldCount === 0 ? firstOp.oldLine - 1 : firstOp.oldLine;
    const newStart = newCount === 0 ? firstOp.newLine - 1 : firstOp.newLine;
    output.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);

    for (const op of slice) {
      if (op.type === "equal") output.push(` ${op.line}`);
      else if (op.type === "delete") output.push(`-${op.line}`);
      else output.push(`+${op.line}`);
    }
  }

  return output.join("\n");
}
