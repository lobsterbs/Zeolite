interface NetDetail {
  internalUrl: string;
  ttfb: number;
  initiator?: string;
  initiatorType?: string;
  reqHeaders?: Record<string, string>;
  wireHeaders?: Record<string, string>;
  requestBody?: string;
  respBody?: string;
  stages?: Record<string, number>;
  respHeaders?: Record<string, string>;
  cookies?: string[];
}

interface NetEntry {
  seq: number;
  ts: number;
  traceId?: string;
  clientId?: string;
  method: string;
  path: string;
  dest: string;
  status: number;
  ms: number;
  bytes: number;
  verdict?: string;
  err?: string;
  transport?: string;
  fallbackReason?: string;
  finalDest?: string;
  detail?: NetDetail;
}

interface DiagEvent {
  seq: number;
  ts: number;
  category: string;
  severity: string;
  message: string;
  stage?: string;
  url?: string;
}

interface TraceEntry {
  seq: number;
  ts: number;
  subsystem: string;
  rule?: string;
  original: string;
  result: string;
  resource?: string;
  traceId?: string;
}

addEventListener("error", (ev) => {
  const p = document.getElementById("paused");
  if (p) p.textContent = "inspector error: " + (ev.message || "unknown");
});

const rows = document.getElementById("rows")!;
const paused = document.getElementById("paused")!;
const statsEl = document.getElementById("stats")!;
const detailEl = document.getElementById("detail")!;
const requestKdlExport = document.getElementById("requestKdlExport") as HTMLButtonElement;
const requestKdlStatus = document.getElementById("requestKdlStatus")!;
const traceRows = document.getElementById("traceRows")!;
const traceToggle = document.getElementById("traceToggle") as HTMLInputElement;
const transportSelect = document.getElementById("transportSelect") as HTMLSelectElement;
const diagRows = document.getElementById("diagRows")!;

let entries: NetEntry[] = [];
let lastSeq = 0;
let lastGeneration = -1;
let sortKey: keyof NetEntry = "seq";
let sortDesc = false;
let diagLast = 0;
let diagEvents: DiagEvent[] = [];
let traceLast = 0;
let traceEntries: TraceEntry[] = [];

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour12: false });
}

function fmtBytes(n: number): string {
  if (n < 0) return "-";
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KiB";
  return (n / 1024 / 1024).toFixed(1) + " MiB";
}

let selectedRequest: NetEntry | null = null;

function showDetail(e: NetEntry): void {
  selectedRequest = e;
  requestKdlExport.disabled = !e.clientId || !e.traceId;
  requestKdlStatus.textContent = requestKdlExport.disabled
    ? "No verified request trace is available for this row." : "";
  const d = e.detail;
  const lines: string[] = [
    "target: " + e.dest,
    "internal: " + (d?.internalUrl ?? e.path),
  ];
  if (e.finalDest) lines.push("final destination: " + e.finalDest);
  lines.push(e.method + " -> " + e.status + "  ttfb " + (d?.ttfb ?? e.ms) + " ms, total " + e.ms + " ms");
  if (d?.initiator) lines.push("initiator: " + d.initiator);
  if (d?.initiatorType) lines.push("initiator type: " + d.initiatorType);
  lines.push("transport: " + (e.transport ?? "") + (e.fallbackReason ? " (" + e.fallbackReason + ")" : ""));
  if (e.verdict) lines.push("verdict: " + e.verdict);
  if (e.err) lines.push("error: " + e.err);
  if (d?.cookies?.length) lines.push("set-cookie: " + d.cookies.join(", "));
  if (d?.reqHeaders) {
    lines.push("page headers (incoming):");
    for (const [k, v] of Object.entries(d.reqHeaders)) lines.push("  " + k + ": " + v);
  }
  if (d?.wireHeaders) {
    lines.push("wire headers (upstream, post-surgery):");
    for (const [k, v] of Object.entries(d.wireHeaders)) lines.push("  " + k + ": " + v);
  }
  if (d?.requestBody !== undefined) {
    lines.push(rawBodiesOn
      ? "request body (first 16KB, upstream, NOT sanitized):"
      : "request body (first 16KB, upstream, redacted):");
    lines.push(d.requestBody);
  }
  if (d?.respBody !== undefined) {
    lines.push(rawBodiesOn
      ? "response body (first 64KB, upstream, NOT sanitized):"
      : "response body (first 64KB, upstream, redacted):");
    lines.push(d.respBody);
  }
  if (d?.stages && typeof d.stages.pre === "number")
    lines.push("stages: engine pre-dispatch " + d.stages.pre + " ms, upstream to first byte " +
      (Math.max(0, (d.ttfb ?? e.ms) - d.stages.pre)) + " ms, total " + e.ms + " ms");
  if (d?.respHeaders) {
    lines.push("response headers:");
    for (const [k, v] of Object.entries(d.respHeaders)) lines.push("  " + k + ": " + v);
  }
  detailEl.textContent = lines.join("\n");
}

