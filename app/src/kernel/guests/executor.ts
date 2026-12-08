

import { canonicalGuestRegistration, guestScopeMatches } from "./registration";
import { DIAG } from "../../diag";

const guestKey = (origin: string, scope: string): string => origin + "\0" + scope;


export const GUEST_SCRIPT_MAX = 256 * 1024;
export const GUEST_REGISTRATIONS_MAX_PER_ORIGIN = 64;


export const GUEST_HANDSHAKE_MS = 10000;


export const GUEST_FETCH_BUDGET_MS = 250;


export const GUEST_FETCH_BODY_MAX = 2 * 1024 * 1024;


export const GUEST_NETFETCH_BUDGET_MS = 30000;


export const GUEST_WAITUNTIL_MS = 5000;


export const GUEST_CACHE_MAX_CACHES = 8;
export const GUEST_CACHE_MAX_ENTRIES = 64;
export const GUEST_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const GUEST_CACHE_NAME_MAX = 128;


const GUEST_NETFETCH_METHODS = ["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"];


export interface GuestFetchRequest {
  url: string;
  method: string;
  headers?: Record<string, string>;
  destination?: string;
  mode?: string;
  clientId?: string;
}


export type GuestFetchOutcome =
  | { handled: false }
  | { handled: true; status: number; headers: Record<string, string>; body: string | null };


export type GuestNetFetchBridge = (r: {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}) => Promise<{ status: number; statusText?: string; headers: Record<string, string>; body: string | null }>;


interface GuestCacheEntry {
  url: string;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string | null;
  bytes: number;
  seq: number;
}


function validGuestFetchResponse(
  r: unknown,
): r is { status: number; headers?: Record<string, string>; body?: string | null } {
  if (!r || typeof r !== "object") return false;
  const v = r as Record<string, unknown>;
  if (typeof v.status !== "number" || !Number.isInteger(v.status) || v.status < 100 || v.status > 599) return false;
  if (v.headers !== undefined && v.headers !== null) {
    if (typeof v.headers !== "object" || Array.isArray(v.headers)) return false;
    for (const [k, val] of Object.entries(v.headers)) {
      if (typeof k !== "string" || typeof val !== "string") return false;
    }
  }
  if (v.body !== undefined && v.body !== null && typeof v.body !== "string") return false;
  if (typeof v.body === "string" && v.body.length > GUEST_FETCH_BODY_MAX) return false;
  return true;
}



export interface GuestClientInfo {
  id: string;
  url: string;
  kind: "window" | "worker" | "sharedworker";
}


export type GuestClientsProvider = () => GuestClientInfo[];

export interface GuestPortLike {
  postMessage(data: unknown): void;
  close(): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
}

export interface GuestSpawnMessage {
  pageUrl: string;
  scriptURL: string;
  scope?: string;
  script: string;
  
  confirm?: boolean;
}

export interface GuestReply {
  ok: boolean;
  error?: string;
  origin?: string;
}

type GuestReplyFn = (r: GuestReply) => void;

interface GuestRecord {
  id: number;
  origin: string;
  state: "spawning" | "running" | "terminating";
  scope: string;
  scriptURL: string;
  script: string;
  host: GuestPortLike;
  guest: GuestPortLike | null;
  deadlineAt: number;
  
  pendingReply: GuestReplyFn[];
}

export type GuestListener = (origin: string, data: unknown) => void;


