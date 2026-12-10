//! #235/#236: virtual-location renames for pathname-routed SPAs.
//!
//! SvelteKit-class client routers match their route tables against
//! location.pathname, which the engine has replaced with the opaque
//! Working-sites entry). window.location is
//! (the same engine-class approach Scramjet takes) and renames
//! location READS to the bootstrap's virtual location global
//! (#236, app/src/bootstrap/vloc.ts):
//!
//! - bare 'location' in read position, scope-resolved (a shadowed
//!   local is never renamed) -> __zl
//! - <window|self|globalThis|document|top|parent>.location reads
//!   (window['location']) renames too (#331), and so do
//!   constant-foldable keys (window['loc'+'ation'], #715): the
//!   key with any runtime value (window[x]) is unknowable at
//!   rewrite time and stays native
//!   ((0,l.A)().location, #744 poki) - re-targets the bootstrap's
//!   Object.prototype dispatch key (Symbol.for("__zlLocation"));
//!   locmap.ts resolves it at runtime: this realm's window/document
//!   rewrites the literal antiframe scanner cannot see. A comparison
//!   An alias cross-frame navigation write (e.top.location = s, the
//!   exactly like the literal top.location forms. Frame and sentinel
//!   never folds (scope-resolved symbol check), and only comparisons
//!   comparisons stay native.
//! - document.URL / document.documentURI reads (receiver
//!   'document' only; window.URL is the URL constructor) ->
//!   __zl.href (#238): SvelteKit's start() compares document.URL
//!   with location.href and self-assigns on mismatch (kit PR
//!   11179); against the opaque route the compare never passes
//!   and the self-assign reload-storms the document.
//!
//! Deliberate v1 limits (kept honest in README Working sites):
//!   the proxy cannot receive them and the navguard's navigate
//!   seam already owns that navigation class. #791 carve-out: an
//!   alias CROSS-FRAME write (e.top.location = s) sinks like
//!   antiframe's literal forms - page code must never navigate
//!   the UI shell.
//! - bare top/parent stay native: frame-buster comparisons must
//!   keep native window identity. (#791: the ALIAS member forms
//!   antiframe text pass.)
//!   scope, so the runtime window.Function shadow owns them.
//!   arm, #726/#708): eval(a, ...rest) -> eval(__zlRG(a), ...rest).
//!   fail-closed __zlRG renames the program at runtime.
//!   would change the key. Destructuring FROM the receiver
//!   unrenamed body (never broken JS) and is counted for
//!   diagnostics.
use std::collections::HashSet;
use std::sync::atomic::{AtomicU32, Ordering};

use oxc_allocator::Allocator;
use oxc_ast::ast::{
    Argument, BindingPattern, CallExpression, Expression, IdentifierReference,
    SimpleAssignmentTarget, UnaryExpression,
};
use oxc_ast::ast_kind::AstKind;
use oxc_ast_visit::{walk, Visit};
use oxc_parser::Parser;
use oxc_semantic::{ReferenceFlags, Semantic, SemanticBuilder, SymbolId};
use oxc_span::{GetSpan, SourceType, Span};

/// The bootstrap's virtual location global (#236). Short on
/// purpose: renamed minified bundles carry one occurrence per read.
pub const VLOC: &str = "__zl";

/// #708/#714: the bootstrap's frame-ancestor stand-in for the
/// adopted /_/bscframe sentinel realm (evalshim.ts defines it).
/// frame lie must not return).
pub const ANC: &str = "__zlAnc";

/// #726/#708: the page-side fail-closed eval-program renamer the
/// eval-rewrite arm wraps direct eval call sites with (ScramJet
/// wrap parity). The bootstrap publishes the identity stub
/// synchronously, then the evalrw warmup swaps in the wasm
/// renamer; non-string input and a not-yet-ready renamer both
/// pass the program through unchanged.
pub const RG: &str = "__zlRG";

/// shape as the renamer's repl table).
const RG_OPEN: &str = "__zlRG(";

/// document.URL/documentURI reads rename to the virtual href,
/// not the virtual location object: they are string reflections
/// of the page URL (#238).
const DOC_URL: &str = "__zl.href";
/// #532: document.baseURI renames read the virtual base view.
const DOC_BASE: &str = "__zl.baseURI";
/// #714: document.domain renames read the virtual hostname; a bare
/// answer with the destination's hostname).
const DOC_DOMAIN: &str = "__zl.hostname";
/// #714: window/self/globalThis.origin renames read the virtual
/// origin; the global's own origin property reports the engine.
const VLOC_ORIGIN: &str = "__zl.origin";
/// #726 residual wave (ScramJet wrap parity): the bootstrap's
/// Object.prototype dispatch key for ALIAS-receiver location reads
/// (app/src/bootstrap/locmap.ts, lockstep with this constant). An
/// location semantics.
/// on Object.prototype is a first-order tamper signal (any generic
/// `"key" in Object.prototype` check finds it; BotGuard answers
/// with a realm-integrity refusal). A Symbol.for key is invisible
/// to `in`/`hasOwnProperty` with the string spelling, and the
/// reflection wrappers already filter it from the symbol
/// enumerations.
const ZLPL_BRACKET: &str = "[Symbol.for(\"__zlLocation\")]";
/// The computed form: a folded location key ('loc'+'ation') replaces
/// the whole key expression with the literal.
const ZLPL_KEY: &str = "Symbol.for(\"__zlLocation\")";
/// #843 gsign: opens the bootstrap helper call that wraps an
/// ancestor-rooted location object read (top.location,
/// x.parent.location). The native cross-origin Location answers the
/// object read but throws on every property read, and the sign-in
/// evidence collector records that failure; the helper
/// (app/src/bootstrap/vloc.ts applyAncLoc) answers reads from the
/// realm's own virtual view and forwards navigation to the real
/// ancestor.
const ANC_LOC_OPEN: &str = "__zlAncLoc(";

/// #791: the antiframe navigation sink (antiframe.rs owns the
/// property's contract): a cross-frame navigation write through a
/// window alias sinks here exactly like the literal top.location
/// forms the text pass sinks.
const ANTFRAME_SINK: &str = "self.zl_antiframe";

/// the cross-frame write sink.
const WINDOW_CLASS: [&str; 3] = ["window", "self", "globalThis"];

/// #791: the window-identity names a frame-buster compares: bare
/// references (both sides of the guard) and member properties
/// member spelling that occurs.
const WINDOW_IDENTS: [&str; 5] = ["window", "self", "globalThis", "top", "parent"];

/// Receivers whose .location read is the page location.
const RECEIVERS: [&str; 6] = ["window", "self", "globalThis", "document", "top", "parent"];

/// stay above it or window.location.origin stays native and Duck's
/// 2026-11-22 against the dist wasm (dense location-read bodies), an
/// literal and antiframe passes; import.meta and location AST passes
/// parse-failure already does.
pub const MAX_BYTES: usize = 4 * 1024 * 1024;

static PARSED: AtomicU32 = AtomicU32::new(0);
static FAILED: AtomicU32 = AtomicU32::new(0);
static RENAMED: AtomicU32 = AtomicU32::new(0);

/// Cumulative counters ("parsed,failed,renamed") for the SW's diag
/// seam (wasm.rs globalsStats). Monotonic for the SW lifetime.
pub fn stats_string() -> String {
    format!(
        "{},{},{}",
        PARSED.load(Ordering::Relaxed),
        FAILED.load(Ordering::Relaxed),
        RENAMED.load(Ordering::Relaxed)
    )
}

/// global. Parse failures and oversized bodies return the input
/// runtime paths still own the residual class.
pub fn rewrite_globals(js: &str) -> String {
    rewrite_with_reason(js, MAX_BYTES).0
}

/// adopted /_/bscframe document) must route top.location and
/// parent.location OBJECT reads through the __zlAncLoc bootstrap
/// helper (#843: the native cross-origin Location answers the object
/// read but throws on every property read, which the sign-in evidence
/// collector records; the helper answers reads from the realm's own
/// virtual view and forwards navigation to the real ancestor):
/// renaming them to __zl conflates the
/// frame's own location with its embedder's, and a frame-detection
/// check ("top.location === location") that a real browser answers
/// first-order tamper signal. The frame's own reads (bare location,
/// window/self/globalThis/document.location, document.URL/URI/
/// own location, so the classic rename stays correct there.
pub fn rewrite_globals_frame(js: &str) -> String {
    rewrite_with_reason_frame(js, MAX_BYTES, true, false).0
}

/// #708/#714: the sentinel-realm variant. The adopted /_/bscframe
/// realm is policy-denied no-referrer territory where the real
/// top window is CROSS-ORIGIN (the split shell/content deployment):
/// a native top.location read THROWS SecurityError, which ScramJet's
/// accepted single-origin realm never produces. window.top/parent are
/// [LegacyUnforgeable] own accessors - no bootstrap defineProperty can
/// top/parent identifier reads and window/self/globalThis.top/parent
/// member reads rename to the bootstrap's __zlAnc stand-in (ANC),
/// whose location reports the realm's virtual origin (__zlVO) over
/// the native parent path. Frame-mode rules otherwise apply (the
/// realm's OWN location renames to VLOC; top.location === location
/// Writes, deletes and update targets keep their native receivers;
/// shadowed locals never rename.
pub fn rewrite_globals_sentinel(js: &str) -> String {
    rewrite_with_reason_frame(js, MAX_BYTES, true, true).0
}

/// #726/#708 (ScramJet wrap parity): wrap bare direct eval call
/// sites, eval(a, ...rest) -> eval(RG(a), ...rest). The callee must
/// site's local scope (the botguard VM evals generated programs
/// argument is wrapped; the rest pass through untouched (native
/// eval ignores them). Skipped forms, each fail-closed to native:
/// member callees (window.eval), sequence callees ((0, eval)),
/// optional calls (eval?.()), shadowed eval bindings, zero-arg
/// program's arity). Parse failures and oversized bodies return
/// the input unchanged.
pub fn rewrite_eval_calls(js: &str) -> String {
    if js.len() > MAX_BYTES || !js.contains("eval") {
        return js.to_string();
    }
    let allocator = Allocator::default();
    let Some(program) = parse_program(&allocator, js) else {
        return js.to_string();
    };
    let semantic = SemanticBuilder::new().build(&program).semantic;
    let mut edits: Vec<(usize, usize, &'static str)> = Vec::new();
    let mut walker = EvalWalker {
        semantic: &semantic,
        edits: &mut edits,
    };
    walker.visit_program(&program);
    if edits.is_empty() {
        return js.to_string();
    }
    // Nested sites (eval(eval(x))) collect outer-first; the splice
    // needs source order, and each site's open insertion precedes
    // its close by construction.
    edits.sort_by_key(|&(s, e, _)| (s, e));
    let mut out = String::with_capacity(js.len() + edits.len() * (RG.len() + 3));
    let mut pos = 0usize;
    for (start, end, repl) in &edits {
        out.push_str(&js[pos..*start]);
        out.push_str(repl);
        pos = *end;
    }
    out.push_str(&js[pos..]);
    out
}

/// The eval call-site collector: two zero-width insertions per site
/// the wrap into the original body.
struct EvalWalker<'a> {
    semantic: &'a Semantic<'a>,
    edits: &'a mut Vec<(usize, usize, &'static str)>,
}

impl<'a> Visit<'a> for EvalWalker<'a> {
    fn visit_call_expression(&mut self, it: &CallExpression<'a>) {
        if let Expression::Identifier(id) = &it.callee {
            // The scope-resolved check (the same one the location
            // renamer uses): a shadowed eval binding is not the
            // global and stays native.
            if id.name == "eval"
                && !it.optional
                && !it.arguments.is_empty()
                && id.reference_id.get().is_some_and(|rid| {
                    self.semantic
                        .scoping()
                        .get_reference(rid)
                        .symbol_id()
                        .is_none()
                })
            {
                let first = &it.arguments[0];
                if let Argument::SpreadElement(_) = first {
                    // A spread first argument: wrapping it would
                    // change the program's arity; stay native.
                } else if matches!(first, Argument::CallExpression(c)
                    if matches!(&c.callee, Expression::Identifier(f) if f.name == RG))
                {
                    // Already wrapped: the cache-hit path re-runs this pass

                    // or every hit stacks another __zlRG layer.
                } else {
                    let span = first.span();
                    let (s, e) = (span.start as usize, span.end as usize);
                    self.edits.push((s, s, RG_OPEN));
                    self.edits.push((e, e, ")"));
                }
            }
        }
        walk::walk_call_expression(self, it);
    }
}

