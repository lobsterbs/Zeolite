

import { hostPatternsMatch } from "./permissions";
import { TABS } from "./tabs";
import type { ExtensionId } from "./types";

export type WrKind =
  | "beforeRequest"
  | "beforeSendHeaders"
  | "headersReceived"
  | "completed"
  | "errorOccurred"
  | "sendHeaders"
  | "beforeRedirect"
  | "responseStarted";

export interface WrHeaderPair {
  name: string;
  value: string;
}

export interface WrDetails {
  requestId: string;
  url: string;
  method: string;
  type: string;
  originUrl?: string;
  
  tabId: number;
  
  frameId?: number;
  parentFrameId?: number;
  timeStamp: number;
}


export interface WrSendDetails extends WrDetails {
  requestHeaders?: WrHeaderPair[];
}

export interface WrReceiveDetails extends WrDetails {
  statusCode: number;
  responseHeaders?: WrHeaderPair[];
}

export interface WrCompletedDetails extends WrDetails {
  statusCode: number;
}

export interface WrErrorDetails extends WrDetails {
  error: string;
}


export interface WrRedirectDetails extends WrDetails {
  redirectUrl: string;
  statusCode: number;
  responseHeaders?: WrHeaderPair[];
}

export interface WrResponseStartedDetails extends WrDetails {
  statusCode: number;
}

export type BeforeRequestListener = (d: WrDetails) => void | { cancel?: boolean };
export type BeforeSendHeadersListener = (d: WrSendDetails) => void | { requestHeaders?: WrHeaderPair[] };
export type HeadersReceivedListener = (d: WrReceiveDetails) => void | { responseHeaders?: WrHeaderPair[] };
export type CompletedListener = (d: WrCompletedDetails) => void;
export type ErrorOccurredListener = (d: WrErrorDetails) => void;
export type SendHeadersListener = (d: WrSendDetails) => void;
export type BeforeRedirectListener = (d: WrRedirectDetails) => void;
export type ResponseStartedListener = (d: WrResponseStartedDetails) => void;


export function wrType(destHeader: string): string {
  switch (destHeader.toLowerCase()) {
    case "document":
      return "main_frame";
    case "iframe":
    case "frame":
    case "object":
      return "sub_frame";
    case "style":
      return "stylesheet";
    case "script":
    case "worker":
    case "sharedworker":
    case "serviceworker":
      return "script";
    case "image":
      return "image";
    case "font":
      return "font";
    case "audio":
    case "video":
      return "media";
    case "websocket":
      return "websocket";
    case "empty":
      return "xmlhttprequest";
    default:
      return "other";
  }
}


export function wrTabFor(initiator: string | undefined, mainFrameUrl: string | undefined): number {
  for (const t of TABS.list()) {
    if ((initiator !== undefined && t.url === initiator) || (mainFrameUrl !== undefined && t.url === mainFrameUrl)) {
      return t.id;
    }
  }
  return -1;
}

/** Headers -> name/value pairs for listener-visible header arrays. */
export function headersToPairs(h: Headers): WrHeaderPair[] {
  const out: WrHeaderPair[] = [];
  for (const [k, v] of h) out.push({ name: k, value: v });
  return out;
}


export function pairsToHeaders(pairs: unknown): Headers | null {
  if (!Array.isArray(pairs)) return null;
  const out = new Headers();
  for (const p of pairs) {
    if (typeof p !== "object" || p === null) return null;
    const name = (p as Record<string, unknown>).name;
    const value = (p as Record<string, unknown>).value;
    if (typeof name !== "string" || name.length === 0 || typeof value !== "string") {
      return null;
    }
    out.set(name, value);
  }
  return out;
}

type AnyWrListener =
  | BeforeRequestListener
  | BeforeSendHeadersListener
  | HeadersReceivedListener
  | CompletedListener
  | ErrorOccurredListener
  | SendHeadersListener
  | BeforeRedirectListener
  | ResponseStartedListener;

interface ExtWrReg {
  
  perm: () => { hostPatterns: string[]; canBlock: boolean };
  beforeRequest: Set<BeforeRequestListener>;
  beforeSendHeaders: Set<BeforeSendHeadersListener>;
  headersReceived: Set<HeadersReceivedListener>;
  completed: Set<CompletedListener>;
  errorOccurred: Set<ErrorOccurredListener>;
  sendHeaders: Set<SendHeadersListener>;
  beforeRedirect: Set<BeforeRedirectListener>;
  responseStarted: Set<ResponseStartedListener>;
  