export function guestHarness(scope: string, scriptURL: string): string {
  const meta = JSON.stringify({ scope, scriptURL });
  return (
    '"use strict";(function(){' +
    "var ZL=" + meta + ";" +
    "var L={},port=null,wSeq=0,nfSeq=0,nfPending={},caSeq=0,caPending={},upSeq=0,upPending={},clSeq=0,clPending={};" +
    'function post(o){if(port)port.postMessage(o);}' +
    'function def(k,v){try{Object.defineProperty(self,k,{value:v,writable:true,configurable:true});}catch(err){try{self[k]=v;}catch(e2){}}}' +
    'function serHeaders(h){var o={};if(!h)return o;if(typeof h.forEach==="function"){h.forEach(function(v,k){o[k]=String(v);});}else{Object.keys(h).forEach(function(k){o[k]=String(h[k]);});}return o;}' +
    'function mkResp(r){r=r||{};var hdrs=r.headers||{};return {ok:r.status>=200&&r.status<300,status:r.status,statusText:r.statusText||"",type:"basic",redirected:false,url:"",bodyUsed:false,' +
    'headers:{get:function(k){return hdrs[k]!==undefined?hdrs[k]:(hdrs[String(k).toLowerCase()]!==undefined?hdrs[String(k).toLowerCase()]:null);},has:function(k){return hdrs[k]!==undefined||hdrs[String(k).toLowerCase()]!==undefined;},forEach:function(fn){Object.keys(hdrs).forEach(function(k){fn(hdrs[k],k);});}},' +
    'text:function(){return Promise.resolve(r.body||"");},' +
    'json:function(){return Promise.resolve(JSON.parse(r.body||"null"));},' +
    'arrayBuffer:function(){return Promise.resolve(new TextEncoder().encode(r.body||""));},' +
    "clone:function(){return mkResp(r);}};}" +
    'function serResp(v){return Promise.resolve().then(function(){if(v&&typeof v.text==="function"){return Promise.resolve(v.text()).then(function(t){return {status:(typeof v.status==="number")?v.status:200,statusText:v.statusText||"",headers:serHeaders(v.headers),body:t};});}if(v&&typeof v==="object"&&typeof v.status==="number"){return {status:v.status,statusText:v.statusText||"",headers:serHeaders(v.headers),body:(typeof v.body==="string")?v.body:null};}throw new TypeError("a Response-like value is required");});}' +
    'function reqUrl(r){if(typeof r==="string")return r;if(r&&typeof r.url==="string")return r.url;return null;}' +
    'function caCall(op,payload){return new Promise(function(resolve,reject){var id=++caSeq;caPending[id]={res:resolve,rej:reject};post({zl:"guestCaches",id:id,op:op,payload:payload||{}});});}' +
    'function clCall(){return new Promise(function(resolve){var id=++clSeq;clPending[id]=resolve;post({zl:"guestControl",op:"matchAll",id:id});});}' +
    'function mkCache(name){return {' +
    'put:function(req,resp){var u=reqUrl(req);if(!u)throw new TypeError("cache.put needs a URL");return serResp(resp).then(function(s){return caCall("put",{name:name,url:u,entry:s}).then(function(){return undefined;});});},' +
    'match:function(req){var u=reqUrl(req);if(!u)return Promise.resolve(undefined);return caCall("match",{name:name,url:u}).then(function(hit){return hit?mkResp(hit):undefined;});},' +
    'delete:function(req){var u=reqUrl(req);if(!u)return Promise.resolve(false);return caCall("deleteEntry",{name:name,url:u}).then(function(v){return !!v;});},' +
    'keys:function(){return caCall("entries",{name:name}).then(function(v){return (v||[]).map(function(e){return e.url;});});}};}' +
    'self.addEventListener("message",function(e){' +
    'if(e.data&&e.data.zl==="harnessPort"&&e.ports&&e.ports[0]){' +
    "port=e.ports[0];port.onmessage=function(ev){" +
    'var d=ev.data;if(!d||typeof d!=="object"||typeof d.zl!=="string")return;' +
    'if(d.zl==="guestEvent"){' +
    'var f=L[d.type]||[];' +
    'if(d.type==="fetch"&&(!d.data||!f.length)){post({zl:"guestFetchNoHandler",id:d.data&&d.data.id});return;}' +
    'var g={type:d.type,data:d.data,source:null,' +
    'waitUntil:function(p){var wid=++wSeq;post({zl:"guestWait",wid:wid});Promise.resolve(p).then(function(){post({zl:"guestWaitDone",wid:wid,ok:true});},function(err){post({zl:"guestWaitDone",wid:wid,ok:false,error:String(err)});});}};' +
    'if(d.type==="fetch"&&d.data){g.request=d.data.request;' +
    'g.respondWith=function(p){Promise.resolve(p).then(function(r){if(r&&typeof r==="object"&&typeof r.text==="function"&&typeof r.status==="number"){Promise.resolve(r.text()).then(function(t){post({zl:"guestFetchResponse",id:d.data.id,response:{status:r.status,headers:serHeaders(r.headers),body:t}});},function(err){post({zl:"guestFetchResponse",id:d.data.id,error:String(err)});});}else{post({zl:"guestFetchResponse",id:d.data.id,response:r});}}).catch(function(err){post({zl:"guestFetchResponse",id:d.data.id,error:String(err)});});};}' +
    'if(d.type==="install"){R.installing={scriptURL:ZL.scriptURL,state:"installing",onstatechange:null};R.waiting=null;}' +
    'for(var i=0;i<f.length;i++){try{f[i](g);}catch(err){post({zl:"guestError",error:String(err)});}}' +
    'if(d.type==="install"){R.installing=null;R.waiting=null;}' +
    "}else if(d.zl===\"guestNetFetchResult\"){" +
    "var np=nfPending[d.id];if(np){delete nfPending[d.id];if(d.ok){np.res(mkResp(d));}else{np.rej(new Error(d.error||\"guest fetch failed\"));}}" +
    "}else if(d.zl===\"guestCachesResult\"){" +
    "var cp=caPending[d.id];if(cp){delete caPending[d.id];if(d.ok){cp.res(d.result);}else{cp.rej(new Error(d.error||\"cache operation failed\"));}}" +
    "}else if(d.zl===\"guestUpdateResult\"){" +
    "var upp=upPending[d.id];if(upp){delete upPending[d.id];if(d.ok){upp.res(true);}else{upp.rej(new Error(d.error||\"registration update failed\"));}}" +
    "}else if(d.zl===\"guestClientsResult\"){var clp=clPending[d.id];if(clp){delete clPending[d.id];clp(d.clients||[]);}}" +
    "};" +
    'port.postMessage({zl:"guestReady"});}});' +
    'def("addEventListener",function(t,f){(L[t]=L[t]||[]).push(f);});' +
    'def("removeEventListener",function(t,f){var a=L[t]||[];var i=a.indexOf(f);if(i>=0)a.splice(i,1);});' +
    '["XMLHttpRequest","WebSocket","importScripts","indexedDB"].forEach(function(k){' +
    "try{Object.defineProperty(self,k,{value:undefined,configurable:true,writable:true});}catch(err){}}" +
    ");" +
    'def("postMessage",function(d){post({zl:"guestMessage",data:d});});' +
    'def("fetch",function(input,init){return new Promise(function(resolve,reject){try{' +
    'if(!port)throw new Error("guest fetch is unavailable before the realm is ready");' +
    'var url=typeof input==="string"?input:((input&&typeof input.url==="string")?input.url:String(input));' +
    'var method=((init&&init.method)||((input&&input.method)||"GET"));' +
    'var headers={};' +
    'function hset(h){if(!h)return;if(typeof h.forEach==="function"){h.forEach(function(v,k){headers[k]=String(v);});}else{Object.keys(h).forEach(function(k){headers[k]=String(h[k]);});}}' +
    "if(input&&input.headers)hset(input.headers);if(init&&init.headers)hset(init.headers);" +
    'var body=(init&&init.body!==undefined&&init.body!==null)?init.body:null;' +
    'if(body!==null&&typeof body!=="string")throw new TypeError("guest fetch supports string bodies only");' +
    "var id=++nfSeq;nfPending[id]={res:resolve,rej:reject};" +
    'post({zl:"guestNetFetch",id:id,url:url,method:String(method).toUpperCase(),headers:headers,body:body});' +
    "}catch(err){reject(err);}});});" +
    'def("caches",{' +
    'open:function(name){return caCall("open",{name:String(name)}).then(function(n){return mkCache(n);});},' +
    'has:function(name){return caCall("has",{name:String(name)}).then(function(v){return !!v;});},' +
    'keys:function(){return caCall("keys",{}).then(function(v){return v||[];});},' +
    'delete:function(name){return caCall("deleteCache",{name:String(name)}).then(function(v){return !!v;});},' +
    'match:function(req){var u=reqUrl(req);if(!u)return Promise.resolve(undefined);return caCall("storeMatch",{url:u}).then(function(hit){return hit?mkResp(hit):undefined;});}});' +
    'def("clients",{claim:function(){return Promise.resolve();},' +
    'matchAll:function(o){var t=((o&&o.type)||"window");if(!(o&&o.includeUncontrolled))return Promise.resolve([]);return clCall().then(function(list){var out=(list||[]).map(function(c){return {id:c.id,url:c.url,frameType:(c.kind==="worker"||c.kind==="sharedworker")?"none":"top-level",type:c.kind};});return out.filter(function(c){return (t==="all")?true:(c.type===t);});});},' +
    'get:function(id){return clCall().then(function(list){var hit=(list||[]).filter(function(c){return c.id===id;})[0];return hit?{id:hit.id,url:hit.url,frameType:(hit.kind==="worker"||hit.kind==="sharedworker")?"none":"top-level",type:hit.kind}:undefined;});},' +
    'openWindow:function(){return Promise.reject(new Error("clients.openWindow is unsupported in the guest harness"));}});' +
    "var R={scope:ZL.scope,scriptURL:ZL.scriptURL,updateViaCache:\"none\",installing:null,waiting:null," +
    'active:{scriptURL:ZL.scriptURL,state:"activated",onstatechange:null},' +
    'update:function(){return new Promise(function(resolve,reject){var id=++upSeq;upPending[id]={res:resolve,rej:reject};post({zl:"guestControl",op:"update",id:id});});},' +
    'unregister:function(){if(port){port.postMessage({zl:"guestControl",op:"unregister"});return Promise.resolve(true);}return Promise.resolve(false);},' +
    'getNotifications:function(){return Promise.resolve([]);}};' +
    'def("registration",R);' +
    'def("skipWaiting",function(){});' +
    "})();\n"
  );
}

