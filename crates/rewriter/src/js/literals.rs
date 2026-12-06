//! Targeted JS URL string-literal rewriting. No AST, by design: scan
//! string literals ('...', "...", backtick-quoted) and rewrite the ones
//! that look like URLs (scheme-absolute http(s)/ws(s) or protocol-relative).
//! Relative literals are left alone: the runtime bootstrap and the SW
//! resolve those at request time. URL literals stay scan-based by
//! design, but #235 shipped the one AST pass the runtime needed
//! (js/globals.rs: location reads -> the #236 virtual location);
//! a general AST rewrite remains unscheduled (#146).

/// #449: does this script body pin its generated URLs to an origin
/// with an anchored regex (a `/^https?:.../` literal or a
/// `RegExp("...")` source beginning `^https?:` / `^https?:\:`)? Such
/// loaders sanity-validate the URLs they build (gapi's "Bad hint:
/// failed sanity", LobsterBrowse #154): a route token fails the pin
/// and the loader throws before any fetch. The scan is a plain
/// substring match on the raw body - the needles are regex-specific
/// byte sequences, and a false positive only skips the literal pass
/// (the runtime seams still route every request), so the failure
/// direction is safe.
pub fn has_origin_pinning_regex(js: &str) -> bool {
    js.contains("^https?:") || js.contains("^https?\\:")
}

/// Rewrite URL-like string literals in a <script> body, with the
/// per-site JSON-unicode-escape gate armed (#714: Google's
/// AF_initDataCallback jsdata spells '=' and '&' as \\u003d/\\u0026
/// inside its URL literals; the unescaped VALUE is probed and routed).
/// Implies the forced pass (no #449 pin gate) - the opt-in is a
/// per-site siteconfig decision, same owner-host scope as #618.
pub fn rewrite_script_unescaped(js: &str, enc: &dyn Fn(&str) -> String) -> String {
    rewrite_literals(js, enc, true, true, false)
}

/// Rewrite URL-like string literals in a <script> body.
pub fn rewrite_script(js: &str, enc: &dyn Fn(&str) -> String) -> String {
    // #449: an origin-pinning body keeps its URL literals verbatim:
    // the loader validates the URLs it builds. The callers still run
    // their other passes (frame-buster neutralization, #235 globals)
    // over the body.
    if has_origin_pinning_regex(js) {
        return js.to_string();
    }
    rewrite_literals(js, enc, true, false, false)
}

/// #618: the relaxation arm - run the URL-literal pass even on an
/// origin-pinning body. The #449 needle also fires on generic
/// scheme-sanity regexes (the accounts.google.com module chunk), and
/// a skipped pass leaves endpoint literals verbatim; the runtime seams
/// then pass those cross-origin fetches native and their responses
/// are unreadable, which breaks the page. The caller decides (the
/// owner page host, never a third-party CDN's).
pub fn rewrite_script_forced(js: &str, enc: &dyn Fn(&str) -> String) -> String {
    rewrite_literals(js, enc, true, false, false)
}

/// Rewrite URL-like string literals in an inline event handler value.
pub fn rewrite_inline(js: &str, enc: &dyn Fn(&str) -> String) -> String {
    rewrite_literals(js, enc, false, false, false)
}

/// #745: whole-token literal mode (siteconfig js-literal-split "off")
/// keeps origin-only URL literals verbatim, so a runtime
/// new URL(path, base) keeps the real authority instead of collapsing
/// onto the engine origin (x.com jetfuel base). See is_origin_only_url.
pub fn rewrite_script_unescaped_bases(js: &str, enc: &dyn Fn(&str) -> String) -> String {
    rewrite_literals(js, enc, true, true, true)
}

/// #745: see rewrite_script_unescaped_bases.
pub fn rewrite_script_bases(js: &str, enc: &dyn Fn(&str) -> String) -> String {
    if has_origin_pinning_regex(js) {
        return js.to_string();
    }
    rewrite_literals(js, enc, true, false, true)
}

/// #745: see rewrite_script_unescaped_bases.
pub fn rewrite_script_forced_bases(js: &str, enc: &dyn Fn(&str) -> String) -> String {
    rewrite_literals(js, enc, true, false, true)
}

/// Regex-vs-division disambiguation: the longest keyword that can
/// precede a regex literal ("instanceof"); anything longer is an
/// identifier and cannot be one of these.
pub(crate) const MAX_KEYWORD: usize = 11;

