//! Streaming HTML rewriter.
//!
//! Incremental, rewrite-in-emit tokenizer. `process(chunk)` consumes as
//! much as it can and returns rewritten output; incomplete tokens (a tag
//! cut mid-attribute, a <script> without its close tag yet, a comment
//! without its terminator) are retained in `buf` until more input or
//! `finish()` arrives.
//!
//! Text is emitted immediately: a chunk with no '<' is pure text and
//! flushes in full. Only an open '<' (or an in-progress raw block) is
//! ever retained across chunk boundaries.
//!
//! Phase 3: ad/tracker blocking (tags whose resolved URL host matches
//! cfg.block_hosts are dropped entirely, so the request never fires)
//! and injection hooks (per-site extra <script>s emitted right after
//! the bootstrap).

pub mod css;
pub mod importmap;
pub mod url_attrs;

use crate::config::RewriteConfig;
use crate::encode::resolve;

/// #322: while a blocked element is swallowed with no close tag yet,
/// the retained buffer is capped: an upstream that never sends the
/// close tag cannot pin the whole rest of the response in memory.
const DROP_RAW_CAP: usize = 256 * 1024;

/// #456: total candidate buffering bound for the raw element passes.
/// A raw element whose retained body crosses this cap stops being a
/// rewrite candidate: it serves byte-identical (streaming candidate
/// passthrough), fail-open exactly like the location pass's size cap.
/// Matches the location pass's legacy AST ceiling.
const RAW_PASS_CAP: usize = 2 * 1024 * 1024;
/// #624: a tag whose closing ">" never arrives (an opened quote
/// swallows every later ">") is given up on past this bound: the
/// retained bytes emit verbatim as text and the stream
/// resynchronizes, so tag-state retention stays bounded.
const TAG_HOLD_CAP: usize = 256 * 1024;

/// #456 passthrough carry: bytes this close to the end of the buffer
/// are re-scanned on the next chunk, so no close or escape token can
/// be split across chunk boundaries. At least the longest token
/// ("</script" plus terminator) so a straddling marker always lands.
const RAW_PASS_CARRY: usize = 16;

/// Tokenizer state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum St {
    Text,
    /// Inside <tag ...>, until the closing '>'.
    Tag,
    /// Inside <script>/<style> raw text until the matching close tag.
    /// The whole raw block is held until its close tag arrives: the JS
    /// and CSS passes are single-shot over a complete block, and a
    /// split literal would rewrite incorrectly. Scripts execute only
    /// after their block closes, so this does not delay first paint.
    Raw,
    Comment,
    Doctype,
}

/// Tags whose entire element is dropped when its URL attribute points
/// at a blocked host.
const BLOCKABLE: &[&str] = &[
    "script", "img", "iframe", "link", "source", "video", "audio", "embed", "track", "object",
];

pub struct Rewriter {
    location_events: std::cell::RefCell<Vec<&'static str>>,
    cfg: RewriteConfig,
    /// Real destination URL of the page being rewritten (page base).
    base: String,
    /// #525: the base exactly as first set, before any <base href>
    /// folds it: the document URL for inline module meta reads.
    doc_base: String,
    st: St,
    buf: String,
    /// Lowercase name of the current tag while in Tag/Raw state.
    cur_tag: String,
    /// #369: the current <script> is executable JavaScript by its type.
    cur_script_js: bool,
    /// #554: the current <script> is an import map document by its type.
    cur_script_importmap: bool,
    /// The element being entered was dropped (blocked host): its raw
    /// content and close tag must be swallowed, not emitted.
    drop_raw: bool,
    /// #619: nesting depth of open <svg>/<math> subtrees; their
    /// foreign content honors self-closing on raw-text elements.
    foreign_depth: usize,
    injected: bool,
    /// A <base href> has been seen: per HTML only the FIRST base
    /// element with a non-empty href folds, later ones are ignored
    /// (issue #36).
    base_seen: bool,
    /// srcdoc nesting depth: recursive sub-document rewrites are
    /// depth-capped so pathological input cannot recurse unbounded.
    depth: u8,
    /// #456: this raw element is past RAW_PASS_CAP and serves
    /// verbatim; raw_pass_scan keeps locating the close tag without
    /// retaining the body.
    raw_pass: bool,
    /// Escaped-state flags mirroring find_script_close, advanced only
    /// over fully processable bytes so a re-scanned carry can never
    /// double-apply a transition.
    raw_pass_escaped: bool,
    raw_pass_double: bool,
    /// A terminated close marker was held; the buffer waits for its
    /// closing '>'.
    raw_pass_closing: bool,
    /// #529: opt-in token-level decision tracing. None = tracing off
    /// (the default): record() checks this first and allocates
    /// nothing. RefCell because the encode helpers take &self.
    trace: std::cell::RefCell<Option<crate::trace::TraceAgg>>,
    /// #618: when false, the URL-literal pass runs even on
    /// origin-pinning bodies (the caller decided the owner page
    /// needs it). Default true = the #449 skip.
    origin_pinning_skip: bool,
    /// #714: per-site opt-in (#714 token-diff, `js-literal-unescape`):
    /// URL literals carrying JSON-style \uXXXX escapes unescape
    /// before the URL probe (the ds:5 CheckConnection handshake
    /// literal). Default off = the verbatim bail, byte-identical.
    literal_unescape: bool,
    /// #726/#708: per-site opt-in (siteconfig 'eval-rewrite'): wrap
    /// bare direct eval call sites, eval(a, ...rest) ->
    /// eval(__zlRG(a), ...rest) (ScramJet wrap parity; the call stays
    /// a direct eval, local scope kept). Default off keeps every
    /// body byte-identical.
    eval_rewrite: bool,
    /// #745 (x.com black screen): the #112/#732 split routes mint
    /// a different string for a JS URL literal than the html
    /// attribute pass mints for the same destination. x.com's boot
    /// loader compares link.getAttribute('href') against a literal
    /// and never injects its entry bundle when the strings differ.
    /// set_literal_split(false) keeps literals in the whole-token
    /// route form so both passes emit the identical string.
    literal_split: bool,
}

impl Rewriter {
    pub fn new(cfg: RewriteConfig) -> Self {
        Self {
            location_events: std::cell::RefCell::new(Vec::new()),
            cfg,
            base: String::new(),
            doc_base: String::new(),
            st: St::Text,
            buf: String::new(),
            cur_tag: String::new(),
            cur_script_js: false,
            cur_script_importmap: false,
            drop_raw: false,
            foreign_depth: 0,
            injected: false,
            base_seen: false,
            depth: 0,
            raw_pass: false,
            raw_pass_escaped: false,
            raw_pass_double: false,
            raw_pass_closing: false,
            trace: std::cell::RefCell::new(None),
            origin_pinning_skip: true,
            literal_unescape: false,
            eval_rewrite: false,
            literal_split: true,
        }
    }

