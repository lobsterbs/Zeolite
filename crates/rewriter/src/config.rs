use crate::encode::Codec;

#[derive(Debug, Clone)]
pub struct RewriteConfig {
    pub origin: String,
    pub codec: Codec,
    pub rewrite_css: bool,
    pub rewrite_js_literals: bool,
    pub inject_bootstrap: bool,
    pub bootstrap_path: String,
    pub injections: Vec<String>,
    pub block_hosts: Vec<String>,
    pub lazy_images: bool,

    pub rewrite_globals: bool,

    pub frame_globals: bool,

    pub location_max_bytes: usize,
    pub location_event_attributes: bool,
}

impl Default for RewriteConfig {
    fn default() -> Self {
        Self {
            origin: String::new(),
            codec: Codec::Base64Url {
                prefix: "/j/".into(),
            },
            rewrite_css: true,
            rewrite_js_literals: true,
            inject_bootstrap: true,
            bootstrap_path: "/bootstrap.js".into(),
            injections: Vec::new(),
            block_hosts: Vec::new(),
            lazy_images: false,
            rewrite_globals: true,
            frame_globals: false,
            location_max_bytes: crate::js::globals::MAX_BYTES,
            location_event_attributes: true,
        }
    }
}

impl RewriteConfig {
    pub fn encode_url(&self, dest: &str) -> String {
        match &self.codec {
            Codec::Base64Url { prefix } => {
                format!(
                    "{}{}{}",
                    self.origin,
                    prefix,
                    crate::encode::b64u_encode(dest.as_bytes())
                )
            }
            Codec::Keyed { prefix, key } => {
                format!(
                    "{}{}{}",
                    self.origin,
                    prefix,
                    crate::encode::b64u_encode(&crate::encode::keyed_token(key, dest.as_bytes()))
                )
            }
            Codec::PathMirror => format!("{}/m/{}", self.origin, dest),
        }
    }

    pub fn unwrap_engine_route(&self, url: &str) -> Option<String> {
        let mut current = url.to_string();
        for _ in 0..8 {
            match self.decode_engine_route(&current) {
                Some(next) if next != current => current = next,
                _ => return Some(current),
            }
        }
        Some(current)
    }

    pub fn decode_engine_route(&self, url: &str) -> Option<String> {
        let local = if let Some(stripped) = url.strip_prefix(&self.origin) {
            stripped
        } else if let Some(i) = absolute_scheme_end(url) {
            let rest = &url[i + 3..];
            let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
            url.get(i + 3 + end..)?
        } else {
            url
        };
        let rest = match &self.codec {
            Codec::Base64Url { prefix } | Codec::Keyed { prefix, .. } => {
                local.strip_prefix(prefix.as_str())?
            }
            Codec::PathMirror => local.strip_prefix("/m/")?,
        };
        // Mirror tails carry the destination verbatim, query included:

        // first '?' or '#' (issue #20).
        match &self.codec {
            Codec::Base64Url { .. } | Codec::Keyed { .. } => {
                crate::encode::decode_tail(&self.codec, rest)
            }
            Codec::PathMirror => {
                let end = rest.find('#').unwrap_or(rest.len());
                Some(rest[..end].to_string())
            }
        }
    }

    pub fn is_blocked(&self, url: &str) -> bool {
        let Some(host) = crate::encode::url_host(url) else {
            return false;
        };
        let host = host.to_ascii_lowercase();
        self.block_hosts.iter().any(|b| {
            let b = b.to_ascii_lowercase();
            host == b || host.ends_with(&format!(".{}", b))
        })
    }
}

