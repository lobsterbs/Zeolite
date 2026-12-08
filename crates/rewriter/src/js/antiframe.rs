//! Frame-buster neutralization, ported from the sibling project's
//! server-side pass for feature parity (that engine applies it to every
//! served script; until this port the wasm rewriter had no counterpart,
//! a documented gap).
//!
//! Proxied pages render inside the app's UI frame, so `top` is
//! cross-origin from the page's perspective. Classic frame-buster code
//! (`if (top != self) top.location = location`) then throws a
//! SecurityError at the top level of the script, aborting every
//! statement after it. Two rewrites restore top-level semantics:
//!
//! - framed-detection guards fold to their "not framed" values;
//! - `top.location` navigation writes sink into a harmless property
//!   (page code must never navigate the UI shell), reads map to the
//!   page's own location. Every other `window.top` use folds to
//!   `window`, keeping the top-level identity for indirect reads and
//!   document walks (#636).
//!
//! Sink naming: method-call sinks use optional chaining
//! (`self.zl_antiframe?.replace?.(u)`) so they are silent no-ops with
//! NO runtime definitions required — the rewriter only rewrites, it
//! cannot inject definitions into every script context, and a bare
//! `self.zl_antiframe_replace(u)` would throw ReferenceError wherever
//! the property is undefined. Plain assignments
//! (`self.zl_antiframe = u`) are always safe: assigning an
//! undeclared property creates it.

/// Neutralize frame-buster code in a script body (or inline handler).
use super::literals::{find_regex_end, regex_allowed, MAX_KEYWORD};

pub fn antiframe(js: &str) -> String {
    antiframe_opts(js, false)
}

/// #714 (gsign-b11): frame-mode documents keep `top.location` /
/// `parent.location` textual so the globals pass's frame variant can
/// leave them native — the cross-origin shell allows the `.location`
/// read, but not any renamed symbol lookup. The sink/read fold below
/// would rewrite those references to the page's own location first.
pub fn antiframe_frame(js: &str) -> String {
    antiframe_opts(js, true)
}

fn antiframe_opts(js: &str, frame: bool) -> String {
    let mut s = replace_bound(js, "window.self", "self");
    // #636: window.top.location keeps the location pipeline below
    // (navigation writes sink, reads fold to the page's own location);
    // every OTHER window.top use folds to window, the identity the
    // script sees rendered top-level, so indirect reads
    // ((t=window.top)?...t.location.search) and document walks
    // (window.top.document.documentElement) no longer throw against
    // the cross-origin shell.
    s = replace_bound(&s, "window.top.location", "top.location");
    s = replace_bound(&s, "window.top", "window");
    s = replace_bound(&s, "window.parent", "parent");
    // #208: every framing reference folds, not just 'top' vs 'self':
    // any comparison between top, parent, self and window becomes
    // 'self op self', both orders, spaced and compact. '==' folds to
    // true ("you are top", proceed), '!=' to false (the frame-buster
    // body never runs).
    let fold = may_fold(&s);
    for a in ["top", "parent", "window", "self"]
        .into_iter()
        .filter(|_| fold)
    {
        for b in ["top", "parent", "window", "self"] {
            if a == "self" && b == "self" {
                continue;
            }
            for op in ["==", "===", "!=", "!=="] {
                /* #396: folding uses the member-chain-rejecting variant
                (see replace_bound_fold). */
                s = replace_bound_fold(&s, &format!("{a} {op} {b}"), &format!("self {op} self"));
                s = replace_bound_fold(&s, &format!("{a}{op}{b}"), &format!("self{op}self"));
            }
        }
    }
    if frame {
        return s;
    }
    antiframe_scan(&s)
}

/// #812: computed frame-key reads fold too. The castle SDK's frame
/// check reads window['top'] through a computed string constant
/// (Ez=`top`; ... window.self===window[Ez]), so the textual antiframe
/// pass cannot see the framing signal, and window.top is
/// [LegacyUnforgeable]: no runtime patch can lie about it. The only
/// defeat is serve-time: when a body assigns the string constant
/// 'top' to IDENT exactly once (any quote style) and never
/// reassigns it, every computed read window[IDENT] provably reads
/// the frame key, so it folds to window, the identity a top-level
/// render gives. Run BEFORE antiframe: the folded read then lands
/// in the comparison fold (window.self===window -> self===self ->
/// true). Anything less provable fails open: the body serves
/// byte-identical.
pub fn antiframe_computed(js: &str) -> String {
    // #664-class gate: the proof scan needs a 'top' string literal
    // and a computed access; absent either, the pass is an identity
    // replace on every other origin's bodies.
    if !js.contains("top") || !js.contains('[') {
        return js.to_string();
    }
    let mut s = js.to_string();
    for ident in top_key_idents(js) {
        s = replace_bound(&s, &format!("window[{ident}]"), "window");
    }
    s
}