fn rewrite_literals(
    js: &str,
    enc: &dyn Fn(&str) -> String,
    allow_template: bool,
    unescape_unicode: bool,
    keep_origin_bases: bool,
) -> String {
    let mut out = String::with_capacity(js.len() + 64);
    let b = js.as_bytes();
    let mut i = 0;
    // Regex/division state: last significant byte and last short
    // identifier run. A '/' starts a regex literal only where an
    // expression cannot have just ended.
    let mut last_sig: u8 = b';';
    let mut word = [0u8; MAX_KEYWORD];
    let mut wlen = 0usize;
    // #345: was the last identifier run a property name (after '.')?
    // a.in / obj.do are member accesses, never regex-position
    // keywords.
    let mut w_member = false;
    // #722: paren-stack of "was this group opened by an if/while/
    // for/with header keyword" - a '/' after such a group's ')' is a
    // regex start (`if (x) /re/.test(y)`), not division.
    let mut paren_hdr: Vec<bool> = Vec::new();
    let mut last_paren_hdr = false;
    // shortcut: once a quote kind (' " `) fails to terminate, it is
    // never scanned again, or each stray one rescans to EOF and the
    // whole file goes quadratic. Later literals of that kind in an
    // already-broken script stay unrewritten; upgrade if it bites.
    let mut dead = [false; 3];
    while i < b.len() {
        let c = b[i];
        // Comments: skip verbatim (never rewrite inside comments).
        if c == b'/' && i + 1 < b.len() && b[i + 1] == b'/' {
            if let Some(nl) = js[i..].find('\n') {
                out.push_str(&js[i..i + nl]);
                i += nl;
                continue;
            } else {
                out.push_str(&js[i..]);
                break;
            }
        }
        if c == b'/' && i + 1 < b.len() && b[i + 1] == b'*' {
            if let Some(end) = js[i + 2..].find("*/") {
                out.push_str(&js[i..i + 2 + end + 2]);
                i += 2 + end + 2;
                continue;
            } else {
                out.push_str(&js[i..]);
                break;
            }
        }
        // Regex literal: copy the body verbatim. A quote inside a
        // regex is a pattern character, not a string delimiter; in
        // YouTube's base.js a messageRegExp embeds a quoted URL, and
        // rewriting it injected '/' characters from the engine route
        // that terminated the pattern early and broke the whole
        // script's parse (#122).
        if c == b'/' && regex_allowed(last_sig, &word[..wlen], w_member, last_paren_hdr) {
            if let Some(close) = find_regex_end(&js[i + 1..]) {
                out.push_str(&js[i..i + 1 + close + 1]);
                i += 1 + close + 1;
                last_sig = b'x'; // a regex literal is a value
                wlen = 0;
                w_member = false;
                continue;
            }
            // No closing '/' before a line break: not a regex. The
            // probed bytes were only looked at, nothing pushed yet;
            // fall through and treat this '/' as division.
        }
        let qi = match c {
            b'\'' => 0,
            b'"' => 1,
            96u8 if allow_template => 2,
            _ => 3,
        };
        if qi < 3 && !dead[qi] {
            let q = c as char;
            // #176: a template literal is ONE token, substitutions
            // included: its text is never code, so a '//' or quote in
            // template text must not restart the scanner and
            // suppress rewriting for the rest of the line. The old
            // scanner bailed on '${', which did exactly that.
            let close = if q == '\u{60}' {
                find_template_end(&js[i + 1..])
            } else {
                find_literal_end(&js[i + 1..], q)
            };
            dead[qi] = close.is_none();
            if let Some(close) = close {
                let inner = &js[i + 1..i + 1 + close];
                // #75: JSON-embedded URLs spell the slashes escaped
                // (backslash-slash), e.g. google image tiles and
                // most JSON blobs. Undo that one escape before
                // classifying; anything else stays untouched
                // (conservative default).
                let unesc = json_unescape(inner);
                // #714: with the per-site opt-in, JSON-style \uXXXX
                // escapes unescape too (the ds:5 CheckConnection
                // handshake URL). The emitted output is the engine
                // route, so the escapes never re-enter the page
                // source; without the opt-in this resolves to None
                // and the verbatim bail below holds byte-for-byte.
                let cand = unesc.clone().or_else(|| {
                    if unescape_unicode {
                        json_unicode_unescape(inner)
                    } else {
                        None
                    }
                });
                let probe = cand.as_deref().unwrap_or(inner);
                // A template with substitutions is dynamic: encoding
                // its text would freeze '${...}' into a static
                // route.
                let dyn_tmpl = q == '\u{60}' && inner.contains("${");
                if !dyn_tmpl
                    && looks_like_url(probe)
                    && !(keep_origin_bases && is_origin_only_url(probe))
                {
                    out.push(q);
                    match cand {
                        Some(u) => out.push_str(&enc(u.trim())),
                        None => out.push_str(&rewrite_quoted_body(inner, enc)),
                    }
                    out.push(q);
                } else if !dyn_tmpl && unesc.is_none() && looks_like_rel_asset(inner) {
                    // #131: never route escaped literals (the same
                    // rule as rewrite_quoted_body - broken JS is
                    // worse than a missed rewrite the runtime paths
                    // still recover).
                    out.push(q);
                    out.push_str(&enc(inner.trim()));
                    out.push(q);
                } else {
                    out.push_str(&js[i..i + 1 + close + 1]);
                }
                i += 1 + close + 1;
                last_sig = b'x'; // a string literal is a value
                wlen = 0;
                w_member = false;
                continue;
            }
        }
        // Identifier runs feed the keyword check in regex_allowed.
        if c == b'_' || c == b'$' || c.is_ascii_alphabetic() {
            let start = i;
            i += 1;
            while i < b.len() && (b[i] == b'_' || b[i] == b'$' || b[i].is_ascii_alphanumeric()) {
                i += 1;
            }
            out.push_str(&js[start..i]);
            let run = &js[start..i];
            // Module specifiers (#126): 'from "..."' and 'import
            // "..."' / 'import("...")' inside an inline script resolve
            // against the document's engine route at fetch time, and
            // the SW cannot recover the destination from the resolved
            // engine-origin path. Route non-bare specifiers here with
            // the same bare rule as the TS pass (routeModuleSpecifier
            // in app/src/worker-imports.ts): package names pass
            // through; scheme, root- and dot-relative specifiers
            // route. The '.' guard excludes property access
            // (x.from("..."), cfg.import("...")).
            if (run == "from" || run == "import") && last_sig != b'.' {
                if let Some((open_end, spec, q, end)) = peek_specifier(js, i, run == "import") {
                    if !spec.contains('\\') && !is_bare_specifier(&spec) {
                        out.push_str(&js[i..open_end]);
                        out.push_str(&enc(&spec));
                        out.push(q);
                        i = end;
                        last_sig = b'x'; // a string literal is a value
                        wlen = 0;
                        w_member = false;
                        continue;
                    }
                }
            }
            if run.len() <= MAX_KEYWORD {
                word[..run.len()].copy_from_slice(run.as_bytes());
                wlen = run.len();
                // #345: last_sig is still the sig BEFORE this run,
                // so '.' here means property access, not a keyword.
                w_member = last_sig == b'.';
            } else {
                wlen = 0; // too long to be a keyword
                w_member = false;
            }
            last_sig = b'x';
            continue;
        }
        let ch_len = utf8_len(c);
        out.push_str(&js[i..(i + ch_len).min(js.len())]);
        i += ch_len;
        match c {
            b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c => {} // keep last_sig
            // #206: postfix ++/-- ENDS an expression, so the '/'
            // after it is division, never a regex start.
            b'+' if last_sig == b'+' => last_sig = b'x',
            b'-' if last_sig == b'-' => last_sig = b'x',
            // #722: header keywords open a paren group whose ')' puts
            // the scanner back in regex position.
            b'(' => {
                paren_hdr.push(
                    !w_member && matches!(&word[..wlen], b"if" | b"while" | b"for" | b"with"),
                );
                last_sig = c;
                wlen = 0;
                w_member = false;
            }
            b')' => {
                last_paren_hdr = paren_hdr.pop().unwrap_or(false);
                last_sig = c;
                wlen = 0;
                w_member = false;
            }
            _ => {
                last_sig = c;
                wlen = 0;
                w_member = false;
            }
        }
    }
    out
}

