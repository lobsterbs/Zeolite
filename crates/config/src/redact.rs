fn js_ws(ch: char) -> bool {
    matches!(
        ch,
        '\u{9}' | '\u{a}' | '\u{b}' | '\u{c}' | '\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

fn is_sep(ch: char) -> bool {
    ch == '"' || ch == '\'' || js_ws(ch) || ch == ':' || ch == '='
}

fn char_len(b: u8) -> usize {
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

fn char_at(s: &str, k: usize) -> (char, usize) {
    let ch = s[k..].chars().next().unwrap();
    (ch, ch.len_utf8())
}

pub fn redact_secrets(input: &str) -> String {
    let s = redact_url_userinfo(input);
    let s = redact_query_secrets(&s);
    let s = redact_authorization(&s);
    let s = redact_authorization_any_scheme(&s);

    // first.
    let s = keyword_value_pass(&s, &["cookie"], |ch| ch != '\n' && ch != '\r');
    let s = redact_bearer_token(&s);
    keyword_value_pass(
        &s,
        &[
            "token", "password", "secret", "apikey", "api-key", "api_key",
        ],
        |ch| ch != '&' && ch != ';' && !js_ws(ch),
    )
}

fn is_scheme_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'+' || b == b'.' || b == b'-'
}

fn redact_url_userinfo(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len() + 16);
    let mut i = 0;
    while let Some(rel) = s[i..].find("://") {
        let colon = i + rel;
        let mut run = colon;
        while run > 0 && is_scheme_char(bytes[run - 1]) {
            run -= 1;
        }
        let mut start = run;
        while start < colon && !bytes[start].is_ascii_alphabetic() {
            start += 1;
        }
        if start < colon {
            let mut k = colon + 3;
            while k < bytes.len() {
                let (ch, l) = char_at(s, k);
                if ch == '/' || ch == '@' || js_ws(ch) {
                    break;
                }
                k += l;
            }
            if k > colon + 3 && bytes.get(k) == Some(&b'@') {
                out.push_str(&s[i..colon + 3]);
                out.push_str("[redacted]@");
                i = k + 1;
                continue;
            }
        }
        out.push_str(&s[i..colon + 3]);
        i = colon + 3;
    }
    out.push_str(&s[i..]);
    out
}

fn redact_query_secrets(s: &str) -> String {
    const KEYS: [&str; 12] = [
        "code",
        "state",
        "nonce",
        "code_verifier",
        "id_token",
        "access_token",
        "refresh_token",
        "session_token",
        "credential",
        "g-recaptcha-response",
        "h-captcha-response",
        "cf-turnstile-response",
    ];
    let lower = s.to_ascii_lowercase();
    let lbytes = lower.as_bytes();
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len() + 16);
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'?' || b == b'&' || b == b'#' {
            let mut matched = false;
            for key in KEYS {
                let end = i + 1 + key.len();
                if lbytes[i + 1..].starts_with(key.as_bytes()) && bytes.get(end) == Some(&b'=') {
                    let mut k = end + 1;
                    while k < bytes.len() {
                        let (ch, l) = char_at(s, k);
                        if ch == '&' || ch == '#' || js_ws(ch) {
                            break;
                        }
                        k += l;
                    }
                    out.push_str(&s[i..end + 1]);
                    out.push_str("[redacted]");
                    i = k;
                    matched = true;
                    break;
                }
            }
            if !matched {
                out.push(b as char);
                i += 1;
            }
        } else {
            let l = char_len(b);
            out.push_str(&s[i..i + l]);
            i += l;
        }
    }
    out
}

fn redact_authorization(s: &str) -> String {
    let lower = s.to_ascii_lowercase();
    let lbytes = lower.as_bytes();
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len() + 16);
    let mut i = 0;
    while i < bytes.len() {
        if lbytes[i..].starts_with(b"authorization") {
            let mut j = i + 13;
            while j < bytes.len() {
                let (ch, l) = char_at(s, j);
                if !is_sep(ch) {
                    break;
                }
                j += l;
            }
            if j > i + 13 {
                let scheme_len = if lbytes[j..].starts_with(b"bearer") {
                    Some(6)
                } else if lbytes[j..].starts_with(b"basic") {
                    Some(5)
                } else {
                    None
                };
                if let Some(sl) = scheme_len {
                    let mut k = j + sl;
                    while k < bytes.len() {
                        let (ch, l) = char_at(s, k);
                        if !js_ws(ch) {
                            break;
                        }
                        k += l;
                    }
                    if k > j + sl {
                        let tok_start = k;
                        while k < bytes.len() {
                            let (ch, l) = char_at(s, k);
                            if js_ws(ch) {
                                break;
                            }
                            k += l;
                        }
                        if k > tok_start {
                            out.push_str(&s[i..j]);
                            out.push_str("[redacted]");
                            i = k;
                            continue;
                        }
                    }
                }
            }
        }
        let l = char_len(bytes[i]);
        out.push_str(&s[i..i + l]);
        i += l;
    }
    out
}