/// The idents this body provably keys 'top' with: an IDENT='top'
/// assignment (single- or double-quoted, or backtick) whose ident is
/// a standalone variable (a member write x.IDENT= is not) and passes
/// sole_assignment.
fn top_key_idents(js: &str) -> Vec<String> {
    let b = js.as_bytes();
    let mut cands: Vec<String> = Vec::new();
    let mut i = 0;
    while i + 5 < b.len() {
        // IDENT='top' / IDENT="top" / IDENT=`top`: the char before
        // '=' must end an identifier (so ==, >= never match).
        if i > 0
            && is_ident(b[i - 1])
            && b[i] == b'='
            && matches!(b[i + 1], b'\'' | b'"' | b'`')
            && &b[i + 2..i + 5] == b"top"
            && b[i + 5] == b[i + 1]
        {
            let mut st = i - 1;
            while st > 0 && is_ident(b[st - 1]) {
                st -= 1;
            }
            if is_ident(b[st]) && (st == 0 || b[st - 1] != b'.') {
                let ident = js[st..i].to_string();
                if !cands.contains(&ident) {
                    cands.push(ident);
                }
            }
        }
        i += 1;
    }
    cands.retain(|ident| sole_assignment(b, ident));
    cands
}

/// IDENT is provably the constant 'top' only when the whole body
/// plain-assigns it exactly once (the assignment the scan found),
/// never compound-assigns it (+= and friends could change the value
/// before the read) and never reassigns it through destructuring or
/// shorthand ({IDENT}=x, {IDENT}). Member occurrences (x.IDENT) are
/// not this variable and do not count.
fn sole_assignment(b: &[u8], ident: &str) -> bool {
    let id = ident.as_bytes();
    let mut count = 0;
    let mut i = 0;
    while i + id.len() <= b.len() {
        if &b[i..i + id.len()] == id {
            let boundary_before = i == 0 || (!is_ident(b[i - 1]) && b[i - 1] != b'.');
            let after = b.get(i + id.len()).copied();
            let boundary_after = after.is_none_or(|c| !is_ident(c));
            if boundary_before && boundary_after {
                match after {
                    // Plain = (not ==): the one assignment.
                    Some(b'=') if b.get(i + id.len() + 1) != Some(&b'=') => count += 1,
                    // Compound assignment can change the value: ban.
                    Some(c)
                        if matches!(c, b'+' | b'-' | b'*' | b'/' | b'%' | b'&' | b'|' | b'^')
                            && b.get(i + id.len() + 1) == Some(&b'=') =>
                    {
                        return false;
                    }
                    // Destructuring/shorthand reassignment: ban.
                    Some(b'}') => return false,
                    _ => {}
                }
            }
        }
        i += 1;
    }
    count == 1
}

/// Cheap necessary condition for any comparison fold above: some
/// `==` or `!=` has one of the four window words ending right before
/// it (one optional space) and one starting right after it. One scan
/// instead of ~96 substring searches that almost never match (#664).
fn may_fold(s: &str) -> bool {
    const W: [&[u8]; 4] = [b"top", b"parent", b"window", b"self"];
    let b = s.as_bytes();
    let mut i = 0;
    while i + 1 < b.len() {
        if (b[i] == b'=' || b[i] == b'!') && b[i + 1] == b'=' {
            let l = if i > 0 && b[i - 1] == b' ' { i - 1 } else { i };
            let mut r = i + 2;
            if r < b.len() && b[r] == b'=' {
                r += 1;
            }
            if r < b.len() && b[r] == b' ' {
                r += 1;
            }
            if W.iter().any(|w| b[..l].ends_with(w)) && W.iter().any(|w| b[r..].starts_with(w)) {
                return true;
            }
        }
        i += 1;
    }
    false
}