    /// Set before processing. Unknown modes preserve the deployed legacy policy.
    pub fn set_location_policy(&mut self, mode: &str, max_bytes: usize) {
        if !matches!(mode, "legacy" | "hybrid" | "off") {
            return;
        }
        self.cfg.rewrite_globals = mode != "off";
        self.cfg.location_event_attributes = mode == "legacy";
        self.cfg.location_max_bytes = max_bytes.clamp(1, crate::js::globals::MAX_BYTES);
    }

    /// #618: opt out of the #449 origin-pinning literal skip for this
    /// instance. The caller decides (the owner page host, never a
    /// third-party CDN's); see app/src/transform.ts.
    pub fn set_origin_pinning_skip(&mut self, on: bool) {
        self.origin_pinning_skip = on;
    }

    /// #714: per-site opt-in (siteconfig `js-literal-unescape`): URL
    /// literals carrying JSON-style \uXXXX escapes unescape before the
    /// URL probe and route like any literal. Default off keeps the
    /// escaped-verbatim bail byte-identical for every other origin.
    pub fn set_literal_unescape(&mut self, on: bool) {
        self.literal_unescape = on;
    }

    /// #726/#708: per-site opt-in (siteconfig 'eval-rewrite'): wrap
    /// bare direct eval call sites, eval(a, ...rest) ->
    /// eval(__zlRG(a), ...rest). The call stays a direct eval (local
    /// scope kept); the page's fail-closed __zlRG renames the
    /// program at runtime. Default off keeps every body
    /// byte-identical.
    pub fn set_eval_rewrite(&mut self, on: bool) {
        self.eval_rewrite = on;
    }

    /// #745: per-site opt-out of the keyed literal split routes
    /// (siteconfig js-literal-split "off"): JS URL literals keep the
    /// whole-token route form, string-identical with the html
    /// attribute route for the same destination. Default true keeps
    /// the #112/#732 split behavior (TikTok module federation).
    pub fn set_literal_split(&mut self, on: bool) {
        self.literal_split = on;
    }

    /// #529: opt-in token-level decision tracing for this instance.
    /// Off by default; see trace.rs.
    pub fn set_trace(&mut self, on: bool) {
        *self.trace.borrow_mut() = if on {
            Some(crate::trace::TraceAgg::default())
        } else {
            None
        };
    }

    /// #529: drain the aggregated decisions as deterministic JSON.
    /// "[]" while tracing is off or nothing was recorded.
    pub fn take_trace(&self) -> String {
        match self.trace.borrow_mut().as_mut() {
            Some(t) => t.take_json(),
            None => "[]".to_string(),
        }
    }

    fn tracing(&self) -> bool {
        self.trace.borrow().is_some()
    }

    fn trace_rec(&self, pass: &'static str, decision: &'static str) {
        if let Some(t) = self.trace.borrow_mut().as_mut() {
            t.record(pass, decision);
        }
    }

    /// #532: the effective document base once the first <base href>
    /// folded (issue #36 first-base-wins): the ABSOLUTE upstream base
    /// URL later relative URLs fold against, or None when no base
    /// element was seen. The serve seam drains it per chunk and
    /// delivers the hostless form to the page (the virtual
    /// document.baseURI view); the host itself never crosses into
    /// the page realm.
    pub fn effective_base(&self) -> Option<String> {
        if self.base_seen {
            Some(self.base.clone())
        } else {
            None
        }
    }

    pub fn take_location_events(&self) -> String {
        self.location_events
            .borrow_mut()
            .drain(..)
            .collect::<Vec<_>>()
            .join(",")
    }

    fn location_body(&self, js: &str) -> String {
        let (out, reason) = if self.cfg.rewrite_globals {
            crate::js::globals::rewrite_with_reason(js, self.cfg.location_max_bytes)
        } else {
            (js.to_owned(), "disabled")
        };
        // #726/#708: the eval-rewrite arm composes AFTER the location
        // renames (the wrapped program renames at runtime, so the
        // two passes never fight over the same spans).
        let out = if self.eval_rewrite {
            crate::js::globals::rewrite_eval_calls(&out)
        } else {
            out
        };
        let mut events = self.location_events.borrow_mut();
        if events.len() < 32 {
            events.push(reason);
        }
        out
    }

    /// Set the page's real destination URL (call before the first chunk).
    pub fn set_base(&mut self, base: &str) {
        self.base = base.to_string();
        // First call wins: construction sets the document URL, and a
        // re-set must not move the #525 module base.
        if self.doc_base.is_empty() {
            self.doc_base = base.to_string();
        }
    }

    /// Replace the block_hosts list (Phase 3 ad/tracker stripping).
    pub fn set_blocked_hosts(&mut self, hosts: Vec<String>) {
        self.cfg.block_hosts = hosts;
    }

    /// Opt-in lazy images (host toggle): see RewriteConfig::lazy_images.
    pub fn set_lazy_images(&mut self) {
        self.cfg.lazy_images = true;
    }

    /// #322: bound the swallow buffer of a blocked element whose close
    /// tag has not arrived. The normal raw path must mirror the
    /// browser's own raw-text buffering (a cap would truncate legit
    /// large scripts), but a blocked element's content is dropped
    /// either way: the swallowed prefix is discarded and exactly the
    /// longest suffix that could still be a prefix of the close
    /// marker is kept (eat_comment's keep-3 technique, here for the
    /// element's own close tag), so no close tag can be missed.
    fn trim_drop_raw(&mut self) {
        if !self.drop_raw || self.buf.len() <= DROP_RAW_CAP || self.cur_tag.is_empty() {
            return;
        }
        let marker: Vec<u8> = format!("</{}", self.cur_tag)
            .bytes()
            .map(|b| b.to_ascii_lowercase())
            .collect();
        let bytes = self.buf.as_bytes();
        let mut keep = 0;
        for k in 1..=marker.len().min(bytes.len()) {
            if bytes[bytes.len() - k..].eq_ignore_ascii_case(&marker[..k]) {
                keep = k;
            }
        }
        let mut cut = bytes.len() - keep;
        while cut > 0 && !self.buf.is_char_boundary(cut) {
            cut -= 1;
        }
        self.buf.drain(..cut);
    }