/// Location renames plus the eval wrap (#726) from ONE parse and ONE
/// semantic build; byte-identical to rewrite_with_reason_frame followed
/// by rewrite_eval_calls (the pair the eval-armed site used to run,
/// each with its own parse). Both walkers see the original program, so
/// their edits share one coordinate space and splice together; an eval
/// pair inside text a rename replaces is dropped (the old second pass
/// never saw that text). Sizes the old pair handled specially fall back
/// to the old pair.
pub(crate) fn rewrite_with_eval(
    js: &str,
    cap: usize,
    frame: bool,
    sentinel: bool,
) -> (String, &'static str) {
    if js.len() > MAX_BYTES || !js.contains("eval") {
        let (out, reason) = rewrite_with_reason_frame(js, cap, frame, sentinel);
        return (rewrite_eval_calls(&out), reason);
    }
    let skip = location_precheck(js, cap, frame, sentinel);
    let allocator = Allocator::default();
    let Some(program) = parse_program(&allocator, js) else {
        if skip.is_none() {
            FAILED.fetch_add(1, Ordering::Relaxed);
        }
        return (js.to_string(), skip.unwrap_or("parse-failure"));
    };
    let semantic = SemanticBuilder::new().build(&program).semantic;
    let loc = if skip.is_none() && has_trigger(&program, frame, sentinel) {
        walk_location(&program, &semantic, frame, sentinel)
    } else {
        Vec::new()
    };
    let reason = match skip {
        Some(r) => r,
        None if loc.is_empty() => "no-reads",
        None => {
            PARSED.fetch_add(1, Ordering::Relaxed);
            RENAMED.fetch_add(loc.len() as u32, Ordering::Relaxed);
            "rewritten"
        }
    };
    let loc_len = (js.len() + loc.iter().map(|&(_, _, r)| r.len()).sum::<usize>())
        .saturating_sub(loc.iter().map(|&(s, e, _)| e - s).sum::<usize>());
    let mut ev: Vec<(usize, usize, &'static str)> = Vec::new();
    EvalWalker {
        semantic: &semantic,
        edits: &mut ev,
    }
    .visit_program(&program);
    // sites are pushed as (open, close) pairs; keep a pair only when
    // neither end falls inside a replaced range
    let inside = |p: usize| loc.iter().any(|&(s, e, _)| s < p && p < e);
    // rank breaks position ties the way the old second pass saw them: its
    // wrap sat outside whatever the renames emitted at the same offset
    let mut edits: Vec<(usize, u8, usize, &'static str)> =
        loc.iter().map(|&(s, e, r)| (s, 1, e, r)).collect();
    if loc_len <= MAX_BYTES {
        for pair in ev.chunks(2) {
            if !pair.iter().any(|&(p, _, _)| inside(p)) {
                edits.push((pair[0].0, 0, pair[0].1, pair[0].2));
                edits.push((pair[1].0, 2, pair[1].1, pair[1].2));
            }
        }
    }
    edits.sort_by_key(|&(s, rank, _, _)| (s, rank));
    let mut out = String::with_capacity(loc_len + ev.len() * (RG.len() + 3));
    let mut pos = 0usize;
    for &(start, _, end, repl) in &edits {
        out.push_str(&js[pos..start]);
        out.push_str(repl);
        pos = end;
    }
    out.push_str(&js[pos..]);
    (out, reason)
}

pub fn rewrite_with_reason(js: &str, cap: usize) -> (String, &'static str) {
    rewrite_with_reason_frame(js, cap, false, false)
}

pub(crate) fn rewrite_with_reason_frame(
    js: &str,
    cap: usize,
    frame: bool,
    sentinel: bool,
) -> (String, &'static str) {
    if let Some(reason) = location_precheck(js, cap, frame, sentinel) {
        return (js.to_string(), reason);
    }
    let Some(edits) = collect(js, frame, sentinel) else {
        FAILED.fetch_add(1, Ordering::Relaxed);
        return (js.to_string(), "parse-failure");
    };
    if edits.is_empty() {
        return (js.to_string(), "no-reads");
    }
    PARSED.fetch_add(1, Ordering::Relaxed);
    RENAMED.fetch_add(edits.len() as u32, Ordering::Relaxed);
    let mut out = String::with_capacity(js.len() + edits.len() * (VLOC.len() + 5));
    let mut pos = 0usize;
    for (start, end, repl) in &edits {
        out.push_str(&js[pos..*start]);
        out.push_str(repl);
        pos = *end;
    }
    out.push_str(&js[pos..]);
    (out, "rewritten")
}

/// The cheap gates in front of the location pass: Some(reason) means
/// the body is served untouched without a parse.
fn location_precheck(js: &str, cap: usize, frame: bool, sentinel: bool) -> Option<&'static str> {
    // (document.URL) and the #331 bracket form (document["URL"]);

    // origin/domain tokens (not just ".origin") catch the #331 bracket
    // forms with a literal key (window['origin'], self['domain']);

    // path, the same documented residual as a fully-split
    // location-only body.
    if js.len() > cap.min(MAX_BYTES) {
        return Some("size-cap");
    }
    if !(js.contains("location")
        || js.contains("documentURI")
        || js.contains("baseURI")
        || js.contains("origin")
        || js.contains("domain")
        || (js.contains("document") && js.contains("URL"))
        // sentinel mode: bare ancestor reads rename without any
        // location token in the body (top === self, window.parent).


        // path: there the bare reads stay native).
        || ((!frame || sentinel) && (js.contains("top") || js.contains("parent"))))
    {
        return Some("no-candidate");
    }
    None
}

/// Module parse first, script parse when that fails (with statements);
/// None when neither parses cleanly.
fn parse_program<'a>(allocator: &'a Allocator, js: &'a str) -> Option<oxc_ast::ast::Program<'a>> {
    let ret = Parser::new(allocator, js, SourceType::default().with_module(true)).parse();
    if ret.diagnostics.is_empty() {
        return Some(ret.program);
    }
    let script = Parser::new(allocator, js, SourceType::default()).parse();
    script.diagnostics.is_empty().then_some(script.program)
}

fn collect(js: &str, frame: bool, sentinel: bool) -> Option<Vec<(usize, usize, &'static str)>> {
    let allocator = Allocator::default();
    let program = parse_program(&allocator, js)?;
    // Most parseable bundles hold nothing to rename (corpus: 55% of
    // bytes). Every edit arm below keys on a syntactic trigger first and
    // only then consults scopes, so a body with no trigger skips the
    // semantic build and both walks (the build costs about as much as
    // the parse itself).
    // shortcut: a bare top/parent reference (often a local) still forces the build in page mode, scope-free analysis cannot tell it from the global; upgrade by tracking declarations if page-mode profiles justify it.
    if !has_trigger(&program, frame, sentinel) {
        return Some(Vec::new());
    }
    let built = SemanticBuilder::new().build(&program);
    Some(walk_location(&program, &built.semantic, frame, sentinel))
}

/// The location Walker over an already built program and semantic, so
/// the eval pass can share both (rewrite_with_eval).
fn walk_location(
    program: &oxc_ast::ast::Program,
    semantic: &Semantic,
    frame: bool,
    sentinel: bool,
) -> Vec<(usize, usize, &'static str)> {
    // the same time.
    let mut aliases: HashSet<SymbolId> = HashSet::new();
    let mut ac = AliasCollector {
        sem: semantic,
        aliases: &mut aliases,
    };
    ac.visit_program(program);
    let mut w = Walker {
        sem: semantic,
        frame,
        sentinel,
        aliases,
        native_targets: HashSet::new(),
        shorthand: HashSet::new(),
        edits: Vec::new(),
    };
    w.visit_program(program);
    w.edits.sort_by_key(|(s, _, _)| *s);
    w.edits
}

/// Scope-free superset of every node the Walker can edit: one arm per
/// Walker arm, with the scope and native-target checks left out (they
/// only ever suppress an edit). Keep in step with Walker::enter_node:
/// a new arm needs its trigger here, and the corpus differential in
/// tests (`gate_is_a_superset_of_the_walker`) is the net.
struct TriggerScan {
    frame: bool,
    sentinel: bool,
    hit: bool,
}

/// Mirrors the Walker's outer shape for a member read: the property
/// name and the receiver's identifier name decide whether an arm can
/// fire at all (scope checks come later). `location` fires for any
/// receiver (the bracket rewrite), the rest need a named receiver.
fn member_trigger(prop: &str, obj: &Expression, frame: bool, sentinel: bool) -> bool {
    if prop == "location" {
        return true;
    }
    let Expression::Identifier(id) = obj else {
        return false;
    };
    let o = id.name.as_str();
    match prop {
        "URL" | "documentURI" | "baseURI" => o == "document",
        "origin" => WINDOW_CLASS.contains(&o),
        "domain" => WINDOW_CLASS.contains(&o) || o == "document",
        "top" | "parent" => (sentinel || !frame) && WINDOW_CLASS.contains(&o),
        _ => false,
    }
}

fn syn_framing_side(e: &Expression) -> bool {
    match e {
        Expression::Identifier(id) => WINDOW_IDENTS.contains(&id.name.as_str()),
        Expression::StaticMemberExpression(m) => {
            WINDOW_IDENTS.contains(&m.property.name.as_str())
                && matches!(&m.object, Expression::Identifier(_))
        }
        Expression::ParenthesizedExpression(p) => syn_framing_side(&p.expression),
        _ => false,
    }
}

impl<'a> Visit<'a> for TriggerScan {
    fn enter_node(&mut self, kind: AstKind<'a>) {
        if self.hit {
            return;
        }
        self.hit = match kind {
            AstKind::IdentifierReference(id) => {
                let n = id.name.as_str();
                n == "location" || (matches!(n, "top" | "parent") && (self.sentinel || !self.frame))
            }
            AstKind::StaticMemberExpression(m) => member_trigger(
                m.property.name.as_str(),
                &m.object,
                self.frame,
                self.sentinel,
            ),
            AstKind::ComputedMemberExpression(m) => fold_computed_key(&m.expression)
                .is_some_and(|k| member_trigger(&k, &m.object, self.frame, self.sentinel)),
            AstKind::BinaryExpression(b) => {
                !self.frame
                    && matches!(b.operator.as_str(), "==" | "===" | "!=" | "!==")
                    && syn_framing_side(&b.left)
                    && syn_framing_side(&b.right)
            }
            _ => false,
        };
    }
}

fn has_trigger(program: &oxc_ast::ast::Program, frame: bool, sentinel: bool) -> bool {
    let mut t = TriggerScan {
        frame,
        sentinel,
        hit: false,
    };
    t.visit_program(program);
    t.hit
}

impl Walker<'_, '_> {
    fn receiver_renames(&self, name: &str) -> bool {
        !self.frame || !matches!(name, "top" | "parent")
    }

    /// #714: a write/delete/update target span may WRAP the
    /// identifier being renamed (top.location = x writes through the
    /// member `top.location`, whose native-target span contains the
    /// bare `top`). The exact-span set misses that; containment does
    /// not, and the sets are tiny.
    fn native_span_contains(&self, s: Span) -> bool {
        self.native_targets
            .iter()
            .any(|t| t.start <= s.start && s.end <= t.end)
    }

    /// it (member/comparison edits are pushed before their inner
    /// identifier is visited, so containment is decidable at visit
    /// time).
    fn edit_covered(&self, s: Span) -> bool {
        self.edits
            .iter()
            .any(|(a, b, _)| *a <= s.start as usize && s.end as usize <= *b)
    }

    /// #791: the write/delete/update target span that contains (or
    /// replaces the whole target (`e.top.location.href = s` sinks the
    /// .href member span, exactly like antiframe's emission).
    fn native_target_covering(&self, s: Span) -> Option<Span> {
        self.native_targets
            .iter()
            .copied()
            .find(|t| t.start <= s.start && s.end <= t.end)
    }

    fn unshadowed_global(&self, id: &IdentifierReference<'_>) -> bool {
        id.reference_id
            .get()
            .is_some_and(|rid| self.sem.scoping().get_reference(rid).symbol_id().is_none())
    }

    /// #791: a reference that resolves to a collected window-alias
    /// different symbol and never matches.
    fn is_window_alias(&self, id: &IdentifierReference<'_>) -> bool {
        id.reference_id.get().is_some_and(|rid| {
            self.sem
                .scoping()
                .get_reference(rid)
                .symbol_id()
                .is_some_and(|sid| self.aliases.contains(&sid))
        })
    }

    /// window-class global (globalThis.self - the antiframe text pass
    /// covers window.* spellings only).
    fn framing_side(&self, e: &Expression) -> bool {
        match e {
            Expression::Identifier(id) => {
                WINDOW_IDENTS.contains(&id.name.as_str()) && self.unshadowed_global(id)
            }
            Expression::StaticMemberExpression(m) => {
                WINDOW_IDENTS.contains(&m.property.name.as_str())
                    && !m.optional
                    && match &m.object {
                        Expression::Identifier(id) => {
                            (WINDOW_CLASS.contains(&id.name.as_str()) && self.unshadowed_global(id))
                                || self.is_window_alias(id)
                        }
                        _ => false,
                    }
            }
            Expression::ParenthesizedExpression(p) => self.framing_side(&p.expression),
            _ => false,
        }
    }

    /// #791: the object of a cross-frame location member: <alias>.top
    /// or <alias>.parent (window.top / self.top / globalThis.top too -
    /// the antiframe text pass already sank those literal spellings,
    /// this arm covers what survives it).
    fn cross_frame_alias_root(&self, e: &Expression) -> bool {
        match e {
            Expression::StaticMemberExpression(m) => {
                matches!(m.property.name.as_str(), "top" | "parent")
                    && !m.optional
                    && match &m.object {
                        Expression::Identifier(id) => {
                            (WINDOW_CLASS.contains(&id.name.as_str()) && self.unshadowed_global(id))
                                || self.is_window_alias(id)
                        }
                        _ => false,
                    }
            }
            _ => false,
        }
    }

    /// #714 gsign: a .top/.parent-rooted receiver resolves to an
    /// ancestor window, cross-origin in a framed realm: the native
    /// .location read is whitelisted there, the renamed dispatch
    /// key throws SecurityError before locmap can fall back to
    /// native. #843: frame mode routes these reads through the
    /// __zlAncLoc bootstrap helper instead (property reads answered
    /// from the realm's own virtual view, navigation forwarded to
    /// the real ancestor); the bare top/parent receivers route there
    /// too.
    fn ancestor_member_root(&self, e: &Expression) -> bool {
        match e {
            Expression::StaticMemberExpression(m) => {
                matches!(m.property.name.as_str(), "top" | "parent") && !m.optional
            }
            Expression::ComputedMemberExpression(m) => {
                !m.optional
                    && matches!(
                        fold_computed_key(&m.expression).as_deref(),
                        Some("top" | "parent")
                    )
            }
            Expression::ParenthesizedExpression(p) => self.ancestor_member_root(&p.expression),
            _ => false,
        }
    }
}

/// binding (var/let/const e) whose initializer is a bare window-class
/// global reference (unshadowed). Anything else (an object literal, a
/// folds.
struct AliasCollector<'a, 's> {
    sem: &'s Semantic<'a>,
    aliases: &'s mut HashSet<SymbolId>,
}

impl<'a, 's> Visit<'a> for AliasCollector<'a, 's> {
    fn enter_node(&mut self, kind: AstKind<'a>) {
        if let AstKind::VariableDeclarator(d) = kind {
            if let Some(Expression::Identifier(init)) = &d.init {
                if WINDOW_CLASS.contains(&init.name.as_str())
                    && init.reference_id.get().is_some_and(|rid| {
                        self.sem.scoping().get_reference(rid).symbol_id().is_none()
                    })
                {
                    if let BindingPattern::BindingIdentifier(bi) = &d.id {
                        if let Some(sid) = bi.symbol_id.get() {
                            self.aliases.insert(sid);
                        }
                    }
                }
            }
        }
    }
}