  specs: Map<AnyWrListener, string[]>;
  /** Per-listener url filters, when the listener declared any. */
  filters: Map<AnyWrListener, string[]>;
}

export class WebRequestRegistry {
  private readonly exts = new Map<ExtensionId, ExtWrReg>();

  private reg(id: ExtensionId, perm: () => { hostPatterns: string[]; canBlock: boolean }): ExtWrReg {
    let r = this.exts.get(id);
    if (!r) {
      r = {
        perm,
        beforeRequest: new Set(),
        beforeSendHeaders: new Set(),
        headersReceived: new Set(),
        completed: new Set(),
        errorOccurred: new Set(),
        sendHeaders: new Set(),
        beforeRedirect: new Set(),
        responseStarted: new Set(),
        specs: new Map(),
        filters: new Map(),
      };
      this.exts.set(id, r);
    } else {
      
      r.perm = perm;
    }
    return r;
  }

  
  register(
    id: ExtensionId,
    kind: WrKind,
    listener: AnyWrListener,
    opts: { perm: () => { hostPatterns: string[]; canBlock: boolean }; urls: string[]; spec?: string[] },
  ): () => void {
    const r = this.reg(id, opts.perm);
    switch (kind) {
      case "beforeRequest":
        r.beforeRequest.add(listener as BeforeRequestListener);
        break;
      case "beforeSendHeaders":
        r.beforeSendHeaders.add(listener as BeforeSendHeadersListener);
        break;
      case "headersReceived":
        r.headersReceived.add(listener as HeadersReceivedListener);
        break;
      case "completed":
        r.completed.add(listener as CompletedListener);
        break;
      case "errorOccurred":
        r.errorOccurred.add(listener as ErrorOccurredListener);
        break;
      case "sendHeaders":
        r.sendHeaders.add(listener as SendHeadersListener);
        break;
      case "beforeRedirect":
        r.beforeRedirect.add(listener as BeforeRedirectListener);
        break;
      case "responseStarted":
        r.responseStarted.add(listener as ResponseStartedListener);
        break;
    }
    if (opts.spec && opts.spec.length > 0) r.specs.set(listener, [...opts.spec]);
    if (opts.urls.length > 0) r.filters.set(listener, opts.urls);
    return () => {
      switch (kind) {
        case "beforeRequest":
          r.beforeRequest.delete(listener as BeforeRequestListener);
          break;
        case "beforeSendHeaders":
          r.beforeSendHeaders.delete(listener as BeforeSendHeadersListener);
          break;
        case "headersReceived":
          r.headersReceived.delete(listener as HeadersReceivedListener);
          break;
        case "completed":
          r.completed.delete(listener as CompletedListener);
          break;
        case "errorOccurred":
          r.errorOccurred.delete(listener as ErrorOccurredListener);
          break;
        case "sendHeaders":
          r.sendHeaders.delete(listener as SendHeadersListener);
          break;
        case "beforeRedirect":
          r.beforeRedirect.delete(listener as BeforeRedirectListener);
          break;
        case "responseStarted":
          r.responseStarted.delete(listener as ResponseStartedListener);
          break;
      }
      r.specs.delete(listener);
      r.filters.delete(listener);
    };
  }

  
  private visible(r: ExtWrReg, listener: AnyWrListener, url: string): boolean {
    if (!hostPatternsMatch(r.perm().hostPatterns, url)) return false;
    const f = r.filters.get(listener);
    return !f || hostPatternsMatch(f, url);
  }

  
  private specOf(r: ExtWrReg, listener: AnyWrListener): string[] | null {
    const s = r.specs.get(listener);
    return s && s.length > 0 ? s : null;
  }

  
  private mayModify(r: ExtWrReg, listener: AnyWrListener): boolean {
    if (!r.perm().canBlock) return false;
    const s = this.specOf(r, listener);
    return !s || s.includes("blocking");
  }

  
  private wantsField(r: ExtWrReg, listener: AnyWrListener, field: "requestHeaders" | "responseHeaders"): boolean {
    const s = this.specOf(r, listener);
    if (!s) return r.perm().canBlock;
    return s.includes(field);
  }

  
  private invited(r: ExtWrReg, listener: AnyWrListener, kind: "beforeSendHeaders" | "headersReceived"): boolean {
    const s = this.specOf(r, listener);
    if (!s) return r.perm().canBlock;
    return (
      s.includes("blocking") ||
      s.includes(kind === "beforeSendHeaders" ? "requestHeaders" : "responseHeaders")
    );
  }

  
  beforeRequest(d: WrDetails): boolean {
    for (const r of this.exts.values()) {
      for (const l of [...r.beforeRequest]) {
        if (!this.visible(r, l, d.url)) continue;
        let res: void | { cancel?: boolean };
        try {
          res = l({ ...d });
        } catch {
          /* a broken listener is the extension's own problem */
          continue;
        }
        if (this.mayModify(r, l) && res && res.cancel === true) return true;
      }
    }
    return false;
  }

  
  beforeSendHeaders(d: WrDetails, headers: Headers): Headers | null {
    let out: Headers | null = null;
    for (const r of this.exts.values()) {
      for (const l of [...r.beforeSendHeaders]) {
        if (!this.visible(r, l, d.url)) continue;
        if (!this.invited(r, l, "beforeSendHeaders")) continue;
        const mayModify = this.mayModify(r, l);
        const wantsHeaders = this.wantsField(r, l, "requestHeaders");
        const pairs = headersToPairs(out ?? headers);
        let res: void | { requestHeaders?: WrHeaderPair[] };
        try {
          res = l(wantsHeaders ? { ...d, requestHeaders: pairs } : { ...d });
        } catch {
          continue;
        }
        if (mayModify && res && Array.isArray(res.requestHeaders)) {
          const h = pairsToHeaders(res.requestHeaders);
          if (h) out = h;
        }
      }
    }
    return out;
  }

  
  headersReceived(d: WrDetails, statusCode: number, headers: Headers): Headers | null {
    let out: Headers | null = null;
    for (const r of this.exts.values()) {
      for (const l of [...r.headersReceived]) {
        if (!this.visible(r, l, d.url)) continue;
        if (!this.invited(r, l, "headersReceived")) continue;
        const mayModify = this.mayModify(r, l);
        const wantsHeaders = this.wantsField(r, l, "responseHeaders");
        const pairs = headersToPairs(out ?? headers);
        let res: void | { responseHeaders?: WrHeaderPair[] };
        try {
          res = l(wantsHeaders ? { ...d, statusCode, responseHeaders: pairs } : { ...d, statusCode });
        } catch {
          continue;
        }
        if (mayModify && res && Array.isArray(res.responseHeaders)) {
          const h = pairsToHeaders(res.responseHeaders);
          if (h) out = h;
        }
      }
    }
    return out;
  }

