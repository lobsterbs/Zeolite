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

pub const VLOC: &str = "__zl";

pub const ANC: &str = "__zlAnc";

pub const RG: &str = "__zlRG";

const RG_OPEN: &str = "__zlRG(";

const DOC_URL: &str = "__zl.href";
const DOC_BASE: &str = "__zl.baseURI";
const DOC_DOMAIN: &str = "__zl.hostname";
const VLOC_ORIGIN: &str = "__zl.origin";
const ZLPL_BRACKET: &str = "[Symbol.for(\"__zlLocation\")]";
const ZLPL_KEY: &str = "Symbol.for(\"__zlLocation\")";
const ANC_LOC_OPEN: &str = "__zlAncLoc(";

const ANTFRAME_SINK: &str = "self.zl_antiframe";

const WINDOW_CLASS: [&str; 3] = ["window", "self", "globalThis"];

const WINDOW_IDENTS: [&str; 5] = ["window", "self", "globalThis", "top", "parent"];

const RECEIVERS: [&str; 6] = ["window", "self", "globalThis", "document", "top", "parent"];

pub const MAX_BYTES: usize = 4 * 1024 * 1024;

static PARSED: AtomicU32 = AtomicU32::new(0);
static FAILED: AtomicU32 = AtomicU32::new(0);
static RENAMED: AtomicU32 = AtomicU32::new(0);

pub fn stats_string() -> String {
    format!(
        "{},{},{}",
        PARSED.load(Ordering::Relaxed),
        FAILED.load(Ordering::Relaxed),
        RENAMED.load(Ordering::Relaxed)
    )
}

pub fn rewrite_globals(js: &str) -> String {
    rewrite_with_reason(js, MAX_BYTES).0
}

pub fn rewrite_globals_frame(js: &str) -> String {
    rewrite_with_reason_frame(js, MAX_BYTES, true, false).0
}

pub fn rewrite_globals_sentinel(js: &str) -> String {
    rewrite_with_reason_frame(js, MAX_BYTES, true, true).0
}

pub fn rewrite_eval_calls(js: &str) -> String {
    if js.len() > MAX_BYTES || !js.contains("eval") {
        return js.to_string();
    }
    let allocator = Allocator::default();
    let module = SourceType::default().with_module(true);
    let ret = Parser::new(&allocator, js, module).parse();
    let program = if ret.diagnostics.is_empty() {
        ret.program
    } else {
        let script = Parser::new(&allocator, js, SourceType::default()).parse();
        if script.diagnostics.is_empty() {
            script.program
        } else {
            return js.to_string();
        }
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

fn window_eval_receiver(e: &Expression<'_>) -> bool {
    match e {
        Expression::Identifier(id) => matches!(
            id.name.as_str(),
            "window" | "self" | "globalThis" | "top" | "parent" | "frames"
        ),
        Expression::StaticMemberExpression(m) => {
            matches!(
                m.property.name.as_str(),
                "contentWindow" | "contentDocument"
            )
        }
        Expression::ParenthesizedExpression(p) => window_eval_receiver(&p.expression),
        _ => false,
    }
}

struct EvalWalker<'a> {
    semantic: &'a Semantic<'a>,
    edits: &'a mut Vec<(usize, usize, &'static str)>,
}