export class GuestKernel {
  private hosts: GuestPortLike[] = [];
  private guests = new Map<string, GuestRecord>();
  private now: () => number;
  private onMessage: GuestListener | null = null;
  private fetchSeq = 0;
  private guestSeq = 0;
  private fetchPending = new Map<
    number,
    { key: string; timer: ReturnType<typeof setTimeout>; done: (o: GuestFetchOutcome) => void }
  >();
  /** #538: engine bridge over upstreamFetch, wired by request.ts. */
  private netFetch: GuestNetFetchBridge | null = null;
  /** #596: virtual-client enumeration provider, wired by request.ts. */
  private clientsProvider: GuestClientsProvider | null = null;
  private netPending = new Map<string, ReturnType<typeof setTimeout>>();
  /** #538: bounded waitUntil tracking, keyed origin#wid. */
  private waitPending = new Map<string, ReturnType<typeof setTimeout>>();
  /** #538: per-origin cache storage and byte accounting. */
  private cacheStores = new Map<string, Map<string, GuestCacheEntry[]>>();
  private cacheBytes = new Map<string, number>();
  private cacheSeq = 0;

  constructor(now: () => number) {
    this.now = now;
  }

  /** Optional sink for guest-originated messages. */
  listener(fn: GuestListener): void {
    this.onMessage = fn;
  }

  /** #538: register (or clear) the engine network bridge. */
  wireFetch(b: GuestNetFetchBridge | null): void {
    this.netFetch = b;
  }

  
  wireClients(p: GuestClientsProvider | null): void {
    this.clientsProvider = p;
  }

  
  hasHost(): boolean {
    return this.hosts.length > 0;
  }

  
  registerHost(port: GuestPortLike): void {
    port.onmessage = (ev) => this.hostMessage(ev.data, port);
    this.hosts.push(port);
    DIAG.emit({
      category: "SERVICE_WORKER",
      severity: "info",
      cause: "unknown",
      message: "guest host page connected",
    });
  }

  
  tick(): void {
    const t = this.now();
    for (const [key, g] of this.guests) {
      if (t > g.deadlineAt && g.state !== "running") {
        this.guests.delete(key);
        
        for (const pr of g.pendingReply.splice(0)) pr({ ok: false, error: "guest spawn handshake timed out" });
        DIAG.emit({
          category: "SERVICE_WORKER",
          severity: "warning",
          cause: "unknown",
          message: "guest handshake deadline exceeded; state discarded",
          technicalReason: "state " + g.state + " origin " + g.origin + " scope " + g.scope,
        });
      }
    }
  }

  spawn(msg: GuestSpawnMessage, reply: GuestReplyFn): void {
    this.tick();
    let identity;
    try {
      identity = canonicalGuestRegistration(msg.pageUrl, msg.scriptURL, msg.scope);
    } catch (err) {
      reply({ ok: false, error: err instanceof TypeError ? err.message : String(err) });
      return;
    }
    if (typeof msg.script !== "string" || msg.script.length === 0 || msg.script.length > GUEST_SCRIPT_MAX) {
      reply({ ok: false, error: "guest script body missing or above the size cap" });
      return;
    }
    const key = guestKey(identity.origin, identity.scope);
    const existing = this.guests.get(key);
    if (!existing && [...this.guests.values()].filter((g) => g.origin === identity.origin).length >= GUEST_REGISTRATIONS_MAX_PER_ORIGIN) {
      reply({ ok: false, error: "guest registration limit reached for this origin" });
      return;
    }
    if (existing && existing.state !== "terminating" &&
        existing.scriptURL === identity.scriptURL && existing.script === msg.script) {
      if (existing.state === "running") reply({ ok: true, origin: identity.origin });
      else if (msg.confirm === true) existing.pendingReply.push(reply);
      else reply({ ok: true, origin: identity.origin });
      return;
    }

    
    const host = existing?.host ?? this.hosts[this.hosts.length - 1];
    if (!host) {
      reply({ ok: false, error: "no guest host page connected" });
      return;
    }
    const pendingReply = existing?.pendingReply.splice(0) ?? [];
    if (msg.confirm === true) pendingReply.push(reply);
    this.clearGuestWork(key);
    const id = ++this.guestSeq;
    this.guests.set(key, {
      id,
      origin: identity.origin,
      state: "spawning",
      scope: identity.scope,
      scriptURL: identity.scriptURL,
      script: msg.script,
      host,
      guest: null,
      deadlineAt: this.now() + GUEST_HANDSHAKE_MS,
      pendingReply,
    });
    host.postMessage({
      op: "spawn",
      id,
      origin: identity.origin,
      scope: identity.scope,
      script: guestHarness(identity.scope, identity.scriptURL) + msg.script,
    });
    DIAG.emit({
      category: "SERVICE_WORKER",
      severity: "info",
      cause: "unknown",
      message: "guest spawn requested",
      technicalReason: identity.origin + " " + identity.scope,
    });
    if (msg.confirm !== true) reply({ ok: true, origin: identity.origin });
  }

  
  terminate(origin: string, reply?: GuestReplyFn): void {
    this.tick();
    const keys = [...this.guests].filter(([, g]) => g.origin === origin).map(([key]) => key);
    if (keys.length === 0) {
      if (reply) reply({ ok: false, error: "no guest for origin" });
      return;
    }
    for (const key of keys) this.terminateKey(key);
    if (reply) reply({ ok: true });
  }

  
  unregisterScope(origin: string, scope: string, scriptURL: string, reply?: GuestReplyFn): void {
    this.tick();
    const key = guestKey(origin, scope);
    const g = this.guests.get(key);
    if (!g || g.scriptURL !== scriptURL) {
      if (reply) reply({ ok: true });
      return;
    }
    this.terminateKey(key);
    if (reply) reply({ ok: true });
  }