    /// #456: streaming candidate passthrough for a raw element past
    /// RAW_PASS_CAP. The rewriter stops retaining: every processable
    /// byte emits verbatim and only a bounded carry is kept, so no
    /// close or escape token can be split across chunk boundaries.
    /// The escaped-state semantics mirror find_script_close exactly
    /// (a plain search would end the element early on a
    /// double-escaped close marker, the #339 class). Transitions apply
    /// only over fully processable bytes, so a re-scanned carry never
    /// double-applies one. Returns true when the element's close tag
    /// completed and the buffer is drained past it.
    fn raw_pass_scan(&mut self, out: &mut String) -> bool {
        let script = self.cur_tag == "script";
        let needle: Vec<u8> = format!("</{}", self.cur_tag)
            .bytes()
            .map(|b| b.to_ascii_lowercase())
            .collect();
        let keep = RAW_PASS_CARRY.max(needle.len() + 1);
        let b = self.buf.as_bytes();
        if self.raw_pass_closing {
            let Some(k) = b.iter().position(|&c| c == b'>') else {
                return false;
            };
            let end = k + 1;
            out.push_str(&self.buf[..end]);
            self.buf.drain(..end);
            return true;
        }
        let limit = b.len().saturating_sub(keep);
        let mut i = 0usize;
        let mut close_at: Option<usize> = None;
        while i < limit {
            if script {
                if !self.raw_pass_escaped && i + 4 <= limit && starts_ci(&b[i..], b"<!--") {
                    self.raw_pass_escaped = true;
                    i += 4;
                    continue;
                }
                if self.raw_pass_escaped
                    && !self.raw_pass_double
                    && i + 7 <= limit
                    && starts_ci(&b[i..], b"<script")
                    && b.get(i + 7).is_some_and(|c| {
                        matches!(c, b' ' | b'\t' | b'\n' | 0x0c | b'\r' | b'/' | b'>')
                    })
                {
                    self.raw_pass_double = true;
                    i += 7;
                    continue;
                }
                if self.raw_pass_escaped && i + 3 <= limit && starts_ci(&b[i..], b"-->") {
                    self.raw_pass_double = false;
                    self.raw_pass_escaped = false;
                    i += 3;
                    continue;
                }
                if starts_ci(&b[i..], b"</script")
                    && b.get(i + 8).is_some_and(|c| {
                        matches!(c, b' ' | b'\t' | b'\n' | 0x0c | b'\r' | b'/' | b'>')
                    })
                {
                    if self.raw_pass_double {
                        if i + 8 <= limit {
                            self.raw_pass_double = false;
                            i += 8;
                        } else {
                            i += 1;
                        }
                        continue;
                    }
                    close_at = Some(i);
                    break;
                }
            } else if b.len() - i >= needle.len()
                && b[i..i + needle.len()].eq_ignore_ascii_case(&needle)
                // #630: terminated-close rule, same as
                // find_ci_terminated and the script branch above: the
                // byte after the name must be whitespace, "/" or ">",
                // so a longer name ("</styleex>" inside a stylesheet)
                // does not end the element.
                && b.get(i + needle.len()).is_some_and(|c| {
                    matches!(c, b' ' | b'\t' | b'\n' | 0x0c | b'\r' | b'/' | b'>')
                })
            {
                close_at = Some(i);
                break;
            }
            i += 1;
        }
        let Some(ci) = close_at else {
            let mut emit = limit;
            while emit > 0 && !self.buf.is_char_boundary(emit) {
                emit -= 1;
            }
            out.push_str(&self.buf[..emit]);
            self.buf.drain(..emit);
            return false;
        };
        // Hold from the close marker: the '>' may arrive later.
        match b[ci..].iter().position(|&c| c == b'>') {
            Some(k) => {
                let end = ci + k + 1;
                out.push_str(&self.buf[..end]);
                self.buf.drain(..end);
                true
            }
            None => {
                out.push_str(&self.buf[..ci]);
                self.buf.drain(..ci);
                self.raw_pass_closing = true;
                false
            }
        }
    }

    /// Add a script path to inject after <head> opens (Phase 3 hooks).
    pub fn add_injection(&mut self, path: &str) {
        self.cfg.injections.push(path.to_string());
    }

    fn enc(&self, url: &str) -> String {
        self.enc_route(url, false, false)
    }

    /// JS string-literal routing (#112): like enc(), but a keyed
    /// route for a directory-shaped destination (path ending in "/")
    /// keeps the last path segment visible after the token. Pages
    /// branch on the tail of such base strings (reCAPTCHA's
    /// enterprise loader appends "api2/" unless its api base ends
    /// with "enterprise/"), and a fully opaque token breaks every
    /// tail check. The split form still routes: recoverPath
    /// (app/src/codec.ts) decodes token(parent) + "/seg/..." back
    /// to parent + "/seg/...". Keyed codec only: recoverPath refuses
    /// legacy tails, so a split legacy route would 404 instead of
    /// decoding.
    fn enc_literal(&self, url: &str) -> String {
        self.enc_route(url, true, false)
    }

    /// Script src/href attr routing (#296 class, the YouTube ytembeds
    /// "base-js" strand): pages locate and validate their own loader
    /// script by the SHAPE of its src path (the ytembeds bootstrap
    /// requires "/_/js/" and "/k=" in the path before it defines
    /// writeEmbed; Google basejs builds chunk URLs by surgery on the
    /// src path). An opaque /zl/<token> route fails every such check,
    /// so the script mint keeps the real path visible:
    /// see enc_script_final.
    fn enc_script(&self, url: &str) -> String {
        self.enc_route(url, false, true)
    }

    /// #499: true when the absolute URL carries userinfo before the
    /// first path, query or fragment byte (scheme://user[:pass]@host).
    /// A @ elsewhere (path, query, fragment) is not userinfo.
    fn userinfo_in_authority(abs: &str) -> bool {
        let Some((_, rest)) = abs.split_once("://") else {
            return false;
        };
        let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        rest[..end].contains("@")
    }

