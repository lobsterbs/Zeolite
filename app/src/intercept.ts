

import type { ResourceType } from "./rules";

export type InterceptKind =
  | "fetch"
  | "websocket"
  | "navigation"
  | "worker"
  | "request"
  | "response";

export interface InterceptRequestCtx {
  url: string;
  method: string;
  rtype: ResourceType;
  headers: Record<string, string>;
}

export interface InterceptRequestResult {
  /** Cancel the request (the page sees a 403). */
  block?: boolean;
  /** Rewrite the destination URL. */
  url?: string;
  
  headers?: Record<string, string>;
}

export interface InterceptResponseCtx {
  url: string;
  status: number;
  rtype: ResourceType;
  headers: Record<string, string>;
}

export interface InterceptResponseResult {
  
  headers?: Record<string, string>;
  
  body?: (text: string) => string;
  
  stream?: InterceptStreamTransform;
}


export interface InterceptStreamTransform {
  
  stream: TransformStream<Uint8Array, Uint8Array>;
  
  maxInputBytes: number;
  
  firstOutputMs?: number;
}

export type RequestHandler = (ctx: InterceptRequestCtx) => InterceptRequestResult | void;
export type ResponseHandler = (ctx: InterceptResponseCtx) => InterceptResponseResult | void;


export const BODY_LIMIT = 512 * 1024;

const reqHandlers: Record<Exclude<InterceptKind, "response">, RequestHandler[]> = {
  fetch: [],
  websocket: [],
  navigation: [],
  worker: [],
  request: [],
};

const resHandlers: ResponseHandler[] = [];


export function intercept(
  kind: InterceptKind,
  handler: RequestHandler | ResponseHandler,
): () => void {
  if (kind === "response") {
    const h = handler as ResponseHandler;
    resHandlers.push(h);
    return () => {
      const i = resHandlers.indexOf(h);
      if (i >= 0) resHandlers.splice(i, 1);
    };
  }
  const h = handler as RequestHandler;
  const list = reqHandlers[kind];
  list.push(h);
  return () => {
    const i = list.indexOf(h);
    if (i >= 0) list.splice(i, 1);
  };
}


export function runRequestInterception(
  kinds: Exclude<InterceptKind, "response">[],
  ctx: InterceptRequestCtx,
): InterceptRequestResult {
  const out: InterceptRequestResult = {};
  for (const k of kinds) {
    for (const h of reqHandlers[k]) {
      let r: InterceptRequestResult | void;
      try {
        r = h(ctx);
      } catch {
        continue; // a broken handler never breaks a request
      }
      if (!r) continue;
      if (r.block) out.block = true;
      if (r.url && !out.url) out.url = r.url;
      if (r.headers) out.headers = { ...(out.headers ?? {}), ...r.headers };
    }
  }
  return out;
}


export function runResponseInterception(
  ctx: InterceptResponseCtx,
): {
  headers?: Record<string, string>;
  body?: (text: string) => string;
  stream?: InterceptStreamTransform;
} {
  const out: {
    headers?: Record<string, string>;
    body?: (text: string) => string;
    stream?: InterceptStreamTransform;
  } = {};
  for (const h of resHandlers) {
    let r: InterceptResponseResult | void;
    try {
      r = h(ctx);
    } catch {
      continue;
    }
    if (!r) continue;
    if (r.headers) out.headers = { ...(out.headers ?? {}), ...r.headers };
    
    if (!out.stream && !out.body) {
      if (r.stream) out.stream = r.stream;
      else if (r.body) out.body = r.body;
    }
  }
  return out;
}

/** Tests only: drop every registered handler. */
export function resetInterceptorsForTests(): void {
  for (const k of Object.keys(reqHandlers) as Exclude<InterceptKind, "response">[]) {
    reqHandlers[k].length = 0;
  }
  resHandlers.length = 0;
}
