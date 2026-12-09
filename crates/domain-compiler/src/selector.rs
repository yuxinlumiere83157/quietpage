//! CSS selector validation for element hiding rules.
//!
//! Selectors are parsed with Servo's `selectors` crate (MPL-2.0), the parser
//! used by Firefox's style system, and written back in canonical form. Only
//! what Chrome 111 can match in a plain stylesheet is accepted: type, class,
//! id and attribute selectors, combinators, `:not()`, `:is()`, `:where()`,
//! `:has()`, the structural pseudo-classes and a fixed set of state
//! pseudo-classes. Pseudo-elements, namespaces and nesting (`&`) are rejected.
//! Extended syntax from other blockers (`:has-text()`, `:-abp-contains()`,
//! `:xpath()`, `:style()`, …) is reported separately as procedural.

use crate::skip::SkipReason;
use cssparser::{ParseError, ParseErrorKind, Parser as CssParser, ToCss};
use precomputed_hash::PrecomputedHash;
use selectors::parser::{
    Component, NonTSPseudoClass, ParseRelative, Parser, PseudoElement, Selector, SelectorImpl,
    SelectorList, SelectorParseErrorKind,
};
use std::fmt;

/// An identifier (class, id, element or attribute name) as written in the selector.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct Ident(String);

impl<'a> From<&'a str> for Ident {
    fn from(value: &'a str) -> Self {
        Ident(value.to_owned())
    }
}

impl ToCss for Ident {
    fn to_css<W: fmt::Write>(&self, dest: &mut W) -> fmt::Result {
        cssparser::serialize_identifier(&self.0, dest)
    }
}

impl PrecomputedHash for Ident {
    fn precomputed_hash(&self) -> u32 {
        // FNV-1a; only used by the selector bloom filter, which validation never consults.
        self.0.bytes().fold(0x811c_9dc5_u32, |hash, byte| {
            (hash ^ u32::from(byte)).wrapping_mul(0x0100_0193)
        })
    }
}

/// An attribute value, serialized as a quoted string.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttrValue(String);

impl<'a> From<&'a str> for AttrValue {
    fn from(value: &'a str) -> Self {
        AttrValue(value.to_owned())
    }
}

impl ToCss for AttrValue {
    fn to_css<W: fmt::Write>(&self, dest: &mut W) -> fmt::Result {
        cssparser::serialize_string(&self.0, dest)
    }
}

/// State pseudo-classes that Chrome 111 supports and that hiding rules use.
const STATE_PSEUDO_CLASSES: [&str; 22] = [
    "active",
    "any-link",
    "checked",
    "default",
    "defined",
    "disabled",
    "enabled",
    "focus",
    "focus-visible",
    "focus-within",
    "hover",
    "in-range",
    "indeterminate",
    "invalid",
    "link",
    "optional",
    "out-of-range",
    "placeholder-shown",
    "read-only",
    "read-write",
    "required",
    "valid",
];

/// Functional pseudo-classes of other blockers' extended syntax. They cannot be
/// expressed in a stylesheet and are counted as [`SkipReason::Procedural`].
const PROCEDURAL_PSEUDO_CLASSES: [&str; 25] = [
    "-abp-contains",
    "-abp-has",
    "-abp-properties",
    "contains",
    "has-text",
    "if",
    "if-not",
    "matches-attr",
    "matches-css",
    "matches-css-after",
    "matches-css-before",
    "matches-media",
    "matches-path",
    "matches-prop",
    "min-text-length",
    "nth-ancestor",
    "others",
    "remove",
    "remove-attr",
    "remove-class",
    "shadow",
    "style",
    "upward",
    "watch-attr",
    "xpath",
];

/// A supported state pseudo-class, by its lower-case name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StatePseudoClass(&'static str);

impl ToCss for StatePseudoClass {
    fn to_css<W: fmt::Write>(&self, dest: &mut W) -> fmt::Result {
        dest.write_char(':')?;
        dest.write_str(self.0)
    }
}

impl NonTSPseudoClass for StatePseudoClass {
    fn is_active_or_hover(&self) -> bool {
        matches!(self.0, "active" | "hover")
    }

    fn is_user_action_state(&self) -> bool {
        matches!(self.0, "active" | "hover" | "focus")
    }
}

/// No pseudo-element is accepted, so this type has no values.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NoPseudoElement {}

impl ToCss for NoPseudoElement {
    fn to_css<W: fmt::Write>(&self, _dest: &mut W) -> fmt::Result {
        match *self {}
    }
}

impl PseudoElement for NoPseudoElement {}

/// The selector grammar accepted in hiding rules.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HideSelectors;

