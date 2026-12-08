

import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

export const PORT_A = 7101;
export const PORT_B = 7102;
export const ORIGIN_A = `http://127.0.0.1:${PORT_A}`;
export const ORIGIN_B = `http://localhost:${PORT_B}`;


export const PORT_T = 7103;
export const ORIGIN_T = "https://127.0.0.1:" + PORT_T;


const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);


const PT_BODY = Buffer.from(
  "zl-pt-abcdefghijklmnopqrstuvwxyz-0123456789-ABCDEFGHIJKLMNOPQRSTUV",
  "utf8",
);
const PT_ETAG = '"zl-pt-1"';


const BIGDOC_ITEMS = 20000;
let bigdocChunks = null;
function buildBigdoc() {
  const parts = [];
  parts.push("<!doctype html><html><head><title>zl bigdoc</title>");
  parts.push("<style>.bd{color:#123}</style>");
  parts.push("<script>var bdLit=\"/dir/img.png\";var bdN=1;</script>");
  parts.push("</head><body>");
  parts.push("<p id=\"bigdoc-first\">bigdoc-first</p>");
  for (let i = 0; i < BIGDOC_ITEMS; i++) {
    parts.push("<div class=\"bd\" id=\"item-" + i + "\"><a href=\"landing.html\">l</a><span>unicode \u2713 " + i + " \u00fcn\u00efc\u00f6d\u00e9</span></div>");
  }
  parts.push("<img src=\"img.png\" alt=\"b\">");
  parts.push("<img srcset=\"img.png 1x, img.png 2x\" alt=\"s\">");
  parts.push("<p id=\"bigdoc-end\" data-count=\"" + BIGDOC_ITEMS + "\">bigdoc-end</p></body></html>");
  const whole = Buffer.from(parts.join("\n"), "utf8");
  const target = Math.ceil(whole.length / 16);
  const chunks = [];
  for (let off = 0; off < whole.length; off += target) {
    chunks.push(whole.subarray(off, Math.min(whole.length, off + target)));
  }
  bigdocChunks = chunks;
  return chunks;
}

function pageHtml(origin) {
  const other = origin === ORIGIN_A ? ORIGIN_B : ORIGIN_A;
  return `<!doctype html><html><head><title>zl fixture</title>
<link rel="stylesheet" href="style.css">
<style>.inl{background:url("img.png")}</style>
<script type="module" src="mod.js"></script>
</head><body>
<p id="zl-marker">zl-fixture-page</p>
<div class="zl-bg" id="cssbg">bg</div>
<div class="inl" id="inlbg">inl</div>
<a id="abs" href="${other}/dir/landing.html">abs</a>
<a id="rel" href="landing.html">rel</a>
<a id="redir" href="/redir">redir</a>
<img id="img1" src="img.png" alt="i">
<img id="ss" srcset="img.png 1x, img.png 2x" alt="s">
<iframe id="inner" src="inner.html"></iframe>
<img id="ssd" srcset="data:image/png;base64,${PNG.toString("base64")} 1x, img.png 2x" alt="d">
<iframe id="doc" srcdoc="<p id='zl-srcdoc'>sd</p><img id='sdi' src='img.png'>"></iframe>
</body></html>`;
}

function send(res, type, body, extra) {
  const headers = { "content-type": type, "content-length": Buffer.byteLength(body), ...(extra ?? {}) };
  res.writeHead(200, headers);
  res.end(body);
}