struct Walker<'a, 's> {
    sem: &'s Semantic<'a>,
    /// #726 run 17: skip top/parent receiver renames (a frame
    /// realm's top/parent.location is the embedder's location, not
    /// this realm's own view).
    frame: bool,
    /// #708/#714: the sentinel-realm mode - bare top/parent reads
    /// rename to the __zlAnc stand-in (see rewrite_globals_sentinel).
    sentinel: bool,

    /// the AliasCollector walk before the main walk.
    aliases: HashSet<SymbolId>,
    /// Direct assignment/update/delete targets must retain their native receiver.
    native_targets: HashSet<Span>,
    /// Shorthand property values ({ location }): renaming the value
    /// would change the key, so their spans are excluded.
    shorthand: HashSet<Span>,
    edits: Vec<(usize, usize, &'static str)>,
}

impl<'a, 's> Visit<'a> for Walker<'a, 's> {
    fn visit_simple_assignment_target(&mut self, it: &SimpleAssignmentTarget<'a>) {
        self.native_targets.insert(it.span());
        walk::walk_simple_assignment_target(self, it);
    }

    fn visit_unary_expression(&mut self, it: &UnaryExpression<'a>) {
        if it.operator.as_str() == "delete" {
            self.native_targets
                .insert(it.argument.get_inner_expression().span());
        }
        walk::walk_unary_expression(self, it);
    }