impl SelectorImpl for HideSelectors {
    type ExtraMatchingData<'a> = std::marker::PhantomData<&'a ()>;
    type AttrValue = AttrValue;
    type Identifier = Ident;
    type LocalName = Ident;
    type NamespaceUrl = Ident;
    type NamespacePrefix = Ident;
    type BorrowedLocalName = Ident;
    type BorrowedNamespaceUrl = Ident;
    type NonTSPseudoClass = StatePseudoClass;
    type PseudoElement = NoPseudoElement;
}

/// Why a selector was rejected.
#[derive(Debug)]
enum RejectKind {
    Syntax,
    Procedural,
}

impl From<SelectorParseErrorKind> for RejectKind {
    fn from(_kind: SelectorParseErrorKind) -> Self {
        RejectKind::Syntax
    }
}

struct HideParser;

impl<'i> Parser<'i> for HideParser {
    type Impl = HideSelectors;
    type Error = RejectKind;

    fn parse_is_and_where(&self) -> bool {
        true
    }

    fn parse_has(&self) -> bool {
        true
    }

    fn parse_nth_child_of(&self) -> bool {
        true
    }

    fn parse_non_ts_pseudo_class(
        &self,
        name: &str,
    ) -> Result<StatePseudoClass, ParseError<RejectKind>> {
        STATE_PSEUDO_CLASSES
            .iter()
            .find(|known| name.eq_ignore_ascii_case(known))
            .map(|known| StatePseudoClass(known))
            .ok_or_else(|| ParseError::custom(RejectKind::Syntax))
    }

    fn parse_non_ts_functional_pseudo_class(
        &self,
        name: &str,
        _parser: &mut CssParser<'i>,
        _after_part: bool,
    ) -> Result<StatePseudoClass, ParseError<RejectKind>> {
        let procedural = PROCEDURAL_PSEUDO_CLASSES
            .iter()
            .any(|known| name.eq_ignore_ascii_case(known));
        Err(ParseError::custom(if procedural {
            RejectKind::Procedural
        } else {
            RejectKind::Syntax
        }))
    }
}

/// What a page must contain for a selector to match anything.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum SelectorKey {
    /// An element with this id (lower-cased).
    Id(String),
    /// An element with this class (lower-cased).
    Class(String),
    /// No single id or class is required.
    None,
}

/// A validated selector in canonical form, with its lookup key.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct HideSelector {
    /// The selector as Chrome will parse it.
    pub css: String,
    /// The id or class that the page must contain.
    pub key: SelectorKey,
}

/// The first id, else the first class, of the rightmost compound selector that
/// has one. Ids and classes inside `:not()`, `:is()`, `:has()` and the like are
/// not required for a match and are not considered. Keys are lower-cased:
/// quirks-mode pages match ids and classes case-insensitively, so lookups by key
/// must be at least as broad as the stylesheet.
fn selector_key(selector: &Selector<HideSelectors>) -> SelectorKey {
    let mut iter = selector.iter();
    loop {
        let (mut id, mut class) = (None, None);
        for component in &mut iter {
            match component {
                Component::ID(ident) => {
                    id.get_or_insert(ident);
                }
                Component::Class(ident) => {
                    class.get_or_insert(ident);
                }
                _ => {}
            }
        }
        if let Some(Ident(id)) = id {
            return SelectorKey::Id(id.to_lowercase());
        }
        if let Some(Ident(class)) = class {
            return SelectorKey::Class(class.to_lowercase());
        }
        if iter.next_sequence().is_none() {
            return SelectorKey::None;
        }
    }
}

/// Splits a selector list at its top-level commas (outside strings, brackets
/// and parentheses), so that each selector is validated on its own.
fn split_selector_list(text: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let (mut depth, mut quote, mut escaped, mut start) = (0usize, None, false, 0usize);
    for (index, ch) in text.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        match ch {
            '\\' => escaped = true,
            '"' | '\'' if quote.is_none() => quote = Some(ch),
            _ if quote == Some(ch) => quote = None,
            _ if quote.is_some() => {}
            '(' | '[' => depth += 1,
            ')' | ']' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => {
                parts.push(&text[start..index]);
                start = index + 1;
            }
            _ => {}
        }
    }
    parts.push(&text[start..]);
    parts
}