fn is_ident(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

/// Substring replace that respects identifier boundaries, so
/// window.topology never matches the window.top pattern.
fn replace_bound(s: &str, pat: &str, rep: &str) -> String {
    replace_bound_opt(s, pat, rep, false)
}

/// #396: comparison folding additionally rejects a match whose next
/// byte opens a member chain: top === window.innerHeight is a
/// property read, not the window identity, and folding it rewrote
/// ordinary code to wrong values (self === self.innerHeight). Full
/// correctness needs scope resolution (globals.rs oxc); the boundary
/// rule keeps the cheap scanner honest.
fn replace_bound_fold(s: &str, pat: &str, rep: &str) -> String {
    replace_bound_opt(s, pat, rep, true)
}

fn replace_bound_opt(s: &str, pat: &str, rep: &str, fold: bool) -> String {
    // #664: antiframe runs one replace pass per frame-buster pattern
    // (~120 passes on a full body), each a per-byte scan plus a fresh
    // output allocation. On a multi-MB minified bundle (one long line,
    // speedtest.net's 4.4 MB r.cdnst.net entry) the stage cost 40s+ and
    // blocked the service worker's event loop long enough to kill the
    // page's other script loads. A pattern that does not occur makes
    // the pass an identity replace, so gate on a memchr-accelerated
    // substring search and skip the scan entirely.
    if !s.contains(pat) {
        return s.to_string();
    }
    let bytes = s.as_bytes();
    let pb = pat.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0usize;
    let mut lex = LexState::new();
    while i < bytes.len() {
        if let Some(end) = comment_end(bytes, i) {
            out.push_str(&s[i..end]);
            i = end;
            continue;
        }
        // #398: a regex body is code, not a string. Without this a
        // quote inside it opened a fake string that swallowed the
        // rest of the script (and any frame buster after it). A false
        // positive only skips a span verbatim (a missed fold), the
        // same safety rule as literals.rs.
        if let Some(end) = regex_span(s, i, &mut lex) {
            out.push_str(&s[i..end]);
            i = end;
            continue;
        }
        // #208: string literals are data, never code - fold patterns
        // inside them would corrupt page strings. #368: an unterminated
        // quote is ordinary text (it cannot be valid JS), not a reason
        // to stop scanning the rest of the body.
        if bytes[i] == b'"' || bytes[i] == b'\'' || bytes[i] == b'`' {
            if let Some(end) = find_str_end(s, i) {
                out.push_str(&s[i..end]);
                i = end;
                lex.value();
                continue;
            }
        }
        if bytes[i..].starts_with(pb)
            // #722: a '#' before the pattern is a private name
            // (#parent), not the global - folding it to #self is a
            // SyntaxError (pdf.js).
            && (i == 0 || (!is_ident(bytes[i - 1]) && bytes[i - 1] != b'.' && bytes[i - 1] != b'#'))
            && (i + pb.len() >= bytes.len() || !is_ident(bytes[i + pb.len()]))
            && (!fold
                || i + pb.len() >= bytes.len()
                || (bytes[i + pb.len()] != b'.' && bytes[i + pb.len()] != b'['))
        {
            out.push_str(rep);
            i += pb.len();
            // the replacement carries the same token classes as the
            // matched text; record it as a value.
            lex.value();
            continue;
        }
        if is_ident(bytes[i]) {
            let start = i;
            while i < bytes.len() && is_ident(bytes[i]) {
                i += 1;
            }
            out.push_str(&s[start..i]);
            lex.ident(&s.as_bytes()[start..i]);
            continue;
        }
        let c = bytes[i];
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
        lex.byte(c);
    }
    out
}

/// #398: regex-vs-division lexing state, the same heuristic
/// literals.rs uses (regex_allowed / find_regex_end there). A quote
/// inside a regex body must not open a fake string that hides the
/// guard or the sink after it; a false positive only skips a span
/// verbatim, so the worst case is a missed fold, never corruption.
struct LexState {
    last_sig: u8,
    word: [u8; MAX_KEYWORD],
    wlen: usize,
    w_member: bool,
    // #722: paren-stack of header keywords (if/while/for/with), same
    // rule as literals.rs - a '/' after such a group's ')' is a regex.
    paren_hdr: Vec<bool>,
    last_paren_hdr: bool,
}

impl LexState {
    fn new() -> Self {
        LexState {
            last_sig: b';',
            word: [0; MAX_KEYWORD],
            wlen: 0,
            w_member: false,
            paren_hdr: Vec::new(),
            last_paren_hdr: false,
        }
    }

    /// a string or regex literal (or a replacement) is a value
    fn value(&mut self) {
        self.last_sig = b'x';
        self.wlen = 0;
        self.w_member = false;
    }

    /// an identifier run
    fn ident(&mut self, run: &[u8]) {
        if run.len() <= MAX_KEYWORD {
            self.word[..run.len()].copy_from_slice(run);
            self.wlen = run.len();
            // #345 (literals.rs): last_sig is still the sig BEFORE
            // this run, so a '.' here means property access, not a
            // keyword.
            self.w_member = self.last_sig == b'.';
        } else {
            self.wlen = 0;
            self.w_member = false;
        }
        self.last_sig = b'x';
    }

    /// any other significant byte
    fn byte(&mut self, c: u8) {
        match c {
            b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c => {}
            // #206 (literals.rs): postfix ++/-- ends an expression,
            // so the '/' after it is division, never a regex start.
            b'+' if self.last_sig == b'+' => self.last_sig = b'x',
            b'-' if self.last_sig == b'-' => self.last_sig = b'x',
            b'(' => {
                self.paren_hdr.push(
                    !self.w_member
                        && matches!(&self.word[..self.wlen], b"if" | b"while" | b"for" | b"with"),
                );
                self.last_sig = c;
                self.wlen = 0;
                self.w_member = false;
            }
            b')' => {
                self.last_paren_hdr = self.paren_hdr.pop().unwrap_or(false);
                self.last_sig = c;
                self.wlen = 0;
                self.w_member = false;
            }
            _ => {
                self.last_sig = c;
                self.wlen = 0;
                self.w_member = false;
            }
        }
    }
}

/// #398: when a regex literal starts at s[i] == '/', the offset just
/// past its closing '/'; the lex state records the literal as a
/// value. None = not a regex here (division; comments are checked
/// first by the callers).
fn regex_span(s: &str, i: usize, lex: &mut LexState) -> Option<usize> {
    let bytes = s.as_bytes();
    if bytes[i] != b'/'
        || !regex_allowed(
            lex.last_sig,
            &lex.word[..lex.wlen],
            lex.w_member,
            lex.last_paren_hdr,
        )
    {
        return None;
    }
    let close = find_regex_end(&s[i + 1..])?;
    lex.value();
    Some(i + 1 + close + 1)
}

/// #368: end offset of a `//` or `/* */` comment starting at s[i], copied
/// verbatim by the scanners. Quotes inside a comment are text, not string
/// openers. Regex literals are not lexed (a `//` inside one only hides
/// folding on that line, it never rewrites code).
fn comment_end(bytes: &[u8], i: usize) -> Option<usize> {
    if bytes.get(i) != Some(&b'/') {
        return None;
    }
    match bytes.get(i + 1) {
        Some(b'/') => Some(
            bytes[i..]
                .iter()
                .position(|&c| c == b'\n')
                .map_or(bytes.len(), |p| i + p),
        ),
        Some(b'*') => {
            let mut k = i + 2;
            while k + 1 < bytes.len() {
                if bytes[k] == b'*' && bytes[k + 1] == b'/' {
                    return Some(k + 2);
                }
                k += 1;
            }
            Some(bytes.len())
        }
        _ => None,
    }
}

/// #208: offset just past the closing quote of the string literal
/// starting at the quote byte s[start]. None when unterminated.
fn find_str_end(s: &str, start: usize) -> Option<usize> {
    let b = s.as_bytes();
    let q = b[start];
    let mut i = start + 1;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2,
            c if c == q => return Some(i + 1),
            _ => i += 1,
        }
    }
    None
}