    fn enter_node(&mut self, kind: AstKind<'a>) {
        match kind {
            AstKind::ObjectProperty(p) => {
                if p.shorthand {
                    if let Expression::Identifier(id) = &p.value {
                        self.shorthand.insert(id.span);
                    }
                }
            }
            AstKind::IdentifierReference(id) => {
                let anc = self.sentinel && matches!(id.name.as_str(), "top" | "parent");

                let pg =
                    !self.frame && !self.sentinel && matches!(id.name.as_str(), "top" | "parent");
                if (anc || pg || (id.name.as_str() == "location"))
                    && !self.shorthand.contains(&id.span)
                    && !(if anc || pg {
                        self.native_span_contains(id.span)
                    } else {
                        self.native_targets.contains(&id.span)
                    })
                    && !self.edit_covered(id.span)
                {
                    let Some(rid) = id.reference_id.get() else {
                        return;
                    };
                    let reference = self.sem.scoping().get_reference(rid);
                    let flags = reference.flags();
                    if reference.symbol_id().is_none()
                        && flags.contains(ReferenceFlags::Read)
                        && !flags.contains(ReferenceFlags::Write)
                    {
                        let repl: &'static str = if anc {
                            ANC
                        } else if pg {
                            "self"
                        } else {
                            VLOC
                        };
                        self.edits
                            .push((id.span.start as usize, id.span.end as usize, repl));
                    }
                }
            }
            // #791: an alias cross-frame navigation write (e.top.location
            // = s, the MSFT breakout; e.parent.location.href = s) sinks
            // into the antiframe property exactly like the literal forms
            // antiframe.rs sinks: page code must never navigate the UI

            // window alias or bare window-class global (scope-resolved),
            // and the span must sit inside a write/delete/update target;
            // reads keep the dispatch-key re-target in the arm below.
            // Mode-independent: the shell protection is not a frame
            // identity question.
            AstKind::StaticMemberExpression(m)
                if m.property.name.as_str() == "location"
                    && !m.optional
                    && self.cross_frame_alias_root(&m.object)
                    && self.native_span_contains(m.span) =>
            {
                if let Some(t) = self.native_target_covering(m.span) {
                    self.edits
                        .push((t.start as usize, t.end as usize, ANTFRAME_SINK));
                }
            }
            AstKind::StaticMemberExpression(m) if m.property.name.as_str() == "location" => {
                if let Expression::Identifier(obj) = &m.object {
                    if RECEIVERS.contains(&obj.name.as_str())
                        && self.receiver_renames(&obj.name)
                        && obj.reference_id.get().is_some_and(|rid| {
                            self.sem.scoping().get_reference(rid).symbol_id().is_none()
                        })
                        && !self.native_targets.contains(&m.span)
                    {
                        self.edits
                            .push((m.span.start as usize, m.span.end as usize, VLOC));
                    } else if self.frame
                        && !self.sentinel
                        && matches!(obj.name.as_str(), "top" | "parent")
                        && self.unshadowed_global(obj)
                        && !m.optional
                        && !self.native_span_contains(m.span)
                    {
                        // #843: a bare top/parent location OBJECT read
                        // wraps in the bootstrap helper (see
                        // ANC_LOC_OPEN); writes and deletes keep their
                        // native receivers.
                        self.edits.push((
                            obj.span.start as usize,
                            obj.span.start as usize,
                            ANC_LOC_OPEN,
                        ));
                        self.edits
                            .push((obj.span.end as usize, m.span.end as usize, ")"));
                    } else if !RECEIVERS.contains(&obj.name.as_str())
                        && !m.optional
                        && !self.native_targets.contains(&m.span)
                    {
                        self.edits
                            .push((obj.span.end as usize, m.span.end as usize, ZLPL_BRACKET));
                    }
                } else if self.frame
                    && !self.sentinel
                    && !m.optional
                    && self.ancestor_member_root(&m.object)
                    && !self.native_span_contains(m.span)
                {
                    // #843: ancestor-rooted alias location reads route
                    // through the helper instead of staying native
                    // (ANC_LOC_OPEN); the #714 dispatch-key throw class
                    // is avoided by construction (a call, never a symbol
                    // read on the cross-origin window), and writes and
                    // deletes keep their native/sink receivers.
                    let os = m.object.span();
                    self.edits
                        .push((os.start as usize, os.start as usize, ANC_LOC_OPEN));
                    self.edits.push((os.end as usize, m.span.end as usize, ")"));
                } else if !m.optional && !self.native_targets.contains(&m.span) {
                    let oe = m.object.span();
                    self.edits
                        .push((oe.end as usize, m.span.end as usize, ZLPL_BRACKET));
                }
            }
            // #791: alias frame-buster guards fold to the not-framed
            // answer. The MSFT converged-login inline script aliases

            // the literal antiframe scanner cannot see the alias, so
            // the guard answers "framed", the body stays display:none

            // breakout. Both sides must be window identities (bare

            // bare window-class global), so ordinary property
            // comparisons never fold. Frame and sentinel realms keep
            // the honest answer (the frame-mode identity contract).
            AstKind::BinaryExpression(b)
                if !self.frame
                    && matches!(b.operator.as_str(), "==" | "===" | "!=" | "!==")
                    && self.framing_side(&b.left)
                    && self.framing_side(&b.right) =>
            {
                let l = b.left.span();
                let r = b.right.span();
                self.edits.push((l.start as usize, l.end as usize, "self"));
                self.edits.push((r.start as usize, r.end as usize, "self"));
            }
            // #708/#714 sentinel mode: window/self/globalThis.top and
            // .parent member reads rename to the stand-in wholesale
            // (window.top.location -> __zlAnc.location). Writes and
            // deletes keep the native receiver (native_targets); a
            // shadowed receiver local never renames.
            AstKind::StaticMemberExpression(m)
                if self.sentinel
                    && matches!(m.property.name.as_str(), "top" | "parent")
                    && !self.native_targets.contains(&m.span) =>
            {
                if let Expression::Identifier(obj) = &m.object {
                    if matches!(obj.name.as_str(), "window" | "self" | "globalThis")
                        && obj.reference_id.get().is_some_and(|rid| {
                            self.sem.scoping().get_reference(rid).symbol_id().is_none()
                        })
                        && !self.native_span_contains(m.span)
                    {
                        self.edits
                            .push((m.span.start as usize, m.span.end as usize, ANC));
                    }
                }
            }
            // #745: page mode folds the member spellings the
            // antiframe text pass cannot see (self.top, globalThis.top;
            // window.top is already folded there for served bodies, this

            // top-level identity. Same guards as the sentinel arm plus
            // edit_covered: a wider edit (a cross-frame write sink, an
            // outer location member) wins.
            AstKind::StaticMemberExpression(m)
                if !self.frame
                    && !self.sentinel
                    && matches!(m.property.name.as_str(), "top" | "parent")
                    && !m.optional
                    && !self.native_span_contains(m.span)
                    && !self.edit_covered(m.span) =>
            {
                if let Expression::Identifier(obj) = &m.object {
                    if WINDOW_CLASS.contains(&obj.name.as_str())
                        && obj.reference_id.get().is_some_and(|rid| {
                            self.sem.scoping().get_reference(rid).symbol_id().is_none()
                        })
                    {
                        self.edits
                            .push((m.span.start as usize, m.span.end as usize, "self"));
                    }
                }
            }
            // #238: document.URL/documentURI are read-only
            // reflections of the document's URL. SvelteKit's
            // start() compares document.URL with location.href
            // and self-assigns location.href to resync (kit PR
            // 11179, basic-auth drop): against the opaque native
            // route the compare never passes and the self-assign
            // reload-storms the document (the Brave SERP 429
            // wall). Both sides must see the same virtual URL.
            // Only 'document' carries the reflection;
            // window.URL is the URL constructor.
            AstKind::StaticMemberExpression(m)
                if matches!(m.property.name.as_str(), "URL" | "documentURI")
                    && !self.native_targets.contains(&m.span) =>
            {
                if let Expression::Identifier(obj) = &m.object {
                    if obj.name.as_str() == "document"
                        && obj.reference_id.get().is_some_and(|rid| {
                            self.sem.scoping().get_reference(rid).symbol_id().is_none()
                        })
                    {
                        self.edits
                            .push((m.span.start as usize, m.span.end as usize, DOC_URL));
                    }
                }
            }
            // #532: document.baseURI is the frozen base URL
            // reflection (HTML standard, first <base href> with a
            // non-empty href wins). Same read-only rename class as
            // document.URL: writes, deletes and update targets stay
            // native via native_targets, and a shadowed local
            // document binding never renames.
            AstKind::StaticMemberExpression(m)
                if m.property.name.as_str() == "baseURI"
                    && !self.native_targets.contains(&m.span) =>
            {
                if let Expression::Identifier(obj) = &m.object {
                    if obj.name.as_str() == "document"
                        && obj.reference_id.get().is_some_and(|rid| {
                            self.sem.scoping().get_reference(rid).symbol_id().is_none()
                        })
                    {
                        self.edits
                            .push((m.span.start as usize, m.span.end as usize, DOC_BASE));
                    }
                }
            }
            // #714: document.domain reports the document's own
            // hostname. Through the engine that is the engine's host,
            // not the destination's; BotGuard reads it as a realm
            // integrity signal. Same read-only rename class as
            // document.URL: the virtual hostname (fail-closed to
            AstKind::StaticMemberExpression(m)
                if m.property.name.as_str() == "domain"
                    && !self.native_targets.contains(&m.span) =>
            {
                if let Expression::Identifier(obj) = &m.object {
                    if obj.name.as_str() == "document"
                        && obj.reference_id.get().is_some_and(|rid| {
                            self.sem.scoping().get_reference(rid).symbol_id().is_none()
                        })
                    {
                        self.edits
                            .push((m.span.start as usize, m.span.end as usize, DOC_DOMAIN));
                    }
                }
            }
            // #714: window/self/globalThis.origin is the global
            // object's own origin, distinct from location.origin but

            // reports the ENGINE's origin; BotGuard reads it as a
            // realm-integrity signal alongside document.domain.
            // Renames to the virtual origin member (fail-closed to
            AstKind::StaticMemberExpression(m)
                if m.property.name.as_str() == "origin"
                    && !self.native_targets.contains(&m.span) =>
            {
                if let Expression::Identifier(obj) = &m.object {
                    if matches!(obj.name.as_str(), "window" | "self" | "globalThis")
                        && obj.reference_id.get().is_some_and(|rid| {
                            self.sem.scoping().get_reference(rid).symbol_id().is_none()
                        })
                    {
                        self.edits
                            .push((m.span.start as usize, m.span.end as usize, VLOC_ORIGIN));
                    }
                }
            }
            // #331: a computed property read with a STRING LITERAL
            // key carries the same meaning as the static form;
            // minified and obfuscated bundles reach for brackets.
            // #715: a key built entirely from string literals folds
            // to the same read ('loc'+'ation', (`location`), a
            // parenthesized literal), so it renames too. A computed
            // key with any runtime value (window[x]) is unknowable
            // at rewrite time and stays native. AST target spans
            // exclude writes and deletes while retaining reads
            // nested inside computed targets.
            AstKind::ComputedMemberExpression(m) => {
                if let Some(key) = fold_computed_key(&m.expression) {
                    match key.as_str() {
                        "location" => {
                            if let Expression::Identifier(obj) = &m.object {
                                if RECEIVERS.contains(&obj.name.as_str())
                                    && self.receiver_renames(&obj.name)
                                    && obj.reference_id.get().is_some_and(|rid| {
                                        self.sem.scoping().get_reference(rid).symbol_id().is_none()
                                    })
                                    && !self.native_targets.contains(&m.span)
                                {
                                    self.edits.push((
                                        m.span.start as usize,
                                        m.span.end as usize,
                                        VLOC,
                                    ));
                                } else if self.frame
                                    && !self.sentinel
                                    && matches!(obj.name.as_str(), "top" | "parent")
                                    && self.unshadowed_global(obj)
                                    && !m.optional
                                    && !self.native_span_contains(m.span)
                                {
                                    // #843: bare top/parent computed
                                    // location reads wrap in the helper
                                    // (ANC_LOC_OPEN), bracket parity with
                                    // the static arm.
                                    self.edits.push((
                                        obj.span.start as usize,
                                        obj.span.start as usize,
                                        ANC_LOC_OPEN,
                                    ));
                                    self.edits.push((
                                        obj.span.end as usize,
                                        m.span.end as usize,
                                        ")",
                                    ));
                                } else if !RECEIVERS.contains(&obj.name.as_str())
                                    && !m.optional
                                    && !self.native_targets.contains(&m.span)
                                {
                                    self.edits.push((
                                        m.expression.span().start as usize,
                                        m.expression.span().end as usize,
                                        ZLPL_KEY,
                                    ));
                                }
                            } else if self.frame
                                && !self.sentinel
                                && !m.optional
                                && self.ancestor_member_root(&m.object)
                                && !self.native_span_contains(m.span)
                            {
                                // #843: ancestor-rooted computed location
                                // reads wrap in the helper (ANC_LOC_OPEN).
                                let os = m.object.span();
                                self.edits.push((
                                    os.start as usize,
                                    os.start as usize,
                                    ANC_LOC_OPEN,
                                ));
                                self.edits.push((os.end as usize, m.span.end as usize, ")"));
                            } else if !m.optional && !self.native_targets.contains(&m.span) {
                                self.edits.push((
                                    m.expression.span().start as usize,
                                    m.expression.span().end as usize,
                                    ZLPL_KEY,
                                ));
                            }
                        }
                        "URL" | "documentURI" => {
                            if let Expression::Identifier(obj) = &m.object {
                                if obj.name.as_str() == "document"
                                    && obj.reference_id.get().is_some_and(|rid| {
                                        self.sem.scoping().get_reference(rid).symbol_id().is_none()
                                    })
                                    && !self.native_targets.contains(&m.span)
                                {
                                    self.edits.push((
                                        m.span.start as usize,
                                        m.span.end as usize,
                                        DOC_URL,
                                    ));
                                }
                            }
                        }
                        "baseURI" => {
                            if let Expression::Identifier(obj) = &m.object {
                                if obj.name.as_str() == "document"
                                    && obj.reference_id.get().is_some_and(|rid| {
                                        self.sem.scoping().get_reference(rid).symbol_id().is_none()
                                    })
                                    && !self.native_targets.contains(&m.span)
                                {
                                    self.edits.push((
                                        m.span.start as usize,
                                        m.span.end as usize,
                                        DOC_BASE,
                                    ));
                                }
                            }
                        }
                        // bscframe row 4: the bracket form of the
                        // global origin read (window['origin'],
                        // window['ori'+'gin']) renames exactly like
                        // the static VLOC_ORIGIN arm. document has no
                        // own origin member, so only the global
                        // receivers rename.
                        "origin" => {
                            if let Expression::Identifier(obj) = &m.object {
                                if matches!(obj.name.as_str(), "window" | "self" | "globalThis")
                                    && obj.reference_id.get().is_some_and(|rid| {
                                        self.sem.scoping().get_reference(rid).symbol_id().is_none()
                                    })
                                    && !self.native_targets.contains(&m.span)
                                {
                                    self.edits.push((
                                        m.span.start as usize,
                                        m.span.end as usize,
                                        VLOC_ORIGIN,
                                    ));
                                }
                            }
                        }
                        // bscframe row 4: self['domain']/window['domain']
                        // mirror document.domain in a real browser, so
                        // the global receivers read the virtual hostname
                        // too, same as the static DOC_DOMAIN arm.
                        "domain" => {
                            if let Expression::Identifier(obj) = &m.object {
                                if matches!(
                                    obj.name.as_str(),
                                    "window" | "self" | "globalThis" | "document"
                                ) && obj.reference_id.get().is_some_and(|rid| {
                                    self.sem.scoping().get_reference(rid).symbol_id().is_none()
                                }) && !self.native_targets.contains(&m.span)
                                {
                                    self.edits.push((
                                        m.span.start as usize,
                                        m.span.end as usize,
                                        DOC_DOMAIN,
                                    ));
                                }
                            }
                        }
                        // #708/#714 sentinel mode: the bracket form of
                        // the ancestor read (window["top"]) renames
                        // wholesale, same as the static form.
                        "top" | "parent" if self.sentinel => {
                            if let Expression::Identifier(obj) = &m.object {
                                if matches!(obj.name.as_str(), "window" | "self" | "globalThis")
                                    && obj.reference_id.get().is_some_and(|rid| {
                                        self.sem.scoping().get_reference(rid).symbol_id().is_none()
                                    })
                                    && !self.native_targets.contains(&m.span)
                                    && !self.native_span_contains(m.span)
                                {
                                    self.edits.push((
                                        m.span.start as usize,
                                        m.span.end as usize,
                                        ANC,
                                    ));
                                }
                            }
                        }
                        // #745: page mode folds the bracket ancestor read
                        // (window["top"]) to self, same as the static arm.
                        "top" | "parent" if !self.frame && !self.sentinel => {
                            if let Expression::Identifier(obj) = &m.object {
                                if matches!(obj.name.as_str(), "window" | "self" | "globalThis")
                                    && obj.reference_id.get().is_some_and(|rid| {
                                        self.sem.scoping().get_reference(rid).symbol_id().is_none()
                                    })
                                    && !self.native_targets.contains(&m.span)
                                    && !self.native_span_contains(m.span)
                                    && !self.edit_covered(m.span)
                                {
                                    self.edits.push((
                                        m.span.start as usize,
                                        m.span.end as usize,
                                        "self",
                                    ));
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
}

/// Concatenation ('loc'+'ation'), parenthesized literals and
/// no-substitution template literals (`location`) are constant at
/// literal form. Any runtime part (identifier, call, substitution)
fn fold_computed_key(e: &Expression) -> Option<String> {
    match e {
        Expression::StringLiteral(lit) => Some(lit.value.as_str().to_string()),
        Expression::ParenthesizedExpression(p) => fold_computed_key(&p.expression),
        Expression::BinaryExpression(b) if b.operator.as_str() == "+" => {
            let l = fold_computed_key(&b.left)?;
            let r = fold_computed_key(&b.right)?;
            Some(l + &r)
        }
        Expression::TemplateLiteral(t) if t.expressions.is_empty() && t.quasis.len() == 1 => t
            .quasis[0]
            .value
            .cooked
            .as_ref()
            .map(|c| c.as_str().to_string()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    /// The one-parse path must equal the old pair (renames, then the
    /// eval wrap on the renamed output) in every mode.
    fn pair(js: &str, frame: bool, sentinel: bool) -> (String, &'static str) {
        let (o, r) = rewrite_with_reason_frame(js, MAX_BYTES, frame, sentinel);
        (rewrite_eval_calls(&o), r)
    }

    fn assert_same(js: &str) {
        // the three production modes (page, frame, sentinel = frame + sentinel); sentinel without frame is not reachable
        for (frame, sentinel) in [(false, false), (true, false), (true, true)] {
            let (new, old) = (
                rewrite_with_eval(js, MAX_BYTES, frame, sentinel),
                pair(js, frame, sentinel),
            );
            if new != old {
                let at = new
                    .0
                    .bytes()
                    .zip(old.0.bytes())
                    .take_while(|(x, y)| x == y)
                    .count();
                let cut = |t: &str| {
                    t.get(at.saturating_sub(40)..(at + 60).min(t.len()))
                        .unwrap_or("?")
                        .to_string()
                };
                panic!(
                    "frame={frame} sentinel={sentinel} reasons {}/{} diff@{at}\nnew: {}\nold: {}",
                    new.1,
                    old.1,
                    cut(&new.0),
                    cut(&old.0)
                );
            }
        }
    }

    #[test]
    fn one_parse_eval_matches_the_pair() {
        for js in [
            "var p = location.pathname; var r = eval('location.pathname');",
            "eval(top.location.href)",
            "eval(location)",
            "eval(location.href + x)",
            "eval(eval(window.location.search))",
            "(eval(a)).location",
            "eval(a).location.href",
            "x = eval(a, b); y = eval(...c); z = eval();",
            "function f(eval) { return eval(location.href); }",
            "with (o) { eval(location.hash); }",
            "eval(__zlRG(location.href))",
            "var x = ; eval(location)",
            "if (top === self) { eval(a); }",
            "eval?.(location.href); window.eval(location.href);",
            "no sites here: location.href",
            "eval(x)",
            "",
        ] {
            assert_same(js);
        }
    }

    #[test]
    fn one_parse_eval_corpus_differential() {
        // ZL_CORPUS=<file listing js paths>; skipped when unset
        let Ok(list) = std::env::var("ZL_CORPUS") else {
            return;
        };
        let (mut n, mut tn, mut to) = (0, 0f64, 0f64);
        for p in std::fs::read_to_string(list).unwrap().lines() {
            let Ok(src) = std::fs::read_to_string(p) else {
                continue;
            };
            if src.len() > MAX_BYTES {
                continue;
            }
            // force eval sites into every body: real files rarely have them
            let forced = format!("{src}\n;eval(location.href);eval(top.location);eval(x)");
            assert_same(&src);
            assert_same(&forced);
            let t = std::time::Instant::now();
            let _ = rewrite_with_eval(&forced, MAX_BYTES, false, false);
            tn += t.elapsed().as_secs_f64();
            let t = std::time::Instant::now();
            let _ = pair(&forced, false, false);
            to += t.elapsed().as_secs_f64();
            n += 1;
        }
        eprintln!("eval-armed, page mode: old pair {to:.2}s, one parse {tn:.2}s");
        assert!(n > 0);
    }

    use super::*;

    fn rw(js: &str) -> String {
        rewrite_globals(js)
    }

    /// #745: page mode folds every bare/alias spelling of the
    /// ancestor window to self, scope-resolved; writes, shadowed
    /// identifier.
    #[test]
    fn page_mode_ancestor_reads_fold_to_self() {
        let rwf = rewrite_globals_frame;
        let rws = rewrite_globals_sentinel;
        assert_eq!(
            rw("var t = top; if (t !== self) x();"),
            "var t = self; if (t !== self) x();"
        );
        assert_eq!(
            rw("if (top !== self) bust();"),
            "if (self !== self) bust();"
        );
        assert_eq!(rw("var p = parent.location;"), "var p = __zl;");
        assert_eq!(
            rw("var l = top.location.pathname;"),
            "var l = __zl.pathname;"
        );
        assert_eq!(
            rw("var t = self.top; var u = globalThis.parent;"),
            "var t = self; var u = self;"
        );
        assert_eq!(rw(r#"var b = window["top"];"#), r#"var b = self;"#);
        assert_eq!(
            rw("var t = globalThis.top; var f = t === window;"),
            "var t = self; var f = t === window;"
        );
        // shadowed locals never rename
        assert_eq!(
            rw("function f(top, parent) { return top + parent; }"),
            "function f(top, parent) { return top + parent; }"
        );
        // writes/deletes stay native
        assert_eq!(rw("top.location = x;"), "top.location = x;");
        assert_eq!(rw("delete top;"), "delete top;");
        // object keys, shorthand values and labels are not references
        assert_eq!(
            rw("var o = {top: 1}; var s = {top}; top: while (1) break top;"),
            "var o = {top: 1}; var s = {top}; top: while (1) break top;"
        );
        // frame and sentinel realms keep the honest answer
        assert_eq!(rwf("var t = top;"), "var t = top;");
        assert_eq!(rws("var t = top;"), "var t = __zlAnc;");
    }

    #[test]
    fn ast_targets_stay_native_through_comments_and_parentheses() {
        for js in [
            "++window.location;",
            "[window.location] = xs;",
            "for (window.location of xs) {}",
            "window.location\u{a0}= next;",
            "--document.URL;",
            "++window['location'];",
            "delete /* gap */ window.location;",
            "delete (window.location);",
            "delete ((document['URL']));",
            "(window.location) = next;",
            "window.location /* gap */ += next;",
            "delete /* gap */ location;",
        ] {
            assert_eq!(rw(js), js, "{js}");
        }
    }

    #[test]
    fn reads_inside_assignment_and_delete_targets_still_rewrite() {
        assert_eq!(rw("window[location.href] = x;"), "window[__zl.href] = x;");
        assert_eq!(
            rw("delete window[location.href];"),
            "delete window[__zl.href];"
        );
        assert_eq!(rw("++window.location.href;"), "++__zl.href;");
    }

    #[test]
    fn bare_reads_rename() {
        assert_eq!(
            rw("const p = location.pathname;"),
            "const p = __zl.pathname;"
        );
        assert_eq!(rw("var h = location.hash;"), "var h = __zl.hash;");
    }

    #[test]
    fn receiver_members_rename() {
        for obj in ["window", "self", "globalThis", "document", "top", "parent"] {
            let js = format!("var p = {obj}.location.pathname;");
            assert_eq!(rw(&js), "var p = __zl.pathname;", "{js}");
        }

        assert_eq!(
            rw("var o = window.location.origin;"),
            "var o = __zl.origin;"
        );
    }

    #[test]
    fn frame_mode_routes_top_parent_through_helper() {
        // #726 run 17 kept these native; #843 routes the location
        // OBJECT read through the __zlAncLoc helper (the cross-origin
        // property-read throw leaked into the sign-in evidence
        // bundle), while the frame's own reads keep the classic
        // rename and the frame-detection identity keeps its answer.
        let rwf = rewrite_globals_frame;
        assert_eq!(
            rwf("var p = top.location.pathname;"),
            "var p = __zlAncLoc(top).pathname;"
        );
        assert_eq!(
            rwf("var p = parent.location.href;"),
            "var p = __zlAncLoc(parent).href;"
        );
        assert_eq!(rwf("top['location'].origin"), "__zlAncLoc(top).origin");
        assert_eq!(rwf("parent['location'].href"), "__zlAncLoc(parent).href");
        assert_eq!(rwf("var p = location.pathname;"), "var p = __zl.pathname;");
        assert_eq!(
            rwf("var p = window.location.pathname;"),
            "var p = __zl.pathname;"
        );
        assert_eq!(
            rwf("var p = document.location.pathname;"),
            "var p = __zl.pathname;"
        );
        assert_eq!(rwf("var u = document.URL;"), "var u = __zl.href;");
        // the frame-detection identity keeps its native answer: the
        // helper proxy is never the realm's own view.
        assert_eq!(
            rwf("if (top.location === location) {}"),
            "if (__zlAncLoc(top) === __zl) {}"
        );
        assert_eq!(
            rwf("if (parent.location === location) {}"),
            "if (__zlAncLoc(parent) === __zl) {}"
        );
        // page mode is unchanged.
        assert_eq!(
            rw("var p = top.location.pathname;"),
            "var p = __zl.pathname;"
        );
    }

    /// #714 gsign run 18 / #843: the boq history service reads
    /// this.da.parent.location in its framed check; the pane parent
    /// is cross-origin, where the renamed dispatch key threw
    /// SecurityError before locmap could fall back (the whole DI
    /// tree died on it, #714). #843: staying native also leaks -
    /// every property read on the cross-origin Location throws and
    /// the sign-in evidence collector records the failure - so
    /// frame mode now routes ancestor-rooted location OBJECT reads
    /// through the __zlAncLoc bootstrap helper (a call, never a
    /// symbol read on the cross-origin window). Page mode keeps the
    /// dispatch (an unframed realm ancestors ARE this window);
    /// sentinel keeps its __zlAnc contract; writes and deletes keep
    /// their native/sink receivers.
    #[test]
    fn frame_mode_ancestor_location_reads_route_to_helper() {
        let rwf = rewrite_globals_frame;
        assert_eq!(
            rwf("this.ea=this.da.location!=this.da.parent.location&&!1;"),
            r#"this.ea=this.da[Symbol.for("__zlLocation")]!=__zlAncLoc(this.da.parent)&&!1;"#
        );
        assert_eq!(
            rwf("var h = w.top.location.href;"),
            "var h = __zlAncLoc(w.top).href;"
        );
        assert_eq!(
            rwf("var h = x.parent.location;"),
            "var h = __zlAncLoc(x.parent);"
        );
        assert_eq!(
            rwf("var h = window.parent.location.href;"),
            "var h = __zlAncLoc(window.parent).href;"
        );
        assert_eq!(
            rwf(r#"var p = location.href; var h = x["parent"]["location"];"#),
            r#"var p = __zl.href; var h = __zlAncLoc(x["parent"]);"#
        );
        // #843: the bare receiver spellings the sign-in evidence
        // collector uses wrap too, static and computed.
        assert_eq!(
            rwf(r#"e["top.location"]=zia(top.location);"#),
            r#"e["top.location"]=zia(__zlAncLoc(top));"#
        );
        assert_eq!(
            rwf(r#"var h = top["location"].href;"#),
            r#"var h = __zlAncLoc(top).href;"#
        );
        assert_eq!(
            rwf("function f(a){try{return a.top.location.href!==void 0}catch(c){return!1}}"),
            "function f(a){try{return __zlAncLoc(a.top).href!==void 0}catch(c){return!1}}"
        );
        // writes and deletes keep their native receivers
        assert_eq!(rwf("top.location = u;"), "top.location = u;");
        assert_eq!(rwf("top.location.href = u;"), "top.location.href = u;");
        // a shadowed top/parent local never wraps
        let js = "var top = {location:{href:1}}; top.location.href;";
        assert_eq!(rwf(js), js);
        // unchanged neighbors: own-receiver dispatch, call receivers,
        // page/sentinel parity, alias write sink
        assert_eq!(
            rwf("var w = self; var p = w.location.pathname;"),
            r#"var w = self; var p = w[Symbol.for("__zlLocation")].pathname;"#
        );
        assert_eq!(
            rwf("var h = (0,l.A)().location.href;"),
            r#"var h = (0,l.A)()[Symbol.for("__zlLocation")].href;"#
        );
        assert_eq!(
            rw("var h = x.parent.location;"),
            r#"var h = x.parent[Symbol.for("__zlLocation")];"#
        );
        assert_eq!(
            rewrite_globals_sentinel("var h = x.parent.location;"),
            r#"var h = x.parent[Symbol.for("__zlLocation")];"#
        );
        assert_eq!(
            rwf("var w=window;w.parent.location=u;"),
            "var w=window;self.zl_antiframe=u;"
        );
    }

    #[test]
    fn shadowed_locals_stay_native() {
        let js = "function f(location) { return location.pathname; }";
        assert_eq!(rw(js), js);
        let js2 = "var location = 1; location.pathname;";
        assert_eq!(rw(js2), js2);
    }

    #[test]
    fn writes_stay_native() {
        assert_eq!(rw("location = '/x';"), "location = '/x';");
        assert_eq!(rw("window.location = '/x';"), "window.location = '/x';");
        // The read half renames: the proxy stringifies to the
        // engine-anchored href, so the frame buster stays in-engine.
        assert_eq!(rw("top.location = self.location;"), "top.location = __zl;");

        // renames the read: the proxy receives the href set.
        assert_eq!(rw("location.href = '/x';"), "__zl.href = '/x';");
    }

    #[test]
    fn member_writes_rename_to_the_view() {
        // hash/search/pathname writes reach the vloc setters.
        assert_eq!(rw("location.hash = '#x';"), "__zl.hash = '#x';");
        assert_eq!(rw("location.search = '?q=1';"), "__zl.search = '?q=1';");
        assert_eq!(rw("location.pathname = '/y';"), "__zl.pathname = '/y';");
        assert_eq!(rw("window.location.hash = '#x';"), "__zl.hash = '#x';");
    }

    #[test]
    fn comment_gap_before_assignment_stays_native() {
        // #240: the write peek must skip comments.
        assert_eq!(
            rw("window.location /* c */ = '/x';"),
            "window.location /* c */ = '/x';"
        );
        assert_eq!(
            rw("window.location // c\n= '/x';"),
            "window.location // c\n= '/x';"
        );

        assert_eq!(
            rw("var p = window.location /* c */.pathname;"),
            "var p = __zl /* c */.pathname;"
        );
    }

    #[test]
    fn property_delete_tail_is_not_the_keyword() {
        // #242: ".delete" is a property access, not the operator.
        assert_eq!(rw("o.delete\nwindow.location.href"), "o.delete\n__zl.href");
    }

    #[test]
    fn document_url_reflection_renames() {
        // #238: both sides of SvelteKit's resync compare must see
        // the virtual URL, or start() re-navigates every load.
        assert_eq!(
            rw("document.URL!==location.href&&(location.href=location.href);"),
            "__zl.href!==__zl.href&&(__zl.href=__zl.href);"
        );
        assert_eq!(rw("var u = document.URL;"), "var u = __zl.href;");
        assert_eq!(rw("var u = document.documentURI;"), "var u = __zl.href;");
        // #532: document.baseURI renames to the virtual base view.
        assert_eq!(rw("var b = document.baseURI;"), "var b = __zl.baseURI;");
        assert_eq!(rw("var b = document['baseURI'];"), "var b = __zl.baseURI;");
        // writes, deletes and update targets stay native
        assert_eq!(rw("document.baseURI = '/x';"), "document.baseURI = '/x';");
        assert_eq!(rw("delete document.baseURI;"), "delete document.baseURI;");
        assert_eq!(rw("document.baseURI++;"), "document.baseURI++;");
        // a shadowed local document binding never renames
        let js = "function f(document) { return document.baseURI; }";
        assert_eq!(rw(js), js);
        // a deeper chain keeps the tail.
        assert_eq!(
            rw("document.URL.startsWith('x');"),
            "__zl.href.startsWith('x');"
        );
    }

    #[test]
    fn document_domain_renames_to_virtual_hostname() {
        // #714: BotGuard reads document.domain as a realm integrity
        // signal; through the engine it must answer with the
        // destination's hostname, not the engine's.
        assert_eq!(rw("var d = document.domain;"), "var d = __zl.hostname;");
        assert_eq!(
            rw("document.domain===document.domain;"),
            "__zl.hostname===__zl.hostname;"
        );
        // writes stay native (a real browser's domain-widening write
        // is a no-op through the proxy either way).
        assert_eq!(rw("document.domain = 'x';"), "document.domain = 'x';");
        assert_eq!(rw("delete document.domain;"), "delete document.domain;");
        // a shadowed local document binding never renames.
        let js = "function f(document) { return document.domain; }";
        assert_eq!(rw(js), js);
    }

    #[test]
    fn document_url_writes_and_shadows_stay_native() {
        // read-only reflection: a rename would turn a browser
        // no-op write into a navigation through the href setter.
        assert_eq!(rw("document.URL = '/x';"), "document.URL = '/x';");
        assert_eq!(rw("delete document.URL;"), "delete document.URL;");
        assert_eq!(rw("document.URL++;"), "document.URL++;");
        // window.URL / globalThis.URL are the URL constructor.
        assert_eq!(rw("var U = window.URL;"), "var U = window.URL;");
        assert_eq!(rw("var U = globalThis.URL;"), "var U = globalThis.URL;");
        // a shadowed local document is not the global.
        let js = "function f(document) { return document.URL; }";
        assert_eq!(rw(js), js);
    }

    #[test]
    fn comparisons_are_not_writes() {
        assert_eq!(
            rw("if (window.location == null) x();"),
            "if (__zl == null) x();"
        );
        assert_eq!(rw("a = location !== b;"), "a = __zl !== b;");
    }

    #[test]
    fn delete_stays_native() {
        assert_eq!(rw("delete window.location;"), "delete window.location;");
    }

    #[test]
    fn update_targets_stay_native() {
        // location++ is nonsense but must not become __zl++.
        let js = "location++; window.location++;";
        assert_eq!(rw(js), js);
    }

    #[test]
    fn other_receivers_dispatch_to_the_runtime_key() {
        // #726 residual wave: a non-receiver object's .location read
        // re-targets the dispatch key; locmap.ts returns the

        // unchanged while alias receivers reach the virtual view.
        assert_eq!(
            rw("var p = x.location.pathname;"),
            "var p = x[Symbol.for(\"__zlLocation\")].pathname;"
        );
    }

    #[test]
    fn computed_non_literal_stays_native() {
        // unknowable at rewrite time.
        let js = "var q = window[key]; var r = window[0];";
        assert_eq!(rw(js), js);
    }

    #[test]
    fn computed_string_literal_renames() {
        // meaning as the static form.
        assert_eq!(rw("var q = window['location'];"), "var q = __zl;");
        assert_eq!(rw("var q = window[\"location\"];"), "var q = __zl;");
        assert_eq!(rw("var q = globalThis['location'];"), "var q = __zl;");
        assert_eq!(rw("var u = document['URL'];"), "var u = __zl.href;");
        assert_eq!(rw("var u = document['documentURI'];"), "var u = __zl.href;");
        // writes and deletes keep the native receiver.
        assert_eq!(
            rw("window['location'] = '/x';"),
            "window['location'] = '/x';"
        );
        assert_eq!(
            rw("delete window['location'];"),
            "delete window['location'];"
        );
        // a shadowed local document is not the global.
        let js = "function f(document) { return document['URL']; }";
        assert_eq!(rw(js), js);
    }

    #[test]
    fn computed_folded_keys_rename() {
        // #715: an obfuscated bracket read ('loc'+'ation') folds to

        // skips a body with no location-family token at all).
        assert_eq!(
            rw("var p = location.href; var q = window['loc'+'ation'];"),
            "var p = __zl.href; var q = __zl;"
        );
        assert_eq!(
            rw("var p = location.href; var q = window['loca'+'tion'].hostname;"),
            "var p = __zl.href; var q = __zl.hostname;"
        );
        assert_eq!(
            rw("var p = location.href; var q = globalThis[\"loca\"+\"tion\"];"),
            "var p = __zl.href; var q = __zl;"
        );
        // A three-way concat folds through the left-leaning tree.
        assert_eq!(
            rw("var p = location.href; var q = window['lo'+'ca'+'tion'];"),
            "var p = __zl.href; var q = __zl;"
        );
        // A parenthesized literal folds too.
        assert_eq!(
            rw("var p = location.href; var q = window[('location')];"),
            "var p = __zl.href; var q = __zl;"
        );
        // A no-substitution template literal key folds.
        let tick = char::from_u32(0x60).unwrap();
        let js = format!("var p = location.href; var q = window[{tick}location{tick}];");
        assert_eq!(rw(&js), "var p = __zl.href; var q = __zl;");
        // The document reflections fold on the same key set.
        assert_eq!(
            rw("var p = document.URL; var u = document['doc'+'umentURI'];"),
            "var p = __zl.href; var u = __zl.href;"
        );
        assert_eq!(
            rw("var p = document.URL; var b = document['base'+'URI'];"),
            "var p = __zl.href; var b = __zl.baseURI;"
        );

        assert_eq!(
            rw("var p = location.href; window['loc'+'ation'] = '/x';"),
            "var p = __zl.href; window['loc'+'ation'] = '/x';"
        );
    }

    #[test]
    fn computed_keys_with_runtime_parts_stay_native() {
        // rewrite time and keeps the native receiver.
        assert_eq!(
            rw("var p = location.href; var q = window[x+'ation'];"),
            "var p = __zl.href; var q = window[x+'ation'];"
        );
        assert_eq!(
            rw("var p = location.href; var q = window['loc'+k];"),
            "var p = __zl.href; var q = window['loc'+k];"
        );
        // A substituted template literal is not constant.
        let tick = char::from_u32(0x60).unwrap();
        let js = format!("var p = location.href; var q = window[{tick}loc${{k}}{tick}];");
        assert_eq!(rw(&js), js.replace("location.href", "__zl.href"));
    }

    #[test]
    fn fully_split_only_body_stays_behind_the_token_fast_path() {
        // is fully split (no location-family token anywhere): the

        // split-only probe body keeps that documented residual.
        let js = "var q = window['loc'+'ation'].hostname;";
        assert_eq!(rw(js), js);
    }

    #[test]
    fn optional_chaining_renames() {
        // the rest of the chain intact.
        assert_eq!(rw("var p = window?.location;"), "var p = __zl;");
        assert_eq!(rw("var p = location?.pathname;"), "var p = __zl?.pathname;");
        assert_eq!(rw("var p = window?.location?.href;"), "var p = __zl?.href;");
    }

    #[test]
    fn destructuring_nested_and_calls_rename() {
        // #331: the initializer read renames; the pattern keys
        // are bindings and never change.
        assert_eq!(
            rw("const { pathname } = location;"),
            "const { pathname } = __zl;"
        );
        assert_eq!(
            rw("var n = location.pathname.substring(0, 1);"),
            "var n = __zl.pathname.substring(0, 1);"
        );
        assert_eq!(
            rw("var s = location.toString();"),
            "var s = __zl.toString();"
        );
        // destructuring FROM the receiver is the shorthand limit:

        assert_eq!(
            rw("const { location } = window;"),
            "const { location } = window;"
        );
    }

    #[test]
    fn shorthand_stays_native() {
        let js = "var o = { location }; var o2 = { location, b: 1 };";
        assert_eq!(rw(js), js);
    }

    #[test]
    fn template_substitutions_rename() {
        let tick = char::from_u32(0x60).unwrap();
        let mut js = String::from("var t = ");
        js.push(tick);
        js.push_str("a $");
        js.push_str("{location.hash} b");
        js.push(tick);
        js.push(';');
        let want = js.replace("location.hash", "__zl.hash");
        assert_eq!(rw(&js), want);
    }

    #[test]
    fn script_only_syntax_parses() {
        // with-statements fail the module parse; the script retry
        // covers them and the bare read still renames.
        assert_eq!(
            rw("with (o) { var p = location.pathname; }"),
            "with (o) { var p = __zl.pathname; }"
        );
    }

    #[test]
    fn parse_failures_fall_back_unchanged() {
        let js = "var x = ; location.pathname";
        assert_eq!(rw(js), js);
    }

    #[test]
    fn no_location_token_is_untouched() {
        let js = "var a = 1; var b = a + 2;";
        assert_eq!(rw(js), js);
    }

    #[test]
    fn comments_and_strings_do_not_rename() {
        let js = "var s = 'location.pathname'; // location.href";
        assert_eq!(rw(js), js);
    }

    #[test]
    fn regex_bodies_do_not_rename() {
        let js = "var re = /location.pathname/;";
        assert_eq!(rw(js), js);
    }

    #[test]
    fn eval_program_strings_stay_native_in_the_renamer() {
        // The location renamer never touches string literals: the
        // eval-rewrite arm wraps the call site and __zlRG renames
        // the program at runtime instead.
        let js = "eval('location.pathname');";
        assert_eq!(rw(js), js);
    }

    #[test]
    fn eval_call_sites_wrap_the_first_argument_only() {
        // #726/#708 (ScramJet wrap parity): a bare direct eval

        // argument is wrapped, the rest untouched.
        let e = rewrite_eval_calls;
        assert_eq!(e("eval(a);"), "eval(__zlRG(a));");
        assert_eq!(e("eval(a, b, c);"), "eval(__zlRG(a), b, c);");

        assert_eq!(e("eval(__zlRG(a));"), "eval(__zlRG(a));");
        assert_eq!(
            e(&e("eval(a, b); eval(eval(c));")),
            e("eval(a, b); eval(eval(c));")
        );
        assert_eq!(e("x = eval(y + z);"), "x = eval(__zlRG(y + z));");
        assert_eq!(
            e("function f(p) { return eval(p); }"),
            "function f(p) { return eval(__zlRG(p)); }"
        );
        // nested sites wrap independently, innermost first
        assert_eq!(e("eval(eval(x));"), "eval(__zlRG(eval(__zlRG(x))));");
    }

    #[test]
    fn eval_wrap_skips_indirect_member_optional_and_shadowed_forms() {
        let e = rewrite_eval_calls;
        // member callee: not the bare identifier
        assert_eq!(e("window.eval(x);"), "window.eval(x);");
        assert_eq!(e("o.eval(x);"), "o.eval(x);");
        // sequence callee: indirect eval already
        assert_eq!(e("(0, eval)(x);"), "(0, eval)(x);");
        // optional call
        assert_eq!(e("eval?.(x);"), "eval?.(x);");
        // shadowed binding is not the global
        assert_eq!(
            e("function f(eval) { return eval(x); }"),
            "function f(eval) { return eval(x); }"
        );
        assert_eq!(e("var eval = g; eval(x);"), "var eval = g; eval(x);");
        // zero arguments and a spread first argument stay native
        assert_eq!(e("eval();"), "eval();");
        assert_eq!(e("eval(...a);"), "eval(...a);");
        // the eval identifier in non-call position is untouched
        assert_eq!(e("var v = eval; v(x);"), "var v = eval; v(x);");
    }

    #[test]
    fn eval_wrap_output_still_parses_and_composes() {
        // and compose with the location renames: the globals pass

        let src = "var p = location.pathname; var r = eval('location.pathname');";
        let renamed = rw(src);
        assert_eq!(
            renamed,
            "var p = __zl.pathname; var r = eval('location.pathname');"
        );
        let wrapped = rewrite_eval_calls(&renamed);
        assert_eq!(
            wrapped,
            "var p = __zl.pathname; var r = eval(__zlRG('location.pathname'));"
        );
    }

    #[test]
    fn eval_wrap_fail_closed_on_parse_errors_and_size() {
        let js = "var x = ; eval(y)";
        assert_eq!(rewrite_eval_calls(js), js);
        let big = format!("{}eval(x);", "x".repeat(MAX_BYTES));
        assert_eq!(rewrite_eval_calls(&big), big);
    }

    #[test]
    fn receivers_shadowed_stay_native() {
        // location, and the scope-resolved check keeps it native.
        let js = "function w(window) { return window.location.pathname; }";
        assert_eq!(rw(js), js);
    }

    #[test]
    fn large_entry_bundles_still_rewrite_location_reads() {
        // boundary is pinned at absolute literals, never MAX_BYTES.
        let filler = "var a=1;".repeat(360_000); // 2.52 MiB
        let js = format!("{filler}var o = window.location.origin;");
        assert!(js.len() > 2 * 1024 * 1024);
        let (out, reason) = rewrite_with_reason(&js, MAX_BYTES);
        assert_eq!(reason, "rewritten");
        assert!(out.contains("__zl.origin"), "location read not renamed");

        let near = format!(
            "{}
var o = window.location.origin;",
            "x".repeat(4 * 1024 * 1024 - 80)
        );
        let (_, reason) = rewrite_with_reason(&near, MAX_BYTES);
        assert_eq!(reason, "rewritten");
        // Just outside: size-cap, body unchanged, runtime seams own it.
        let over = format!(
            "{}
var o = window.location.origin;",
            "x".repeat(4 * 1024 * 1024)
        );
        let (out2, reason) = rewrite_with_reason(&over, MAX_BYTES);
        assert_eq!(reason, "size-cap");
        assert_eq!(out2, over);
    }

    #[test]
    fn alias_receiver_reads_dispatch() {
        // #726 residual wave: an unknown identifier receiver re-targets
        // the bootstrap's Object.prototype dispatch key; the receiver
        // expression stays untouched so its side effects still run.
        assert_eq!(
            rw("var w = window; var p = w.location.pathname;"),
            "var w = window; var p = w[Symbol.for(\"__zlLocation\")].pathname;"
        );
        assert_eq!(
            rw("var h = s.location.href;"),
            "var h = s[Symbol.for(\"__zlLocation\")].href;"
        );

        // key expression only.
        assert_eq!(
            rw("var o = s['location'].origin;"),
            "var o = s[Symbol.for(\"__zlLocation\")].origin;"
        );
        // the folded key needs a location-family token elsewhere in

        // (the documented prefilter residual).
        assert_eq!(
            rw("var p = location.href; var o = s['loc'+'ation'].origin;"),
            "var p = __zl.href; var o = s[Symbol.for(\"__zlLocation\")].origin;"
        );
        // frame mode renames alias reads identically (only top and
        // parent receivers keep native, run 17).
        assert_eq!(
            rewrite_globals_frame("var w = self; var p = w.location.pathname;"),
            "var w = self; var p = w[Symbol.for(\"__zlLocation\")].pathname;"
        );

        // runtime dispatch owns the receiver check.
        assert_eq!(
            rw("function f(w) { return w.location.href; }"),
            "function f(w) { return w[Symbol.for(\"__zlLocation\")].href; }"
        );
    }

    #[test]
    fn non_identifier_receiver_location_reads_dispatch() {
        // #744 (poki.com/en/g/chess-pro): poki's chunks read
        // (0,l.A)().location.href / .pathname through a helper that
        // returns window. A call-result receiver is not an identifier,

        // #725 virtual origin lane armed. Re-target the same dispatch
        // key; the receiver expression keeps its side effects.
        assert_eq!(
            rw("var h = (0,l.A)().location.href;"),
            "var h = (0,l.A)()[Symbol.for(\"__zlLocation\")].href;"
        );
        assert_eq!(
            rw("var p = (0,l.A)().location.pathname;"),
            "var p = (0,l.A)()[Symbol.for(\"__zlLocation\")].pathname;"
        );
        // member-chain and parenthesized receivers, same arm.
        assert_eq!(
            rw("var h = getWin().location.href;"),
            "var h = getWin()[Symbol.for(\"__zlLocation\")].href;"
        );
        assert_eq!(
            rw("var h = (getWin()).location.href;"),
            "var h = (getWin())[Symbol.for(\"__zlLocation\")].href;"
        );
        // the folded-key bracket form on a call receiver too.
        assert_eq!(
            rw("var p = location.href; var h = (0,l.A)()['loc'+'ation'].href;"),
            "var p = __zl.href; var h = (0,l.A)()[Symbol.for(\"__zlLocation\")].href;"
        );
        // guards parity with the alias arm: writes, deletes, update
        // targets and optional chains stay native.
        assert_eq!(
            rw("(0,l.A)().location = '/x';"),
            "(0,l.A)().location = '/x';"
        );
        assert_eq!(
            rw("delete (0,l.A)().location;"),
            "delete (0,l.A)().location;"
        );
        assert_eq!(rw("(0,l.A)().location++;"), "(0,l.A)().location++;");

        // optional: undefined[Symbol] throws exactly like
        // undefined.location); an optional MEMBER stays native.
        assert_eq!(
            rw("var p = (0,l.A)?.().location;"),
            "var p = (0,l.A)?.()[Symbol.for(\"__zlLocation\")];"
        );
        assert_eq!(rw("var p = f()?.location;"), "var p = f()?.location;");

        // rewrites identically there.
        assert_eq!(
            rewrite_globals_frame("var h = (0,l.A)().location.href;"),
            "var h = (0,l.A)()[Symbol.for(\"__zlLocation\")].href;"
        );
    }

    #[test]
    fn alias_receiver_targets_and_chains_stay_native() {
        // writes, deletes and update targets keep the native receiver
        // (navigation semantics); an optional chain stays null-safe;
        // a shadowed known receiver stays fully native.
        assert_eq!(rw("s.location = '/x';"), "s.location = '/x';");
        assert_eq!(rw("s['location'] = '/x';"), "s['location'] = '/x';");
        assert_eq!(rw("delete s.location;"), "delete s.location;");
        assert_eq!(rw("delete s['location'];"), "delete s['location'];");
        assert_eq!(rw("s.location++;"), "s.location++;");
        assert_eq!(rw("var p = s?.location;"), "var p = s?.location;");
        assert_eq!(rw("var p = s?.['location'];"), "var p = s?.['location'];");
        let js = "function w(window) { return window.location.pathname; }";
        assert_eq!(rw(js), js);
    }

    fn rws(js: &str) -> String {
        rewrite_globals_sentinel(js)
    }

    #[test]
    fn sentinel_mode_renames_bare_ancestor_reads_to_the_stand_in() {
        // #708/#714: window.top/parent are [LegacyUnforgeable] (no
        // defineProperty can shadow them), so the sentinel realm's
        // ancestor reads rename in code, to the bootstrap's __zlAnc.
        assert_eq!(
            rws("var p = top.location.pathname;"),
            "var p = __zlAnc.location.pathname;"
        );
        assert_eq!(
            rws("var p = parent.location.href;"),
            "var p = __zlAnc.location.href;"
        );
        assert_eq!(rws("top['location'].origin"), "__zlAnc['location'].origin");
        assert_eq!(rws("parent['location'].href"), "__zlAnc['location'].href");
        // member reads on the global receivers rename wholesale.
        assert_eq!(rws("var t = window.top;"), "var t = __zlAnc;");
        assert_eq!(rws("var p = self.parent;"), "var p = __zlAnc;");
        assert_eq!(
            rws("var p = globalThis.top.document;"),
            "var p = __zlAnc.document;"
        );
        assert_eq!(rws("var t = window['top'];"), "var t = __zlAnc;");
        // bare comparisons rename to ONE identifier: top === parent

        assert_eq!(rws("if (top === parent) {}"), "if (__zlAnc === __zlAnc) {}");
        assert_eq!(
            rws("if (window.top !== window.self) {}"),
            "if (__zlAnc !== window.self) {}"
        );
    }

    #[test]
    fn sentinel_mode_keeps_the_frame_detection_identity_false() {
        // THE run-16 constraint: top.location === location must stay

        // output, never the same one twice.
        assert_eq!(
            rws("if (top.location === location) {}"),
            "if (__zlAnc.location === __zl) {}"
        );
        assert_eq!(
            rws("if (parent.location === location) {}"),
            "if (__zlAnc.location === __zl) {}"
        );
        // #744: the outer .location on window.top is a non-identifier

        // window/document) and falls through to the stand-in's OWN
        // native location, so the identity answer is unchanged.
        assert_eq!(
            rws("if (window.top.location === self.location) {}"),
            "if (__zlAnc[Symbol.for(\"__zlLocation\")] === __zl) {}"
        );
    }

    #[test]
    fn sentinel_mode_writes_deletes_and_shadowed_locals_stay_native() {
        assert_eq!(rws("top.location = '/x';"), "top.location = '/x';");
        assert_eq!(rws("window.top = x;"), "window.top = x;");
        assert_eq!(rws("delete window.top;"), "delete window.top;");
        assert_eq!(rws("window.top++;"), "window.top++;");
        let js = "function f(top) { return top.location.pathname; }";
        assert_eq!(rws(js), js);
        let js2 = "function f(parent) { return parent.location.href; }";
        assert_eq!(rws(js2), js2);
        // shorthand: renaming the value would change the key.
        assert_eq!(rws("var o = { top };"), "var o = { top };");
    }

    #[test]
    fn page_mode_renames_and_frame_mode_wraps_ancestors() {
        // run 17 kept frame-mode ancestors byte-identical; #843 wraps
        // the location read in the helper instead. Page and sentinel
        // modes keep the classic behavior byte-identical.
        assert_eq!(
            rw("var p = top.location.pathname;"),
            "var p = __zl.pathname;"
        );
        assert_eq!(
            rewrite_globals_frame("var p = top.location.pathname;"),
            "var p = __zlAncLoc(top).pathname;"
        );
        assert_eq!(
            rewrite_globals_frame("var t = window.top;"),
            "var t = window.top;"
        );
        assert_eq!(rws("var p = location.pathname;"), "var p = __zl.pathname;");
        assert_eq!(rws("var u = document.URL;"), "var u = __zl.href;");
    }
}

#[cfg(test)]
mod origin_tests {
    use super::*;

    fn rw(js: &str) -> String {
        rewrite_globals(js)
    }

    #[test]
    fn window_self_globalthis_origin_renames() {
        assert_eq!(
            rewrite_globals("var o = window.origin;"),
            "var o = __zl.origin;"
        );
        assert_eq!(
            rewrite_globals("var o = self.origin;"),
            "var o = __zl.origin;"
        );
        assert_eq!(
            rewrite_globals("var o = globalThis.origin;"),
            "var o = __zl.origin;"
        );
        assert_eq!(
            rewrite_globals("window.origin===location.origin;"),
            "__zl.origin===__zl.origin;"
        );
    }

    #[test]
    fn bracket_and_folded_origin_keys_rename() {
        // bscframe row 4: window['origin'] / window['ori'+'gin'] are

        // path even when the body carries no other candidate.
        assert_eq!(
            rewrite_globals("var o = window['origin'];"),
            "var o = __zl.origin;"
        );
        assert_eq!(
            rewrite_globals("var o = self[\"origin\"];"),
            "var o = __zl.origin;"
        );
        assert_eq!(
            rewrite_globals("var o = globalThis['origin'];"),
            "var o = __zl.origin;"
        );
        assert_eq!(
            rewrite_globals("var p = location.href; var o = window['ori'+'gin'];"),
            "var p = __zl.href; var o = __zl.origin;"
        );
        assert_eq!(
            rewrite_globals("var p = location.href; var o = window['o'+'rigin'].host;"),
            "var p = __zl.href; var o = __zl.origin.host;"
        );
        // writes, deletes and update targets stay native.
        assert_eq!(
            rewrite_globals("window['origin'] = 'x';"),
            "window['origin'] = 'x';"
        );
        assert_eq!(
            rewrite_globals("delete window['origin'];"),
            "delete window['origin'];"
        );
        assert_eq!(
            rewrite_globals("window['origin']++;"),
            "window['origin']++;"
        );
        // a shadowed receiver local never renames.
        let js = "function f(window) { return window['origin']; }";
        assert_eq!(rewrite_globals(js), js);
        // document has no own origin member: not renamed.
        let js = "var o = document['origin'];";
        assert_eq!(rewrite_globals(js), js);
    }

    #[test]
    fn bracket_and_folded_domain_keys_rename() {
        // bscframe row 4: self['domain']/window['domain'] mirror
        // document.domain in a real browser, so the global receivers
        // read the virtual hostname too; document['domain'] matches
        // the static DOC_DOMAIN arm.
        assert_eq!(
            rewrite_globals("var d = document['domain'];"),
            "var d = __zl.hostname;"
        );
        assert_eq!(
            rewrite_globals("var d = self['domain'];"),
            "var d = __zl.hostname;"
        );
        assert_eq!(
            rewrite_globals("var d = window['domain'];"),
            "var d = __zl.hostname;"
        );
        assert_eq!(
            rewrite_globals("var d = globalThis['domain'];"),
            "var d = __zl.hostname;"
        );
        assert_eq!(
            rewrite_globals("var p = location.href; var d = self['dom'+'ain'];"),
            "var p = __zl.href; var d = __zl.hostname;"
        );
        // writes, deletes and update targets stay native.
        assert_eq!(
            rewrite_globals("document['domain'] = 'x';"),
            "document['domain'] = 'x';"
        );
        assert_eq!(
            rewrite_globals("delete window['domain'];"),
            "delete window['domain'];"
        );
        // a shadowed receiver local never renames.
        let js = "function f(self) { return self['domain']; }";
        assert_eq!(rewrite_globals(js), js);
    }

    #[test]
    fn folded_only_origin_body_stays_behind_the_token_fast_path() {
        // The same documented prefilter residual as a fully-split
        // location-only body: 'ori'+'gin' alone carries no contiguous

        let js = "var o = window['ori'+'gin'];";
        assert_eq!(rewrite_globals(js), js);
    }

    /// #791: the MSFT converged-login inline frame-buster, the exact
    /// reported shape: window aliased through a local, the guard
    /// e.self.location.href and writes it to e.top.location. Before
    /// "framed" (the body stayed display:none, the white login page)
    /// and the breakout write reached the real shell top.
    #[test]
    fn msft_alias_frame_buster_folds_and_sinks() {
        let js = concat!(
            "!function(){var e=window,o=e.document,i=e.$Config||{};",
            "if(e.self===e.top){o&&o.body&&(o.body.style.display=\"block\")}",
            "else if(!i.allowFrame){try{var s=e.self.location.href;",
            "e.top.location=s}catch(t){}}}();"
        );
        let out = rw(js);
        assert!(out.contains("if(self===self)"), "guard not folded: {out}");
        assert!(!out.contains("e.self===e.top"), "guard survived: {out}");
        assert!(out.contains("self.zl_antiframe=s"), "write not sunk: {out}");
        // the read half keeps its dispatch re-target (locmap resolves

        // native location fail-closed when no entry route installed).
        assert!(
            out.contains("e.self[Symbol.for(\"__zlLocation\")].href"),
            "read lost dispatch: {out}"
        );
    }

    /// alias-vs-bare sides, globalThis members (the antiframe text
    /// pass covers window.* spellings only) and parenthesized sides.
    /// skips a body with no candidate).
    #[test]
    fn alias_frame_guards_fold_both_orders_and_ops() {
        assert_eq!(
            rw("var t=location.href;var e=window;if(e.top!==e.self){bust()}"),
            "var t=__zl.href;var e=window;if(self!==self){bust()}"
        );
        assert_eq!(
            rw("var t=location.href;var w=window;if(w.parent==w.self){bust()}"),
            "var t=__zl.href;var w=window;if(self==self){bust()}"
        );
        assert_eq!(
            rw("var t=location.href;var w=window;if(w.top!==self){bust()}"),
            "var t=__zl.href;var w=window;if(self!==self){bust()}"
        );
        assert_eq!(
            rw("var t=location.href;if(globalThis.self!==globalThis.top){bust()}"),
            "var t=__zl.href;if(self!==self){bust()}"
        );
        assert_eq!(
            rw("var t=location.href;var e=window;if((e.self)===(e.top)){bust()}"),
            "var t=__zl.href;var e=window;if(self===self){bust()}"
        );
    }

    /// shadowed binding, a non-framing property or a non-identity
    /// other side all stay native.
    #[test]
    fn non_alias_and_shadowed_guards_stay_native() {
        assert_eq!(
            rw("var t=location.href;var e={self:1,top:2};if(e.self===e.top){f()}"),
            "var t=__zl.href;var e={self:1,top:2};if(e.self===e.top){f()}"
        );
        assert_eq!(
            rw("var t=location.href;var e=window;function g(e){return e.self===e.top}"),
            "var t=__zl.href;var e=window;function g(e){return e.self===e.top}"
        );
        assert_eq!(
            rw("var t=location.href;var e=window;if(e.name===e.top){f()}"),
            "var t=__zl.href;var e=window;if(e.name===e.top){f()}"
        );
        assert_eq!(
            rw("var t=location.href;var e=window;if(e.self===document.body){f()}"),
            "var t=__zl.href;var e=window;if(e.self===document.body){f()}"
        );
    }

    /// #791: alias cross-frame navigation writes sink like antiframe's
    /// own location writes stay native (navguard's class).
    #[test]
    fn alias_cross_frame_writes_sink() {
        assert_eq!(
            rw("var w=window;w.top.location=u;"),
            "var w=window;self.zl_antiframe=u;"
        );
        assert_eq!(
            rw("var w=window;w.parent.location.href=u;"),
            "var w=window;self.zl_antiframe=u;"
        );
        assert_eq!(
            rw("var w=window;delete w.top.location;"),
            "var w=window;delete self.zl_antiframe;"
        );
        assert_eq!(
            rw("var w=window;var h=w.top.location.href;"),
            "var w=window;var h=w.top[Symbol.for(\"__zlLocation\")].href;"
        );
        assert_eq!(
            rw("var w=window;w.location='/x';"),
            "var w=window;w.location='/x';"
        );
    }

    /// but the shell protection (the write sink) is mode-independent.
    #[test]
    fn frame_mode_keeps_alias_guards_honest_but_sinks_writes() {
        let rwf = rewrite_globals_frame;
        assert_eq!(
            rwf("var t=location.href;var e=window;if(e.self!==e.top){bust()}"),
            "var t=__zl.href;var e=window;if(e.self!==e.top){bust()}"
        );
        assert_eq!(
            rwf("var w=window;w.top.location=u;"),
            "var w=window;self.zl_antiframe=u;"
        );
    }

    /// parse oracle (the eval_wrap composition precedent).
    #[test]
    fn folded_output_still_parses() {
        let src =
            "var e=window;if(e.self===e.top){eval(x)}else{e.top.location=e.self.location.href}";
        let out = rw(src);
        assert_eq!(
            rewrite_eval_calls(&out),
            out.replace("eval(x)", "eval(__zlRG(x))")
        );
    }

    /// The semantic-free gate must never hide a rename: bodies whose
    /// only trigger shape is guarded by scope still rename (or not)
    /// exactly as before, and trigger-free bodies come back verbatim.
    #[test]
    fn trigger_gate_matches_the_walker() {
        // No trigger shape at all: verbatim (and no parse-failure noise).
        let plain = "var a = 1; function f(x){ return x.top + y.origin + z.URL; } f(a);";
        assert_eq!(rewrite_globals(plain), plain);
        // Each trigger family still reaches the walker.
        assert_eq!(
            rewrite_globals("var u = document.URL;"),
            "var u = __zlDocURL;".replace("__zlDocURL", DOC_URL)
        );
        assert!(rewrite_globals("var o = self.origin;").contains(VLOC_ORIGIN));
        assert!(rewrite_globals("var d = window['domain'];").contains(DOC_DOMAIN));
        assert!(
            rewrite_globals("x.location.href = 1; var q = a.location;").contains("__zlLocation")
        );
        assert_eq!(
            rewrite_globals("if (window === top) go();"),
            "if (self === self) go();"
        );
        // A shadowed receiver passes the gate and stays native.
        let shadow = "function f(document){ return document.URL; }";
        assert_eq!(rewrite_globals(shadow), shadow);
    }
}