  private clearGuestWork(key: string): void {
    for (const [id, p] of this.fetchPending) {
      if (p.key === key) {
        this.fetchPending.delete(id);
        clearTimeout(p.timer);
        p.done({ handled: false });
      }
    }
    for (const pendingKey of [...this.waitPending.keys()]) {
      if (pendingKey.startsWith(key + "#")) {
        clearTimeout(this.waitPending.get(pendingKey) as ReturnType<typeof setTimeout>);
        this.waitPending.delete(pendingKey);
      }
    }
    for (const pendingKey of [...this.netPending.keys()]) {
      if (pendingKey.startsWith(key + "#")) {
        clearTimeout(this.netPending.get(pendingKey) as ReturnType<typeof setTimeout>);
        this.netPending.delete(pendingKey);
      }
    }
  }

  private terminateKey(key: string): boolean {
    const g = this.guests.get(key);
    if (!g) return false;
    if (g.state !== "terminating") {
      g.state = "terminating";
      g.deadlineAt = this.now() + GUEST_HANDSHAKE_MS;
      g.host.postMessage({ op: "terminate", id: g.id, origin: g.origin, scope: g.scope });
      this.clearGuestWork(key);
      DIAG.emit({
        category: "SERVICE_WORKER",
        severity: "info",
        cause: "unknown",
        message: "guest termination requested",
        technicalReason: g.origin + " " + g.scope,
      });
    }
    return true;
  }

  private hostMessage(data: unknown, port: GuestPortLike): void {
    const m = data as { kind?: unknown; origin?: unknown; scope?: unknown; id?: unknown; port?: unknown; error?: unknown };
    if (!m || typeof m !== "object" || typeof m.kind !== "string") return;
    const origin = typeof m.origin === "string" ? m.origin : "";
    let key = typeof m.scope === "string" ? guestKey(origin, m.scope) : "";
    if (!key) {
      
      const matches = [...this.guests].filter(([, g]) => g.origin === origin);
      if (matches.length !== 1) return;
      key = matches[0][0];
    }
    const g = this.guests.get(key);
    const id = typeof m.id === "number" ? m.id : g?.id;
    if (!g || g.host !== port || g.id !== id) return;
    if (m.kind === "zl:guestSpawned") {
      const gp = m.port as GuestPortLike | undefined;
      if (g.state !== "spawning" || !gp || typeof gp.postMessage !== "function") return;
      g.guest = gp;
      g.state = "running";
      g.deadlineAt = Infinity;
      for (const pr of g.pendingReply.splice(0)) pr({ ok: true, origin });
      gp.onmessage = (ev) => this.guestMessage(key, g.id, ev.data);
      gp.postMessage({ zl: "guestEvent", type: "install" });
      gp.postMessage({ zl: "guestEvent", type: "activate" });
      DIAG.emit({
        category: "SERVICE_WORKER",
        severity: "info",
        cause: "unknown",
        message: "guest running",
        technicalReason: origin + " " + g.scope,
      });
    } else if (m.kind === "zl:guestSpawnFailed") {
      if (g.state !== "spawning") return;
      this.guests.delete(key);
      const failed = "guest spawn failed: " + String(m.error ?? "unknown").slice(0, 120);
      for (const pr of g.pendingReply.splice(0)) pr({ ok: false, error: failed });
      DIAG.emit({
        category: "SERVICE_WORKER",
        severity: "warning",
        cause: "failure",
        message: "guest spawn failed",
        technicalReason: String(m.error ?? "").slice(0, 200),
      });
    } else if (m.kind === "zl:guestTerminated") {
      if (g.state !== "terminating") return;
      this.guests.delete(key);
      DIAG.emit({
        category: "SERVICE_WORKER",
        severity: "info",
        cause: "unknown",
        message: "guest terminated",
        technicalReason: origin + " " + g.scope,
      });
    } else if (m.kind === "zl:guestError") {
      DIAG.emit({
        category: "SERVICE_WORKER",
        severity: "warning",
        cause: "failure",
        message: "guest worker error; terminating",
        technicalReason: typeof m.error === "string" ? m.error.slice(0, 200) : "",
      });
      this.terminateKey(key);
    }
  }