/// Second pass: classify each `top.location` / `parent.location` use.
/// Navigation writes sink into the zl_antiframe property (no
/// navigation, no exception, the script keeps running); reads become
/// same-origin reads of the page's own location. Method-call sinks
/// are optional-chained so they are silent no-ops without any runtime
/// definitions (see module docs).
fn antiframe_scan(s: &str) -> String {
    // #208: parent.location is as cross-frame as top.location; the
    // page's own window.location is never touched.
    // #370: the same cross-frame reference through a self./window. hop
    // or a chained top/parent, all of which reach the real top window.
    // Longer forms first; the boundary check keeps them from matching
    // inside a longer chain.
    const TOKS: [&[u8]; 10] = [
        b"self.top.location",
        b"self.parent.location",
        b"top.window.location",
        b"top.self.location",
        b"top.parent.location",
        b"parent.window.location",
        b"parent.self.location",
        b"parent.parent.location",
        b"top.location",
        b"parent.location",
    ];
    // #664: same absent-pattern gate as replace_bound_opt - the sink
    // scan is one more full per-byte pass, skip it when no sink token
    // occurs in the body.
    if !TOKS
        .iter()
        .any(|t| s.contains(std::str::from_utf8(t).unwrap_or("")))
    {
        return s.to_string();
    }
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len() + 32);
    let mut i = 0usize;
    let mut lex = LexState::new();
    while i < bytes.len() {
        if let Some(end) = comment_end(bytes, i) {
            out.push_str(&s[i..end]);
            i = end;
            continue;
        }
        // #398: see replace_bound_opt - a quote inside a regex body
        // must not open a fake string that hides a later sink.
        if let Some(end) = regex_span(s, i, &mut lex) {
            out.push_str(&s[i..end]);
            i = end;
            continue;
        }
        // #208: string literals are data, never code. #368: unterminated
        // quotes are ordinary text, see replace_bound.
        if bytes[i] == b'"' || bytes[i] == b'\'' || bytes[i] == b'`' {
            if let Some(end) = find_str_end(s, i) {
                out.push_str(&s[i..end]);
                i = end;
                lex.value();
                continue;
            }
        }
        let mut tlen = 0usize;
        for tok in TOKS {
            if bytes[i..].starts_with(tok)
                // #722: a '#' before the pattern is a private name
            // (#parent), not the global - folding it to #self is a
            // SyntaxError (pdf.js).
            && (i == 0 || (!is_ident(bytes[i - 1]) && bytes[i - 1] != b'.' && bytes[i - 1] != b'#'))
                && (i + tok.len() >= bytes.len() || !is_ident(bytes[i + tok.len()]))
            {
                tlen = tok.len();
                break;
            }
        }
        if tlen == 0 {
            if is_ident(bytes[i]) {
                let start = i;
                while i < bytes.len() && is_ident(bytes[i]) {
                    i += 1;
                }
                out.push_str(&s[start..i]);
                lex.ident(&s.as_bytes()[start..i]);
                continue;
            }
            let c = bytes[i];
            let ch = s[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
            lex.byte(c);
            continue;
        }
        scan_sink(bytes, &mut i, &mut out, tlen);
        // the emitted sink is a value reference
        lex.value();
    }
    out
}