function render(): void {

  const sorted = [...entries].sort((a, b) => {
    const av = a[sortKey];
    const bv = b[sortKey];
    const cmp = typeof av === "number" && typeof bv === "number"
      ? av - bv
      : String(av).localeCompare(String(bv));
    return sortDesc ? -cmp : cmp;
  });
  rows.replaceChildren(
    ...sorted.map((e) => {
      const tr = document.createElement("tr");
      tr.className = "net";
      tr.tabIndex = 0;
      tr.addEventListener("click", () => showDetail(e));
      tr.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          showDetail(e);
        }
      });
      const cells = [
        fmtTime(e.ts),
        e.method,
        e.dest,
        String(e.status),
        String(e.ms),
        fmtBytes(e.bytes ?? -1),
        e.verdict ?? "",
        e.transport ?? "",
      ];
      cells.forEach((c, i) => {
        const td = document.createElement("td");
        td.textContent = c;
        if (i === 2 && e.err) {
          td.className = "err";
          td.title = e.err;
          td.textContent = e.dest + " (error)";
        } else if (i === 2 && e.finalDest) {
          td.title = "final destination: " + e.finalDest;
        } else if (i === 7 && e.transport === "RewriteFallback") {
          td.className = "fb";
          if (e.fallbackReason) td.title = e.fallbackReason;
        } else if (i === 3 && e.status >= 200) {
          td.className = `status-${Math.floor(e.status / 100)}`;
        }
        tr.appendChild(td);
      });
      return tr;
    }),
  );
}

function renderTrace(): void {
  traceRows.replaceChildren(
    ...[...traceEntries].reverse().map((t) => {
      const tr = document.createElement("tr");
      for (const c of [fmtTime(t.ts), t.subsystem, t.rule ?? "", t.original, t.result, t.resource ?? ""]) {
        const td = document.createElement("td");
        td.textContent = c;
        if (c.length > 120) td.title = c;
        tr.appendChild(td);
      }
      return tr;
    }),
  );
}

function renderDiag(): void {
  diagRows.replaceChildren(
    ...[...diagEvents].reverse().map((d) => {
      const tr = document.createElement("tr");
      const td = (text: string, cls?: string) => {
        const el = document.createElement("td");
        el.textContent = text;
        if (cls) el.className = cls;
        if (text.length > 160) el.title = text;
        tr.appendChild(el);
      };
      td(fmtTime(d.ts));
      td(d.severity, d.severity === "error" || d.severity === "critical" ? "diag-" + d.severity : d.severity === "warning" ? "diag-warning" : undefined);
      td(d.category);
      td(d.stage ?? "");
      td(d.message);
      td(d.url ?? "");
      return tr;
    }),
  );
}

// Column header sorting.
document.querySelectorAll("th[data-sort]").forEach((th) => {
  const thEl = th as HTMLElement;
  thEl.tabIndex = 0;
  const apply = () => {
    const key = (th as HTMLElement).dataset.sort as keyof NetEntry;
    if (key === sortKey) sortDesc = !sortDesc;
    else {
      sortKey = key;
      sortDesc = false;
    }
    render();
  };
  thEl.addEventListener("click", apply);
  thEl.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      apply();
    }
  });
});

traceToggle.addEventListener("change", () => {
  const ctl = navigator.serviceWorker?.controller;
  if (!ctl) return;
  const ch = new MessageChannel();
  ch.port1.onmessage = () => undefined;
  ctl.postMessage({ type: "zl:tracing", enabled: traceToggle.checked }, [ch.port2]);
});