  private guestMessage(key: string, id: number, data: unknown): void {
    const g = this.guests.get(key);
    if (!g || g.id !== id || g.state !== "running") return;
    const origin = g.origin;
    const d = data as { zl?: unknown; data?: unknown; error?: unknown; op?: unknown };
    if (!d || typeof d !== "object") return;
    if (d.zl === "guestMessage") {
      if (this.onMessage) {
        try {
          this.onMessage(origin, d.data);
        } catch {
          
        }
      }
    } else if (d.zl === "guestError") {
      DIAG.emit({
        category: "SERVICE_WORKER",
        severity: "warning",
        cause: "failure",
        message: "guest script error contained",
        technicalReason: typeof d.error === "string" ? d.error.slice(0, 200) : "",
      });
    } else if (d.zl === "guestFetchResponse") {
      const fr = d as { id?: unknown; response?: unknown; error?: unknown };
      const p = typeof fr.id === "number" ? this.fetchPending.get(fr.id) : undefined;
      if (!p) return;
      const resp = fr.response;
      if (typeof fr.error === "string" || !validGuestFetchResponse(resp)) {
        /* Malformed, oversize or errored guest answers fail closed. */
        p.done({ handled: false });
        return;
      }
      p.done({ handled: true, status: resp.status, headers: { ...(resp.headers ?? {}) }, body: resp.body ?? null });
    } else if (d.zl === "guestFetchNoHandler") {
      const fh = d as { id?: unknown };
      const p = typeof fh.id === "number" ? this.fetchPending.get(fh.id) : undefined;
      if (p) p.done({ handled: false });
    } else if (d.zl === "guestWait" || d.zl === "guestWaitDone") {
      this.guestWait(key, d as { zl?: unknown; wid?: unknown; ok?: unknown; error?: unknown });
    } else if (d.zl === "guestNetFetch") {
      this.guestNetFetch(key, d as { id?: unknown; url?: unknown; method?: unknown; headers?: unknown; body?: unknown });
    } else if (d.zl === "guestCaches") {
      this.guestCaches(key, d as { id?: unknown; op?: unknown; payload?: unknown });
    } else if (d.zl === "guestControl" && d.op === "unregister") {
      this.terminateKey(key);
    } else if (d.zl === "guestControl" && d.op === "update") {
      this.guestUpdate(key, d as { id?: unknown });
    } else if (d.zl === "guestControl" && d.op === "matchAll") {
      this.guestMatchAll(key, d as { id?: unknown });
    }
  }

  
  private guestMatchAll(key: string, d: { id?: unknown }): void {
    const g = this.guests.get(key);
    const id = typeof d.id === "number" ? d.id : -1;
    if (!g || !g.guest || g.state !== "running" || id < 0) return;
    const clients = this.clientsProvider ? this.clientsProvider() : [];
    g.guest.postMessage({ zl: "guestClientsResult", id, clients });
  }

  
  private guestWait(key: string, d: { zl?: unknown; wid?: unknown; ok?: unknown; error?: unknown }): void {
    const wid = typeof d.wid === "number" ? d.wid : -1;
    if (wid < 0) return;
    const pendingKey = key + "#" + wid;
    if (d.zl === "guestWait") {
      const timer = setTimeout(() => {
        this.waitPending.delete(pendingKey);
        DIAG.emit({
          category: "SERVICE_WORKER",
          severity: "warning",
          cause: "failure",
          message: "guest waitUntil budget exceeded; tracking abandoned",
          technicalReason: "wid " + wid + " key " + key,
        });
      }, GUEST_WAITUNTIL_MS);
      this.waitPending.set(pendingKey, timer);
    } else {
      const timer = this.waitPending.get(pendingKey);
      if (timer !== undefined) {
        clearTimeout(timer);
        this.waitPending.delete(pendingKey);
        if (d.ok !== true) {
          DIAG.emit({
            category: "SERVICE_WORKER",
            severity: "warning",
            cause: "failure",
            message: "guest waitUntil promise rejected",
            technicalReason: (typeof d.error === "string" ? d.error : "").slice(0, 200),
          });
        }
      }
    }
  }

  
  private guestNetFetch(
    key: string,
    d: { id?: unknown; url?: unknown; method?: unknown; headers?: unknown; body?: unknown },
  ): void {
    const g = this.guests.get(key);
    const id = typeof d.id === "number" ? d.id : -1;
    if (!g || !g.guest || id < 0) return;
    const guest = g.guest;
    const bad = (error: string): void => {
      DIAG.emit({
        category: "SERVICE_WORKER",
        severity: "warning",
        cause: "failure",
        message: "guest fetch refused",
        technicalReason: error.slice(0, 200),
      });
      guest.postMessage({ zl: "guestNetFetchResult", id, ok: false, error });
    };
    if (typeof d.url !== "string" || d.url.length === 0 || d.url.length > 2048) {
      bad("invalid fetch URL");
      return;
    }
    let u: URL;
    try {
      u = new URL(d.url, g.scope);
    } catch {
      bad("invalid fetch URL");
      return;
    }
    if (!/^https?:$/.test(u.protocol)) {
      bad("guest fetch supports http(s) URLs only");
      return;
    }
    const method = typeof d.method === "string" ? d.method.toUpperCase() : "";
    if (!GUEST_NETFETCH_METHODS.includes(method)) {
      bad("unsupported fetch method");
      return;
    }
    if (d.headers !== undefined && d.headers !== null && (typeof d.headers !== "object" || Array.isArray(d.headers))) {
      bad("invalid fetch headers");
      return;
    }
    const headers: Record<string, string> = {};
    if (d.headers) {
      const entries = Object.entries(d.headers as Record<string, unknown>);
      if (entries.length > 64) {
        bad("too many fetch headers");
        return;
      }
      for (const [k, v] of entries) {
        if (typeof v !== "string" || k.length > 256 || v.length > 4096) {
          bad("invalid fetch header");
          return;
        }
        const lk = k.toLowerCase();
        
        if (lk === "cookie" || lk === "host") continue;
        headers[k] = v;
      }
    }
    if (d.body !== undefined && d.body !== null && typeof d.body !== "string") {
      bad("guest fetch supports string bodies only");
      return;
    }
    const body = typeof d.body === "string" ? d.body : null;
    if (body !== null && body.length > GUEST_FETCH_BODY_MAX) {
      bad("request body above the size cap");
      return;
    }
    if (body !== null && (method === "GET" || method === "HEAD")) {
      bad("GET or HEAD fetch cannot carry a body");
      return;
    }
    if (!this.netFetch) {
      bad("engine fetch bridge unavailable");
      return;
    }
    const pendingKey = key + "#" + id;
    const timer = setTimeout(() => {
      this.netPending.delete(pendingKey);
      bad("guest fetch budget exceeded");
    }, GUEST_NETFETCH_BUDGET_MS);
    this.netPending.set(pendingKey, timer);
    const settle = (): boolean => {
      if (!this.netPending.has(pendingKey)) return false;
      this.netPending.delete(pendingKey);
      clearTimeout(timer);
      return true;
    };
    this.netFetch({ url: u.href, method, headers, body }).then(
      (r) => {
        if (!settle()) return;
        if (
          !r ||
          typeof r !== "object" ||
          typeof r.status !== "number" ||
          r.status < 100 ||
          r.status > 599 ||
          (r.body !== null && r.body !== undefined && typeof r.body !== "string") ||
          (r.headers !== undefined && r.headers !== null && (typeof r.headers !== "object" || Array.isArray(r.headers)))
        ) {
          bad("bridge returned an invalid response");
          return;
        }
        if (typeof r.body === "string" && r.body.length > GUEST_FETCH_BODY_MAX) {
          bad("response above the size cap");
          return;
        }
        guest.postMessage({
          zl: "guestNetFetchResult",
          id,
          ok: true,
          status: r.status,
          statusText: r.statusText ?? "",
          headers: r.headers ?? {},
          body: r.body ?? null,
        });
      },
      (err) => {
        if (!settle()) return;
        bad(String(err).slice(0, 200));
      },
    );
  }

  
  private guestCaches(key: string, d: { id?: unknown; op?: unknown; payload?: unknown }): void {
    const g = this.guests.get(key);
    const id = typeof d.id === "number" ? d.id : -1;
    if (!g || !g.guest || id < 0) return;
    const guest = g.guest;
    const origin = g.origin;
    const reply = (ok: boolean, result?: unknown, error?: string): void => {
      guest.postMessage({ zl: "guestCachesResult", id, ok, result: ok ? result : undefined, error: ok ? undefined : error });
    };
    const p = (d.payload ?? {}) as Record<string, unknown>;
    if (!p || typeof p !== "object" || Array.isArray(p)) {
      reply(false, undefined, "invalid cache payload");
      return;
    }
    if (typeof d.op !== "string") {
      reply(false, undefined, "invalid cache op");
      return;
    }
    const stores = this.cacheStores.get(origin) ?? new Map<string, GuestCacheEntry[]>();
    const nameOk = (n: unknown): n is string => typeof n === "string" && n.length > 0 && n.length <= GUEST_CACHE_NAME_MAX;
    let url = "";
    if (typeof p.url === "string" && p.url.length > 0 && p.url.length <= 2048) {
      try {
        const cu = new URL(p.url, g.scope);
        cu.hash = "";
        url = cu.href;
      } catch {
        url = "";
      }
    }
    switch (d.op) {
      case "keys": {
        reply(true, [...stores.keys()]);
        return;
      }
      case "has": {
        if (!nameOk(p.name)) {
          reply(false, undefined, "invalid cache name");
          return;
        }
        reply(true, stores.has(p.name));
        return;
      }
      case "open": {
        if (!nameOk(p.name)) {
          reply(false, undefined, "invalid cache name");
          return;
        }
        if (!stores.has(p.name)) {
          if (stores.size >= GUEST_CACHE_MAX_CACHES) {
            DIAG.emit({
              category: "SERVICE_WORKER",
              severity: "warning",
              cause: "failure",
              message: "guest cache quota exceeded; open refused",
              technicalReason: g.origin + " " + g.scope,
            });
            reply(false, undefined, "cache quota exceeded for this site");
            return;
          }
          stores.set(p.name, []);
        }
        this.cacheStores.set(origin, stores);
        reply(true, p.name);
        return;
      }
      case "deleteCache": {
        if (!nameOk(p.name)) {
          reply(false, undefined, "invalid cache name");
          return;
        }
        const arr = stores.get(p.name);
        if (!arr) {
          reply(true, false);
          return;
        }
        let freed = 0;
        for (const e of arr) freed += e.bytes;
        stores.delete(p.name);
        this.cacheStores.set(origin, stores);
        this.cacheBytes.set(origin, Math.max(0, (this.cacheBytes.get(origin) ?? 0) - freed));
        reply(true, true);
        return;
      }
      case "put": {
        if (!nameOk(p.name)) {
          reply(false, undefined, "invalid cache name");
          return;
        }
        if (!url) {
          reply(false, undefined, "invalid cache entry URL");
          return;
        }
        const arr = stores.get(p.name);
        if (!arr) {
          reply(false, undefined, "cache is not open");
          return;
        }
        const e = p.entry as { status?: unknown; statusText?: unknown; headers?: unknown; body?: unknown } | undefined;
        if (!e || typeof e !== "object" || typeof e.status !== "number" || e.status < 100 || e.status > 599) {
          reply(false, undefined, "invalid cache entry");
          return;
        }
        if (e.body !== undefined && e.body !== null && typeof e.body !== "string") {
          reply(false, undefined, "invalid cache entry body");
          return;
        }
        const body = typeof e.body === "string" ? e.body : null;
        if (body !== null && body.length > GUEST_FETCH_BODY_MAX) {
          reply(false, undefined, "cache entry above the size cap");
          return;
        }
        let headers: Record<string, string> = {};
        if (e.headers !== undefined && e.headers !== null) {
          if (typeof e.headers !== "object" || Array.isArray(e.headers)) {
            reply(false, undefined, "invalid cache entry headers");
            return;
          }
          const ents = Object.entries(e.headers as Record<string, unknown>);
          if (ents.length > 64) {
            reply(false, undefined, "too many cache entry headers");
            return;
          }
          headers = {};
          for (const [k, v] of ents) {
            if (typeof v !== "string") {
              reply(false, undefined, "invalid cache entry header");
              return;
            }
            const lk = k.toLowerCase();
            if (lk === "set-cookie" || lk === "set-cookie2") continue;
            headers[k] = v;
          }
        }
        const statusText = typeof e.statusText === "string" ? e.statusText : "";
        const bytes = (body?.length ?? 0) + url.length + statusText.length;
        if (bytes > GUEST_FETCH_BODY_MAX + 4096) {
          reply(false, undefined, "cache entry above the origin byte quota");
          return;
        }
        /* Same-URL put replaces; the replaced entry's bytes die. */
        const at = arr.findIndex((x) => x.url === url);
        if (at >= 0) {
          const old = arr[at];
          arr.splice(at, 1);
          this.cacheBytes.set(origin, Math.max(0, (this.cacheBytes.get(origin) ?? 0) - old.bytes));
        }
        while (arr.length >= GUEST_CACHE_MAX_ENTRIES) {
          const ev = arr.shift();
          if (ev) this.cacheBytes.set(origin, Math.max(0, (this.cacheBytes.get(origin) ?? 0) - ev.bytes));
        }
        while ((this.cacheBytes.get(origin) ?? 0) + bytes > GUEST_CACHE_MAX_BYTES && arr.length > 0) {
          const ev = arr.shift();
          if (ev) this.cacheBytes.set(origin, Math.max(0, (this.cacheBytes.get(origin) ?? 0) - ev.bytes));
        }
        if ((this.cacheBytes.get(origin) ?? 0) + bytes > GUEST_CACHE_MAX_BYTES) {
          reply(false, undefined, "cache entry above the origin byte quota");
          return;
        }
        arr.push({ url, status: e.status, statusText, headers, body, bytes, seq: ++this.cacheSeq });
        this.cacheStores.set(origin, stores);
        reply(true, true);
        return;
      }
      case "match": {
        if (!nameOk(p.name) || !url) {
          reply(true, null);
          return;
        }
        const hit = (stores.get(p.name) ?? []).find((x) => x.url === url);
        reply(true, hit ? { status: hit.status, statusText: hit.statusText, headers: hit.headers, body: hit.body } : null);
        return;
      }
      case "deleteEntry": {
        if (!nameOk(p.name) || !url) {
          reply(true, false);
          return;
        }
        const arr = stores.get(p.name);
        if (!arr) {
          reply(true, false);
          return;
        }
        const at = arr.findIndex((x) => x.url === url);
        if (at < 0) {
          reply(true, false);
          return;
        }
        const [gone] = arr.splice(at, 1);
        this.cacheBytes.set(origin, Math.max(0, (this.cacheBytes.get(origin) ?? 0) - gone.bytes));
        reply(true, true);
        return;
      }
      case "entries": {
        if (!nameOk(p.name)) {
          reply(false, undefined, "invalid cache name");
          return;
        }
        reply(true, (stores.get(p.name) ?? []).map((x) => ({ url: x.url })));
        return;
      }
      case "storeMatch": {
        if (!url) {
          reply(true, null);
          return;
        }
        let hit: GuestCacheEntry | undefined;
        for (const arr of stores.values()) {
          hit = arr.find((x) => x.url === url);
          if (hit) break;
        }
        reply(true, hit ? { status: hit.status, statusText: hit.statusText, headers: hit.headers, body: hit.body } : null);
        return;
      }
      default:
        reply(false, undefined, "unsupported cache op");
    }
  }

  
  private guestUpdate(key: string, d: { id?: unknown }): void {
    const g = this.guests.get(key);
    const id = typeof d.id === "number" ? d.id : -1;
    if (!g || !g.guest || g.state !== "running" || id < 0) return;
    const guest = g.guest;
    const bad = (error: string): void => {
      DIAG.emit({
        category: "SERVICE_WORKER",
        severity: "warning",
        cause: "failure",
        message: "guest registration update failed",
        technicalReason: error.slice(0, 200),
      });
      guest.postMessage({ zl: "guestUpdateResult", id, ok: false, error });
    };
    if (!this.netFetch) {
      bad("engine fetch bridge unavailable");
      return;
    }
    const pendingKey = key + "#update" + id;
    const timer = setTimeout(() => {
      this.netPending.delete(pendingKey);
      bad("update refetch budget exceeded");
    }, GUEST_NETFETCH_BUDGET_MS);
    this.netPending.set(pendingKey, timer);
    const settle = (): boolean => {
      if (!this.netPending.has(pendingKey)) return false;
      this.netPending.delete(pendingKey);
      clearTimeout(timer);
      return true;
    };
    this.netFetch({ url: g.scriptURL, method: "GET", headers: {}, body: null }).then(
      (r) => {
        if (!settle()) return;
        if (!r || typeof r !== "object" || typeof r.status !== "number") {
          bad("bridge returned an invalid response");
          return;
        }
        if (r.status !== 200) {
          bad("script refetch failed with status " + r.status);
          return;
        }
        const script = typeof r.body === "string" ? r.body : "";
        if (script === g.script) {
          guest.postMessage({ zl: "guestUpdateResult", id, ok: true, changed: false });
          return;
        }
        if (script.length === 0 || script.length > GUEST_SCRIPT_MAX) {
          bad("updated script empty or above the size cap");
          return;
        }
        
        guest.postMessage({ zl: "guestUpdateResult", id, ok: true, changed: true });
        DIAG.emit({
          category: "SERVICE_WORKER",
          severity: "info",
          cause: "unknown",
          message: "guest script changed; replacing the realm",
          technicalReason: g.origin + " " + g.scope,
        });
        setTimeout(() => this.replaceGuest(key, script), 0);
      },
      (err) => {
        if (!settle()) return;
        bad(String(err).slice(0, 200));
      },
    );
  }

  
  private replaceGuest(key: string, script: string): void {
    const g = this.guests.get(key);
    if (!g || g.state !== "running") return;
    this.clearGuestWork(key);
    g.script = script;
    g.guest = null;
    g.id = ++this.guestSeq;
    g.state = "spawning";
    g.deadlineAt = this.now() + GUEST_HANDSHAKE_MS;
    g.host.postMessage({
      op: "spawn",
      id: g.id,
      origin: g.origin,
      scope: g.scope,
      script: guestHarness(g.scope, g.scriptURL) + script,
    });
  }

  
  dispatchFetch(keyOrOrigin: string, request: GuestFetchRequest): Promise<GuestFetchOutcome> {
    this.tick();
    let key = keyOrOrigin;
    let g = this.guests.get(key);
    if (!g) {
      let best: GuestRecord | null = null;
      let bestKey = "";
      for (const [candidateKey, candidate] of this.guests) {
        if (candidate.origin !== keyOrOrigin || candidate.state !== "running" || !candidate.guest) continue;
        if (!guestScopeMatches(candidate.scope, request.url)) continue;
        if (!best || candidate.scope.length > best.scope.length) {
          best = candidate;
          bestKey = candidateKey;
        }
      }
      key = bestKey;
      g = best ?? undefined;
    }
    if (!g || g.state !== "running" || !g.guest) return Promise.resolve({ handled: false });
    const guest = g.guest;
    const id = ++this.fetchSeq;
    return new Promise<GuestFetchOutcome>((resolve) => {
      const p: { key: string; timer: ReturnType<typeof setTimeout>; done: (o: GuestFetchOutcome) => void } = {
        key,
        timer: null as unknown as ReturnType<typeof setTimeout>,
        done: (o: GuestFetchOutcome): void => {
          this.fetchPending.delete(id);
          clearTimeout(p.timer);
          resolve(o);
        },
      };
      p.timer = setTimeout(() => {
        DIAG.emit({
          category: "SERVICE_WORKER",
          severity: "warning",
          cause: "failure",
          message: "guest fetch budget exceeded; engine path serves the request",
          technicalReason: g.origin + " " + g.scope,
        });
        p.done({ handled: false });
      }, GUEST_FETCH_BUDGET_MS);
      this.fetchPending.set(id, p);
      guest.postMessage({ zl: "guestEvent", type: "fetch", data: { id, request } });
    });
  }

  
  dispatchFetchForUrl(url: string, request: GuestFetchRequest): Promise<GuestFetchOutcome> {
    this.tick();
    let best: GuestRecord | null = null;
    for (const g of this.guests.values()) {
      if (g.state !== "running" || !g.guest || !guestScopeMatches(g.scope, url)) continue;
      if (!best || g.scope.length > best.scope.length) best = g;
    }
    return best
      ? this.dispatchFetch(guestKey(best.origin, best.scope), request)
      : Promise.resolve({ handled: false });
  }

