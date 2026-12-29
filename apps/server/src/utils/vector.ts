/** Float32 BLOB 编解码与余弦相似度（docs/DESIGN.md §7）。 */

export function encodeVector(vector: readonly number[]): Buffer {
  const array = Float32Array.from(vector);
  return Buffer.from(array.buffer, array.byteOffset, array.byteLength);
}

export function decodeVector(blob: Uint8Array): number[] {
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return Array.from(new Float32Array(copy.buffer));
}

/** 解码为紧凑 Float32Array 并一次性预计算 L2 范数，避免内存翻倍与查询期重复开方。 */
export function decodeVectorFloat32(blob: Uint8Array): { vector: Float32Array; norm: number } {
  const byteLength = blob.byteLength - (blob.byteLength % 4);
  const copy = new Uint8Array(byteLength);
  copy.set(blob.subarray(0, byteLength));
  const vector = new Float32Array(copy.buffer);
  let sumSq = 0;
  for (let i = 0; i < vector.length; i += 1) {
    const v = vector[i]!;
    sumSq += v * v;
  }
  return { vector, norm: Math.sqrt(sumSq) };
}

export function vectorNormFloat32(vector: Float32Array): number {
  let sumSq = 0;
  for (let i = 0; i < vector.length; i += 1) {
    const v = vector[i]!;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq);
}

/** 已知双方 L2 范数时的快速余弦相似度（纯单循环点积）。 */
export function dotProductSimilarity(
  query: Float32Array,
  queryNorm: number,
  target: Float32Array,
  targetNorm: number,
): number {
  if (queryNorm === 0 || targetNorm === 0) return 0;
  const length = Math.min(query.length, target.length);
  let dot = 0;
  for (let index = 0; index < length; index += 1) {
    dot += query[index]! * target[index]!;
  }
  return dot / (queryNorm * targetNorm);
}

export function cosineSimilarity(left: readonly number[], right: readonly number[]): number {
  const length = Math.min(left.length, right.length);
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < length; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

export function normalizeVector(vector: readonly number[]): number[] {
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (norm === 0) return [...vector];
  return vector.map((value) => value / norm);
}
