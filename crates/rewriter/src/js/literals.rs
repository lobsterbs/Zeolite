pub fn has_origin_pinning_regex(js: &str) -> bool {
    js.contains("^https?:") || js.contains("^https?\\:")
}

pub fn rewrite_script_unescaped(js: &str, enc: &dyn Fn(&str) -> String) -> String {
    rewrite_literals(js, enc, true, true, false)
}

pub fn rewrite_script(js: &str, enc: &dyn Fn(&str) -> String) -> String {
    // #449: an origin-pinning body keeps its URL literals verbatim:

    if has_origin_pinning_regex(js) {
        return js.to_string();
    }
    rewrite_literals(js, enc, true, false, false)
}

pub fn rewrite_script_forced(js: &str, enc: &dyn Fn(&str) -> String) -> String {
    rewrite_literals(js, enc, true, false, false)
}

pub fn rewrite_inline(js: &str, enc: &dyn Fn(&str) -> String) -> String {
    rewrite_literals(js, enc, false, false, false)
}

pub fn rewrite_script_unescaped_bases(js: &str, enc: &dyn Fn(&str) -> String) -> String {
    rewrite_literals(js, enc, true, true, true)
}

pub fn rewrite_script_bases(js: &str, enc: &dyn Fn(&str) -> String) -> String {
    if has_origin_pinning_regex(js) {
        return js.to_string();
    }
    rewrite_literals(js, enc, true, false, true)
}

pub fn rewrite_script_forced_bases(js: &str, enc: &dyn Fn(&str) -> String) -> String {
    rewrite_literals(js, enc, true, false, true)
}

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

    // expression cannot have just ended.
    let mut last_sig: u8 = b';';
    let mut word = [0u8; MAX_KEYWORD];
    let mut wlen = 0usize;

    let mut w_member = false;

    // regex start (`if (x) /re/.test(y)`), not division.
    let mut paren_hdr: Vec<bool> = Vec::new();
    let mut last_paren_hdr = false;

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

        if c == b'/' && regex_allowed(last_sig, &word[..wlen], w_member, last_paren_hdr) {
            if let Some(close) = find_regex_end(&js[i + 1..]) {
                out.push_str(&js[i..i + 1 + close + 1]);
                i += 1 + close + 1;
                last_sig = b'x'; // a regex literal is a value
                wlen = 0;
                w_member = false;
                continue;
            }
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

            // template text must not restart the scanner and

            // scanner bailed on '${', which did exactly that.
            let close = if q == '\u{60}' {
                find_template_end(&js[i + 1..])
            } else {
                find_literal_end(&js[i + 1..], q)
            };
            dead[qi] = close.is_none();
            if let Some(close) = close {
                let inner = &js[i + 1..i + 1 + close];
                let unesc = json_unescape(inner);
                let cand = unesc.clone().or_else(|| {
                    if unescape_unicode {
                        json_unicode_unescape(inner)
                    } else {
                        None
                    }
                });
                let probe = cand.as_deref().unwrap_or(inner);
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
            b'+' if last_sig == b'+' => last_sig = b'x',
            b'-' if last_sig == b'-' => last_sig = b'x',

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
    if p >= b.len() || (b[p] != b'"' && b[p] != b'\'' && b[p] != b'`') {
        return None;
    }
    let q = b[p] as char;
    let close = find_literal_end(&js[p + 1..], q)?;
    let spec = js[p + 1..p + 1 + close].to_string();
    Some((p + 1, spec, q, p + 1 + close + 1))
}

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

    // obj.do), never one of these keywords.
    if !word_member && KEYWORDS.contains(&last_word) {
        return true;
    }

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

fn looks_like_url(s: &str) -> bool {
    let t = s.trim();
    if t.contains(' ') {
        return false;
    }
    // A userinfo-bearing URI can be application configuration (for example,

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

    if let Some(a) = authority {
        let host = a.split(['/', '?', '#']).next().unwrap_or("");
        let host = host.split(':').next().unwrap_or("").to_ascii_lowercase();
        if matches!(host.as_str(), "example.com" | "example.net" | "example.org") {
            return false;
        }
    }
    // A bare scheme fragment ("http://", "https://", "ws://",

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

    // empty strings.
    t.starts_with("//") && t.len() > 3 && t.as_bytes()[2].is_ascii_alphanumeric()
}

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

fn looks_like_rel_asset(s: &str) -> bool {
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
            b'$' if q == 96u8 as char && i + 1 < b.len() && b[i + 1] == b'{' => return None,
            _ => i += 1,
        }
    }
    None
}

