//! Why an Adblock Plus line was not compiled, and per-reason counters.

use serde::Serialize;
use std::fmt;

/// The reason an Adblock Plus rule line was skipped.
///
/// Every non-comment line of an ABP list either contributes to the output or
/// is counted under exactly one of these reasons. Counting and reporting go
/// through exhaustive `match`es, so adding a variant is a compile error until
/// [`SkipCounts`] and the report learn about it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum SkipReason {
    /// Element hiding or scriptlet rule (`##`, `#@#`, `#?#`, `#$#`, …), in a network rule pass.
    Cosmetic,
    /// An `@@` exception that is not a whole-host third-party allow.
    Exception,
    /// An `@@||host/path…` exception. Path exceptions are counted but not
    /// compiled; blocks on an overlapping host are skipped as [`SkipReason::ExceptionConflict`].
    PathException,
    /// A path rule outside the compiled `||host/path` form (`||host^*/ads/`), or
    /// one using a `|` anchor that DNR `urlFilter` cannot express.
    PathRule,
    /// A `||host/path` rule whose URL pattern contains non-ASCII characters,
    /// which DNR `urlFilter` does not accept.
    NonAsciiUrlFilter,
    /// A rule restricted to initiating sites with `domain=`.
    DomainScoped,
    /// A rule with an option the compiler does not translate (`popup`, `document`, `important`, `csp=`, `~third-party`, …).
    UnsupportedOption,
    /// A rule with a negated resource type (`$~image`).
    NegatedType,
    /// A rule with an option that is neither a known ABP resource type nor a known option (`$webrtc`, `$xhr`).
    UnknownType,
    /// A typed or path block whose host overlaps a narrower `@@` network exception of the same list (path or `domain=`); compiling it without the exception would over-block.
    ExceptionConflict,
    /// A `/regex/` rule.
    Regex,
    /// A URL pattern that is not anchored to a host (`/ads/*`, `-banner.`, `||ad*.test^`, …).
    GenericPattern,
    /// A host rule whose host is not a valid domain.
    InvalidDomain,
    /// A host or path rule with an empty option list, embedded whitespace or
    /// control characters, or (path rules) several `$` so that the options are ambiguous.
    Malformed,
    /// An element hiding rule in extended syntax that a stylesheet cannot express
    /// (`#?#`, `:has-text()`, `:-abp-contains()`, `:xpath()`, `:style()`, …).
    Procedural,
    /// A rule that runs script or injects styles (`#$#`, `#%#`, `##+js(…)`,
    /// `##selector {property: value}`).
    Scriptlet,
    /// An element hiding selector that is not valid CSS, or uses something a
    /// stylesheet cannot match (pseudo-elements, namespaces, unknown pseudo-classes).
    /// Counted per selector, so one rule with several selectors can count more than once.
    InvalidSelector,
}

impl SkipReason {
    /// Every reason, in report order.
    pub const ALL: [SkipReason; 17] = [
        SkipReason::Cosmetic,
        SkipReason::Exception,
        SkipReason::PathException,
        SkipReason::PathRule,
        SkipReason::NonAsciiUrlFilter,
        SkipReason::DomainScoped,
        SkipReason::UnsupportedOption,
        SkipReason::NegatedType,
        SkipReason::UnknownType,
        SkipReason::ExceptionConflict,
        SkipReason::Regex,
        SkipReason::GenericPattern,
        SkipReason::InvalidDomain,
        SkipReason::Malformed,
        SkipReason::Procedural,
        SkipReason::Scriptlet,
        SkipReason::InvalidSelector,
    ];

    /// Stable camelCase key used in the JSON report.
    ///
    /// ```
    /// use domain_compiler::SkipReason;
    ///
    /// assert_eq!(SkipReason::PathRule.key(), "pathRule");
    /// ```
    pub fn key(self) -> &'static str {
        match self {
            SkipReason::Cosmetic => "cosmetic",
            SkipReason::Exception => "exception",
            SkipReason::PathException => "pathException",
            SkipReason::PathRule => "pathRule",
            SkipReason::NonAsciiUrlFilter => "nonAsciiUrlFilter",
            SkipReason::DomainScoped => "domainScoped",
            SkipReason::UnsupportedOption => "unsupportedOption",
            SkipReason::NegatedType => "negatedType",
            SkipReason::UnknownType => "unknownType",
            SkipReason::ExceptionConflict => "exceptionConflict",
            SkipReason::Regex => "regex",
            SkipReason::GenericPattern => "genericPattern",
            SkipReason::InvalidDomain => "invalidDomain",
            SkipReason::Malformed => "malformed",
            SkipReason::Procedural => "procedural",
            SkipReason::Scriptlet => "scriptlet",
            SkipReason::InvalidSelector => "invalidSelector",
        }
    }
}

impl fmt::Display for SkipReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.key())
    }
}