// Transport engine toggle: switch the TLS/HTTP engine. Takes

// client keeps its engine until the service worker restarts.
transportSelect.addEventListener("change", () => {
  post({ type: "zl:transport", engine: transportSelect.value }, () => undefined);
});

function post(msg: unknown, onReply: (data: any) => void): boolean {
  const ctl = navigator.serviceWorker?.controller;
  if (!ctl) return false;
  const ch = new MessageChannel();
  ch.port1.onmessage = (ev) => onReply(ev.data);
  ctl.postMessage(msg, [ch.port2]);
  return true;
}

const ctlEl = <T extends HTMLElement>(id: string): T => {
  const found = document.getElementById(id);
  if (found) return found as T;
  const stub = document.createElement("div");
  stub.id = id;
  stub.hidden = true;
  (document.body ?? document.documentElement).appendChild(stub);
  return stub as unknown as T;
};
const rawToggle = ctlEl<HTMLInputElement>("rawBodiesToggle");
const rawStatus = ctlEl<HTMLElement>("rawBodiesStatus");
const rawWarn = ctlEl<HTMLElement>("rawBodiesWarn");
const rawGate = ctlEl<HTMLElement>("rawGate");
const rawAckBtn = ctlEl<HTMLButtonElement>("rawAckBtn");
const RAW_ACK = "I understand that nothing in the netlog is sanitized";
const RAW_WAIT_MS = 5000;
let rawBodiesOn = false;
let rawArmAt = 0;
let rawCountdown: number | null = null;

function rawRender(): void {
  rawWarn.hidden = !rawBodiesOn;
  if (document.activeElement !== rawToggle) rawToggle.checked = rawBodiesOn;
  rawStatus.textContent = rawBodiesOn
    ? "ON: nothing is sanitized in the netlog or exports"
    : rawCountdown === null ? "off" : "arming: forced wait running";
}

function rawRunCountdown(): void {
  if (rawCountdown !== null) clearInterval(rawCountdown);
  rawGate.hidden = false;
  rawAckBtn.disabled = true;
  rawCountdown = window.setInterval(() => {
    const left = Math.max(0, RAW_WAIT_MS - (Date.now() - rawArmAt));
    if (left <= 0) {
      if (rawCountdown !== null) clearInterval(rawCountdown);
      rawCountdown = null;
      rawAckBtn.disabled = false;
      rawAckBtn.textContent = RAW_ACK;
    } else {
      rawAckBtn.textContent = RAW_ACK + " (wait " + Math.ceil(left / 1000) + "s)";
    }
    rawRender();
  }, 100);
}

rawToggle.addEventListener("change", () => {
  if (!rawToggle.checked) {
    if (rawCountdown !== null) { clearInterval(rawCountdown); rawCountdown = null; }
    rawGate.hidden = true;
    post({ type: "zl:config", netlogRaw: false }, (data) => {
      if (data?.ok === false) rawStatus.textContent = "refused: " + (data.error ?? "unknown");
      else { rawBodiesOn = false; rawRender(); }
    });
    return;
  }
  post({ type: "zl:config", netlogRawArm: true }, (data) => {
    if (data?.ok === false) {
      rawToggle.checked = false;
      rawStatus.textContent = "refused: " + (data.error ?? "unknown");
      return;
    }
    rawArmAt = Date.now();
    rawRunCountdown();
  });
});

rawAckBtn.addEventListener("click", () => {
  rawAckBtn.disabled = true;
  post({ type: "zl:config", netlogRaw: true, netlogRawAck: RAW_ACK }, (data) => {
    if (data?.ok) {
      rawBodiesOn = true;
      if (rawCountdown !== null) { clearInterval(rawCountdown); rawCountdown = null; }
      rawGate.hidden = true;
      rawRender();
      return;
    }
    const rem = Number((data?.netlogRaw as { remainingMs?: unknown } | undefined)?.remainingMs ?? 0);
    if (rem > 0) {
      rawArmAt = Date.now() - (RAW_WAIT_MS - rem);
      rawRunCountdown();
    } else {
      rawToggle.checked = false;
      rawStatus.textContent = "refused: " + (data?.error ?? "unknown");
    }
  });
});

rawRender();

