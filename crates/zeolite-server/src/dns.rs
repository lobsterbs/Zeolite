use std::net::{IpAddr, SocketAddr};
use std::sync::OnceLock;
use tracing::{debug, info, warn};

#[derive(Debug)]
pub enum Mode {
    Quad9,
    Cloudflare,
    System,
}

fn parse_mode(v: &str) -> Option<Mode> {
    match v.trim().to_ascii_lowercase().as_str() {
        "quad9" => Some(Mode::Quad9),
        "cloudflare" => Some(Mode::Cloudflare),
        "system" => Some(Mode::System),
        _ => None,
    }
}

static MODE: OnceLock<Mode> = OnceLock::new();

pub fn mode() -> &'static Mode {
    MODE.get_or_init(|| match std::env::var("ZL_DNS") {
        Err(_) => Mode::Quad9,
        Ok(raw) => match parse_mode(&raw) {
            Some(m) => m,
            None => {
                warn!("ZL_DNS={raw:?} is not quad9|cloudflare|system; staying on quad9");
                Mode::Quad9
            }
        },
    })
}

fn fallback_mode(m: &Mode) -> Option<Mode> {
    match m {
        Mode::Quad9 => Some(Mode::Cloudflare),
        Mode::Cloudflare => Some(Mode::Quad9),
        Mode::System => None,
    }
}

pub fn nameservers(m: &Mode) -> Vec<IpAddr> {
    match m {
        Mode::Quad9 => vec![
            IpAddr::from([9, 9, 9, 9]),
            IpAddr::from([149, 112, 112, 112]),
        ],
        Mode::Cloudflare => vec![IpAddr::from([1, 1, 1, 1]), IpAddr::from([1, 0, 0, 1])],
        Mode::System => Vec::new(),
    }
}

fn tls_dns_name(m: &Mode) -> &'static str {
    match m {
        Mode::Quad9 => "dns.quad9.net",
        Mode::Cloudflare => "cloudflare-dns.com",
        Mode::System => "",
    }
}

pub fn mode_description() -> String {
    match mode() {
        Mode::Quad9 => {
            "quad9 DoH (https://dns.quad9.net/dns-query via 9.9.9.9, 149.112.112.112:443) pinned; NXDOMAIN/SERVFAIL retried once through cloudflare; plaintext DNS and the system resolver unused".into()
        }
        Mode::Cloudflare => {
            "cloudflare DoH (https://cloudflare-dns.com/dns-query via 1.1.1.1, 1.0.0.1:443) pinned; NXDOMAIN/SERVFAIL retried once through quad9; plaintext DNS and the system resolver unused".into()
        }
        Mode::System => "system resolver (ZL_DNS=system; not pinned, not encrypted)".into(),
    }
}

const RESOLVER_CACHE_SIZE: u64 = 1024;

static PINNED: OnceLock<hickory_resolver::TokioResolver> = OnceLock::new();
static PINNED_FALLBACK: OnceLock<hickory_resolver::TokioResolver> = OnceLock::new();

fn pinned_config(m: &Mode) -> hickory_resolver::config::ResolverConfig {
    use hickory_resolver::config::{NameServerConfig, ResolverConfig};
    let name: std::sync::Arc<str> = tls_dns_name(m).into();
    let servers = nameservers(m)
        .into_iter()
        .map(|ip| NameServerConfig::https(ip, name.clone(), None))
        .collect();
    ResolverConfig::from_name_servers(servers)
}

fn build_resolver(m: &Mode) -> hickory_resolver::TokioResolver {
    let mut builder = hickory_resolver::TokioResolver::builder_with_config(
        pinned_config(m),
        hickory_resolver::net::runtime::TokioRuntimeProvider::default(),
    );
    builder.options_mut().cache_size = RESOLVER_CACHE_SIZE;
    builder.build().expect("pinned resolver build")
}

#[derive(Debug, thiserror::Error)]
pub enum LookupError {
    #[error(
        "dns filtered or not found: NXDOMAIN/SERVFAIL from the active provider and the fallback"
    )]
    NotFound,

    #[error("pinned resolver lookup failed: {0}")]
    Pinned(String),
}

#[cfg(test)]
static TEST_LOOKUP: std::sync::Mutex<Option<std::collections::HashMap<String, Vec<SocketAddr>>>> =
    std::sync::Mutex::new(None);

#[cfg(test)]
pub(crate) fn set_test_lookup(entries: Option<Vec<(&str, Vec<SocketAddr>)>>) {
    let mut g = TEST_LOOKUP.lock().expect("test lookup lock");

    let map = g.get_or_insert_with(std::collections::HashMap::new);
    match entries {
        Some(v) => {
            for (k, addrs) in v {
                map.insert(k.to_string(), addrs);
            }
        }
        None => map.clear(),
    }
}

#[cfg(test)]
pub(crate) fn remove_test_lookup(hostname: &str) {
    let mut g = TEST_LOOKUP.lock().expect("test lookup lock");
    if let Some(map) = g.as_mut() {
        map.remove(hostname);
    }
}

#[cfg(test)]
fn test_lookup(hostname: &str) -> Option<Vec<SocketAddr>> {
    TEST_LOOKUP
        .lock()
        .expect("test lookup lock")
        .as_ref()
        .and_then(|m| m.get(hostname).cloned())
}

