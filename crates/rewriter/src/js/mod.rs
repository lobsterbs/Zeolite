//! JS rewriting entry points.

pub mod antiframe;
pub mod globals;
pub mod literals;
pub mod meta;

pub use antiframe::{antiframe, antiframe_computed, antiframe_frame};
pub use globals::rewrite_globals;
pub use literals::{
    has_origin_pinning_regex, rewrite_inline, rewrite_script, rewrite_script_bases,
    rewrite_script_forced, rewrite_script_forced_bases, rewrite_script_unescaped,
    rewrite_script_unescaped_bases,
};
pub use meta::rewrite_import_meta_url;
