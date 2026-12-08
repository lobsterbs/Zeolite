//! wasm-bindgen entry for the service worker. Streaming: the SW feeds
//! response body chunks in, gets rewritten chunks out.

use crate::config::RewriteConfig;
use crate::encode::Codec;
use crate::html::Rewriter;
use wasm_bindgen::prelude::*;

/// Route scheme selector: "mirror" emits path-mirror routes (/m/...),
/// anything else base64url under the configured prefix, or the keyed
/// opaque codec when a 16-byte route key is passed (#55). The
/// rewriter must emit routes in the scheme the SW decodes: a mirror
/// deployment that gets b64u routes serves links the SW can never
/// decode (#20), and a keyless SW getting keyed routes serves links
/// it can never decode either (#55).
fn codec_for(prefix: String, scheme: String, key: Option<String>) -> Codec {
    if scheme == "mirror" {
        Codec::PathMirror
    } else if let Some(key) = key.as_deref().and_then(crate::encode::parse_key) {
        Codec::Keyed { prefix, key }
    } else {
        Codec::Base64Url { prefix }
    }
}

#[wasm_bindgen]
pub struct JsRewriter {
    inner: Rewriter,
}

#[wasm_bindgen]
impl JsRewriter {
    /// origin: engine origin, e.g. "https://jet.example.com"
    /// base: the real destination URL of the page being rewritten
    /// prefix: codec path prefix (default "/j/")
    /// scheme: route scheme ("mirror" or the b64u default)
    /// key: base64url 16-byte opaque route key (#55); None = legacy
    #[wasm_bindgen(constructor)]
    pub fn new(
        origin: String,
        base: String,
        prefix: String,
        scheme: String,
        key: Option<String>,
    ) -> JsRewriter {
        let cfg = RewriteConfig {
            origin,
            codec: codec_for(prefix, scheme, key),
            ..Default::default()
        };
        let mut inner = Rewriter::new(cfg);
        inner.set_base(&base);
        Self { inner }
    }

    pub fn set_location_policy(&mut self, mode: String, max_bytes: usize) {
        self.inner.set_location_policy(&mode, max_bytes);
    }

    /// #714 gsign-b11: frame mode - keep top/parent location receivers
    /// native (a framed document's embedder reads hit a cross-origin
    /// Window where the renamed symbol read throws SecurityError).
    #[wasm_bindgen(js_name = "set_frame_globals")]
    pub fn set_frame_globals(&mut self, on: bool) {
        self.inner.set_frame_globals(on);
    }

    /// #618: opt out of the #449 origin-pinning literal skip (the
    /// owner page host decided; see app/src/transform.ts).
    pub fn set_origin_pinning_skip(&mut self, on: bool) {
        self.inner.set_origin_pinning_skip(on);
    }

    /// #714: per-site opt-in (siteconfig `js-literal-unescape`): URL
    /// literals carrying JSON-style \uXXXX escapes unescape before the
    /// URL probe (the ds:5 CheckConnection handshake literal on
    /// accounts.google.com). Default off: escaped literals keep the
    /// verbatim bail, byte-identical for every other origin.
    #[wasm_bindgen(js_name = "set_literal_unescape")]
    pub fn set_literal_unescape(&mut self, on: bool) {
        self.inner.set_literal_unescape(on);
    }

    /// #726/#708: per-site eval-rewrite arm (siteconfig
    /// 'eval-rewrite'): wrap bare direct eval call sites.
    #[wasm_bindgen(js_name = "set_eval_rewrite")]
    pub fn set_eval_rewrite(&mut self, on: bool) {
        self.inner.set_eval_rewrite(on);
    }

    /// #745: per-site js-literal-split opt-out (siteconfig
    /// js-literal-split "off"): keep JS URL literals whole-token,
    /// string-identical with the html attribute routes.
    #[wasm_bindgen(js_name = "set_literal_split")]
    pub fn set_literal_split(&mut self, on: bool) {
        self.inner.set_literal_split(on);
    }

    /// #812: per-site antiframe-computed arm (siteconfig
    /// 'antiframe-computed'): fold computed window['top'] reads to
    /// window before the frame-buster pass.
    #[wasm_bindgen(js_name = "set_antiframe_computed")]
    pub fn set_antiframe_computed(&mut self, on: bool) {
        self.inner.set_antiframe_computed(on);
    }