const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const CRLF = String.fromCharCode(13, 10);
function wsEchoUpgrade(server) {
  server.on("upgrade", (req, socket) => {
    if ((req.url ?? "").split("?")[0] !== "/api/ws-echo") { socket.destroy(); return; }
    const key = req.headers["sec-websocket-key"];
    const accept = createHash("sha1").update(key + WS_MAGIC).digest("base64");
    socket.write("HTTP/1.1 101 Switching Protocols" + CRLF + "Upgrade: websocket" + CRLF + "Connection: Upgrade" + CRLF + "Sec-WebSocket-Accept: " + accept + CRLF + CRLF);
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) break;
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (masked) { if (buf.length < off + 4) break; off += 4; }
        if (buf.length < off + len) break;
        const payload = Buffer.from(buf.subarray(off, off + len));
        if (masked) {
          const mask = buf.subarray(off - 4, off);
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        }
        buf = buf.subarray(off + len);
        if (opcode === 8) { socket.write(Buffer.concat([Buffer.from([0x88, payload.length]), payload])); socket.end(); return; }
        if (opcode === 9) { socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload])); continue; }
        const first = opcode === 1 ? 0x81 : 0x82;
        let head;
        if (len < 126) head = Buffer.from([first, len]);
        else if (len < 65536) { head = Buffer.alloc(4); head[0] = first; head[1] = 126; head.writeUInt16BE(len, 2); }
        else { head = Buffer.alloc(10); head[0] = first; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
        socket.write(Buffer.concat([head, payload]));
      }
    });
    socket.on("error", () => {});
  });
}


export async function startTlsFixture(port) {
  const tmp = mkdtempSync(join(tmpdir(), "zl-ws-tls-"));
  const keyPath = join(tmp, "key.pem");
  const certPath = join(tmp, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-keyout", keyPath, "-out", certPath], { stdio: "ignore" });
  const server = createTlsServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, (req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end('<!doctype html><html><body><p id="zl-tls">tls-fixture</p></body></html>');
  });
  wsEchoUpgrade(server);
  await new Promise((r) => server.listen(port, "::", r));
  return {
    server,
    origin: "https://127.0.0.1:" + port,
    stop: () => {
      rmSync(tmp, { recursive: true, force: true });
      return new Promise((r) => server.close(() => r()));
    },
  };
}