/// One counter per [`SkipReason`]; serializes with a fixed key order.
///
/// ```
/// use domain_compiler::{SkipCounts, SkipReason};
///
/// let mut counts = SkipCounts::default();
/// counts.record(SkipReason::Regex);
/// counts.record(SkipReason::Regex);
/// assert_eq!(counts.get(SkipReason::Regex), 2);
/// assert_eq!(counts.total(), 2);
/// ```
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkipCounts {
    cosmetic: u64,
    exception: u64,
    path_exception: u64,
    path_rule: u64,
    non_ascii_url_filter: u64,
    domain_scoped: u64,
    unsupported_option: u64,
    negated_type: u64,
    unknown_type: u64,
    exception_conflict: u64,
    regex: u64,
    generic_pattern: u64,
    invalid_domain: u64,
    malformed: u64,
    procedural: u64,
    scriptlet: u64,
    invalid_selector: u64,
}

impl SkipCounts {
    fn slot(&mut self, reason: SkipReason) -> &mut u64 {
        match reason {
            SkipReason::Cosmetic => &mut self.cosmetic,
            SkipReason::Exception => &mut self.exception,
            SkipReason::PathException => &mut self.path_exception,
            SkipReason::PathRule => &mut self.path_rule,
            SkipReason::NonAsciiUrlFilter => &mut self.non_ascii_url_filter,
            SkipReason::DomainScoped => &mut self.domain_scoped,
            SkipReason::UnsupportedOption => &mut self.unsupported_option,
            SkipReason::NegatedType => &mut self.negated_type,
            SkipReason::UnknownType => &mut self.unknown_type,
            SkipReason::ExceptionConflict => &mut self.exception_conflict,
            SkipReason::Regex => &mut self.regex,
            SkipReason::GenericPattern => &mut self.generic_pattern,
            SkipReason::InvalidDomain => &mut self.invalid_domain,
            SkipReason::Malformed => &mut self.malformed,
            SkipReason::Procedural => &mut self.procedural,
            SkipReason::Scriptlet => &mut self.scriptlet,
            SkipReason::InvalidSelector => &mut self.invalid_selector,
        }
    }

    /// Counts one skipped line.
    pub fn record(&mut self, reason: SkipReason) {
        *self.slot(reason) += 1;
    }

    /// The count for one reason.
    pub fn get(&self, reason: SkipReason) -> u64 {
        match reason {
            SkipReason::Cosmetic => self.cosmetic,
            SkipReason::Exception => self.exception,
            SkipReason::PathException => self.path_exception,
            SkipReason::PathRule => self.path_rule,
            SkipReason::NonAsciiUrlFilter => self.non_ascii_url_filter,
            SkipReason::DomainScoped => self.domain_scoped,
            SkipReason::UnsupportedOption => self.unsupported_option,
            SkipReason::NegatedType => self.negated_type,
            SkipReason::UnknownType => self.unknown_type,
            SkipReason::ExceptionConflict => self.exception_conflict,
            SkipReason::Regex => self.regex,
            SkipReason::GenericPattern => self.generic_pattern,
            SkipReason::InvalidDomain => self.invalid_domain,
            SkipReason::Malformed => self.malformed,
            SkipReason::Procedural => self.procedural,
            SkipReason::Scriptlet => self.scriptlet,
            SkipReason::InvalidSelector => self.invalid_selector,
        }
    }

    /// Sum over all reasons.
    pub fn total(&self) -> u64 {
        SkipReason::ALL.iter().map(|&reason| self.get(reason)).sum()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Exhaustive by construction: a new variant fails to compile here until it
    /// is given a position, and the assertion below then forces it into `ALL`.
    fn ordinal(reason: SkipReason) -> usize {
        match reason {
            SkipReason::Cosmetic => 0,
            SkipReason::Exception => 1,
            SkipReason::PathException => 2,
            SkipReason::PathRule => 3,
            SkipReason::NonAsciiUrlFilter => 4,
            SkipReason::DomainScoped => 5,
            SkipReason::UnsupportedOption => 6,
            SkipReason::NegatedType => 7,
            SkipReason::UnknownType => 8,
            SkipReason::ExceptionConflict => 9,
            SkipReason::Regex => 10,
            SkipReason::GenericPattern => 11,
            SkipReason::InvalidDomain => 12,
            SkipReason::Malformed => 13,
            SkipReason::Procedural => 14,
            SkipReason::Scriptlet => 15,
            SkipReason::InvalidSelector => 16,
        }
    }

    #[test]
    fn all_lists_every_reason_once_in_report_order() {
        for (index, reason) in SkipReason::ALL.iter().enumerate() {
            assert_eq!(ordinal(*reason), index, "{reason}");
        }
    }

    #[test]
    fn counts_serialize_with_fixed_keys_in_report_order() {
        let mut counts = SkipCounts::default();
        for (n, reason) in SkipReason::ALL.iter().enumerate() {
            for _ in 0..=n {
                counts.record(*reason);
            }
        }
        let json = serde_json::to_string(&counts).unwrap();
        let keys: Vec<String> = SkipReason::ALL
            .iter()
            .enumerate()
            .map(|(n, reason)| format!("\"{}\":{}", reason.key(), n + 1))
            .collect();
        assert_eq!(json, format!("{{{}}}", keys.join(",")));
    }
}