fn find_template_end(s: &str) -> Option<usize> {
    template_end(s, 0)
}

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
        // way, and the literal after it still routes.
        let js = r#"var q=(a+b)/c;var u="https://api.example.com/y";"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains("(a+b)/c"), "{}", out);
        assert!(out.contains(r#""[https://api.example.com/y]""#), "{}", out);
    }

    #[test]
    fn w3_namespace_uris_are_identity_not_urls() {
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

        let other = r#"const cfg = new URL("wss://user:pass@config.example/socket");
            const target = "//name@config.example/options";"#;
        assert_eq!(rewrite_script(other, &|u| format!("[{u}]")), other);
    }

    #[test]
    fn scheme_fragment_literals_stay_verbatim() {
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

        assert!(out.contains(r#""[//cdn.example.net/y]""#), "{}", out);
    }

    #[test]
    fn rfc2606_documentation_hosts_stay_verbatim() {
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
        // string, which breaks the pattern.
        let js = "x = async () => await /'http:\\/\\/a.com'/.test(a);";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert_eq!(out, js);
    }

    #[test]
    fn regex_after_control_statement_header_keeps_its_quotes() {
        let js = "if (a) /\"https:\\/\\/q.com\"/.test(b); while (c) /\"https:\\/\\/q.com\"/.test(d); for (;;) /\"https:\\/\\/q.com\"/.test(e); with (o) /\"https:\\/\\/q.com\"/.test(f);";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert_eq!(out, js);
    }

    #[test]
    fn paren_division_and_member_keywords_stay_division() {
        let js = "x = (a + b) / 2; y = f(g) / 2; z = a.if(c) / 2; w = h((k) / 3) / 4; u = \"https://cdn.x.com/a.js\";";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains("[https://cdn.x.com/a.js]"), "{}", out);
        assert!(
            out.contains("(a + b) / 2") && out.contains("f(g) / 2") && out.contains("a.if(c) / 2"),
            "{}",
            out
        );

        let js2 = "f(function () { if (a) { b = (c) / 2; } }) / 2; u = \"https://cdn.y.com/b.js\";";
        let out2 = rewrite_script(js2, &|u| format!("[{}]", u));
        assert!(out2.contains("[https://cdn.y.com/b.js]"), "{}", out2);
    }

    #[test]
    fn member_access_keyword_names_stay_division() {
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
        // keep rewriting literals on the next line.
        let js = "var x = a++ / b\nvar s = \"https://next.example/y\";";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains(r#""[https://next.example/y]""#), "{}", out);
        assert!(out.contains("a++ / b"), "{}", out);
    }

    #[test]
    fn json_escaped_url_literals_rewrite() {
        let js = r#"var a = "https:\/\/escaped.example/x";"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains(r#""[https://escaped.example/x]""#), "{}", out);
    }

    #[test]
    fn other_escapes_still_untouched() {
        let js = "var a = \"https:\\\\nother.example/x\";";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains("https:\\\\nother.example/x"), "{}", out);
    }

    #[test]
    fn unicode_escaped_url_literal_stays_verbatim_by_default() {
        let js = r#"AF_initDataCallback({key: 'ds:5', data:[["https://accounts.youtube.com/accounts/CheckConnection?pmpo\u003dhttps://accounts.google.com\u0026v\u003d-505003611","youtube"]]});"#;
        assert_eq!(rewrite_script(js, &|u| format!("[{u}]")), js);
    }

    #[test]
    fn unicode_escaped_url_literal_routes_with_optin() {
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
        let js = r#"const u = new URL("https://dyn.example/p?x=1");"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains(r#""[https://dyn.example/p?x=1]""#), "{}", out);
    }

    #[test]
    fn module_specifiers_route() {
        // #126: static, dynamic and export-from specifiers route when

        // consumed so the literal pass never double-processes them.
        let js = r#"import './a.js'; import b from "../b.js"; import("/root.js"); export {x} from 'https://cdn.example.com/m.js';"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains(r"'[./a.js]'"), "{}", out);
        assert!(out.contains(r#""[../b.js]""#), "{}", out);
        assert!(out.contains(r#""[/root.js]""#), "{}", out);
        assert!(out.contains(r"'[https://cdn.example.com/m.js]'"), "{}", out);
    }

    #[test]
    fn template_literal_dynamic_import_routes() {
        let js = "import(`./chunk.js`); import(`https://cdn.example.com/m.js`); import(`./dyn-${{n}.js`);";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains("`[./chunk.js]`"), "{out}");
        assert!(out.contains("`[https://cdn.example.com/m.js]`"), "{out}");
        assert!(out.contains("`./dyn-${{n}.js`"), "{out}");
    }

    #[test]
    fn bare_specifiers_stay_bare() {
        // rewriter must not touch them (routeModuleSpecifier parity).
        let js = r#"import 'lodash'; import x from "react-dom/client"; import('some-pkg/x');"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert_eq!(out, js);
    }

    #[test]
    fn import_meta_and_property_access_untouched() {
        let js = "import.meta.url; const u = x.from('./keep'); cfg.import('pkg/x');";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert_eq!(out, js);
    }

    #[test]
    fn twitch_concat_shape_stays_verbatim() {
        // #124 regression shape: the tokens around a string-concat

        let js = r#"x="No matches from ".concat(w," payloads"); import 'https://x.example/a.js';"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains("No matches from "), "{}", out);
        assert!(out.contains(".concat(w,"), "{}", out);
        assert!(out.contains(r"'[https://x.example/a.js]'"), "{}", out);
    }

    #[test]
    fn rel_asset_literals_route() {
        let js = r#"m.f||(m.f=["../nodes/0.A.js","./a.css","../b/x.mjs"]);"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains(r#""[../nodes/0.A.js]""#), "{}", out);
        assert!(out.contains(r#""[./a.css]""#), "{}", out);
        assert!(out.contains(r#""[../b/x.mjs]""#), "{}", out);
    }

    #[test]
    fn rel_asset_gates_stay_conservative() {
        let js = r#"var a="x.js",b="../api/data",c="./y\n.js",d="../z.txt",e=" ./q.js";"#;
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert_eq!(out, js);
    }

    #[test]
    fn template_literal_text_is_never_code() {
        let js = "var a=`${p}//${h}`;var u=\"https://t.example/x\";";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains(r#""[https://t.example/x]""#), "{}", out);
        assert!(out.contains("//"), "template text intact: {}", out);
    }

    #[test]
    fn template_literal_url_text_rewrites() {
        let js = "var a=`https://t.example/t`;";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert!(out.contains("`[https://t.example/t]`"), "{}", out);
        let js = "var b=`https://${h}/x`;";
        let out = rewrite_script(js, &|u| format!("[{}]", u));
        assert_eq!(out, js);
    }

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
    #[test]
    fn origin_only_literal_still_mints_in_split_mode() {
        let enc = |u: &str| format!("/r/{u}");
        let js = "var b='https://jf.x.com';";
        let out = rewrite_script(js, &enc);
        assert!(out.contains("/r/https://jf.x.com"), "{out}");
    }
}