/// #392: the optional-chain sink is valid syntax only when a CALL
/// follows the method name (the ?.reload?.() form); a bare reference
/// (var r = top.location.reload) emitted the sink without the call
/// and killed the whole inline script with a SyntaxError. Without an
/// opening paren after the method the reference maps to the page's
/// own location member, the same read semantics as .href below.
fn sink_call_follows(bytes: &[u8], mut k: usize) -> bool {
    while k < bytes.len() && matches!(bytes[k], b' ' | b'\t' | b'\n' | b'\r') {
        k += 1;
    }
    k < bytes.len() && bytes[k] == b'('
}

/// Classify one matched top.location / parent.location token and
/// emit its replacement (#208: both cross-frame references sink).
fn scan_sink(bytes: &[u8], i: &mut usize, out: &mut String, tlen: usize) {
    let after = *i + tlen;
    let mut j = after;
    while j < bytes.len() && matches!(bytes[j], b' ' | b'\t' | b'\n' | b'\r') {
        j += 1;
    }
    let is_write =
        j < bytes.len() && bytes[j] == b'=' && (j + 1 >= bytes.len() || bytes[j + 1] != b'=');
    if is_write {
        out.push_str("self.zl_antiframe");
        *i += tlen;
        return;
    }
    if bytes[j..].starts_with(b".href") {
        let mut k = j + 5;
        while k < bytes.len() && matches!(bytes[k], b' ' | b'\t' | b'\n' | b'\r') {
            k += 1;
        }
        if k < bytes.len() && bytes[k] == b'=' && (k + 1 >= bytes.len() || bytes[k + 1] != b'=') {
            out.push_str("self.zl_antiframe");
            *i += tlen + 5;
            return;
        }
    }
    if bytes[j..].starts_with(b".replace") {
        if sink_call_follows(bytes, j + 8) {
            out.push_str("self.zl_antiframe?.replace?.");
            *i += tlen + 8;
        } else {
            out.push_str("self.location");
            *i += tlen;
        }
        return;
    }
    if bytes[j..].starts_with(b".reload") {
        if sink_call_follows(bytes, j + 7) {
            out.push_str("self.zl_antiframe?.reload?.");
            *i += tlen + 7;
        } else {
            out.push_str("self.location");
            *i += tlen;
        }
        return;
    }
    if bytes[j..].starts_with(b".assign") {
        if sink_call_follows(bytes, j + 7) {
            out.push_str("self.zl_antiframe?.assign?.");
            *i += tlen + 7;
        } else {
            out.push_str("self.location");
            *i += tlen;
        }
        return;
    }
    out.push_str("self.location");
    *i += tlen;
}