/// Peek past an identifier run ('from'/'import') for a module
/// specifier string: skip whitespace and, for dynamic import, one
/// opening paren plus whitespace. Returns the offset just past the
/// opening quote, the specifier text, the quote char, and the offset
/// just past the closing quote.
fn peek_specifier(
    js: &str,
    from: usize,
    allow_paren: bool,
) -> Option<(usize, String, char, usize)> {
    let b = js.as_bytes();
    let mut p = from;
    while p < b.len() && matches!(b[p], b' ' | b'\t' | b'\n' | b'\r') {
        p += 1;
    }
    if allow_paren && p < b.len() && b[p] == b'(' {
        p += 1;
        while p < b.len() && matches!(b[p], b' ' | b'\t' | b'\n' | b'\r') {
            p += 1;
        }
    }
    if p >= b.len() || (b[p] != b'"' && b[p] != b'\'') {
        return None;
    }
    let q = b[p] as char;
    let close = find_literal_end(&js[p + 1..], q)?;
    let spec = js[p + 1..p + 1 + close].to_string();
    Some((p + 1, spec, q, p + 1 + close + 1))
}

/// Bare module specifier (node-style package name): no scheme, not
/// root- or dot-relative. Mirrors routeModuleSpecifier in
/// app/src/worker-imports.ts: bare specifiers belong to the runtime
/// import map and pass through untouched.
fn is_bare_specifier(spec: &str) -> bool {
    let s = spec.trim();
    if s.starts_with('/') || s.starts_with('.') {
        return false;
    }
    if let Some(ci) = s.find(':') {
        if crate::encode::is_scheme(&s[..ci]) {
            return false;
        }
    }
    true
}

/// Can a '/' at this position start a regex literal? False positives
/// are harmless: the span is copied verbatim, so the worst case is a
/// missed literal rewrite (the runtime bootstrap catches those at
/// request time). False negatives corrupt the script.
pub(crate) fn regex_allowed(
    last_sig: u8,
    last_word: &[u8],
    word_member: bool,
    paren_header: bool,
) -> bool {
    const KEYWORDS: [&[u8]; 14] = [
        b"return",
        b"typeof",
        b"instanceof",
        b"in",
        b"of",
        b"new",
        b"delete",
        b"void",
        b"case",
        b"do",
        b"else",
        b"throw",
        b"yield",
        // #722: `await /re/` is a regex start, not division.
        b"await",
    ];
    // #345: an identifier after '.' is a property name (a.in,
    // obj.do), never one of these keywords.
    if !word_member && KEYWORDS.contains(&last_word) {
        return true;
    }
    // #722: a '/' after the ')' of an if/while/for/with header is a
    // regex start.
    if last_sig == b')' && paren_header {
        return true;
    }
    matches!(
        last_sig,
        b'(' | b','
            | b'='
            | b':'
            | b'['
            | b'!'
            | b'&'
            | b'|'
            | b'?'
            | b'{'
            | b'}'
            | b';'
            | b'+'
            | b'-'
            | b'*'
            | b'%'
            | b'^'
            | b'<'
            | b'>'
            | b'~'
    )
}

/// Byte offset of the closing '/' of a regex body, scanning
/// conservatively: an unescaped line break means this was not a
/// regex, and a '/' inside a character class does not close it.
pub(crate) fn find_regex_end(s: &str) -> Option<usize> {
    let b = s.as_bytes();
    let mut i = 0;
    let mut in_class = false;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2,
            b'[' => {
                in_class = true;
                i += 1;
            }
            b']' => {
                in_class = false;
                i += 1;
            }
            b'\n' | b'\r' => return None,
            b'/' if !in_class => return Some(i),
            _ => i += 1,
        }
    }
    None
}

/// A URL-like literal: absolute http(s)/ws(s) URL, or protocol-relative.
/// #153: www.w3.org hosts identity URIs, never fetched resources - the
/// XML namespace constants (createElementNS/setAttributeNS/lookupPrefix:
/// "http://www.w3.org/2000/svg", ".../1999/xlink", ".../2000/xmlns/",
/// MathML, RDF) live in bundled JS as plain string literals. Minting a
/// route for one silently changes the namespace argument, createElementNS
/// then builds a plain Element with no .style and React dies mid-commit
/// (excalidraw's "setting 'width'" + provider cascade); setAttributeNS
/// throws NamespaceError the same way (delta.com's Tealeaf). No real app
/// fetches w3.org as a subresource, so the host is excluded wholesale.
fn looks_like_url(s: &str) -> bool {
    let t = s.trim();
    if t.contains(' ') {
        return false;
    }
    // A userinfo-bearing URI can be application configuration (for example,
    // a telemetry DSN). Changing its authority to an opaque engine route
    // corrupts parsers before a browser-owned request is ever made.
    let authority = t
        .split_once("://")
        .map(|(_, rest)| rest)
        .or_else(|| t.strip_prefix("//"));
    if authority.is_some_and(|a| {
        a.split(['/', '?', '#'])
            .next()
            .is_some_and(|host| host.contains('@'))
    }) {
        return false;
    }
    let lower = t.to_ascii_lowercase();
    if lower.starts_with("http://www.w3.org/") || lower.starts_with("https://www.w3.org/") {
        return false;
    }
    // #492: RFC 2606 reserves example.com/.net/.org as documentation
    // hosts, and bundlers ship them as inert placeholder bases
    // (Startpage URL-resolver idiom: a `http://example.com` default
    // base, then URL.pathname+search so the page fetches the derived
    // path against its own origin). Minting a route for the
    // placeholder turned that derived path into a live route to the
    // documentation host and the SW fetched example.com upstream
    // (SERP favicons 404). Exact registrable hosts only: subdomains
    // (api.example.com) are real deployment shapes and keep routing.
    if let Some(a) = authority {
        let host = a.split(['/', '?', '#']).next().unwrap_or("");
        let host = host.split(':').next().unwrap_or("").to_ascii_lowercase();
        if matches!(host.as_str(), "example.com" | "example.net" | "example.org") {
            return false;
        }
    }
    // A bare scheme fragment ("http://", "https://", "ws://",
    // "wss://") is a concatenation prefix, not a URL: minting a
    // route for it leaves a token where the scheme was and the
    // runtime concatenation glues the host straight onto the token
    // (the live startpage ads-iframe strand:
    // /j/<token>www.startpage.com/...). Keep the fragment verbatim;
    // the runtime request seams see the fully-built absolute URL.
    if lower == "http://" || lower == "https://" || lower == "ws://" || lower == "wss://" {
        return false;
    }
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("ws://")
        || lower.starts_with("wss://")
    {
        return true;
    }
    // Protocol-relative: //host/path, but not a plain "//" or "//" inside
    // empty strings.
    t.starts_with("//") && t.len() > 3 && t.as_bytes()[2].is_ascii_alphanumeric()
}

