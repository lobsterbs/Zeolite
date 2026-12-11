pub mod css;
pub mod importmap;
pub mod url_attrs;

use crate::config::RewriteConfig;
use crate::encode::resolve;

const DROP_RAW_CAP: usize = 256 * 1024;

const RAW_PASS_CAP: usize = 2 * 1024 * 1024;

const TAG_HOLD_CAP: usize = 256 * 1024;
const PREFETCH_MAX: usize = 512;

fn json_str_into(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

const RAW_PASS_CARRY: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum St {
    Text,
    Tag,
    Raw,
    Comment,
    Doctype,
}

const BLOCKABLE: &[&str] = &[
    "script", "img", "iframe", "link", "source", "video", "audio", "embed", "track", "object",
];

pub struct Rewriter {
    location_events: std::cell::RefCell<Vec<&'static str>>,
    cfg: RewriteConfig,
    base: String,
    doc_base: String,
    st: St,
    buf: String,
    cur_tag: String,
    cur_script_js: bool,
    cur_script_importmap: bool,
    drop_raw: bool,
    foreign_depth: usize,
    injected: bool,
    base_seen: bool,
    depth: u8,
    raw_pass: bool,
    raw_pass_escaped: bool,
    raw_pass_double: bool,
    raw_pass_closing: bool,
    raw_hint: Option<(usize, bool, bool)>,
    trace: std::cell::RefCell<Option<crate::trace::TraceAgg>>,
    origin_pinning_skip: bool,
    literal_unescape: bool,
    eval_rewrite: bool,
    literal_split: bool,
    antiframe_computed: bool,
    prefetch_collect: bool,
    prefetch: std::cell::RefCell<Vec<String>>,
    prefetch_seen: std::cell::RefCell<std::collections::HashSet<String>>,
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
            raw_hint: None,
            trace: std::cell::RefCell::new(None),
            origin_pinning_skip: true,
            literal_unescape: false,
            eval_rewrite: false,
            literal_split: true,
            antiframe_computed: false,
            prefetch_collect: false,
            prefetch: std::cell::RefCell::new(Vec::new()),
            prefetch_seen: std::cell::RefCell::new(std::collections::HashSet::new()),
        }
    }

    pub fn set_location_policy(&mut self, mode: &str, max_bytes: usize) {
        if !matches!(mode, "legacy" | "hybrid" | "off") {
            return;
        }
        self.cfg.rewrite_globals = mode != "off";
        self.cfg.location_event_attributes = mode == "legacy";
        self.cfg.location_max_bytes = max_bytes.clamp(1, crate::js::globals::MAX_BYTES);
    }

    pub fn set_frame_globals(&mut self, on: bool) {
        self.cfg.frame_globals = on;
    }

    pub fn set_origin_pinning_skip(&mut self, on: bool) {
        self.origin_pinning_skip = on;
    }

    pub fn set_literal_unescape(&mut self, on: bool) {
        self.literal_unescape = on;
    }

    pub fn set_eval_rewrite(&mut self, on: bool) {
        self.eval_rewrite = on;
    }

    pub fn set_literal_split(&mut self, on: bool) {
        self.literal_split = on;
    }

    pub fn set_antiframe_computed(&mut self, on: bool) {
        self.antiframe_computed = on;
    }

    pub fn set_prefetch_collect(&mut self, on: bool) {
        self.prefetch_collect = on;
        if !on {
            self.prefetch.borrow_mut().clear();
            self.prefetch_seen.borrow_mut().clear();
        }
    }

    pub fn take_prefetch_urls(&self) -> String {
        let items = std::mem::take(&mut *self.prefetch.borrow_mut());
        self.prefetch_seen.borrow_mut().clear();
        let mut out = String::with_capacity(2 + items.iter().map(String::len).sum::<usize>());
        out.push('[');
        for (i, it) in items.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str(it);
        }
        out.push(']');
        out
    }

    fn collect_prefetch(
        &self,
        tag: &str,
        attr: &str,
        link_rel: &str,
        link_as: &str,
        orig: &str,
        emitted: &str,
    ) {
        let dest = if tag == "script" && matches!(attr, "src" | "href") {
            "script"
        } else if tag == "link" && attr == "href" {
            let rel = link_rel.to_ascii_lowercase();
            let has = |t: &str| rel.split_whitespace().any(|w| w == t);
            if has("stylesheet") {
                "style"
            } else if has("modulepreload") {
                "modulepreload"
            } else if has("preload") {
                match link_as.trim().to_ascii_lowercase().as_str() {
                    "script" => "script",
                    "style" => "style",
                    "image" => "image",
                    "font" => "font",
                    "audio" => "audio",
                    "video" => "video",
                    "track" => "track",
                    "worker" | "sharedworker" => "worker",
                    "fetch" | "" => "",
                    _ => return,
                }
            } else if has("icon")
                || has("shortcut")
                || has("apple-touch-icon")
                || has("apple-touch-icon-precomposed")
            {
                "image"
            } else {
                return;
            }
        } else {
            return;
        };
        if self.cfg.origin.is_empty() {
            return;
        }
        let bare = emitted.split('#').next().unwrap_or(emitted);
        let abs = resolve(bare, &self.cfg.origin);
        if !abs.starts_with(&self.cfg.origin) {
            return;
        }
        match self.cfg.unwrap_engine_route(&abs) {
            Some(inner) if inner != abs => {}
            _ => return,
        }
        let abs_dest = resolve(orig, &self.base);
        if !abs_dest.starts_with("http://") && !abs_dest.starts_with("https://") {
            return;
        }
        if self.cfg.is_blocked(&abs_dest) {
            return;
        }
        let key = format!("{}\u{1}{}", abs, dest);
        if self.prefetch_seen.borrow().contains(&key) {
            return;
        }
        let mut buf = self.prefetch.borrow_mut();
        if buf.len() >= PREFETCH_MAX {
            return;
        }
        self.prefetch_seen.borrow_mut().insert(key);
        let mut pair = String::with_capacity(abs.len() + dest.len() + 8);
        pair.push('[');
        json_str_into(&abs, &mut pair);
        pair.push(',');
        json_str_into(dest, &mut pair);
        pair.push(']');
        buf.push(pair);
    }

    pub fn set_trace(&mut self, on: bool) {
        *self.trace.borrow_mut() = if on {
            Some(crate::trace::TraceAgg::default())
        } else {
            None
        };
    }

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
            crate::js::globals::rewrite_with_reason_frame(
                js,
                self.cfg.location_max_bytes,
                self.cfg.frame_globals,
                false,
            )
        } else {
            (js.to_owned(), "disabled")
        };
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

    pub fn set_base(&mut self, base: &str) {
        self.base = base.to_string();

        // re-set must not move the module base.
        if self.doc_base.is_empty() {
            self.doc_base = base.to_string();
        }
    }

    pub fn set_blocked_hosts(&mut self, hosts: Vec<String>) {
        self.cfg.block_hosts = hosts;
    }

    pub fn set_lazy_images(&mut self) {
        self.cfg.lazy_images = true;
    }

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
                && b.get(i + needle.len())
                    .is_some_and(|c| matches!(c, b' ' | b'\t' | b'\n' | 0x0c | b'\r' | b'/' | b'>'))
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

    pub fn add_injection(&mut self, path: &str) {
        self.cfg.injections.push(path.to_string());
    }

    fn enc(&self, url: &str) -> String {
        self.enc_route(url, false, false)
    }

    fn literal_pass(&self, js: &str) -> String {
        let enc = |u: &str| self.enc_literal(u);
        if self.literal_unescape {
            if self.literal_split {
                crate::js::rewrite_script_unescaped(js, &enc)
            } else {
                crate::js::rewrite_script_unescaped_bases(js, &enc)
            }
        } else if self.origin_pinning_skip {
            if self.literal_split {
                crate::js::rewrite_script(js, &enc)
            } else {
                crate::js::rewrite_script_bases(js, &enc)
            }
        } else if self.literal_split {
            crate::js::rewrite_script_forced(js, &enc)
        } else {
            crate::js::rewrite_script_forced_bases(js, &enc)
        }
    }

    fn enc_literal(&self, url: &str) -> String {
        self.enc_route(url, true, false)
    }

    fn enc_script(&self, url: &str) -> String {
        self.enc_route(url, false, true)
    }

    fn userinfo_in_authority(abs: &str) -> bool {
        let Some((_, rest)) = abs.split_once("://") else {
            return false;
        };
        let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        rest[..end].contains("@")
    }

    fn origin_only_literal(url: &str) -> bool {
        let t = url.trim();
        let rest = if let Some(ci) = t.find(':') {
            let sch = &t[..ci];
            if !crate::encode::is_scheme(sch)
                || !(sch.eq_ignore_ascii_case("http") || sch.eq_ignore_ascii_case("https"))
            {
                return false;
            }
            match t[ci + 1..].strip_prefix("//") {
                Some(r) => r,
                None => return false,
            }
        } else {
            match t.strip_prefix("//") {
                Some(r) => r,
                None => return false,
            }
        };
        !rest.contains(['/', '?', '#'])
    }

    fn enc_route(&self, url: &str, literal: bool, script: bool) -> String {
        // attrs, srcset, ping, style, JS literals and scripts funnel here
        let pass: &'static str = if script {
            "script-src"
        } else if literal {
            "js-literal"
        } else {
            "html-url"
        };
        // Already engine-local (nested rewriting): keep as-is. An empty

        if !self.cfg.origin.is_empty() && url.starts_with(&self.cfg.origin) {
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

        // rewrites normally.
        if let Some(innermost) = self.cfg.unwrap_engine_route(url) {
            if innermost != url
                && (innermost.starts_with("http://") || innermost.starts_with("https://"))
            {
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
        let mut abs = resolve(url, &self.base);
        // literals concat raw; keep an origin-only literal slash-free
        if literal && abs.ends_with('/') && Self::origin_only_literal(url) {
            abs.pop();
        }
        if abs.is_empty() || abs.starts_with('#') {
            self.trace_rec(pass, "fragment-only");
            return abs;
        }

        // fails those parsers (Invalid Sentry Dsn). JS literals

        if literal && Self::userinfo_in_authority(&abs) {
            self.trace_rec(pass, "userinfo-literal");
            return abs;
        }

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
        // fragments stay client-side (SVG sprite symbol selection)
        let (bare, frag) = match abs.split_once('#') {
            Some((b, f)) => (b.to_string(), format!("#{}", f)),
            None => (abs, String::new()),
        };
        let mut out = self.enc_final(&bare, literal, script);
        out.push_str(&frag);
        out
    }

    fn enc_final(&self, bare: &str, literal: bool, script: bool) -> String {
        if script {
            if let Some(split) = self.enc_script_final(bare) {
                self.trace_rec("script-src", "script-split-routed");
                return split;
            }
        }
        if literal
            && self.literal_split
            && matches!(self.cfg.codec, crate::encode::Codec::Keyed { .. })
        {
            if let Some(split) = self.enc_literal_final(bare) {
                self.trace_rec("js-literal", "literal-split-routed");
                return split;
            }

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
                out.push_str(&js[i..at + 1]);
                i = at + 1;
                continue;
            }
            out.push_str(&js[i..end]);
            i = end;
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

    pub fn rewrite_js_body(&self, js: &str) -> String {
        if !self.cfg.rewrite_js_literals {
            return js.to_string();
        }
        let rewritten = self.literal_pass(js);

        let rewritten = if self.origin_pinning_skip && crate::js::has_origin_pinning_regex(js) {
            rewritten
        } else {
            self.turbopack_base_body(&rewritten)
        };
        let neutral = if self.cfg.frame_globals {
            if self.antiframe_computed {
                crate::js::antiframe_frame(&crate::js::antiframe_computed(&rewritten))
            } else {
                crate::js::antiframe_frame(&rewritten)
            }
        } else if self.antiframe_computed {
            crate::js::antiframe(&crate::js::antiframe_computed(&rewritten))
        } else {
            crate::js::antiframe(&rewritten)
        };
        // import.meta.url reads see the module's virtual URL.
        let with_meta = self.meta_body(&neutral);
        self.location_body(&with_meta)
    }

    fn virtual_module_url(&self, abs: &str) -> Option<String> {
        let scheme_end = abs.find("://")? + 3;
        let host_end = abs[scheme_end..].find('/').map(|i| i + scheme_end)?;
        Some(format!("{}{}", self.cfg.origin, &abs[host_end..]))
    }

    fn meta_body(&self, js: &str) -> String {
        if !self.cfg.rewrite_js_literals || !js.contains("import.meta") {
            return js.to_string();
        }
        let Some(v) = self.virtual_module_url(&self.doc_base) else {
            return js.to_string();
        };
        crate::js::meta::rewrite_import_meta_url(js, &v)
    }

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
        const SLICE: usize = 32 * 1024;
        if chunk.len() <= SLICE {
            return self.process_slice(chunk);
        }
        let mut out = String::with_capacity(chunk.len());
        let mut rest = chunk;
        while !rest.is_empty() {
            let mut n = SLICE.min(rest.len());
            while !rest.is_char_boundary(n) {
                n += 1;
            }
            out.push_str(&self.process_slice(&rest[..n]));
            rest = &rest[n..];
        }
        out
    }

    fn process_slice(&mut self, chunk: &str) -> String {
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
                                    let n = literal_lt_run(&self.buf);
                                    if n == 0 {
                                        break; // '<' near the end: wait for more input
                                    }
                                    out.push_str(&self.buf[..n]);
                                    self.buf.drain(..n);
                                }
                            }
                        }
                    }
                }
                St::Comment => {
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

                    let mut buf = std::mem::take(&mut self.buf);
                    let matched = self.try_rewrite_tag(&buf);
                    match matched {
                        Some((end, rewritten)) => {
                            let open = !buf.starts_with("</");
                            if open {
                                self.cur_tag = elem_name(&buf[..end]);
                                self.cur_script_js = script_type_is_js(&buf[..end]);
                                self.cur_script_importmap = script_type_is_importmap(&buf[..end]);
                            } else {
                                self.cur_tag.clear();
                            }
                            let name = elem_name(&buf[..end]);
                            if matches!(name.as_str(), "svg" | "math") {
                                if open && !tag_self_closed(&buf[..end]) {
                                    self.foreign_depth += 1;
                                } else if !open && self.foreign_depth > 0 {
                                    self.foreign_depth -= 1;
                                }
                            }
                            let foreign_self_closed =
                                open && self.foreign_depth > 0 && tag_self_closed(&buf[..end]);
                            out.push_str(&rewritten);
                            buf.drain(..end);
                            self.buf = buf;
                            let raw = open && is_raw_tag(&self.cur_tag) && !foreign_self_closed;
                            if self.cur_tag == "head" || self.cur_tag == "html" {
                                out.push_str(&self.emit_injections());
                            }
                            if raw {
                                self.st = St::Raw;
                                self.drop_raw = rewritten.is_empty();
                            } else {
                                self.st = St::Text;
                                self.cur_tag.clear();
                            }
                        }
                        None => {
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
                    let hint = self.raw_hint.take();
                    let mut next_hint = None;
                    let found = if self.cur_tag == "script" {
                        let from = hint.map_or(ScriptScan::default(), |(i, escaped, double)| {
                            ScriptScan { i, escaped, double }
                        });
                        let (f, st) = scan_script_close(&self.buf, from);
                        next_hint = Some((st.i, st.escaped, st.double));
                        f
                    } else {
                        let from = hint.map_or(0, |h| h.0);
                        match find_ci_terminated_from(&self.buf, &close, from) {
                            Some(ci) => match self.buf[ci..].find('>') {
                                Some(k) => Some((ci, ci + k + 1)),
                                None => {
                                    // Close seen, its '>' not yet: resume here.
                                    next_hint = Some((ci, false, false));
                                    None
                                }
                            },
                            None => {
                                next_hint = Some((
                                    self.buf.len().saturating_sub(close.len()),
                                    false,
                                    false,
                                ));
                                None
                            }
                        }
                    };
                    let Some((ci, end)) = found else {
                        if !self.drop_raw && self.buf.len() > RAW_PASS_CAP {
                            self.raw_pass = true;
                            self.raw_pass_escaped = false;
                            self.raw_pass_double = false;
                            self.raw_pass_closing = false;
                            self.trace_rec("raw-block", "over-cap-verbatim");
                            self.raw_pass_scan(&mut out);
                        } else {
                            self.trim_drop_raw();
                            if !self.drop_raw {
                                self.raw_hint = next_hint;
                            }
                        }
                        break;
                    };
                    if self.drop_raw {
                        // Blocked element: swallow content + close tag.
                        self.trace_rec("raw-block", "blocked-dropped");
                        self.buf.drain(..end);
                    } else if self.buf.len() > RAW_PASS_CAP {
                        out.push_str(&self.buf[..end]);
                        self.buf.drain(..end);
                        self.trace_rec("raw-block", "over-cap-verbatim");
                    } else {
                        let raw = self.buf[..ci].to_string();
                        if self.cur_tag == "script" && self.cur_script_importmap {
                            let im = importmap::rewrite_importmap(
                                &raw,
                                &|u| self.enc(u),
                                &|u| self.enc_split_route(u),
                                &|u| self.enc_split_route(u),
                            );

                            if self.tracing() {
                                self.trace_rec(
                                    "importmap",
                                    if im != raw { "rewritten" } else { "unchanged" },
                                );
                            }
                            out.push_str(&im);
                        } else if self.cur_tag == "style" && self.cfg.rewrite_css {
                            let css_out = css::rewrite_stylesheet(&raw, &|u| self.enc(u));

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
                            let rewritten = self.literal_pass(&raw);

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

                            let rewritten = if self.origin_pinning_skip
                                && crate::js::has_origin_pinning_regex(&raw)
                            {
                                rewritten
                            } else {
                                self.turbopack_base_body(&rewritten)
                            };
                            let neutral = if self.cfg.frame_globals {
                                if self.antiframe_computed {
                                    crate::js::antiframe_frame(&crate::js::antiframe_computed(
                                        &rewritten,
                                    ))
                                } else {
                                    crate::js::antiframe_frame(&rewritten)
                                }
                            } else if self.antiframe_computed {
                                crate::js::antiframe(&crate::js::antiframe_computed(&rewritten))
                            } else {
                                crate::js::antiframe(&rewritten)
                            };
                            if self.tracing() && neutral != rewritten {
                                self.trace_rec("antiframe", "neutralized");
                            }
                            let with_meta = self.meta_body(&neutral);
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

    pub fn finish(&mut self) -> String {
        let mut out = std::mem::take(&mut self.buf);
        out.push_str(&self.emit_injections());
        self.st = St::Text;
        self.raw_hint = None;
        out
    }

    fn try_rewrite_tag(&mut self, buf: &str) -> Option<(usize, String)> {
        let bytes = buf.as_bytes();
        let mut i = 1; // past '<'
        if i < bytes.len() && bytes[i] == b'/' {
            i += 1;
        }

        let mut quote: Option<u8> = None;
        let mut prev = b'x'; // any non-'=' starter
        while i < bytes.len() {
            let b = bytes[i];
            match quote {
                Some(q) => {
                    if b == q {
                        quote = None;
                    }
                }
                None => {
                    if (b == b'"' || b == b'\'') && prev == b'=' {
                        quote = Some(b);
                    } else if b == b'>' {
                        break;
                    }
                }
            }
            prev = b;
            i += 1;
        }
        if i >= bytes.len() {
            return None; // no closing '>' yet
        }
        let end = i + 1; // include '>'
        let rewritten = self.rewrite_single_tag(&buf[..end]);
        Some((end, rewritten))
    }

    fn rewrite_single_tag(&mut self, raw: &str) -> String {
        let name_end = raw[1..]
            .find(|c: char| c.is_ascii_whitespace() || c == '>' || c == '/')
            .map(|i| i + 1)
            .unwrap_or(raw.len());
        let name = raw[1..name_end].to_ascii_lowercase();
        let mut out = String::with_capacity(raw.len() + 64);
        out.push('<');
        out.push_str(&raw[1..name_end]);
        let mut rest = &raw[name_end..];
        let close_tag = raw.starts_with("</");

        let mut is_csp_meta = false;
        let mut is_refresh = false;
        if name == "meta" {
            let mut scan = rest;
            while let Some(a) = next_attr(scan, true) {
                if a.name.eq_ignore_ascii_case("http-equiv") {
                    if let Some(val) = a.value.as_deref() {
                        let v = val.trim().to_ascii_lowercase();
                        if v == "refresh" {
                            is_refresh = true;
                        } else if v == "content-security-policy"
                            || v == "content-security-policy-report-only"
                        {
                            is_csp_meta = true;
                        }
                    }
                }
                scan = &scan[a.consumed..];
            }
        }
        if is_csp_meta {
            self.trace_rec("csp-meta", "stripped");
            return String::new();
        }

        let mut is_brs_preload = false;

        let mut link_rel = String::new();
        let mut link_as = String::new();
        if name == "link" {
            let mut scan = rest;
            let mut rel_preload = false;
            let mut bundle_brs = false;
            while let Some(a) = next_attr(scan, true) {
                if a.name.eq_ignore_ascii_case("rel") {
                    if let Some(val) = a.value.as_deref() {
                        if val
                            .split_whitespace()
                            .any(|w| w.eq_ignore_ascii_case("preload"))
                        {
                            rel_preload = true;
                        }
                        link_rel = val.to_string();
                    }
                } else if a.name.eq_ignore_ascii_case("as") {
                    if let Some(val) = a.value.as_deref() {
                        link_as = val.to_string();
                    }
                } else if a.name.eq_ignore_ascii_case("data-bundle") {
                    if let Some(val) = a.value.as_deref() {
                        if val.trim().eq_ignore_ascii_case("brs") {
                            bundle_brs = true;
                        }
                    }
                }
                scan = &scan[a.consumed..];
            }
            is_brs_preload = rel_preload && bundle_brs;
        }
        let mut first_url: Option<String> = None;
        let mut has_loading = false;
        while let Some(attr) = next_attr(rest, !close_tag) {
            let Attr {
                consumed,
                lead_ws,
                name: attr_name,
                value: attr_value,
                quote,
            } = attr;
            let lower = attr_name.to_ascii_lowercase();
            if lower == "loading" {
                has_loading = true;
            }
            if lower == "integrity" {
                rest = &rest[consumed..];
                continue;
            }
            match attr_value {
                Some(v) => {
                    let v = decode_entities(&v);
                    if url_attrs::is_url_attr(&name, &lower) && first_url.is_none() {
                        // Remember the first URL for the block decision.
                        first_url = Some(resolve(&v, &self.base));
                    }
                    let newv = if lower == "srcset" || lower == "imagesrcset" {
                        Some(url_attrs::rewrite_srcset(&v, &|u| self.enc(u)))
                    } else if lower == "srcdoc" && name == "iframe" {
                        let s = self.rewrite_srcdoc(&v);
                        if self.tracing() {
                            self.trace_rec(
                                "srcdoc",
                                if s != v { "rewritten" } else { "unchanged" },
                            );
                        }
                        Some(s)
                    } else if name == "meta" && lower == "content" && is_refresh {
                        Some(self.rewrite_refresh_content(&v))
                    } else if lower == "ping" && (name == "a" || name == "area") {
                        // ping is a space-separated URL list.
                        Some(
                            v.split_whitespace()
                                .map(|u| self.enc(u))
                                .collect::<Vec<_>>()
                                .join(" "),
                        )
                    } else if url_attrs::is_svg_paint_attr(&name, &lower) {
                        Some(url_attrs::rewrite_svg_paint(&v, &|u| self.enc(u)))
                    } else if lower == "style" && self.cfg.rewrite_css {
                        Some(css::rewrite_stylesheet(&v, &|u| self.enc(u)))
                    } else if url_attrs::is_url_attr(&name, &lower) {
                        if (is_brs_preload && lower == "href")
                            || (name == "script"
                                && matches!(lower.as_str(), "src" | "href")
                                && url_attrs::is_challenge_script_src(&resolve(&v, &self.base)))
                        {
                            None
                        } else {
                            let mut e =
                                if name == "script" && matches!(lower.as_str(), "src" | "href") {
                                    self.enc_script(&v)
                                } else {
                                    self.enc(&v)
                                };

                            if name == "script" && lower == "src" && !e.contains('#') {
                                let abs = resolve(&v, &self.base);

                                let engine_local = !self.cfg.origin.is_empty()
                                    && abs.starts_with(&self.cfg.origin)
                                    && matches!(
                                        abs[self.cfg.origin.len()..].chars().next(),
                                        None | Some('/') | Some('?') | Some('#')
                                    );
                                if !engine_local {
                                    let dest = self.cfg.unwrap_engine_route(&abs).unwrap_or(abs);
                                    if let Some(seg) = last_path_segment(&dest) {
                                        if !route_visible_tail(&self.cfg, &e).contains(seg) {
                                            e.push('#');
                                            e.push_str(seg);
                                        }
                                    }
                                }
                            }
                            if name == "base" && lower == "href" && !self.base_seen {
                                let folded = resolve(&v, &self.base);
                                let folded = match self.cfg.decode_engine_route(&folded) {
                                    Some(inner) => inner,
                                    None => folded,
                                };
                                if folded.starts_with("http://") || folded.starts_with("https://") {
                                    self.base = folded;
                                    self.base_seen = true;
                                }
                            }

                            if self.prefetch_collect {
                                self.collect_prefetch(&name, &lower, &link_rel, &link_as, &v, &e);
                            }
                            Some(e)
                        }
                    } else if is_event_attr(&lower) && self.cfg.rewrite_js_literals {
                        let inline = crate::js::rewrite_inline(&v, &|u| self.enc_literal(u));
                        let neutral = if self.cfg.frame_globals {
                            crate::js::antiframe_frame(&inline)
                        } else {
                            crate::js::antiframe(&inline)
                        };
                        Some(
                            if self.cfg.rewrite_globals && self.cfg.location_event_attributes {
                                if self.cfg.frame_globals {
                                    crate::js::globals::rewrite_with_reason_frame(
                                        &neutral,
                                        self.cfg.location_max_bytes,
                                        true,
                                        false,
                                    )
                                    .0
                                } else {
                                    crate::js::globals::rewrite_globals(&neutral)
                                }
                            } else {
                                neutral
                            },
                        )
                    } else {
                        None
                    };
                    out.push_str(&lead_ws);
                    out.push_str(&format_attr(
                        &attr_name,
                        newv.as_deref().unwrap_or(&v),
                        quote,
                    ));
                }
                None => {
                    out.push_str(&lead_ws);
                    out.push_str(attr_name.trim_end());
                }
            }
            rest = &rest[consumed..];
        }
        if BLOCKABLE.contains(&name.as_str()) {
            if let Some(url) = &first_url {
                if self.cfg.is_blocked(url) {
                    return String::new();
                }
            }
        }

        // injected lazy loading defers off-screen images
        if self.cfg.lazy_images && name == "img" && !has_loading {
            out.push_str(" loading=\"lazy\"");
        }
        out.push_str(rest);
        out
    }
}

fn route_visible_tail<'a>(cfg: &RewriteConfig, route: &'a str) -> &'a str {
    let prefix_len = match &cfg.codec {
        crate::encode::Codec::Base64Url { prefix } => prefix.len(),
        crate::encode::Codec::Keyed { prefix, .. } => prefix.len(),
        crate::encode::Codec::PathMirror => 3, // "/m/"
    };
    let start = cfg.origin.len() + prefix_len;
    if route.len() <= start {
        return "";
    }
    match route[start..].find('/') {
        Some(i) => &route[start + i..],
        None => "",
    }
}

fn last_path_segment(abs: &str) -> Option<&str> {
    let bare = abs.split(['#', '?']).next().unwrap_or(abs);
    let auth = bare.find("://")? + 3;
    let path_start = bare[auth..].find('/')? + auth;
    let seg = bare[path_start..].rsplit('/').next()?;
    if seg.is_empty() {
        None
    } else {
        Some(seg)
    }
}

fn classify_open(buf: &str) -> Option<(St, String)> {
    let b = buf.as_bytes();
    if b.len() < 2 {
        return None;
    }
    if b[1] == b'!' {
        if buf.starts_with("<!--") {
            return Some((St::Comment, String::new()));
        }

        if buf.len() < 4 && "<!--".starts_with(buf) {
            return None;
        }
        return Some((St::Doctype, String::new()));
    }
    if b[1] == b'/' {
        return Some((St::Tag, String::new())); // close tags pass through Tag state
    }
    if b[1].is_ascii_alphabetic() {
        let name: String = buf[1..]
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .collect::<String>()
            .to_ascii_lowercase();
        return Some((St::Tag, name));
    }
    None
}

fn script_type_value(tag: &str) -> Option<String> {
    let tag = tag.strip_prefix('<').unwrap_or(tag);
    let name_end = tag
        .find(|c: char| c.is_ascii_whitespace() || c == '/' || c == '>')
        .unwrap_or(tag.len());
    let mut rest = &tag[name_end..];
    while let Some(attr) = next_attr(rest, true) {
        if attr.name.eq_ignore_ascii_case("type") {
            let decoded = decode_entities(attr.value.as_deref().unwrap_or(""));
            let lower = decoded.to_ascii_lowercase();
            return Some(lower.split(';').next().unwrap_or("").trim().to_string());
        }
        rest = &rest[attr.consumed..];
    }
    None
}

fn script_type_is_js(tag: &str) -> bool {
    match script_type_value(tag) {
        None => true,
        Some(value) => matches!(
            value.as_str(),
            "" | "module"
                | "text/javascript"
                | "application/javascript"
                | "application/x-javascript"
                | "text/ecmascript"
                | "application/ecmascript"
                | "text/jscript"
                | "text/livescript"
        ),
    }
}

fn script_type_is_importmap(tag: &str) -> bool {
    matches!(script_type_value(tag), Some(v) if v == "importmap")
}

fn elem_name(tag: &str) -> String {
    let t = tag.strip_prefix('<').unwrap_or(tag);
    let t = t.strip_prefix('/').unwrap_or(t);
    t.chars()
        .take_while(|c| c.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_lowercase()
}

fn tag_self_closed(raw: &str) -> bool {
    let name_end = raw[1..]
        .find(|c: char| c.is_ascii_whitespace() || c == '>' || c == '/')
        .map(|i| i + 1)
        .unwrap_or(raw.len());
    let mut rest = &raw[name_end..];
    while let Some(a) = next_attr(rest, true) {
        rest = &rest[a.consumed..];
    }
    rest.trim_start().starts_with("/>")
}

fn is_raw_tag(tag: &str) -> bool {
    // RCDATA/RAWTEXT tags: emit their content verbatim
    matches!(
        tag,
        "script" | "style" | "title" | "textarea" | "iframe" | "noembed" | "xmp"
    )
}

fn is_event_attr(attr: &str) -> bool {
    attr.starts_with("on") && attr.len() > 2
}

fn starts_ci(b: &[u8], needle: &[u8]) -> bool {
    b.len() >= needle.len() && b[..needle.len()].eq_ignore_ascii_case(needle)
}

fn literal_lt_run(buf: &str) -> usize {
    let mut pos = 0;
    while pos < buf.len() && classify_open(&buf[pos..]).is_none() && buf.len() - pos >= 10 {
        pos = buf[pos + 1..].find('<').map_or(buf.len(), |p| pos + 1 + p);
    }
    pos
}

#[derive(Default, Clone, Copy)]
struct ScriptScan {
    i: usize,
    escaped: bool,
    double: bool,
}

#[cfg(test)]
fn find_script_close(buf: &str) -> Option<(usize, usize)> {
    scan_script_close(buf, ScriptScan::default()).0
}

fn scan_script_close(buf: &str, mut st: ScriptScan) -> (Option<(usize, usize)>, ScriptScan) {
    let b = buf.as_bytes();
    while st.i < b.len() {
        if b.len() - st.i < 9 {
            break;
        }
        let i = st.i;
        if !st.escaped && starts_ci(&b[i..], b"<!--") {
            st.escaped = true;
            st.i += 4;
            continue;
        }
        if st.escaped
            && !st.double
            && starts_ci(&b[i..], b"<script")
            && b.get(i + 7)
                .is_some_and(|c| matches!(c, b' ' | b'\t' | b'\n' | 0x0c | b'\r' | b'/' | b'>'))
        {
            st.double = true;
            st.i += 7;
            continue;
        }
        if st.escaped && starts_ci(&b[i..], b"-->") {
            st.double = false;
            st.escaped = false;
            st.i += 3;
            continue;
        }
        if starts_ci(&b[i..], b"</script") {
            let after = i + 8;
            if after < b.len()
                && matches!(b[after], b' ' | b'\t' | b'\n' | 0x0c | b'\r' | b'/' | b'>')
            {
                if st.double {
                    st.double = false;
                    st.i = after;
                    continue;
                }
                return match buf[after..].find('>') {
                    Some(k) => (Some((i, after + k + 1)), st),
                    // '>' not here yet: resume at this tag.
                    None => (None, st),
                };
            }
        }
        st.i += 1;
    }
    (None, st)
}

fn find_ci_terminated_from(hay: &str, needle: &str, from: usize) -> Option<usize> {
    let h = hay.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() || h.len() < n.len() || from > h.len() - n.len() {
        return None;
    }
    (from..=h.len() - n.len()).find(|&i| {
        h[i..i + n.len()].eq_ignore_ascii_case(n)
            && match h.get(i + n.len()) {
                Some(&b) => matches!(b, b' ' | b'\t' | b'\n' | b'\x0c' | b'\r' | b'/' | b'>'),
                None => false,
            }
    })
}

fn eat_marker(buf: &mut String, out: &mut String, marker: &str) -> bool {
    if let Some(i) = buf.find(marker) {
        out.push_str(&buf[..i + marker.len()]);
        buf.drain(..i + marker.len());
        true
    } else {
        let keep = marker.len().saturating_sub(1);
        let cut = buf.len().saturating_sub(keep);
        out.push_str(&buf[..cut]);
        buf.drain(..cut);
        false
    }
}

fn eat_comment(buf: &mut String, out: &mut String) -> bool {
    let end = ["-->", "--!>"]
        .iter()
        .filter_map(|m| buf.find(*m).map(|i| i + m.len()))
        .min();
    if let Some(end) = end {
        out.push_str(&buf[..end]);
        buf.drain(..end);
        return true;
    }

    let keep = 3; // longest partial marker: "--!" (for "--!>")
    let mut cut = buf.len().saturating_sub(keep);
    while cut > 0 && !buf.is_char_boundary(cut) {
        cut -= 1;
    }
    out.push_str(&buf[..cut]);
    buf.drain(..cut);
    false
}

struct Attr {
    consumed: usize,
    lead_ws: String,
    name: String,
    value: Option<String>,
    quote: Option<char>,
}

fn next_attr(s: &str, fold_slash: bool) -> Option<Attr> {
    let trimmed = s.trim_start();
    let mut lead_ws = s[..s.len() - trimmed.len()].to_string();
    let src_ws = lead_ws.len();
    if trimmed.is_empty() || trimmed.starts_with('>') || trimmed.starts_with("/>") {
        return None;
    }

    // fold_slash = false for close tags.
    let sep = usize::from(fold_slash && trimmed.starts_with('/'));
    let trimmed = &trimmed[sep..];

    // tag name and attribute do not fuse (`<imgsrc=`).
    if sep == 1 && lead_ws.is_empty() {
        lead_ws.push(' ');
    }
    // Name runs to '=', whitespace, or '>'.

    // close-tag syntax; splitting there would consume nothing.
    let name_end = trimmed
        .char_indices()
        .find(|&(i, c)| c == '=' || c.is_ascii_whitespace() || c == '>' || (c == '/' && i > 0))
        .map_or(trimmed.len(), |(i, _)| i);
    let name = trimmed[..name_end].to_string();
    let rest = &trimmed[name_end..];
    let after_ws = rest.trim_start();
    if after_ws.starts_with('=') {
        let eq = name_end + (rest.len() - after_ws.len()) + 1;
        let vrest = &trimmed[eq..];
        let vstart = vrest.trim_start();
        let ws = vrest.len() - vstart.len();
        let (val, consumed_v, quote) = if vstart.starts_with('"') || vstart.starts_with('\'') {
            let q = vstart.as_bytes()[0] as char;
            // Value not closed yet.
            let i = vstart[1..].find(q)?;
            (vstart[1..1 + i].to_string(), ws + 1 + i + 1, Some(q))
        } else {
            let end = vstart
                .find(|c: char| c.is_ascii_whitespace() || c == '>')
                .unwrap_or(vstart.len());
            (vstart[..end].to_string(), ws + end, None)
        };
        let consumed = src_ws + sep + eq + consumed_v;
        return Some(Attr {
            consumed,
            lead_ws,
            name,
            value: Some(val),
            quote,
        });
    }
    // Boolean attribute (no value).
    let consumed = src_ws + sep + name_end;
    Some(Attr {
        consumed,
        lead_ws,
        name,
        value: None,
        quote: None,
    })
}

const NAMED_ENTITIES: &[(&str, char)] = &[
    ("&#39;", '\u{27}'),
    ("&AElig;", '\u{c6}'),
    ("&Aacute;", '\u{c1}'),
    ("&Acirc;", '\u{c2}'),
    ("&Agrave;", '\u{c0}'),
    ("&Alpha;", '\u{391}'),
    ("&Aring;", '\u{c5}'),
    ("&Atilde;", '\u{c3}'),
    ("&Auml;", '\u{c4}'),
    ("&Beta;", '\u{392}'),
    ("&Ccedil;", '\u{c7}'),
    ("&Chi;", '\u{3a7}'),
    ("&Dagger;", '\u{2021}'),
    ("&Delta;", '\u{394}'),
    ("&ETH;", '\u{d0}'),
    ("&Eacute;", '\u{c9}'),
    ("&Ecirc;", '\u{ca}'),
    ("&Egrave;", '\u{c8}'),
    ("&Epsilon;", '\u{395}'),
    ("&Eta;", '\u{397}'),
    ("&Euml;", '\u{cb}'),
    ("&Gamma;", '\u{393}'),
    ("&Iacute;", '\u{cd}'),
    ("&Icirc;", '\u{ce}'),
    ("&Igrave;", '\u{cc}'),
    ("&Iota;", '\u{399}'),
    ("&Iuml;", '\u{cf}'),
    ("&Kappa;", '\u{39a}'),
    ("&Lambda;", '\u{39b}'),
    ("&Mu;", '\u{39c}'),
    ("&Ntilde;", '\u{d1}'),
    ("&Nu;", '\u{39d}'),
    ("&OElig;", '\u{152}'),
    ("&Oacute;", '\u{d3}'),
    ("&Ocirc;", '\u{d4}'),
    ("&Ograve;", '\u{d2}'),
    ("&Omega;", '\u{3a9}'),
    ("&Omicron;", '\u{39f}'),
    ("&Oslash;", '\u{d8}'),
    ("&Otilde;", '\u{d5}'),
    ("&Ouml;", '\u{d6}'),
    ("&Phi;", '\u{3a6}'),
    ("&Pi;", '\u{3a0}'),
    ("&Prime;", '\u{2033}'),
    ("&Psi;", '\u{3a8}'),
    ("&Rho;", '\u{3a1}'),
    ("&Scaron;", '\u{160}'),
    ("&Sigma;", '\u{3a3}'),
    ("&THORN;", '\u{de}'),
    ("&Tau;", '\u{3a4}'),
    ("&Theta;", '\u{398}'),
    ("&Uacute;", '\u{da}'),
    ("&Ucirc;", '\u{db}'),
    ("&Ugrave;", '\u{d9}'),
    ("&Upsilon;", '\u{3a5}'),
    ("&Uuml;", '\u{dc}'),
    ("&Xi;", '\u{39e}'),
    ("&Yacute;", '\u{dd}'),
    ("&Yuml;", '\u{178}'),
    ("&Zeta;", '\u{396}'),
    ("&aacute;", '\u{e1}'),
    ("&acirc;", '\u{e2}'),
    ("&acute;", '\u{b4}'),
    ("&aelig;", '\u{e6}'),
    ("&agrave;", '\u{e0}'),
    ("&alefsym;", '\u{2135}'),
    ("&alpha;", '\u{3b1}'),
    ("&amp;", '\u{26}'),
    ("&and;", '\u{2227}'),
    ("&ang;", '\u{2220}'),
    ("&apos;", '\u{27}'),
    ("&aring;", '\u{e5}'),
    ("&asymp;", '\u{2248}'),
    ("&atilde;", '\u{e3}'),
    ("&auml;", '\u{e4}'),
    ("&bdquo;", '\u{201e}'),
    ("&beta;", '\u{3b2}'),
    ("&brvbar;", '\u{a6}'),
    ("&bull;", '\u{2022}'),
    ("&cap;", '\u{2229}'),
    ("&ccedil;", '\u{e7}'),
    ("&cedil;", '\u{b8}'),
    ("&cent;", '\u{a2}'),
    ("&chi;", '\u{3c7}'),
    ("&circ;", '\u{2c6}'),
    ("&clubs;", '\u{2663}'),
    ("&colon;", ':'),
    ("&cong;", '\u{2245}'),
    ("&copy;", '\u{a9}'),
    ("&crarr;", '\u{21b5}'),
    ("&cup;", '\u{222a}'),
    ("&curren;", '\u{a4}'),
    ("&dArr;", '\u{21d3}'),
    ("&dagger;", '\u{2020}'),
    ("&darr;", '\u{2193}'),
    ("&deg;", '\u{b0}'),
    ("&delta;", '\u{3b4}'),
    ("&diams;", '\u{2666}'),
    ("&divide;", '\u{f7}'),
    ("&eacute;", '\u{e9}'),
    ("&ecirc;", '\u{ea}'),
    ("&egrave;", '\u{e8}'),
    ("&empty;", '\u{2205}'),
    ("&emsp;", '\u{2003}'),
    ("&ensp;", '\u{2002}'),
    ("&epsilon;", '\u{3b5}'),
    ("&equiv;", '\u{2261}'),
    ("&eta;", '\u{3b7}'),
    ("&eth;", '\u{f0}'),
    ("&euml;", '\u{eb}'),
    ("&euro;", '\u{20ac}'),
    ("&exist;", '\u{2203}'),
    ("&fnof;", '\u{192}'),
    ("&forall;", '\u{2200}'),
    ("&frac12;", '\u{bd}'),
    ("&frac14;", '\u{bc}'),
    ("&frac34;", '\u{be}'),
    ("&frasl;", '\u{2044}'),
    ("&gamma;", '\u{3b3}'),
    ("&ge;", '\u{2265}'),
    ("&gt;", '\u{3e}'),
    ("&hArr;", '\u{21d4}'),
    ("&harr;", '\u{2194}'),
    ("&hearts;", '\u{2665}'),
    ("&hellip;", '\u{2026}'),
    ("&iacute;", '\u{ed}'),
    ("&icirc;", '\u{ee}'),
    ("&iexcl;", '\u{a1}'),
    ("&igrave;", '\u{ec}'),
    ("&image;", '\u{2111}'),
    ("&infin;", '\u{221e}'),
    ("&int;", '\u{222b}'),
    ("&iota;", '\u{3b9}'),
    ("&iquest;", '\u{bf}'),
    ("&isin;", '\u{2208}'),
    ("&iuml;", '\u{ef}'),
    ("&kappa;", '\u{3ba}'),
    ("&lArr;", '\u{21d0}'),
    ("&lambda;", '\u{3bb}'),
    ("&lang;", '\u{2329}'),
    ("&laquo;", '\u{ab}'),
    ("&larr;", '\u{2190}'),
    ("&lceil;", '\u{2308}'),
    ("&ldquo;", '\u{201c}'),
    ("&le;", '\u{2264}'),
    ("&lfloor;", '\u{230a}'),
    ("&lowast;", '\u{2217}'),
    ("&loz;", '\u{25ca}'),
    ("&lrm;", '\u{200e}'),
    ("&lsaquo;", '\u{2039}'),
    ("&lsquo;", '\u{2018}'),
    ("&lt;", '\u{3c}'),
    ("&macr;", '\u{af}'),
    ("&mdash;", '\u{2014}'),
    ("&micro;", '\u{b5}'),
    ("&middot;", '\u{b7}'),
    ("&minus;", '\u{2212}'),
    ("&mu;", '\u{3bc}'),
    ("&nabla;", '\u{2207}'),
    ("&nbsp;", '\u{a0}'),
    ("&ndash;", '\u{2013}'),
    ("&ne;", '\u{2260}'),
    ("&ni;", '\u{220b}'),
    ("&not;", '\u{ac}'),
    ("&notin;", '\u{2209}'),
    ("&nsub;", '\u{2284}'),
    ("&ntilde;", '\u{f1}'),
    ("&nu;", '\u{3bd}'),
    ("&num;", '#'),
    ("&oacute;", '\u{f3}'),
    ("&ocirc;", '\u{f4}'),
    ("&oelig;", '\u{153}'),
    ("&ograve;", '\u{f2}'),
    ("&oline;", '\u{203e}'),
    ("&omega;", '\u{3c9}'),
    ("&omicron;", '\u{3bf}'),
    ("&oplus;", '\u{2295}'),
    ("&or;", '\u{2228}'),
    ("&ordf;", '\u{aa}'),
    ("&ordm;", '\u{ba}'),
    ("&oslash;", '\u{f8}'),
    ("&otilde;", '\u{f5}'),
    ("&otimes;", '\u{2297}'),
    ("&ouml;", '\u{f6}'),
    ("&para;", '\u{b6}'),
    ("&part;", '\u{2202}'),
    ("&permil;", '\u{2030}'),
    ("&perp;", '\u{22a5}'),
    ("&phi;", '\u{3c6}'),
    ("&pi;", '\u{3c0}'),
    ("&piv;", '\u{3d6}'),
    ("&plusmn;", '\u{b1}'),
    ("&pound;", '\u{a3}'),
    ("&prime;", '\u{2032}'),
    ("&prod;", '\u{220f}'),
    ("&prop;", '\u{221d}'),
    ("&psi;", '\u{3c8}'),
    ("&quot;", '\u{22}'),
    ("&rArr;", '\u{21d2}'),
    ("&radic;", '\u{221a}'),
    ("&rang;", '\u{232a}'),
    ("&raquo;", '\u{bb}'),
    ("&rarr;", '\u{2192}'),
    ("&rceil;", '\u{2309}'),
    ("&rdquo;", '\u{201d}'),
    ("&real;", '\u{211c}'),
    ("&reg;", '\u{ae}'),
    ("&rfloor;", '\u{230b}'),
    ("&rho;", '\u{3c1}'),
    ("&rlm;", '\u{200f}'),
    ("&rsaquo;", '\u{203a}'),
    ("&rsquo;", '\u{2019}'),
    ("&sbquo;", '\u{201a}'),
    ("&scaron;", '\u{161}'),
    ("&sdot;", '\u{22c5}'),
    ("&sect;", '\u{a7}'),
    ("&shy;", '\u{ad}'),
    ("&sigma;", '\u{3c3}'),
    ("&sigmaf;", '\u{3c2}'),
    ("&sim;", '\u{223c}'),
    ("&sol;", '/'),
    ("&spades;", '\u{2660}'),
    ("&sub;", '\u{2282}'),
    ("&sube;", '\u{2286}'),
    ("&sum;", '\u{2211}'),
    ("&sup;", '\u{2283}'),
    ("&sup1;", '\u{b9}'),
    ("&sup2;", '\u{b2}'),
    ("&sup3;", '\u{b3}'),
    ("&supe;", '\u{2287}'),
    ("&szlig;", '\u{df}'),
    ("&tau;", '\u{3c4}'),
    ("&there4;", '\u{2234}'),
    ("&theta;", '\u{3b8}'),
    ("&thetasym;", '\u{3d1}'),
    ("&thinsp;", '\u{2009}'),
    ("&thorn;", '\u{fe}'),
    ("&tilde;", '\u{2dc}'),
    ("&times;", '\u{d7}'),
    ("&trade;", '\u{2122}'),
    ("&uArr;", '\u{21d1}'),
    ("&uacute;", '\u{fa}'),
    ("&uarr;", '\u{2191}'),
    ("&ucirc;", '\u{fb}'),
    ("&ugrave;", '\u{f9}'),
    ("&uml;", '\u{a8}'),
    ("&upsih;", '\u{3d2}'),
    ("&upsilon;", '\u{3c5}'),
    ("&uuml;", '\u{fc}'),
    ("&weierp;", '\u{2118}'),
    ("&xi;", '\u{3be}'),
    ("&yacute;", '\u{fd}'),
    ("&yen;", '\u{a5}'),
    ("&yuml;", '\u{ff}'),
    ("&zeta;", '\u{3b6}'),
    ("&zwj;", '\u{200d}'),
    ("&zwnj;", '\u{200c}'),
];

const LEGACY_ENTITIES: &[(&str, char)] = &[
    ("&Aacute", '\u{c1}'),
    ("&aacute", '\u{e1}'),
    ("&Acirc", '\u{c2}'),
    ("&acirc", '\u{e2}'),
    ("&acute", '\u{b4}'),
    ("&AElig", '\u{c6}'),
    ("&aelig", '\u{e6}'),
    ("&Agrave", '\u{c0}'),
    ("&agrave", '\u{e0}'),
    ("&AMP", '\u{26}'),
    ("&amp", '\u{26}'),
    ("&Aring", '\u{c5}'),
    ("&aring", '\u{e5}'),
    ("&Atilde", '\u{c3}'),
    ("&atilde", '\u{e3}'),
    ("&Auml", '\u{c4}'),
    ("&auml", '\u{e4}'),
    ("&brvbar", '\u{a6}'),
    ("&Ccedil", '\u{c7}'),
    ("&ccedil", '\u{e7}'),
    ("&cedil", '\u{b8}'),
    ("&cent", '\u{a2}'),
    ("&COPY", '\u{a9}'),
    ("&copy", '\u{a9}'),
    ("&curren", '\u{a4}'),
    ("&deg", '\u{b0}'),
    ("&divide", '\u{f7}'),
    ("&Eacute", '\u{c9}'),
    ("&eacute", '\u{e9}'),
    ("&Ecirc", '\u{ca}'),
    ("&ecirc", '\u{ea}'),
    ("&Egrave", '\u{c8}'),
    ("&egrave", '\u{e8}'),
    ("&ETH", '\u{d0}'),
    ("&eth", '\u{f0}'),
    ("&Euml", '\u{cb}'),
    ("&euml", '\u{eb}'),
    ("&frac12", '\u{bd}'),
    ("&frac14", '\u{bc}'),
    ("&frac34", '\u{be}'),
    ("&GT", '\u{3e}'),
    ("&gt", '\u{3e}'),
    ("&Iacute", '\u{cd}'),
    ("&iacute", '\u{ed}'),
    ("&Icirc", '\u{ce}'),
    ("&icirc", '\u{ee}'),
    ("&iexcl", '\u{a1}'),
    ("&Igrave", '\u{cc}'),
    ("&igrave", '\u{ec}'),
    ("&iquest", '\u{bf}'),
    ("&Iuml", '\u{cf}'),
    ("&iuml", '\u{ef}'),
    ("&laquo", '\u{ab}'),
    ("&LT", '\u{3c}'),
    ("&lt", '\u{3c}'),
    ("&macr", '\u{af}'),
    ("&micro", '\u{b5}'),
    ("&middot", '\u{b7}'),
    ("&nbsp", '\u{a0}'),
    ("&not", '\u{ac}'),
    ("&Ntilde", '\u{d1}'),
    ("&ntilde", '\u{f1}'),
    ("&Oacute", '\u{d3}'),
    ("&oacute", '\u{f3}'),
    ("&Ocirc", '\u{d4}'),
    ("&ocirc", '\u{f4}'),
    ("&Ograve", '\u{d2}'),
    ("&ograve", '\u{f2}'),
    ("&ordf", '\u{aa}'),
    ("&ordm", '\u{ba}'),
    ("&Oslash", '\u{d8}'),
    ("&oslash", '\u{f8}'),
    ("&Otilde", '\u{d5}'),
    ("&otilde", '\u{f5}'),
    ("&Ouml", '\u{d6}'),
    ("&ouml", '\u{f6}'),
    ("&para", '\u{b6}'),
    ("&plusmn", '\u{b1}'),
    ("&pound", '\u{a3}'),
    ("&QUOT", '\u{22}'),
    ("&quot", '\u{22}'),
    ("&raquo", '\u{bb}'),
    ("&REG", '\u{ae}'),
    ("&reg", '\u{ae}'),
    ("&sect", '\u{a7}'),
    ("&shy", '\u{ad}'),
    ("&sup1", '\u{b9}'),
    ("&sup2", '\u{b2}'),
    ("&sup3", '\u{b3}'),
    ("&szlig", '\u{df}'),
    ("&THORN", '\u{de}'),
    ("&thorn", '\u{fe}'),
    ("&times", '\u{d7}'),
    ("&Uacute", '\u{da}'),
    ("&uacute", '\u{fa}'),
    ("&Ucirc", '\u{db}'),
    ("&ucirc", '\u{fb}'),
    ("&Ugrave", '\u{d9}'),
    ("&ugrave", '\u{f9}'),
    ("&uml", '\u{a8}'),
    ("&Uuml", '\u{dc}'),
    ("&uuml", '\u{fc}'),
    ("&Yacute", '\u{dd}'),
    ("&yacute", '\u{fd}'),
    ("&yen", '\u{a5}'),
    ("&yuml", '\u{ff}'),
];

fn decode_numeric(s: &str) -> Option<(char, usize)> {
    let b = s.as_bytes();
    if b.len() < 4 || b[0] != b'&' || b[1] != b'#' {
        return None;
    }
    let (radix, start) = if b[2] == b'x' || b[2] == b'X' {
        (16, 3)
    } else {
        (10, 2)
    };
    let hex = radix == 16;
    let mut end = start;
    while end < b.len() && (b[end].is_ascii_digit() || (hex && b[end].is_ascii_hexdigit())) {
        end += 1;
    }
    if end == start {
        return None;
    }
    let cp = u32::from_str_radix(&s[start..end], radix).ok()?;
    let len = if b.get(end) == Some(&b';') {
        end + 1
    } else {
        end
    };
    Some((char::from_u32(cp)?, len))
}

fn decode_entities(s: &str) -> String {
    let Some(first) = s.find('&') else {
        return s.to_string();
    };
    let mut out = String::with_capacity(s.len());
    out.push_str(&s[..first]);
    let mut rest = &s[first..];
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        let tail = &rest[i..];
        let mut consumed: Option<usize> = None;
        for (ent, ch) in NAMED_ENTITIES {
            if tail.strip_prefix(ent).is_some() {
                out.push(*ch);
                consumed = Some(ent.len());
                break;
            }
        }
        if consumed.is_none() {
            // is NOT a reference ("&copy2" and "&lt=5" stay as-is).
            for (ent, ch) in LEGACY_ENTITIES {
                if tail.strip_prefix(ent).is_some() {
                    let guarded = tail
                        .as_bytes()
                        .get(ent.len())
                        .is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'=');
                    if !guarded {
                        out.push(*ch);
                        consumed = Some(ent.len());
                    }
                    break;
                }
            }
        }
        if consumed.is_none() {
            if let Some((ch, len)) = decode_numeric(tail) {
                out.push(ch);
                consumed = Some(len);
            }
        }
        match consumed {
            Some(len) => rest = &tail[len..],
            None => {
                out.push('&');
                rest = &tail[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

fn format_attr(name: &str, value: &str, quote: Option<char>) -> String {
    let name = name.trim_end();

    // values re-escape angle brackets; embedded quotes force quoting
    let needs_quote = value
        .chars()
        .any(|c| c.is_ascii_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | '`' | '=' | '&'));
    let quote = match quote {
        Some(q) => Some(q),
        None if needs_quote => Some('"'),
        None => None,
    };
    match quote {
        Some('"') => format!(
            "{}=\"{}\"",
            name,
            value
                .replace('&', "&amp;")
                .replace('"', "&quot;")
                .replace('<', "&lt;")
                .replace('>', "&gt;")
        ),
        Some('\'') => format!(
            "{}='{}'",
            name,
            value
                .replace('&', "&amp;")
                .replace('\'', "&#39;")
                .replace('<', "&lt;")
                .replace('>', "&gt;")
        ),
        _ => format!("{}={}", name, value),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_huge_chunk_matches_small_chunks_and_is_not_quadratic() {
        let unit = "<div class=\"c\"><a href=\"/p/1\">h\u{e9}llo \u{4e16}\u{754c}</a><img src=\"/i.png\"></div>\n";
        let doc = unit.repeat(40_000);
        let run = |chunk: usize| {
            let mut r = Rewriter::new(cfg());
            r.set_base("https://example.com/");
            let mut out = String::new();
            let mut i = 0;
            while i < doc.len() {
                let mut e = (i + chunk).min(doc.len());
                while !doc.is_char_boundary(e) {
                    e += 1;
                }
                out.push_str(&r.process(&doc[i..e]));
                i = e;
            }
            out.push_str(&r.finish());
            out
        };
        let t = std::time::Instant::now();
        let whole = run(usize::MAX / 2);

        assert!(t.elapsed().as_secs() < 20, "{:?}", t.elapsed());
        assert_eq!(whole, run(7919));
    }

    #[test]
    fn runs_of_literal_lt_pass_through_and_stay_chunk_invariant() {
        let doc = format!(
            "{}<a href=\"/x\">y</a>{}tail <",
            "a < b << c <<< d <3 ".repeat(40),
            "1 < 2 ".repeat(30)
        );
        let run = |chunk: usize| {
            let mut r = Rewriter::new(cfg());
            r.set_base("https://example.com/");
            let mut out = String::new();
            let mut i = 0;
            while i < doc.len() {
                let e = (i + chunk).min(doc.len());
                out.push_str(&r.process(&doc[i..e]));
                i = e;
            }
            out.push_str(&r.finish());
            out
        };
        let whole = run(1 << 20);
        assert!(whole.starts_with("a < b << c <<< d <3 a < b"), "{whole}");
        assert!(whole.ends_with("1 < 2 tail <"), "{whole}");
        assert!(
            whole.contains(&cfg().encode_url("https://example.com/x")),
            "{whole}"
        );
        for chunk in [1, 2, 3, 7, 9, 10, 11, 64] {
            assert_eq!(run(chunk), whole, "chunk {chunk}");
        }
    }

    #[test]
    fn raw_element_close_search_is_chunk_invariant() {
        const V: &[&str] = &[
            "<!--",
            "-->",
            "<script>",
            "<script ",
            "</script",
            "</script>",
            "</script ",
            "</SCRIPT\n>",
            "</scripts>",
            "</style",
            "</style>",
            "</STYLE >",
            "</textarea",
            "</textarea>",
            "</",
            "<",
            ">",
            "/",
            "-",
            "!",
            "a",
            "b b",
            "var u='http://x.example/a';",
            " ",
            "\n",
            "\u{e9}",
            "url(/i.png)",
            "<a href=/x>",
        ];
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        let mut next = move || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        let run = |doc: &str, chunk: usize| -> String {
            let mut r = Rewriter::new(cfg());
            r.set_base("https://example.com/");
            let mut out = String::new();
            let mut i = 0;
            while i < doc.len() {
                let mut e = (i + chunk).min(doc.len());
                while !doc.is_char_boundary(e) {
                    e += 1;
                }
                out.push_str(&r.process(&doc[i..e]));
                i = e;
            }
            out.push_str(&r.finish());
            out
        };
        for case in 0..1500 {
            let tag = ["script", "style", "textarea", "title"][(next() % 4) as usize];
            let n = (next() % 14) as usize;
            let body: String = (0..n).map(|_| V[(next() as usize) % V.len()]).collect();
            let doc = format!("<{tag}>{body}</{tag}><p>tail <a href=\"/z\">z</a>");
            let whole = run(&doc, 1 << 20);
            for chunk in [1, 2, 3, 5, 8, 13] {
                assert_eq!(
                    run(&doc, chunk),
                    whole,
                    "case {case} chunk {chunk}: {doc:?}"
                );
            }
        }
    }

    use crate::config::RewriteConfig;
    use crate::encode::Codec;

    fn cfg() -> RewriteConfig {
        RewriteConfig {
            inject_bootstrap: false,
            ..Default::default()
        }
    }

    #[test]
    fn trace_off_by_default_and_take_drains() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let out = r.process("<a href=\"https://example.com/x\">y</a>");
        assert!(!out.is_empty());
        assert_eq!(r.take_trace(), "[]");
    }

    #[test]
    fn eval_rewrite_wraps_direct_eval_sites_only_when_armed() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/page.html");
        let js = "function f(p) { return eval(p, 1); }";
        assert_eq!(r.rewrite_js_body(js), js);
        r.set_eval_rewrite(true);
        assert_eq!(
            r.rewrite_js_body(js),
            "function f(p) { return eval(__zlRG(p), 1); }"
        );
    }

    #[test]
    fn eval_rewrite_covers_inline_script_bodies() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        r.set_eval_rewrite(true);
        let out = r.process("<script>eval(x);</script>");
        assert!(out.contains("eval(__zlRG(x));"));
    }

    #[test]
    fn trace_records_fixed_vocabulary_decisions() {
        let mut c = cfg();
        c.origin = "https://engine.example".to_string();
        let mut r = Rewriter::new(c);
        r.set_base("https://example.com/");
        r.set_trace(true);
        let route = format!(
            "https://engine.example/j/{}",
            crate::encode::b64u_encode(b"https://example.com/routed")
        );

        let bound = format!(
            "https://example.com/j/{}",
            crate::encode::b64u_encode(b"https://example.com/routed")
        );
        let doc = format!(
            "<a href=\"https://example.com/a\">1</a>\
             <a href=\"data:text/html,x\">2</a>\
             <a href=\"#frag\">3</a>\
             <a href=\"{route}\">4</a>\
             <a href=\"https://engine.example/path\">5</a>\
             <a href=\"{bound}\">6</a>\
             <script>var u = \"https://example.com/s.js\"; if (window.top != self) top.location = u;</script>\
             <style>body {{ background: url(https://example.com/i.png) }}</style>\
             <script type=\"importmap\">{{\"imports\":{{\"x\":\"https://example.com/m.js\"}}}}</script>"
        );
        r.process(&doc);
        let json = r.take_trace();
        assert!(json.contains("\"pass\":\"html-url\""), "{json}");
        assert!(json.contains("\"decision\":\"routed\""), "{json}");
        assert!(json.contains("\"decision\":\"opaque-scheme\""), "{json}");
        assert!(json.contains("\"decision\":\"fragment-only\""), "{json}");
        assert!(json.contains("\"decision\":\"already-routed\""), "{json}");
        assert!(json.contains("\"decision\":\"engine-local\""), "{json}");
        assert!(json.contains("\"pass\":\"js-literal\""), "{json}");
        assert!(json.contains("\"decision\":\"rewritten\""), "{json}");
        assert!(json.contains("\"pass\":\"antiframe\""), "{json}");
        assert!(json.contains("\"decision\":\"neutralized\""), "{json}");
        assert!(json.contains("\"pass\":\"css-block\""), "{json}");
        assert!(json.contains("\"pass\":\"importmap\""), "{json}");
        assert!(!json.contains("example.com"), "{json}");
        assert_eq!(r.take_trace(), "[]");
    }

    #[test]
    fn trace_records_over_cap_raw_verbatim() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        r.set_trace(true);
        let big = "x".repeat(RAW_PASS_CAP + 1024);
        r.process(&format!("<script>{big}</script>"));
        let json = r.take_trace();
        assert!(json.contains("\"pass\":\"raw-block\""), "{json}");
        assert!(
            json.contains("\"decision\":\"over-cap-verbatim\""),
            "{json}"
        );
        assert!(!json.contains("xxxx"), "{json}");
    }

    #[test]
    fn location_policy_modes_caps_and_events() {
        let mut r = Rewriter::new(cfg());
        r.set_location_policy("off", 512 * 1024);
        assert_eq!(r.rewrite_js_body("location.pathname"), "location.pathname");
        assert_eq!(r.take_location_events(), "disabled");
        r.set_location_policy("hybrid", 8);
        assert_eq!(r.rewrite_js_body("location.pathname"), "location.pathname");
        assert_eq!(r.take_location_events(), "size-cap");
        r.set_location_policy("hybrid", 512 * 1024);
        assert_eq!(r.rewrite_js_body("location.pathname"), "__zl.pathname");
        assert_eq!(r.take_location_events(), "rewritten");
        assert_eq!(
            r.rewrite_js_body("const location = 1; location;"),
            "const location = 1; location;"
        );
        assert_eq!(r.take_location_events(), "no-reads");
        assert_eq!(r.rewrite_js_body("location.["), "location.[");
        assert_eq!(r.take_location_events(), "parse-failure");
        let out = r.process("<div onclick=\"location.href\"></div><script>location.href</script>");
        assert!(out.contains("onclick=\"location.href\""), "{out}");
        assert!(out.contains("<script>__zl.href</script>"), "{out}");
        for _ in 0..100 {
            r.rewrite_js_body("location.href");
        }
        assert!(r.take_location_events().split(',').count() <= 32);
    }

    #[test]
    fn frame_globals_routes_top_parent_through_helper() {
        let mut r = Rewriter::new(cfg());
        r.set_location_policy("hybrid", 512 * 1024);
        r.set_frame_globals(true);
        let direct = crate::js::globals::rewrite_with_reason_frame(
            "top.location.href;parent.location;self.location.href",
            512 * 1024,
            true,
            false,
        )
        .0;
        assert_eq!(
            direct, "__zlAncLoc(top).href;__zlAncLoc(parent);__zl.href",
            "pure frame pass: {direct}"
        );
        let out = r.rewrite_js_body("top.location.href;parent.location;self.location.href");
        assert_eq!(
            out, "__zlAncLoc(top).href;__zlAncLoc(parent);__zl.href",
            "rewriter path: {out}"
        );
        let out = r.rewrite_js_body("location.pathname");
        assert_eq!(out, "__zl.pathname", "{out}");

        r.set_frame_globals(false);
        let out = r.rewrite_js_body("top.location.href");
        assert!(
            out.contains("[Symbol.for(\"__zlLocation\")]") || out.contains("__zl"),
            "{out}"
        );
    }

    #[test]
    fn origin_pinning_relaxation_rewrites_pinned_body() {
        let mut r = Rewriter::new(cfg());
        let pinned = "var va=/^https?:/;var u=\"https://plain.example.com/x\";fetch(u);";
        assert!(
            !r.rewrite_js_body(pinned).contains("/j/"),
            "default must skip"
        );
        r.set_origin_pinning_skip(false);
        let out = r.rewrite_js_body(pinned);
        let route = format!(
            "/j/{}",
            crate::encode::b64u_encode(b"https://plain.example.com/x")
        );
        assert!(out.contains(&route), "{out}");
    }

    #[test]
    fn tag_hold_over_cap_bails_as_text() {
        let mut r = Rewriter::new(cfg());
        let head = r.process("<a href=\"");
        assert_eq!(head, "", "in-tag bytes wait for the tag end");
        let filler = "y".repeat(TAG_HOLD_CAP + 1024);
        let out = r.process(&filler);
        assert_eq!(
            out,
            format!("<a href=\"{filler}"),
            "over-cap tag retention emits verbatim as text"
        );
        let after = r.process("<script>location.href</script>");
        assert!(
            after.contains("__zl.href"),
            "stream resynchronized after the bail"
        );
        assert_eq!(r.finish(), "", "nothing retained at end of stream");
    }

    #[test]
    fn raw_pass_style_close_needs_terminator() {
        let mut r = Rewriter::new(cfg());
        let big = "x".repeat(RAW_PASS_CAP + 1024);
        let mut joined = String::new();
        joined.push_str(&r.process(&format!("<style>{big}")));
        // The junk suffix must not close the element...
        joined.push_str(&r.process("</styleex>"));
        joined.push_str(&r.process("<a href=\"https://e.com/a\">t</a>"));
        joined.push_str(&r.process(&format!("</style>{}", "z".repeat(4096))));
        joined.push_str(&r.process(&format!(
            "<script>location.href</script>{}",
            "z".repeat(4096)
        )));
        assert!(
            joined.contains("<a href=\"https://e.com/a\">"),
            "markup inside the open element serves verbatim"
        );
        assert!(!joined.contains("/j/"), "no rewrite inside raw text");
        assert!(
            joined.contains("__zl.href"),
            "stream recovers after the real close"
        );
    }

    #[test]
    fn legacy_no_semicolon_refs_decode_in_attrs() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/dir/page.html");
        // Named legacy, unguarded suffix decodes.
        let a = format!(
            "{}{}",
            r.process("<td title=\"&copy Acme\">x</td>"),
            r.finish()
        );
        assert!(a.contains("title=\"\u{a9} Acme\""), "decoded copy: {}", a);
        let b = format!(
            "{}{}",
            r.process("<td title=\"&copy2x\">x</td>"),
            r.finish()
        );
        assert!(b.contains("title=\"&amp;copy2x\""), "guarded: {}", b);
        let c = format!("{}{}", r.process("<td title=\"&lt=5\">x</td>"), r.finish());
        assert!(c.contains("title=\"&amp;lt=5\""), "guarded eq: {}", c);
        let d = format!(
            "{}{}",
            r.process("<a href=\"/x?a&#38b=1\">n</a>"),
            r.finish()
        );
        assert_eq!(
            decoded_attr(&d, "href"),
            "https://example.com/x?a&b=1",
            "got: {}",
            d
        );
        // Decoder unit level.
        assert_eq!(decode_entities("&copy x"), "\u{a9} x");
        assert_eq!(decode_entities("&amp;"), "&");
        assert_eq!(decode_entities("&amp"), "&");
        assert_eq!(decode_entities("&ampx"), "&ampx");
        assert_eq!(decode_entities("&#38;"), "&");
        assert_eq!(decode_entities("&#38x"), "&x");
        assert_eq!(decode_entities("&#38"), "&");
    }

    #[test]
    fn raw_pass_over_cap_serves_verbatim() {
        let mut r = Rewriter::new(cfg());
        let big = "x".repeat(RAW_PASS_CAP + 1024);
        let out = r.process(&format!(
            "<script>var u = \"https://e.com/a.js\"; {big}</script><script>location.href</script>"
        ));
        assert!(out.contains(&big), "over-cap body must serve verbatim");
        assert!(
            out.contains("https://e.com/a.js"),
            "no rewrite past the cap"
        );
        assert!(out.contains("__zl.href"), "later elements still rewrite");
    }

    #[test]
    fn raw_pass_close_token_split_across_chunks() {
        let mut r = Rewriter::new(cfg());
        let big = "y".repeat(RAW_PASS_CAP + 40);
        let mut out = String::new();
        out.push_str(&r.process(&format!("<script>{big}")));
        out.push_str(&r.process("</scr"));
        out.push_str(&r.process("ipt>tail<script>location.href</script>"));
        out.push_str(&r.finish());
        assert!(out.contains(&big));
        assert!(out.contains("ipt>tail"), "split close found via the carry");
        assert!(
            out.contains("__zl.href"),
            "markup after the close still rewrites"
        );
    }

    #[test]
    fn raw_pass_double_escaped_close_parity() {
        let mut r = Rewriter::new(cfg());
        let big = "z".repeat(RAW_PASS_CAP + 10);
        let esc = "<!-- <script> a </script> b -->";
        let mut out = String::new();
        out.push_str(&r.process(&format!("<script>{big}")));
        out.push_str(&r.process(esc));
        out.push_str(&r.process("</script>tail<script>location.href</script>"));
        out.push_str(&r.finish());
        assert!(out.contains(&big));
        assert!(out.contains(esc));
        assert!(out.contains("__zl.href"));
    }

    #[test]
    fn raw_pass_generic_tag_close() {
        let mut r = Rewriter::new(cfg());
        let big = "w".repeat(RAW_PASS_CAP + 10);
        let mut out = String::new();
        out.push_str(&r.process(&format!("<style>{big}")));
        out.push_str(&r.process("</sty"));
        out.push_str(&r.process("le>tail<script>location.href</script>"));
        out.push_str(&r.finish());
        assert!(out.contains(&big));
        assert!(out.contains("le>tail"));
        assert!(out.contains("__zl.href"));
    }

    #[test]
    fn script_type_ignores_other_attribute_values() {
        for (tag, executable) in [
            (
                r#"<script title="the type of data" type="application/ld+json">"#,
                false,
            ),
            (
                r#"<script data-x="a type=application/json" type="module">"#,
                true,
            ),
            (r#"<script type="application/ld+json">"#, false),
            (r#"<script type="module">"#, true),
            (
                r#"<script data-x=' type="application/json"' TYPE=module>"#,
                true,
            ),
            (r#"<script/type=module>"#, true),
            (r#"<script type type="application/json">"#, true),
            (r#"<script type="application/json" type="module">"#, false),
            (r#"<script type="text&#47;javascript">"#, true),
        ] {
            assert_eq!(script_type_is_js(tag), executable, "{tag}");
            let body = r#"const u = "https://api.example/v1";"#;
            let html = format!("{tag}{body}</script>");
            // Every split includes splits inside quotes and attribute names.
            for split in 0..=html.len() {
                let mut r = Rewriter::new(cfg());
                let out = format!(
                    "{}{}{}",
                    r.process(&html[..split]),
                    r.process(&html[split..]),
                    r.finish()
                );
                assert_eq!(out.contains(body), !executable, "split {split}: {out}");
            }
        }
    }

    #[test]
    fn script_escape_transitions_match_html_tokenizer() {
        for (body, close) in [
            ("<!-- <script> </script> </script>REST", 24),
            ("<!-- <scripts> </script>REST", 15),
            ("<!-- <SCRIPT\t> </ScRiPt > </SCRIPT>REST", 26),
            ("<!-- <script> --> <script> </script>REST", 27),
        ] {
            assert_eq!(
                find_script_close(body).map(|(start, _)| start),
                Some(close),
                "{body}"
            );
        }
        assert_eq!(find_script_close("<!-- <script> </script>REST"), None);
    }

    #[test]
    fn double_escape_end_does_not_swallow_following_markup() {
        let html = r#"<html><body><script><!--
document.write('<script src=x></script>');
</script><a href="https://other.example/p">L</a><img src="/i.png"></body></html>"#;
        for split in 0..=html.len() {
            let mut r = Rewriter::new(cfg());
            r.set_base("https://example.com/page.html");
            let out = format!(
                "{}{}{}",
                r.process(&html[..split]),
                r.process(&html[split..]),
                r.finish()
            );
            assert!(
                out.contains(&cfg().encode_url("https://other.example/p")),
                "split {split}: {out}"
            );
            assert!(
                out.contains(&cfg().encode_url("https://example.com/i.png")),
                "split {split}: {out}"
            );
            assert!(
                !out.contains("https://other.example/p"),
                "split {split}: {out}"
            );
        }
    }

    #[test]
    fn json_script_body_is_not_rewritten() {
        // a data script is passed through byte-for-byte.
        let base = "https://demo.example/app.html";
        let mut r = Rewriter::new(cfg());
        r.set_base(base);
        let json = r#"{"api":"https://api.example/v1"}"#;
        let html = format!(
            r#"<html><head><script type="application/json">{}</script></head></html>"#,
            json
        );
        let out = r.process(&html);
        assert!(out.contains(json), "JSON body changed: {}", out);
    }

    #[test]
    fn uppercase_script_close_ends_the_script() {
        let base = "https://demo.example/app.html";
        let mut r = Rewriter::new(cfg());
        r.set_base(base);
        let html = r#"<script>x</SCRIPT><script src="https://cdn.x.com/b.js"></script>"#;
        let out = r.process(html);
        let routed = cfg().encode_url("https://cdn.x.com/b.js");
        assert!(out.contains(&routed), "src not routed: {}", out);
    }

    #[test]
    fn module_script_body_still_rewritten() {
        let base = "https://demo.example/app.html";
        let mut r = Rewriter::new(cfg());
        r.set_base(base);
        let html = r#"<html><head><script type="module">const a = "https://api.example/v1";</script></head></html>"#;
        let out = r.process(html);
        assert!(
            !out.contains(r#""https://api.example/v1""#),
            "module literal not rewritten: {}",
            out
        );
    }

    #[test]
    fn turnstile_script_src_stays_provider_direct() {
        let base = "https://demo.example/login.html";
        let mut r = Rewriter::new(cfg());
        r.set_base(base);
        let html = r#"<html><head><script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script><script src="https://www.google.com/recaptcha/api.js"></script><iframe src="https://challenges.cloudflare.com/x"></iframe></head></html>"#;
        let out = r.process(html);
        let enc = |u: &str| {
            let abs = resolve(u, base);
            cfg().encode_url(&abs)
        };
        // The Turnstile src is untouched, provider-direct.
        assert!(
            out.contains(r#"src="https://challenges.cloudflare.com/turnstile/v0/api.js""#),
            "got: {}",
            out
        );
        assert!(
            out.contains(&format!(
                r#"src="{}#api.js""#,
                enc("https://www.google.com/recaptcha/api.js")
            )),
            "got: {}",
            out
        );
        assert!(
            out.contains(&format!(
                r#"src="{}""#,
                enc("https://challenges.cloudflare.com/x")
            )),
            "got: {}",
            out
        );
    }

    #[test]
    fn rewrites_attrs_streaming() {
        let base = "https://example.com/a/page.html";
        let mut r = Rewriter::new(cfg());
        r.set_base(base);
        // Split mid-tag to prove streaming across chunk boundaries.
        let a = r.process("<html><head></head><body><a href='foo");
        let b = r.process(".html'>x</a><img src=\"/a.png\"></body></html>");
        assert_eq!(a, "<html><head></head><body>");
        let full = format!("{}{}", a, b);
        let enc = |u: &str| {
            let abs = resolve(u, base);
            cfg().encode_url(&abs)
        };
        assert!(
            full.contains(&format!("href='{}'", enc("foo.html"))),
            "got: {}",
            full
        );
        assert!(
            full.contains(&format!("src=\"{}\"", enc("/a.png"))),
            "got: {}",
            full
        );
    }

    #[test]
    fn brs_preload_link_href_stays_provider_direct() {
        let base = "https://signup.live.com/signup?lic=1";
        let mut r = Rewriter::new(cfg());
        r.set_base(base);
        let full = format!(
            "{}{}",
            r.process("<link rel=\"preload\" href=\"https://logincdn.msftauth.net/shared/5/brs/r3/brs_5.395.446.json\" as=\"fetch\" data-bundle=\"brs\" crossorigin=\"anonymous\">"),
            r.finish()
        );
        assert!(
            full.contains(
                "href=\"https://logincdn.msftauth.net/shared/5/brs/r3/brs_5.395.446.json\""
            ),
            "brs preload href must stay absolute, got: {}",
            full
        );
        // An ordinary preload (different data-bundle) is still routed.
        let mut r2 = Rewriter::new(cfg());
        r2.set_base(base);
        let full2 = format!(
            "{}{}",
            r2.process("<link rel=\"preload\" href=\"https://logincdn.msftauth.net/shared/5/js/main.js\" as=\"script\" data-bundle=\"main\" crossorigin=\"anonymous\">"),
            r2.finish()
        );
        assert!(
            !full2.contains("href=\"https://logincdn.msftauth.net"),
            "non-brs preload must be routed, got: {}",
            full2
        );
        // A stylesheet link (no data-bundle) is still routed.
        let mut r3 = Rewriter::new(cfg());
        r3.set_base(base);
        let full3 = format!(
            "{}{}",
            r3.process("<link rel=\"stylesheet\" href=\"/s.css\">"),
            r3.finish()
        );
        assert!(
            !full3.contains("href=\"/s.css\""),
            "stylesheet must be routed, got: {}",
            full3
        );
    }

    #[test]
    fn integrity_stripped_but_cors_and_urls_survive() {
        let base = "https://example.com/page.html";
        let mut r = Rewriter::new(cfg());
        r.set_base(base);
        let full = format!(
            "{}{}{}",
            r.process(
                "<script src=\"/app.js\" integrity=\"sha384-X\" crossorigin=\"anonymous\"></script>"
            ),
            r.process(
                "<link rel=\"stylesheet\" href=\"/s.css\" integrity=\"sha384-Y\" crossorigin=\"anonymous\">"
            ),
            r.finish()
        );
        let low = full.to_ascii_lowercase();
        assert!(!low.contains("integrity"), "got: {}", full);
        assert!(low.contains("crossorigin"), "got: {}", full);
        let enc = |u: &str| {
            let abs = resolve(u, base);
            cfg().encode_url(&abs)
        };
        assert!(full.contains(&enc("/app.js")), "got: {}", full);
        assert!(full.contains(&enc("/s.css")), "got: {}", full);
    }

    #[test]
    fn svg_use_refs_rewrite_and_fragments_stay_client_side() {
        // external sprite refs must rewrite or the icons disappear
        let base = "https://example.com/app/page.html";
        let mut r = Rewriter::new(cfg());
        r.set_base(base);
        let out = format!(
            "{}{}",
            r.process(
                "<svg><use href=\"https://cdn.example.net/sprites.svg#sidebar\"></use></svg>"
            ),
            r.finish()
        );
        let enc_bare = cfg().encode_url("https://cdn.example.net/sprites.svg");

        // browser still selects the symbol client-side...
        assert!(
            out.contains(&format!("href=\"{}#sidebar\"", enc_bare)),
            "got: {}",
            out
        );
        // ...and the fragment never inside the encoded request target.
        let decoded = out
            .split("href=\"")
            .nth(1)
            .and_then(|s| s.split('#').next())
            .and_then(|route| route.rsplit('/').next())
            .and_then(crate::encode::b64u_decode)
            .and_then(|b| String::from_utf8(b).ok())
            .unwrap_or_default();
        assert_eq!(decoded, "https://cdn.example.net/sprites.svg");
    }

    #[test]
    fn fragment_only_hrefs_pass_through() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/dir/page.html");
        let out = format!(
            "{}{}",
            r.process("<a href=\"#nav\">skip</a><a href=\"\">empty</a>"),
            r.finish()
        );
        assert!(out.contains("<a href=\"#nav\">"), "got: {}", out);
        assert!(out.contains("<a href=\"\">"), "got: {}", out);
    }

    #[test]
    fn text_flushes_without_lt() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let a = r.process("plain text, no markup here at all");
        assert_eq!(a, "plain text, no markup here at all");
        let b = r.process(" and more text");
        assert_eq!(b, " and more text");
    }

    #[test]
    fn injects_bootstrap_once() {
        let c = RewriteConfig::default();
        let mut r = Rewriter::new(c.clone());
        r.set_base("https://example.com/");
        let out = r.process("<html><head><title>t</title></head>");
        assert_eq!(out.matches("bootstrap.js").count(), 1);
        assert!(out.starts_with("<html>"));
    }

    #[test]
    fn injects_hooks_after_head() {
        let c = RewriteConfig::default();
        let mut r = Rewriter::new(c);
        r.add_injection("/hooks/youtube.js");
        r.set_base("https://example.com/");
        let out = r.process("<html><head><title>t</title></head><body></body>");
        let bi = out.find("bootstrap.js").unwrap();
        let hi = out.find("youtube.js").unwrap();
        assert!(bi < hi, "hooks must come after bootstrap: {}", out);
        assert_eq!(out.matches("youtube.js").count(), 1);
    }

    #[test]
    fn style_urls() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let out = r.process("<style>a{background:url(x.png)}</style>");
        assert!(out.contains("/j/"), "got: {}", out);
    }

    #[test]
    fn image_set_strings_in_style_blocks_and_attributes() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let out = r.process("<style>a{background:image-set('a.png' 1x)}</style><div style=\"background:image-set('b.png' 1x)\"></div>");
        assert!(!out.contains("'a.png'"), "got: {out}");
        assert!(!out.contains("'b.png'"), "got: {out}");
        assert!(out.matches("/j/").count() >= 2, "got: {out}");
    }

    #[test]
    fn comments_pass_through() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let out = r.process("<!-- <a href='x'> --><p>hi</p>");
        assert!(out.contains("<!-- <a href='x'> -->"));
        assert!(out.contains("<p>hi</p>"));
    }

    #[test]
    fn chunked_text() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let mut out = String::new();
        out.push_str(&r.process("hello world, 1 < 2 and <p"));
        out.push_str(&r.process(">ok</p>"));
        out.push_str(&r.finish());
        assert!(
            out.contains("hello world, 1 < 2 and <p>ok</p>"),
            "got: {}",
            out
        );
    }

    #[test]
    fn torture_doc_chunk_invariance() {
        // URL-resolve browser-direct while the served attribute

        let doc = concat!(
            "<!doctype html><html><head><title>zl torture</title>\n",
            "<link rel=\"stylesheet\" href=\"torture.css\">\n",
            "<style>.tl-inl{background:url(\"img.png\")}</style>\n",
            "</head><body>\n",
            "<p id=\"zl-marker\">zl-torture-page</p>\n",
            "<img id=\"crlf\"\r\n src=\"img.png\" alt=\"c\">\n",
            "<img id=\"unq\" src=img.png alt=\"u\">\n",
            "<img id=\"spaced\"    src   =   \"img.png\" alt=\"s\">\n",
            "<img id=\"uni\" src=\"unicode/\u{e5}.png\" alt=\"n\">\n",
            "<img id=\"ss\" srcset=\"img.png 1x, img.png 2x\" alt=\"x\">\n",
            "<iframe id=\"fru\" src=\"inner.html\"></iframe>\n",
            "<a id=\"relimg\" href=\"./img.png\">m</a>\n",
            "<script>\n",
            "var im2 = new Image(); im2.id = \"tlit\"; im2.src = \"/dir/img.png\"; document.body.appendChild(im2);\n",
            "</script>\n",
            "</body></html>"
        );
        let base = "http://127.0.0.1:7101/dir/torture.html";
        let run = |chunks: &[&str]| -> String {
            let mut r = Rewriter::new(cfg());
            r.set_base(base);
            let mut out = String::new();
            for c in chunks {
                out.push_str(&r.process(c));
            }
            out.push_str(&r.finish());
            out
        };
        let reference = run(&[doc]);
        let chars: Vec<char> = doc.chars().collect();
        for k in 1..chars.len() {
            let a: String = chars[..k].iter().collect();
            let b: String = chars[k..].iter().collect();
            let out = run(&[&a, &b]);
            if out != reference {
                let pos = out
                    .bytes()
                    .zip(reference.bytes())
                    .position(|(x, y)| x != y)
                    .unwrap_or(out.len());
                let w = |s: &str| {
                    String::from_utf8_lossy(
                        &s.as_bytes()[pos.saturating_sub(30)..(pos + 30).min(s.len())],
                    )
                    .into_owned()
                };
                panic!(
                    "#512: split at char {} diverges at byte {}: got {:?} want {:?}",
                    k,
                    pos,
                    w(&out),
                    w(&reference)
                );
            }
        }
        // The finest legal stream: one char per chunk.
        let singles: Vec<String> = chars.iter().map(|c| c.to_string()).collect();
        let refs: Vec<&str> = singles.iter().map(|s| s.as_str()).collect();
        let out = run(&refs);
        assert_eq!(
            out, reference,
            "#512: single-char streaming diverges from the whole-document pass"
        );
    }

    #[test]
    fn partial_tag_retained() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let a = r.process("before <div");
        assert_eq!(a, "before ");
        let b = r.process(" class='x'>after");
        assert!(b.starts_with("<div class='x'>"), "got: {}", b);
        assert!(b.ends_with("after"));
    }

    #[test]
    fn blocks_ad_script_and_img() {
        let c = RewriteConfig {
            block_hosts: vec!["ads.example.net".into(), "tracker.io".into()],
            ..cfg()
        };
        let expected_kept = c.encode_url("https://img.example.com/ok.png");
        let mut r = Rewriter::new(c);
        r.set_base("https://example.com/");
        let out = r.process(
            "<html><head></head><body><script src=\"https://cdn.ads.example.net/x.js\"></script>\
             <img src=\"https://tracker.io/pixel.gif\">\
             <img src=\"https://img.example.com/ok.png\">\
             <a href=\"https://tracker.io/ad\">link text stays</a></body></html>",
        );
        assert!(
            !out.contains("ads.example.net"),
            "blocked script dropped: {}",
            out
        );
        assert!(!out.contains("pixel.gif"), "blocked img dropped: {}", out);
        assert!(
            out.contains(&expected_kept) || out.contains("/j/"),
            "kept img rewritten: {}",
            out
        );
        assert!(
            out.contains("link text stays"),
            "anchor text survives: {}",
            out
        );

        assert!(out.contains("<a "), "anchor kept: {}", out);
    }

    #[test]
    fn lazy_images_opt_in() {
        // Off by default: nothing is invented.
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let out = format!("{}{}", r.process("<img src=\"x.png\">"), r.finish());
        assert!(!out.contains("loading"), "off by default: {}", out);

        // explicit author choice is kept; non-img tags untouched.
        let mut r = Rewriter::new(cfg());
        r.set_lazy_images();
        r.set_base("https://example.com/");
        let out = format!(
            "{}{}",
            r.process("<img src=\"x.png\"><img src=\"y.png\" loading=\"eager\"><div class=\"loading\">d</div>"),
            r.finish()
        );
        assert!(out.contains(" loading=\"lazy\""), "injected: {}", out);
        assert_eq!(
            out.matches("loading=\"").count(),
            2,
            "one added, one kept: {}",
            out
        );
        assert!(
            out.contains("loading=\"eager\""),
            "author choice kept: {}",
            out
        );
        assert!(
            out.contains("class=\"loading\""),
            "non-img untouched: {}",
            out
        );
    }

    #[test]
    fn lazy_images_chunked_and_bare_forms() {
        // A bare loading attribute (no value) counts as present.
        let bare = {
            let mut r = Rewriter::new(cfg());
            r.set_lazy_images();
            r.set_base("https://example.com/");
            format!("{}{}", r.process("<img loading src=\"x.png\">"), r.finish())
        };
        assert!(!bare.contains("lazy"), "bare loading counts: {}", bare);
        // The tag split mid-attribute across chunks still injects once.
        let chunked = {
            let mut r = Rewriter::new(cfg());
            r.set_lazy_images();
            r.set_base("https://example.com/");
            let a = r.process("<img src=\"x");
            let b = r.process(".png\">");
            format!("{}{}{}", a, b, r.finish())
        };
        assert!(
            chunked.contains(" loading=\"lazy\""),
            "chunked injection: {}",
            chunked
        );
    }
    #[test]
    fn blocked_subdomain_matches() {
        let c = RewriteConfig {
            block_hosts: vec!["doubleclick.net".into()],
            ..cfg()
        };
        let mut r = Rewriter::new(c);
        r.set_base("https://example.com/");
        let out = r.process("<img src=\"https://ad.doubleclick.net/x.gif\">");
        assert!(out.trim().is_empty(), "got: {:?}", out);
    }

    #[test]
    fn engine_routes_never_rewrap_or_bind_to_target() {
        // document must survive rewriting unchanged. The old path

        let c = RewriteConfig {
            origin: "https://proxy.example".into(),
            codec: Codec::Base64Url {
                prefix: "/zl/".into(),
            },
            ..cfg()
        };
        let dest = "https://chatgpt.com/foo?prompt=1";
        let route = format!("/zl/{}", crate::encode::b64u_encode(dest.as_bytes()));
        let mut r = Rewriter::new(c);
        r.set_base("https://chatgpt.com/");
        let doc = format!("<a href=\"{}\">x</a><img src=\"{}\">", route, route);
        let out = format!("{}{}", r.process(&doc), r.finish());
        assert_eq!(out.matches(&route).count(), 2, "routes unchanged: {}", out);
        assert!(
            !out.contains("https://chatgpt.com/zl/"),
            "no target-host binding: {}",
            out
        );
        assert!(
            !out.contains("https://chatgpt.com/zl/"),
            "no target-host binding: {}",
            out
        );
    }

    #[test]
    fn target_host_bound_routes_unwrap_instead_of_rewrapping() {
        // target-host-bound routes unwrap to the innermost destination
        let c = RewriteConfig {
            origin: "https://proxy.example".into(),
            codec: Codec::Base64Url {
                prefix: "/zl/".into(),
            },
            ..cfg()
        };
        let dest = "https://www.google.com/search?q=hi";
        let route = format!("/zl/{}", crate::encode::b64u_encode(dest.as_bytes()));
        let bound = format!("https://www.google.com{}", route);
        let nested = format!("/zl/{}", crate::encode::b64u_encode(bound.as_bytes()));
        let mut r = Rewriter::new(c.clone());
        r.set_base("https://www.google.com/");
        let out = format!(
            "{}{}",
            r.process(&format!("<a href=\"{}\">x</a>", nested)),
            r.finish()
        );
        let want = c.encode_url(dest);
        assert!(
            out.contains(&format!("href=\"{}\"", want)),
            "unwrapped to one route: {}",
            out
        );
        // Zero surviving layers: neither bound form appears at all.
        assert!(!out.contains(&bound), "no target-host-bound route: {}", out);
        assert!(!out.contains(&nested), "no nested route: {}", out);
    }

    #[test]
    fn entity_decoding_basics() {
        assert_eq!(decode_entities("plain"), "plain");
        assert_eq!(decode_entities("a&amp;b&#38;c&#x26;d"), "a&b&c&d");
        assert_eq!(decode_entities("&lt;tag&gt;"), "<tag>");
        assert_eq!(decode_entities("&nbsp;&unknown;&#"), "\u{a0}&unknown;&#");
    }

    #[test]
    fn decodes_html4_named_entities() {
        assert_eq!(decode_entities("&nbsp;"), "\u{a0}");
        assert_eq!(decode_entities("&copy;&deg;&euro;"), "\u{a9}\u{b0}\u{20ac}");
        // Named and numeric forms of the same character agree.
        assert_eq!(decode_entities("&copy;"), decode_entities("&#169;"));
        // Unknown references still pass through untouched.
        assert_eq!(decode_entities("&notanentity;"), "&notanentity;");
    }

    #[test]
    fn full_table_keeps_pass_through_values_stable() {
        let src = "a&nbsp;b &copy; c &amp; d &#38; e";
        let once = decode_entities(src);
        let emitted = format_attr("title", &once, Some('"'));
        let value = emitted
            .split("title=\"")
            .nth(1)
            .and_then(|s| s.split('"').next())
            .unwrap_or_default();
        assert_eq!(decode_entities(value), once);
        assert_eq!(once, "a\u{a0}b \u{a9} c & d & e");
    }

    #[test]
    fn engine_origin_prefix_requires_a_boundary() {
        // URL boundary: end of URL, '/', '?' or '#'.
        let c = RewriteConfig {
            origin: "https://proxy.example".into(),
            codec: Codec::Base64Url {
                prefix: "/zl/".into(),
            },
            ..cfg()
        };
        let mut r = Rewriter::new(c);
        r.set_base("https://target.com/");
        assert_eq!(r.enc("https://proxy.example"), "https://proxy.example");
        assert_eq!(
            r.enc("https://proxy.example/zl/abc"),
            "https://proxy.example/zl/abc"
        );
        assert_eq!(
            r.enc("https://proxy.example?q=1"),
            "https://proxy.example?q=1"
        );
        let out = r.enc("https://proxy.example.evil.com/x");
        assert_ne!(out, "https://proxy.example.evil.com/x");
        let expected = format!(
            "https://proxy.example/zl/{}",
            crate::encode::b64u_encode(b"https://proxy.example.evil.com/x")
        );
        assert_eq!(out, expected, "rewritten to a route: {}", out);
    }

    #[test]
    fn entity_encoded_urls_decode_before_encoding() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://en.wikipedia.org/wiki/Zeolite");
        let out = format!(
            "{}{}",
            r.process(
                "<link rel=\"stylesheet\" href=\"/w/load.php?lang=en&amp;modules=site.styles&amp;only=styles\">"
            ),
            r.finish()
        );
        let decoded = out
            .split("href=\"")
            .nth(1)
            .and_then(|s| s.split('"').next())
            .and_then(|route| route.rsplit('/').next())
            .and_then(crate::encode::b64u_decode)
            .and_then(|b| String::from_utf8(b).ok())
            .unwrap_or_default();
        assert_eq!(
            decoded,
            "https://en.wikipedia.org/w/load.php?lang=en&modules=site.styles&only=styles"
        );
    }

    #[test]
    fn numeric_entities_decode_in_urls() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/dir/page");
        let out = format!(
            "{}{}",
            r.process("<a href=\"/x?q=1&#38;p=2\">l</a>"),
            r.finish()
        );
        let decoded = out
            .split("href=\"")
            .nth(1)
            .and_then(|s| s.split('"').next())
            .and_then(|route| route.rsplit('/').next())
            .and_then(crate::encode::b64u_decode)
            .and_then(|b| String::from_utf8(b).ok())
            .unwrap_or_default();
        assert_eq!(decoded, "https://example.com/x?q=1&p=2");
    }

    #[test]
    fn pass_through_values_not_double_escaped() {
        // escape on the raw source text.
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let out = format!(
            "{}{}",
            r.process("<span title=\"Rock &amp; Roll\">t</span>"),
            r.finish()
        );
        assert!(out.contains("title=\"Rock &amp; Roll\""), "got: {}", out);
        assert!(!out.contains("&amp;amp;"), "got: {}", out);
    }

    fn decoded_attr(out: &str, name: &str) -> String {
        for q in ['"', '\''] {
            let needle = format!("{}={}", name, q);
            if let Some(seg) = out.split(&needle).nth(1) {
                let raw = seg.split(q).next().unwrap_or("");
                let route = raw.trim_end_matches(['\'', '"']);
                return route
                    .rsplit('/')
                    .next()
                    .and_then(crate::encode::b64u_decode)
                    .and_then(|b| String::from_utf8(b).ok())
                    .unwrap_or_default();
            }
        }
        String::new()
    }

    #[test]
    fn meta_csp_tags_dropped_report_only_too() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/page.html");
        let full = format!(
            "{}{}",
            r.process(
                "<head><meta http-equiv='Content-Security-Policy' content='script-src https://cdn.x.com'><meta http-equiv='content-security-policy-report-only' content='default-src self'><meta charset='utf-8'><meta http-equiv='content-type' content='text/html; charset=utf-8'></head>",
            ),
            r.finish()
        );
        let low = full.to_ascii_lowercase();
        assert!(!low.contains("content-security"), "got: {}", full);
        assert!(full.contains("charset"), "got: {}", full);
        assert!(full.contains("content-type"), "got: {}", full);
    }

    #[test]
    fn meta_refresh_content_url_rewritten() {
        // rewrite the meta refresh escapes the engine entirely.
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/dir/page.html");
        let out = format!(
            "{}{}",
            r.process("<meta http-equiv=\"refresh\" content=\"5; url=next.html\">"),
            r.finish()
        );
        assert_eq!(
            decoded_attr(&out, "content"),
            "https://example.com/dir/next.html",
            "got: {}",
            out
        );
        assert!(out.contains("5; url="), "delay preserved: {}", out);
    }

    #[test]
    fn meta_refresh_shapes() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/dir/page.html");
        // Quoted target, either quote char; quoted absolute URL.
        let out = format!(
            "{}{}",
            r.process("<meta http-equiv=\"refresh\" content=\"0; url='top.html'\">"),
            r.finish()
        );
        assert_eq!(
            decoded_attr(&out, "content"),
            "https://example.com/dir/top.html",
            "got: {}",
            out
        );
        // Plain delay: no url= part, nothing to rewrite.
        let out = format!(
            "{}{}",
            r.process("<meta http-equiv=\"refresh\" content=\"5\">"),
            r.finish()
        );
        assert!(out.contains("content=\"5\""), "got: {}", out);
        // http-equiv (not refresh) content stays untouched.
        let out = format!(
            "{}{}",
            r.process("<meta http-equiv=\"content-type\" content=\"5; url=x.html\">"),
            r.finish()
        );
        assert!(out.contains("content=\"5; url=x.html\""), "got: {}", out);
        // Attribute order: content BEFORE http-equiv still rewrites.
        let out = format!(
            "{}{}",
            r.process("<meta content=\"2;url=up.html\" http-equiv=\"REFRESH\">"),
            r.finish()
        );
        assert_eq!(
            decoded_attr(&out, "content"),
            "https://example.com/dir/up.html",
            "got: {}",
            out
        );
    }

    #[test]
    fn meta_refresh_survives_chunk_boundaries() {
        let one_shot = {
            let mut r = Rewriter::new(cfg());
            r.set_base("https://example.com/dir/page.html");
            format!(
                "{}{}",
                r.process("<meta http-equiv=\"refresh\" content=\"5; url=next.html\">tail"),
                r.finish()
            )
        };
        let chunked = {
            let mut r = Rewriter::new(cfg());
            r.set_base("https://example.com/dir/page.html");
            let a = r.process("<meta http-equiv=\"ref");
            let b = r.process("resh\" content=\"5; url=ne");
            let c = r.process("xt.html\">tail");
            format!("{}{}{}{}", a, b, c, r.finish())
        };
        assert_eq!(chunked, one_shot);
    }

    #[test]
    fn iframe_srcdoc_rewritten_as_nested_document() {
        // its URLs must be routed like any other markup.
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/dir/page.html");
        let out = format!(
            "{}{}",
            r.process("<iframe srcdoc=\"<p><img src='x.png'></p>\"></iframe>"),
            r.finish()
        );
        let srcdoc_val = out
            .split("srcdoc=\"")
            .nth(1)
            .and_then(|s| s.split("\">").next())
            .unwrap_or_default();
        // format_attr re-escaped the nested quotes as &quot;: decode

        assert_eq!(
            decoded_attr(&decode_entities(srcdoc_val), "src"),
            "https://example.com/dir/x.png",
            "got: {}",
            out
        );
    }

    #[test]
    fn iframe_srcdoc_entity_roundtrip_is_dom_stable() {
        // The srcdoc value arrives entity-decoded; after the nested

        // value (byte shape may differ, the document must not).
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let out = format!(
            "{}{}",
            r.process("<iframe srcdoc=\"&lt;p&gt;hi &amp; bye&lt;/p&gt;\"></iframe>"),
            r.finish()
        );
        let srcdoc_val = out
            .split("srcdoc=\"")
            .nth(1)
            .and_then(|s| s.split("\">").next())
            .unwrap_or_default();
        assert_eq!(
            decode_entities(srcdoc_val),
            decode_entities("&lt;p&gt;hi &amp; bye&lt;/p&gt;"),
            "got: {}",
            out
        );
        assert_eq!(decode_entities(srcdoc_val), "<p>hi & bye</p>");
    }

    #[test]
    fn effective_base_tracks_the_first_base_only() {
        // effective_base reports the folded absolute upstream

        // base element appeared, and only the FIRST base counts.
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/dir/page.html");
        assert_eq!(r.effective_base(), None);
        let mut r2 = Rewriter::new(cfg());
        r2.set_base("https://example.com/dir/page.html");
        let out = r2.process(
            "<head><base href=\"assets/\"><base href=\"https://ignored.example.com/\"></head>",
        );
        assert!(out.contains("base href="));
        assert_eq!(
            r2.effective_base().as_deref(),
            Some("https://example.com/dir/assets/")
        );
        assert!(!r2.effective_base().unwrap().contains("ignored"));
    }

    #[test]
    fn base_href_switches_the_folding_base() {
        // <base href> switches the folding base; first base wins
        let base = "https://example.com/dir/page.html";
        let enc = |u: &str| cfg().encode_url(&resolve(u, "https://cdn.example.com/assets/"));
        let mut r = Rewriter::new(cfg());
        r.set_base(base);
        let out = format!(
            "{}{}",
            r.process(
                "<head><base href=\"https://cdn.example.com/assets/\"><base href=\"https://ignored.example.com/\"></head><img src=\"x.png\">"
            ),
            r.finish()
        );
        assert!(
            out.contains(&format!(
                "href=\"{}\"",
                enc("https://cdn.example.com/assets/")
            )),
            "base href rewritten: {}",
            out
        );
        assert!(
            out.contains(&format!("src=\"{}\"", enc("x.png"))),
            "x.png folds against the base: {}",
            out
        );

        // would have been encoded against ignored.example.com instead.
    }

    #[test]
    fn base_href_folds_across_chunk_boundaries() {
        // folding base must survive the boundary.
        let one_shot = {
            let mut r = Rewriter::new(cfg());
            r.set_base("https://example.com/dir/page.html");
            format!(
                "{}{}",
                r.process("<base href=\"https://cdn.example.com/assets/\"><img src=\"x.png\">"),
                r.finish()
            )
        };
        let chunked = {
            let mut r = Rewriter::new(cfg());
            r.set_base("https://example.com/dir/page.html");
            let a = r.process("<base href=\"https://cdn.example.com/as");
            let b = r.process("sets/\"><img src=\"x.png\">");
            format!("{}{}{}", a, b, r.finish())
        };
        assert_eq!(chunked, one_shot);
    }

    #[test]
    fn base_href_fragment_and_empty_ignored() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/dir/page.html");
        let out = format!(
            "{}{}",
            r.process("<base href=\"#frag\"><base href=\"\"><img src=\"x.png\">"),
            r.finish()
        );
        assert_eq!(
            decoded_attr(&out, "src"),
            "https://example.com/dir/x.png",
            "folding base unchanged: {}",
            out
        );
    }

    #[test]
    fn svg_paint_attributes_routed() {
        let base = "https://example.com/app/page.html";
        let mut r = Rewriter::new(cfg());
        r.set_base(base);
        let out = format!(
            "{}{}",
            r.process(
                "<svg><path fill=\"url(#grad)\"><path fill=\"url(sprites.svg#icon)\"><path filter=\"url(https://cdn.example.net/f.svg#f)\"><path fill=\"url(#a) #333\"></svg>"
            ),
            r.finish()
        );
        assert!(out.contains("fill=\"url(#grad)\""), "got: {}", out);
        assert!(out.contains("fill=\"url(#a) #333\""), "got: {}", out);
        assert!(
            out.contains(&format!(
                "fill=\"url('{}#icon')\"",
                cfg().encode_url("https://example.com/app/sprites.svg")
            )),
            "sprite reference routed: {}",
            out
        );
        assert!(
            out.contains(&format!(
                "filter=\"url('{}#f')\"",
                cfg().encode_url("https://cdn.example.net/f.svg")
            )),
            "external filter routed: {}",
            out
        );
    }

    #[test]
    fn ping_attribute_urls_routed() {
        let base = "https://example.com/a.html";
        let mut r = Rewriter::new(cfg());
        r.set_base(base);
        let out = format!(
            "{}{}",
            r.process("<a href=\"next.html\" ping=\"/px1 https://other.example/px2\">x</a>"),
            r.finish()
        );
        let ping = out
            .split("ping=\"")
            .nth(1)
            .and_then(|s| s.split('"').next())
            .unwrap_or_default();
        let urls: Vec<String> = ping
            .split_whitespace()
            .map(|route| {
                route
                    .rsplit('/')
                    .next()
                    .and_then(crate::encode::b64u_decode)
                    .and_then(|b| String::from_utf8(b).ok())
                    .unwrap_or_default()
            })
            .collect();
        assert_eq!(
            urls,
            vec![
                "https://example.com/px1".to_string(),
                "https://other.example/px2".to_string()
            ],
            "got: {}",
            out
        );
    }

    #[test]
    fn opaque_urls_pass_through_unwrapped() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let out = format!(
            "{}{}",
            r.process(
                "<img src=\"data:image/png;base64,iVBORw0KGgoAAA,foo\"><iframe src=\"about:blank\"></iframe><a href=\"javascript:void(0)\">j</a><a href=\"mailto:a@b.c\">m</a>"
            ),
            r.finish()
        );
        assert!(
            out.contains("src=\"data:image/png;base64,iVBORw0KGgoAAA,foo\""),
            "got: {}",
            out
        );
        assert!(out.contains("src=\"about:blank\""), "got: {}", out);
        assert!(out.contains("href=\"javascript:void(0)\""), "got: {}", out);
        assert!(out.contains("href=\"mailto:a@b.c\""), "got: {}", out);
    }

    #[test]
    fn srcset_data_url_intact() {
        // comma split destroyed both candidates; the WHATWG parser

        // normal one.
        let base = "https://example.com/dir/page.html";
        let mut r = Rewriter::new(cfg());
        r.set_base(base);
        let out = format!(
            "{}{}",
            r.process("<img srcset=\"data:image/png;base64,iVBORw0KGgoAAA 1x, b.png 2x\">"),
            r.finish()
        );
        assert!(
            out.contains("data:image/png;base64,iVBORw0KGgoAAA 1x"),
            "data URL candidate intact: {}",
            out
        );
        assert!(out.contains(" 2x"), "descriptor kept: {}", out);
        let routed = cfg().encode_url("https://example.com/dir/b.png");
        assert!(out.contains(&routed), "b.png routed: {}", out);
    }

    #[test]
    fn rewrites_external_script_body() {
        let base = "https://cdn.example.com/lib/app.js";
        let mut r = Rewriter::new(cfg());
        r.set_base(base);
        let out = r.rewrite_js_body(
            r#"if (top != self) top.location = "https://example.com/"; el.src = "https://img.example.net/a.png"; var s = "hello";"#,
        );
        assert!(out.contains("if (self != self)"), "folded guard: {}", out);
        assert!(!out.contains("top.location"), "navigation sunk: {}", out);
        assert!(
            out.contains("self.zl_antiframe"),
            "sunk to antiframe prop: {}",
            out
        );
        let enc = |u: &str| {
            let abs = resolve(u, base);
            cfg().encode_url(&abs)
        };
        assert!(
            out.contains(&format!(r#""{}""#, enc("https://img.example.net/a.png"))),
            "literal URL routed: {}",
            out
        );
        assert!(
            out.contains(r#""hello""#),
            "non-URL literal intact: {}",
            out
        );
    }

    #[test]
    fn js_body_module_specifiers_route() {
        let base = "https://cdn.example.com/lib/app.js";
        let mut r = Rewriter::new(cfg());
        r.set_base(base);
        let out = r.rewrite_js_body(
            "import './mod.js'; import('https://cdn.example.com/other.js'); import 'lodash';",
        );
        let enc = |u: &str| {
            let abs = resolve(u, base);
            cfg().encode_url(&abs)
        };
        assert!(
            out.contains(&format!("'{}'", enc("./mod.js"))),
            "relative specifier routed: {}",
            out
        );
        assert!(
            out.contains(&format!("'{}'", enc("https://cdn.example.com/other.js"))),
            "dynamic specifier routed: {}",
            out
        );
        assert!(out.contains("'lodash'"), "bare specifier intact: {}", out);
    }

    #[test]
    fn js_body_routed_specifier_stays_single() {
        let base = "https://cdn.example.com/lib/app.js";
        let c = cfg();
        let mut r0 = Rewriter::new(c.clone());
        r0.set_base(base);
        let once = r0.rewrite_js_body("import './mod.js';");
        let route = once.trim_start_matches("import '").trim_end_matches("';");
        assert!(
            !route.contains("import"),
            "route extraction failed: {}",
            once
        );
        let mut r = Rewriter::new(c.clone());
        r.set_base(base);
        let twice = r.rewrite_js_body(&format!("import '{}';", route));
        assert_eq!(twice, once, "second pass must re-emit one route, not wrap");
    }

    #[test]
    fn js_literal_directory_keeps_last_segment_visible() {
        let mut c = cfg();
        c.codec = Codec::Keyed {
            prefix: "/j/".into(),
            key: core::array::from_fn(|i| i as u8),
        };
        let base = "https://www.google.com/sorry/index";
        let mut r = Rewriter::new(c.clone());
        r.set_base(base);
        let js = "var api='https://www.google.com/recaptcha/enterprise/';var page='https://www.google.com/';var file='https://www.google.com/x.js';";
        let out = r.rewrite_js_body(js);
        let oroot = c.encode_url("https://www.google.com");
        let dir_route = format!("{oroot}/recaptcha/enterprise/");
        assert!(
            out.contains(&format!("'{dir_route}'")),
            "directory literal split: {out}",
        );
        // Not the single token for the whole directory.
        assert!(
            !out.contains(&c.encode_url("https://www.google.com/recaptcha/enterprise/")),
            "whole-directory token absent: {}",
            out
        );
        // Root-only literals keep the plain single-token form.
        assert!(
            out.contains(&format!("'{}'", c.encode_url("https://www.google.com/"))),
            "root-only literal unchanged: {}",
            out
        );

        // decodable route.
        let oroot = c.encode_url("https://www.google.com");
        assert!(
            out.contains(&format!("'{oroot}/x.js'")),
            "file literal split with visible path: {}",
            out
        );
        assert!(
            !out.contains(&format!(
                "'{}'",
                c.encode_url("https://www.google.com/x.js")
            )),
            "opaque whole-file token must be gone: {}",
            out
        );
    }

    #[test]
    fn js_literal_file_keeps_path_visible_732() {
        let mut c = cfg();
        c.origin = "https://engine.example".to_string();
        c.codec = Codec::Keyed {
            prefix: "/j/".into(),
            key: core::array::from_fn(|i| i as u8),
        };
        let mut r = Rewriter::new(c.clone());
        r.set_base("https://www.tiktok.com/");
        let js = "var m='https://www.tiktok.com/module_meta/common-login/vmok-manifest.json';";
        let out = r.rewrite_js_body(js);
        let key = core::array::from_fn(|i| i as u8);
        let token = crate::encode::b64u_encode(&crate::encode::keyed_token(
            &key,
            b"https://www.tiktok.com",
        ));
        let want =
            format!("https://engine.example/j/{token}/module_meta/common-login/vmok-manifest.json");
        assert!(
            out.contains(&format!("'{want}'")),
            "file literal must be split-routed with the path visible: {out}"
        );
        assert!(
            !out.contains(
                &c.encode_url("https://www.tiktok.com/module_meta/common-login/vmok-manifest.json")
            ),
            "opaque whole-file token must be gone: {out}"
        );
    }

    #[test]
    fn js_literal_base_matches_attribute_route_743() {
        let mut c = cfg();
        c.origin = "https://engine.example".to_string();
        c.codec = Codec::Keyed {
            prefix: "/j/".into(),
            key: core::array::from_fn(|i| i as u8),
        };
        let base_url = "https://cdn.example/z-ai/frontend/prod-fe/assets/";
        let file_url = "https://cdn.example/z-ai/frontend/prod-fe/assets/index-abc.js";
        let mut r = Rewriter::new(c.clone());
        r.set_base("https://chat.z.ai/");
        let js = format!("var base='{base_url}';var u=base+'index-abc.js';");
        let js_out = r.rewrite_js_body(&js);
        let mut r2 = Rewriter::new(c.clone());
        r2.set_base("https://chat.z.ai/");
        let doc =
            format!("<html><head><script src=\"{file_url}\"></script></head><body></body></html>");
        let html_out = format!("{}{}", r2.process(&doc), r2.finish());
        let attr = html_out
            .split("src=\"")
            .nth(1)
            .unwrap()
            .split('"')
            .next()
            .unwrap();
        let lit = js_out
            .split("var base='")
            .nth(1)
            .unwrap()
            .split('\'')
            .next()
            .unwrap();
        assert_eq!(
            format!("{lit}index-abc.js"),
            attr,
            "base literal + relative file must equal the attribute route: js={js_out} html={html_out}"
        );

        let key = core::array::from_fn(|i| i as u8);
        let token =
            crate::encode::b64u_encode(&crate::encode::keyed_token(&key, b"https://cdn.example"));
        assert!(
            attr.contains(&format!(
                "/j/{token}/z-ai/frontend/prod-fe/assets/index-abc.js"
            )),
            "canonical origin-token + full path split: {attr}"
        );
    }

    #[test]
    fn literal_split_off_matches_html_attribute_route_745() {
        let mut c = cfg();
        c.origin = "https://engine.example".to_string();
        c.codec = Codec::Keyed {
            prefix: "/j/".into(),
            key: core::array::from_fn(|i| i as u8),
        };
        let css = "https://abs.twimg.com/x-web/x-web/assets/styles-X.css";
        let mut r = Rewriter::new(c.clone());
        r.set_base("https://x.com/i/flow/login");
        r.set_literal_split(false);
        let doc = format!(
            "<html><head><link rel=\"stylesheet\" href=\"{css}\"><script>var h=\"{css}\";</script></head><body></body></html>"
        );
        let out = format!("{}{}", r.process(&doc), r.finish());
        let attr = out
            .split("href=\"")
            .nth(1)
            .unwrap()
            .split('"')
            .next()
            .unwrap();
        let lit = out
            .split("var h=\"")
            .nth(1)
            .unwrap()
            .split('"')
            .next()
            .unwrap();
        assert_eq!(attr, lit, "href and literal must be identical: {out}");
        assert_eq!(
            attr,
            c.encode_url(css),
            "both must be the whole-token route: {out}"
        );
    }

    #[test]
    fn literal_split_default_stays_split_745() {
        let mut c = cfg();
        c.origin = "https://engine.example".to_string();
        c.codec = Codec::Keyed {
            prefix: "/j/".into(),
            key: core::array::from_fn(|i| i as u8),
        };
        let mut r = Rewriter::new(c);
        r.set_base("https://x.com/");
        let out =
            r.rewrite_js_body("var h=\"https://abs.twimg.com/x-web/x-web/assets/styles-X.css\";");
        let key = core::array::from_fn(|i| i as u8);
        let token =
            crate::encode::b64u_encode(&crate::encode::keyed_token(&key, b"https://abs.twimg.com"));
        assert!(
            out.contains(&format!("/j/{token}/x-web/x-web/assets/styles-X.css")),
            "default keeps the split form: {out}"
        );
    }

    #[test]
    fn external_script_body_routes_pass_through() {
        let base = "https://cdn.example.com/lib/app.js";
        let origin = "https://engine.example.org";
        let mut c = cfg();
        c.origin = origin.to_string();
        let token = c.encode_url("https://keep.example/ok");
        let mut r = Rewriter::new(c);
        r.set_base(base);
        let out = r.rewrite_js_body(&format!(
            "import({token:?}); fetch(\"https://engine.example.org/j/d29ybGQ\");"
        ));
        assert!(
            out.contains(&format!("{token:?}")),
            "decodable route stays single: {}",
            out
        );
        assert!(
            out.contains(r#"fetch("https://engine.example.org/j/d29ybGQ")"#),
            "engine-origin URL stays local: {}",
            out
        );
    }

    #[test]
    fn vite_mapdeps_relative_assets_route_against_module_base() {
        // no referrer recovery can resolve correctly.
        let base = "https://cdn.example.com/serp/_app/immutable/entry/app.js";
        let mut c = cfg();
        c.origin = "https://engine.example.org".to_string();
        let mut r = Rewriter::new(c.clone());
        r.set_base(base);
        let js = r#"m.f=["../chunks/aB12.js","../nodes/0.Cd.js","../assets/app.css"];"#;
        let out = r.rewrite_js_body(js);
        for (dep, abs) in [
            (
                "../chunks/aB12.js",
                "https://cdn.example.com/serp/_app/immutable/chunks/aB12.js",
            ),
            (
                "../nodes/0.Cd.js",
                "https://cdn.example.com/serp/_app/immutable/nodes/0.Cd.js",
            ),
            (
                "../assets/app.css",
                "https://cdn.example.com/serp/_app/immutable/assets/app.css",
            ),
        ] {
            assert!(
                out.contains(&format!("{}{}{}", '"', c.encode_url(abs), '"')),
                "dep {} routed: {}",
                dep,
                out
            );
            assert!(!out.contains(dep), "raw dep {} gone: {}", dep, out);
        }
        let mut r2 = Rewriter::new(c);
        r2.set_base(base);
        let twice = r2.rewrite_js_body(&out);
        assert_eq!(twice, out);
    }

    #[test]
    fn script_src_keeps_filename_fragment_for_self_location() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://site.example/dir/page.html");
        let out = format!(
            "{}{}",
            r.process("<script src=\"https://cdn.cmp.example/sdk/otBannerSdk.js\"></script>"),
            r.finish()
        );
        let route = cfg().encode_url("https://cdn.cmp.example/sdk/otBannerSdk.js");
        assert!(
            out.contains(&format!("src=\"{}#otBannerSdk.js\"", route)),
            "filename rides as a route fragment: {}",
            out
        );

        // decode - the bare destination.
        let val = out
            .split("src=\"")
            .nth(1)
            .and_then(|s| s.split('"').next())
            .unwrap_or_default();
        let decoded = val
            .split('#')
            .next()
            .and_then(|tok| tok.rsplit('/').next())
            .and_then(crate::encode::b64u_decode)
            .and_then(|b| String::from_utf8(b).ok())
            .unwrap_or_default();
        assert_eq!(decoded, "https://cdn.cmp.example/sdk/otBannerSdk.js");
    }

    fn keyed_cfg() -> RewriteConfig {
        let mut c = cfg();
        c.codec = Codec::Keyed {
            prefix: "/zl/".into(),
            key: core::array::from_fn(|i| i as u8),
        };
        c
    }

    #[test]
    fn js_literal_origin_only_token_stays_slash_free() {
        let c = keyed_cfg();
        let mut r = Rewriter::new(c.clone());
        r.set_base("https://www.startpage.com/");
        let key: [u8; 16] = core::array::from_fn(|i| i as u8);
        let js = r#"var a="https://cdn.startpage.com";var b=a+"/sp/cdn/images/x.svg";"#;
        let out = r.rewrite_js_body(js);
        let token = crate::encode::b64u_encode(&crate::encode::keyed_token(
            &key,
            b"https://cdn.startpage.com",
        ));
        let route = format!("/zl/{}", token);
        assert!(
            out.contains(&route),
            "origin-only literal routes slash-free: {}",
            out
        );
        assert!(
            !out.contains("cdn.startpage.com"),
            "dest stays opaque: {}",
            out
        );
        let split = format!("{}/sp/cdn/images/x.svg", route);
        assert_eq!(
            crate::encode::decode_path(&c.codec, "", &split).as_deref(),
            Some("https://cdn.startpage.com/sp/cdn/images/x.svg")
        );
        // a source trailing slash is kept (browser concat semantics)
        let js2 = r#"var a="https://cdn.example/";"#;
        let out2 = r.rewrite_js_body(js2);
        let token2 =
            crate::encode::b64u_encode(&crate::encode::keyed_token(&key, b"https://cdn.example/"));
        assert!(
            out2.contains(&format!("/zl/{}", token2)),
            "source slash kept: {}",
            out2
        );
        // protocol-relative origin-only literal
        let js3 = r#"var a="//cdn.example";"#;
        let out3 = r.rewrite_js_body(js3);
        let token3 =
            crate::encode::b64u_encode(&crate::encode::keyed_token(&key, b"https://cdn.example"));
        assert!(
            out3.contains(&format!("/zl/{}", token3)),
            "protocol-relative origin routes slash-free: {}",
            out3
        );
    }
    #[test]
    fn keyed_script_src_mints_path_preserving_route() {
        let c = keyed_cfg();
        let mut r = Rewriter::new(c.clone());
        r.set_base("https://www.youtube.com/embed/aqz-KE-bpKQ");
        let html = "<script src=\"https://www.youtube.com/s/_/ytembeds/_/js/k=ytembeds.base.en_US.x.2021.O/am=A/d=1/rs=R/m=root,base?cb=42\" id=\"base-js\"></script>";
        let out = format!("{}{}", r.process(html), r.finish());
        let token = crate::encode::b64u_encode(&crate::encode::keyed_token(
            &core::array::from_fn(|i| i as u8),
            b"https://www.youtube.com",
        ));
        let expected = format!(
            "/zl/{}{}",
            token,
            "/s/_/ytembeds/_/js/k=ytembeds.base.en_US.x.2021.O/am=A/d=1/rs=R/m=root,base?cb=42"
        );
        assert!(
            out.contains(&expected),
            "origin-only token + visible path/query: {}",
            out
        );
    }

    #[test]
    fn opaque_script_src_short_filename_gains_fragment() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://site.example/");
        let out = format!(
            "{}{}",
            r.process(r#"<script src="https://cdn.example/a"></script>"#),
            r.finish()
        );
        let qa = cfg().encode_url("https://cdn.example/a");
        assert!(
            out.contains(&format!("src=\"{}#a\"", qa)),
            "short filename over an opaque route: {}",
            out
        );
    }

    #[test]
    fn route_visible_tail_units() {
        let c = keyed_cfg();
        let token = crate::encode::b64u_encode(&crate::encode::keyed_token(
            &core::array::from_fn(|i| i as u8),
            b"https://cdn.example",
        ));
        let split = format!("/zl/{token}/a/b.js");
        assert_eq!(route_visible_tail(&c, &split), "/a/b.js");
        let opaque = format!("/zl/{token}");
        assert_eq!(route_visible_tail(&c, &opaque), "");
    }

    #[test]
    fn keyed_split_script_src_gains_no_fragment() {
        let c = keyed_cfg();
        let mut r = Rewriter::new(c.clone());
        r.set_base("https://duckduckgo.com/");
        let doc = r#"<script src="/static-pages/home-desktop/_next/static/chunks/x.js"></script>"#;
        let out = format!("{}{}", r.process(doc), r.finish());
        let token = crate::encode::b64u_encode(&crate::encode::keyed_token(
            &core::array::from_fn(|i| i as u8),
            b"https://duckduckgo.com",
        ));
        let expected = format!(
            "/zl/{}/static-pages/home-desktop/_next/static/chunks/x.js",
            token
        );
        assert!(
            out.contains(&expected),
            "split route with visible path: {}",
            out
        );
        assert!(
            !out.contains("#x.js"),
            "no fragment on a split route: {}",
            out
        );
    }

    #[test]
    fn turbopack_fallback_base_routes_to_split_form() {
        let c = keyed_cfg();
        let mut r = Rewriter::new(c.clone());
        r.set_base(
            "https://duckduckgo.com/static-pages/home-desktop/_next/static/chunks/turbopack-26asm.js",
        );
        let runtime = r#"var w="string"==typeof TURBOPACK_CHUNK_BASE_PATH?TURBOPACK_CHUNK_BASE_PATH:"/static-pages/home-desktop/_next/";"#;
        let out = r.rewrite_js_body(runtime);
        let token = crate::encode::b64u_encode(&crate::encode::keyed_token(
            &core::array::from_fn(|i| i as u8),
            b"https://duckduckgo.com",
        ));
        let expected = format!("/zl/{}/static-pages/home-desktop/_next/", token);
        assert!(out.contains(&expected), "routed chunk base: {}", out);
        assert!(
            !out.contains(r#""/static-pages/home-desktop/_next/""#),
            "no verbatim fallback: {}",
            out
        );
    }

    #[test]
    fn turbopack_chunk_key_protocol_holds_through_engine() {
        let c = keyed_cfg();
        let mut r = Rewriter::new(c.clone());
        r.set_base("https://duckduckgo.com/");
        let doc = r#"<script src="/static-pages/home-desktop/_next/static/chunks/x.js"></script>"#;
        let out = format!("{}{}", r.process(doc), r.finish());
        let src_attr = out
            .split("src=")
            .nth(1)
            .and_then(|s| s.split('"').nth(1))
            .unwrap_or_default();
        let mut r2 = Rewriter::new(c.clone());
        r2.set_base(
            "https://duckduckgo.com/static-pages/home-desktop/_next/static/chunks/turbopack-26asm.js",
        );
        let runtime = r#"var w="string"==typeof TURBOPACK_CHUNK_BASE_PATH?TURBOPACK_CHUNK_BASE_PATH:"/static-pages/home-desktop/_next/";"#;
        let w = r2.rewrite_js_body(runtime);
        let base_val = w.rsplit('"').nth(1).unwrap_or_default();
        assert_eq!(
            format!("{}{}", base_val, "static/chunks/x.js"),
            src_attr,
            "raw src key equality: base={} src={}",
            base_val,
            src_attr
        );
    }

    #[test]
    fn legacy_script_src_keeps_opaque_route() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://site.example/page.html");
        let out = format!(
            "{}{}",
            r.process("<script src=\"https://cdn.example/sdk/app.js\"></script>"),
            r.finish()
        );
        let route = cfg().encode_url("https://cdn.example/sdk/app.js");
        assert!(
            out.contains(&format!("src=\"{}#app.js\"", route)),
            "legacy stays opaque + fragment: {}",
            out
        );
    }

    #[test]
    fn keyed_script_src_long_path_keeps_opaque_route() {
        let c = keyed_cfg();
        let long_seg = "a".repeat(2100);
        let src = format!("https://cdn.example/{}/x.js", long_seg);
        let mut r = Rewriter::new(c.clone());
        r.set_base("https://site.example/");
        let out = format!(
            "{}{}",
            r.process(&format!("<script src=\"{}\"></script>", src)),
            r.finish()
        );
        let opaque = c.encode_url(&src);
        assert!(
            out.contains(&opaque),
            "long path falls back to the opaque route: {}",
            out
        );
        assert!(
            !out.contains(&long_seg),
            "no visible tail beyond the recoverPath cap: {}",
            out
        );
    }

    #[test]
    fn keyed_script_src_with_own_fragment_keeps_it() {
        let c = keyed_cfg();
        let mut r = Rewriter::new(c.clone());
        r.set_base("https://site.example/");
        let out = format!(
            "{}{}",
            r.process("<script src=\"https://cdn.example/b.js#own\"></script>"),
            r.finish()
        );
        assert!(
            out.contains("/b.js#own"),
            "visible path and own fragment: {}",
            out
        );
        assert!(!out.contains("#own#"), "no doubled fragment: {}", out);
    }

    #[test]
    fn script_src_fragment_shapes() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://site.example/page.html");
        let out = format!(
            "{}{}",
            r.process(
                "<script src=\"https://cdn.example/a.js?v=2\"></script><script src=\"https://cdn.example/b.js#own\"></script><script src=\"https://cdn.example/\"></script><a href=\"https://cdn.example/c.js\">x</a><img src=\"https://cdn.example/d.png\">"
            ),
            r.finish()
        );
        // Query is stripped from the filename fragment.
        let qa = cfg().encode_url("https://cdn.example/a.js?v=2");
        assert!(
            out.contains(&format!("src=\"{}#a.js\"", qa)),
            "query stripped from the fragment: {}",
            out
        );

        let qb = cfg().encode_url("https://cdn.example/b.js");
        assert!(
            out.contains(&format!("src=\"{}#own\"", qb)),
            "own fragment kept, no second one: {}",
            out
        );
        // Root-only path: no filename to expose, no fragment.
        let qc = cfg().encode_url("https://cdn.example/");
        assert!(
            out.contains(&format!("src=\"{}\"", qc)),
            "root-only src untouched: {}",
            out
        );
        assert!(
            !out.contains("#c.js"),
            "anchor href gains no fragment: {}",
            out
        );
        assert!(
            !out.contains("#d.png"),
            "img src gains no fragment: {}",
            out
        );
    }

    #[test]
    fn importmap_script_routes_through_the_engine() {
        let c = keyed_cfg();
        let mut r = Rewriter::new(c.clone());
        r.set_base("https://site.example/dir/page.html");
        let html = "<script type=\"importmap\">{\"imports\":{\"lodash\":\"https://cdn.example/l.js\"},\"scopes\":{\"https://site.example/app/\":{\"widget\":\"https://cdn.example/w.js\"}}}</script>";
        let out = format!("{}{}", r.process(html), r.finish());
        assert!(
            out.contains(&format!(
                "\"lodash\":\"{}\"",
                c.encode_url("https://cdn.example/l.js")
            )),
            "bare key intact, value routed: {}",
            out
        );
        let token = crate::encode::b64u_encode(&crate::encode::keyed_token(
            &core::array::from_fn(|i| i as u8),
            b"https://site.example",
        ));
        let split_scope = format!("/zl/{}/app/", token);
        assert!(
            out.contains(&split_scope),
            "scope prefix key rides the split form: {}",
            out
        );
        assert!(
            out.contains(&format!(
                "\"widget\":\"{}\"",
                c.encode_url("https://cdn.example/w.js")
            )),
            "scope value routed: {}",
            out
        );
    }

    #[test]
    fn importmap_invalid_json_stays_verbatim() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://site.example/");
        let html = "<script type=\"importmap\">{not json at all</script>";
        let out = format!("{}{}", r.process(html), r.finish());
        assert!(out.contains("{not json at all"), "verbatim: {}", out);
    }

    #[test]
    fn format_attr_quotes_values_that_need_it() {
        assert_eq!(format_attr("title", "plain", None), "title=plain");
        assert_eq!(format_attr("title", "a=b", None), "title=\"a=b\"");
        assert_eq!(format_attr("title", "a`b", None), "title=\"a`b\"");
        assert_eq!(format_attr("title", "a<b", None), "title=\"a&lt;b\"");
        // An explicit quote style is preserved.
        assert_eq!(format_attr("title", "a<b", Some('\'')), "title='a&lt;b'");
    }

    #[test]
    fn entity_decoded_gt_cannot_break_out_of_attrs() {
        // img as real, script-bearing markup.
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let out = format!(
            "{}{}",
            r.process("<span title=x&gt;<img src=x onerror=alert(1)>>hi</span>"),
            r.finish()
        );
        assert!(
            out.contains("title=\"x&gt;&lt;img\""),
            "quoted and escaped: {}",
            out
        );
        assert!(!out.contains("title=x"), "unquoted again: {}", out);
        assert!(!out.contains("<img src=x"), "breakout: {}", out);
    }

    #[test]
    fn unquoted_entity_value_round_trips() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let out = format!(
            "{}{}",
            r.process("<p title=a&amp;lt;b>x</p><img src=\"https://t.example/i.png\">"),
            r.finish()
        );
        assert!(
            out.contains("title=\"a&amp;lt;b\""),
            "quoted and escaped re-emit: {}",
            out
        );
        assert!(
            out.contains(&cfg().encode_url("https://t.example/i.png")),
            "later markup rewritten: {}",
            out
        );
    }

    #[test]
    fn apostrophe_in_unquoted_attr_does_not_eat_document() {
        // that swallows the rest of the document.
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let out = format!(
            "{}{}",
            r.process("<p class=it's>hi</p><img src=\"https://t.example/i.png\">"),
            r.finish()
        );
        assert!(out.contains("class=\"it's\""), "quoted re-emit: {}", out);
        assert!(out.contains("hi</p>"), "closed at '>': {}", out);
        assert!(
            out.contains(&cfg().encode_url("https://t.example/i.png")),
            "later markup rewritten: {}",
            out
        );
    }

    #[test]
    fn slash_separated_attributes_still_rewrite() {
        // part of the name.
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let out = format!(
            "{}{}{}",
            r.process("<img/src=\"https://t.example/x.gif\">"),
            r.process("<a/href=\"https://t.example/p\">x</a>"),
            r.finish()
        );
        assert!(
            out.contains(&cfg().encode_url("https://t.example/x.gif")),
            "img src rewritten: {}",
            out
        );
        assert!(
            out.contains(&cfg().encode_url("https://t.example/p")),
            "a href rewritten: {}",
            out
        );
        // The folded '/' still separates: no `<imgsrc=` / `<ahref=`.
        assert!(out.contains("<img src="), "img tag name intact: {}", out);
        assert!(out.contains("<a href="), "a tag name intact: {}", out);

        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let out = r.process("<a/b/href=\"https://t.example/p\">x</a>");
        assert!(
            out.contains(&cfg().encode_url("https://t.example/p")),
            "href after a second slash rewritten: {}",
            out
        );
    }

    #[test]
    fn absolute_urls_get_the_same_normalization_as_relative_ones() {
        let enc = |s: &str| {
            let mut r = Rewriter::new(cfg());
            r.set_base("https://example.com/");
            let out = format!("{}{}", r.process(s), r.finish());
            out
        };
        for (src, want) in [
            (
                "<img src=\"https://EXAMPLE.com/P\">",
                "https://example.com/P",
            ),
            (
                "<img src=\"https://ex\tample.com/p\">",
                "https://example.com/p",
            ),
            ("<a href=\"https://ex.com/a\nb\">", "https://ex.com/ab"),
            ("<a href=\"https://ex.com\\a\\b\">", "https://ex.com/a/b"),
        ] {
            let out = enc(src);
            assert!(
                out.contains(&cfg().encode_url(want)),
                "{:?} should route {:?}: {}",
                src,
                want,
                out
            );
        }
    }

    #[test]
    fn comment_ends_at_incorrect_close_form() {
        // must not sleep until the next "-->".
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let out = format!(
            "{}{}",
            r.process("<!-- x --!><img src=\"https://t.example/p.gif\"><!-- y -->"),
            r.finish()
        );
        assert!(
            out.contains(&cfg().encode_url("https://t.example/p.gif")),
            "img after --!> rewritten: {}",
            out
        );
        assert!(out.contains("--!>"), "marker kept: {}", out);
    }

    #[test]
    fn multibyte_comment_tail_does_not_panic() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let a = r.process("<!-- €");
        let b = r.process(" mid");
        let c = r.process("dle --> tail");
        let out = format!("{}{}{}", a, b, c);
        assert_eq!(out, "<!-- € middle --> tail");
    }

    #[test]
    fn split_script_tag_still_rewrites_body() {
        // tag split across chunks still classifies as script.
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let a = r.process("<scr");
        let b = r.process("ipt>var u='https://t.example/x';</script>");
        let out = format!("{}{}", a, b);
        assert!(
            out.contains(&cfg().encode_url("https://t.example/x")),
            "script body literal rewritten: {}",
            out
        );
    }

    #[test]
    fn split_head_tag_injects_bootstrap_before_scripts() {
        // split head tag: bootstrap lands before the page's scripts
        let mut r = Rewriter::new(RewriteConfig::default());
        r.set_base("https://example.com/");
        let a = r.process("<he");
        let b = r.process("ad><script>var s=1;</script>");
        let out = format!("{}{}", a, b);
        let bi = out.find("bootstrap.js").unwrap();
        let si = out.find("var s=1").unwrap();
        assert!(bi < si, "bootstrap before page scripts: {}", out);
    }

    #[test]
    fn close_tag_prefix_in_string_does_not_end_script() {
        // string "</scripts" inside a script body never ends it.
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let out = format!(
            "{}{}",
            r.process("<script>var s=\"</scripts\";var u='https://t.example/x';</script>"),
            r.finish()
        );
        assert!(
            out.contains(&cfg().encode_url("https://t.example/x")),
            "literal after the string rewritten: {}",
            out
        );
        assert!(out.contains("</scripts"), "string intact: {}", out);
    }

    #[test]
    fn antiframe_computed_arm_folds_castle_frame_check() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://x.com/");
        r.set_antiframe_computed(true);
        let out = r.rewrite_js_body(
            "Ez=`top`;Iae=function(){try{return d(v,typeof window,J,B,N,T)&&window.self===window[Ez]}catch{return DE}}",
        );
        assert!(out.contains("self===self"), "frame check folds: {out}");
        assert!(!out.contains("window[Ez]"), "frame check folds: {out}");
        let mut off = Rewriter::new(cfg());
        off.set_base("https://x.com/");
        let plain = off.rewrite_js_body(
            "Ez=`top`;Iae=function(){try{return d(v,typeof window,J,B,N,T)&&window.self===window[Ez]}catch{return DE}}",
        );
        assert!(
            plain.contains("window[Ez]"),
            "default keeps the read: {plain}"
        );
    }

    #[test]
    fn double_escaped_script_closes_at_the_real_end() {
        // as markup: URL literals unrewritten, antiframe skipped.
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let out = format!(
            "{}{}",
            r.process(
                "<script><!--\ndocument.write('<script>a</script>');\nvar u = \"https://cdn.x.com/a.js\";\nif (top.location != self.location) top.location = location;\n//--></script><img src=\"https://t.example/z.gif\">"
            ),
            r.finish()
        );
        assert!(
            out.contains(&cfg().encode_url("https://cdn.x.com/a.js")),
            "literal after the double-escaped close rewritten: {}",
            out
        );
        assert!(out.contains("document.write"), "body intact: {}", out);

        // real close tag is rewritten as markup, not swallowed.
        assert!(
            out.contains(&cfg().encode_url("https://t.example/z.gif")),
            "markup after the real close rewritten: {}",
            out
        );
    }

    #[test]
    fn escaped_comment_script_still_closes_normally() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let out = format!(
            "{}{}",
            r.process(
                "<script><!-- guard\nvar u = \"https://cdn.x.com/a.js\";\n//--></script><img src=\"https://t.example/z.gif\">"
            ),
            r.finish()
        );
        assert!(
            out.contains(&cfg().encode_url("https://cdn.x.com/a.js")),
            "literal inside the escaped block rewritten: {}",
            out
        );
        assert!(
            out.contains(&cfg().encode_url("https://t.example/z.gif")),
            "markup after the close rewritten: {}",
            out
        );
    }

    #[test]
    fn partial_comment_open_waits_for_more_input() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let a = r.process("<!");
        let b = r.process("-- a > <script> never closed -->");
        let c = r.process("<img src=\"https://t.example/z.gif\">");
        let out = format!("{}{}{}", a, b, c);
        assert!(
            out.contains(&cfg().encode_url("https://t.example/z.gif")),
            "img after the comment rewritten: {}",
            out
        );
    }

    #[test]
    fn rcdata_rawtext_content_not_rewritten_as_markup() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let html = r#"<textarea><a href="https://t.example/p">x</a></textarea><noembed><a href="https://t.example/n">z</a></noembed><xmp><a href="https://t.example/x">w</a></xmp>"#;
        let out = format!("{}{}", r.process(html), r.finish());
        assert_eq!(out, html, "raw text verbatim");
    }

    #[test]
    fn html5_colon_entity_decodes_in_urls() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/dir/page.html");
        let a = format!(
            "{}{}",
            r.process("<a href=\"https&colon;//t.example/a\">c</a>"),
            r.finish()
        );
        assert_eq!(decoded_attr(&a, "href"), "https://t.example/a", "{}", a);
        let b = format!(
            "{}{}",
            r.process("<a href=\"/x&num;frag\">n</a>"),
            r.finish()
        );
        assert!(b.contains("#frag"), "fragment client-side: {}", b);
        assert!(
            b.contains(&cfg().encode_url("https://example.com/x")),
            "{}",
            b
        );
        let c = format!("{}{}", r.process("<a href=\"/y&sol;z\">s</a>"), r.finish());
        assert!(
            c.contains(&cfg().encode_url("https://example.com/y/z")),
            "{}",
            c
        );
    }

    #[test]
    fn blocked_raw_swallows_close_tagless_body_bounded() {
        let c = RewriteConfig {
            block_hosts: vec!["ads.example.net".into()],
            ..cfg()
        };
        let mut r = Rewriter::new(c);
        r.set_base("https://example.com/");
        let mut out = r.process("<script src=\"https://cdn.ads.example.net/x.js\">");
        out.push_str(&r.process(&"x".repeat(DROP_RAW_CAP * 4)));
        assert!(
            r.buf.len() <= DROP_RAW_CAP,
            "swallow buffer bounded without a close tag: {}",
            r.buf.len()
        );
        out.push_str(&r.process("</script>after"));
        out.push_str(&r.finish());
        assert!(!out.contains("ads.example.net"), "blocked: {}", out);
        assert!(out.contains("after"), "post-close text survives: {}", out);
    }

    #[test]
    fn svg_self_closed_blocked_script_keeps_document() {
        let c = RewriteConfig {
            block_hosts: vec!["ads.example".into()],
            ..cfg()
        };
        let mut r = Rewriter::new(c);
        r.set_base("https://example.com/");
        let mut out =
            r.process(r#"<svg><script href="https://ads.example/t.js"/></svg><p>before</p>"#);
        out.push_str(&r.process(&"<p>fill</p>".repeat(90000)));
        out.push_str(&r.process("<p>after</p>"));
        out.push_str(&r.finish());
        assert!(!out.contains("ads.example"), "blocked: {}", out);
        assert!(out.contains("before"), "early content: {}", out);
        assert!(out.contains("after"), "late content: {}", out);
    }

    #[test]
    fn svg_self_closed_script_returns_to_markup() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let out = r.process(
            r#"<svg><script href="https://cdn.example.com/t.js"/></svg><a href="https://example.com/next">n</a>"#,
        );
        let out = out + &r.finish();
        assert!(
            out.contains(&cfg().encode_url("https://example.com/next")),
            "post-svg anchor routed: {}",
            out
        );
    }

    #[test]
    fn math_self_closed_style_keeps_document() {
        // MathML arm: same shape as the svg one.
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let mut out = r.process("<math><style href='x.css'/></math><p>keep</p>");
        out.push_str(&r.process(&"<p>fill</p>".repeat(90000)));
        out.push_str(&r.process("<p>after</p>"));
        out.push_str(&r.finish());
        assert!(out.contains("keep"), "early content: {}", out);
        assert!(out.contains("after"), "late content: {}", out);
    }

    #[test]
    fn plain_self_closed_script_stays_raw() {
        // scope guard: OUTSIDE foreign content browsers ignore

        // its body still gets the JS-literal pass.
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let out = r.process(r#"<script/>var u = "https://cdn.example.net/a.js";</script>tail"#);
        let out = out + &r.finish();
        assert!(
            out.contains(&cfg().encode_url("https://cdn.example.net/a.js")),
            "script body rewritten: {}",
            out
        );
        assert!(out.contains("tail"), "post-script text: {}", out);
    }

    #[test]
    fn svg_open_style_keeps_css_pass() {
        // <style> body inside svg keeps the css-block pass.
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let mut out =
            r.process("<svg><style>a{background:url(https://example.com/i.png)}</style></svg>");
        out.push_str(&r.finish());
        assert!(
            out.contains(&cfg().encode_url("https://example.com/i.png")),
            "css pass ran: {}",
            out
        );
    }

    #[test]
    fn normal_raw_block_stays_untrimmed() {
        // buffers whole until its close tag (browser raw-text parity).
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let big = "var x = 1;".repeat(60000);
        let _ = r.process("<script>");
        let _ = r.process(&big);
        assert!(
            r.buf.len() >= big.len(),
            "normal raw buffer untouched: {}",
            r.buf.len()
        );
        let mut out = r.process("</script>done");
        out.push_str(&r.finish());
        assert!(out.contains("var x = 1;"), "script body survives");
        assert!(out.contains("done"));
    }
    #[test]
    fn userinfo_url_literals_stay_verbatim() {
        // userinfo URLs are config, not requests; real fetch URLs route
        let r = Rewriter::new(cfg());
        let dsn = "https://abc123@o456.ingest.sentry.io/42";
        let js = format!(
            "Sentry.init({{ dsn: '{}' }}); fetch('https://www.example.com/api');",
            dsn
        );
        let out = r.rewrite_js_body(&js);
        assert!(out.contains(dsn), "DSN literal must stay verbatim: {out}");
        let route = format!(
            "/j/{}",
            crate::encode::b64u_encode(b"https://www.example.com/api")
        );
        assert!(
            out.contains(&route),
            "browser-owned fetch URL must still route: {out}"
        );
    }
    #[test]
    fn userinfo_gate_is_authority_only() {
        let r = Rewriter::new(cfg());

        let out = r.rewrite_js_body("fetch('https://www.example.com/mail?to=a@b.com')");
        let route = format!(
            "/j/{}",
            crate::encode::b64u_encode(b"https://www.example.com/mail?to=a@b.com")
        );
        assert!(out.contains(&route), "query @ must not gate: {out}");
        // The inline handler path uses the same literal gate.
        let mut r2 = Rewriter::new(cfg());
        let html = r#"<a onclick="send('https://key@host.example/42')">u</a>"#;
        let out2 = r2.process(html);
        assert!(
            out2.contains("https://key@host.example/42"),
            "inline handler literal keeps verbatim value: {out2}"
        );
    }
    #[test]
    fn userinfo_html_attributes_still_route() {
        let mut r = Rewriter::new(cfg());
        let out = r.process(r#"<a href="https://user:pw@example.com/x">u</a>"#);
        let route = format!(
            "/j/{}",
            crate::encode::b64u_encode(b"https://user:pw@example.com/x")
        );
        assert!(out.contains(&route), "href routing must not change: {out}");
    }

    #[test]
    fn prefetch_collects_routed_subresources_and_skips_blocked_hosts() {
        let mut c = cfg();
        c.origin = "https://jet.example.com".to_string();
        c.block_hosts = vec!["ads.example.net".to_string()];
        let mut r = Rewriter::new(c);
        r.set_base("https://example.com/page/");
        r.set_prefetch_collect(true);
        r.process(
            r#"<html><head><link rel="stylesheet" href="/s.css"><link rel="preload" href="/f.woff2" as="font"><link rel="icon" href="/i.png"></head><body><script src="https://example.com/app.js"></script><script src="https://ads.example.net/t.js"></script><img src="/pic.png"></body></html>"#,
        );
        r.finish();
        let drained = r.take_prefetch_urls();
        assert_ne!(drained, "[]", "routes must collect");
        assert!(drained.contains("\"script\""), "{drained}");
        assert!(drained.contains("\"style\""), "{drained}");
        assert!(drained.contains("\"font\""), "{drained}");
        assert!(drained.contains("\"image\""), "{drained}");

        assert!(!drained.contains("ads.example.net"), "{drained}");
        assert!(!drained.contains("pic.png"), "{drained}");
        assert_eq!(r.take_prefetch_urls(), "[]");
    }

    #[test]
    fn prefetch_dedups_ignores_non_routes_and_stays_off_by_default() {
        let mut c = cfg();
        c.origin = "https://jet.example.com".to_string();
        let mut r = Rewriter::new(c);
        r.set_base("https://example.com/");
        r.set_prefetch_collect(true);
        r.process(
            r#"<script src="/a.js"></script><script src="/a.js"></script><a href="/page">x</a>"#,
        );
        r.finish();
        let drained = r.take_prefetch_urls();

        assert_eq!(drained.matches("\"script\"").count(), 1, "{drained}");
        let mut r2 = Rewriter::new(cfg());
        r2.set_base("https://example.com/");
        r2.process(r#"<script src="/a.js"></script>"#);
        r2.finish();
        assert_eq!(r2.take_prefetch_urls(), "[]");
    }
}