#[cfg(test)]
mod tests {
    #[test]
    fn comparison_fold_gate_matches_every_spelling() {
        // may_fold must never hide a pattern the exact loop would fold.
        for src in [
            "if (top != self) x()",
            "if(top!=self)x()",
            "a = parent === window",
            "a = window !== top",
            "a = self == parent",
        ] {
            assert!(super::may_fold(src), "{src}");
            assert!(antiframe(src).contains("self"), "{src}");
        }
        assert!(antiframe("if (top != self) x()").contains("self != self"));
        assert!(antiframe("if(top!=self)x()").contains("self!=self"));
        // Not a window-word pair: the gate stays closed and the body is untouched.
        for src in ["a == b", "x !== y; top = 1", "topology == selfish"] {
            assert!(!super::may_fold(src) || antiframe(src) == src, "{src}");
        }
        assert_eq!(antiframe("a == b"), "a == b");
    }

    /// A private name `#parent` is a class member, never the global
    /// `parent`. pdf.js writes `this.#parent !== parent`; folding it to
    /// `this.#self !== self` made the whole module a SyntaxError.
    use super::{antiframe, antiframe_computed};
    use std::time::Instant;

    #[test]
    fn private_names_are_not_folded() {
        // #722: '#parent' is a private field name, not the global;
        // folding it to '#self' is a SyntaxError (pdf.js).
        let out = antiframe("class A{#parent=1;check(){return this.#parent==window;}}");
        assert!(out.contains("#parent"), "got: {out}");
        assert!(!out.contains("#self"), "got: {out}");
    }

    #[test]
    fn folds_framed_guards() {
        let out = antiframe(
            "if (self != self) {\n  self.zl_antiframe = location;\n}\nalert('rest of app');",
        );
        assert_eq!(
            out,
            "if (self != self) {\n  self.zl_antiframe = location;\n}\nalert('rest of app');"
        );
    }

    #[test]
    fn apostrophe_in_comment_does_not_stop_folding() {
        // #368: "don't" inside a line comment is text, so the guard
        // after it still folds and the navigation still sinks.
        let out = antiframe("// don't touch\nif (top != self) top.location = location;");
        assert!(out.contains("self.zl_antiframe = location"), "got: {out}");
        assert!(!out.contains("top.location"), "got: {out}");
    }

    #[test]
    fn block_comment_quote_is_skipped() {
        let out = antiframe("/* it's */ top.location.href = u;");
        assert!(out.contains("self.zl_antiframe"), "got: {out}");
    }

    #[test]
    fn sinks_chained_cross_frame_forms() {
        // #370: these all reach the real top window and must sink.
        for src in [
            "self.top.location = u;",
            "top.window.location.href = u;",
            "top.self.location = u;",
            "parent.parent.location = u;",
        ] {
            let out = antiframe(src);
            assert!(out.contains("self.zl_antiframe"), "{src} -> {out}");
        }
    }

    #[test]
    fn sinks_navigation_writes() {
        let out =
            antiframe("top.location.href = u; top.location.replace(x); top.location.reload();");
        assert_eq!(
            out,
            "self.zl_antiframe = u; self.zl_antiframe?.replace?.(x); self.zl_antiframe?.reload?.();"
        );
        let out2 = antiframe("top.location.assign(y)");
        assert_eq!(out2, "self.zl_antiframe?.assign?.(y)");
        let out3 = antiframe("top.location = u");
        assert_eq!(out3, "self.zl_antiframe = u");
    }

    #[test]
    fn reads_map_to_own_location() {
        let out = antiframe("var here = top.location.href;");
        assert_eq!(out, "var here = self.location.href;");
    }

    #[test]
    fn window_prefixed_forms() {
        let out = antiframe(
            "if (window.top != window.self) { window.top.location = document.location; }",
        );
        assert_eq!(
            out,
            "if (self != self) { self.zl_antiframe = document.location; }"
        );
    }