/// #745: an origin-only literal (scheme://host[:port], at most a lone
/// trailing slash) is a URL base, not a fetch target. Apps derive
/// runtime URLs with new URL(path, base); minting a route for the base
/// swaps its authority for the engine origin, so the derived URL
/// collapses onto an engine-origin plain path (x.com jetfuel base
/// https://jf.x.com: new URL("/onboarding/web/landing", "/zl/<tok>")
/// becomes engine-origin /onboarding/web/landing, which the SW resolves
/// to the x.com app shell instead of the jetfuel payload, and React
/// swaps the login card out). Keep the base verbatim, exactly like the
/// bare scheme fragment in looks_like_url: the request seams see the
/// fully built absolute URL and mint it there.
fn is_origin_only_url(s: &str) -> bool {
    let t = s.trim();
    let rest = match t.split_once("://") {
        Some((scheme, r))
            if !scheme.is_empty()
                && scheme
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '-' || c == '.') =>
        {
            r
        }
        _ => match t.strip_prefix("//") {
            Some(r) => r,
            None => return false,
        },
    };
    if rest.is_empty() {
        return false;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.chars().any(|c| c.is_whitespace() || c == '@') {
        return false;
    }
    let tail = &rest[authority.len()..];
    tail.is_empty() || tail == "/"
}

/// #131: dot-relative web-asset literals. Bundlers ship dependency
/// maps as plain string arrays (Vite's __vite__mapDeps:
/// "../chunks/x.js", "./app.css"), and the runtime resolves them
/// against the module's URL before any fetch or import - the SW only
/// ever sees an engine-origin path that every referrer-based recovery
/// resolves against the wrong base (the document, not the module).
/// Route them like absolute URL literals: enc resolves against the
/// serving script's own base. ponytail: the gate is a dot prefix plus
/// a static web-asset extension, no whitespace, no escapes; root-
/// relative and bare filenames stay untouched (document-base
/// resolution at runtime + the bootstrap fetch wrapper are correct
/// there). Widen the extension list only on a live site that needs
/// it - a string that merely looks like an asset path but is used in
/// equality or string surgery is the false-positive ceiling.
fn looks_like_rel_asset(s: &str) -> bool {
    // Whitespace gate sees the raw literal: a padded string stays
    // untouched instead of being trimmed into a route.
    if s.chars().any(|c| c.is_ascii_whitespace()) || s.contains('\\') {
        return false;
    }
    if !(s.starts_with("./") || s.starts_with("../")) {
        return false;
    }
    let lower = s.to_ascii_lowercase();
    [".js", ".mjs", ".css", ".wasm"]
        .iter()
        .any(|e| lower.ends_with(e))
}

/// #75: the JSON escaped-slash form. Undo it only when it is the sole
/// escape form in the literal; any other backslash sequence returns
/// None (the literal is left untouched by the caller).
fn json_unescape(inner: &str) -> Option<String> {
    if !inner.contains("\\/") {
        return None;
    }
    let u = inner.replace("\\/", "/");
    if u.contains('\\') {
        return None;
    }
    Some(u)
}

/// #714 token-diff: JSON-style unicode escapes. Google's
/// AF_initDataCallback jsdata spells '=' and '&' as \\u003d/\\u0026
/// inside its URL literals (the ds:5 CheckConnection handshake URL on
/// accounts.google.com), so the literal carries backslashes and
/// rewrite_quoted_body keeps it verbatim; the page's own origin
/// comparisons then see the real origin while the runtime frame seam
/// routes the navigation to the engine origin, and the handshake dies
/// (MI613e args[23][0] = ""). Unescape \\/ and \\uXXXX ONLY, and only
/// when every resulting char is a printable ASCII non-delimiter
/// (never a quote, backslash or control char, so the re-emitted route
/// cannot change how the literal parses); any other escape returns
/// None and the literal keeps the verbatim bail.
fn json_unicode_unescape(inner: &str) -> Option<String> {
    if !inner.contains('\\') {
        return None;
    }
    let b = inner.as_bytes();
    let mut out = String::with_capacity(inner.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' {
            if i + 1 < b.len() && b[i + 1] == b'/' {
                out.push('/');
                i += 2;
                continue;
            }
            if i + 1 < b.len() && b[i + 1] == b'u' {
                if let Some(hex) = inner.get(i + 2..i + 6) {
                    if let Some(ch) = u16::from_str_radix(hex, 16)
                        .ok()
                        .and_then(|v| char::from_u32(v as u32))
                    {
                        if (' '..='~').contains(&ch)
                            && ch != '"'
                            && ch != '\''
                            && ch != '\\'
                            && ch != '`'
                        {
                            out.push(ch);
                            i += 6;
                            continue;
                        }
                    }
                }
            }
            return None; // unknown or unsafe escape: keep the verbatim bail
        }
        let ch = inner[i..].chars().next()?;
        out.push(ch);
        i += ch.len_utf8();
    }
    Some(out)
}

/// Escaping: if the original literal contained no escapes, the rewrite is
/// plain. If it did (rare for URLs), leave the literal untouched: broken
/// JS is worse than an un-rewritten URL, and the runtime bootstrap still
/// catches most of these at request time.
fn rewrite_quoted_body(inner: &str, enc: &dyn Fn(&str) -> String) -> String {
    if inner.contains('\\') {
        return inner.to_string();
    }
    enc(inner.trim())
}

fn find_literal_end(s: &str, q: char) -> Option<usize> {
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2, // escape: skip next byte
            c if c == q as u8 => return Some(i),
            // Template literals: a dollar-brace substitution may
            // contain nested quotes; bail to stay conservative.
            b'$' if q == 96u8 as char && i + 1 < b.len() && b[i + 1] == b'{' => return None,
            _ => i += 1,
        }
    }
    None
}
/// #176: scan a template literal (past its opening backtick) to the
/// closing backtick. Template TEXT is never code: quotes and
/// comment-looking slashes inside it stay text. '${' opens a
/// substitution, which is code and is scanned for braces, strings
/// and nested templates. None when unterminated.
fn find_template_end(s: &str) -> Option<usize> {
    template_end(s, 0)
}