  /** Test and diagnostic view of live guest state. */
  active(): { origin: string; state: string }[] {
    return [...this.guests.values()].map((g) => ({ origin: g.origin, state: g.state }));
  }

  /** #538: diagnostic view of open waitUntil trackers. */
  pendingWaits(): number {
    return this.waitPending.size;
  }

  /** #538: diagnostic view of in-flight guest bridge calls. */
  pendingNetFetches(): number {
    return this.netPending.size;
  }
}


const kernel = new GuestKernel(() => Date.now());


let hostWaiters: Array<() => void> = [];
let hostBackoffUntil = 0;

export const GUEST_HOST_RECONNECT_MS = 3000;


export function guestHostConnected(): boolean {
  return kernel.hasHost();
}


async function broadcastGuestHostLost(): Promise<boolean> {
  try {
    const scope: {
      clients?: { matchAll(o: { type: string }): Promise<Array<{ url?: string; postMessage(m: unknown): void }>> };
    } = typeof self !== "undefined" ? (self as unknown as typeof scope) : (globalThis as unknown as typeof scope);
    const cs = (await scope.clients?.matchAll({ type: "window" })) ?? [];
    let reached = false;
    for (const c of cs) {
      try {
        if (new URL(c.url ?? "").pathname === "/guest-host.html") {
          c.postMessage({ type: "zl:guestHostLost" });
          reached = true;
        }
      } catch {
        /* unparseable client URL: not a guest host page */
      }
    }
    return reached;
  } catch {
    return false;
  }
}


