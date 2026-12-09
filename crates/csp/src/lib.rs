pub mod gate;
pub mod plan;
pub mod source;
pub mod translate;
pub mod url;

pub const MAX_POLICY_BYTES: usize = 8192;
pub const MAX_DIRECTIVES: usize = 64;
pub const MAX_SOURCES: usize = 64;

pub use gate::{dest_directive, gate_decision, GateDecision};
pub use plan::{engine_marker, plan_engine, source_matches, EnginePlan};
pub use source::{parse_source_list, parse_token, SourceExpression, TokenVerdict};
pub use translate::{plan_headers, plan_translation, TranslationDecision, UnsupportedReason};
pub use url::Url;
