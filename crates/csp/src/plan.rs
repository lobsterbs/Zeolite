

use crate::source::{parse_source_list, SourceExpression};
use crate::translate::valid_directive_name;
use crate::url::Url;
use crate::{MAX_DIRECTIVES, MAX_POLICY_BYTES, MAX_SOURCES};
use std::collections::{BTreeMap, BTreeSet};


const FETCH_DIRECTIVES: [&str; 6] = [
    "script-src",
    "style-src",
    "img-src",
    "font-src",
    "media-src",
    "connect-src",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnginePlan {
    
    pub self_origin: String,
    
    pub page_scheme: String,
    /* Fully evaluable directives, in policy order. */
    pub enforced: Vec<String>,
    
    pub unsupported: Vec<String>,
    pub sources: BTreeMap<String, Vec<SourceExpression>>,
    pub default_src: Option<Vec<SourceExpression>>,
}

impl Default for EnginePlan {
    fn default() -> Self {
        EnginePlan {
            self_origin: String::new(),
            page_scheme: "https".to_string(),
            enforced: Vec::new(),
            unsupported: Vec::new(),
            sources: BTreeMap::new(),
            default_src: None,
        }
    }
}


fn utf16_len(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

pub fn plan_engine(raw: &str, doc_url: &str) -> EnginePlan {
    let url = match Url::parse(doc_url) {
        Some(u) if u.is_network() => u,
        _ => return EnginePlan::default(),
    };
    let mut plan = EnginePlan {
        self_origin: url.origin(),
        page_scheme: url.scheme.clone(),
        ..EnginePlan::default()
    };
    if raw.trim().is_empty()
        || raw.bytes().any(|b| b < 0x20 || b == 0x7f || b == b',')
        || utf16_len(raw) > MAX_POLICY_BYTES
    {
        return plan;
    }
    let parts: Vec<&str> = raw.split(';').collect();
    if parts.len() > MAX_DIRECTIVES + 1 {
        return plan;
    }
    let mut seen: BTreeSet<String> = BTreeSet::new();
    for part in parts {
        let directive = part.trim();
        if directive.is_empty() {
            continue;
        }
        let tokens: Vec<&str> = directive.split_whitespace().collect();
        let name = tokens[0].to_ascii_lowercase();
        if !valid_directive_name(&name) || !seen.insert(name.clone()) {
            return EnginePlan {
                self_origin: plan.self_origin.clone(),
                page_scheme: plan.page_scheme.clone(),
                ..EnginePlan::default()
            };
        }
        
        if tokens.len() < 2 {
            continue;
        }
        
        if tokens.len() - 1 > MAX_SOURCES {
            plan.unsupported.push(name);
            continue;
        }
        if !FETCH_DIRECTIVES.contains(&name.as_str()) && name != "default-src" {
            continue;
        }
        match parse_source_list(&tokens[1..]) {
            None => plan.unsupported.push(name),
            Some(list) => {
                if name == "default-src" {
                    plan.default_src = Some(list);
                } else {
                    plan.sources.insert(name.clone(), list);
                    plan.enforced.push(name);
                }
            }
        }
    }
    plan
}

const SCHEME_DEFAULT_PORTS: [(&str, &str); 4] = [
    ("http", "80"),
    ("https", "443"),
    ("ws", "80"),
    ("wss", "443"),
];


fn scheme_ok(src: &str, url: &str) -> bool {
    src == url
        || matches!(
            (src, url),
            ("http", "https") | ("ws", "wss" | "http" | "https") | ("wss", "https")
        )
}

fn default_port(scheme: &str) -> Option<&str> {
    SCHEME_DEFAULT_PORTS
        .iter()
        .find(|(s, _)| *s == scheme)
        .map(|(_, p)| *p)
}


fn scheme_source_matches(source: &str, url_scheme: &str) -> bool {
    if source == url_scheme {
        return true;
    }
    match source {
        "http" => url_scheme == "https",
        "ws" | "wss" => matches!(url_scheme, "http" | "https" | "ws" | "wss"),
        _ => false,
    }
}

/* CSP3 host-source matching against the decoded upstream URL. */
pub fn source_matches(s: &SourceExpression, url: &Url, plan: &EnginePlan) -> bool {
    match s {
        
        SourceExpression::SelfKeyword => {
            url.origin() == plan.self_origin
                || plan
                    .self_origin
                    .strip_prefix("http://")
                    .is_some_and(|rest| url.origin() == format!("https://{rest}"))
        }
        SourceExpression::Any => url.is_network(),
        SourceExpression::Scheme { scheme } => scheme_source_matches(scheme, &url.scheme),
        SourceExpression::Host {
            scheme,
            host,
            wildcard,
            port,
            path,
        } => {
            if !scheme_ok(scheme.as_deref().unwrap_or(&plan.page_scheme), &url.scheme) {
                return false;
            }
            let host_ok = if *wildcard {
                url.host.ends_with(&format!(".{host}"))
            } else {
                url.host == *host
            };
            if !host_ok {
                return false;
            }
            match port {
                
                None => {
                    if !url.port.is_empty() {
                        return false;
                    }
                }
                Some(p) if p == "*" => {}
                
                Some(p) => {
                    let def = default_port(scheme.as_deref().unwrap_or(&plan.page_scheme));
                    let sp: &str = if Some(p.as_str()) == def {
                        ""
                    } else {
                        p.as_str()
                    };
                    if url.port != sp {
                        return false;
                    }
                }
            }
            if let Some(p) = path {
                if p.ends_with('/') {
                    if !url.pathname.starts_with(p.as_str()) {
                        return false;
                    }
                } else if url.pathname != *p {
                    return false;
                }
            }
            true
        }
    }
}


pub fn engine_marker(plan: &EnginePlan) -> Option<String> {
    let mut enforced = plan.enforced.clone();
    if plan.default_src.is_some() {
        enforced.push("default-src".to_string());
    }
    let mut segs: Vec<String> = Vec::new();
    if !enforced.is_empty() {
        segs.push(format!("engine {}", enforced.join(",")));
    }
    if !plan.unsupported.is_empty() {
        segs.push(format!("engine-unsupported {}", plan.unsupported.join(",")));
    }
    if segs.is_empty() {
        None
    } else {
        Some(segs.join("; "))
    }
}