    #[test]
    fn ident_boundaries_respected() {
        // `window.topology` must never match the `window.top` pattern.
        let out = antiframe("var window.topology; var laptop = 1;");
        assert_eq!(out, "var window.topology; var laptop = 1;");
        // `top.locationary` is a different property: the token match
        // must not fire.
        let out2 = antiframe("var q = top.locationary;");
        assert_eq!(out2, "var q = top.locationary;");
    }

    #[test]
    fn comparison_operators_fold() {
        let out = antiframe("if(top!=self){top.location=location}");
        assert_eq!(out, "if(self!=self){self.zl_antiframe=location}");
        let out2 = antiframe("if (self !== top) { self.zl_antiframe = document.location; }");
        assert_eq!(
            out2,
            "if (self !== self) { self.zl_antiframe = document.location; }"
        );
    }

    /// #208: every framing reference folds - top, parent and window,
    /// both orders, spaced and compact.
    #[test]
    fn top_vs_window_and_parent_guards_fold() {
        let out = antiframe("if (top != window) { self.zl_antiframe = 'x'; }");
        assert_eq!(out, "if (self != self) { self.zl_antiframe = 'x'; }");
        let out = antiframe("if (parent !== self) { bust(); }");
        assert_eq!(out, "if (self !== self) { bust(); }");
        let out = antiframe("if (window!==top){bust()}");
        assert_eq!(out, "if (self!==self){bust()}");
        let out = antiframe("if (parent == window) { init(); }");
        assert_eq!(out, "if (self == self) { init(); }");
        // parent.location sinks and reads like top.location.
        let out = antiframe("parent.location.href = u;");
        assert_eq!(out, "self.zl_antiframe = u;");
        let out = antiframe("var p = parent.location;");
        assert_eq!(out, "var p = self.location;");
    }

    /// #392: the sink needs a call; a bare reference must stay
    /// valid JS (the whole inline script dies on a SyntaxError
    /// otherwise).
    #[test]
    fn bare_method_references_stay_parseable() {
        let out = antiframe("var r = top.location.reload;");
        assert_eq!(out, "var r = self.location.reload;");
        let out2 = antiframe("if (top.location.replace) x();");
        assert_eq!(out2, "if (self.location.replace) x();");
        let out3 = antiframe("var a = top.location.assign , b = 1;");
        assert_eq!(out3, "var a = self.location.assign , b = 1;");
    }

    /// #396: comparison folding must not fire on member chains.
    #[test]
    fn member_chain_comparisons_do_not_fold() {
        let out = antiframe("var t = top === window.innerHeight;");
        assert_eq!(out, "var t = top === window.innerHeight;");
        let out2 = antiframe("if (parent !== self.document.body) x();");
        assert_eq!(out2, "if (parent !== self.document.body) x();");
        let out3 = antiframe("var d = window == window['x'];");
        assert_eq!(out3, "var d = window == window['x'];");
    }

    /// #398: a quote inside a regex body must not open a fake
    /// string that swallows the guard and the sink after it.
    #[test]
    fn regex_quote_does_not_hide_the_guard() {
        let out = antiframe("var re = /'/; if (top != self) top.location = location;");
        assert!(out.contains("self.zl_antiframe = location"), "got: {out}");
        assert!(!out.contains("top.location"), "got: {out}");
    }

    /// #398: an expression slash still divides; the regex heuristic
    /// must not treat it as a literal start.
    #[test]
    fn division_is_not_a_regex() {
        let out = antiframe("var q = a / b; if (top != self) top.location = location;");
        assert!(out.contains("self.zl_antiframe = location"), "got: {out}");
    }

    /// #208: fold and sink patterns never fire inside string
    /// literals.
    #[test]

    fn string_literals_are_never_folded() {
        let out = antiframe("var s = 'top != self'; var t = \"top.location = x\";");
        assert_eq!(out, "var s = 'top != self'; var t = \"top.location = x\";");
    }

    /// #636: window.top uses outside the location pipeline fold to
    /// window, the identity a top-level render gives.
    #[test]
    fn window_top_folds_to_window_outside_location() {
        let out = antiframe(
            "r=(null===(t=window.top)||void 0===t?void 0:t.location.search)||window.location.search;",
        );
        assert!(out.contains("(t=window)"), "got: {out}");
        assert!(!out.contains("window.top"), "got: {out}");
        let out2 = antiframe("var l = window.top.document.documentElement.lang;");
        assert_eq!(out2, "var l = window.document.documentElement.lang;");
    }

