

export type ErrorCategory =
  | "dns"
  | "tls"
  | "timeout"
  | "blocked"
  | "stream"
  | "internal"
  | "route";


export function classifyFailure(reason: string): ErrorCategory {
  const r = reason.toLowerCase();
  if (/dns|getaddrinfo|enotfound|hostnotfound|name or service|resolve/.test(r)) {
    return "dns";
  }
  if (/tls|ssl|certificate|cert|x509|handshake/.test(r)) {
    return "tls";
  }
  if (/timeout|timed out|etimedout|econntimedout/.test(r)) {
    return "timeout";
  }
  if (/blocked|forbidden|403|policy|denied|rejected/.test(r)) {
    return "blocked";
  }
  
  if (/failed to fetch|network ?error|load failed|abort/.test(r)) {
    return "stream";
  }
  
  if (/typeerror|referenceerror|rangeerror|evalerror|internalerror|urierror|syntaxerror/.test(r)) {
    return "internal";
  }
  return "stream";
}


const CATEGORY_TEXT: Record<ErrorCategory, string> = {
  dns: "The site could not be found (DNS).",
  tls: "The secure connection failed (TLS).",
  timeout: "The site took too long to answer.",
  blocked: "The request was blocked by policy.",
  stream: "The connection was interrupted mid-response.",
  route: "The engine route for this page is malformed.",
  internal: "The engine hit an internal failure (a Zeolite bug).",
};


const LOGO = String.raw` _____              ___ __     
/__  /  ___  ____  / (_) /____ 
  / /  / _ \/ __ \/ / / __/ _ \
 / /__/  __/ /_/ / / / /_/  __/
/____/\___/\____/_/_/\__/\___/ `;


function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === "\"" ? "&quot;" : "&#39;",
  );
}


function redactUrls(s: string): string {
  return s.replace(/https?:\/\/[^\s"'<>\\]+/g, "[redacted url]");
}


function cap(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 3) + "...";
}

export interface ErrorPageInput {
  
  route: string;
  category: ErrorCategory;
  engineVersion: string;
  /** Short human-readable cause. URL-redacted before display (#32). */
  reason?: string;
  
  traceId?: string;
  /** HTTP status the engine answered this navigation with. */
  status?: number;
  
  attribution?: "engine" | "upstream";
  
  httpProceed?: string;
}


export function errorPage(input: ErrorPageInput): string {
  const reason = input.reason ? cap(redactUrls(input.reason), 300) : "";
  const meta = JSON.stringify({
    category: input.category,
    version: input.engineVersion,
    route: input.route,
    ...(reason ? { reason } : {}),
    ...(input.traceId ? { traceId: input.traceId } : {}),
    ...(typeof input.status === "number" ? { status: input.status } : {}),
    ...(input.attribution ? { attribution: input.attribution } : {}),
  });
  const row = (k: string, v: string): string =>
    `
<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`;
  let rows = "";
  if (reason) rows += row("Reason", reason);
  rows += row("Category", input.category);
  if (typeof input.status === "number") rows += row("Status", String(input.status));
  if (input.traceId) rows += row("Trace ID", input.traceId);
  rows += row("Engine", "zeolite " + input.engineVersion);
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="zl-error" content="${esc(meta)}">
<title>Could not load this page</title>
<style>
:root { color-scheme: light dark; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center;
  font: 15px/1.6 system-ui, sans-serif; background: #fff; color: #1c1c1e; }
main { max-width: 32em; padding: 1.5em; text-align: center; }
pre { display: inline-block; text-align: left; max-width: 100%;
  font: 13px/1.15 ui-monospace, Menlo, Consolas, monospace;
  color: #6b6b70; margin: 0 0 1.5em; overflow-x: auto; }
h1 { font-size: 1.0625rem; font-weight: 600; margin: 0 0 .4em; }
p { margin: 0 0 1.5em; color: #6b6b70; }
p.zlbug { color: #b3261e; }
dl { font: .8125rem/1.8 ui-monospace, Menlo, Consolas, monospace;
  color: #6b6b70; margin: 0 0 1.75em; }
dl > div { display: flex; gap: 1.25em; text-align: left; }
dt { margin: 0; flex: none; }
dd { margin: 0; overflow-wrap: anywhere; }
button { font: inherit; padding: .45em 1.6em; background: none;
  color: inherit; border: 1px solid currentColor; border-radius: 6px;
  cursor: pointer; }
button:focus-visible { outline: 1px solid currentColor; outline-offset: 2px; }
@media (prefers-color-scheme: dark) {
  body { background: #0f0f10; color: #e8e8ea; }
  pre, p, dl { color: #9b9ba0; }
  p.zlbug { color: #ff8a80; }
}
</style>
</head>
<body>
<main>
<pre>${esc(LOGO)}</pre>
<h1>Could not load this page</h1>
<p>${esc(CATEGORY_TEXT[input.category])}</p>
<p class="zlbug">This page is not a real website response. You are not supposed to see it as a standalone page; if it opened like that, it is a bug - please report it: github.com/lobsterbs/Zeolite/issues (include the Trace ID).</p>
${input.attribution === "engine" ? `<p class="zlbug">This is a Zeolite engine bug, not a problem with the site.</p>` : ""}
<dl>${rows}
</dl>
<form method="get" action="${esc(input.route)}"><button type="submit">Try again</button></form>
${input.httpProceed ? `<form method="get" action="${esc(input.httpProceed)}" style="margin-top:.75em"><button type="submit">Proceed over HTTP (this site, this session)</button></form>` : ""}
</main>
</body>
</html>
`;
}