export function startFixture(port) {
  
  const origin = "http://" + (port === PORT_B ? "localhost:" : "127.0.0.1:") + port;
  const hits = [];
  const sseStreams = [];
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    let body = "";
    
    const bufs = [];
    req.on("data", (c) => {
      body += c;
      bufs.push(c);
    });
    req.on("end", () => {
      if (path !== "/__hits") {
        hits.push({
          path,
          method: req.method,
          referer: req.headers.referer ?? null,
          body,
          initiatorHeader: req.headers["x-zl-i"] ?? null,
        });
      }
      if (path === "/dir/page.html") {
        send(res, "text/html; charset=utf-8", pageHtml(origin));
      } else if (path === "/dir/landing.html") {
        send(res, "text/html; charset=utf-8", `<!doctype html><p id="zl-landing">zl-landing</p>`);
      } else if (path === "/dir/fragment.html") {
        send(res, "text/html; charset=utf-8", `<!doctype html><html><head><title>fragment fixture</title></head><body>
          <a id="fragment-anchor" href="#anchor-target">anchor target</a>
          <div style="height:1200px"></div>
          <p id="initial-target">initial target</p>
          <p id="redirect-target">redirect target</p>
          <p id="meta-target">meta target</p>
          <p id="form-target">form target</p>
          <p id="anchor-target">anchor target</p>
          <p id="history-start">history start</p>
          <p id="history-target">history target</p>
        </body></html>`);
      } else if (path === "/dir/fragment-redirect") {
        res.writeHead(302, { location: origin + "/dir/fragment.html#redirect-target", "cache-control": "no-store" });
        res.end();
      } else if (path === "/dir/fragment-meta.html") {
        send(res, "text/html; charset=utf-8", `<!doctype html><html><head><meta http-equiv="refresh" content="0; url=/dir/fragment.html#meta-target"></head><body>fragment refresh</body></html>`);
      } else if (path === "/dir/fragment-form.html") {
        send(res, "text/html; charset=utf-8", `<!doctype html><html><body><p id="form-ready">form ready</p><form id="fragment-form" method="get" action="/dir/fragment.html#form-target"><button type="submit">submit fragment navigation</button></form></body></html>`);
      } else if (path === "/dir/initiator-page.html") {
        send(res, "text/html; charset=utf-8", `<!doctype html><html><body><p id="init-marker">initiator fixture</p><img id="initiator-img" src="/api/initiator-probe.png?kind=parser" alt="probe"></body></html>`);
      } else if (path === "/dir/initiator-worker.js") {
        send(res, "text/javascript", `fetch("/api/initiator-probe?kind=worker").then(r => r.text()).then(value => postMessage(value)).catch(e => postMessage("worker-error:" + e));`);
      } else if (path === "/dir/initiator-nav.html") {
        send(res, "text/html; charset=utf-8", `<!doctype html><html><body><p id="initiator-nav-marker">navigation initiator</p></body></html>`);
      } else if (path === "/dir/refresh.html") {
        
        send(res, "text/html; charset=utf-8", `<!doctype html><html><head><meta http-equiv="refresh" content="0; url=landing.html"></head><body>refreshing</body></html>`);
      } else if (path === "/dir/based.html") {
        
        send(res, "text/html; charset=utf-8", `<!doctype html><html><head><base href="/sub/"></head><body><p id="zl-based">based</p><img id="bi" src="logo.svg" alt="b"></body></html>`);
      } else if (path === "/sub/logo.svg") {
        send(res, "image/svg+xml", `<svg xmlns="http://www.w3.org/2000/svg" width="7" height="7"><rect width="7" height="7" fill="#333"/></svg>`);
      } else if (path === "/dir/inner.html") {
        send(res, "text/html; charset=utf-8", `<!doctype html><p id="zl-inner-marker">zl-inner</p>`);
      } else if (path === "/dir/style.css") {
        send(res, "text/css", `.zl-bg{background:url("img.png")}`);
      } else if (path === "/dir/img.png") {
        res.writeHead(200, { "content-type": "image/png", "content-length": PNG.length });
        res.end(PNG);
      } else if (path === "/dir/mod.js") {
        send(res, "text/javascript", `import { mapi } from "./mapi.js";\ndocument.documentElement.dataset.zlMod = mapi();\n`);
      } else if (path === "/dir/mapi.js") {
        send(res, "text/javascript", `export function mapi() { return "mod-ok"; }\n`);
      } else if (path === "/dir/worker.js") {
        send(res, "text/javascript", [
          `importScripts("wlib.js");`,
          `self.postMessage({ type: "wlib", value: WLIB_MARKER });`,
          `fetch("/api/data").then(r => r.json()).then(j => self.postMessage({ type: "api", value: j.zl }))`,
          `  .catch(e => self.postMessage({ type: "api", value: "err:" + e }));`,
          ``,
        ].join("\n"));
      } else if (path === "/dir/wlib.js") {
        send(res, "text/javascript", `var WLIB_MARKER = "wlib-ok";\n`);
      } else if (path === "/dir/shared.js") {
        send(res, "text/javascript", `self.onconnect = (e) => { const p = e.ports[0]; p.onmessage = () => {}; p.postMessage("shared-ok"); };\n`);
      } else if (path === "/dir/credential-config.html") {
        send(res, "text/html; charset=utf-8", `<!doctype html><html><head><title>credential config</title></head><body><p id="zl-config">config</p><script src="credential-config.js"></script></body></html>`);
      } else if (path === "/dir/credential-config.js") {
        /* #499: URL-shaped configuration is parsed, not fetched. */
        send(res, "text/javascript", [
          `const dsn = new URL("https://publickey@telemetry.invalid/42");`,
          `const other = new URL("wss://user:pass@settings.invalid/events");`,
          `self.__zlConfig = { dsn: dsn.username === "publickey" && dsn.hostname === "telemetry.invalid" && dsn.pathname === "/42", other: other.username === "user" && other.password === "pass" && other.hostname === "settings.invalid", fetched: "pending" };`,
          `fetch("${ORIGIN_B}/api/data").then(r => r.json()).then(j => { self.__zlConfig.fetched = j.zl; }).catch(() => { self.__zlConfig.fetched = "failed"; });`,
        ].join("\n"));
      } else if (path === "/dir/shared-identity.js") {
        
        send(res, "text/javascript", [
          `const sharedId = Date.now().toString(36) + "." + Math.random().toString(36);`,
          `let connectionCount = 0;`,
          `function namespaceId() { return new Promise((resolve, reject) => { const q = indexedDB.open("zl-sharedworker-namespace-547", 1); q.onupgradeneeded = () => q.result.createObjectStore("meta"); q.onerror = () => reject(q.error); q.onsuccess = () => { const db = q.result; const tx = db.transaction("meta", "readwrite"); const st = tx.objectStore("meta"); const g = st.get("id"); g.onerror = () => reject(g.error); g.onsuccess = () => { let value = g.result; if (typeof value !== "string") { value = sharedId; st.put(value, "id"); } resolve(value); db.close(); }; }; }); }`,
          `self.onconnect = (e) => { connectionCount++; const p = e.ports[0]; p.onmessage = async (m) => { if (m.data === "id") { p.postMessage({ id: sharedId }); return; } const d = m.data || {}; if (d.op === "context") { try { const ns = await namespaceId(); const r = await fetch("/api/worker-context?kind=sharedworker", { cache: "no-store" }); const cookie = await r.json(); p.postMessage({ nonce: d.nonce, value: { id: sharedId, connections: connectionCount, namespace: ns, cookie: cookie.cookie } }); } catch (err) { p.postMessage({ nonce: d.nonce, error: String(err) }); } } else if (d.op === "ping") { p.postMessage({ nonce: d.nonce, value: { id: sharedId, connections: connectionCount } }); } }; p.start(); };`,
        ].join("\n"));
      } else if (path === "/dir/pinned.html") {
        
        send(res, "text/html; charset=utf-8", `<!doctype html><html><head><title>zl pinned</title></head><body><p id="zl-pinned">zl-pinned-page</p><script src="pinned.js"></script></body></html>`);
      } else if (path === "/dir/pinned.js") {
        
        send(res, "text/javascript", [
          `var va=/^https?:\\/\\/[a-z0-9_.-]+(:[0-9]+)?\\/dir\\/[a-z-]+\\.html$/;`,
          `var u="http://127.0.0.1:7101/dir/anchor-pinned.html";`,
          `self.__zlPinned={hint:va.test(u)?"validated":"bad-hint"};`,
          `fetch("${ORIGIN_B}/api/data").then(function(r){return r.json()}).then(function(j){self.__zlPinnedFetch=j.zl}).catch(function(e){self.__zlPinnedFetch="err:"+e});`,
          `self.__zlPinnedPopup="unset";`,
          `var w=window.open("http://127.0.0.1:7101/dir/popup-pinned.html");`,
          `if(w){self.__zlPinnedPopup="opened"}else{self.__zlPinnedPopup="null"}`,
          `var a=document.createElement("a");a.id="pa";a.href=u;a.textContent="go";document.body.appendChild(a);`,
        ].join("\n"));
      } else if (path === "/dir/anchor-pinned.html") {
        send(res, "text/html; charset=utf-8", `<!doctype html><p id="zl-ap">anchor-target</p>`);
      } else if (path === "/dir/popup-pinned.html") {
        send(res, "text/html; charset=utf-8", `<!doctype html><p id="zl-pp">popup-target</p>`);
      } else if (path === "/api/data") {
        
        send(res, "application/json", `{"zl":"api"}`);
      } else if (path === "/api/worker-context") {
        send(res, "application/json", JSON.stringify({ cookie: req.headers.cookie ?? "" }), { "cache-control": "no-store" });
      } else if (path === "/api/initiator-probe.png") {
        res.writeHead(200, { "content-type": "image/png", "content-length": PNG.length, "cache-control": "no-store" });
        res.end(PNG);
      } else if (path === "/api/initiator-probe") {
        if ((req.headers.accept ?? "").toLowerCase().includes("text/event-stream")) {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
          res.end("data: eventsource-ok\n\n");
        } else if (req.method === "POST") {
          res.writeHead(204, { "cache-control": "no-store" });
          res.end();
        } else {
          send(res, "text/plain; charset=utf-8", "initiator-ok", { "cache-control": "no-store" });
        }
      } else if (path === "/api/echohash") {
        
        const bytes = Buffer.concat(bufs);
        res.writeHead(200, {
          "content-type": "application/json",
          "cache-control": "no-store",
          "access-control-allow-origin": "*",
        });
        res.end(JSON.stringify({
          zl: "echohash",
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes: bytes.length,
          method: req.method,
          contentType: req.headers["content-type"] ?? "",
          authorization: req.headers["authorization"] ?? "",
        }));
      } else if (path.startsWith("/api/redirbody/")) {
        
        const code = Number(path.slice("/api/redirbody/".length));
        if ([301, 302, 303, 307, 308].includes(code)) {
          const to = new URL(req.url ?? "/", origin).searchParams.get("to");
          res.writeHead(code, { location: (to ?? origin) + "/api/echohash" });
          res.end();
        } else {
          res.writeHead(400, { "content-type": "text/plain" });
          res.end("bad redirect code");
        }
      } else if (path.startsWith("/api/echo")) {
        
        send(res, "application/json", JSON.stringify({ zl: "echo", url: req.url }));
      } else if (path === "/data.json") {
        send(res, "application/json", `{"zl":"root"}`);
      } else if (path === "/sse") {
        /* Streamed, kept open (EventSource reconnects when it ends). */
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write("data: zl-sse-1\n\n");
        res.write("data: zl-sse-2\n\n");
        sseStreams.push(res);
      } else if (path === "/api/passthrough") {
        
        const range = req.headers.range;
        const inm = req.headers["if-none-match"];
        if (range) {
          const m = /^bytes=(\d+)-(\d+)$/.exec(range);
          const total = PT_BODY.length;
          if (m && Number(m[1]) <= Number(m[2]) && Number(m[1]) < total) {
            const end = Math.min(Number(m[2]), total - 1);
            const slice = PT_BODY.subarray(Number(m[1]), end + 1);
            res.writeHead(206, {
              "content-type": "text/plain",
              "content-range": `bytes ${m[1]}-${end}/${total}`,
              "content-length": slice.length,
              "x-zl-fx": "passthrough",
            });
            res.end(slice);
          } else {
            res.writeHead(416, { "content-range": `bytes */${total}` });
            res.end();
          }
        } else if (inm === PT_ETAG) {
          res.writeHead(304, { etag: PT_ETAG });
          res.end();
        } else {
          send(
            res,
            "application/json",
            JSON.stringify({
              zl: "pt",
              url: req.url,
              method: req.method,
              ct: req.headers["content-type"] ?? null,
              origin: req.headers.origin ?? null,
              cookie: req.headers.cookie ?? null,
              body,
            }),
            { "x-zl-fx": "passthrough", etag: PT_ETAG },
          );
        }
      } else if (path === "/api/stream") {
        
        res.writeHead(200, { "content-type": "text/plain", "x-zl-fx": "passthrough" });
        let i = 0;
        const tick = () => {
          i++;
          if (i > 3) {
            res.end();
            return;
          }
          res.write(`zl-stream-${i}`);
          setTimeout(tick, 60);
        };
        tick();
      } else if (path === "/beacon") {
        res.writeHead(204);
        res.end();
      } else if (path === "/redir") {
        res.writeHead(302, { location: `${origin}/dir/landing.html` });
        res.end();
      } else if (path === "/setcookie") {
        send(res, "text/plain", "cookie-set", { "set-cookie": "fx=1; Path=/" });
      } else if (path === "/setcookie2") {
        
        send(res, "text/plain", "cookie-set", { "set-cookie": "fx2=1; Path=/" });
      } else if (path === "/setcookie3") {
        
        send(res, "text/plain", "cookie-set", { "set-cookie": "fxs=1; Path=/" });
      } else if (path === "/setcookie4") {
        
        send(res, "text/plain", "cookie-set", { "set-cookie": "fxh=1; Path=/; HttpOnly" });
      } else if (path === "/setsamesite") {
        
        const c = (req.url ?? "").split("?")[1]?.split("=")[1];
        const ck = c === "strict" ? "ssStrict=1; Path=/; SameSite=Strict"
          : c === "lax" ? "ssLax=1; Path=/; SameSite=Lax"
          : c === "none" ? "ssNone=1; Path=/; SameSite=None; Secure"
          : null;
        if (!ck) { res.writeHead(400).end(); return; }
        send(res, "text/plain", "cookie-set", { "set-cookie": ck });
      } else if (path === "/zl-echocookie") {
        /* #534: the exact Cookie header the request carried. */
        send(res, "application/json", JSON.stringify({ cookie: req.headers.cookie ?? "" }),
          { "cache-control": "no-store" });
      } else if (path === "/nav-cookie.html") {
        
        send(res, "text/html; charset=utf-8",
          `<!doctype html><p id="zl-nav-cookie">${(req.headers.cookie ?? "").replace(/</g, "&lt;")}</p>`);
      } else if (path === "/sw-probe.js") {
        send(res, "text/javascript", "self.addEventListener('install', () => {});\n");
      } else if (path === "/api/methods") {
        
        if (req.method === "OPTIONS") {
          res.writeHead(204, {
            "access-control-allow-origin": req.headers.origin ?? "*",
            "access-control-allow-methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
            "access-control-allow-headers": "content-type, x-zl-probe, authorization",
            "access-control-max-age": "600",
          });
          res.end();
        } else {
          
          const extra = { "cache-control": "no-store" };
          if (req.headers.origin) {
            extra["access-control-allow-origin"] = req.headers.origin;
            extra.vary = "Origin";
          }
          send(res, "application/json", JSON.stringify({
            zl: "methods",
            method: req.method,
            url: req.url,
            ct: req.headers["content-type"] ?? null,
            xzl: req.headers["x-zl-probe"] ?? null,
            auth: req.headers.authorization ?? null,
            cookie: req.headers.cookie ?? null,
            body,
          }), extra);
        }
      } else if (path === "/api/upload") {
        
        send(res, "application/json", JSON.stringify({ zl: "upload", ct: req.headers["content-type"] ?? null, body }), { "cache-control": "no-store" });
      } else if (path === "/api/gzip") {
        
        const gz = gzipSync(Buffer.from("zl-gzip-body-0123456789", "utf8"));
        res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip", "content-length": gz.length });
        res.end(gz);
      } else if (path === "/api/bigbody") {
        
        const line = "zl-big-0123456789abcdef\r\n";
        const block = Buffer.from(line.repeat(4096)); /* 96 KiB */
        res.writeHead(200, { "content-type": "text/plain", "x-zl-fx": "big" });
        let i = 0;
        const tick = () => {
          i++;
          if (i > 11) {
            res.end();
            return;
          }
          res.write(block);
          setTimeout(tick, 40);
        };
        tick();
      } else if (path === "/dir/bigdoc.html") {
        
        const chunks = bigdocChunks ?? buildBigdoc();
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        let i = 0;
        const tick = () => {
          res.write(chunks[i]);
          i++;
          if (i >= chunks.length) {
            res.end();
            return;
          }
          setTimeout(tick, 150);
        };
        tick();
      } else if (path === "/api/slow") {
        
        setTimeout(() => send(res, "text/plain", "zl-slow-ok"), 700);
      } else if (path === "/api/teapot") {
        res.writeHead(418, { "content-type": "text/plain", "content-length": 6 });
        res.end("teapot");
      } else if (path === "/api/fail") {
        res.writeHead(500, { "content-type": "text/plain", "content-length": 11 });
        res.end("server-boom");
      } else if (path.startsWith("/api/redir")) {
        
        const code = Number(path.slice("/api/redir".length));
        if ([301, 302, 303, 307, 308].includes(code)) {
          res.writeHead(code, { location: `${origin}/api/methods` });
          res.end();
        } else {
          res.writeHead(404, { "content-type": "text/plain", "content-length": 4 });
          res.end("nope");
        }
      } else if (path.startsWith("/api/chain/")) {
        
        const n = Number(path.slice("/api/chain/".length));
        if (Number.isInteger(n) && n >= 0) {
          res.writeHead(302, { location: n === 0 ? `${origin}/api/methods` : `${origin}/api/chain/${n - 1}` });
          res.end();
        } else {
          res.writeHead(404, { "content-type": "text/plain", "content-length": 4 });
          res.end("nope");
        }
      } else if (path === "/api/cookiestart") {
        
        send(res, "text/plain", "cookie-set", { "cache-control": "no-store", "set-cookie": "zlt=1; Path=/" });
      } else if (path === "/api/cookiedel") {
        send(res, "text/plain", "cookie-del", { "cache-control": "no-store", "set-cookie": "zlt=; Path=/; Max-Age=0" });
      } else if (path === "/api/cookiesecure") {
        
        send(res, "text/plain", "cookie-secure", { "cache-control": "no-store", "set-cookie": "zls=1; Path=/; Secure; SameSite=Strict" });
      } else if (path === "/dir/unicode/%C3%A5.png") {
        res.writeHead(200, { "content-type": "image/png", "content-length": PNG.length });
        res.end(PNG);
      } else if (path === "/dir/torture.html") {
        
        send(res, "text/html; charset=utf-8", `<!doctype html><html><head><title>zl torture</title>
<link rel="stylesheet" href="torture.css">
<style>.tl-inl{background:url("img.png")}</style>
</head><body>
<p id="zl-marker">zl-torture-page</p>
<div id="tl-inl" class="tl-inl">inl</div>
<div id="tl-ext" class="tl-ext">ext</div>
<div id="tl-imp" class="tl-imp">imp</div>
<img id="crlf"${"\r\n"} src="img.png" alt="c">
<img id="unq" src=img.png alt="u">
<img id="spaced"    src   =   "img.png" alt="s">
<img id="uni" src="unicode/å.png" alt="n">
<img id="ss" srcset="img.png 1x, img.png 2x" alt="x">
<iframe id="fru" src="inner.html"></iframe>
<a id="relimg" href="./img.png">m</a>
<script>
var im2 = new Image(); im2.id = "tlit"; im2.src = "/dir/img.png"; document.body.appendChild(im2);
var pre = "/dir/"; var im3 = new Image(); im3.id = "concat"; im3.src = pre + "img.png"; document.body.appendChild(im3);
</script>
</body></html>`);
      } else if (path === "/dir/torture.css") {
        send(res, "text/css", `@import url("timport.css");
@font-face { font-family: zlt; src: url("zlfont.woff2") format("woff2"); }
.tl-ext {
  background: url(
    "img.png"
  );
}
`);
      } else if (path === "/dir/timport.css") {
        send(res, "text/css", `.tl-imp{background:url("img.png")}`);
      } else if (path === "/dir/zlfont.woff2") {
        const woff = Buffer.from("wOFFzl-torture-font-bytes", "utf8");
        res.writeHead(200, { "content-type": "font/woff2", "content-length": woff.length });
        res.end(woff);
      } else if (path === "/spa/home" || path.startsWith("/spa/")) {
        
        send(res, "text/html; charset=utf-8", `<!doctype html><html><head><title>zl spa</title></head><body>
<p id="zl-spa-marker">zl-spa-page</p>
<p id="zl-spa-route"></p>
<button id="zl-spa-go">go</button>
<script>
window.__zlSpaN = (window.__zlSpaN || 0) + 1;
function zlSpaRender() {
  document.getElementById("zl-spa-route").textContent =
    location.pathname + location.search;
}
window.addEventListener("popstate", zlSpaRender);
zlSpaRender();
document.getElementById("zl-spa-go").addEventListener("click", function () {
  history.pushState({}, "", "/spa/about?q=1");
  zlSpaRender();
});
</script>
</body></html>`);
      } else if (path === "/__hits") {
        send(res, "application/json", JSON.stringify(hits));
      } else {
        res.writeHead(404, { "content-type": "text/plain", "content-length": 4 });
        res.end("nope");
      }
    });
  });
  wsEchoUpgrade(server);
  return new Promise((resolve) => {
    
  server.listen(port, "::", () => {
      resolve({
        server,
        origin,
        stop: () => {
          for (const r of sseStreams) r.destroy();
          server.close();
        },
      });
    });
  });
}