    pub fn rewrite_script(&self, source: String) -> String {
        self.inner.rewrite_js_body(&source)
    }

    pub fn take_location_events(&self) -> String {
        self.inner.take_location_events()
    }

    /// #532: the folded absolute upstream base once the first
    /// <base href> was seen (None when no base element appeared).
    /// The serve seam drains it per chunk and posts the hostless
    /// form to the page so the virtual location view can serve
    /// document.baseURI reads.
    pub fn take_base(&self) -> Option<String> {
        self.inner.effective_base()
    }

    /// Feed one body chunk, get back everything that can be emitted now.
    pub fn process(&mut self, chunk: String) -> String {
        self.inner.process(&chunk)
    }

    /// End of stream: flush retained bytes.
    pub fn finish(&mut self) -> String {
        self.inner.finish()
    }

    /// Phase 3 injection hooks: add a script path injected into <head>
    /// of this page (per-site, userscript-style).
    pub fn add_injection(&mut self, path: String) {
        self.inner.add_injection(&path);
    }

    /// Phase 3 ad/tracker blocking: hosts whose subresource tags are
    /// dropped at rewrite time.
    // js_name matches the add_injection style (snake_case) on the JS side.
    #[wasm_bindgen(js_name = "set_blocked_hosts")]
    pub fn set_blocked_hosts(&mut self, hosts: Vec<String>) {
        self.inner.set_blocked_hosts(hosts);
    }

    /// Opt-in lazy images (host toggle): inject loading=\"lazy\" on
    /// <img> tags that lack one. See RewriteConfig::lazy_images.
    #[wasm_bindgen(js_name = "set_lazy_images")]
    pub fn set_lazy_images(&mut self) {
        self.inner.set_lazy_images();
    }

    /// #529: opt-in token-level decision tracing for this instance
    /// (see trace.rs). Off by default: nothing is recorded and
    /// nothing allocated.
    #[wasm_bindgen(js_name = "set_trace")]
    pub fn set_trace(&mut self, on: bool) {
        self.inner.set_trace(on);
    }

    /// #529: drain this instance's aggregated (pass, decision)
    /// counters as a deterministic JSON array and reset them. Fixed
    /// vocabulary only - no source text or URL ever appears.
    #[wasm_bindgen(js_name = "take_trace")]
    pub fn take_trace(&self) -> String {
        self.inner.take_trace()
    }

    /// #819: arm speculative-prefetch collection for this instance.
    #[wasm_bindgen(js_name = "set_prefetch_collect")]
    pub fn set_prefetch_collect(&mut self, on: bool) {
        self.inner.set_prefetch_collect(on);
    }

    /// #819: drain collected [route, dest-kind] JSON pairs; resets.
    #[wasm_bindgen(js_name = "take_prefetch_urls")]
    pub fn take_prefetch_urls(&self) -> String {
        self.inner.take_prefetch_urls()
    }
}

/// The CSS url() encoder shared by the one-shot pass and the streaming
/// rewriter: engine routes are unwrapped to the innermost destination
/// and re-emitted once, everything else resolves against the stylesheet
/// base and encodes to an engine route (issue #1 finding 4).
fn css_enc(cfg: RewriteConfig, base: String) -> Box<dyn Fn(&str) -> String> {
    Box::new(move |u: &str| -> String {
        // The fragment is client-side and is re-attached after the
        // route, on both the engine-route unwrap branch and the
        // ordinary branch below. Route decoding stops at '#', so the
        // fragment is split from the route part only, never lost.
        let (target, frag) = match u.split_once('#') {
            Some((b, f)) => (b, format!("#{}", f)),
            None => (u, String::new()),
        };
        if let Some(innermost) = cfg.unwrap_engine_route(target) {
            if innermost.starts_with("http://") || innermost.starts_with("https://") {
                let mut out = cfg.encode_url(&innermost);
                out.push_str(&frag);
                return out;
            }
        }
        let abs = crate::encode::resolve(u, &base);
        // #199: fragments are client-side only (SVG sprite symbol
        // selection, in-page anchors): they must never become part of
        // the encoded target - every "#symbol" variant of one sprite
        // is the same network resource. Same invariant as
        // Rewriter::enc_route, which the HTML path already keeps.
        if abs.is_empty() || abs.starts_with('#') {
            return abs;
        }
        let (bare, frag) = match abs.split_once('#') {
            Some((b, f)) => (b.to_string(), format!("#{}", f)),
            None => (abs, String::new()),
        };
        let mut out = cfg.encode_url(&bare);
        out.push_str(&frag);
        out
    })
}

