

export interface FindOptions {
  caseSensitive?: boolean;
  wholeWord?: boolean;
  wrap?: boolean;
}


export function buildRegex(pattern: string, o: FindOptions): RegExp | null {
  if (!pattern) return null;
  let src = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (o.wholeWord) src = "\\b(?:" + src + ")\\b";
  return new RegExp(src, o.caseSensitive ? "g" : "gi");
}


export function matchPositions(data: string, re: RegExp): number[] {
  const r = new RegExp(re.source, re.flags);
  const out: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = r.exec(data)) !== null) {
    out.push(m.index);
    if (m[0].length === 0) r.lastIndex++;
  }
  return out;
}


export function stepOrdinal(cur: number, count: number, dir: 1 | -1, wrap: boolean): number {
  if (count <= 0) return -1;
  if (cur < 0) return dir === 1 ? 0 : count - 1;
  const n = cur + dir;
  if (n >= count) return wrap ? 0 : -1;
  if (n < 0) return wrap ? count - 1 : -1;
  return n;
}