/// Nesting cap: hostile `${`${`${ chains would otherwise recurse
/// once per level and blow the (1 MB in wasm) stack.
const MAX_TEMPLATE_DEPTH: usize = 32;

fn template_end(s: &str, depth: usize) -> Option<usize> {
    if depth > MAX_TEMPLATE_DEPTH {
        return None;
    }
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2,
            b'`' => return Some(i),
            b'$' if i + 1 < b.len() && b[i + 1] == b'{' => {
                i = find_substitution_end(s, i + 2, depth)?;
            }
            _ => i += 1,
        }
    }
    None
}

/// Offset just past the '}' that closes a '${' substitution opened
/// before s[start..]. Brace depth, string literals and nested
/// templates are all tracked; None when unterminated.
fn find_substitution_end(s: &str, start: usize, nest: usize) -> Option<usize> {
    let b = s.as_bytes();
    let mut i = start;
    let mut depth = 1usize;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2,
            b'{' => {
                depth += 1;
                i += 1;
            }
            b'}' => {
                depth -= 1;
                i += 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            b'\'' | b'"' => {
                let q = b[i];
                i += 1;
                while i < b.len() {
                    if b[i] == b'\\' {
                        i += 2;
                    } else if b[i] == q {
                        i += 1;
                        break;
                    } else {
                        i += 1;
                    }
                }
            }
            b'`' => {
                i += template_end(&s[i + 1..], nest + 1)? + 2;
            }
            _ => i += 1,
        }
    }
    None
}
fn utf8_len(b: u8) -> usize {
    if b < 0x80 {
        1
    } else if b >> 5 == 0b110 {
        2
    } else if b >> 4 == 0b1110 {
        3
    } else {
        4
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slash_after_await_and_header_parens_is_regex_not_division() {
        // #722: `await /re/` and `if (x) /re/` start a regex literal;
        // treating the '/' as division corrupts the script.
        let js = r#"async function f(){await /a+/.test(s);if (x) /b+/.test(s);while (y) /c/.test(s);for (;;) /d/.test(s);with (o) /e/.test(s);var u="https://api.example.com/x";}"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        for re in ["/a+/", "/b+/", "/c/", "/d/", "/e/"] {
            assert!(out.contains(re), "regex {re} corrupted: {out}");
        }
        assert!(out.contains(r#""[https://api.example.com/x]""#), "{}", out);
    }

    #[test]
    fn division_after_parens_stays_division() {
        // (a + b) / c is division; the span is copied verbatim either
        // way, and the literal after it still routes.
        let js = r#"var q=(a+b)/c;var u="https://api.example.com/y";"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains("(a+b)/c"), "{}", out);
        assert!(out.contains(r#""[https://api.example.com/y]""#), "{}", out);
    }

    #[test]
    fn w3_namespace_uris_are_identity_not_urls() {
        // #153: namespace constants must survive verbatim or
        // createElementNS builds a plain Element and the app dies.
        let js = r#"var ns="http://www.w3.org/2000/svg";var xl='http://www.w3.org/1999/xlink';var m="http://www.w3.org/1998/Math/MathML";document.createElementNS(ns,"svg");fetch("https://api.example.com/x");"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains(r#""http://www.w3.org/2000/svg""#), "{}", out);
        assert!(out.contains(r#"'http://www.w3.org/1999/xlink'"#), "{}", out);
        assert!(
            out.contains(r#""http://www.w3.org/1998/Math/MathML""#),
            "{}",
            out
        );
        assert!(out.contains(r#""[https://api.example.com/x]""#), "{}", out);
    }

    #[test]
    fn credential_bearing_configuration_urls_remain_parseable() {
        // #499: the Sentry-style DSN is parsed as configuration, not fetched.
        // A real browser-owned fetch in the same script must still route.
        let js = r#"const dsn = "https://publickey@telemetry.example/42";
            const config = new URL(dsn);
            fetch("https://api.example/score");"#;
        let out = rewrite_script(js, &|u| format!("[{u}]"));
        assert!(
            out.contains(r#""https://publickey@telemetry.example/42""#),
            "{out}"
        );
        assert!(
            out.contains(r#"fetch("[https://api.example/score]")"#),
            "{out}"
        );

        // This is a URL-structure rule, not a Sentry or site-specific patch.
        let other = r#"const cfg = new URL("wss://user:pass@config.example/socket");
            const target = "//name@config.example/options";"#;
        assert_eq!(rewrite_script(other, &|u| format!("[{u}]")), other);
    }

    #[test]
    fn scheme_fragment_literals_stay_verbatim() {
        // A bare scheme fragment is a concatenation prefix, not a
        // URL: minting a route for it leaves a token where the
        // scheme was and the runtime concatenation glues the host
        // straight onto the token (the live startpage ads iframe).
        let js = r#"var base = "http://"; var u = base + "www.startpage.com/sp/afs/i.js";"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains(r#""http://""#), "{}", out);
    }

    #[test]
    fn rewrites_url_literals_only() {
        let js = r#"var a = "https://www.example.com/x"; var b = 'hello'; fetch("//cdn.example.net/y");"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains(r#""[https://www.example.com/x]""#), "{}", out);
        assert!(out.contains("'hello'"));
        // Protocol-relative literals are rewritten as-is: absolutizing
        // them is the enc callback's job (it knows the page scheme).
        assert!(out.contains(r#""[//cdn.example.net/y]""#), "{}", out);
    }

    #[test]
    fn rfc2606_documentation_hosts_stay_verbatim() {
        // #492: Startpage bundles a literal `http://example.com`
        // placeholder base (DsFwN3q-.js) and the SERP favicon component
        // resolves /sp/favicon against it, then returns
        // URL.pathname+search so the fetch resolves against the page
        // origin. Rewriting the placeholder made the derived path a
        // live route to example.com and every favicon 404ed upstream.
        // Reserved documentation hosts stay verbatim; subdomains keep
        // routing.
        let js = "let t = `http://example.com`; fetch('https://example.com/sp/favicon?fqdn=x'); fetch(\"https://api.example.com/x\"); fetch('//example.net/y');";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains("`http://example.com`"), "{}", out);
        assert!(
            out.contains("'https://example.com/sp/favicon?fqdn=x'"),
            "{}",
            out
        );
        assert!(out.contains(r#""[https://api.example.com/x]""#), "{}", out);
        assert!(out.contains("'//example.net/y'"), "{}", out);
        assert!(!out.contains("[http://example.com]"), "{}", out);
        assert!(!out.contains("[https://example.com"), "{}", out);
        assert!(!out.contains("[//example.net"), "{}", out);
    }

    #[test]
    fn ignores_comments_and_nonurls() {
        let js = "// 'https://keep.example/'\nvar s = 'not a url with spaces';";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains("https://keep.example/"));
        assert!(out.contains("not a url with spaces"));
    }

    #[test]
    fn regex_bodies_are_verbatim() {
        // #122: a regex matching a Firefox error message embeds a
        // quoted URL (YouTube base.js). The quote inside the regex is
        // a pattern character; rewriting the URL injected '/' from the
        // engine route, terminated the pattern early, and broke the
        // whole script's parse.
        let js = r#"{messageRegExp:/Blocked a frame with origin "https://www.youtube.com" from accessing a cross-origin frame.*/,weight:500}"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert_eq!(out, js);
    }

    #[test]
    fn regexes_do_not_shadow_string_rewrites() {
        let js = r#"var re = /"https:\/\/keep\.example\/"/; fetch("https://rewrite.example/x");"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains(r#""[https://rewrite.example/x]""#), "{}", out);
        assert!(out.contains(r#"/"https:\/\/keep\.example\/"/"#), "{}", out);
    }

    #[test]
    fn regex_after_punct_and_keywords() {
        let js = "a = (/x/.test(s)); b = typeof /y/;";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert_eq!(out, js);
    }

    #[test]
    fn regex_after_await_keeps_its_quotes() {
        // A quoted URL inside a regex after `await` was rewritten as a
        // string, which breaks the pattern.
        let js = "x = async () => await /'http:\\/\\/a.com'/.test(a);";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert_eq!(out, js);
    }

    #[test]
    fn regex_after_control_statement_header_keeps_its_quotes() {
        // `if (a) /re/` is a regex: a statement starts after the
        // header's ')'. Read as division, the quote inside the
        // pattern opened a string and its URL was rewritten.
        let js = "if (a) /\"https:\\/\\/q.com\"/.test(b); while (c) /\"https:\\/\\/q.com\"/.test(d); for (;;) /\"https:\\/\\/q.com\"/.test(e); with (o) /\"https:\\/\\/q.com\"/.test(f);";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert_eq!(out, js);
    }

    #[test]
    fn paren_division_and_member_keywords_stay_division() {
        // Only an if/while/for/with header flips the next '/'; a call,
        // a grouping, a nested paren and a property named `if` do not.
        let js = "x = (a + b) / 2; y = f(g) / 2; z = a.if(c) / 2; w = h((k) / 3) / 4; u = \"https://cdn.x.com/a.js\";";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains("[https://cdn.x.com/a.js]"), "{}", out);
        assert!(
            out.contains("(a + b) / 2") && out.contains("f(g) / 2") && out.contains("a.if(c) / 2"),
            "{}",
            out
        );
        // a header paren nested in a call closes the right frame
        let js2 = "f(function () { if (a) { b = (c) / 2; } }) / 2; u = \"https://cdn.y.com/b.js\";";
        let out2 = rewrite_script(js2, &|u| format!("[{}]", u));
        assert!(out2.contains("[https://cdn.y.com/b.js]"), "{}", out2);
    }

    #[test]
    fn member_access_keyword_names_stay_division() {
        // #345: a.in / obj.do are property accesses, not keywords;
        // treating them as regex-position keywords swallowed the
        // rest of the line as a regex body and left URL literals
        // unrewritten.
        let js = "x = a.in / 2; u = \"https://cdn.x.com/a.js\"; z = w.do / 3; v = \"https://cdn.y.com/b.js\";";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains("[https://cdn.x.com/a.js]"), "{}", out);
        assert!(out.contains("[https://cdn.y.com/b.js]"), "{}", out);
        assert!(out.contains("a.in / 2"), "division preserved: {}", out);
        assert!(out.contains("w.do / 3"), "division preserved: {}", out);
    }

    #[test]
    fn division_stays_division() {
        let js = "var x = a / b / c; var y = (p + q) / 2;";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert_eq!(out, js);
    }

    #[test]
    fn regex_char_class_slash_and_escapes() {
        let js = "var re = /a[/]b\\/c/g; var s = 'https://after.example/ok';";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains("/a[/]b\\/c/g"), "{}", out);
        assert!(out.contains(r#"'[https://after.example/ok]'"#), "{}", out);
    }

    #[test]
    fn unterminated_pseudo_regex_recovers_next_line() {
        // '++' puts the scanner in regex-allowed state, but no '/'
        // closes on that line: the probe must bail at the newline and
        // keep rewriting literals on the next line.
        let js = "var x = a++ / b\nvar s = \"https://next.example/y\";";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains(r#""[https://next.example/y]""#), "{}", out);
        assert!(out.contains("a++ / b"), "{}", out);
    }

    #[test]
    fn json_escaped_url_literals_rewrite() {
        // #75: the JSON escaped-slash form is how JSON-embedded URLs
        // spell slashes; the escaped form is now rewritten, not
        // skipped.
        let js = r#"var a = "https:\/\/escaped.example/x";"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains(r#""[https://escaped.example/x]""#), "{}", out);
    }

    #[test]
    fn other_escapes_still_untouched() {
        // Any escape other than the JSON escaped-slash form
        // disqualifies the literal: broken JS is worse than an
        // un-rewritten URL.
        let js = "var a = \"https:\\\\nother.example/x\";";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains("https:\\\\nother.example/x"), "{}", out);
    }

    #[test]
    fn unicode_escaped_url_literal_stays_verbatim_by_default() {
        // #714: the ds:5 CheckConnection handshake literal on
        // accounts.google.com spells '=' and '&' as \u003d/\u0026.
        // Without the per-site opt-in the literal keeps the verbatim
        // bail - byte-identical to every pre-#714 rewrite (the
        // non-gated byte-identity guard for the whole feature).
        let js = r#"AF_initDataCallback({key: 'ds:5', data:[["https://accounts.youtube.com/accounts/CheckConnection?pmpo\u003dhttps://accounts.google.com\u0026v\u003d-505003611","youtube"]]});"#;
        assert_eq!(rewrite_script(js, &|u| format!("[{u}]")), js);
    }

    #[test]
    fn unicode_escaped_url_literal_routes_with_optin() {
        // #714: with the opt-in the UNESCAPED value is probed and
        // routed; the escapes never re-enter the output (the emitted
        // form is the engine route).
        let js = r#"AF_initDataCallback({key: 'ds:5', data:[["https://accounts.youtube.com/accounts/CheckConnection?pmpo\u003dhttps://accounts.google.com\u0026v\u003d-505003611","youtube"]]});"#;
        let out = rewrite_script_unescaped(js, &|u| format!("[{u}]"));
        assert!(
            out.contains(
                r#"[https://accounts.youtube.com/accounts/CheckConnection?pmpo=https://accounts.google.com&v=-505003611]"#
            ),
            "{out}"
        );
        assert!(!out.contains("\\u003d"), "{out}");
    }

    #[test]
    fn unsafe_unicode_escapes_keep_the_verbatim_bail_even_with_optin() {
        // The safe-char gate: a \u escape mapping to a quote, backslash
        // or control char must never unescape (the re-emitted literal
        // would parse differently); unknown escapes bail the same way.
        let js =
            r#"var a = "https://safe.example/x\u0000y"; var b = "https://quote.example/\u0022z";"#;
        assert_eq!(rewrite_script_unescaped(js, &|u| format!("[{u}]")), js);
        // Capital-hex escapes unescape fine.
        let js2 = r#"var c = "https://caps.example/x\u0026y=1";"#;
        let out = rewrite_script_unescaped(js2, &|u| format!("[{u}]"));
        assert!(out.contains("[https://caps.example/x&y=1]"), "{out}");
    }

    #[test]
    fn new_url_constructor_literal_rewrites() {
        // #75: new URL(...) first-argument literals are ordinary
        // quoted literals; the pass already covers them. Pinned
        // here so the coverage claim is tested, not remembered.
        let js = r#"const u = new URL("https://dyn.example/p?x=1");"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains(r#""[https://dyn.example/p?x=1]""#), "{}", out);
    }

    #[test]
    fn module_specifiers_route() {
        // #126: static, dynamic and export-from specifiers route when
        // they are not bare package names; the closing quote is
        // consumed so the literal pass never double-processes them.
        let js = r#"import './a.js'; import b from "../b.js"; import("/root.js"); export {x} from 'https://cdn.example.com/m.js';"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains(r"'[./a.js]'"), "{}", out);
        assert!(out.contains(r#""[../b.js]""#), "{}", out);
        assert!(out.contains(r#""[/root.js]""#), "{}", out);
        assert!(out.contains(r"'[https://cdn.example.com/m.js]'"), "{}", out);
    }

    #[test]
    fn bare_specifiers_stay_bare() {
        // Bare package names belong to the runtime import map; the
        // rewriter must not touch them (routeModuleSpecifier parity).
        let js = r#"import 'lodash'; import x from "react-dom/client"; import('some-pkg/x');"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert_eq!(out, js);
    }

    #[test]
    fn import_meta_and_property_access_untouched() {
        // import.meta: no string follows the token. x.from(...) and
        // cfg.import(...): the '.' guard excludes property access.
        let js = "import.meta.url; const u = x.from('./keep'); cfg.import('pkg/x');";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert_eq!(out, js);
    }

    #[test]
    fn twitch_concat_shape_stays_verbatim() {
        // #124 regression shape: the tokens around a string-concat
        // chain must not be bridged by the specifier pass either.
        let js = r#"x="No matches from ".concat(w," payloads"); import 'https://x.example/a.js';"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains("No matches from "), "{}", out);
        assert!(out.contains(".concat(w,"), "{}", out);
        assert!(out.contains(r"'[https://x.example/a.js]'"), "{}", out);
    }

    #[test]
    fn rel_asset_literals_route() {
        // #131: bundler dependency maps carry dot-relative asset
        // paths as plain strings (Vite __vite__mapDeps); they must
        // route at serve time exactly like absolute URL literals.
        let js = r#"m.f||(m.f=["../nodes/0.A.js","./a.css","../b/x.mjs"]);"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains(r#""[../nodes/0.A.js]""#), "{}", out);
        assert!(out.contains(r#""[./a.css]""#), "{}", out);
        assert!(out.contains(r#""[../b/x.mjs]""#), "{}", out);
    }

    #[test]
    fn rel_asset_gates_stay_conservative() {
        // No dot prefix, no web-asset extension, whitespace, escapes:
        // every one of those stays verbatim (the runtime referrer
        // recovery still handles genuine fetch-time relatives).
        let js = r#"var a="x.js",b="../api/data",c="./y\n.js",d="../z.txt",e=" ./q.js";"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert_eq!(out, js);
    }

    /// #176: template text is never code: the '//' inside the
    /// template must not start a comment that suppresses rewriting
    /// for the rest of the line.
    #[test]
    fn template_literal_text_is_never_code() {
        let js = "var a=`${p}//${h}`;var u=\"https://t.example/x\";";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains(r#""[https://t.example/x]""#), "{}", out);
        assert!(out.contains("//"), "template text intact: {}", out);
    }

    /// #176: a substitution-free URL template rewrites like a quoted
    /// literal; a template WITH substitutions stays verbatim (its
    /// text is dynamic).
    #[test]
    fn template_literal_url_text_rewrites() {
        let js = "var a=`https://t.example/t`;";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains("`[https://t.example/t]`"), "{}", out);
        let js = "var b=`https://${h}/x`;";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert_eq!(out, js);
    }

    /// #449: a gapi-shaped loader validates the URLs it builds
    /// against an anchored origin-pinning regex. The whole literal
    /// pass must skip that body: with the rewritten output exactly
    /// as authored, the loader's own sanity check passes.
    #[test]
    fn origin_pinned_script_keeps_url_literals_verbatim() {
        let js = r#"var va=/^https?:\/\//;var u="https://a.example.com/x";if(!va.test(u))throw new Error("Bad hint: failed sanity");"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert_eq!(out, js, "pinned body changed at all: {}", out);
        assert!(
            !out.contains("[https://a.example.com"),
            "route token in pinned body: {}",
            out
        );
    }

    /// #449: the trigger fires from a RegExp(...) constructor string
    /// and the escaped-colon spelling; a plain body and an anchored
    /// regex without the s-quantifier (the measured-table control)
    /// stay untouched.
    #[test]
    fn origin_pinning_trigger_forms() {
        assert!(
            has_origin_pinning_regex(r#"new RegExp("^https?:\\/[a-z]+\\.example\\.com")"#),
            "RegExp string form not detected"
        );
        assert!(
            has_origin_pinning_regex(r#"var va=/^https?:\:\/\//;"#),
            "escaped-colon form not detected"
        );
        assert!(
            !has_origin_pinning_regex(r#"var u="https://plain.example.com/x";fetch(u);"#),
            "plain body false positive"
        );
        assert!(
            !has_origin_pinning_regex(r#"var va=new RegExp("^https://apis.google.com/");"#),
            "no-quantifier anchored regex false positive"
        );
    }

    /// #618: the forced pass rewrites a pinned body's literals while
    /// rewrite_script keeps skipping it (#449 default).
    #[test]
    fn forced_pass_rewrites_pinned_body() {
        let pinned = "var va=/^https?:/;var u=\"https://plain.example.com/x\";fetch(u);";
        let enc = |u: &str| format!("/j/{}", u);
        assert!(
            !rewrite_script(pinned, &enc).contains("/j/"),
            "default must skip"
        );
        let forced = rewrite_script_forced(pinned, &enc);
        assert!(
            forced.contains("/j/https://plain.example.com/x"),
            "{forced}"
        );
    }

    /// #449: the skip is whole-script by design: a pinned body's
    /// ordinary fetch literals stay plaintext too (a per-literal skip
    /// would break comparisons that work today); the runtime seams,
    /// not the literal pass, keep those requests on the engine.
    #[test]
    fn pinned_skip_is_script_level() {
        let js = r#"var va=/^https?:\/\//;fetch("https://other.example.com/b");"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert_eq!(
            out, js,
            "ordinary literal rewritten inside a pinned body: {}",
            out
        );
    }

    /// #449 acceptance: a script without the pinning regex rewrites
    /// exactly as before.
    #[test]
    fn unpinned_script_rewrites_as_before() {
        let js = r#"var u="https://plain.example.com/x";fetch(u);"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(
            out.contains(r#""[https://plain.example.com/x]""#),
            "plain literal not rewritten: {}",
            out
        );
    }

    /// #206: postfix ++/-- ends the expression, so the '/' after it
    /// is division; the regex misparse used to swallow the rest of
    /// the line and suppress literal rewriting.
    #[test]
    fn postfix_increment_slash_is_division() {
        let js = "a++ / b; var u=\"https://t.example/x\"; c / d;";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains(r#""[https://t.example/x]""#), "{}", out);
        assert!(out.contains("a++ / b"), "{}", out);
    }

    #[test]
    fn hostile_unterminated_literals_stay_linear() {
        let enc = |u: &str| format!("/r/{u}");
        let n = 100_000;
        for src in ["`${".repeat(n), "`${{".repeat(n), "'\\".repeat(n)] {
            let t = std::time::Instant::now();
            let out = rewrite_script_forced(&src, &enc);
            assert_eq!(out, src);
            assert!(t.elapsed().as_secs() < 2, "quadratic scan: {}", &src[..6]);
        }
    }

    #[test]
    fn nested_templates_and_big_regexes_still_scan() {
        let enc = |u: &str| format!("[{u}]");
        let src = "a = `${`${`${`${`x`}`}`}`}`; b = \"https://cdn.x.com/a.js\";";
        let out = rewrite_script_forced(src, &enc);
        assert!(out.contains("[https://cdn.x.com/a.js]"), "{out}");
        let re = format!(
            "/{}/.test(x); c = \"https://cdn.y.com/b.js\";",
            "a".repeat(3000)
        );
        assert!(rewrite_script_forced(&re, &enc).contains("[https://cdn.y.com/b.js]"));
    }
    /// #745: an origin-only literal is a URL base, so it stays verbatim;
    /// a full-path literal in the same script still mints.
    #[test]
    fn origin_only_literal_stays_verbatim() {
        let enc = |u: &str| format!("/r/{u}");
        let js = "var b='https://jf.x.com'; var v='https://cdn.example.com/a.js';";
        let out = rewrite_script_forced_bases(js, &enc);
        assert!(out.contains("'https://jf.x.com'"), "base was minted: {out}");
        assert!(
            out.contains("/r/https://cdn.example.com/a.js"),
            "full URL not minted: {out}"
        );
    }

    /// #745: trailing-slash and protocol-relative origins stay verbatim
    /// too; path-bearing literals keep minting.
    #[test]
    fn origin_only_variants_stay_verbatim() {
        let enc = |u: &str| format!("/r/{u}");
        let js = "a='https://jf.x.com/'; b='//cdn.example.com'; c='https://host.example/path';";
        let out = rewrite_script_forced_bases(js, &enc);
        assert!(out.contains("'https://jf.x.com/'"), "{out}");
        assert!(out.contains("'//cdn.example.com'"), "{out}");
        assert!(out.contains("/r/https://host.example/path"), "{out}");
    }

    #[test]
    fn origin_only_detection_units() {
        assert!(is_origin_only_url("https://jf.x.com"));
        assert!(is_origin_only_url("https://jf.x.com/"));
        assert!(is_origin_only_url("http://localhost:3000"));
        assert!(is_origin_only_url("http://localhost:3000/"));
        assert!(is_origin_only_url("//cdn.example.com"));
        assert!(!is_origin_only_url("https://jf.x.com/path"));
        assert!(!is_origin_only_url("https://"));
        assert!(!is_origin_only_url("https://host/p?q=1"));
        assert!(!is_origin_only_url("/relative/path"));
        assert!(!is_origin_only_url("https://user@host"));
    }
    /// #745: in split mode (literal_split=true, the default) an
    /// origin-only literal still mints to a single token, as the
    /// #112/#743 acceptance test requires.
    #[test]
    fn origin_only_literal_still_mints_in_split_mode() {
        let enc = |u: &str| format!("/r/{u}");
        let js = "var b='https://jf.x.com';";
        let out = rewrite_script(js, &enc);
        assert!(out.contains("/r/https://jf.x.com"), "{out}");
    }
}