  /** Engine hook: request finished successfully. */
  completed(d: WrCompletedDetails): void {
    for (const r of this.exts.values()) {
      for (const l of [...r.completed]) {
        if (!this.visible(r, l, d.url)) continue;
        try {
          l({ ...d });
        } catch {
          /* observation only; listener errors are ignored */
        }
      }
    }
  }

  /** Engine hook: request failed before completion. */
  errorOccurred(d: WrErrorDetails): void {
    for (const r of this.exts.values()) {
      for (const l of [...r.errorOccurred]) {
        if (!this.visible(r, l, d.url)) continue;
        try {
          l({ ...d });
        } catch {
          /* observation only; listener errors are ignored */
        }
      }
    }
  }

  
  sendHeaders(d: WrDetails, headers: Headers): void {
    for (const r of this.exts.values()) {
      for (const l of [...r.sendHeaders]) {
        if (!this.visible(r, l, d.url)) continue;
        try {
          const wantsHeaders = this.specOf(r, l) === null || this.wantsField(r, l, "requestHeaders");
          l(wantsHeaders ? { ...d, requestHeaders: headersToPairs(headers) } : { ...d });
        } catch {
          /* observation only; listener errors are ignored */
        }
      }
    }
  }

  
  beforeRedirect(d: WrDetails, redirectUrl: string, statusCode: number, headers?: Headers): void {
    for (const r of this.exts.values()) {
      for (const l of [...r.beforeRedirect]) {
        if (!this.visible(r, l, d.url)) continue;
        try {
          const wantsHeaders = headers !== undefined && this.wantsField(r, l, "responseHeaders");
          l(wantsHeaders ? { ...d, redirectUrl, statusCode, responseHeaders: headersToPairs(headers) } : { ...d, redirectUrl, statusCode });
        } catch {
          /* observation only; listener errors are ignored */
        }
      }
    }
  }

  
  responseStarted(d: WrDetails, statusCode: number): void {
    for (const r of this.exts.values()) {
      for (const l of [...r.responseStarted]) {
        if (!this.visible(r, l, d.url)) continue;
        try {
          l({ ...d, statusCode });
        } catch {
          /* observation only; listener errors are ignored */
        }
      }
    }
  }

  /** Tests only: drop all registration state. */
  resetForTests(): void {
    this.exts.clear();
  }
}

export const WEBREQ = new WebRequestRegistry();