let lastRegAttempt = 0;
function ensureController(): void {
  const sw = navigator.serviceWorker;
  if (!sw) return;
  const now = Date.now();
  if (now - lastRegAttempt < 10000) return;
  lastRegAttempt = now;
  sw.register(new URL("sw.js", location.href).href, { scope: "/", type: "module" })
    .catch(() => undefined);
}

function tick(): void {
  if (!navigator.serviceWorker?.controller) {
    paused.textContent = "waiting for the service worker... (open a proxied page first)";
    ensureController();
    return;
  }
  paused.textContent = "";
  post({ type: "zl:getNetLog", since: lastSeq }, (data) => {

    if (data && (data as { ok?: boolean }).ok === false) {
      paused.textContent = "inspector poll refused by the worker: " +
        ((data as { error?: string }).error ?? "unknown");
      return;
    }
    const { entries: fresh, lastSeq: seq, generation, stats } = (data ?? { entries: [] }) as {
      entries: NetEntry[];
      lastSeq: number;
      generation?: number;
      stats?: { native: number; fallback: number };
    };

    statsEl.textContent = stats
      ? "native " +
        stats.native +
        " / fallback " +
        stats.fallback +
        " (since restart " +
        new Date(generation ?? 0).toLocaleTimeString() +
        ")"
      : "";
    if (generation !== lastGeneration) {
      lastGeneration = generation ?? 0;
      lastSeq = 0;
      entries = [];
      selectedRequest = null;
      requestKdlExport.disabled = true;
      requestKdlStatus.textContent = "Worker restarted; select a request again.";
      diagLast = 0;
      diagEvents = [];
      traceLast = 0;
      traceEntries = [];

      domClient = null;
      domTreeEl.replaceChildren();
      domConsoleEl.textContent = "";
      domStylesEl.textContent = "no node selected";
      domReset("worker restarted; select a request and authorize again");
      render();
      return;
    }
    if (fresh.length) {
      entries = [...entries, ...fresh].slice(-500);
      render();
    }
    lastSeq = seq ?? lastSeq;
  });
  post({ type: "zl:getDiag", since: diagLast }, (data) => {

    (window as unknown as { __zlLoopLag?: unknown }).__zlLoopLag = (data as { loopLag?: unknown }).loopLag ?? null;
    const d = (data ?? {}) as { events?: DiagEvent[]; lastSeq?: number };
    if (d.events?.length) {
      diagEvents = [...diagEvents, ...d.events].slice(-300);
      renderDiag();
    }
    diagLast = d.lastSeq ?? diagLast;
  });
  post({ type: "zl:getTracing", since: traceLast }, (data) => {
    const d = (data ?? {}) as { entries?: TraceEntry[]; lastSeq?: number; enabled?: boolean };
    if (d.enabled !== undefined && document.activeElement !== traceToggle) traceToggle.checked = d.enabled;
    if (d.entries?.length) {
      traceEntries = [...traceEntries, ...d.entries].slice(-300);
      renderTrace();
    }
    traceLast = d.lastSeq ?? traceLast;
  });
  post({ type: "zl:transport" }, (data) => {
    const d = (data ?? {}) as { engine?: string };
    if (d.engine && document.activeElement !== transportSelect) transportSelect.value = d.engine;
  });
  post({ type: "zl:ping" }, (data) => {
    const nr = (data ?? {}) as { netlogRaw?: { armed?: boolean } };
    if (nr.netlogRaw && typeof nr.netlogRaw.armed === "boolean") {
      rawBodiesOn = nr.netlogRaw.armed;
      rawRender();
    }
  });
}

