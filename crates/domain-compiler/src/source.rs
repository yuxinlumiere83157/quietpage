//! Input lists and the trait that turns them into host sets.

use crate::{
    abp::AbpList,
    dnr::{PathFilter, TypedCondition},
    domain::Domain,
    error::CompileError,
    plain::PlainDomainList,
    skip::SkipCounts,
};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

/// A named input list borrowed from the caller.
///
/// `name` is only used for error messages and the compile report; callers
/// usually pass the file name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SourceText<'a> {
    /// Display name (usually the file name).
    pub name: &'a str,
    /// Full text of the list.
    pub text: &'a str,
}

impl<'a> SourceText<'a> {
    /// Wraps a borrowed list text.
    pub fn new(name: &'a str, text: &'a str) -> Self {
        SourceText { name, text }
    }
}

/// The syntax an input list was parsed with.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SourceKind {
    /// One host per line, `#` comments, optional `#TOTAL_LINES=` header.
    PlainDomains,
    /// Adblock Plus filter syntax, detected by an `[Adblock Plus` header.
    AdblockPlus,
}

/// Line and domain counters gathered while parsing one input.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SourceStats {
    /// Physical lines in the input.
    pub total_lines: u64,
    /// Lines that produced a whole-host block entry (before de-duplication).
    pub accepted_lines: u64,
    /// Distinct hosts removed because a whole-host `@@` exception in the same list covers them.
    pub exception_deducted: u64,
    /// Lines that produced a resource-type-restricted block (before de-duplication).
    pub typed_lines: u64,
    /// Typed lines dropped because a whole-host `@@` exception in the same list covers their host.
    pub typed_exception_deducted: u64,
    /// Lines that produced a `||host/path` block (before de-duplication).
    pub path_lines: u64,
    /// Path lines dropped because a whole-host `@@` exception in the same list covers their host.
    pub path_exception_deducted: u64,
    /// Rule lines that were not compiled, by reason (always zero for plain lists).
    pub skipped: SkipCounts,
}

/// The result of parsing one input list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedSource {
    /// Display name of the input.
    pub name: String,
    /// Syntax the input was parsed with.
    pub kind: SourceKind,
    /// Hosts blocked as whole domains (third-party, default resource types).
    pub blocked: BTreeSet<Domain>,
    /// Subdomains that a whole-host `@@` exception carves out of a blocked parent in this list.
    pub exclusions: BTreeSet<Domain>,
    /// Resource-type-restricted blocks, grouped by condition (empty for plain lists).
    pub typed: BTreeMap<TypedCondition, BTreeSet<Domain>>,
    /// `||host/path` blocks (empty for plain lists).
    pub paths: BTreeSet<PathFilter>,
    /// Counters for the compile report.
    pub stats: SourceStats,
}

impl ParsedSource {
    /// True if this list alone blocks `host`: some blocked entry covers it and no
    /// exclusion of this list covers it.
    pub fn effectively_blocks(&self, host: &Domain) -> bool {
        (self.blocked.contains(host) || host.has_ancestor_in(&self.blocked))
            && !self.exclusions.contains(host)
            && !host.has_ancestor_in(&self.exclusions)
    }
}

/// A list syntax the compiler understands.
///
/// Implemented by [`PlainDomainList`] and [`AbpList`]; [`parse_source`] picks the
/// implementation from the list header.
pub trait ListSource {
    /// The syntax this implementation parses.
    fn kind(&self) -> SourceKind;

    /// Parses the whole list.
    fn parse(&self) -> Result<ParsedSource, CompileError>;
}

/// Picks the parser for `input` from its first non-blank line: `[Adblock Plus …]`
/// selects [`AbpList`], anything else [`PlainDomainList`].
///
/// ```
/// use domain_compiler::{SourceKind, SourceText, detect_source};
///
/// let abp = detect_source(SourceText::new("easylist.txt", "\n[Adblock Plus 2.0]\n||ads.test^")).unwrap();
/// assert_eq!(abp.kind(), SourceKind::AdblockPlus);
/// let plain = detect_source(SourceText::new("domains.txt", "ads.test")).unwrap();
/// assert_eq!(plain.kind(), SourceKind::PlainDomains);
/// assert!(detect_source(SourceText::new("empty.txt", " \n\n")).is_err());
/// ```
pub fn detect_source<'a>(input: SourceText<'a>) -> Result<Box<dyn ListSource + 'a>, CompileError> {
    let first = input
        .text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .ok_or_else(|| CompileError::EmptySource {
            source: input.name.to_owned(),
        })?;
    if first.starts_with("[Adblock Plus") {
        Ok(Box::new(AbpList::new(input)))
    } else {
        Ok(Box::new(PlainDomainList::new(input)))
    }
}

/// Detects the syntax of `input` and parses it.
///
/// ```
/// use domain_compiler::{SourceText, parse_source};
///
/// let parsed = parse_source(SourceText::new("domains.txt", "#TOTAL_LINES=2\nAds.test\nx.ads.test")).unwrap();
/// let hosts: Vec<&str> = parsed.blocked.iter().map(|d| d.as_str()).collect();
/// assert_eq!(hosts, ["ads.test", "x.ads.test"]);
/// ```
pub fn parse_source(input: SourceText<'_>) -> Result<ParsedSource, CompileError> {
    detect_source(input)?.parse()
}
