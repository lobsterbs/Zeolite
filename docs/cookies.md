# Zeolite virtual origins + cookies (Phase 4, 1.4 Boride)

The engine owns one cookie store, `app/src/cookies.ts`, partitioned by
the virtual-origin registry. Every proxied request the service worker
initiates carries a `Cookie` header assembled from this store, and
every proxied response's `Set-Cookie` headers are captured into it
before the page ever sees them.

## Virtual-origin registry

`registerOrigin(origin)` maps each target origin to its
Zeolite-internal representation:

- a collision-free internal id (hex encoding of the canonical origin), and
- the codec path base (the engine-local encoding of the origin).

The jar stores cookie records under these ids.

## Cookie admission (RFC 6265)

`applySetCookie(responseUrl, headers)` parses every `Set-Cookie` header
of a response and admits each cookie with:

- `Domain`: stored with the leading dot stripped; a cookie is rejected
  when its Domain does not scope the response host (domain-match).
  Dotless domains that are not the host itself are refused, and the
  public suffix list (tldts) refuses any Domain that is itself a
  public suffix: `Domain=com`, `Domain=co.uk`, `Domain=github.io`.
- `Path`: defaults to the RFC 6265 default-path (the response path's
  directory); request matching is RFC 6265 path-match.
- `Secure`: admitted only from a secure response origin (https, or a
  loopback host such as `localhost`, #191); a Secure cookie set over
  plain http is refused. Attach is https-only with NO loopback
  exception: a pinned #191 deviation, stricter than browsers (Chrome
  does send Secure cookies to http://localhost); the same gate hides
  Secure cookies from `document.cookie` on a loopback page. The
  admission side keeps the loopback grant, so the two halves
  intentionally differ.
- Name prefixes (#191, RFC 6265bis 4.1.3, case-INSENSITIVE, matching
  what Chrome and Firefox ship): `__Secure-`
  needs `Secure`; `__Host-` needs `Secure`, `Path=/` and no `Domain`
  attribute (host-only). A set that breaks these is refused, including
  a deletion, so a sibling subdomain cannot plant a `__Host-` cookie
  over the real one.
- `HttpOnly`: stored; there is no page-side cookie exposure to enforce
  it against yet.
- `SameSite`: parsed and stored. Enforced only through the opt-in
  policy knob (below). The spec rule `SameSite=None` requires `Secure`
  is enforced as a hard gate regardless of the knob.
- host-only cookies (no Domain attribute) attach only to the exact
  response host, never to subdomains.
- `Max-Age` / `Expires`: when `Max-Age` is present it alone fixes
  the expiry (RFC 6265 5.3) - a stale `Expires` never turns a live
  `Max-Age` into a deletion; browsers keep the cookie for
  delta-seconds. Otherwise `max-age<=0` or a past `Expires` deletes
  the matching cookie (same name, domain, host-only flag and path);
  a session cookie has neither attribute and never expires.
- Cookie identity is name + domain + host-only flag + path (RFC 6265
  5.3 step 11) - which origin bucket a copy physically sits in (the
  scheme, port or admitting subdomain it arrived through) is not part
  of it. Re-admission replaces the identity wherever it lives in the
  profile (keeping the original creation time), and a deletion
  retires every copy: a `Max-Age=0` arriving via the other scheme, a
  different port or a sibling subdomain still kills the cookie, so no
  zombie copy survives a logout. Host-only and Domain cookies of the
  same name stay distinct identities and both attach.

## Request assembly

`cookieHeaderFor(requestUrl, ctx?)` returns the `Cookie` header value for
a request: every cookie whose domain, path and Secure attributes match,
ordered by longest path first, then earliest creation. Null when
nothing matches. The optional context carries the request initiator
and whether it is a top-level navigation; it feeds the SameSite knob.

The service worker attaches this as the final cookie write on every
outgoing proxied request, and drops the browser's engine-origin
`Cookie` header: engine-origin cookies never leak upstream, and rule
or interceptor header modifications cannot leak another origin's
cookies.

## SameSite policy knob (2.2 Arsenide)

`setSameSitePolicy` (control message `zl:sameSite { policy }`) turns
SameSite enforcement on. Off by default. Under `"approx"`:

- the cookie's effective policy is its attribute, `null` meaning lax
  (the browser default);
- `SameSite=None` always attaches (admission already required Secure);
- the site context is the request initiator recovered from the
  referrer: same-site (or unknown) initiator attaches everything;
- cross-site initiator drops strict, and allows lax only on
  top-level SAFE-method navigations (a cross-site POST navigation
  carries no Lax cookies, matching 6265bis; the old Lax+POST grace
  is gone in browsers).
- there is no cookie partitioning (no CHIPS `Partitioned` attribute,
  no per-top-level-site partition key) and no third-party cookie
  blocking model: with the policy off (the default) every matching
  cookie attaches on every request, cross-site included. Real
  browsers partition third-party cookies and block them in several
  default modes; the engine is deliberately more permissive so
  proxied logins work, at the cost of browser-parity privacy.

This is an approximation, honestly: every proxied request is
engine-initiated, the engine only sees the referrer. The
site-for-cookies computation itself is exact: the registrable domain
via the public suffix list (tldts, private-section suffixes included),
the same site key browsers use. Requests the SW follows across
redirect hops keep the original initiator context.

Since #534 the key is schemeful: scheme plus registrable domain, so a
secure origin and a plain-HTTP origin sharing a registrable domain are
cross-site for SameSite decisions, matching the modern browsers'
schemeful same-site definition.

## Redirect hops (2.2 Arsenide)

The transport's fetch adapter surfaces 3xx responses instead of
following them, so the SW follows the hop chain itself: every hop's
`Set-Cookie` is captured against the hop URL, 303 (and POST on
301/302) continues as GET, and 307/308 replay the method. A hop whose
one-shot stream body cannot replay, a hop past the cap (10), or a 3xx
without a resolvable Location is surfaced to the page with its
Location mapped to an engine route (its Set-Cookie is still captured).

## Jar profiles (zl:jarProfile)

The host app selects a profile for its own service-worker client and
proxied frames. It can use the durable shared `default` profile or a
throwaway session profile (incognito isolation, the client-side
equivalent of the server engine's per-sid `lb_inc` jar):

```
{ type: "zl:jarProfile", profile: "inc:<session-id>" }   // switch
{ type: "zl:jarProfile", profile: null }                 // back to default
```

- Session-profile cookies are in-memory only: they are never written
  to IndexedDB, and they are dropped the moment the host switches
  back to the default profile (or any other profile).
- Admission, request assembly, `document.cookie` reads/writes, the
  session-export snapshot and import (replace and merge) all operate
  on the active profile only; the export format is unchanged (records
  stay keyed by bare origin id).
- The host profile is bound to its service-worker client id. Proxied
  frame clients inherit that host root from `FetchEvent.clientId` and
  `resultingClientId`; the opaque handle carries an authenticated,
  encrypted host-root binding for recovery after a worker restart.
  The first navigation also has a short-lived, one-use association in
  case the browser supplies an empty `clientId`. Random handle suffixes
  keep simultaneous windows from colliding.
- Root/profile bindings are SW runtime state. They reset on worker
  restart; temporary cookies are intentionally not restored. An
  already-open frame recovers its root from the authenticated handle
  after restart, even after the navigation TTL expires. Until the host
  re-sends its profile, that frame fails closed without cookies. Old
  handles minted before this binding was added, and legacy routes
  without a binding, remain cookie-free after restart until
  re-navigation. The host re-sends its profile on boot, on the
  incognito toggle and on `controllerchange`.
- Malformed profile input (non-string, empty, over 64 chars, or
  containing the key separator) falls back to `default`, and the
  reply reports the effective profile.
- Two app windows may hold different profiles at the same time. A
  non-default jar namespace includes both the host root id and profile
  label, so equal labels do not merge windows' cookies. The page cache
  remains shared, and any request in a non-default profile bypasses it.
  The first request after this upgrade removes the pre-isolation page
  cache, since its entries had no reliable client-profile context. The discard itself is
  best-effort: a context without a deletable caches surface skips it
  and never fails the fetch.

## Session import modes (2.2 Arsenide)

`zl:importSession` accepts `mode: "replace"` (default, the 1.7
behavior) or `mode: "merge"` with `rule: "import-wins" |
"keep-existing" | "keep-newest"`. Merge mode adds imported cookies
into the live jars; a conflict (same name + domain + hostOnly + path)
is resolved by the rule, `keep-newest` comparing the `created`
timestamps. Malformed records are dropped, never admitted. Import
keys must be bare origin ids: a key carrying the profile separator is
refused outright, because it would forge a namespaced record no
request can reach but `zl:getJars` would show as a phantom profile no
`zl:clearJar` can remove. The reply carries honest counts:
`{ jars, cookies, conflicts }`.

## Jar enumeration + scoped clear (#41)

`zl:getJars` enumerates only the requesting host window's active jar
profile, with its per-origin cookie records:

```
{ type: "zl:getJars" }
```

The reply carries `{ ok, active, profiles }`; each profile is
`{ profile, active, cookies, origins: [{ origin, id, cookies }] }`.
`origin` is the real target origin when the engine knows it (the
registry plus an id -> origin record persisted alongside the jar);
`null` when only the internal id survived. The caller cannot enumerate
another host window's temporary profile. Its active profile is always
present, empty or not.

`zl:clearJar` clears the active profile (or a named one), or one
origin inside it:

```
{ type: "zl:clearJar" }                                   // active jar
{ type: "zl:clearJar", profile: "inc:<session-id>" }      // named jar
{ type: "zl:clearJar", origin: "https://a.example" }      // one origin
```

The reply carries honest counts (`{ ok, jars, cookies }`). Malformed
input is refused, not coerced: unlike `zl:jarProfile`, a destructive
clear never falls back to the default profile on garbage. A named
session profile is resolved only inside the requesting window's root.
Clearing the default jar persists (debounced like every jar write);
session-profile clears touch memory only.

Both messages are host-only, and so is the rest of the control plane
beyond the page-facing messages (`zl:docCookie`, `zl:wsOpen`,
`zl:ext`, `zl:ping`): proxied pages are service-worker clients too,
and a target site must never read another origin's cookies or drive
engine state, so senders on proxied routes (or nav markers) are
refused outright.

## Set-Cookie surgery

`set-cookie` and `set-cookie2` are stripped from every response the
page sees (the hostile-header list). The page runs at the engine
origin; letting it execute `Set-Cookie` would write target-site
cookies into the engine-origin cookie store. Capture happens before
the strip, and the inspector detail record keeps the Set-Cookie names
(values are never stored, per the diagnostics redaction rules).

## Isolation hard gate

A cookie is admitted only when its Domain scopes the response host,
and attached only when its own attributes match the request host and
path. There is no API to read another origin's jar, and no code path
that bypasses the domain-match check: unrelated target origins are
isolated by construction.

## Persistence

The whole jar is one record in IndexedDB (service workers have no
localStorage; the extension subsystem's idb helper is reused, DB
version 3 carries the `cookies` and `downloads` stores). Writes are
debounced; the SW restores the jar on activate. The persisted records
are untrusted storage: a malformed cookie record is dropped, and a
malformed origin row is skipped without aborting the rest of the
restore (one corrupt row must not empty the jar - the next persist
would then overwrite the durable record and lose every cookie).
`zl:teardown` clears it: cookies do not survive an engine switch.

## Storage limits (RFC 6265 6.1) (#598)

The jar enforces the classic browser storage budgets, per jar profile
(the durable `default` record and each in-memory session profile
enforce their own budget; a hostile origin in one profile can never
consume another profile's pool):

- **4096 bytes per cookie** (name + value, UTF-8). An oversized
  cookie is refused whole (`rejected: "size"`), the browser behavior
  for a too-large Set-Cookie; deletions are never size-gated.
- **180 live cookies per stored Domain** (Chromium parity,
  kDomainMaxCookies = 180; the old 50 was stricter than every shipping
  browser). "Per domain" counts by the cookie's stored Domain (the
  host for host-only cookies, the Domain attribute otherwise) -
  exactly the granularity one origin's write power reaches, since a
  page can only scope cookies to its own host or a parent domain.
- **3300 live cookies per profile** across all domains (Chromium
  kMaxCookies = 3300; Firefox uses 3000).

Eviction order (deterministic, documented): expired cookies first,
then soonest expiry-time first with session cookies (no expiry)
last, ties broken by earliest creation-time first. An admission
never evicts the identity it just stored; if the profile is over a
cap after that store, the next-best candidates go. Per-domain
overflow therefore never drops another domain's cookies, and the
per-domain cap bounds what one origin can contribute before global
enforcement ever runs.

Eviction is pure RFC 6265 6.1 order (expiry, then creation); the jar
keeps no last-access field, so Chromium's recency protection from
global purge (kSafeFromGlobalPurgeDays) is not modeled - a documented
residual, not a correctness bug.

Enforcement runs after every admission and again at persist time, so
the durable record stays bounded even when an over-cap jar reached
memory through a host import or an older engine's restore.
Evictions surface exactly like real deletions: one jar-change record
per cookie (the extensions bridge maps that onto a
`cookies.onChanged` removed event) and one `COOKIE` diag event
(`browser_limit`).

## cookieStore facade grammar (#599)

The cookieStore facade (the `zl:docCookie` control channel's
structured ops) validates page-supplied fields at the boundary:
`name` against the RFC 6265 cookie-name token grammar, `value`
against cookie-octets, and a supplied `path` against `;`/control
characters (the same attribute-smuggle vector). Invalid input
rejects the page promise with `TypeError`, the platform behavior for
invalid cookieStore names/values - a crafted value can no longer
smuggle `Domain`/`Secure`/`Path`/`Max-Age` attributes past the
facade's documented host-only promise, and a `delete` with a name
that cannot round-trip rejects loudly instead of silently no-oping.
`;` is neither a token char nor a cookie-octet, which is the tested
invariant that makes attribute smuggling impossible through the
serializer. `document.cookie` keeps the platform's silent-drop
behavior for the same inputs.

## Extension cookies API (#42)

`browser.cookies.*` inside an extension (get/getAll/set/remove) reads
and writes the durable shared `default` jar, not a parallel store.
The shared extension background does not carry a trustworthy host
window identity, so it cannot read a private-window jar. The `cookies`
permission mounts the namespace; every call additionally requires a
host permission matching the target URL (the webRequest gate). Reads
use RFC 6265 domain/path/secure/expiry matching and return Firefox-
shaped Cookie views. Writes go through
`documentCookieWrite`, so the isolation, domain and SameSite gates
apply once, centrally; a rejected set resolves `null`. Honest gaps:
HttpOnly is visible to reads but cannot be minted by `set` (a script
context cannot create it), jar records whose origin string is
unknown cannot be permission-checked and stay invisible, and
`cookies.onChanged` is not implemented.

## Challenge handoff (Anubis) (#52)

The engine is challenge-DETECT only: it never solves a proof-of-work
challenge and never fakes one. What it provides is the cookie handoff
surface:

1. The challenge page runs inside the proxied frame; the user (or a
   future solve verb) solves it in-context.
2. The solve posts to the Anubis pass-challenge endpoint
   (`/.within.website/x/cmd/anubis/api/pass-challenge`).
3. The response's `Set-Cookie` is captured by ordinary jar admission
   (`applySetCookie`), persisted in the per-origin jar.
4. Every later upstream request to that host replays the jar
   (`cookieHeaderFor`), so subsequent navigations skip the challenge.

When the response URL is the pass-challenge endpoint, the SW emits a
diag event (category `CHALLENGE`, cause `challenge`, stage
`UPSTREAM_RESPONSE`); hosts can watch it through `zl:getDiag`.

One wrinkle the engine owns: the challenge page's return URL is
rewritten into an engine route like every other URL literal, so the
pass-challenge request carries `redir` pointing at the engine origin,
which upstream anubis deployments reject
(`redirect_domain_not_allowed`) - the challenge UI then fails right
after completing. The SW repairs this at the request seam: when the
target is the pass-challenge endpoint and its `redir` is a decodable
engine route, the route is decoded and the query rebuilt with the
plaintext upstream page URL (`passChallengeRedirFixed` in
`app/src/codec.ts`, mirroring the server-side bridge), and the repair
is logged as a `CHALLENGE` diag event (stage `REQUEST_INTERCEPTED`).
Cookies still flow through the ordinary jar admission above; the
repair only fixes where the challenge redirects.

## Honest limits

- The challenge interstitial itself is not detected: there is no
  body-marker scanning, so a challenge whose solve never reaches the
  pass-challenge endpoint produces no CHALLENGE event.
- An unsolvable challenge stays unsolved: the handoff surface only
  captures and replays cookies; it never claims solve support.
- Redirect hops are followed by the SW itself (the transport surfaces
  3xx), so `Set-Cookie` on intermediate hops is captured (2.2). A hop
  the SW cannot follow (307/308 with a one-shot stream body, or past
  the 10-hop cap) is surfaced to the page with a mapped Location; its
  `Set-Cookie` is captured before that.
- SameSite is enforced only through the opt-in knob, and the site
  context is an approximation (see the knob section).
- `document.cookie` IS virtualized by the bootstrap: page scripts read
  and write a per-origin view over the `zl:docCookie` channel, backed
  by this jar (the page never touches the engine-origin cookie store).
- The transport (libcurl) may hold cookies internally; this jar is
  the engine's authoritative Cookie source for requests it initiates,
  and the session-export seam (`docs/engine-adapter.md`) still probes
  the transport defensively.

## Status

Implemented (1.4 Boride; SameSite knob, hop capture and merge-mode
import added in 2.2 Arsenide; jar profiles added on the
deep-integration line; enumeration and scoped clear in #41; the
extension cookies bridge in #42). Tested in
`app/src/__tests__/cookies.test.ts` (admission, matching, deletion,
isolation, ordering, persistence, SameSite knob, merge mode),
`app/src/__tests__/cookies-oracle.test.ts` and
`app/src/__tests__/cookies-torture.test.ts` (seeded differential
fuzz against tough-cookie with every deviation classified, plus
deterministic edge cases: identity across origin buckets, expiry
precedence, persistence corruption, import-key injection, capacity
policy (#598) and facade grammar (#599)), `app/src/__tests__/jar-profiles.test.ts` (profile
isolation, persistence, document.cookie, import scoping) and
`app/src/extensions/__tests__/cookies.test.ts` (bridge semantics).


Legacy hash cookie ids migrate through the persisted origin map (#465).
Cookie jar ids are independent of the short page-side storage token.

## Profile recovery (#471)

Profile snapshots are written serially. Restoration merges untouched roots
before a new snapshot is saved, so a host window rebinding during startup
cannot erase another window's session profile. Fresh trusted assignments win
over older stored assignments.

If profile storage cannot be read or its snapshot is malformed, unidentified
clients receive no cookies and cannot write into the durable jar. A trusted
host must rebind their root first. The uncertainty marker survives later
saves and restarts; rebinding one host never authorizes unrelated clients.

A hung profile-store read (a Cache Storage open or match that never
settles) cannot wedge the fetch gate: the profile restore rides the same
pre-engine deadline as the legacy-cache discard and client-root recovery
steps, so past the bound the fetch proceeds on the identical fail-closed
default an unreadable snapshot already uses.

Cache refreshes and blocking revalidation use the normal transport policy.
Redirect and final response cookies are admitted through the requesting
client's profile, subject to Request.credentials. Background refreshes from
different clients or credential contexts are not coalesced (#466/#467).

## The wasm jar arm (#614)

The RFC 6265 semantics live in Rust: crates/cookies (parsing, the 5.4
matchers, jar bookkeeping, per-origin caps, profiles) behind
crates/cookies-wasm, a wasm-bindgen registry keyed by cookie namespace.
The service worker brings the arm live at boot (initCookiesWasm in
cookies.ts): the glue module is statically imported and lazily
instantiated, the tldts public-suffix predicate is injected (it fails
closed: an unset or throwing predicate means every Domain attribute is
refused), and the live TS jars are cut over in one synchronous handoff,
grouped by namespace.

Everything else stays TS-side on purpose: IndexedDB persistence,
profile assignment, the origin registry, the facade surfaces, and the
SameSite policy gate. Every jar seam branches on the live wasm core
and keeps its TS body verbatim as the fail-safe fallback, so a missing,
older, or failed wasm module can never regress jar behavior: a failed
init emits one DIAG row (SERVICE_WORKER) and every seam keeps answering
through the TS body.

Honest divergences while both arms exist:

- The wasm request-match purges expired cookies only in the active
  namespace; the TS body purges across every namespace it walks.
  Session jars are in-memory either way, so the durable record is
  unaffected.
- Merge rules are shared verbatim (import-wins, keep-newest,
  keep-existing) and tested in both arms.
- Rejection reasons are TS strings, mirrored one-to-one; the DIAG rows
  for wasm rejections are emitted by cookies.ts, so observable
  diagnostics never depend on which arm is live.
