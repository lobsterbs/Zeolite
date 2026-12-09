use crate::config::RewriteConfig;
use crate::encode::Codec;
use crate::html::Rewriter;
use wasm_bindgen::prelude::*;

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

    #[wasm_bindgen(js_name = "set_frame_globals")]
    pub fn set_frame_globals(&mut self, on: bool) {
        self.inner.set_frame_globals(on);
    }

    pub fn set_origin_pinning_skip(&mut self, on: bool) {
        self.inner.set_origin_pinning_skip(on);
    }

    #[wasm_bindgen(js_name = "set_literal_unescape")]
    pub fn set_literal_unescape(&mut self, on: bool) {
        self.inner.set_literal_unescape(on);
    }

    #[wasm_bindgen(js_name = "set_eval_rewrite")]
    pub fn set_eval_rewrite(&mut self, on: bool) {
        self.inner.set_eval_rewrite(on);
    }

    #[wasm_bindgen(js_name = "set_literal_split")]
    pub fn set_literal_split(&mut self, on: bool) {
        self.inner.set_literal_split(on);
    }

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

    pub fn take_base(&self) -> Option<String> {
        self.inner.effective_base()
    }

    pub fn process(&mut self, chunk: String) -> String {
        self.inner.process(&chunk)
    }

    pub fn finish(&mut self) -> String {
        self.inner.finish()
    }

    pub fn add_injection(&mut self, path: String) {
        self.inner.add_injection(&path);
    }

    #[wasm_bindgen(js_name = "set_blocked_hosts")]
    pub fn set_blocked_hosts(&mut self, hosts: Vec<String>) {
        self.inner.set_blocked_hosts(hosts);
    }

    #[wasm_bindgen(js_name = "set_lazy_images")]
    pub fn set_lazy_images(&mut self) {
        self.inner.set_lazy_images();
    }

    #[wasm_bindgen(js_name = "set_trace")]
    pub fn set_trace(&mut self, on: bool) {
        self.inner.set_trace(on);
    }

    #[wasm_bindgen(js_name = "take_trace")]
    pub fn take_trace(&self) -> String {
        self.inner.take_trace()
    }

    #[wasm_bindgen(js_name = "set_prefetch_collect")]
    pub fn set_prefetch_collect(&mut self, on: bool) {
        self.inner.set_prefetch_collect(on);
    }

    #[wasm_bindgen(js_name = "take_prefetch_urls")]
    pub fn take_prefetch_urls(&self) -> String {
        self.inner.take_prefetch_urls()
    }
}

fn css_enc(cfg: RewriteConfig, base: String) -> Box<dyn Fn(&str) -> String> {
    Box::new(move |u: &str| -> String {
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

#[wasm_bindgen(js_name = "hasOriginPinningRegex")]
pub fn has_origin_pinning_regex(js: String) -> bool {
    crate::js::has_origin_pinning_regex(&js)
}

#[wasm_bindgen(js_name = "rewriteGlobals")]
pub fn rewrite_globals_export(js: String) -> String {
    crate::js::globals::rewrite_globals(&js)
}

#[wasm_bindgen(js_name = "rewriteGlobalsFrame")]
pub fn rewrite_globals_frame_export(js: String) -> String {
    crate::js::globals::rewrite_globals_frame(&js)
}

#[wasm_bindgen(js_name = "rewriteGlobalsSentinel")]
pub fn rewrite_globals_sentinel_export(js: String) -> String {
    crate::js::globals::rewrite_globals_sentinel(&js)
}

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

    pub fn process(&mut self, chunk: String) -> String {
        self.inner.process(&chunk)
    }

    pub fn finish(&mut self) -> String {
        self.inner.finish()
    }
}

#[wasm_bindgen(js_name = "globalsStats")]
pub fn globals_stats() -> String {
    crate::js::globals::stats_string()
}

#[cfg(test)]
mod tests {
    use super::*;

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