impl<'a> Visit<'a> for EvalWalker<'a> {
    fn visit_call_expression(&mut self, it: &CallExpression<'a>) {
        let bare = match &it.callee {
            Expression::Identifier(id) => {
                id.name == "eval"
                    && id.reference_id.get().is_some_and(|rid| {
                        self.semantic
                            .scoping()
                            .get_reference(rid)
                            .symbol_id()
                            .is_none()
                    })
            }
            Expression::StaticMemberExpression(m) => {
                m.property.name == "eval" && window_eval_receiver(&m.object)
            }
            _ => false,
        };
        if bare && !it.optional && !it.arguments.is_empty() {
            let first = &it.arguments[0];
            if let Argument::SpreadElement(_) = first {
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
        walk::walk_call_expression(self, it);
    }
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
    // (document.URL) and the bracket form (document["URL"]);

    if js.len() > cap.min(MAX_BYTES) {
        return (js.to_string(), "size-cap");
    }
    if !(js.contains("location")
        || js.contains("documentURI")
        || js.contains("baseURI")
        || js.contains("origin")
        || js.contains("domain")
        || (js.contains("document") && js.contains("URL"))

        // sentinel path: bare reads stay native
        || ((!frame || sentinel) && (js.contains("top") || js.contains("parent"))))
    {
        return (js.to_string(), "no-candidate");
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

fn collect(js: &str, frame: bool, sentinel: bool) -> Option<Vec<(usize, usize, &'static str)>> {
    let allocator = Allocator::default();
    let module = SourceType::default().with_module(true);
    let ret = Parser::new(&allocator, js, module).parse();
    let program = if ret.diagnostics.is_empty() {
        ret.program
    } else {
        let script = Parser::new(&allocator, js, SourceType::default()).parse();
        if script.diagnostics.is_empty() {
            script.program
        } else {
            return None;
        }
    };
    let built = SemanticBuilder::new().build(&program);
    let semantic = built.semantic;

    let mut aliases: HashSet<SymbolId> = HashSet::new();
    let mut ac = AliasCollector {
        sem: &semantic,
        aliases: &mut aliases,
    };
    ac.visit_program(&program);
    let mut w = Walker {
        sem: &semantic,
        frame,
        sentinel,
        aliases,
        native_targets: HashSet::new(),
        shorthand: HashSet::new(),
        edits: Vec::new(),
    };
    w.visit_program(&program);
    w.edits.sort_by_key(|(s, _, _)| *s);
    Some(w.edits)
}

impl Walker<'_, '_> {
    fn receiver_renames(&self, name: &str) -> bool {
        !self.frame || !matches!(name, "top" | "parent")
    }

    fn native_span_contains(&self, s: Span) -> bool {
        self.native_targets
            .iter()
            .any(|t| t.start <= s.start && s.end <= t.end)
    }

    fn edit_covered(&self, s: Span) -> bool {
        self.edits
            .iter()
            .any(|(a, b, _)| *a <= s.start as usize && s.end as usize <= *b)
    }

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

    fn is_window_alias(&self, id: &IdentifierReference<'_>) -> bool {
        id.reference_id.get().is_some_and(|rid| {
            self.sem
                .scoping()
                .get_reference(rid)
                .symbol_id()
                .is_some_and(|sid| self.aliases.contains(&sid))
        })
    }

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
    frame: bool,
    sentinel: bool,

    aliases: HashSet<SymbolId>,
    native_targets: HashSet<Span>,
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

            // buster breakout: both sides must be window identities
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

fn fold_computed_key(e: &Expression) -> Option<String> {
    match e {
        Expression::StringLiteral(lit) => lit.value.as_str().map(str::to_string),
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
            .and_then(|c| c.as_str().map(str::to_string)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rw(js: &str) -> String {
        rewrite_globals(js)
    }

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
        // the write peek must skip comments.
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
        // ".delete" is a property access, not the operator.
        assert_eq!(rw("o.delete\nwindow.location.href"), "o.delete\n__zl.href");
    }

    #[test]
    fn document_url_reflection_renames() {
        assert_eq!(
            rw("document.URL!==location.href&&(location.href=location.href);"),
            "__zl.href!==__zl.href&&(__zl.href=__zl.href);"
        );
        assert_eq!(rw("var u = document.URL;"), "var u = __zl.href;");
        assert_eq!(rw("var u = document.documentURI;"), "var u = __zl.href;");
        // document.baseURI renames to the virtual base view.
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
        assert_eq!(rw("var d = document.domain;"), "var d = __zl.hostname;");
        assert_eq!(
            rw("document.domain===document.domain;"),
            "__zl.hostname===__zl.hostname;"
        );
        assert_eq!(rw("document.domain = 'x';"), "document.domain = 'x';");
        assert_eq!(rw("delete document.domain;"), "delete document.domain;");
        // a shadowed local document binding never renames.
        let js = "function f(document) { return document.domain; }";
        assert_eq!(rw(js), js);
    }

    #[test]
    fn document_url_writes_and_shadows_stay_native() {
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
        let js = "var q = window['loc'+'ation'].hostname;";
        assert_eq!(rw(js), js);
    }

    #[test]
    fn optional_chaining_renames() {
        assert_eq!(rw("var p = window?.location;"), "var p = __zl;");
        assert_eq!(rw("var p = location?.pathname;"), "var p = __zl?.pathname;");
        assert_eq!(rw("var p = window?.location?.href;"), "var p = __zl?.href;");
    }

    #[test]
    fn destructuring_nested_and_calls_rename() {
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
        let js = "eval('location.pathname');";
        assert_eq!(rw(js), js);
    }

    #[test]
    fn eval_call_sites_wrap_the_first_argument_only() {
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
    fn eval_wrap_window_member_calls_and_skips_the_rest() {
        let e = rewrite_eval_calls;
        // window-ish member callees wrap the first argument
        assert_eq!(e("window.eval(x);"), "window.eval(__zlRG(x));");
        assert_eq!(e("self.eval(x);"), "self.eval(__zlRG(x));");
        assert_eq!(
            e("frame.contentWindow.eval(x);"),
            "frame.contentWindow.eval(__zlRG(x));"
        );
        assert_eq!(
            e("frame.contentDocument.eval(x);"),
            "frame.contentDocument.eval(__zlRG(x));"
        );
        assert_eq!(e("window.eval(__zlRG(x));"), "window.eval(__zlRG(x));");
        // arbitrary receivers stay native
        assert_eq!(e("o.eval(x);"), "o.eval(x);");
        assert_eq!(e("a.b.eval(x);"), "a.b.eval(x);");
        // optional member call stays native
        assert_eq!(e("a.b?.eval(x);"), "a.b?.eval(x);");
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
        assert_eq!(e("window.eval(...a);"), "window.eval(...a);");
        // the eval identifier in non-call position is untouched
        assert_eq!(e("var v = eval; v(x);"), "var v = eval; v(x);");
        assert_eq!(
            e("var v = window.eval; v(x);"),
            "var v = window.eval; v(x);"
        );
    }

    #[test]
    fn eval_wrap_output_still_parses_and_composes() {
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
        assert_eq!(
            rw("var p = location.href; var o = s['loc'+'ation'].origin;"),
            "var p = __zl.href; var o = s[Symbol.for(\"__zlLocation\")].origin;"
        );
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
        assert_eq!(
            rw("(0,l.A)().location = '/x';"),
            "(0,l.A)().location = '/x';"
        );
        assert_eq!(
            rw("delete (0,l.A)().location;"),
            "delete (0,l.A)().location;"
        );
        assert_eq!(rw("(0,l.A)().location++;"), "(0,l.A)().location++;");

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
        let js = "var o = window['ori'+'gin'];";
        assert_eq!(rewrite_globals(js), js);
    }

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
        assert!(
            out.contains("e.self[Symbol.for(\"__zlLocation\")].href"),
            "read lost dispatch: {out}"
        );
    }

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
}
