pub mod kdl;
pub mod redact;
pub mod rules;

pub const MAX_SOURCE_BYTES: usize = 1024 * 1024;
pub const MAX_NODES: usize = 4096;
pub const MAX_DEPTH: usize = 64;

pub use kdl::{parse_kdl, KdlNode, KdlValue, ParseError};
pub use redact::redact_secrets;
pub use rules::{
    parse_rules, rules_from_nodes, EvalShimMode, HostEntry, KdlData, LocationMode,
    LocationOriginMode, LocationPolicy, ModifyEntry, RewriteEntry, RulesData, SiteRule, SiteRules,
};
