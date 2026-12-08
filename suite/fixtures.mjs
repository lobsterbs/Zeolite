

import { createServer } from "node:http";

export function fixtureContent(origin) {
  const HTML = `<!doctype html>
<html><head><title>fixture</title>
<link rel="stylesheet" href="${origin}/style.css">
<script src="${origin}/app.js"></script></head>
<body>
<a href="${origin}/page2">page two</a>
<img src="${origin}/logo.png">
<iframe src="${origin}/frame.html"></iframe>
<a href="blob:${origin}/uuid">opaque blob</a>
<a href="data:text/plain,hello">opaque data</a>
</body></html>`;
  const CSS = `body{background:url(${origin}/bg.png)}.c{background:url("${origin}/x.png")}`;
  const JS = `window.__FIXTURE__="stable-marker-7f3a";/* ${origin}/page2 */`;
  return { HTML, CSS, JS };
}

export const MEDIA = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09]);

export function startFixtureServer() {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const origin = `http://127.0.0.1:${server.address().port}`;
      const { HTML, CSS, JS } = fixtureContent(origin);
      const path = (req.url ?? "/").split("?")[0];
      if (path === "/page.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(HTML) });
        res.end(HTML);
      } else if (path === "/page2") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength("<!doctype html><title>page two</title><p>page-two-marker</p>") });
        res.end("<!doctype html><title>page two</title><p>page-two-marker</p>");
      } else if (path === "/frame.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength("<!doctype html><p>frame-marker</p>") });
        res.end("<!doctype html><p>frame-marker</p>");
      } else if (path === "/style.css") {
        res.writeHead(200, { "content-type": "text/css", "content-length": Buffer.byteLength(CSS) });
        res.end(CSS);
      } else if (path === "/app.js") {
        res.writeHead(200, { "content-type": "text/javascript", "content-length": Buffer.byteLength(JS) });
        res.end(JS);
      } else if (path === "/logo.png" || path === "/bg.png" || path === "/x.png") {
        res.writeHead(200, { "content-type": "image/png", "content-length": MEDIA.length });
        res.end(MEDIA);
      } else if (path === "/media.bin") {
        res.writeHead(200, { "content-type": "video/mp4", "content-length": MEDIA.length });
        res.end(MEDIA);
      } else if (path === "/redirect301") {
        res.writeHead(301, { location: `${origin}/page2` });
        res.end();
      } else if (path === "/redirect302") {
        res.writeHead(302, { location: `${origin}/style.css` });
        res.end();
      } else if (path === "/redirect307") {
        res.writeHead(307, { location: `${origin}/app.js` });
        res.end();
      } else if (path === "/download") {
        res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="fixture.bin"', "content-length": MEDIA.length });
        res.end(MEDIA);
      } else if (path === "/echo") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          res.writeHead(200, { "content-type": "text/plain", "content-length": Buffer.byteLength("echo:" + body) });
          res.end("echo:" + body);
        });
      } else if (path === "/setcookie") {
        res.writeHead(200, { "content-type": "text/plain", "set-cookie": "fx=1; Path=/", "content-length": Buffer.byteLength("cookie-set") });
        res.end("cookie-set");
      } else if (path === "/missing") {
        res.writeHead(404, { "content-type": "text/plain", "content-length": Buffer.byteLength("not-found-marker") });
        res.end("not-found-marker");
      } else if (path === "/boom") {
        res.writeHead(500, { "content-type": "text/plain", "content-length": Buffer.byteLength("server-error-marker") });
        res.end("server-error-marker");
      } else {
        res.writeHead(404, { "content-type": "text/plain", "content-length": Buffer.byteLength("nope") });
        res.end("nope");
      }
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port, origin: `http://127.0.0.1:${server.address().port}` });
    });
  });
}