fn absolute_scheme_end(url: &str) -> Option<usize> {
    let i = url.find("://")?;
    crate::encode::is_scheme(&url[..i]).then_some(i)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn engine_routes_decode_for_the_rewrap_guard() {
        let c = RewriteConfig {
            origin: "https://proxy.example".into(),
            codec: Codec::Base64Url {
                prefix: "/zl/".into(),
            },
            ..Default::default()
        };
        let dest = "https://chatgpt.com/x?y=1";
        let route = format!("/zl/{}", crate::encode::b64u_encode(dest.as_bytes()));
        // Root-relative and fragment-carrying forms decode.
        assert_eq!(c.decode_engine_route(&route).as_deref(), Some(dest));
        let frag = format!("{}#frag", route);
        assert_eq!(c.decode_engine_route(&frag).as_deref(), Some(dest));
        // Engine-origin-absolute form decodes.
        let abs = format!("https://proxy.example{}", route);
        assert_eq!(c.decode_engine_route(&abs).as_deref(), Some(dest));
        // Other paths are not routes.
        assert_eq!(c.decode_engine_route("/other"), None);
        // Target-host-bound form (the loop's output shape) decodes.
        let bound = format!("https://chatgpt.com{}", route);
        assert_eq!(c.decode_engine_route(&bound).as_deref(), Some(dest));
        let dest2 = "https://www.google.com/search?q=hi";
        let route2 = format!("/zl/{}", crate::encode::b64u_encode(dest2.as_bytes()));
        let bound2 = format!("https://www.google.com{}", route2);
        let nested = format!("/zl/{}", crate::encode::b64u_encode(bound2.as_bytes()));
        assert_eq!(c.unwrap_engine_route(&nested).as_deref(), Some(dest2));
    }

    #[test]
    fn mirror_scheme_routes_decode_for_the_rewrap_guard() {
        let c = RewriteConfig {
            origin: "https://proxy.example".into(),
            codec: Codec::PathMirror,
            ..Default::default()
        };
        let route = c.encode_url("https://a.dev/p?q=1");
        assert_eq!(route, "https://proxy.example/m/https://a.dev/p?q=1");
        assert_eq!(
            c.decode_engine_route(&route).as_deref(),
            Some("https://a.dev/p?q=1")
        );
        let frag = format!("{}#f", route);
        assert_eq!(
            c.decode_engine_route(&frag).as_deref(),
            Some("https://a.dev/p?q=1")
        );
        assert_eq!(
            c.decode_engine_route("/m/https://a.dev/p?q=1").as_deref(),
            Some("https://a.dev/p?q=1")
        );
        assert_eq!(
            c.decode_engine_route("https://b.dev/m/https://a.dev/p?q=1")
                .as_deref(),
            Some("https://a.dev/p?q=1")
        );

        // own :// looks like an authority marker.
        assert_eq!(c.decode_engine_route("https://plain.dev/p?q=1"), None);
        let bound = "https://b.dev/m/https://a.dev/p?q=1";
        let nested = c.encode_url(bound);
        assert_eq!(
            c.unwrap_engine_route(&nested).as_deref(),
            Some("https://a.dev/p?q=1")
        );
        assert_eq!(c.decode_engine_route("/other"), None);
    }

    #[test]
    fn keyed_routes_decode_for_the_rewrap_guard() {
        let key: [u8; 16] = core::array::from_fn(|i| i as u8);
        let c = RewriteConfig {
            origin: "https://proxy.example".into(),
            codec: Codec::Keyed {
                prefix: "/zl/".into(),
                key,
            },
            ..Default::default()
        };
        let dest = "https://chatgpt.com/x?y=1";
        let route = c.encode_url(dest);
        assert!(route.starts_with("https://proxy.example/zl/"));
        assert!(!route.contains("chatgpt.com"));
        assert_eq!(c.decode_engine_route(&route).as_deref(), Some(dest));
        assert_eq!(c.unwrap_engine_route(&route).as_deref(), Some(dest));
        // Host-bound keyed routes peel like b64u ones.
        let tail = &route["https://proxy.example".len()..];
        let bound = format!("https://chatgpt.com{}", tail);
        assert_eq!(c.decode_engine_route(&bound).as_deref(), Some(dest));
        // Legacy tails dual-decode under the keyed codec.
        let legacy = format!("/zl/{}", crate::encode::b64u_encode(dest.as_bytes()));
        assert_eq!(c.decode_engine_route(&legacy).as_deref(), Some(dest));
        // A keyed token fails closed under the keyless codec.
        let plain = RewriteConfig {
            origin: "https://proxy.example".into(),
            codec: Codec::Base64Url {
                prefix: "/zl/".into(),
            },
            ..Default::default()
        };
        assert_eq!(plain.decode_engine_route(tail), None);
        assert_eq!(c.decode_engine_route("/other"), None);
    }
}
