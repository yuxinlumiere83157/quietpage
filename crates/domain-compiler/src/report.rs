//! Machine-readable compile report (`--report PATH`).
//!
//! Every type here derives `Serialize` with fields in a fixed order and contains
//! no maps, timestamps or absolute paths, so the same inputs always produce the
//! same report bytes.

use crate::cosmetic::CosmeticReport;
use crate::params::ParamsReport;
use crate::strict::StrictReport;
use crate::{
    dnr::{DnrRule, RuleAction},
    domain::Domain,
    skip::SkipCounts,
    source::{ParsedSource, SourceKind},
};
use serde::Serialize;
use std::collections::BTreeSet;

/// Counters for one input list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceReport {
    /// Display name of the input (file name, no directories).
    pub name: String,
    /// Syntax the input was parsed with.
    pub format: SourceKind,
    /// Physical lines in the input.
    pub total_lines: u64,
    /// Lines that produced a whole-host block entry (duplicates included).
    pub accepted_lines: u64,
    /// Distinct hosts removed by a whole-host `@@` exception of the same list.
    pub exception_deducted: u64,
    /// Lines that produced a resource-type-restricted block (duplicates included).
    pub typed_lines: u64,
    /// Typed lines dropped by a whole-host `@@` exception of the same list.
    pub typed_exception_deducted: u64,
    /// Lines that produced a `||host/path` block (duplicates included).
    pub path_lines: u64,
    /// Path lines dropped by a whole-host `@@` exception of the same list.
    pub path_exception_deducted: u64,
    /// Distinct whole-host blocks left after exceptions.
    pub distinct_hosts: u64,
    /// Of `distinct_hosts`, those not emitted because an ancestor in the merged
    /// set (from any list) already covers them.
    pub parent_covered: u64,
    /// Of `distinct_hosts`, those emitted in `requestDomains`. A host listed by
    /// several inputs is counted as kept by each of them.
    pub kept: u64,
    /// Sum of `skipped`.
    pub skipped_total: u64,
    /// Rule lines that were not compiled, by reason.
    pub skipped: SkipCounts,
}

/// What happened to the resource-type-restricted blocks of all lists.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TypedReport {
    /// Distinct (condition, host) pairs after merging all lists.
    pub candidates: u64,
    /// Dropped: the whole-domain rules already block every request they match.
    pub covered_by_domain_rules: u64,
    /// Kept with the whole-domain types removed from their type set.
    pub types_narrowed: u64,
    /// Dropped: a parent (or the host itself) is in a group that covers them.
    pub parent_covered: u64,
    /// Emitted hosts.
    pub kept: u64,
    /// Emitted typed rules.
    pub rules: u64,
}

/// What happened to the `||host/path` blocks of all lists.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathReport {
    /// Distinct filters after merging all lists.
    pub candidates: u64,
    /// Dropped: the whole-domain rules already block every request they match.
    pub covered_by_domain_rules: u64,
    /// Emitted `urlFilter` rules (one per filter).
    pub rules: u64,
}

/// Counters for the emitted ruleset.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputReport {
    /// All rules.
    pub rules: u64,
    /// Rules with `action.type == "block"`.
    pub block_rules: u64,
    /// Rules with `action.type == "allow"`.
    pub allow_rules: u64,
    /// Distinct hosts in the `requestDomains` of all block rules.
    pub request_domains: u64,
    /// Entries in `excludedRequestDomains` over all rules.
    pub excluded_request_domains: u64,
    /// Resource-type-restricted blocks.
    pub typed: TypedReport,
    /// `||host/path` blocks.
    pub path: PathReport,
}

/// The full report: one entry per input, in input order, then output totals.
///
/// ```
/// use domain_compiler::{SourceText, compile_with_report};
///
/// let lists = [
///     SourceText::new("domains.txt", "#TOTAL_LINES=2\nads.test\ncdn.ads.test"),
///     SourceText::new("easylist.txt", "[Adblock Plus 2.0]\n||ads.test^\n||x.test/ad.js"),
/// ];
/// let compiled = compile_with_report(&lists, &[]).unwrap();
/// let plain = &compiled.report.sources[0];
/// assert_eq!((plain.distinct_hosts, plain.kept, plain.parent_covered), (2, 1, 1));
/// assert_eq!(compiled.report.sources[1].path_lines, 1);
/// assert_eq!(compiled.report.output.path.rules, 1);
/// assert_eq!(compiled.report.output.request_domains, 1);
/// ```
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompileReport {
    /// Per-input counters, in the order the inputs were given.
    pub sources: Vec<SourceReport>,
    /// Totals over the emitted rules.
    pub output: OutputReport,
    /// Element hiding counters, when the element hiding rules were compiled too.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cosmetic: Option<CosmeticReport>,
    /// Strict blocking counters, when the strict blocking hosts were compiled too.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strict: Option<StrictReport>,
    /// Tracking parameter counters, when the `$removeparam` rules were compiled too.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<ParamsReport>,
}

