mod json;

use wasm_bindgen::prelude::*;

use zeolite_config::{parse_kdl, parse_rules, redact_secrets, rules_from_nodes};
use zeolite_csp::{plan_engine, plan_translation};

#[wasm_bindgen(js_name = "planTranslation")]
pub fn plan_translation_js(raw: &str, report_only: bool) -> String {
    json::translation(&plan_translation(raw, report_only))
}

#[wasm_bindgen(js_name = "planEngineCsp")]
pub fn plan_engine_js(raw: &str, doc_url: &str) -> String {
    json::engine_plan(&plan_engine(raw, doc_url))
}

#[wasm_bindgen(js_name = "parseRulesKdl")]
pub fn parse_rules_js(body: &str) -> Option<String> {
    let doc = parse_kdl(body).ok()?;
    Some(json::rules_data(&parse_rules(&doc)))
}

#[wasm_bindgen(js_name = "parseSiteconfigKdl")]
pub fn parse_siteconfig_js(body: &str) -> Option<String> {
    let doc = parse_kdl(body).ok()?;
    Some(json::site_rules(&rules_from_nodes(&doc)))
}

#[wasm_bindgen(js_name = "redactSecrets")]
pub fn redact_secrets_js(s: &str) -> String {
    redact_secrets(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn translation_unsupported_exact() {
        assert_eq!(
            plan_translation_js("img-src a.com", true),
            "{\"kind\":\"unsupported\",\"reason\":\"report-only\"}"
        );
        assert_eq!(
            plan_translation_js(&"a".repeat(zeolite_csp::MAX_POLICY_BYTES + 1), false),
            "{\"kind\":\"unsupported\",\"reason\":\"oversize\"}"
        );
        assert_eq!(
            plan_translation_js("img-src a.com,b", false),
            "{\"kind\":\"unsupported\",\"reason\":\"invalid-syntax\"}"
        );
    }

    #[test]
    fn engine_plan_exact() {
        let j = plan_engine_js("img-src a.com", "https://x.test:8443/");
        assert_eq!(
            j,
            "{\"selfOrigin\":\"https://x.test:8443\",\"pageScheme\":\"https:\",\"enforced\":[\"img-src\"],\"unsupported\":[],\"sources\":{\"img-src\":[{\"k\":\"host\",\"host\":\"a.com\",\"wildcard\":false}]},\"defaultSrc\":null}"
        );
    }

    #[test]
    fn rules_json_exact() {
        let j = parse_rules_js(
            "block \"a.com\" { types \"script\" \"image\" }\nallow \"b.net\"\nrewrite \"c.io\" \"d.io\"\nmodify \"e.dev\" { header \"x-a\" \"1\"; header \"x-b\" \"q\\\"v\" }\n",
        )
        .unwrap();
        assert_eq!(
            j,
            "{\"block\":[{\"host\":\"a.com\",\"types\":[\"script\",\"image\"]}],\"allow\":[{\"host\":\"b.net\"}],\"rewrite\":[{\"from\":\"c.io\",\"to\":\"d.io\"}],\"modify\":[{\"host\":\"e.dev\",\"headers\":{\"x-a\":\"1\",\"x-b\":\"q\\\"v\"}}]}"
        );
    }

    #[test]
    fn siteconfig_json_exact() {
        let j = parse_siteconfig_js(
            "site \"A.com\" {\n  location-rewrite \"hybrid\" max-bytes=65536\n  location-origin \"virtual\"\n  eval-shim \"on\"\n  inject \"/x.js\"\n  fingerprint {\n    x \"1\"\n    n 2.5\n  }\n}\nsite \"b.org\" {}",
        )
        .unwrap();
        assert_eq!(
            j,
            "{\"a.com\":{\"locationRewrite\":{\"mode\":\"hybrid\",\"maxBytes\":65536},\"locationOrigin\":\"virtual\",\"evalShim\":\"on\",\"inject\":[\"/x.js\"],\"fingerprint\":{\"x\":\"1\",\"n\":2.5}},\"b.org\":{}}"
        );
    }

    #[test]
    fn siteconfig_literal_unescape_reaches_the_json() {
        let j = parse_siteconfig_js(
            "site \"accounts.google.com\" {\n  location-origin \"virtual\"\n  js-literal-unescape \"on\"\n}\nsite \"off.test\" { js-literal-unescape \"off\" }\nsite \"bad.test\" { js-literal-unescape \"sometimes\" }",
        )
        .unwrap();
        assert_eq!(
            j,
            "{\"accounts.google.com\":{\"locationOrigin\":\"virtual\",\"literalUnescape\":\"on\"},\"bad.test\":{},\"off.test\":{\"literalUnescape\":\"off\"}}"
        );
    }

    #[test]
    fn siteconfig_literal_split_reaches_the_json() {
        let j = parse_siteconfig_js(
            "site \"x.com\" {\n  js-literal-split \"off\"\n}\nsite \"on.test\" { js-literal-split \"on\" }\nsite \"bad.test\" { js-literal-split \"sometimes\" }",
        )
        .unwrap();
        assert_eq!(
            j,
            "{\"bad.test\":{},\"on.test\":{\"literalSplit\":\"on\"},\"x.com\":{\"literalSplit\":\"off\"}}"
        );
    }

    #[test]
    fn siteconfig_eval_rewrite_reaches_the_json() {
        // pin-244 precedent).
        let j = parse_siteconfig_js(
            "site \"accounts.google.com\" {\n  location-origin \"virtual\"\n  eval-rewrite \"on\"\n}\nsite \"off.test\" { eval-rewrite \"off\" }\nsite \"bad.test\" { eval-rewrite \"sometimes\" }",
        )
        .unwrap();
        assert_eq!(
            j,
            "{\"accounts.google.com\":{\"locationOrigin\":\"virtual\",\"evalRewrite\":\"on\"},\"bad.test\":{},\"off.test\":{\"evalRewrite\":\"off\"}}"
        );
    }

    #[test]
    fn parse_failure_is_none() {
        assert_eq!(parse_rules_js("block \""), None);
        assert_eq!(parse_siteconfig_js("site \""), None);
    }

    #[test]
    fn redact_passthrough() {
        assert_eq!(
            redact_secrets_js("https://u:p@x.test/"),
            "https://[redacted]@x.test/"
        );
    }

    #[test]
    fn bare_origin_redaction_does_not_trap() {
        assert_eq!(
            redact_secrets_js("https://accounts.google.com"),
            "https://accounts.google.com"
        );
    }
}
