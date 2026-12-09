//! Plain one-host-per-line lists (the anti-AD format).

use crate::{
    domain::Domain,
    error::CompileError,
    source::{ListSource, ParsedSource, SourceKind, SourceStats, SourceText},
};
use std::collections::{BTreeMap, BTreeSet};

/// A plain host list: one host per line, `#` comments, and an optional
/// `#TOTAL_LINES=N` header that must equal the number of host lines.
///
/// Plain lists are trusted inputs, so any invalid line fails the whole build
/// instead of being skipped.
///
/// ```
/// use domain_compiler::{ListSource, PlainDomainList, SourceText};
///
/// let list = PlainDomainList::new(SourceText::new("domains.txt", "#TOTAL_LINES=2\nb.test\nA.test\n"));
/// let parsed = list.parse().unwrap();
/// assert_eq!(parsed.blocked.len(), 2);
///
/// let truncated = PlainDomainList::new(SourceText::new("domains.txt", "#TOTAL_LINES=3\na.test\n"));
/// assert!(truncated.parse().is_err());
/// ```
#[derive(Debug, Clone, Copy)]
pub struct PlainDomainList<'a> {
    input: SourceText<'a>,
}

impl<'a> PlainDomainList<'a> {
    /// Wraps a plain list text.
    pub fn new(input: SourceText<'a>) -> Self {
        PlainDomainList { input }
    }
}

impl ListSource for PlainDomainList<'_> {
    fn kind(&self) -> SourceKind {
        SourceKind::PlainDomains
    }

    fn parse(&self) -> Result<ParsedSource, CompileError> {
        let name = self.input.name;
        let mut blocked = BTreeSet::new();
        let mut stats = SourceStats::default();
        let mut expected = None;

        for (index, line) in self.input.text.lines().enumerate() {
            stats.total_lines += 1;
            let line = line.trim();
            if let Some(total) = line.strip_prefix("#TOTAL_LINES=") {
                let total =
                    total
                        .parse::<usize>()
                        .map_err(|_| CompileError::InvalidTotalLines {
                            source: name.to_owned(),
                            line: index + 1,
                        })?;
                expected = Some(total);
            }
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let host = Domain::try_from(line).map_err(|reason| CompileError::InvalidDomain {
                source: name.to_owned(),
                line: index + 1,
                value: line.to_owned(),
                reason,
            })?;
            stats.accepted_lines += 1;
            blocked.insert(host);
        }

        let actual = usize::try_from(stats.accepted_lines).unwrap_or(usize::MAX);
        if actual == 0 || expected.is_some_and(|n| n != actual) {
            return Err(CompileError::IncompleteList {
                source: name.to_owned(),
                expected,
                actual,
            });
        }
        Ok(ParsedSource {
            name: name.to_owned(),
            kind: SourceKind::PlainDomains,
            blocked,
            exclusions: BTreeSet::new(),
            typed: BTreeMap::new(),
            paths: BTreeSet::new(),
            stats,
        })
    }
}
