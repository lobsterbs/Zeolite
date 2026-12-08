

export interface WrbRefusal {
  
  rpc: string;
  /** The status carried by the item (e.g. 13). */
  status: number;
}

export function isBatchexecuteUrl(url: string): boolean {
  try {
    return new URL(url).pathname.endsWith("/batchexecute");
  } catch {
    return false;
  }
}


const WRB_REFUSAL_RE = /"wrb\.fr","([^"]{1,48})",null,null,null,\[(\d{1,3})\]/g;

export function parseWrbRefusals(prefix: string): WrbRefusal[] {
  const out: WrbRefusal[] = [];
  const re = new RegExp(WRB_REFUSAL_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(prefix)) !== null) {
    out.push({ rpc: m[1]!, status: Number(m[2]) });
    if (out.length >= 12) break;
  }
  return out;
}

export function formatWrbRefusals(refusals: WrbRefusal[]): string {
  const head = refusals.slice(0, 4).map((r) => r.rpc + "(" + r.status + ")");
  const rest = refusals.length - head.length;
  return head.join(",") + (rest > 0 ? ",+" + rest + "more" : "");
}