/// #46: one-shot external script body pass for the SW's
/// script-destination seam: URL-literal rewriting + frame-buster
/// neutralization, the same pipeline inline <script> bodies get.
/// Same encoder semantics (engine routes unwrap to the innermost
/// destination, opaque schemes pass through, fragments re-attach);
/// base is the script's own URL.
#[wasm_bindgen(js_name = "rewriteJsBody")]
pub fn rewrite_js_body_export(
    js: String,
    origin: String,
    base: String,
    prefix: String,
    scheme: String,
    key: Option<String>,
) -> String {
    let cfg = RewriteConfig {
        origin,
        codec: codec_for(prefix, scheme, key),
        ..Default::default()
    };
    let mut r = Rewriter::new(cfg);
    r.set_base(&base);
    r.rewrite_js_body(&js)
}

/// #449: does this script body pin its generated URLs with an
/// anchored ^https?: regex? Pinned bodies keep their URL literals
/// verbatim in rewriteJsBody (the loader validates them); the SW
/// records the machine-readable literal-skip reason when this fires.
#[wasm_bindgen(js_name = "hasOriginPinningRegex")]
pub fn has_origin_pinning_regex(js: String) -> bool {
    crate::js::has_origin_pinning_regex(&js)
}

/// #726 (runtime eval virtualization): the location-read rename
/// pass alone, exposed for the page-side eval shim. URL literals,
/// frame-buster passes and every other seam stay untouched - the
/// eval'd program keeps its exact network shape, only location /
/// document.URL reads rename to the __zl view, exactly as a served
/// script body gets them. Fail-closed by construction: the export
/// carries no context to get wrong, and the shim only calls it on
/// sites that opted into virtual origin reporting (#725).
#[wasm_bindgen(js_name = "rewriteGlobals")]
pub fn rewrite_globals_export(js: String) -> String {
    crate::js::globals::rewrite_globals(&js)
}

/// #726 run 17: the frame-realm variant of the globals pass for the
/// page-side eval shim: a subframe realm keeps top/parent.location
/// reads native (frame-detection checks must answer like a real
/// browser: the embedder's location is not this realm's own), while
/// its own location reads rename to __zl exactly as in top mode.
#[wasm_bindgen(js_name = "rewriteGlobalsFrame")]
pub fn rewrite_globals_frame_export(js: String) -> String {
    crate::js::globals::rewrite_globals_frame(&js)
}

/// #708/#714: the sentinel-realm variant for the page-side eval shim:
/// bare top/parent reads rename to the bootstrap's __zlAnc stand-in
/// (window.top/parent are [LegacyUnforgeable] - no defineProperty can
/// shadow them), whose location reports the realm's virtual origin.
/// top.location === location stays false: the stand-in's location is
/// a separate object from __zl (the run-16 frame lie must not return).
#[wasm_bindgen(js_name = "rewriteGlobalsSentinel")]
pub fn rewrite_globals_sentinel_export(js: String) -> String {
    crate::js::globals::rewrite_globals_sentinel(&js)
}

/// One-shot CSS pass for complete strings (style blocks). Standalone
/// stylesheets use the streaming JsCssRewriter below instead.
#[wasm_bindgen(js_name = "rewriteCss")]
pub fn rewrite_css(
    css: String,
    origin: String,
    base: String,
    prefix: String,
    scheme: String,
    key: Option<String>,
) -> String {
    let cfg = RewriteConfig {
        origin,
        codec: codec_for(prefix, scheme, key),
        ..Default::default()
    };
    let enc = css_enc(cfg, base);
    crate::html::css::rewrite_stylesheet(&css, &*enc)
}