fn redact_authorization_any_scheme(s: &str) -> String {
    let lower = s.to_ascii_lowercase();
    let lbytes = lower.as_bytes();
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len() + 16);
    let mut i = 0;
    while i < bytes.len() {
        if lbytes[i..].starts_with(b"authorization") {
            let mut j = i + 13;
            while j < bytes.len() {
                let (ch, l) = char_at(s, j);
                if !is_sep(ch) {
                    break;
                }
                j += l;
            }
            if j > i + 13 {
                let mut k = j;
                while k < bytes.len() {
                    let (ch, l) = char_at(s, k);
                    if js_ws(ch) {
                        break;
                    }
                    k += l;
                }
                let scheme_end = k;
                if k > j {
                    let mut m = k;
                    while m < bytes.len() {
                        let (ch, l) = char_at(s, m);
                        if !js_ws(ch) {
                            break;
                        }
                        m += l;
                    }
                    if m > k {
                        while m < bytes.len() {
                            let (ch, l) = char_at(s, m);
                            if js_ws(ch) {
                                break;
                            }
                            m += l;
                        }
                    }
                    if m > scheme_end {
                        out.push_str(&s[i..j]);
                        out.push_str("[redacted]");
                        i = m;
                        continue;
                    }
                }
            }
        }
        let l = char_len(bytes[i]);
        out.push_str(&s[i..i + l]);
        i += l;
    }
    out
}

fn keyword_value_pass(s: &str, keywords: &[&str], is_value: impl Fn(char) -> bool) -> String {
    let lower = s.to_ascii_lowercase();
    let lbytes = lower.as_bytes();
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len() + 16);
    let mut i = 0;
    while i < bytes.len() {
        let mut hit = None;
        for kw in keywords {
            if lbytes[i..].starts_with(kw.as_bytes()) {
                hit = Some(*kw);
                break;
            }
        }
        if let Some(kw) = hit {
            let mut j = i + kw.len();
            while j < bytes.len() {
                let (ch, l) = char_at(s, j);
                if !is_sep(ch) {
                    break;
                }
                j += l;
            }
            if j > i + kw.len() {
                let vstart = j;
                while j < bytes.len() {
                    let (ch, l) = char_at(s, j);
                    if !is_value(ch) {
                        break;
                    }
                    j += l;
                }
                if j > vstart {
                    out.push_str(&s[i..vstart]);
                    out.push_str("[redacted]");
                    i = j;
                    continue;
                }
            }
        }
        let l = char_len(bytes[i]);
        out.push_str(&s[i..i + l]);
        i += l;
    }
    out
}

fn redact_bearer_token(s: &str) -> String {
    let lower = s.to_ascii_lowercase();
    let lbytes = lower.as_bytes();
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len() + 16);
    let mut i = 0;
    while i < bytes.len() {
        let kw_len = if lbytes[i..].starts_with(b"bearer") {
            Some(6)
        } else if lbytes[i..].starts_with(b"basic") {
            Some(5)
        } else {
            None
        };
        if let Some(kl) = kw_len {
            let mut k = i + kl;
            while k < bytes.len() {
                let (ch, l) = char_at(s, k);
                if !js_ws(ch) {
                    break;
                }
                k += l;
            }
            if k > i + kl {
                let tok_start = k;
                while k < bytes.len() {
                    let (ch, l) = char_at(s, k);
                    if !(ch.is_ascii_alphanumeric()
                        || matches!(ch, '.' | '_' | '~' | '+' | '/' | '=' | '-'))
                    {
                        break;
                    }
                    k += l;
                }
                if k > tok_start {
                    out.push_str(&s[i..tok_start]);
                    out.push_str("[redacted]");
                    i = k;
                    continue;
                }
            }
        }
        let l = char_len(bytes[i]);
        out.push_str(&s[i..i + l]);
        i += l;
    }
    out
}