/// Validates one selector. `Err` is [`SkipReason::Procedural`] for extended
/// syntax and [`SkipReason::InvalidSelector`] for everything else.
pub fn parse_hide_selector(text: &str) -> Result<HideSelector, SkipReason> {
    let text = text.trim();
    if text.is_empty() || text.contains(['{', '}']) || text.contains("/*") {
        return Err(SkipReason::InvalidSelector);
    }
    let mut parser = CssParser::new(text);
    let parsed =
        SelectorList::parse(&HideParser, &mut parser, ParseRelative::No).and_then(|list| {
            parser
                .expect_exhausted()
                .map(|()| list)
                .map_err(|_| ParseError::custom(RejectKind::Syntax))
        });
    match parsed {
        Ok(list) if list.len() == 1 => {
            let selector = &list.slice()[0];
            Ok(HideSelector {
                css: selector.to_css_string(),
                key: selector_key(selector),
            })
        }
        Ok(_) => Err(SkipReason::InvalidSelector),
        Err(ParseError {
            kind: ParseErrorKind::Custom(RejectKind::Procedural),
            ..
        }) => Err(SkipReason::Procedural),
        Err(_) => Err(SkipReason::InvalidSelector),
    }
}

/// Validates every selector of a (possibly comma-separated) rule. One result
/// per selector, so an invalid selector does not discard the others.
pub fn parse_hide_selectors(text: &str) -> Vec<Result<HideSelector, SkipReason>> {
    split_selector_list(text)
        .into_iter()
        .map(parse_hide_selector)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn css(text: &str) -> String {
        parse_hide_selector(text).unwrap().css
    }

    fn key(text: &str) -> SelectorKey {
        parse_hide_selector(text).unwrap().key
    }

    #[test]
    fn accepts_and_canonicalizes_plain_css() {
        assert_eq!(css("#ad_300"), "#ad_300");
        assert_eq!(css(".ad-banner"), ".ad-banner");
        assert_eq!(
            css("div.ad > a[href^='https://ads.']"),
            "div.ad > a[href^=\"https://ads.\"]"
        );
        assert_eq!(css("AD-SLOT"), "AD-SLOT");
        assert_eq!(css("#\\31 280_adv"), "#\\31 280_adv");
        assert_eq!(css(".box:has(> .sponsored)"), ".box:has(> .sponsored)");
        assert_eq!(
            css("li:not(.keep):nth-child(2n+1)"),
            "li:not(.keep):nth-child(2n+1)"
        );
        assert_eq!(
            css(":is(aside, section) .promo"),
            ":is(aside, section) .promo"
        );
        assert_eq!(css("a:HOVER"), "a:hover");
    }

    #[test]
    fn rejects_what_a_stylesheet_cannot_match() {
        for bad in [
            "",
            "div{",
            "a /* x */",
            "div::before",
            "svg|rect",
            "& .x",
            ":unknown-state",
            "div:lang(en)",
            "[",
            ".a .",
            "#1x",
        ] {
            assert_eq!(
                parse_hide_selector(bad),
                Err(SkipReason::InvalidSelector),
                "{bad}"
            );
        }
    }

    #[test]
    fn reports_extended_syntax_as_procedural() {
        for procedural in [
            "div:has-text(Sponsored)",
            ".x:-abp-contains(Ad)",
            ".card:has(span:has-text(Promoted))",
            "div:style(display: none)",
            "html:xpath(//div)",
            ".x:upward(2)",
            ".x:matches-css(display: block)",
        ] {
            assert_eq!(
                parse_hide_selector(procedural),
                Err(SkipReason::Procedural),
                "{procedural}"
            );
        }
    }

    #[test]
    fn keys_on_the_rightmost_compound_with_an_id_or_class() {
        assert_eq!(key("#Ad_300"), SelectorKey::Id("ad_300".into()));
        assert_eq!(key("div#top.ad"), SelectorKey::Id("top".into()));
        assert_eq!(
            key("div.ad > span.label"),
            SelectorKey::Class("label".into())
        );
        assert_eq!(
            key(".wrap > a[href*=ads]"),
            SelectorKey::Class("wrap".into())
        );
        assert_eq!(key("a[href*=ads]"), SelectorKey::None);
        assert_eq!(key(":not(.x) > div"), SelectorKey::None);
        assert_eq!(key("div:has(.sponsored)"), SelectorKey::None);
        assert_eq!(key(".\\[\\&_x\\]"), SelectorKey::Class("[&_x]".into()));
    }

    #[test]
    fn splits_lists_so_one_bad_selector_keeps_the_rest() {
        let parsed = parse_hide_selectors(".a, div:has-text(x), [title=\"a,b\"], ::before");
        assert_eq!(parsed.len(), 4);
        assert_eq!(parsed[0].as_ref().unwrap().css, ".a");
        assert_eq!(parsed[1], Err(SkipReason::Procedural));
        assert_eq!(parsed[2].as_ref().unwrap().css, "[title=\"a,b\"]");
        assert_eq!(parsed[3], Err(SkipReason::InvalidSelector));
    }
}
