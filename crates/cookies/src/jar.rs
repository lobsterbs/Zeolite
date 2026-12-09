use crate::parse::{parse_set_cookie, SameSite, SetCookie};
use crate::url::Origin;

pub const COOKIE_MAX_BYTES: usize = 4096;
pub const COOKIE_MAX_PER_DOMAIN: usize = 180;
pub const COOKIE_MAX_TOTAL: usize = 3300;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Cookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub host_only: bool,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
    pub same_site: Option<SameSite>,
    pub expires: i64,
    pub created: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Reject {
    Malformed,
    ControlCharacter,
    SameSiteNoneWithoutSecure,

    SecureFromInsecureOrigin,
    Domain,
    PrefixRequiresSecure,
    HostPrefixRequiresRoot,
    Size,
    HttpOnlyScriptWrite,

    SecureShadow,
}

#[derive(Debug, PartialEq, Eq)]
pub enum StoreOutcome {
    Stored {
        cookie: Cookie,
        replaced: bool,
        evicted: Vec<Cookie>,
    },
    Deleted {
        cookie: Option<Cookie>,
    },
    Noop,
    Rejected(Reject),
}

fn looks_like_ip(host: &str) -> bool {
    host.bytes().filter(|b| *b == b'.').count() == 3
        && !host.is_empty()
        && host
            .split('.')
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

pub(crate) fn domain_match(host: &str, domain: &str) -> bool {
    host == domain || (host.ends_with(&format!(".{}", domain)) && !looks_like_ip(host))
}

fn is_loopback_host(host: &str) -> bool {
    host == "localhost"
        || host.ends_with(".localhost")
        || host == "[::1]"
        || (host.bytes().filter(|b| *b == b'.').count() == 3
            && host
                .split('.')
                .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
            && host.split('.').next().is_some_and(|first| first == "127"))
}

fn is_secure_origin(origin: &Origin) -> bool {
    origin.secure || is_loopback_host(&origin.host)
}

pub(crate) fn secure_connection(origin: &Origin) -> bool {
    is_secure_origin(origin)
}

fn default_path(req_path: &str) -> String {
    if !req_path.starts_with('/') {
        return "/".to_string();
    }
    let idx = req_path.rfind('/').unwrap_or(0);
    if idx == 0 {
        return "/".to_string();
    }
    req_path[..idx].to_string()
}

pub(crate) fn path_match(req_path: &str, cookie_path: &str) -> bool {
    cookie_path == "/"
        || req_path == cookie_path
        || (req_path.starts_with(cookie_path)
            && (cookie_path.ends_with('/')
                || req_path.as_bytes().get(cookie_path.len()) == Some(&b'/')))
}

pub(crate) fn same_identity(a: &Cookie, b: &Cookie) -> bool {
    a.name == b.name && a.domain == b.domain && a.host_only == b.host_only && a.path == b.path
}

pub(crate) fn order_key(c: &Cookie) -> (i64, i64) {
    (if c.expires == 0 { i64::MAX } else { c.expires }, c.created)
}

pub(crate) fn build_cookie<P>(
    origin: &Origin,
    sc: &SetCookie,
    now: i64,
    is_public_suffix: &P,
) -> Result<(Cookie, bool), Reject>
where
    P: Fn(&str) -> bool,
{
    let host = origin.host.as_str();
    if sc.same_site == Some(SameSite::None) && !sc.secure {
        return Err(Reject::SameSiteNoneWithoutSecure);
    }
    if sc.secure && !is_secure_origin(origin) {
        return Err(Reject::SecureFromInsecureOrigin);
    }
    let (mut domain, mut host_only) = match &sc.domain {
        Some(d) => (d.clone(), false),
        None => (host.to_string(), true),
    };
    let path = sc
        .path
        .clone()
        .unwrap_or_else(|| default_path(&origin.path));
    if !host_only {
        if is_public_suffix(&domain) {
            if domain != host {
                return Err(Reject::Domain);
            }
            host_only = true;
            domain = host.to_string();
        } else if !domain_match(host, &domain) || (!domain.contains('.') && domain != host) {
            return Err(Reject::Domain);
        }
    }

    let lname = sc.name.to_ascii_lowercase();
    if (lname.starts_with("__secure-") || lname.starts_with("__host-")) && !sc.secure {
        return Err(Reject::PrefixRequiresSecure);
    }
    if lname.starts_with("__host-") && (!host_only || sc.path.as_deref() != Some("/")) {
        return Err(Reject::HostPrefixRequiresRoot);
    }
    let is_deletion = match sc.max_age {
        Some(m) => m <= 0,
        None => sc.expires.is_some_and(|t| t <= now),
    };

    const COOKIE_AGE_LIMIT_S: i64 = 34_560_000;
    let expiry = sc
        .max_age
        .map(|m| now + m.clamp(-COOKIE_AGE_LIMIT_S, COOKIE_AGE_LIMIT_S) * 1000)
        .unwrap_or_else(|| {
            sc.expires
                .map(|t| t.min(now + COOKIE_AGE_LIMIT_S * 1000))
                .unwrap_or(0)
        });

    if !is_deletion && sc.name.len() + sc.value.len() > COOKIE_MAX_BYTES {
        return Err(Reject::Size);
    }
    let fresh = Cookie {
        name: sc.name.clone(),
        value: sc.value.clone(),
        domain: domain.clone(),
        host_only,
        path,
        secure: sc.secure,
        http_only: sc.http_only,
        same_site: sc.same_site,
        expires: expiry,
        created: now,
    };
    Ok((fresh, is_deletion))
}

#[derive(Default, Debug)]
pub struct Jar {
    cookies: Vec<Cookie>,
}

impl Jar {
    pub fn new() -> Jar {
        Jar {
            cookies: Vec::new(),
        }
    }

    pub fn cookies(&self) -> &[Cookie] {
        &self.cookies
    }

    pub fn store<P>(
        &mut self,
        origin: &Origin,
        header: &str,
        from_script: bool,
        now: i64,
        is_public_suffix: P,
    ) -> StoreOutcome
    where
        P: Fn(&str) -> bool,
    {
        match parse_set_cookie(header) {
            Ok(sc) => self.store_parsed(origin, &sc, from_script, now, is_public_suffix),
            Err(crate::parse::ParseReject::ControlCharacter) => {
                StoreOutcome::Rejected(Reject::ControlCharacter)
            }
            Err(crate::parse::ParseReject::Malformed) => StoreOutcome::Rejected(Reject::Malformed),
        }
    }

    pub fn store_parsed<P>(
        &mut self,
        origin: &Origin,
        sc: &SetCookie,
        from_script: bool,
        now: i64,
        is_public_suffix: P,
    ) -> StoreOutcome
    where
        P: Fn(&str) -> bool,
    {
        let (fresh, is_deletion) = match build_cookie(origin, sc, now, &is_public_suffix) {
            Ok(x) => x,
            Err(r) => return StoreOutcome::Rejected(r),
        };

        if !fresh.secure
            && !secure_connection(origin)
            && self.cookies.iter().any(|c| {
                c.secure
                    && c.name == fresh.name
                    && (domain_match(&c.domain, &fresh.domain)
                        || domain_match(&fresh.domain, &c.domain))
                    && path_match(&fresh.path, &c.path)
            })
        {
            return StoreOutcome::Rejected(Reject::SecureShadow);
        }
        if is_deletion {
            let mut removed: Option<Cookie> = None;
            let before = self.cookies.len();
            self.cookies.retain(|c| {
                if same_identity(c, &fresh) && !(from_script && c.http_only) {
                    if removed.as_ref().is_none_or(|r| c.created < r.created) {
                        removed = Some(c.clone());
                    }
                    return false;
                }
                true
            });
            if self.cookies.len() == before {
                return StoreOutcome::Noop;
            }
            return StoreOutcome::Deleted { cookie: removed };
        }

        let mut target: Option<usize> = None;
        for (i, c) in self.cookies.iter().enumerate() {
            if same_identity(c, &fresh) {
                if from_script && c.http_only {
                    return StoreOutcome::Rejected(Reject::HttpOnlyScriptWrite);
                }
                if target.is_none() || c.created < self.cookies[target.unwrap()].created {
                    target = Some(i);
                }
            }
        }
        let mut replaced = false;
        match target {
            Some(t) => {
                replaced = true;
                let mut fresh2 = fresh.clone();
                fresh2.created = self.cookies[t].created;

                let mut kept: Vec<Cookie> = Vec::with_capacity(self.cookies.len());
                for (i, c) in std::mem::take(&mut self.cookies).into_iter().enumerate() {
                    if i == t {
                        kept.push(fresh2.clone());
                    } else if !same_identity(&c, &fresh) {
                        kept.push(c);
                    }
                }
                self.cookies = kept;
            }
            None => self.cookies.push(fresh.clone()),
        }
        let evicted = self.sweep_limits(Some(&fresh), now);
        StoreOutcome::Stored {
            cookie: fresh,
            replaced,
            evicted,
        }
    }

    pub fn sweep_limits(&mut self, protect: Option<&Cookie>, now: i64) -> Vec<Cookie> {
        let mut removed: Vec<Cookie> = Vec::new();
        let mut live: Vec<Cookie> = Vec::new();
        for c in std::mem::take(&mut self.cookies) {
            if c.expires != 0 && c.expires <= now {
                removed.push(c);
            } else {
                live.push(c);
            }
        }
        let protected = |c: &Cookie| protect.is_some_and(|p| same_identity(p, c));
        let mut domains: Vec<String> = Vec::new();
        for c in &live {
            if !domains.iter().any(|d| d == &c.domain) {
                domains.push(c.domain.clone());
            }
        }
        for d in domains {
            let count = live.iter().filter(|c| c.domain == d).count();
            if count <= COOKIE_MAX_PER_DOMAIN {
                continue;
            }
            let excess = count - COOKIE_MAX_PER_DOMAIN;
            let mut cands: Vec<usize> = live
                .iter()
                .enumerate()
                .filter(|(_, c)| c.domain == d && !protected(c))
                .map(|(i, _)| i)
                .collect();
            cands.sort_by_key(|&i| order_key(&live[i]));
            let mut doomed: Vec<usize> = cands.into_iter().take(excess).collect();
            doomed.sort_unstable_by(|a, b| b.cmp(a));
            for i in doomed {
                removed.push(live.remove(i));
            }
        }
        if live.len() > COOKIE_MAX_TOTAL {
            let excess = live.len() - COOKIE_MAX_TOTAL;
            let mut cands: Vec<usize> = live
                .iter()
                .enumerate()
                .filter(|(_, c)| !protected(c))
                .map(|(i, _)| i)
                .collect();
            cands.sort_by_key(|&i| order_key(&live[i]));
            let mut doomed: Vec<usize> = cands.into_iter().take(excess).collect();
            doomed.sort_unstable_by(|a, b| b.cmp(a));
            for i in doomed {
                removed.push(live.remove(i));
            }
        }
        self.cookies = live;
        removed
    }

    pub fn header_for(&mut self, request: &Origin, now: i64) -> Option<String> {
        self.cookies.retain(|c| c.expires == 0 || c.expires > now);
        let mut matched: Vec<&Cookie> = self
            .cookies
            .iter()
            .filter(|c| {
                (if c.host_only {
                    c.domain == request.host
                } else {
                    domain_match(&request.host, &c.domain)
                }) && (!c.secure || request.secure)
                    && path_match(&request.path, &c.path)
            })
            .collect();
        matched.sort_by(|a, b| {
            b.path
                .len()
                .cmp(&a.path.len())
                .then(a.created.cmp(&b.created))
        });
        if matched.is_empty() {
            return None;
        }
        Some(
            matched
                .iter()
                .map(|c| format!("{}={}", c.name, c.value))
                .collect::<Vec<_>>()
                .join("; "),
        )
    }

    pub fn match_document(&self, page: &Origin, now: i64) -> Vec<&Cookie> {
        let mut matched: Vec<&Cookie> = self
            .cookies
            .iter()
            .filter(|c| {
                !c.http_only
                    && (c.expires == 0 || c.expires > now)
                    && (if c.host_only {
                        c.domain == page.host
                    } else {
                        domain_match(&page.host, &c.domain)
                    })
                    && (!c.secure || page.secure)
                    && path_match(&page.path, &c.path)
            })
            .collect();
        matched.sort_by(|a, b| {
            b.path
                .len()
                .cmp(&a.path.len())
                .then(a.created.cmp(&b.created))
        });
        matched
    }
}