pub async fn lookup(hostname: &str, port: u16) -> Result<Vec<SocketAddr>, LookupError> {
    #[cfg(test)]
    if let Some(addrs) = test_lookup(hostname) {
        return Ok(addrs);
    }
    let active = mode();
    if matches!(active, Mode::System) {
        return tokio::net::lookup_host((hostname, port))
            .await
            .map(Iterator::collect)
            .map_err(|e| LookupError::Pinned(e.to_string()));
    }
    let answer = PINNED
        .get_or_init(|| build_resolver(active))
        .lookup_ip(hostname)
        .await;
    match answer {
        Ok(a) => {
            debug!(?active, hostname, "pinned resolver answered");
            Ok(a.iter().map(|ip| SocketAddr::new(ip, port)).collect())
        }
        Err(e) => {
            if !e.is_no_records_found() {
                return Err(LookupError::Pinned(e.to_string()));
            }

            let Some(fb) = fallback_mode(active) else {
                return Err(LookupError::NotFound);
            };
            info!(
                ?active,
                hostname,
                "pinned resolver answered NXDOMAIN/SERVFAIL; retrying once through the fallback provider"
            );
            match PINNED_FALLBACK
                .get_or_init(|| build_resolver(&fb))
                .lookup_ip(hostname)
                .await
            {
                Ok(a) => {
                    info!(fallback = ?fb, hostname, "fallback pinned resolver answered");
                    Ok(a.iter().map(|ip| SocketAddr::new(ip, port)).collect())
                }
                Err(e2) if e2.is_no_records_found() => Err(LookupError::NotFound),
                Err(e2) => Err(LookupError::Pinned(e2.to_string())),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    fn assert_std_error<E: std::error::Error>() {}

    #[test]
    fn lookup_error_implements_std_error() {
        assert_std_error::<LookupError>();
    }

    use super::*;
    use hickory_resolver::config::ProtocolConfig;

    #[test]
    fn parses_known_modes_and_rejects_everything_else() {
        assert!(matches!(parse_mode("quad9"), Some(Mode::Quad9)));
        assert!(matches!(parse_mode(" Quad9 "), Some(Mode::Quad9)));
        assert!(matches!(parse_mode("cloudflare"), Some(Mode::Cloudflare)));
        assert!(matches!(parse_mode("system"), Some(Mode::System)));
        assert!(parse_mode("8.8.8.8").is_none());
        assert!(parse_mode("").is_none());
    }

    #[test]
    fn nameservers_are_quad9_or_cloudflare_never_google() {
        assert_eq!(
            nameservers(&Mode::Quad9),
            vec![
                IpAddr::from([9, 9, 9, 9]),
                IpAddr::from([149, 112, 112, 112])
            ]
        );
        assert_eq!(
            nameservers(&Mode::Cloudflare),
            vec![IpAddr::from([1, 1, 1, 1]), IpAddr::from([1, 0, 0, 1])]
        );
        assert!(nameservers(&Mode::System).is_empty());
    }

    #[test]
    fn tls_names_pin_the_resolver_not_the_ip() {
        assert_eq!(tls_dns_name(&Mode::Quad9), "dns.quad9.net");
        assert_eq!(tls_dns_name(&Mode::Cloudflare), "cloudflare-dns.com");
        assert_eq!(tls_dns_name(&Mode::System), "");
    }

    #[test]
    fn fallback_swaps_the_pinned_providers_only() {
        assert!(matches!(
            fallback_mode(&Mode::Quad9),
            Some(Mode::Cloudflare)
        ));
        assert!(matches!(
            fallback_mode(&Mode::Cloudflare),
            Some(Mode::Quad9)
        ));
        assert!(fallback_mode(&Mode::System).is_none());
    }

    #[test]
    fn doh_config_is_https_443_with_pinned_tls_names_no_port53() {
        for m in [Mode::Quad9, Mode::Cloudflare] {
            let cfg = pinned_config(&m);
            let servers = cfg.name_servers();
            assert_eq!(servers.len(), 2);
            for ns in servers {
                assert_eq!(ns.connections.len(), 1);
                let c = &ns.connections[0];
                assert_eq!(c.port, 443);
                let ProtocolConfig::Https { server_name, .. } = &c.protocol else {
                    panic!("expected https");
                };
                assert_eq!(
                    server_name.as_ref(),
                    tls_dns_name(&m),
                    "every pinned nameserver must carry the TLS name"
                );
            }
        }
    }

    #[test]
    fn description_names_the_active_mode() {
        let d = mode_description();
        assert!(!d.is_empty());
        if matches!(mode(), Mode::Quad9) {
            assert!(d.contains("quad9") && d.contains("DoH"));
            assert!(d.contains("system resolver unused"));
        }
    }

    #[test]
    fn test_lookup_override_answers_without_network() {
        set_test_lookup(Some(vec![(
            "multi.example.org",
            vec!["127.0.0.1:1".parse().unwrap()],
        )]));
        assert_eq!(
            test_lookup("multi.example.org"),
            Some(vec!["127.0.0.1:1".parse().unwrap()])
        );
        assert_eq!(test_lookup("other.example.org"), None);
        remove_test_lookup("multi.example.org");
        assert_eq!(test_lookup("multi.example.org"), None);
    }

    // manual real-network test

    #[tokio::test]
    #[ignore]
    async fn resolves_real_names_through_the_pinned_doh_resolver() {
        let addrs = lookup("example.com", 443).await.expect("pinned doh lookup");
        assert!(!addrs.is_empty());
        assert!(addrs.iter().all(|a| a.port() == 443));
    }
}