    fn enc_route(&self, url: &str, literal: bool, script: bool) -> String {
        // #529: pass label derived from the caller shape so every
        // funnel (attrs, srcset, ping, style, JS literals, script
        // srcs) records under its own pass with no new parameter.
        let pass: &'static str = if script {
            "script-src"
        } else if literal {
            "js-literal"
        } else {
            "html-url"
        };
        // Already engine-local (nested rewriting): keep as-is. An empty
        // origin matches every URL, so it must not take this branch.
        if !self.cfg.origin.is_empty() && url.starts_with(&self.cfg.origin) {
            // Bug-scout fix: a bare prefix match let a same-suffix
            // host pass as engine-local (https://e.example.evil.com
            // when the engine origin is https://e.example.com); the
            // byte after the origin must be a URL boundary: end,
            // '/', '?' or '#'.
            let rest = &url[self.cfg.origin.len()..];
            if rest.is_empty()
                || rest.starts_with('/')
                || rest.starts_with('?')
                || rest.starts_with('#')
            {
                self.trace_rec(pass, "engine-local");
                return url.to_string();
            }
        }
        // Already-encoded engine route (root-relative, engine-origin-
        // absolute, or target-host-bound): never let resolve() bind a
        // route to the target host and never add another wrap layer
        // (the double-wrap loop, issue #1 finding 4). Unwrap ALL layers
        // and re-emit ONE proper engine route for the innermost
        // destination. Only a decodable http(s) destination counts, so a
        // target page genuinely using the prefix as a plain path still
        // rewrites normally.
        if let Some(innermost) = self.cfg.unwrap_engine_route(url) {
            if innermost.starts_with("http://") || innermost.starts_with("https://") {
                self.trace_rec(pass, "already-routed");
                let (bare, frag) = match innermost.split_once('#') {
                    Some((b, f)) => (b.to_string(), format!("#{}", f)),
                    None => (innermost, String::new()),
                };
                let mut out = self.enc_final(&bare, literal, script);
                out.push_str(&frag);
                return out;
            }
        }
        let abs = resolve(url, &self.base);
        // Fragment-only and empty URLs never reach the network: the
        // browser resolves them against the CURRENT route. Encoding
        // them would manufacture a bare engine-prefix route with no
        // destination at all (issue #12: every same-page anchor link
        // navigated to 404 "zeolite: bad route").
        if abs.is_empty() || abs.starts_with('#') {
            self.trace_rec(pass, "fragment-only");
            return abs;
        }
        // #499: a userinfo-carrying absolute URL (scheme://key@host)
        // is configuration-shaped data, not a navigation sink:
        // Sentry DSNs and credential-bearing config strings are
        // parsed by application JS as written, and an engine route
        // fails those parsers (Invalid Sentry Dsn). JS literals
        // are data until a runtime sink consumes them, and the
        // runtime seams still route the eventual request, so the
        // literal keeps its verbatim value. Only the authority is
        // inspected: an @ in a path or query is not userinfo.
        // HTML attributes and script srcs are browser-owned sinks
        // and keep routing (the literal gate below).
        if literal && Self::userinfo_in_authority(&abs) {
            self.trace_rec(pass, "userinfo-literal");
            return abs;
        }
        // Opaque absolute URLs (data:, blob:, about:, javascript:,
        // mailto:, tel:, or any non-http(s) scheme) never route
        // through the engine: the upstream fetcher cannot honor them
        // and their payload is client-side anyway. resolve() already
        // passes them through; keep them unwrapped so the DOM sees
        // the original value (issue #36: opaque URLs are not
        // double-wrapped).
        if let Some(ci) = abs.find(':') {
            let sch = &abs[..ci];
            if crate::encode::is_scheme(sch)
                && !sch.eq_ignore_ascii_case("http")
                && !sch.eq_ignore_ascii_case("https")
            {
                self.trace_rec(pass, "opaque-scheme");
                return abs;
            }
        }
        // Fragments are client-side only (SVG sprite symbol selection,
        // in-page anchors). They must never become part of the encoded
        // request target: every "#symbol" variant of one sprite is the
        // same network resource. The fragment is re-attached after the
        // engine route so the browser keeps its fragment semantics.
        let (bare, frag) = match abs.split_once('#') {
            Some((b, f)) => (b.to_string(), format!("#{}", f)),
            None => (abs, String::new()),
        };
        let mut out = self.enc_final(&bare, literal, script);
        out.push_str(&frag);
        out
    }

    /// Final encode of a bare destination. JS literals under the
    /// keyed codec keep the last path segment of a directory-shaped
    /// destination visible (#112): see enc_literal.
    fn enc_final(&self, bare: &str, literal: bool, script: bool) -> String {
        if script {
            if let Some(split) = self.enc_script_final(bare) {
                self.trace_rec("script-src", "script-split-routed");
                return split;
            }
            // Legacy codec, bare origin, or a path past the
            // recoverPath cap: the opaque route stays (an honest
            // residual - there is no decodeable split form).
        }
        // #745: gate the split form on literal_split; the opt-out
        // keeps the literal string-identical with the html attribute
        // route for the same destination.
        if literal
            && self.literal_split
            && matches!(self.cfg.codec, crate::encode::Codec::Keyed { .. })
        {
            /* #732/#743: a literal with a non-root path mints the
            CANONICAL origin-token + verbatim-path split (the same
            string the html attribute / script-src pass mints for the
            same destination, since #296). Two mint shapes for one
            destination decode to the same upstream URL but are
            different route strings, so a module fetched through both
            (a vite base literal in a JS chunk vs the script tag in
            the HTML, #743 chat.z.ai) instantiates twice - two React
            copies, Minified React error #321 (invalid hook call).
            Pages also resolve relative URLs against such literals at
            runtime (new URL(entry, base) in module federation,
            #732); against an opaque /j/<token> route, resolution
            replaces the token segment and the result is undecodable,
            so the entry fetch gets the engine HTML shell instead of
            the script and the app never hydrates. The split decodes
            via recoverPath back to origin + path, so resolution
            semantics survive. */
            if let Some(split) = self.enc_literal_final(bare) {
                self.trace_rec("js-literal", "literal-split-routed");
                return split;
            }
            /* #112 fallback: a directory-shaped literal whose full
            path exceeds the recoverPath cap keeps the shorter
            parent-token + "/seg/" split (still decodable, tail
            checks still see the last segment). Root-only
            destinations have no path segment and keep the opaque
            token. */
            if let Some((parent, seg)) = Self::split_dir_dest(bare) {
                let mut o = self.cfg.encode_url(parent);
                o.push('/');
                o.push_str(seg);
                o.push('/');
                self.trace_rec("js-literal", "literal-split-routed");
                return o;
            }
        }
        self.trace_rec(
            if script {
                "script-src"
            } else if literal {
                "js-literal"
            } else {
                "html-url"
            },
            "routed",
        );
        self.cfg.encode_url(bare)
    }

    /// Path-preserving split route for script src/href attributes
    /// (#296 class): the keyed token carries ONLY the origin and the
    /// real path and query ride verbatim after it:
    /// <origin>/zl/<origin-token>/real/path?real=query. The SW decodes
    /// it with recoverPath (token prefix MAC-verified, remainder
    /// appended to the decoded origin) and the fetch merge seam
    /// re-attaches the route search, so no SW-side change is needed;
    /// the same decode already serves the #112 directory-split
    /// literal routes. Keyed codec only: recoverPath refuses legacy
    /// split tails. recoverPath rejects tails over 2048 chars, so a
    /// longer path keeps the opaque route; a destination without a
    /// path keeps it too (no shape to preserve).
    fn enc_script_final(&self, bare: &str) -> Option<String> {
        let (prefix, key) = match &self.cfg.codec {
            crate::encode::Codec::Keyed { prefix, key } => (prefix, key),
            _ => return None,
        };
        let scheme_end = bare.find("://")? + 3;
        let host_end = bare[scheme_end..]
            .find(['/', '?'])
            .map(|i| i + scheme_end)?;
        let origin = &bare[..host_end];
        let rest = &bare[host_end..];
        if !rest.starts_with('/') {
            return None;
        }
        let token = crate::encode::b64u_encode(&crate::encode::keyed_token(key, origin.as_bytes()));
        let path_len = rest.find('?').unwrap_or(rest.len());
        if token.len() + path_len > 2000 {
            return None; // recoverPath cap is 2048; keep headroom
        }
        Some(format!("{}{}{}{}", self.cfg.origin, prefix, token, rest))
    }

    /// #732: path-preserving split for FILE-shaped JS literals under
    /// the keyed codec. Same mint as enc_script_final (origin token +
    /// verbatim path/query), but a root-only destination keeps the
    /// opaque token: there is no path segment for URL resolution to
    /// replace, and a bare "/j/<token>/" tail does not decode.
    fn enc_literal_final(&self, bare: &str) -> Option<String> {
        let scheme_end = bare.find("://")? + 3;
        let host_end = bare[scheme_end..]
            .find(['/', '?'])
            .map(|i| i + scheme_end)?;
        let rest = &bare[host_end..];
        if !rest.starts_with('/') || rest == "/" {
            return None;
        }
        self.enc_script_final(bare)
    }

    /// #554: route a URL-like PREFIX key (an import map key or scope
    /// key ending in "/") into the path-preserving split shape the
    /// keyed codec can decode: the token carries ONLY the origin and
    /// the real path rides verbatim after it, so the prefix stays
    /// visible for the browser prefix matching against page-space
    /// module URLs (script srcs use the same split form). None when
    /// the codec has no split form (a plain Base64Url route hides the
    /// path inside the token, so no route string can prefix-match),
    /// or the key is opaque, carries a query/fragment, or is too
    /// long: the caller keeps the entry verbatim, which never matched
    /// through the engine before either.
    fn enc_split_route(&self, url: &str) -> Option<String> {
        let mut abs = crate::encode::resolve(url, &self.base);
        if let Some(innermost) = self.cfg.unwrap_engine_route(&abs) {
            if innermost.starts_with("http://") || innermost.starts_with("https://") {
                abs = innermost;
            }
        }
        if !abs.starts_with("http://") && !abs.starts_with("https://") {
            return None;
        }
        if abs.contains('#') || abs.contains('?') {
            return None;
        }
        let (prefix, key) = match &self.cfg.codec {
            crate::encode::Codec::Keyed { prefix, key } => (prefix, key),
            _ => return None,
        };
        let scheme_end = abs.find("://")? + 3;
        let host_end = abs[scheme_end..].find('/').map(|i| i + scheme_end)?;
        let origin = &abs[..host_end];
        let rest = &abs[host_end..];
        if rest.len() > 2000 {
            return None; // recoverPath cap is 2048; keep headroom
        }
        let token = crate::encode::b64u_encode(&crate::encode::keyed_token(key, origin.as_bytes()));
        Some(format!("{}{}{}{}", self.cfg.origin, prefix, token, rest))
    }

    /// Split a directory-shaped destination (path ending in "/") into
    /// (parent, last visible path segment): "https://e.com/a/b/" ->
    /// ("https://e.com/a", "b"). None when there is no segment to
    /// keep visible (root-only "/" or empty paths).
    fn split_dir_dest(bare: &str) -> Option<(&str, &str)> {
        let one = bare.strip_suffix('/')?;
        let scheme_end = one.find("://")? + 3;
        let path_start = one[scheme_end..].find('/').map(|i| i + scheme_end)?;
        let seg_slash = one.rfind('/')?;
        if seg_slash < path_start {
            return None;
        }
        Some((&one[..seg_slash], &one[seg_slash + 1..]))
    }

    /// #253 (Xylene): Next.js turbopack chunk registration resolves
    /// its dependency promises by comparing each chunk script RAW
    /// src attribute against TURBOPACK_CHUNK_BASE_PATH (or the
    /// compiled root-relative fallback) plus the chunk relative
    /// path. Routed script srcs are absolute engine routes, so the
    /// comparison never matches, the boot promise never settles and
    /// the app never hydrates - silently, because nothing throws.
    /// Routing the fallback into the path-preserving split form for
    /// the script origin makes base + path byte-equal to the routed
    /// src attribute, so the protocol holds through the engine.
    /// Keyed codec only, like every split mint: recoverPath refuses
    /// legacy tails.
    fn enc_turbopack_base(&self, site_base: &str) -> Option<String> {
        if !site_base.starts_with('/') || site_base.contains(['?', '#']) {
            return None;
        }
        let (prefix, key) = match &self.cfg.codec {
            crate::encode::Codec::Keyed { prefix, key } => (prefix, key),
            _ => return None,
        };
        let mut site = self.base.clone();
        if let Some(innermost) = self.cfg.unwrap_engine_route(&site) {
            if innermost.starts_with("http://") || innermost.starts_with("https://") {
                site = innermost;
            }
        }
        if !site.starts_with("http://") && !site.starts_with("https://") {
            return None;
        }
        let scheme_end = site.find("://")? + 3;
        let host_end = site[scheme_end..].find('/').map(|i| i + scheme_end)?;
        let origin = &site[..host_end];
        let token = crate::encode::b64u_encode(&crate::encode::keyed_token(key, origin.as_bytes()));
        if token.len() + site_base.len() > 2000 {
            return None; // recoverPath cap is 2048; keep headroom
        }
        Some(format!(
            "{}{}{}{}",
            self.cfg.origin, prefix, token, site_base
        ))
    }

    /// Route the root-relative chunk-base literal that follows the
    /// turbopack identifier (the compiled ternary fallback, or a
    /// relative assignment to the same global). The gap between the
    /// identifier and the literal may hold only ternary, assignment
    /// and operator bytes plus identifier runs and complete string
    /// literals, so an unrelated string after a comma, semicolon or
    /// call paren never rewrites. ponytail: byte scan, no AST - the
    /// identifier is a global contract name that survives
    /// minification; the ceiling is a comment or string that happens
    /// to contain the identifier followed by a root-relative
    /// literal, which rewrites harmless text.
    fn turbopack_base_body(&self, js: &str) -> String {
        const NEEDLE: &str = "TURBOPACK_CHUNK_BASE_PATH";
        if !js.contains(NEEDLE) {
            return js.to_string();
        }
        let b = js.as_bytes();
        let word_edge = |c: u8| c.is_ascii_alphanumeric() || c == b'_' || c == b'$';
        let dq = 34u8;
        let sq = 39u8;
        let bs = 92u8;
        let mut out = String::with_capacity(js.len() + 64);
        let mut i = 0usize;
        while let Some(rel) = js[i..].find(NEEDLE) {
            let at = i + rel;
            let end = at + NEEDLE.len();
            if (at > 0 && word_edge(b[at - 1])) || (end < b.len() && word_edge(b[end])) {
                // A longer identifier contains the needle: not the
                // contract global. Resume after the first byte so a
                // later occurrence still scans.
                out.push_str(&js[i..at + 1]);
                i = at + 1;
                continue;
            }
            out.push_str(&js[i..end]);
            i = end;
            // Gap scan: find the first root-relative literal between
            // the identifier and the base, skipping operator bytes,
            // identifier runs and complete non-base literals.
            let mut j = i;
            let mut hit: Option<(usize, usize, u8, String)> = None;
            while j < b.len() && j - i < 256 {
                let c = b[j];
                if c == dq || c == sq {
                    let mut k = j + 1;
                    let mut closed = false;
                    while k < b.len() && k - j <= 512 {
                        let d = b[k];
                        if d == bs {
                            break;
                        }
                        if d == c {
                            closed = true;
                            break;
                        }
                        k += 1;
                    }
                    if !closed {
                        break;
                    }
                    let content = &js[j + 1..k];
                    let routable = content.len() >= 2
                        && content.starts_with('/')
                        && content.is_ascii()
                        && !content.bytes().any(|x| x.is_ascii_whitespace());
                    if routable {
                        if let Some(r) = self.enc_turbopack_base(content) {
                            hit = Some((j, k, c, r));
                            break;
                        }
                    }
                    // Not the base literal: skip over it and keep
                    // scanning the gap.
                    j = k + 1;
                    continue;
                }
                let ok = c.is_ascii_whitespace()
                    || matches!(c, b'?' | b':' | b'=' | b'|' | b'!')
                    || word_edge(c);
                if !ok {
                    break;
                }
                j += 1;
            }
            if let Some((ls, le, q, routed)) = hit {
                out.push_str(&js[i..ls]);
                out.push(q as char);
                out.push_str(&routed);
                out.push(q as char);
                i = le + 1;
            }
        }
        out.push_str(&js[i..]);
        out
    }

    /// One-shot external-script body pass (#46): URL-literal rewriting
    /// plus frame-buster neutralization — the same pipeline inline
    /// <script> bodies get from the Raw state. External script bodies
    /// never enter the HTML tokenizer, so the SW applies this at the
    /// serve seam instead; `self.base` is the script's own URL.
    pub fn rewrite_js_body(&self, js: &str) -> String {
        if !self.cfg.rewrite_js_literals {
            return js.to_string();
        }
        let rewritten = if self.literal_unescape {
            /* #714: per-site escape-aware arm (implies the #618
            relaxation). */
            crate::js::rewrite_script_unescaped(js, &|u| self.enc_literal(u))
        } else if self.origin_pinning_skip {
            crate::js::rewrite_script(js, &|u| self.enc_literal(u))
        } else {
            /* #618: relaxed instance - the literal pass runs even on
            a pinned body. */
            crate::js::rewrite_script_forced(js, &|u| self.enc_literal(u))
        };
        /* #253 (Xylene): route the turbopack chunk-base fallback so
        the runtime raw-src key comparison holds through the engine.
        A pinned body keeps every literal verbatim (#449). */
        let rewritten = if self.origin_pinning_skip && crate::js::has_origin_pinning_regex(js) {
            rewritten
        } else {
            self.turbopack_base_body(&rewritten)
        };
        let neutral = crate::js::antiframe(&rewritten);
        // #525: import.meta.url reads see the module's virtual URL.
        let with_meta = self.meta_body(&neutral);
        // #235: location reads rename to the virtual location global
        // (#236) after the literal and frame-buster passes, so the
        // parse gate sees the final body.
        self.location_body(&with_meta)
    }

    /// #525: the page-realm module URL for import.meta.url reads:
    /// the engine origin carrying the real path/query/fragment;
    /// the host stays opaque (#32/#144 contract).
    fn virtual_module_url(&self, abs: &str) -> Option<String> {
        let scheme_end = abs.find("://")? + 3;
        let host_end = abs[scheme_end..].find('/').map(|i| i + scheme_end)?;
        Some(format!("{}{}", self.cfg.origin, &abs[host_end..]))
    }

    /// #525: replace import.meta.url reads with the module's virtual
    /// URL literal. External bodies carry the script's own URL as the
    /// base; inline modules use the document URL (doc_base, captured
    /// before any <base href> folds it — import.meta is the module
    /// URL, never the folded base).
    fn meta_body(&self, js: &str) -> String {
        if !self.cfg.rewrite_js_literals || !js.contains("import.meta") {
            return js.to_string();
        }
        let Some(v) = self.virtual_module_url(&self.doc_base) else {
            return js.to_string();
        };
        crate::js::meta::rewrite_import_meta_url(js, &v)
    }

    /// Rewrite an iframe srcdoc document (issue #36). The attribute
    /// value reaches the DOM entity-decoded, so the decoded value IS
    /// an HTML document: rewrite it as a nested sub-document with the
    /// same config and the same page base, and let format_attr
    /// re-escape the result on emit. Depth-capped: a srcdoc inside a
    /// srcdoc inside... grows superlinearly, so pathological input
    /// cannot recurse without bound. The sub-document inherits the
    /// bootstrap injection config, which is correct: an about:srcdoc
    /// document is a fresh browsing context that otherwise runs none
    /// of the engine runtime.
    fn rewrite_srcdoc(&self, v: &str) -> String {
        const MAX_SRCDOC_DEPTH: u8 = 4;
        if self.depth >= MAX_SRCDOC_DEPTH {
            return v.to_string();
        }
        let mut sub = Rewriter::new(self.cfg.clone());
        sub.depth = self.depth + 1;
        sub.set_base(&self.base);
        format!("{}{}", sub.process(v), sub.finish())
    }

    /// Rewrite the content attribute of <meta http-equiv=refresh>
    /// (issue #36). Supported forms: "5" (plain reload: untouched),
    /// "5; url=/x", "5;,url=/x", "0; url='x'" (quoted target,
    /// either quote). Anything without a url= part passes through
    /// unchanged; the delay part is preserved as written.
    fn rewrite_refresh_content(&self, v: &str) -> String {
        let Some((delay, tail)) = v.split_once(';') else {
            return v.to_string();
        };
        let t = tail.trim_start();
        let t = t.strip_prefix(',').unwrap_or(t).trim_start();
        if !t.to_ascii_lowercase().starts_with("url") {
            return v.to_string();
        }
        let after = t[3..].trim_start();
        let Some(u) = after.strip_prefix('=') else {
            return v.to_string();
        };
        let u = u.trim();
        let (quote, inner) = match u.as_bytes().first() {
            Some(&b'"') if u.len() > 1 && u.ends_with('"') => (Some('"'), &u[1..u.len() - 1]),
            Some(&b'\'') if u.len() > 1 && u.ends_with('\'') => (Some('\''), &u[1..u.len() - 1]),
            _ => (None, u),
        };
        let inner = inner.trim();
        if inner.is_empty() {
            return v.to_string();
        }
        let new = self.enc(inner);
        match quote {
            Some(q) => format!("{}; url={}{}{}", delay.trim(), q, new, q),
            None => format!("{}; url={}", delay.trim(), new),
        }
    }

    /// Emit bootstrap + injections. Called once, right after <head>
    /// (fallback <html>, final fallback at finish()).
    ///
    /// #431 double-rewrite guard: the tags are emitted with the
    /// engine-origin-ABSOLUTE src, which the engine-local pass keeps
    /// verbatim, so a second pass over already-composed output never
    /// re-wraps the bootstrap as a site route (the page would then load
    /// the SITE's /bootstrap.js and the SPA never boots - the
    /// rewritten-twice blank page). And when the unprocessed remainder
    /// (self.buf at the injection point) already starts with one of our
    /// own tags, that tag is skipped instead of duplicated, so a
    /// re-rewritten document never double-boots.
    fn emit_injections(&mut self) -> String {
        if self.injected {
            return String::new();
        }
        self.injected = true;
        let mut paths: Vec<String> = Vec::new();
        if self.cfg.inject_bootstrap {
            paths.push(self.cfg.bootstrap_path.clone());
        }
        paths.extend(self.cfg.injections.iter().cloned());
        let origin = self.cfg.origin.clone();
        let mut rest = self.buf.trim_start();
        let mut out = String::new();
        for path in &paths {
            let tag_abs = format!("<script src=\"{}{}\"></script>", origin, path);
            let tag_rel = format!("<script src=\"{}\"></script>", path);
            if rest.starts_with(&tag_abs) {
                rest = rest[tag_abs.len()..].trim_start();
            } else if rest.starts_with(&tag_rel) {
                rest = rest[tag_rel.len()..].trim_start();
            } else {
                out.push_str(&tag_abs);
            }
        }
        out
    }

    pub fn process(&mut self, chunk: &str) -> String {
        self.buf.push_str(chunk);
        let mut out = String::with_capacity(self.buf.len());
        loop {
            match self.st {
                St::Text => {
                    match self.buf.find('<') {
                        None => {
                            // Pure text: emit everything now (streaming).
                            out.push_str(&self.buf);
                            self.buf.clear();
                            break;
                        }
                        Some(lt) => {
                            out.push_str(&self.buf[..lt]);
                            self.buf.drain(..lt);
                            match classify_open(&self.buf) {
                                Some((st, name)) => {
                                    self.st = st;
                                    if st == St::Tag {
                                        self.cur_tag = name;
                                    }
                                }
                                None => {
                                    if self.buf.len() < 10 {
                                        break; // '<' near the end: wait for more input
                                    }
                                    // A literal '<' that starts no markup (rare).
                                    out.push('<');
                                    self.buf.remove(0);
                                }
                            }
                        }
                    }
                }
                St::Comment => {
                    // #174: HTML ends comments at "--!>" too;
                    // whichever marker arrives first closes them.
                    if !eat_comment(&mut self.buf, &mut out) {
                        break;
                    }
                    self.st = St::Text;
                }
                St::Doctype => {
                    if !eat_marker(&mut self.buf, &mut out, ">") {
                        break;
                    }
                    self.st = St::Text;
                }
                St::Tag => {
                    // Need the full tag before rewriting attributes.
                    // Hold the buffer in a local so rewriting a tag
                    // can mutate self (<base href> switches the
                    // folding base, issue #36) without borrowing buf.
                    let mut buf = std::mem::take(&mut self.buf);
                    let matched = self.try_rewrite_tag(&buf);
                    match matched {
                        Some((end, rewritten)) => {
                            // #187: the element name comes from the
                            // COMPLETED tag, not whatever partial text
                            // classify_open saw when the tag split
                            // across chunks ("<scr" + "ipt>").
                            let open = !buf.starts_with("</");
                            if open {
                                self.cur_tag = elem_name(&buf[..end]);
                                self.cur_script_js = script_type_is_js(&buf[..end]);
                                self.cur_script_importmap = script_type_is_importmap(&buf[..end]);
                            } else {
                                self.cur_tag.clear();
                            }
                            // #619: track open svg/math subtrees: their
                            // foreign content honors the self-closing
                            // slash on raw-text elements, so a
                            // self-closed script/style there is a
                            // COMPLETE element and raw-text mode must
                            // not wait for a close tag that never
                            // comes. Plain HTML ignores the slash.
                            let name = elem_name(&buf[..end]);
                            if matches!(name.as_str(), "svg" | "math") {
                                if open && !tag_self_closed(&buf[..end]) {
                                    self.foreign_depth += 1;
                                } else if !open && self.foreign_depth > 0 {
                                    self.foreign_depth -= 1;
                                }
                            }
                            // ponytail: no HTML integration points
                            // (foreignObject/desc/title); a raw tag
                            // self-closed inside one misreads as
                            // foreign, add if ever seen in the wild.
                            let foreign_self_closed =
                                open && self.foreign_depth > 0 && tag_self_closed(&buf[..end]);
                            out.push_str(&rewritten);
                            buf.drain(..end);
                            self.buf = buf;
                            let raw = open && is_raw_tag(&self.cur_tag) && !foreign_self_closed;
                            // Inject bootstrap + per-site hooks right after
                            // the opening <head> (fallback: <html>) so they
                            // precede all page scripts.
                            if self.cur_tag == "head" || self.cur_tag == "html" {
                                out.push_str(&self.emit_injections());
                            }
                            if raw {
                                // Raw state needs cur_tag to locate the
                                // close tag and pick the rewrite pass.
                                self.st = St::Raw;
                                self.drop_raw = rewritten.is_empty();
                            } else {
                                self.st = St::Text;
                                self.cur_tag.clear();
                            }
                        }
                        None => {
                            // #624: a tag whose closing ">" never
                            // arrives (an opened quote swallows every
                            // later ">") would be retained forever.
                            // Past the cap give up on the tag: the
                            // retained bytes emit verbatim as text and
                            // the stream resynchronizes from the next
                            // chunk, so retention stays bounded.
                            if buf.len() > TAG_HOLD_CAP {
                                out.push_str(&buf);
                                buf.clear();
                                self.st = St::Text;
                                self.cur_tag.clear();
                                self.trace_rec("tag-hold", "over-cap-text");
                            }
                            self.buf = buf;
                            break; // incomplete tag: wait for more input
                        }
                    }
                }
                St::Raw => {
                    if self.raw_pass {
                        // #456: over-cap element, verbatim passthrough.
                        // A completed close falls through so the
                        // leftover bytes reparse as text in this call.
                        if !self.raw_pass_scan(&mut out) {
                            break;
                        }
                        self.st = St::Text;
                        self.cur_tag.clear();
                        self.raw_pass = false;
                        self.raw_pass_closing = false;
                        continue;
                    }
                    let close = format!("</{}", self.cur_tag);
                    // #188: the match requires a TERMINATED close tag
                    // (whitespace, '/' or '>' after the name): the
                    // string "</scripts" inside a script body never
                    // ends the block.
                    // #339: script raw content has escaped states
                    // per the HTML tokenizer: "<!--" enters escaped,
                    // "<script" inside escaped enters double-escaped,
                    // and a terminated close tag inside double-escaped
                    // returns to escaped without ending the element.
                    // "-->" returns either escaped state to plain data.
                    // The plain search closed at the first
                    // inner </script> of a double-escaped block,
                    // leaving the tail parsed as markup: literal URLs
                    // unrewritten, antiframe skipped.
                    let found = if self.cur_tag == "script" {
                        find_script_close(&self.buf)
                    } else {
                        find_ci_terminated(&self.buf, &close)
                            .and_then(|ci| self.buf[ci..].find('>').map(|k| (ci, ci + k + 1)))
                    };
                    let Some((ci, end)) = found else {
                        if !self.drop_raw && self.buf.len() > RAW_PASS_CAP {
                            // #456: stop retaining an over-cap body
                            // with no close yet: serve it verbatim and
                            // keep scanning for the close in bounded
                            // memory.
                            self.raw_pass = true;
                            self.raw_pass_escaped = false;
                            self.raw_pass_double = false;
                            self.raw_pass_closing = false;
                            self.trace_rec("raw-block", "over-cap-verbatim");
                            self.raw_pass_scan(&mut out);
                        } else {
                            self.trim_drop_raw();
                        }
                        break;
                    };
                    if self.drop_raw {
                        // Blocked element: swallow content + close tag.
                        self.trace_rec("raw-block", "blocked-dropped");
                        self.buf.drain(..end);
                    } else if self.buf.len() > RAW_PASS_CAP {
                        // #456: an over-cap element serves verbatim even
                        // with its close tag at hand: the single-shot
                        // passes would rewrite a body the cap excludes.
                        // The close search already located the exact
                        // element end.
                        out.push_str(&self.buf[..end]);
                        self.buf.drain(..end);
                        self.trace_rec("raw-block", "over-cap-verbatim");
                    } else {
                        let raw = self.buf[..ci].to_string();
                        if self.cur_tag == "script" && self.cur_script_importmap {
                            /* #554: an import map body is JSON data, not
                            JavaScript; its target URLs route exactly the
                            way a script src would (values and URL-like
                            keys), so mapped modules stay engine-routed
                            instead of escaping browser-direct. Invalid
                            JSON passes through unchanged and fails the
                            map with the native error. */
                            let im = importmap::rewrite_importmap(
                                &raw,
                                &|u| self.enc(u),
                                &|u| self.enc_split_route(u),
                                &|u| self.enc_split_route(u),
                            );
                            /* #529: invalid JSON passes through and fails
                            the map natively - recorded as unchanged. */
                            if self.tracing() {
                                self.trace_rec(
                                    "importmap",
                                    if im != raw { "rewritten" } else { "unchanged" },
                                );
                            }
                            out.push_str(&im);
                        } else if self.cur_tag == "style" && self.cfg.rewrite_css {
                            let css_out = css::rewrite_stylesheet(&raw, &|u| self.enc(u));
                            /* #529: block-level decision; per-URL
                            decisions ride the enc seam. */
                            if self.tracing() {
                                self.trace_rec(
                                    "css-block",
                                    if css_out != raw {
                                        "rewritten"
                                    } else {
                                        "unchanged"
                                    },
                                );
                            }
                            out.push_str(&css_out);
                        } else if self.cur_tag == "script"
                            && self.cfg.rewrite_js_literals
                            && self.cur_script_js
                        {
                            // Frame-buster neutralization runs AFTER the
                            // URL-literal pass (same order as the server
                            // engine's pipeline) so folded guards and
                            // navigation sinks apply to the final body.
                            let rewritten = if self.literal_unescape {
                                /* #714: per-site escape-aware arm
                                (implies the #618 relaxation). */
                                crate::js::rewrite_script_unescaped(&raw, &|u| self.enc_literal(u))
                            } else if self.origin_pinning_skip {
                                crate::js::rewrite_script(&raw, &|u| self.enc_literal(u))
                            } else {
                                /* #618: relaxed instance. */
                                crate::js::rewrite_script_forced(&raw, &|u| self.enc_literal(u))
                            };
                            /* #529: fixed-vocabulary decisions; the
                            origin-pin recheck is gated on tracing. */
                            if self.tracing() {
                                if rewritten != raw {
                                    self.trace_rec("js-literal", "rewritten");
                                } else if self.origin_pinning_skip
                                    && crate::js::has_origin_pinning_regex(&raw)
                                {
                                    self.trace_rec("js-literal", "origin-pin-skip");
                                } else {
                                    self.trace_rec("js-literal", "unchanged");
                                }
                            }
                            /* #253 (Xylene): same turbopack chunk-base
                            routing for inline bodies; a pinned body
                            keeps its literals verbatim (#449). */
                            let rewritten = if self.origin_pinning_skip
                                && crate::js::has_origin_pinning_regex(&raw)
                            {
                                rewritten
                            } else {
                                self.turbopack_base_body(&rewritten)
                            };
                            let neutral = crate::js::antiframe(&rewritten);
                            if self.tracing() && neutral != rewritten {
                                self.trace_rec("antiframe", "neutralized");
                            }
                            // #525: inline module bodies get the same
                            // import.meta.url virtualization.
                            let with_meta = self.meta_body(&neutral);
                            // #235: the same globals pass the external
                            // body path runs, on the final body.
                            let with_globals = self.location_body(&with_meta);
                            if self.tracing() && with_globals != with_meta {
                                self.trace_rec("globals", "rewritten");
                            }
                            out.push_str(&with_globals);
                        } else {
                            out.push_str(&raw);
                        }
                        // Emit the close tag verbatim, return to Text.
                        out.push_str(&self.buf[ci..end]);
                        self.buf.drain(..end);
                    }
                    self.st = St::Text;
                    self.drop_raw = false;
                    self.cur_tag.clear();
                }
            }
        }
        out
    }

    /// Flush: emit retained buffer as-is (end of stream).
    pub fn finish(&mut self) -> String {
        let mut out = std::mem::take(&mut self.buf);
        out.push_str(&self.emit_injections());
        self.st = St::Text;
        out
    }

    /// Try to fully parse + rewrite the tag at the start of buf.