    /// #636: the location pipeline is unchanged - navigation writes
    /// still sink, reads still fold to the page's own location.
    #[test]
    fn window_top_location_sink_and_read_unchanged() {
        let out = antiframe("window.top.location = u;");
        assert_eq!(out, "self.zl_antiframe = u;");
        let out2 = antiframe("window.top.location.href = u;");
        assert_eq!(out2, "self.zl_antiframe = u;");
        let out3 = antiframe("var h = window.top.location.hostname;");
        assert_eq!(out3, "var h = self.location.hostname;");
    }

    /// #664: a large minified body (speedtest.net's 4.4 MB entry is one
    /// long line) with NO frame-buster pattern must not pay for the
    /// ~120 replace passes - before the absent-pattern gate each pass
    /// was a full per-byte scan, costing 40s+ on such a body and
    /// stalling the engine's whole serve. The bound is generous (the
    /// unfixed code needs minutes on this size even in release); the
    /// fixed code answers in milliseconds.
    #[test]
    fn large_body_without_patterns_is_fast_and_unchanged() {
        let chunk = "var x=(a,b)=>a.replace(/\\//g,'/')+b?\"https://cdn.example.com/x\":'y';";
        let mut body = String::with_capacity(2 * 1024 * 1024);
        while body.len() < 2 * 1024 * 1024 {
            body.push_str(chunk);
        }
        assert!(!body.contains("window.top"));
        let t = Instant::now();
        let out = antiframe(&body);
        let elapsed = t.elapsed();
        assert_eq!(out, body, "absent patterns must be an identity replace");
        assert!(
            elapsed.as_secs() < 10,
            "antiframe on a 2 MB pattern-free body took {elapsed:?} (#664 regression)"
        );
    }

    /// #812: the castle SDK frame check reads window['top'] through a
    /// computed string constant; the sole-assignment proof folds the
    /// computed read to window, and the follow-up antiframe pass then
    /// folds the comparison to the top-level identity.
    #[test]
    fn computed_top_key_folds_to_window() {
        let src = "Ez=`top`;Iae=function(){try{return d(v,typeof window,J,B,N,T)&&window.self===window[Ez]}catch{return DE}}";
        let out = antiframe_computed(src);
        assert!(out.contains("window.self===window"), "folded read: {out}");
        assert!(!out.contains("window[Ez]"), "folded read: {out}");
        let folded = antiframe(&out);
        assert!(folded.contains("self===self"), "comparison folds: {folded}");
    }

    /// #812: single- and double-quoted constants fold the same way.
    #[test]
    fn computed_top_key_quote_forms() {
        for q in ["'", "\""] {
            let src = format!("var Ez={q}top{q};window.self===window[Ez]");
            let out = antiframe_computed(&src);
            assert!(out.contains("window.self===window"), "quote {q}: {out}");
        }
    }

    /// #812: two plain assignments (the value is not provably 'top'
    /// at the read) fail open.
    #[test]
    fn computed_top_key_two_assignments_fail_open() {
        let src = "Ez=`top`;Ez=`parent`;window.self===window[Ez]";
        assert_eq!(antiframe_computed(src), src);
    }

    /// #812: a compound assignment can change the value before the
    /// read: fail open.
    #[test]
    fn computed_top_key_compound_assignment_fails_open() {
        let src = "Ez=`top`;Ez+=`x`;window.self===window[Ez]";
        assert_eq!(antiframe_computed(src), src);
    }

    /// #812: a member assignment (x.Ez) is not this variable; the
    /// computed read keeps its runtime value: fail open.
    #[test]
    fn computed_top_key_member_assignment_fails_open() {
        let src = "x.Ez=`top`;window.self===window[Ez]";
        assert_eq!(antiframe_computed(src), src);
    }

    /// #812: a destructuring/shorthand reassignment ({Ez}=x) can
    /// change the value: fail open.
    #[test]
    fn computed_top_key_destructuring_fails_open() {
        let src = "var {Ez}=x;Ez=`top`;window.self===window[Ez]";
        assert_eq!(antiframe_computed(src), src);
    }

    /// #812: a computed read with no constant behind it (and a body
    /// with no 'top' constant at all) is an identity replace.
    #[test]
    fn computed_top_key_absent_is_identity() {
        let src = "window.self===window[Ez]";
        assert_eq!(antiframe_computed(src), src);
        let plain = "var a=1,b='stop',c='topo';";
        assert_eq!(antiframe_computed(plain), plain);
    }
}
