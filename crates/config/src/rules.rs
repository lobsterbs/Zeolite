use std::collections::BTreeMap;

use crate::kdl::{KdlNode, KdlValue};

#[derive(Debug, Clone, PartialEq)]
pub enum KdlData {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    List(Vec<KdlData>),
    Map(Vec<(String, KdlData)>),
}

impl KdlData {
    pub fn get(&self, key: &str) -> Option<&KdlData> {
        match self {
            KdlData::Map(entries) => entries.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
}

fn kdl_value_data(v: &KdlValue) -> KdlData {
    match v {
        KdlValue::Str(s) => KdlData::Str(s.clone()),
        KdlValue::Num(n) => KdlData::Num(*n),
        KdlValue::Bool(b) => KdlData::Bool(*b),
        KdlValue::Null => KdlData::Null,
    }
}

fn map_insert(map: &mut Vec<(String, KdlData)>, key: String, value: KdlData) {
    if let Some(slot) = map.iter_mut().find(|(k, _)| *k == key) {
        slot.1 = value;
    } else {
        map.push((key, value));
    }
}

pub fn kdl_node_value(node: &KdlNode) -> KdlData {
    if !node.children.is_empty() || !node.props.is_empty() {
        let mut map: Vec<(String, KdlData)> = Vec::new();
        for (k, v) in &node.props {
            map_insert(&mut map, k.clone(), kdl_value_data(v));
        }
        for child in &node.children {
            map_insert(&mut map, child.name.clone(), kdl_node_value(child));
        }
        return KdlData::Map(map);
    }
    match node.args.as_slice() {
        [single] => kdl_value_data(single),
        [] => KdlData::Null,
        many => KdlData::List(many.iter().map(kdl_value_data).collect()),
    }
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct HostEntry {
    pub host: String,
    pub types: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct RewriteEntry {
    pub from: String,
    pub to: String,
    pub types: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct ModifyEntry {
    pub host: String,
    pub headers: Vec<(String, String)>,
    pub types: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct RulesData {
    pub block: Vec<HostEntry>,
    pub allow: Vec<HostEntry>,
    pub rewrite: Vec<RewriteEntry>,
    pub modify: Vec<ModifyEntry>,
}

fn types_of(node: &KdlNode) -> Option<Vec<String>> {
    node.children.iter().find(|c| c.name == "types").map(|t| {
        t.args
            .iter()
            .filter_map(|a| match a {
                KdlValue::Str(s) => Some(s.clone()),
                _ => None,
            })
            .collect()
    })
}

fn header_insert(headers: &mut Vec<(String, String)>, name: String, value: String) {
    if let Some(slot) = headers.iter_mut().find(|(k, _)| *k == name) {
        slot.1 = value;
    } else {
        headers.push((name, value));
    }
}

pub fn parse_rules(doc: &[KdlNode]) -> RulesData {
    let mut data = RulesData::default();
    for node in doc {
        let host = match node.args.first() {
            Some(KdlValue::Str(s)) if !s.is_empty() => s.clone(),
            _ => continue,
        };
        match node.name.as_str() {
            "block" => data.block.push(HostEntry {
                host,
                types: types_of(node),
            }),
            "allow" => data.allow.push(HostEntry {
                host,
                types: types_of(node),
            }),
            "rewrite" => {
                let to = match node.args.get(1) {
                    Some(KdlValue::Str(to)) if !to.is_empty() => to.clone(),
                    _ => continue,
                };
                data.rewrite.push(RewriteEntry {
                    from: host,
                    to,
                    types: types_of(node),
                });
            }
            "modify" => {
                let mut headers: Vec<(String, String)> = Vec::new();
                for c in &node.children {
                    if c.name != "header" {
                        continue;
                    }
                    if let (Some(KdlValue::Str(n)), Some(KdlValue::Str(v))) =
                        (c.args.first(), c.args.get(1))
                    {
                        header_insert(&mut headers, n.clone(), v.clone());
                    }
                }
                data.modify.push(ModifyEntry {
                    host,
                    headers,
                    types: types_of(node),
                });
            }
            _ => {}
        }
    }
    data
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocationMode {
    Legacy,
    Hybrid,
    Off,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocationOriginMode {
    Native,
    Virtual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EvalShimMode {
    On,
    Off,
}

impl EvalShimMode {
    fn parse(v: &str) -> Option<Self> {
        match v.trim() {
            "on" => Some(EvalShimMode::On),
            "off" => Some(EvalShimMode::Off),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocationPolicy {
    pub mode: LocationMode,
    pub max_bytes: usize,
}

impl Default for LocationPolicy {
    fn default() -> Self {
        LocationPolicy {
            mode: LocationMode::Legacy,
            max_bytes: 2 * 1024 * 1024,
        }
    }
}

pub fn location_policy(rule: &SiteRule) -> LocationPolicy {
    rule.location_rewrite.clone().unwrap_or_default()
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct SiteRule {
    pub location_rewrite: Option<LocationPolicy>,
    pub location_origin: Option<LocationOriginMode>,
    pub eval_shim: Option<EvalShimMode>,

    pub eval_shim_renamer: Option<EvalShimMode>,
    pub eval_shim_proxy: Option<EvalShimMode>,
    pub eval_rewrite: Option<EvalShimMode>,
    pub literal_unescape: Option<EvalShimMode>,
    pub literal_split: Option<EvalShimMode>,
    pub inject: Option<Vec<String>>,
    pub block: Option<Vec<String>>,
    pub plugins: Option<Vec<String>>,
    pub fingerprint: Option<KdlData>,
}

pub type SiteRules = BTreeMap<String, SiteRule>;

fn is_bare_hostname(key: &str) -> bool {
    let b = key.as_bytes();
    let alnum = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    match b.len() {
        0 => return false,
        1 => return alnum(b[0]),
        _ => {}
    }
    if !alnum(b[0]) || !alnum(b[b.len() - 1]) {
        return false;
    }
    b[1..b.len() - 1]
        .iter()
        .all(|&c| alnum(c) || c == b'.' || c == b'-')
}

fn apply_location_rewrite(rule: &mut SiteRule, child: &KdlNode) {
    let mode_str = match child.args.first() {
        Some(KdlValue::Str(s)) => Some(s.as_str()),
        _ => None,
    };
    let max = match child.prop("max-bytes") {
        Some(KdlValue::Num(n)) => *n,
        Some(KdlValue::Null) | None => {
            if mode_str == Some("hybrid") {
                4.0 * 1024.0 * 1024.0
            } else {
                2.0 * 1024.0 * 1024.0
            }
        }
        Some(_) => f64::NAN,
    };
    let mode = match mode_str {
        Some("legacy") => Some(LocationMode::Legacy),
        Some("hybrid") => Some(LocationMode::Hybrid),
        Some("off") => Some(LocationMode::Off),
        _ => None,
    };
    if let Some(mode) = mode {
        if max.fract() == 0.0 && max > 0.0 && max <= 4.0 * 1024.0 * 1024.0 {
            rule.location_rewrite = Some(LocationPolicy {
                mode,
                max_bytes: max as usize,
            });
        }
    }
}

fn apply_location_origin(rule: &mut SiteRule, child: &KdlNode) {
    let mode = match child.args.first() {
        Some(KdlValue::Str(s)) => match s.as_str() {
            "native" => Some(LocationOriginMode::Native),
            "virtual" => Some(LocationOriginMode::Virtual),
            _ => None,
        },
        _ => None,
    };
    if let Some(mode) = mode {
        rule.location_origin = Some(mode);
    }
}

fn set_eval_mode(slot: &mut Option<EvalShimMode>, child: &KdlNode) {
    let mode = match child.args.first() {
        Some(KdlValue::Str(s)) => EvalShimMode::parse(s),
        _ => None,
    };
    if let Some(mode) = mode {
        *slot = Some(mode);
    }
}

fn apply_eval_shim(rule: &mut SiteRule, child: &KdlNode) {
    set_eval_mode(&mut rule.eval_shim, child);
}

fn apply_eval_shim_renamer(rule: &mut SiteRule, child: &KdlNode) {
    set_eval_mode(&mut rule.eval_shim_renamer, child);
}

fn apply_eval_shim_proxy(rule: &mut SiteRule, child: &KdlNode) {
    set_eval_mode(&mut rule.eval_shim_proxy, child);
}

fn apply_eval_rewrite(rule: &mut SiteRule, child: &KdlNode) {
    set_eval_mode(&mut rule.eval_rewrite, child);
}

fn apply_js_literal_unescape(rule: &mut SiteRule, child: &KdlNode) {
    set_eval_mode(&mut rule.literal_unescape, child);
}

fn apply_js_literal_split(rule: &mut SiteRule, child: &KdlNode) {
    set_eval_mode(&mut rule.literal_split, child);
}

pub fn rules_from_nodes(nodes: &[KdlNode]) -> SiteRules {
    let mut rules = SiteRules::new();
    for node in nodes {
        if node.name != "site" {
            continue;
        }
        let host = match node.args.first() {
            Some(KdlValue::Str(h)) if !h.is_empty() => h,
            _ => continue,
        };
        let key = host.to_lowercase();
        if !is_bare_hostname(&key) {
            continue;
        }
        let mut rule = SiteRule::default();
        for child in &node.children {
            let strs: Vec<String> = child
                .args
                .iter()
                .filter_map(|a| match a {
                    KdlValue::Str(s) => Some(s.clone()),
                    _ => None,
                })
                .collect();
            match child.name.as_str() {
                "location-rewrite" => apply_location_rewrite(&mut rule, child),
                "location-origin" => apply_location_origin(&mut rule, child),
                "eval-shim" => apply_eval_shim(&mut rule, child),
                "eval-shim-renamer" => apply_eval_shim_renamer(&mut rule, child),
                "eval-shim-proxy" => apply_eval_shim_proxy(&mut rule, child),
                "eval-rewrite" => apply_eval_rewrite(&mut rule, child),
                "js-literal-unescape" => apply_js_literal_unescape(&mut rule, child),
                "js-literal-split" => apply_js_literal_split(&mut rule, child),
                "inject" => rule.inject = Some(strs),
                "block" => rule.block = Some(strs),
                "plugins" => rule.plugins = Some(strs),
                "fingerprint" => {
                    let v = kdl_node_value(child);
                    if v != KdlData::Null {
                        rule.fingerprint = Some(v);
                    }
                }
                _ => {}
            }
        }
        rules.insert(key, rule);
    }
    rules
}