requestKdlExport.addEventListener("click", () => {
  const request = selectedRequest;
  const ctl = navigator.serviceWorker?.controller;
  if (!request?.traceId || !request.clientId || !ctl) {
    requestKdlStatus.textContent = "Unavailable: select a live request with a verified trace.";
    return;
  }
  requestKdlStatus.textContent = "Collecting request evidence...";
  requestKdlExport.disabled = true;
  const ch = new MessageChannel();
  let settled = false;
  const finish = () => {
    if (settled) return false;
    settled = true;
    clearTimeout(deadline);
    ch.port1.onmessage = null;
    ch.port1.close();
    ch.port2.close();
    requestKdlExport.disabled = false;
    return true;
  };
  const deadline = setTimeout(() => {
    if (finish()) requestKdlStatus.textContent = "Export unavailable: worker did not answer.";
  }, 5000);
  ch.port1.onmessage = ev => {
    if (!finish()) return;
    const data = ev.data as {ok?: boolean; status?: string; kdl?: string};
    if (!data?.ok || typeof data.kdl !== "string" || data.kdl.length > 40000) {
      requestKdlStatus.textContent = "Export unavailable: trace identity expired or report unsupported.";
      return;
    }
    const url = URL.createObjectURL(new Blob([data.kdl], { type: "text/plain;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "zeolite-request.kdl";
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    requestKdlStatus.textContent = "KDL report exported for selected request.";
  };
  try {
    ctl.postMessage({
      type: "zl:exportDiagnostics", clientId: request.clientId, traceId: request.traceId,
    }, [ch.port2]);
  } catch {
    finish();
    requestKdlStatus.textContent = "Export unavailable: control request failed.";
  }
});

interface DoctorReply {
  ok: boolean;
  healthy: boolean | null;
  checks: Array<{ code: string; status: string; summary: string; remedy?: string }>;
  kdl?: string;
}
const doctorStatus = document.getElementById("doctorStatus")!;
const doctorRows = document.getElementById("doctorRows")!;
const doctorInspect = document.getElementById("doctorInspect") as HTMLButtonElement;
const doctorProbe = document.getElementById("doctorProbe") as HTMLButtonElement;
const doctorExport = document.getElementById("doctorExport") as HTMLButtonElement;
let lastDoctor: DoctorReply | null = null;

function renderDoctor(report: DoctorReply): void {
  doctorRows.replaceChildren();
  doctorStatus.textContent = report.healthy === false
    ? "Confirmed failing checks. Review the evidence below."
    : report.healthy === true ? "All observed checks passed."
      : "Partial inspection - unknown and skipped checks are not passes.";
  for (const check of report.checks.slice(0, 32)) {
    const row = document.createElement("tr");
    const code = document.createElement("td");
    const status = document.createElement("td");
    const evidence = document.createElement("td");
    code.textContent = check.code;
    status.textContent = check.status;
    status.className = "doctor-" + check.status;
    evidence.textContent = check.summary + (check.remedy ? " - " + check.remedy : "");
    row.append(code, status, evidence);
    doctorRows.append(row);
  }
}

function doctorRequest(probeAssets: boolean, onReady?: (report: DoctorReply) => void): void {
  const ctl = navigator.serviceWorker?.controller;
  if (!ctl) {
    doctorStatus.textContent = "Unavailable: this DevTools page has no controlling service worker.";
    return;
  }
  doctorStatus.textContent = probeAssets ? "Checking same-origin bundle assets..." : "Inspecting engine state...";
  const channel = new MessageChannel();
  let finished = false;
  const settle = (): boolean => {
    if (finished) return false;
    finished = true;
    clearTimeout(timeout);
    channel.port1.onmessage = null;
    channel.port1.close();
    channel.port2.close();
    return true;
  };
  const timeout = setTimeout(() => {
    if (settle()) doctorStatus.textContent = "Unavailable: Doctor did not answer before the timeout.";
  }, 5500);
  channel.port1.onmessage = (event) => {
    if (!settle()) return;
    const report = event.data as DoctorReply | null;
    if (!report?.ok || !Array.isArray(report.checks) || report.checks.length > 32) {
      doctorStatus.textContent = "Unavailable: Doctor returned no valid report.";
      return;
    }
    lastDoctor = report;
    renderDoctor(report);
    onReady?.(report);
  };
  try {
    ctl.postMessage({ type: "zl:doctor", probeAssets, format: "kdl" }, [channel.port2]);
  } catch {
    settle();
    doctorStatus.textContent = "Unavailable: Doctor request could not be sent.";
  }
}

doctorInspect.addEventListener("click", () => doctorRequest(false));
doctorProbe.addEventListener("click", () => doctorRequest(true));
doctorExport.addEventListener("click", () => {
  const exportReport = (report: DoctorReply) => {
    if (typeof report.kdl !== "string") {
      doctorStatus.textContent = "KDL export unavailable in the current worker build.";
      return;
    }
    const url = URL.createObjectURL(new Blob([report.kdl], { type: "text/plain;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "zeolite-doctor.kdl";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };
  if (lastDoctor) exportReport(lastDoctor);
  else doctorRequest(false, exportReport);
});

const allKdlExport = document.getElementById("allKdlExport") as HTMLButtonElement;
const allKdlStatus = document.getElementById("allKdlStatus")!;

function kdlStr(s: string): string {
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function kdlNum(n: number | undefined): string {
  return typeof n === "number" && Number.isFinite(n) ? String(n) : '""';
}

function buildExportAllKdl(): string {
  const lines: string[] = [];
  lines.push('zeolite-devtools "export-all" {');
  lines.push("  generated " + kdlStr(new Date().toISOString()));
  if (lastGeneration > 0)
    lines.push("  worker generation " + kdlStr(new Date(lastGeneration).toISOString()));
  if (rawBodiesOn)
    lines.push("  warning " + kdlStr("raw body mode was ON: request and response bodies in this export are NOT sanitized; nothing is redacted"));
  lines.push("  netlog {");
  for (const e of entries) {
    lines.push(
      "    request seq=" + e.seq +
      " time=" + kdlStr(new Date(e.ts).toISOString()) +
      " method=" + kdlStr(e.method) +
      " destination=" + kdlStr(e.dest) +
      " status=" + kdlNum(e.status) +
      " ms=" + kdlNum(e.ms) +
      " bytes=" + kdlNum(e.bytes) +
      " verdict=" + kdlStr(e.verdict ?? "") +
      " transport=" + kdlStr(e.transport ?? ""),
    );
    if (e.err) lines.push("      error " + kdlStr(e.err));
    if (e.finalDest) lines.push("      final_destination " + kdlStr(e.finalDest));
    if (e.detail?.initiator) lines.push("      initiator " + kdlStr(e.detail.initiator));
    if (e.detail?.reqHeaders)
      for (const [k, v] of Object.entries(e.detail.reqHeaders))
        lines.push("      page_request_header " + kdlStr(k) + " " + kdlStr(v));
    if (e.detail?.wireHeaders)
      for (const [k, v] of Object.entries(e.detail.wireHeaders))
        lines.push("      wire_header " + kdlStr(k) + " " + kdlStr(v));
    if (e.detail?.requestBody !== undefined)
      lines.push("      request_body " + kdlStr(e.detail.requestBody));
    if (e.detail?.respBody !== undefined)
      lines.push("      response_body " + kdlStr(e.detail.respBody));
    if (e.detail?.stages)
      for (const [k, v] of Object.entries(e.detail.stages))
        lines.push("      stage " + kdlStr(k) + "=" + kdlNum(v));
    if (e.detail?.respHeaders)
      for (const [k, v] of Object.entries(e.detail.respHeaders))
        lines.push("      response_header " + kdlStr(k) + " " + kdlStr(v));
    if (e.detail?.cookies?.length)
      lines.push("      set_cookie " + kdlStr(e.detail.cookies.join(", ")));
  }
  lines.push("  }");
  lines.push("  tracing {");
  for (const t of traceEntries) {
    lines.push(
      "    trace time=" + kdlStr(new Date(t.ts).toISOString()) +
      " subsystem=" + kdlStr(t.subsystem) +
      " rule=" + kdlStr(t.rule ?? "") +
      " original=" + kdlStr(t.original) +
      " result=" + kdlStr(t.result) +
      (t.resource !== undefined ? " resource=" + kdlStr(t.resource) : ""),
    );
  }
  lines.push("  }");
  lines.push("  diagnostics {");
  for (const d of diagEvents) {
    lines.push(
      "    event time=" + kdlStr(new Date(d.ts).toISOString()) +
      " severity=" + kdlStr(d.severity) +
      " category=" + kdlStr(d.category) +
      " stage=" + kdlStr(d.stage ?? "") +
      " message=" + kdlStr(d.message) +
      (d.url !== undefined ? " url=" + kdlStr(d.url) : ""),
    );
  }
  lines.push("  }");
  lines.push("  doctor {");
  if (lastDoctor) {
    lines.push("    healthy " + (lastDoctor.healthy === null ? '"unknown"' : String(lastDoctor.healthy)));
    for (const c of lastDoctor.checks)
      lines.push(
        "    check code=" + kdlStr(c.code) +
        " status=" + kdlStr(c.status) +
        " summary=" + kdlStr(c.summary),
      );
  }
  lines.push("  }");
  lines.push("}");
  return lines.join("\n");
}

allKdlExport.addEventListener("click", () => {
  const url = URL.createObjectURL(new Blob([buildExportAllKdl()], { type: "text/plain;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = "zeolite-devtools-all.kdl";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
  allKdlStatus.textContent = lastDoctor
    ? "Exported netlog, tracing, diagnostics and doctor (" + entries.length + " requests)."
    : "Exported netlog, tracing, diagnostics (" + entries.length + " requests; doctor not run yet).";
});

interface DomNode {
  i: number;
  tag: string;
  id?: string;
  class?: string;
  attrs?: Record<string, string>;
  children?: DomNode[];
  truncated?: boolean;
}
interface DomConsoleEntry {
  level: string;
  ts: number;
  args: string[];
}
const domStatus = document.getElementById("domStatus")!;
const domAuthorizeBtn = document.getElementById("domAuthorize") as HTMLButtonElement;
const domRevokeBtn = document.getElementById("domRevoke") as HTMLButtonElement;
const domSnapshotBtn = document.getElementById("domSnapshot") as HTMLButtonElement;
const domConsoleBtn = document.getElementById("domConsoleBtn") as HTMLButtonElement;
const domStylesEl = document.getElementById("domStyles")!;
const domTreeEl = document.getElementById("domTree")!;
const domConsoleEl = document.getElementById("domConsoleList")!;
const domStorageGrant = document.getElementById("domStorageGrant") as HTMLInputElement;
const domStorageBtn = document.getElementById("domStorageBtn") as HTMLButtonElement;
const domStorageEl = document.getElementById("domStorageList")!;
let domClient: string | null = null;
let domGen = -1;
let domAuthorized = false;

let domStorageGranted = false;

function domApplyButtons(): void {
  domAuthorizeBtn.disabled = !domClient || domAuthorized;
  domRevokeBtn.disabled = !domAuthorized;
  domSnapshotBtn.disabled = !domAuthorized;
  domConsoleBtn.disabled = !domAuthorized;
  domStorageBtn.disabled = !domAuthorized || !domStorageGranted;
}

function domReset(why: string): void {
  domAuthorized = false;
  domGen = -1;
  domApplyButtons();
  domStatus.textContent = why;
}

function domTargetFromSelection(): string | null {
  return selectedRequest?.clientId ?? null;
}

domAuthorizeBtn.addEventListener("click", () => {
  const clientId = domTargetFromSelection();
  if (!clientId) {
    domStatus.textContent = "No verified client: select a request row first.";
    return;
  }
  domStatus.textContent = "authorizing...";
  const storageGrant = domStorageGrant.checked;
  post({ type: "zl:domInspect", op: "authorize", clientId, storage: storageGrant }, (data) => {
    if (data?.ok && typeof data.gen === "number") {
      domClient = clientId;
      domGen = data.gen;
      domAuthorized = true;
      domStorageGranted = storageGrant;
      domApplyButtons();
      domStatus.textContent = "authorized for this document";
    } else {
      domClient = null;
      domApplyButtons();
      domStatus.textContent = "unavailable: " + (data?.error ?? "no answer");
    }
  });
});

domRevokeBtn.addEventListener("click", () => {
  if (!domClient) return;
  const clientId = domClient;
  post({ type: "zl:domInspect", op: "revoke", clientId }, () => undefined);
  domTreeEl.replaceChildren();
  domStylesEl.textContent = "no node selected";
  domConsoleEl.textContent = "";
  domStorageEl.textContent = "";
  domReset("session revoked");
});

domSnapshotBtn.addEventListener("click", () => {
  if (!domAuthorized || !domClient) return;
  domStatus.textContent = "snapshotting...";
  post({ type: "zl:domInspect", op: "snapshot", clientId: domClient }, (data) => {
    if (!data?.ok) {
      domReset("unavailable: " + (data?.error ?? "no answer"));
      return;
    }
    if (data.gen !== domGen) {
      domTreeEl.replaceChildren();
      domReset("stale document generation; authorize again");
      return;
    }
    domTreeEl.replaceChildren();
    renderDomTree(data.tree as DomNode, domTreeEl, 0);
    domStatus.textContent =
      "snapshot: " + (typeof data.nodes === "number" ? data.nodes : "?") + " nodes" +
      (data.truncated ? " (truncated)" : "");
  });
});

function renderDomTree(node: DomNode | undefined, parent: HTMLElement, depth: number): void {
  if (!node || depth > 8) return;
  const row = document.createElement("div");
  row.className = "dn";
  const label =
    "<" + (node.tag ?? "?") + ">" +
    (node.id ? " #" + node.id : "") +
    (node.class ? " ." + node.class.split(/\s+/).slice(0, 3).join(".") : "") +
    (node.truncated ? " …" : "");
  row.textContent = label;
  if (typeof node.i === "number") {
    row.addEventListener("click", () => {
      domTreeEl.querySelectorAll(".dn.sel").forEach((x) => x.classList.remove("sel"));
      row.classList.add("sel");
      requestDomStyles(node.i);
      requestDomHighlight(node.i);
    });
  }
  parent.append(row);
  for (const child of (node.children ?? []).slice(0, 40)) renderDomTree(child, parent, depth + 1);
}

function requestDomStyles(nodeId: number): void {
  if (!domAuthorized || !domClient) return;
  domStylesEl.textContent = "...";
  post({ type: "zl:domInspect", op: "styles", clientId: domClient, nodeId }, (data) => {
    if (!data?.ok) {
      domStylesEl.textContent = "unavailable: " + (data?.error ?? "no answer");
      if (data?.stale) domReset("stale document generation; authorize again");
      return;
    }
    if (data.gen !== domGen) {
      domStylesEl.textContent = "discarded: stale document generation";
      return;
    }
    const styles = (data.styles ?? []) as Array<[string, string]>;
    domStylesEl.textContent = styles.length
      ? styles.map(([k, v]) => k + ": " + v).join("\n")
      : "no computed styles reported";
  });
}

domConsoleBtn.addEventListener("click", () => {
  if (!domAuthorized || !domClient) return;
  post({ type: "zl:domInspect", op: "console", clientId: domClient }, (data) => {
    if (!data?.ok) {
      domConsoleEl.textContent = "unavailable: " + (data?.error ?? "no answer");
      if (data?.stale) domReset("stale document generation; authorize again");
      return;
    }
    if (data.gen !== domGen) {
      domConsoleEl.textContent = "discarded: stale document generation";
      return;
    }
    const entries = (data.entries ?? []) as DomConsoleEntry[];
    domConsoleEl.textContent = entries.length
      ? entries
          .map((e) => fmtTime(e.ts) + " " + e.level + ": " + e.args.join(" "))
          .join("\n") + (data.dropped ? "\n(" + data.dropped + " older entries dropped)" : "")
      : "console ring is empty";
  });
});

function requestDomHighlight(nodeId: number): void {
  if (!domAuthorized || !domClient) return;
  post({ type: "zl:domInspect", op: "highlight", clientId: domClient, nodeId }, (data) => {
    if (!data?.ok && data?.stale) domReset("stale document generation; authorize again");
  });
}
domStorageBtn.addEventListener("click", () => {
  if (!domAuthorized || !domClient || !domStorageGranted) return;
  post({ type: "zl:domInspect", op: "storage", clientId: domClient }, (data) => {
    if (!data?.ok) {
      domStorageEl.textContent = "unavailable: " + (data?.error ?? "no answer");
      if (data?.stale) domReset("stale document generation; authorize again");
      return;
    }
    if (data.gen !== domGen) {
      domStorageEl.textContent = "discarded: stale document generation";
      return;
    }
    const render = (v: unknown, name: string): string => {
      const view = (v ?? {}) as { entries?: Array<{ k: string; v: string }>; truncated?: boolean; unavailable?: boolean };
      if (view.unavailable) return name + ": unavailable";
      const rows = (view.entries ?? []).map((e) => "  " + e.k + " = " + e.v);
      return name + ":" + (rows.length ? "\n" + rows.join("\n") : " (empty)") +
        (view.truncated ? "\n  (truncated at 128 keys)" : "");
    };
    domStorageEl.textContent = render(data.local, "local") + "\n" + render(data.session, "session");
  });
});

tick();
setInterval(tick, 1000);
