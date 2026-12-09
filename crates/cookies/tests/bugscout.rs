use zeolite_cookies::{
    parse_http_url, parse_set_cookie, Cookie, Jar, MergeRule, Origin, Profile, Reject,
    StoreOutcome, COOKIE_MAX_PER_DOMAIN, COOKIE_MAX_TOTAL,
};

const NOW: i64 = 1_735_689_600_000;
const NO_PS: fn(&str) -> bool = |_| false;

fn org(u: &str) -> Origin {
    parse_http_url(u).unwrap()
}

fn store(jar: &mut Jar, u: &str, header: &str) -> StoreOutcome {
    jar.store(&org(u), header, false, NOW, NO_PS)
}

fn rejected(o: StoreOutcome) -> Reject {
    match o {
        StoreOutcome::Rejected(r) => r,
        other => panic!("expected Rejected, got {:?}", other),
    }
}

fn sc(name: &str, value: &str, domain: &str, created: i64) -> Cookie {
    Cookie {
        name: name.to_string(),
        value: value.to_string(),
        domain: domain.to_string(),
        host_only: false,
        path: "/".to_string(),
        secure: false,
        http_only: false,
        same_site: None,
        expires: 0,
        created,
    }
}

#[test]
fn loopback_secure_gate_accepts_only_real_loopback_hosts() {
    for host in [
        "https://127.0.0.1/",
        "http://127.0.0.2/",
        "http://localhost/",
        "http://sub.localhost/",
        "http://[::1]/",
    ] {
        let mut jar = Jar::new();
        assert!(
            matches!(
                store(&mut jar, host, "k=1; Secure"),
                StoreOutcome::Stored { .. }
            ),
            "{host} is loopback and must admit Secure cookies"
        );
    }

    for host in [
        "http://127.0.0.1.evil.com/",
        "http://127.example.com/",
        "http://127.0.0.1.localhost.evil.com/",
    ] {
        let mut jar = Jar::new();
        assert_eq!(
            rejected(store(&mut jar, host, "k=1; Secure")),
            Reject::SecureFromInsecureOrigin,
            "{host} is not loopback"
        );
    }
}

#[test]
fn secure_and_host_prefixes_match_case_insensitively() {
    let mut jar = Jar::new();
    assert_eq!(
        rejected(store(&mut jar, "http://a.example/", "__secure-k=1")),
        Reject::PrefixRequiresSecure
    );
    assert_eq!(
        rejected(store(
            &mut jar,
            "https://a.example/",
            "__HOST-k=1; Secure; Domain=a.example"
        )),
        Reject::HostPrefixRequiresRoot
    );

    assert!(matches!(
        store(&mut jar, "https://a.example/", "__HOST-k=1; Secure; Path=/"),
        StoreOutcome::Stored { .. }
    ));
    assert!(matches!(
        store(&mut jar, "https://a.example/", "__host-k=1; Secure; Path=/"),
        StoreOutcome::Stored { .. }
    ));
    assert!(matches!(
        store(&mut jar, "https://a.example/", "__Secure-ok=1; Secure"),
        StoreOutcome::Stored { .. }
    ));
}

#[test]
fn profile_sweep_domain_pass_precedes_total_pass() {
    let mut p = Profile::new();

    let d: Vec<Cookie> = (0..COOKIE_MAX_PER_DOMAIN + 10)
        .map(|i| sc("k", "v", "d.example", i as i64))
        .collect();
    p.set_bucket("b1", d);

    let others = COOKIE_MAX_TOTAL - COOKIE_MAX_PER_DOMAIN;
    let domains = others / COOKIE_MAX_PER_DOMAIN + 1;
    let mut e: Vec<Cookie> = Vec::new();
    let mut created = 1000i64;
    for j in 0..domains {
        let take = if j + 1 == domains {
            others - j * COOKIE_MAX_PER_DOMAIN
        } else {
            COOKIE_MAX_PER_DOMAIN
        };
        for _ in 0..take {
            e.push(sc("k", "v", &format!("e{j}.example"), created));
            created += 1;
        }
    }
    p.set_bucket("b2", e);

    let evicted = p.sweep(None, NOW);

    assert_eq!(
        evicted.len(),
        10,
        "evictions: {:?}",
        evicted.iter().map(|c| c.created).collect::<Vec<_>>()
    );
    let mut uniq = evicted.clone();
    uniq.sort_by_key(|c| c.created);
    uniq.dedup();
    assert_eq!(
        uniq.len(),
        evicted.len(),
        "evicted list must not double-report"
    );
    let total: usize = p.buckets().map(|(_, v)| v.len()).sum();
    assert_eq!(total, COOKIE_MAX_TOTAL);
    let d_left = p
        .buckets()
        .flat_map(|(_, v)| v.iter())
        .filter(|c| c.domain == "d.example")
        .count();
    assert_eq!(d_left, COOKIE_MAX_PER_DOMAIN);
    assert!(evicted
        .iter()
        .all(|c| c.domain == "d.example" && c.created < 10));
}

#[test]
fn attribute_values_with_control_characters_are_ignored() {
    let p = parse_set_cookie("a=1; Path=/x\r\ny").unwrap();
    assert_eq!(p.path, None);
    let d = parse_set_cookie("a=1; Domain=e\u{1d}vil.com").unwrap();
    assert_eq!(d.domain, None);
    let ok = parse_set_cookie("a=1; Path=/x; Domain=evil.com").unwrap();
    assert_eq!(ok.path.as_deref(), Some("/x"));
    assert_eq!(ok.domain.as_deref(), Some("evil.com"));
}

#[test]
fn merge_conflict_spans_buckets() {
    let mut p = Profile::new();

    p.store(
        "W",
        &org("https://www.example.com/"),
        "k=v1; Domain=example.com",
        false,
        NOW,
        NO_PS,
    );

    let c = sc("k", "v2", "example.com", NOW + 1);
    let entries = vec![("A".to_string(), vec![c])];
    let (jars, cookies, conflicts) = p.merge(&entries, MergeRule::ImportWins);
    assert_eq!((jars, cookies, conflicts), (1, 0, 1));
    let (matched, _) = p.match_request(&org("https://example.com/"), NOW + 10);
    assert_eq!(matched.len(), 1, "one identity must never attach twice");
    assert_eq!(matched[0].value, "v2");
}
