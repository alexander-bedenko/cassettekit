/** A small line diff (LCS) for mismatch messages; no dependency needed. */

type Op = { kind: " " | "-" | "+"; line: string };

function ops(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: " ", line: a[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      out.push({ kind: "-", line: a[i++]! });
    } else {
      out.push({ kind: "+", line: b[j++]! });
    }
  }
  while (i < n) out.push({ kind: "-", line: a[i++]! });
  while (j < m) out.push({ kind: "+", line: b[j++]! });
  return out;
}

/** Changed lines with `context` unchanged lines around them; empty if equal. */
export function lineDiff(before: string, after: string, context = 2): string[] {
  const all = ops(before.split("\n"), after.split("\n"));
  if (all.every((op) => op.kind === " ")) return [];
  const keep = new Set<number>();
  all.forEach((op, index) => {
    if (op.kind === " ") return;
    for (let k = index - context; k <= index + context; k++) keep.add(k);
  });
  const lines: string[] = [];
  let last = -1;
  all.forEach((op, index) => {
    if (!keep.has(index)) return;
    if (last !== -1 && index > last + 1) lines.push("  ...");
    lines.push(`${op.kind} ${op.line}`);
    last = index;
  });
  return lines;
}

/** Similarity in [0, 1], to pick the closest recording. */
export function similarity(a: string, b: string): number {
  const all = ops(a.split("\n"), b.split("\n"));
  const same = all.filter((op) => op.kind === " ").length;
  return (2 * same) / Math.max(1, a.split("\n").length + b.split("\n").length);
}
