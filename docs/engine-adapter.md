# Zeolite engine adapter (Phase 2 contract — IMPLEMENTED)

## How LobsterBrowse loads the legacy engine today

LobsterBrowse embeds the legacy engine as a full-page iframe: the tab points at
the engine service URL with `?url=<target>` (`public/index.js` in the legacy engine
hides its demo UI, registers its SW, and opens the target in a
full-viewport frame). The engine owns its origin because its service
worker must control every proxied request. The UI never calls engine
APIs; it only swaps the iframe URL.

Zeolite conforms to the same embed contract:

```
https://<zeolite-host>/?url=<encoded-target>
```

`app/src/main.ts` brings up the engine via the adapter, rehydrates
persisted per-site toggles, and navigates the frame to the encoded
route. No changes to LobsterBrowse are needed to present the choice:
both engines are just embed URLs.

The `?url=` embed is on a deprecation path (#63): the plaintext
target it puts in a browser-visible URL is the last decodable
destination surface on the deployment. Hosts that adopt the handle
flow send `zl:config { navHandles: true }`, then ask the worker for
`zl:navHandle { dest }` and navigate the frame to the answered
`/__zl_navh__/<keyed token>` route instead. While `navHandles` is
off (or unset) the legacy embed keeps working, so migration is a
host-side choice, not a flag day.

One contract detail an embedder must keep: the engine's service worker
is registered as a module worker
(`navigator.serviceWorker.register("/sw.js", { scope: "/", type: "module" })`).
The bundle emits `sw.js` as an ES module (it shares chunks with
`main.js`), so a classic registration fails at script evaluation with
nothing surfaced below the `register()` call, and Chromium 91+ is
required. An embedder that registers the worker itself must pass the
same `type`. The page- and worker-facing artifacts (`bootstrap.js`,
`worker-prelude.js`, `finder.js`) are the opposite: they are built as
classic single-file scripts, because a `<script src>` without
`type="module"`, a classic worker script and page `eval` cannot parse
ESM syntax.

## JS adapter

Implemented in `app/src/engine.ts` (class `ZeoliteEngine`). Field-for-field with the sketch:

```ts
export interface ZeoliteEngine {
  /** Register the SW on the engine origin, wait for control, push
   *  config (URL scheme rotation) to it. Idempotent. */
  init(config: EngineConfig): Promise<boolean>;  // false: SW active but this page is not controlled; host reloads once (its own guard) or fails visibly
  /** Navigate to a destination (returns the engine-local route URL). */
  navigate(target: string): string;
  /** Opaque route for a destination (#55): the SW mints it with its
   *  realm-held key, so the destination never appears in a
   *  page-visible URL. #609: no silent fallback - a strict-opacity
   *  worker refuses a keyless mint and navigateOpaque rejects with
   *  the worker's named reason; a compat-mode worker may answer a
   *  legacy route and the reply's codec field says so. */
  navigateOpaque(target: string): Promise<string>;
  /** Enable/disable interception for one site (per-site toggle),
   *  acknowledged by the SW and persisted across SW restarts. */
  setSiteRoute(site: string, enabled: boolean): Promise<void>;
  /** Uninstall the SW, drop all caches, clear adapter state. Called
   *  when the user switches engines so nothing leaks. */
  teardown(): Promise<void>;
}

interface EngineConfig {
  wispUrl?: string;                       // default wss(s)://<origin>/wisp/
  pathScheme?: "b64u";                       // fixed since #32, mirror removed
  pathPrefix?: string;                    // default "/j/"
  profile?: string;                       // cookie jar profile, default "default"
  httpsUpgrade?: boolean;                 // opt-in: upgrade http:// destinations before fetching (#53)
  navHandles?: boolean;                   // opt-in: refuse the plaintext ?url= embed; hosts navigate via zl:navHandle routes instead (#63)
  strictOpacity?: boolean;               // opt-in (#609): a keyless worker refuses mints with a named reason instead of answering browser-decodable legacy routes; page-realm fallbacks keep serving but record opacity-downgrade diagnostic rows naming the site
}
```

## Control plane (SW postMessage protocol)

Messages carry a `MessageChannel` reply port; every operation is
acknowledged, never fire-and-forget. The full live list is documented
in `app/src/sw.ts`; the adapter-relevant subset:

| message | payload | effect |
| --- | --- | --- |
| `zl:ping` | - | liveness probe (echoes version, degraded, route shape, httpsUpgrade, navHandles, strictOpacity and the live custody `keyed`/`legacy`) |
| `zl:config` | `prefix`, `httpsUpgrade?`, `navHandles?`, `strictOpacity?` | rotate the route prefix at runtime; the scheme is fixed to `"b64u"` since #32, any other `scheme` value is rejected. `httpsUpgrade` toggles the opt-in engine-side upgrade of http:// destinations (#53): absent keeps the persisted choice, the ack echoes the live value. `navHandles` toggles the opt-in refusal of the plaintext `?url=` embed (#63): with it on, a scope-root `/?url=` navigation is answered 403 and the host must navigate via `zl:navHandle` routes instead; absent keeps the persisted choice. `strictOpacity` (#609) toggles strict opaque custody: with it on, a keyless worker refuses `zl:mint` with a named reason instead of answering a legacy route, and every fallback that serves a non-opaque shape records an opacity-downgrade diagnostic row naming the site; it persists with the route shape and the ack echoes it |
| `zl:mint` | `dest` | mint an opaque route for a destination (#55): answers `{ ok, route, codec }` where `codec` is `"keyed"` or `"legacy"` (#609); the SW-realm key never leaves the worker. With `strictOpacity` on and no route key (storage degraded) it refuses with a named reason instead of a legacy route. Admitted to proxied pages as the #54 page-realm mint seam: a page can construct a legacy route for any destination itself, so minting grants no new capability; `dest` is bounded to absolute http(s) URLs (`mintableDest`). Consumers (navguard markers, worker-prelude inputs, bootstrap re-emission) are not yet migrated, see the #54 residuals |
| `zl:navHandle` | `dest` | mint an opaque initial-navigation handle for a destination (#63, #54 design D): answers `{ ok, url, codec }` with `codec: "keyed"` where `url` is `/__zl_navh__/<keyed token>`, valid for a short TTL (120s), navigable like any engine route and decodable by nothing but the worker (the destination appears on no browser-visible surface). Host-only: a proxied-page sender gets the host-only refusal. Stateless: nothing is persisted, so a handle survives a SW restart and a route-key rotation (decode walks the key history). Without a route key (storage degraded) it refuses (`ok: false`) rather than answering a decodable legacy shape |
| `zl:adblock` | `enabled` | global toggle for `/rules.kdl` and Ghostery network blocking |
| `zl:rules` | `ua`, `rules` (`host`, `adblock`, `ua`) | host-app per-site adblock + User-Agent overrides (rules.ts) |
| `zl:jarProfile` | `profile` (or null) | switch the cookie jar to a throwaway session profile (incognito; cookies.ts) |
| `zl:getJars` | - | enumerate jar profiles with per-origin cookie records (#41; host-only: proxied-page senders are refused) |
| `zl:clearJar` | `profile`, `origin` | clear the active or named jar profile, or one origin inside it (#41; host-only) |
| `zl:listMenus` | `extId?` | list registered context-menu items of enabled extensions (id, title, contexts, parentId, type, checked) so the host can render its menu surface (#45) |
| `zl:downloadState` | `id`, `status` (`active`/`done`/`error`/`cancelled`), `received?`, `size?`, `error?` | host reports a `zl:downloadOp` handoff's state back; updates the extension downloads registry and fires `downloads.onChanged` for the owning extension after waking its background (#44) |
| `zl:notifyEvent` | `extId`, `msg: { id, event, buttonIndex? }` | host reports a rendered notification's interaction back (`zl:notifyOp` is the SW->host create/clear broadcast); fires the extension's `notifications.onClosed`/`onClicked`/`onButtonClicked` after waking its background (#43) |
| `zl:openExtPage` | `extId`, `which?` (`options`/`popup`, default `options`) | resolve an extension's options/popup page and mint a 5-minute page token; answers `{ ok, url }` where `url` is the ROOTED `/<page>?zlExt=<id>&zlPageTok=<token>` the host should navigate a tab to (#40/#560; host-only). Rooted serving keeps the page location pathname equal to the real extension origin pathname, so pathname-keyed page boot dispatch (Tampermonkey-class options/action worlds) matches; relative subresources resolve through the injected base tag `<base href="/zl-ext/<id>/">`; the token grants the first navigation and registered page clients self-navigate thereafter |
| `zl:extPage` | `extId`, `msg: { path, args }` | internal RPC from an extension-origin page's bridge (not for the host); the sender must be a client registered as that extension's page and the path is whitelist-gated in the page API (#40) |
| `zl:siteRoute` | `site`, `enabled` | per-site interception toggle (403 when disabled) |
| `zl:teardown` | - | drop all SW caches, `unregister()` |
| `zl:find` | `dest`, `cmd` (`find`/`next`/`prev`/`clear`), `pattern`, `options` (`caseSensitive`, `wholeWord`, `wrap`) | in-page find in the addressed proxied document (#29): the page-side finder replies `{ ok, matches, ordinal (1-based), highlight }`; open shadow roots searched, CSS Custom Highlight API where available (`highlight: "none"` = counts only). Addressing is controller-side: `dest` selects the client SW-side and the findLoad message posted to the page carries no destination (#32) |
| `zl:loadState` | `host?` | loading-indicator query: in-flight upstream request count for one destination host (absent = the global sum) plus the rewrite streams currently pumping; TTFB semantics (a request counts until its headers arrive or it fails). Host-only: proxied-page senders are refused |

Page-internal messages (sent by the injected bootstrap, not the host
app): `zl:wsOpen` (`url`, `protocols`, optional `origin`) bridges a
page WebSocket through the transport; since deep-integration item 4
the handshake carries the per-origin identity (Origin + jar cookies +
per-site UA, a fingerprint profile still winning) - the initiator
origin is the message field when present, else recovered from the
controlling client's route (worker-relayed sockets included).
`zl:docCookie` (`origin`, `set`) is the per-origin document.cookie
channel.

`zl:findLoad` is the SW-to-page half of `zl:find`: the bootstrap
evaluates the attached finder source (finder.js) once per document
and the finder answers on the transferred port. A page that never
answers - no bootstrap, a CSP that blocks eval, a hostile context -
fails the command honestly after 10 seconds instead of hanging the
find bar.

## Isolation guarantees (Phase 2 acceptance)

- Storage: proxied site data is namespaced `zl:<sitehash>:` per site
  through the per-window shim. That shim is namespacing, NOT a
  security boundary (#606): a same-origin proxied script can always
  reach an unwrapped storage factory through window.parent/top or an
  about:blank iframe it creates itself, which inherits the engine
  origin. Engine-origin storage must therefore be treated as
  readable by proxied code. The route key's secrecy targets are the
  browser UI, history and cross-origin observers, never the proxied
  page's own scripts.
- Host-app traffic is untouched by #34: the SW routes foreign-origin
  requests only for proxied clients (client URL decodes to an engine
  route, or a #33 virtual context exists). The embedding app's own
  cross-origin calls keep the direct browser path.
- SW state: `teardown()` unregisters `/sw.js` and deletes every cache
  it owned, so switching engines leaves no interception active.
- Session export/import is NOT implemented. The 1.7 `zl:exportSession`
  control-plane message (encrypted, SW-side) is the live session
  transfer path; this adapter never shipped its own plaintext blob.

## Keepalive / reconnect

There is no client-side heartbeat. The vendored libcurl transport
multiplexes every stream over one WebSocket; when the socket drops the
transport reconnects on the next request, and page fetches fail loudly
rather than hang. (The old `wisp.ts` heartbeat client was dead code
from the pre-vendoring era and has been removed.)

Page WebSocket bridges have a watchdog seam since #61: the wsbridge
sends WS pings and closes the page socket abnormally (1006, unclean,
trace entry) after consecutive unanswered pings - but only when the
transport factory exposes ping()/lastPongAt(). The vendored
@mercuryworkshop/libcurl-transport (2.0.5 / libcurl.js 0.7.4) exposes
no WS control-frame surface, so the capability is absent and the
bridge degrades honestly: a silently dead peer (NAT timeout, half-open
TCP, suspended instance) still leaves the page socket OPEN until the
transport itself errors. Closing that residual needs upstream
transport ping support (or a wisp-level keepalive, which the pinned
v2.1 protocol does not have).

## Status

- Phase 2 adapter surface: implemented (engine.ts + sw.ts control plane
  + codec rotation).
- Pending before "done": runtime validation of the full switch path
  (legacy -> Zeolite -> teardown -> legacy) on a real deployment,
  which also requires the Phase 1 transport vendoring to land first.


## Registered embedder page messages

A trusted host registers its HTTPS origin with `zl:embedderOrigin` on
boot and after worker replacement. Embedded pages query `zl:getEmbedder`
for that origin and their own decoded URL. The bootstrap sends messages
to that exact parent origin; hosts must validate both event.origin and
that event.source is one of their tab frames.

`{lb:"nav",data:{url,title,clientId,favicon}}` synchronizes page metadata.
`favicon` is a bounded page-reported link URL; engine-mapped values need
worker-side decoding before display. `clientId` is available when the
worker supplies it and is a correlation hint, not page attestation.

`{lb:"navigate",data:{href,newTab:true,clientId}}` requests a host tab.
An empty popup uses `{href:"",newTab:true,blank:true,clientId}`. The host
must handle that explicitly and validate all other destinations as
HTTP(S). Relative popups resolve against the virtual page URL and keyed
engine URLs decode through the existing worker oracle.

This is **Partial** popup compatibility: handled `window.open()` returns
null because a host tab has no native WindowProxy. Code that opens a
blank popup and later writes its location cannot use that native handle.
Standalone top-level pages keep native popup behavior. Embedded startup
requests queue while registration is checked; an unknown/timed-out
embedder fails closed rather than opening an uncontrolled native tab.