/// Streaming CSS rewriter for standalone stylesheet bodies (2.4
/// Bromide): the SW feeds response chunks in, gets rewritten chunks
/// out. No whole-body buffering, so large CSS does not delay first
/// paint, and no document init is injected (CSS is not a document).
#[wasm_bindgen]
pub struct JsCssRewriter {
    inner: crate::html::css::CssRewriter,
}

#[wasm_bindgen]
impl JsCssRewriter {
    #[wasm_bindgen(constructor)]
    pub fn new(
        origin: String,
        base: String,
        prefix: String,
        scheme: String,
        key: Option<String>,
    ) -> JsCssRewriter {
        let cfg = RewriteConfig {
            origin,
            codec: codec_for(prefix, scheme, key),
            ..Default::default()
        };
        Self {
            inner: crate::html::css::CssRewriter::new(css_enc(cfg, base)),
        }
    }

    /// Feed one body chunk, get back everything that can be emitted now.
    pub fn process(&mut self, chunk: String) -> String {
        self.inner.process(&chunk)
    }

    /// End of stream: flush retained bytes.
    pub fn finish(&mut self) -> String {
        self.inner.finish()
    }
}

/// #235 diagnostics: cumulative JS globals-pass counters
/// ("parsed,failed,renamed") for the SW's diag seam.
#[wasm_bindgen(js_name = "globalsStats")]
pub fn globals_stats() -> String {
    crate::js::globals::stats_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// #199: a css url() with a fragment keeps the fragment
    /// client-side: the encoded token never contains it, so every
    /// "#symbol" variant of one sprite stays one network identity.
    #[test]
    fn css_url_fragments_stay_client_side() {
        let cfg = RewriteConfig {
            origin: "https://engine.example.org".into(),
            codec: Codec::Base64Url {
                prefix: "/j/".into(),
            },
            ..Default::default()
        };
        let enc = css_enc(cfg.clone(), "https://site.example/page.html".into());
        let out = enc("sprite.svg#icon");
        let bare = cfg.encode_url("https://site.example/sprite.svg");
        assert_eq!(out, format!("{}#icon", bare));
        // The token never carries the fragment.
        let tok = out.split('#').next().unwrap_or("");
        let tail = tok.rsplit('/').next().unwrap_or("");
        let decoded = crate::encode::b64u_decode(tail)
            .and_then(|b| String::from_utf8(b).ok())
            .unwrap_or_default();
        assert_eq!(decoded, "https://site.example/sprite.svg");
        // Empty and fragment-only values pass through untouched.
        assert_eq!(enc(""), "");
        assert_eq!(enc("#frag"), "#frag");
    }

    /// #199 regression: the streaming CSS path (JsCssRewriter's engine)
    /// must keep fragments client-side at every chunk split, both for
    /// a plain sprite reference and for an already-encoded engine route
    /// carrying a fragment (the unwrap branch must re-attach it).
    #[test]
    fn css_url_fragments_hold_across_every_chunk_split() {
        let cfg = RewriteConfig {
            origin: "https://engine.example.org".into(),
            codec: Codec::Base64Url {
                prefix: "/j/".into(),
            },
            ..Default::default()
        };
        let route = cfg.encode_url("https://site.example/sprite.svg");
        let css = format!(
            "a{{fill:url(sprite.svg#icon)}}b{{fill:url( 'sprite.svg#other' )}}c{{fill:url({}#pre)}}",
            route
        );
        let expect = format!(
            "a{{fill:url('{route}#icon')}}b{{fill:url('{route}#other')}}c{{fill:url('{route}#pre')}}"
        );
        let enc_factory = || css_enc(cfg.clone(), "https://site.example/page.css".into());
        let one_shot = crate::html::css::rewrite_stylesheet(&css, &*enc_factory());
        assert_eq!(one_shot, expect, "one-shot pass");
        for (i, _) in css.char_indices().filter(|&(i, _)| i > 0) {
            let (a, b) = css.split_at(i);
            let mut r = crate::html::css::CssRewriter::new(enc_factory());
            let mut out = r.process(a);
            out.push_str(&r.process(b));
            out.push_str(&r.finish());
            assert_eq!(out, expect, "split at {}", i);
        }
    }
}