export async function requestGuestHost(deadlineMs: number = GUEST_HOST_RECONNECT_MS): Promise<boolean> {
  if (kernel.hasHost()) return true;
  if (Date.now() < hostBackoffUntil) return false;
  DIAG.emit({
    category: "SERVICE_WORKER",
    severity: "warning",
    cause: "unknown",
    message: "guest host lost (worker restart?): asking the guest host page to reconnect",
  });
  if (!(await broadcastGuestHostLost())) return false;
  
  if (kernel.hasHost()) return true;
  const got = await new Promise<boolean>((resolve) => {
    
    const waiter = () => {
      if (t !== undefined) clearTimeout(t);
      resolve(true);
    };
    let t: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      const i = hostWaiters.indexOf(waiter);
      if (i >= 0) hostWaiters.splice(i, 1);
      resolve(kernel.hasHost());
    }, deadlineMs);
    hostWaiters.push(waiter);
  });
  if (!got) hostBackoffUntil = Date.now() + 30_000;
  return got;
}


export async function guestHostColdWake(): Promise<void> {
  await broadcastGuestHostLost();
}
if (typeof self !== "undefined") void guestHostColdWake();

export function guestRegisterHost(port: GuestPortLike): void {
  kernel.registerHost(port);
  
  const ws = hostWaiters;
  hostWaiters = [];
  for (const w of ws) w();
}

export function guestSpawn(msg: GuestSpawnMessage, reply: GuestReplyFn): void {
  kernel.spawn(msg, reply);
}

export function guestTerminate(origin: string, reply?: GuestReplyFn): void {
  kernel.terminate(origin, reply);
}

export function guestUnregister(origin: string, scope: string, scriptURL: string, reply?: GuestReplyFn): void {
  kernel.unregisterScope(origin, scope, scriptURL, reply);
}


export function guestTerminateAll(): number {
  const origins = [...new Set(kernel.active().map((g) => g.origin))];
  for (const origin of origins) kernel.terminate(origin);
  return origins.length;
}


export function guestWireFetch(b: GuestNetFetchBridge | null): void {
  kernel.wireFetch(b);
}


export function guestWireClients(p: GuestClientsProvider | null): void {
  kernel.wireClients(p);
}

  
export function guestDispatchFetchForUrl(url: string, request: GuestFetchRequest): Promise<GuestFetchOutcome> {
  return kernel.dispatchFetchForUrl(url, request);
}
