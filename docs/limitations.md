# Known limitations

Honest gaps, written down rather than papered over (README norm). Each
entry states what does not work, why, and where the real fix would land.

## Guest service workers are cache-hit-speed, session-scoped guests

A proxied site's service worker script now executes (#538), but in a
guest realm (a page-created DedicatedWorker behind a harness prelude),
not as a real service worker, and the emulation keeps honest bounds:
the engine consults a running guest for at most 250 ms per request, so
only cache-hit-speed answers are served (a guest answer that needs a
network fetch falls back to the engine path); guest caches are
kernel-side and session-scoped, so nothing survives an engine
restart; clients.matchAll() resolves [] (no client enumeration) and
guest postMessage reaches the kernel listener only; no controller,
controllerchange, push, BackgroundSync or messaging surface into
virtual pages exists; XHR, WebSocket, importScripts and indexedDB stay
shadowed inside the guest. Registration itself is truthful (#576):
script and scope arguments the JS rewriter minted into engine token
routes are decoded back through the bounded zl:decodeRoutes oracle,
the page register() promise settles only when the kernel confirms
the guest realm is running, and a rejection carries the kernel real
reason. One visible consequence stays: a page-realm caches read (a
site own CacheStorage probe) sees the engine real, empty per-origin
cache because guest caches live kernel-side, so such test pages
honestly report "empty" while the guest serves its warmed cache on
fetch. The real fix for the dispatch budget is a
longer consultation window with cancellation, and for persistence a
site-scoped store behind the same quotas; both stay unstarted. Full
detail: docs/virtual-service-worker-phase2.md, #538 wave and #576
sections.

## Opaque-sandbox frames bypass the engine interception

An iframe carrying a sandbox attribute without allow-same-origin (for
example sandbox="allow-scripts") gets an opaque origin, and Chromium
does not make opaque-origin frames service-worker clients (the same
client-binding class as the about:blank children a parent writes
with document.write; about:srcdoc children left this class only
on newer Chromium - the platform is split on crbug.com/41411856
(SW clients at 156, still bypassing at 131 where CI runs) and the
srcdoc-clients suite pins the measured class per build, see the
matrix row): their
route fetches bypass the engine entirely. The engine answers such
bypassed internal routes (/j/, /__zl_nav__/, /__zl_prel__/,
/__zl_navh__/) with a fixed bypass notice, a 404 carrying no-store and
a short marker body ("Zeolite engine route"), so the bypass is
observable and never leaks upstream content or a fake success; a
static miss outside those namespaces keeps the bare 404 (#533).
Residual: the sandboxed child runs its raw page scripts outside
engine control, a platform limit; the real fix would need a
client-binding-free interception host, the same one the about:blank
parent-written child class needs. The direct-vs-proxied suite pins the bypass notice and never
runs the opaque children proxied.

## Over-cap raw blocks pass verbatim, unrewritten

A raw script or style body larger than the 2 MiB RAW_PASS_CAP (#526)
stops retaining and passes through verbatim so the stream stays
bounded: the block is served complete and fail-open, never truncated
at the cap and never half-rewritten, and the decision is traced
(the rewriter raw over-cap verbatim counter). Consequence: construct-
level rewriting is skipped inside such a block - URL-shaped literals
in an over-cap inline script or style stay unrewritten (page-context
relative fetches still resolve through the virtual origin and the
service worker, but nothing rewrites the bytes). Blocked-element
swallowing is bounded separately by the 256 KiB DROP_RAW_CAP. The
streaming bound and the verbatim fallback are browser-gated by
suite/e2e/raw-caps.mjs (#526), which also carries the measured
TTFB/completion gate for an unterminated raw block.

## Content Security Policy is stripped for proxied pages

Both the `Content-Security-Policy` and
`Content-Security-Policy-Report-Only` response headers are dropped
(headers.ts HOSTILE list), and `<meta http-equiv="Content-Security-Policy">`
and `Content-Security-Policy-Report-Only` meta tags are stripped by the
streaming rewriter. Rewritten URLs are engine-origin routes that the
upstream CSP never names, so honoring the policy would block the page's
own scripts and subresources. Consequence: a proxied page runs without
its CSP protection; the engine's origin isolation and hostile-header
stripping are the remaining guardrails. A CSP pass that rewrites
directive sources is the only real fix and is deliberately not faked; an
opt-in deny-only subset can be restored (see the subsection below).

### CSP opt-in deny-only enforcement (#452, #527)

`app/src/csp-translation.ts` holds the parser, the conservative
candidate planner and the enforcement seam. Behind the cspTranslation
experimental flag (zl:config experimental, off by default) the request
pipeline serves an audited deny-only subset on proxied HTML documents
(`object-src 'none'`, `base-uri 'none'`, `form-action 'none'`,
`worker-src 'none'`, `frame-src 'none'`, `child-src 'none'`) and marks
every decision visibly on the response: an enforced candidate sets
`x-zl-csp: enforced <directives>`, an unsupported policy stays stripped
and sets `x-zl-csp: unsupported <reason>`. The marker values are
engine-generated (whitelisted directive names or a reason enum), never
upstream source text.
The 2026-10-28 audit conclusions still govern the subset: worker/frame/child `none` is
representable (the engine page runtime creates no workers and injects
no frames into proxied documents, and a site declaring them `none`
had none upstream either); `frame-ancestors` stays rejected (the
engine legitimately embeds proxied pages in its own UI frame, so a
faithful `none` breaks the product while `self` broadens the
embedding grant across the shared engine origin); `connect-src` stays
rejected (the page runtime legitimately fetches minted engine routes
from page context); nonce retention is rejected (engine-injected
scripts are minted at the wasm rewriter seam and cannot carry the
upstream nonce attribute) and hashes are rejected (the rewriter
mutates inline script bodies, so upstream hashes fail);
`strict-dynamic` depends on nonce propagation; `sandbox` is rejected
(an opaque origin breaks the proxied page own storage semantics).
Origin/path source lists, `'self'`, fallback directives, report-only
policies, reports and malformed policies return a typed
**unsupported** reason: nothing is emitted or silently widened on
the browser side. Since the engine seam below enforces the
fetch-directive half of those lists, the x-zl-csp marker composes
the typed reason with the engine's decision segment.

Real-Chromium acceptance lives in suite/e2e/csp-enforce.mjs (#527):
with the flag on, the proxied document securitypolicyviolation set
(frame-src, worker-src, object-src, base-uri, form-action) is identical
to the direct browser oracle while the page own resources still load;
the served policy is byte-identical to the upstream one and carries no
origin, scheme or quoted source, so enforcement can never grant one
virtual site access to another through the shared engine origin; with
the flag off the old stripped behavior holds, unmarked. The honest
divergences are pinned, not hidden: the fetch-seam gate governs
requests only, so a proxied page still runs its INLINE script under a
`script-src 'self'` policy where the direct oracle blocks it (the
nonce/strict-dynamic fixture pins the same false allow on the fetch
side while its img-src half stays enforced), report-only policies are
never enforced, and meta policies are dropped by the rewriter so the
effective policy is exactly the header-path decision (the direct
oracle honors a meta policy the engine cannot represent).

### CSP engine-side source-list enforcement (#527)

`app/src/csp-enforce.ts` closes the origin/path/'self'/default-src
half of the browser-side gap at the ENGINE boundary, the same seam
#531 uses for SRI: the fetch handler knows the decoded upstream URL
of every route and the document's virtual origin, so source lists
are matched against exactly the truth a direct browser matches.
Behind the same cspTranslation flag the served document installs a
per-client plan (memory-only; a navigation clears it first, so no
document ever inherits a stale policy) and every non-navigate,
non-worker subresource fetch is gated before cache and transport:
script-src, style-src, img-src, font-src, media-src and connect-src
source lists, with default-src as the fallback. 'self' is the
document's VIRTUAL origin, never the engine origin, so enforcement
cannot grant one virtual site access to another; a blocked load
answers a network error - the same shape a direct CSP violation
produces - recorded as a BLOCKED_CSP transit decision and a
`blocked:csp` netLog verdict. Decisions stay visible: x-zl-csp
composes the browser-side reason with an `engine <directives>` /
`engine-unsupported <directives>` segment of whitelisted directive
names, never upstream source text.

Degrades are false allows, never false blocks: a directive whose
list carries nonce/hash/strict-dynamic tokens stays unenforced (an
element nonce cannot be verified at the fetch seam) and is reported
in the engine-unsupported marker segment. Honest residuals: the
inline/eval classes are not requests through this seam; worker,
frame, object and manifest classes stay ungated (the browser-enforced
deny-only subset governs them where it applies); report-only stays
unenforced; a page-cache document serve installs no plan (the stored
view is hostile-header stripped), so a cache-hit document runs
unenforced; and recovery-candidate loads are ungated.

The csp-enforce suite (#527) pins parity directly against a second
fixture origin: a script-src/img-src/connect-src 'self' page blocks
the same cross-origin script, image and fetch classes as the direct
oracle with ZERO upstream hits (the gate decides before transport)
while same-origin subresources still load; a default-src 'self'
page blocks all three classes through the fallback with the marker
naming it; a nonce/strict-dynamic policy degrades to a visible
false allow (the cross-origin script runs proxied where the direct
oracle blocks it, and its upstream hit is asserted) while its
img-src half stays enforced; with the flag off the old stripped,
unmarked behavior holds. The composed marker strings are asserted
byte-exact.

Still open for #527, honestly: nonce/hash/strict-dynamic, report-only
and violation reporting have no engine-safe translation, and the
browser-served policy stays deny-only; a shared engine origin is not
equivalent to a virtual site's `'self'`, so no source list is ever
served to the browser. The opt-in stays off by default.

## Redirect hops with a body over the replay cap

The hop chain buffers a request stream body once and replays it on
every redirect kind, so 307/308 POSTs follow like a real browser; a
cross-origin hop drops Authorization per the fetch spec. Three measured
realities shape the over-cap behavior:

- Chromium never exposes Content-Length on service-worker-intercepted
  requests, so a page upload always reaches the engine as an unannounced
  stream and discovers the cap (32 MiB default, zl:config replayCapMb,
  range 1 to 32) mid-read.
- The stock vendored transport artifact full-buffers every request body
  into its wasm heap before the socket sees it. Measured through the
  engine: 8 MiB uploads ride, 16 MiB uploads kill the renderer process
  deterministically. The ceiling is independent of the spool. The
  vendored fork of the artifact (#556, vendor/libcurljs/FORK-NOTES.md)
  streams Blob/File bodies through a wasm read callback in 64 KiB
  chunks with pause/continue backpressure instead, which removes the
  contiguous-buffer ceiling; the adapter feature-detects the seam in
  the served bundle and keeps the bounded copy when it is absent.
- Over-cap upload staging rides Origin Private File System storage by
  default (#556): an over-cap streamed body is written once to a spool
  file (per-request cap 256 MiB, live budget 512 MiB across concurrent
  spools) and replays from there with byte-identical bytes, bounded by
  one materialized transport copy per redirect chain. A deployment that
  refuses disk-backed upload staging opts out with zl:config
  spoolUploads false (engine.ts spoolUploads) - upload bytes then never
  reach persistent storage.

Failure behavior, fail-honest on every branch:

- Spool unavailable before the first byte (storage refused or opted
  out): the request keeps its documented fallback - an announced
  over-cap body streams one-shot and the redirect surfaces with its
  Location mapped to an engine route; an unannounced body keeps the
  memory replay path and fails with the honest 502 naming the cap when
  it overflows. Never a truncated body, never a half-followed redirect
  without the mapped Location. A TRANSPORT DIAG event records the
  unavailable spool.
- Failure after the first byte (write error, per-request cap, live
  budget): the request fails with the honest 502, the partial spool
  file is deleted and the budget returned. The engine never silently
  retries and never re-issues a POST/PATCH after delivery-unknown.
- A spooled body above the measured 8 MiB transport ceiling fails with
  the honest 502 naming the bound instead of crashing the renderer
  (only when the served bundle lacks the streaming upload seam; with
  the seam, the body streams from the spool file through the read
  callback and no full copy exists).
- Orphaned spool files (a worker killed mid-chain) are swept by the
  next spool, bounded per sweep.

Redirects on spooled bodies follow with byte-identical replay (pinned
by suite/e2e/replay-spool.mjs, which also pins the opted-out 502, the
production ceiling and the relay arm). With the streaming upload seam
vendored, bodies above the old transport ceiling stream from the spool
through the wasm read callback on the wisp transport too; a
relay-routed request is different: the spooled File crosses to the
embedder by structured clone and rides the embedder native stack, so a
relayed upload is bounded by the spool cap instead of the wisp copy
bound (pinned by the relay arm of the same suite).
The deployed LobsterBrowse relay caps its JSON envelope at about
23 MiB, which is the effective relayed-upload ceiling of that
deployment.

## SharedWorker identity is scoped, not a separate origin

The constructor wrapper folds the virtual-site token, classic/module script
type and credentials mode into the native worker name. This prevents
accidental classic/module and cross-site instance sharing while preserving
the same scoped identity for repeated same-site, same-type constructions.
The real-Chromium suite now compares native direct behavior with proxied
same-site reuse and cross-site separation, and covers multi-tab connections,
classic/module and credentials separation, worker-scoped IndexedDB and cookie
inheritance, one-client port closure, and reconnect persistence. Chromium owns
the exact termination time of an unreferenced SharedWorker, so the suite does
not claim to force a particular shutdown event; an explicit engine teardown,
service-worker restart, and hostile same-engine-page token guessing remain
outside this verification. The virtual sites remain browser-same-origin.

## Origin reporting on gated sites (#725)

On a site gated by siteconfig `location-origin "virtual"` (today
only accounts.google.com), the renamed location reads report the
page's true upstream origin through the #130 marker
(worker-recovered, fail-closed). Runtime eval (#726) is DISARMED for accounts.google.com again as
of 3.4.31 (run 24). The eval-shim siteconfig key
(default "off") must read "on" before any runtime seam installs,
on top of the #725 location-origin "virtual" opt-in; no other
site sets it. The scope-safe seams - the renamer warmup (the
evalrw.js sibling chain, its wasm preload against the mint race),
the TrustedScript mint rename (run 19), the window.Function
shadow (run 20), and the script-text rename - arm page-wide on a
gated site. The one scope-breaking seam, the eval Proxy, arms
ONLY the /_/bscframe sentinel document (the SW marks it at the
rewrite seam): a syntactically direct eval under the wrapper runs
in global scope (node-proven, spec-guaranteed while
intercepting), which at pin 230 broke the identifier page's UI
wiring silently (label overlap on blur, dead submit, zero console
errors), so no page realm wraps eval. The 3.4.28 fetch-seam fix
(navExcluded covers the renamer assets) is what makes the warmup
loadable; until 3.4.27 the wasm seam parser silently dropped the
unknown eval-shim child, so live runs never saw the key read
"on" and none of these lanes armed (the TS fallback parser knows
the key, which is why vitest stayed green; the #708 bscframe
probe capture showed es=none in every probed realm).
Run-24 verdict (3.4.31): the run-23 scoped re-arm still broke
the operator's identifier page UI - full paint, floating-label
overlap over typed input, dead submit, zero console rows, the
ring stalled before any botguard row - so the lane is disarmed
again. The arm/disarm correlation on the only live environment
is 2-for-2 in both directions (pin 230 armed-broken, 231
disarmed-fine, 233 scoped-armed-broken). The local exoneration
chain could not reproduce the death: fresh-load and warm-profile
lanes under the exact shipped seam set wire the UI and process
the submit, a forced page-wide eval Proxy with broken
direct-eval scope still leaves the wiring alive, and the
operator's exact boq-identity bundle plus all identifier inline
scripts parse clean through the live renamer (only the intended
location virtualization differs; the __zl reads answer
identically in-realm). The scope-safe seams all arm under the
one key, so no per-seam attribution exists yet; the required
discriminator is a key split with one seam armed at a time, each
gated by an operator rerun. The bscframe sentinel scoping
machinery stays in the code, inert while the key reads "off".
Honest residual, newly accepted: the bg VM runs inside the marked
frame realm, and its own syntactically direct evals lose scope
under the wrapper like any other realm's would.
Run-28 bisect (3.4.33+): the key is split. `eval-shim-renamer "on"`
arms only the renamer warmup (__zlRG publish, behaviorally inert
alone); `eval-shim-proxy "on"` arms the eval Proxy but transform
still hard-ANDs the /_/bscframe sentinel document mark, so the
Proxy can never install in a page realm. The legacy `eval-shim`
key keeps its page-wide meaning (TrustedScript, Function,
script-text) and stays "off" for accounts.google.com. Live run-28
evidence (pin 238): with all keys off the bscframe realm showed
es=none/rg=undefined and every native+eval location read answering
the engine origin, while the legacy engine (full per-realm rewrite, single
origin) passes sign-in on the same IP.
Run-29 AST lane (the scope fix at the call site, not the
binding): the rewriter gains rewrite_eval_calls, gated by the new
`eval-rewrite "on"` siteconfig key (accounts.google.com only): a
bare direct eval(a, ...rest) rewrites to eval(__zlRG(a), ...rest).
The callee STAYS the bare eval identifier, so the call keeps
direct-eval local scope (the botguard VM requirement - this is
the legacy engine's own approach: it rewrites direct eval at compile time
the same way); only the first argument is wrapped, the rest pass
through. Member callees (window.eval), sequence callees
((0, eval)), optional calls, shadowed eval bindings, zero-arg
calls and a spread first argument stay native; parse failures and
oversized bodies return the input unchanged; the key off keeps
every body byte-identical. The bootstrap publishes a synchronous
fail-closed __zlRG identity stub BEFORE any page script (every
input passes through unchanged, never throwing), the evalrw warmup
replaces it with the wasm renamer, and __zlRG computes the realm
flags at call time (subframe: top/parent.location reads native;
__zlAnc present: the sentinel variant), with TrustedScript input
stringified then rewritten (legacy parity: native eval unwraps
TrustedScript). The /_/bscframe sentinel document gets the __zlAnc
stand-in through the same mark machinery, so the renames never
point at nothing. Both siteconfig parsers know
the key (the wasm seam parser carries evalRewrite; the pin-244
precedent is pinned by its own test). This supersedes the
"newly accepted" residual above for bare direct eval call sites:
the bg VM's direct evals keep their scope through the AST wrap.
Issue #726 arm (the #725 residual): the AST wrap alone leaves
member callees (window.eval), sequence callees ((0, eval)),
shadowed bindings and optional calls native, and the BotGuard VM
program arrives as a string eval'd through exactly those paths in
the adopted /_/bscframe realm - Run-13 stayed refused because the
eval'd string never passed the rewriter. `eval-shim-proxy` now
reads "on" for accounts.google.com: the Proxy over the realm's
eval binding runs every string source through rewriteGlobals
(via __zlRG) before native eval. It is scoped by construction to
the /_/bscframe sentinel document (transform hard-ANDs
bscframeDoc), so no page realm ever wraps eval and the pin-230
page-UI break cannot recur through this lane; non-gated sites and
the key reading "off" keep eval fully native (fail-closed, covered
by the evalshim acceptance tests). Honest residuals with the
Proxy armed: inside the sentinel realm a syntactically direct
eval under the Proxy runs in global scope (spec-guaranteed
indirect eval - the VM's string programs are eval'd indirectly
anyway, but any direct eval needing local bindings in that realm
would lose them); a TrustedScript-required document
would reject the renamed plain string at eval (accepted, legacy
parity); event-attribute bodies are not wrapped (the
location-event pass owns that lane); a spread first argument and
sealed-realm defineProperty failures stay native; Worker code
stays native; and no binding is replaced, so eval still
stringifies native (the Proxy lane's toString ceiling does not
apply).
Run-17 semantics, kept: a subframe realm's renamer call keeps
top/parent.location reads native (those name the embedder's
location, not the frame's own; renaming them flipped
frame-detection checks a real browser answers false), the
fail-closed fallback is parse-only (a runtime throw propagates
instead of re-running the original bytes and double-executing
side effects), and the shim's marks (__zlEvalShim, __zlRG)
install non-enumerable. Residuals when armed: Worker code stays
native and non-gated sites stay fully native. window.Function is
shadowed (run 20) by a Proxy over the native intrinsic that
renames the BODY argument through the same renamer - a call
whose parameter arguments name a receiver or a location member
skips native, because the renamer sees the body in isolation and
a shadowing parameter binding must keep its native read - but
Function.prototype.constructor still names the NATIVE intrinsic,
so code reaching the constructor through a prototype executes
unrenamed. The eval and Function Proxies stringify as
"function () { [native code] }" while the natives read
"function eval() { [native code] }" and "function Function()
{ [native code] }" - a toString probe can tell the
substitution, a structural ceiling of any binding-level
interception (only native functions stringify with their name).
The renamer race (run 20): the shim starts its import chain
eagerly at install and preloads the wasm bytes in parallel (a
rel=preload link beside the module chain), but a mint that still
beats the wasm init fail-closes to native PERMANENTLY - the
minted object never passes the seam again.

2026-12-10 (run 30): the split keys are now armed for
accounts.google.com. eval-shim-proxy on reaches the /_/bscframe
sentinel realm through the transform hard-AND, so the eval Proxy, the
TrustedScript createPolicy wrap, and the ancestor stand-in install
there only; page realms stay on the AST eval-rewrite lane. Two
renamer delivery gaps closed at the same time: /rewriter_wasm.js is an
engine asset (request passthrough plus flat-asset recovery), and flat
recovery tries the engine origin for engine-asset paths, so the
renamer glue loads from the virtual origin instead of 404ing (flat
asset recovery miss). The sentinel realm also virtualizes native
Location.prototype reads (getters delegate to the __zl view with a
native fallback, ancestorOrigins stays the empty list), closing the
last native location read the bg VM could observe in that realm.

#714 frame-ancestor view: the split-origin deployment (shell on
the embedder origin, pane on the engine origin) leaves one
page-visible topology difference against the legacy engine's accepted
realm (issuecomment-7348809838): inside the adopted /_/bscframe
sentinel a native `top.location` read THROWS SecurityError (top
is the cross-origin shell) and `parent.location` reads the bare
engine root. window.top/parent are [LegacyUnforgeable] own
accessors - defineProperty on them THROWS in real Chromium
(verified live; the first window-surface attempt was dead on
arrival, its jsdom tests passing only because jsdom allows the
redefine) - so the fix lives in the CODE: the sentinel-mode
renamer pass (rewrite_globals_sentinel, wasm) renames bare
top/parent reads and window/self/globalThis.top/parent member
reads to the bootstrap's __zlAnc stand-in, defined only in the
marked sentinel realm; the stand-in's location is a SEPARATE
object from the realm's own virtual view, so
top.location === location stays false (the run-16 frame lie does
not return), and its origin members report the realm's virtual
origin (__zlVO) over the native parent path once the marker
lands - the native parent values before that, never a fabricated
origin. Fail-closed: without a readable parent location the
stand-in is not defined and the eval Proxy keeps the sentinel
flag off (frame-mode bytes). Scoped by construction to the
bscframe sentinel mark on a location-origin "virtual" site;
page realms and non-gated sites keep native top/parent and no
__zlAnc. Honest residuals: __zlAnc is a page-visible non-
enumerable global (getOwnPropertyNames still lists it, the same
class as every other shim mark); a sentinel document's STATIC
scripts still rename in top mode (the static pass never gained
frame awareness - the VM's eval lane is the fixed surface);
native (unrenamed) location reads in the sentinel realm still
see the engine origin (#418 LegacyUnforgeable class); and a mint
that reads top/parent before __zlVO lands sees the native parent
values, not the virtual origin.

#714 bluetooth lane: the armed gated realms delete
Navigator.prototype.bluetooth (the legacy engine's del parity; NC builder
meta[7]=0). The denial itself is embedder-side: the pane iframe
carries no allow="bluetooth" and Web Bluetooth's default allowlist
is 'self', so the cross-origin frame is policy-denied by
construction - Chromium keeps the member visible in a denied
document (measured on Chromium 158: typeof "object", descriptor on
Navigator.prototype, getAvailability() resolving false with the
"Permissions policy violation" console error), so the deletion is a
deliberate divergence from stock Chromium in this realm, chosen for
the proven-passing shape. No getAvailability stub exists: the
engine never fakes a resolved value. Residual: page code calling
navigator.bluetooth.getAvailability() after the deletion throws a
TypeError where stock Chromium resolves false; ungated sites and
unarmed realms keep the API byte-identical.

Live-source survey notes, run-19 revision: on Chromium the
sign-in loader probes Trusted Types (t.eval(K.createScript(V))
=== 1), and Chromium's eval unwraps TrustedScript arguments
(verified in-browser), so the loader's realm-eval programs
arrive as TrustedScript objects, not strings. The run-18
conclusion - the shim passes them through native, so the
renamer never acted on them - was the surviving conviction:
the mint program was never renamed on any run. The 3.4.18 seam
closes the lane at the source: trustedTypes stays visible
(unlike the legacy engine, which deletes the API so the loader falls
back to plain strings), and the wrapped createPolicy returns a
policy whose createScript pipes string sources through __zlRG
before the native mint; every wrapper is a Proxy over the
native callee (native-code toString) and the factory shadow
installs as a non-enumerable own property. Honest residuals of
the seam: the rename covers identifier reads AND member reads on
the six receivers (window, self, globalThis, document, top,
parent), so the run-19 revision's claim that member access stays
native was wrong; what stayed native was reads on OTHER
receivers (contentWindow.location, a captured reference); the
#726 residual wave re-targets alias-receiver reads to the
bootstrap's Object.prototype dispatch key (locmap.ts), so a
captured alias of this realm's window or document reports the
virtual view while every other receiver keeps its own native
semantics - the remaining native classes are receivers of OTHER
realms (an iframe's contentWindow.location), optional chains,
destructuring from a receiver, and, deliberately, top/parent in a
subframe realm. The createPolicy
substitution is a tamper surface a comparing loader could
detect (today's does not compare). The surveyed program uses no
Function/Worker constructors and no enumeration probes; the
run-20 Function seam closes the lane anyway, body-only, with
the same fail-closed shape, and the run-20 preload exists
because the surveyed loader mints early in the page's own
realm: the renamer must be ready before the first mint.
A page error collector that appends message and stack into its
token records the engine bundle's frames (the Proxy apply trap
and bundle-origin URLs) where a real browser records only page
frames; scrubbing that would need Error.prototype or
prepareStackTrace surgery, a larger tell than the leak, so it
stays.

Runtime script-text virtualization (the #708 lane, 3.4.25): on
the same gated pair, a program arriving as the TEXT of a
page-created script element (s = createElement("script");
s.textContent = payload; appendChild) no longer executes with
native location reads - the textContent and text accessors of
script elements pipe string sources through __zlRG (the same
renamer, the same frame flag) before the native accessor stores
them, and the getters return the ORIGINAL bytes, so a read-back
probe sees the text it wrote. Chromium carries the accessor on
HTMLScriptElement.prototype (a Node.prototype-only trap is
shadowed), and a build without the own descriptor falls back to
the Node.prototype trap, narrowed by the instanceof gate; the
element type gate renames only executable JavaScript types
(legacy-fixed class: the legacy engine's 79b4e449, the commit that let
it delete its hardcoded botguard hacks). Honest residuals:
scripts inserted through innerHTML never execute, so that lane
needs no trap; a payload appended as a child NODE (s.append("..."),
appendChild(textNode)) bypasses the seam (the legacy engine's passing state
does not trap that either); a text set before __zlRG publishes
fail-closes to the native bytes permanently for that element (the
eval lane's own mint race); the wrapped accessors are Proxies over
the native callee, with the same no-name toString ceiling as the
eval and Function seams; cross-realm script elements (an iframe's,
inserted into this document) stay native.

## window.location is not virtualized

`window.location` is LegacyUnforgeable: pathname, search, origin and
friends cannot be intercepted by a page shim, and the page sees the
engine route. #144 splits the identity on nav-handle routes: the real
path and query ride after the opaque token
(`/__zl_navh__/<token>/<real path>?<real query>`), so SPAs that route on
`location.pathname` and pages that build URLs relative to their location
work without any location virtualization. The destination HOST stays
opaque - only the token can name it. Routers that string-match the exact
bare token still cannot work client-side. #728: on query-shape routes the
committed URL carries the live zlNavh token in the search, and a bare
native location read (this section's class) still sees it. The page's own
re-emission of that URL decodes back to the clean virtual state (toVirtual
routes the query shape through fromNative), so the token no longer
propagates into the virtual view, the embedder-reported URL, or the
shell's tab surfaces. Stored-handle transport (engine 3.4.32) moves the handle
off the query entirely: the committed URL is the clean real path+query
and the token lives in the SW nav store (in-memory + IndexedDB) the page
realm (and same-origin child realms such as /_/bscframe reading
parent.location.href) cannot read, so the committed token is no longer
native-readable. The engine
HOST in bare reads stays native-visible (the split-origin design), the
remaining honest ceiling. The forgeable document
surfaces ARE virtualized (#238, #532): `document.URL` and
`documentURI` reads rename to the virtual location view
(`__zl.href`) and `document.baseURI` reads to `__zl.baseURI`
(#532), alongside the rewriter AST pass over free `location`
reads. Computed bracket reads with a key built entirely from string
literals (`window['loc'+'ation']`, ``window[`location`]``) fold to
the literal key and rename too (#715); a computed key with any
runtime part (`window[x]`, ``window[`loc${k}`]``) is unknowable at
rewrite time and stays native, as does a body whose only location
read is fully split (the token fast path never parses it).
The virtual base keeps the same identity model: the real
base path is visible (the #144 relaxation) and the destination
host stays opaque - the worker delivers the folded first
`<base href>` target as a hostless `zl:vbase` control message,
never as injected source bytes. initScript output is CI-tested
to never contain the destination host.

## document.baseURI residuals (#532)

The virtual base view is honest about its edges. `HTMLBaseElement`
`href` reads and writes stay fully native: the served attribute is
the opaque engine route (a page read sees the route, a page write
resolves natively). The `zl:vbase` delivery is a best-effort
control message posted while the document streams: a script that
reads `document.baseURI` before the message lands reads the opaque
route path (never the destination host), and the message closes
the race as soon as it arrives. The delivered base applies only
while the first base element keeps the served attribute bytes; a
later page rewrite of the href is page truth immediately (live DOM
read), and a base element inserted before the served one wins per
the HTML first-base-in-tree-order rule. Nested engine-rewritten
`about:srcdoc` documents read their own faithful `about:srcdoc`
view (a direct srcdoc document reads the same); the rewriter
renames their reads identically. About:blank frames never carry
engine-rewritten bytes and stay untouched. Bare `top`/`parent`
`location` reads stay native for frame-buster identity (the #235
rule), so a page comparing `document.baseURI` against a native
top-document read still sees the engine route on the native side
of the comparison.

## Referer on undecodable routes

When the request's referrer path is not a decodable engine route, the
Referer header is omitted rather than sent (sending the raw engine
route would leak the proxy origin). A TRANSPORT warning DIAG event
records the omission; referrer-dependent CSRF and analytics may
misbehave on such requests.

## Page cache eviction fails closed

The per-worker page cache is capped (ZL_PAGE_LIMIT entries) as a hard
bound (#548): room is made before a new entry is admitted, so a
failed eviction delete (storage pressure) refuses that store instead
of admitting an entry that could never be trimmed, and one failure
disables storing for the rest of the worker lifetime - the entry
count stays at the stuck value and the next worker start retries with
a clean slate. A once-per-worker DIAG warning records the condition.
Cache stores that fail (storage full) skip caching for that response,
also with a once-per-worker warning. Vary responses are cached with
their variant metadata (the field list plus the selecting request's
header values) and only serve requests with matching values (#557);
Vary: * stays uncacheable.

## TLS and HTTP/2 fingerprints are client-stack

TLS terminates in the browser (libcurl/mbedTLS or epoxy/rustls), so
the wire fingerprint is that of the vendored stack, not a real browser
stack. Per-site FingerprintProfile data (siteconfig) aligns the
document surface (UA, languages, headers) with the wire surface where
possible, but JA3/H2 coherence is bounded by the transport stack.

## Google session-token mss script routes refuse the engine egress (#710)

Google AI Mode's loader fetches late modules from a session-token
prefixed route (www.google.com/<token>/_/mss/<app>/_/js/k=...). That
service validates session context and answers the engine egress 404
regardless of the composed request (the #710 wire differential proved
the engine path byte-exact), so the first such fetch always fails and
the flag-surgery token pool stays cold. The gstatic bridge (the #710
lane in assetbases.ts) recovers these misses against the context-free
gstatic mss spine of the same app that the page itself loaded
(identical k= version key), which serves from any egress. Residual:
the token-form 404s themselves remain upstream behavior, only
script-destination misses with a module-shaped tail are bridged, and
the bridge needs the page to have successfully loaded at least one
gstatic mss script of the same app first (a cold page before its
first gstatic load still misses honestly).

## Compat-probe single-row connect timeouts

The real-site compat probe (suite/probe.mjs) can fail a single row
with close reason 0x43 (ConnectTimedOut) when the runner its server
runs on cannot reach one host: the outbound TCP connect from the
server to that destination times out while every other probe site,
including other properties of the same provider, passes through the
same wisp session. The classifier labels such a row client-defect
(the direct baseline was not a 3xx/403/429/451 gate), but it is an
egress condition of the runner network, not an engine defect - the
honest check is a local rerun with the same binary. Observed:
google-consent on CI run 38219174704 failed with 0x43 while
google-home and google-search passed through the engine on the same
session; three local probe runs with the same build passed
google-consent 3/3 (the next CI run confirmed green).

## Replay buffering is conditional, not universal

Bodies that reach the transport as a ReadableStream are buffered
once (cap 32 MiB) only when a replay path can actually fire for
that request: a relay rule with a registered relay channel, or a
Content-Length-announced body the single connect-class retry can
replay. Unannounced stream bodies without a relay route (chunked
uploads, request/response duplexing) stream one-shot: the retry is
honestly unavailable for them and a mid-request failure cannot be
replayed. A Content-Length-announced body over the cap would stream one-shot,
but Chromium never announces Content-Length to the service worker, so
the real page traffic class is the unannounced one: it fails honestly
at the cap unless the OPFS replay spool engages (#556, on by default;
zl:config spoolUploads false is the opt-out), which captures it to
disk past the memory cap and materializes one
bounded transport copy per redirect chain.
Every cap trip is counted (replayCapTrips in app/src/request.ts) and
logged, and every script-body mask (the #158/#159 honesty layer) is
counted and logged with the requested path, referrer and resolved
route.
## CAPTCHA stage tracing observes HTTP stages only

The bounded per-attempt trace (zl:captchaTrace, #451) reports what
the engine actually observed on the wire: bootstrap, asset loads,
frame handshakes, verify-family submissions and their HTTP outcome
classes, correlated per attempt. The page-side message handshake
(postMessage between the provider frames and the parent) is not
observable from the service worker, so a widget whose HTTP stages
are all green but whose messages fail appears as a missing token
with every observed stage green and the handshake stage unknown -
never guessed. The trace is detection and human solving only (the
no-bypass rule stands); site keys, tokens, cookies and answers are
never recorded, and verify-family records stay URL-less.
suite/e2e/captcha-stages.mjs compares the direct and the proxied
real-browser behavior per provider with the public test keys and
skips honestly when the sandbox has no provider egress.

## Subresource integrity is engine-verified, not browser-native

The rewriter drops integrity attributes (rewritten bodies can never
match an upstream hash, #531); the engine verifies fresh script and
stylesheet bytes itself.

- Unsupported hash algorithms (anything but sha256/384/512) fall
  back to the compatibility serve with the
  skipped:unsupported-algorithm marker. This is parity: Chromium
  ignores integrity metadata with no supported algorithm and loads
  the resource too.
- The per-client expectation registry is memory-only. A service
  worker restart forgets all expectations; the next document serve
  repopulates them, and subresources fetched before that document
  finishes re-serving verify against nothing.
- Cached script entries hold transformed copies, so a cache-hit
  script with a live expectation records
  skipped:cache-transformed-body instead of blocking: a hash
  mismatch there cannot distinguish tampered storage from a
  legitimately rewritten body, and fresh-path verification already
  gated the raw upstream bytes.
- Raw bodies over the 4 MiB verification cap skip with
  skipped:body-too-large.
- Only script src and link rel=stylesheet href integrity metadata
  is scanned; integrity passed to fetch() is ignored.

## Import maps are recorded, not fully implemented

Import map awareness (#554) has two seams with honest limits:

- The wasm rewriter rewrites import map bodies: mapped values and
  URL-like keys ride engine routes, bare and scope keys stay
  verbatim, and a malformed or oversized (over 256 KiB) map
  passes through unrewritten. Scope keys are rewritten only in
  the split route form (origin token + verbatim path); a scope
  key with a query or fragment is left alone.
- A module worker created by the page resolves bare specifiers
  through the owning page's recorded imports map at the serve
  seam. Only the top-level imports member is honored: scope
  resolution needs the URL of the importing module, which the
  serve seam does not know, so scoped bare specifiers stay bare
  and fail natively, exactly as before #554.
- The per-page map registry is memory-only per service worker
  lifetime: a worker restart forgets the maps, and later
  workers fall back to the native bare-specifier failure until
  the page is served again.
- Array fallback targets return the first parseable http(s)
  entry: resolution is by URL parse, not a probe, so a dead
  first fallback is returned before a live second one, matching
  what a fetch-time fallback would discover only after a
  failed load.
- Bare specifier resolution in page scripts (not workers) is
  native: the browser resolves them against the REWRITTEN map
  the rewriter served inline.
