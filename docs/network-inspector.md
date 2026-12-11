# Network inspector (Phase 4)

`/devtools.html` on the engine origin is the network inspector page.
It is served by the engine and controlled by the same service worker,
so it talks to the engine through the SW control plane.

## How it works

1. The SW keeps a fixed-size ring buffer (256 entries) of every proxied
   request: timestamp, method, engine-local path, real destination,
   status, time-to-response-headers in ms, and the error string when
   the upstream fetch failed. Foreign-origin requests from proxied
   pages are proxied traffic since #34 (their path column carries the
   full target URL); CORS preflights the engine answers locally log a
   "cors-preflight: answered by engine" verdict with transport
   "engine". Passthrough rows (verdict "passthrough: cross-origin",
   transport "browser") are host-app and unattributable traffic only:
   they are the observable escape class, not proxied traffic.
2. The page polls `{ type: "zl:getNetLog" }` once per second over a
   MessageChannel and renders a sortable table. Polling (not push) is
   deliberate: no extra SW message fan-out, and a page that sleeps
   simply skips updates.
3. Column headers sort; click again to reverse. Errors are red, status
   classes are color-coded by first digit.

## Limits

- The log is in-memory only: it resets when the SW is reclaimed. It is
  a debugging surface, not telemetry.
- Timing is time-to-response-headers, not full body download.
- Response bodies are not captured (the rewriter streams them;
  buffering them for the inspector would cost first paint). Outgoing
  request bodies are captured only when a host arms the opt-in
  `zl:config` toggle `bodyCapture` (default off; debugger wave slice
  3): each dispatched request's row then records the first 16KB of the
  post-surgery upstream body, UTF-8 decoded non-fatally, redacted by
  the diagnostics redaction chain before it enters the ring, and the
  KDL export emits it as `request_body`. A one-shot stream upload
  (over the replay cap with the spool opted out) is skipped: reading
  it would consume the dispatch body. The toggle is ephemeral like
  `coi`: a worker restart reverts it, the host re-pushes on boot.
- Raw body mode (host-only, memory-only, off by default): a host page
  arms `zl:config` `netlogRawArm`, then sends `netlogRaw: true` with the
  `netlogRawAck` acknowledgement phrase; the worker enforces a forced
  5s wait between arm and enable and refuses under strict privacy.
  While armed, the main dispatch path tees each upstream response and
  the row gains `respBody` (first 64KB, upstream, pre-rewrite), request
  bodies are captured as above, and ring reads skip redaction entirely:
  nothing is sanitized, headers included. The devtools page gates the
  toggle behind the 5s acknowledgement, shows a persistent warning, and
  stamps a warning row into the KDL export. The mode dies with the
  worker; nothing persists.
- A DOM/CSS inspector (postMessage bridge into proxied pages,
  CDP-style subset) is complete (#550): bounded tree snapshot,
  computed styles for a snapshot node, a bounded redacted console
  ring, a CSSOM-only element highlight and a granted, capped storage
  view of the page realm's own localStorage/sessionStorage,
  host-gated per session (see docs/power-features.md §2). Strict
  privacy mode (zl:privacy, host-only, memory-only) refuses the
  inspector, this net log, the diagnostics ring, the request-scoped
  exporter and the captcha trace; the doctor still answers.