pub(crate) fn count(n: usize) -> u64 {
    u64::try_from(n).unwrap_or(u64::MAX)
}

impl OutputReport {
    /// Tallies `rules`; `typed` and `path` are left at zero for the caller to fill in.
    pub fn from_rules(rules: &[DnrRule]) -> Self {
        let mut report = OutputReport {
            rules: count(rules.len()),
            block_rules: 0,
            allow_rules: 0,
            request_domains: 0,
            excluded_request_domains: 0,
            typed: TypedReport::default(),
            path: PathReport::default(),
        };
        for rule in rules {
            match rule.action.kind {
                RuleAction::Block => report.block_rules += 1,
                RuleAction::Allow => report.allow_rules += 1,
            }
            report.excluded_request_domains += count(rule.condition.excluded_request_domains.len());
        }
        report.request_domains = count(emitted_hosts(rules).len());
        report
    }
}

/// Distinct hosts in the `requestDomains` of block rules.
pub(crate) fn emitted_hosts(rules: &[DnrRule]) -> BTreeSet<&Domain> {
    rules
        .iter()
        .filter(|rule| match rule.action.kind {
            RuleAction::Block => true,
            RuleAction::Allow => false,
        })
        .flat_map(|rule| rule.condition.request_domains.iter())
        .collect()
}

impl SourceReport {
    /// Counters for `source`, given the hosts emitted by the whole compilation.
    pub(crate) fn new(source: &ParsedSource, emitted: &BTreeSet<&Domain>) -> Self {
        let kept = count(
            source
                .blocked
                .iter()
                .filter(|host| emitted.contains(host))
                .count(),
        );
        let distinct_hosts = count(source.blocked.len());
        SourceReport {
            name: source.name.clone(),
            format: source.kind,
            total_lines: source.stats.total_lines,
            accepted_lines: source.stats.accepted_lines,
            exception_deducted: source.stats.exception_deducted,
            typed_lines: source.stats.typed_lines,
            typed_exception_deducted: source.stats.typed_exception_deducted,
            path_lines: source.stats.path_lines,
            path_exception_deducted: source.stats.path_exception_deducted,
            distinct_hosts,
            parent_covered: distinct_hosts - kept,
            kept,
            skipped_total: source.stats.skipped.total(),
            skipped: source.stats.skipped,
        }
    }
}

impl CompileReport {
    /// One human-readable line for build logs.
    ///
    /// ```
    /// use domain_compiler::{SourceText, compile_with_report};
    ///
    /// let lists = [SourceText::new("easylist.txt", "[Adblock Plus 2.0]\n||ads.test^\n/banner/*")];
    /// let compiled = compile_with_report(&lists, &[]).unwrap();
    /// assert_eq!(
    ///     compiled.report.summary(),
    ///     "1 rules (1 block, 0 allow; 0 typed rules for 0 hosts; 0 path rules), 1 request domains; easylist.txt: 1 kept, 0 parent-covered, 0 @@-deducted, 1 skipped",
    /// );
    /// ```
    pub fn summary(&self) -> String {
        let output = &self.output;
        let sources: Vec<String> = self
            .sources
            .iter()
            .map(|s| {
                format!(
                    "{}: {} kept, {} parent-covered, {} @@-deducted, {} skipped",
                    s.name, s.kept, s.parent_covered, s.exception_deducted, s.skipped_total
                )
            })
            .collect();
        let cosmetic = self.cosmetic.as_ref().map_or_else(String::new, |report| {
            let o = &report.output;
            let skipped: u64 = report.sources.iter().map(|s| s.skipped_total).sum();
            format!(
                "; element hiding: {} generic ({} keyed), {} site selectors on {} sites, {} exceptions, {} generichide, {} elemhide, {} skipped",
                o.generic_selectors, o.generic_keyed, o.site_selectors, o.sites, o.site_exceptions,
                o.generic_hide_sites, o.elem_hide_sites, skipped
            )
        });
        format!(
            "{} rules ({} block, {} allow; {} typed rules for {} hosts; {} path rules), {} request domains; {}{}{}",
            output.rules,
            output.block_rules,
            output.allow_rules,
            output.typed.rules,
            output.typed.kept,
            output.path.rules,
            output.request_domains,
            sources.join("; "),
            cosmetic,
            self.strict
                .as_ref()
                .map_or_else(String::new, |report| format!("; {}", report.summary()))
        )
    }
}

#[cfg(test)]
mod tests {
    use crate::{SourceText, compile, compile_with_report, parse_scoped_exceptions};

    const PLAIN: &str = "#TOTAL_LINES=3\nads.test\ncdn.ads.test\nshared.test";
    const ABP: &str = "[Adblock Plus 2.0]\n! comment\n||shared.test^\n||sub.shared.test^$3p\n||gone.test^\n@@||gone.test^\n||parent.test^\n@@||good.parent.test^\n||x.test/ad.js\nexample.test##.ad";

    fn lists() -> [SourceText<'static>; 2] {
        [
            SourceText::new("domains.txt", PLAIN),
            SourceText::new("easylist.txt", ABP),
        ]
    }

    #[test]
    fn report_counts_per_source_and_output() {
        let exceptions = parse_scoped_exceptions(
            "e.json",
            r#"[{"initiatorDomain": "site.test", "requestDomain": "ads.test", "resourceTypes": ["image"]}]"#,
        )
        .unwrap();
        let compiled = compile_with_report(&lists(), &exceptions).unwrap();
        let [plain, abp] = &compiled.report.sources[..] else {
            panic!("two sources")
        };

        assert_eq!(
            (
                plain.total_lines,
                plain.accepted_lines,
                plain.distinct_hosts,
                plain.kept,
                plain.parent_covered
            ),
            (4, 3, 3, 2, 1)
        );
        assert_eq!(plain.skipped_total, 0);

        assert_eq!(
            (abp.total_lines, abp.accepted_lines, abp.exception_deducted),
            (10, 4, 1)
        );
        // shared.test, sub.shared.test, parent.test survive the @@ deduction.
        assert_eq!(
            (abp.distinct_hosts, abp.kept, abp.parent_covered),
            (3, 2, 1)
        );
        // Only the cosmetic line is skipped; `||x.test/ad.js` is a path rule.
        assert_eq!(abp.skipped_total, 1);
        assert_eq!((abp.path_lines, abp.path_exception_deducted), (1, 0));

        let output = compiled.report.output;
        assert_eq!(
            (output.rules, output.block_rules, output.allow_rules),
            (4, 3, 1)
        );
        assert_eq!(
            (
                output.path.candidates,
                output.path.covered_by_domain_rules,
                output.path.rules
            ),
            (1, 0, 1)
        );
        assert_eq!(
            (output.request_domains, output.excluded_request_domains),
            (3, 1)
        );
    }

    #[test]
    fn report_json_has_fixed_key_order() {
        let compiled = compile_with_report(&lists(), &[]).unwrap();
        let json = serde_json::to_string(&compiled.report).unwrap();
        let expected = concat!(
            r#"{"sources":[{"name":"domains.txt","format":"plainDomains","totalLines":4,"acceptedLines":3,"#,
            r#""exceptionDeducted":0,"typedLines":0,"typedExceptionDeducted":0,"pathLines":0,"#,
            r#""pathExceptionDeducted":0,"distinctHosts":3,"parentCovered":1,"kept":2,"skippedTotal":0,"#,
            r#""skipped":{"cosmetic":0,"exception":0,"pathException":0,"pathRule":0,"nonAsciiUrlFilter":0,"#,
            r#""domainScoped":0,"unsupportedOption":0,"negatedType":0,"unknownType":0,"#,
            r#""exceptionConflict":0,"regex":0,"genericPattern":0,"invalidDomain":0,"malformed":0,"procedural":0,"scriptlet":0,"invalidSelector":0}},"#,
            r#"{"name":"easylist.txt","format":"adblockPlus","totalLines":10,"acceptedLines":4,"#,
            r#""exceptionDeducted":1,"typedLines":0,"typedExceptionDeducted":0,"pathLines":1,"#,
            r#""pathExceptionDeducted":0,"distinctHosts":3,"parentCovered":1,"kept":2,"skippedTotal":1,"#,
            r#""skipped":{"cosmetic":1,"exception":0,"pathException":0,"pathRule":0,"nonAsciiUrlFilter":0,"#,
            r#""domainScoped":0,"unsupportedOption":0,"negatedType":0,"unknownType":0,"#,
            r#""exceptionConflict":0,"regex":0,"genericPattern":0,"invalidDomain":0,"malformed":0,"procedural":0,"scriptlet":0,"invalidSelector":0}}],"#,
            r#""output":{"rules":3,"blockRules":3,"allowRules":0,"requestDomains":3,"excludedRequestDomains":1,"#,
            r#""typed":{"candidates":0,"coveredByDomainRules":0,"typesNarrowed":0,"parentCovered":0,"kept":0,"rules":0},"#,
            r#""path":{"candidates":1,"coveredByDomainRules":0,"rules":1}}}"#,
        );
        assert_eq!(json, expected);
    }

    #[test]
    fn report_never_changes_the_rules() {
        let compiled = compile_with_report(&lists(), &[]).unwrap();
        assert_eq!(compiled.rules, compile(&lists(), &[]).unwrap());
    }
}
