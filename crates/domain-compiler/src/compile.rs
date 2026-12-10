//! Merging parsed lists into the final, deterministic DNR ruleset.

use crate::{
    dnr::{DnrRule, GROUP_SIZE, PathFilter, TypedCondition},
    domain::Domain,
    error::CompileError,
    exceptions::{ScopedException, append_scoped_allows, next_rule_id},
    report::{
        CompileReport, OutputReport, PathReport, SourceReport, TypedReport, count, emitted_hosts,
    },
    source::{ParsedSource, SourceText, parse_source},
};
use std::collections::{BTreeMap, BTreeSet};

/// Compiles `sources` plus `exceptions` into static DNR rules.
///
/// Output order and IDs are fully determined by the input *sets*: line order,
/// duplicate lines, letter case and exception order do not change a single byte.
///
/// 1. Whole-domain third-party block rules, at most [`GROUP_SIZE`] sorted hosts
///    each, with hosts already covered by a blocked parent removed.
/// 2. One block rule per parent that has `@@`-excluded subdomains, carrying
///    `excludedRequestDomains`.
/// 3. Scoped allow rules (priority 2) for exceptions whose request domain is blocked.
/// 4. Resource-type-restricted block rules (explicit priority 1), grouped by
///    identical type set and third-party flag, at most [`GROUP_SIZE`] hosts each.
///    Hosts already blocked by step 1/2, or covered by a parent in the same or a
///    broader typed group, are not repeated.
/// 5. One `urlFilter` block rule (explicit priority 1) per distinct `||host/path`
///    filter, sorted by filter, unless the whole-domain rules already block
///    every request it matches.
///
/// ```
/// use domain_compiler::{SourceText, compile};
///
/// let plain = SourceText::new("domains.txt", "#TOTAL_LINES=2\nads.test\ncdn.ads.test");
/// let abp = SourceText::new("easylist.txt", "[Adblock Plus 2.0]\n||tracker.test^$third-party");
/// let rules = compile(&[plain, abp], &[]).unwrap();
/// assert_eq!(rules.len(), 1);
/// let hosts: Vec<&str> = rules[0].condition.request_domains.iter().map(|d| d.as_str()).collect();
/// assert_eq!(hosts, ["ads.test", "tracker.test"]);
/// ```
pub fn compile(
    sources: &[SourceText<'_>],
    exceptions: &[ScopedException],
) -> Result<Vec<DnrRule>, CompileError> {
    compile_with_report(sources, exceptions).map(|compiled| compiled.rules)
}

/// Rules plus the report describing how they were derived.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Compilation {
    /// The ruleset, exactly as [`compile`] returns it.
    pub rules: Vec<DnrRule>,
    /// Per-input and output counters.
    pub report: CompileReport,
}

/// Like [`compile`], and also returns a [`CompileReport`]. The rules are
/// identical to those of [`compile`]; the report never influences them.
pub fn compile_with_report(
    sources: &[SourceText<'_>],
    exceptions: &[ScopedException],
) -> Result<Compilation, CompileError> {
    if sources.is_empty() {
        return Err(CompileError::NoSources);
    }
    let parsed: Vec<ParsedSource> = sources
        .iter()
        .map(|&source| parse_source(source))
        .collect::<Result<_, _>>()?;

    let mut rules = compile_domain_blocks(&parsed);
    let domain_rule_count = rules.len();
    let index = WholeDomainIndex::new(&rules[..domain_rule_count]);
    let (typed_groups, typed_report) = compile_typed_groups(&parsed, &index);
    let (path_filters, path_report) = compile_path_filters(&parsed, &index);
    append_scoped_allows(&mut rules, exceptions);
    let typed_rules = append_grouped_rules(&mut rules, typed_groups, DnrRule::block_typed);
    for filter in &path_filters {
        let id = next_rule_id(&rules);
        rules.push(DnrRule::block_path(id, filter));
    }

    let whole_domain_hosts = emitted_hosts(&rules[..domain_rule_count]);
    let report = CompileReport {
        sources: parsed
            .iter()
            .map(|source| SourceReport::new(source, &whole_domain_hosts))
            .collect(),
        output: OutputReport {
            typed: TypedReport {
                rules: typed_rules,
                ..typed_report
            },
            path: PathReport {
                rules: count(path_filters.len()),
                ..path_report
            },
            ..OutputReport::from_rules(&rules)
        },
        cosmetic: None,
        strict: None,
        params: None,
    };
    Ok(Compilation { rules, report })
}

/// Exclusions survive only if no list (including the one that declared them)
/// effectively blocks the excluded host; an exclusion in one list must not
/// override a block in another.
fn surviving_exclusions(parsed: &[ParsedSource]) -> BTreeSet<Domain> {
    parsed
        .iter()
        .flat_map(|source| source.exclusions.iter())
        .filter(|exclusion| {
            !parsed
                .iter()
                .any(|other| other.effectively_blocks(exclusion))
        })
        .cloned()
        .collect()
}

fn compile_domain_blocks(parsed: &[ParsedSource]) -> Vec<DnrRule> {
    let exclusions = surviving_exclusions(parsed);
    let hosts: BTreeSet<Domain> = parsed
        .iter()
        .flat_map(|source| source.blocked.iter().cloned())
        .collect();

    if exclusions.is_empty() {
        let normal = hosts
            .iter()
            .filter(|host| !host.has_ancestor_in(&hosts))
            .cloned()
            .collect();
        return build_block_rules(normal, BTreeMap::new());
    }

    let final_hosts: BTreeSet<Domain> = hosts
        .iter()
        .filter(|host| !host.is_covered_by_ancestor(&hosts, &exclusions))
        .cloned()
        .collect();
    let final_exclusions = exclusions
        .iter()
        .filter(|exclusion| !exclusion.is_covered_by_ancestor(&exclusions, &final_hosts));

    let mut scoped: BTreeMap<Domain, Vec<Domain>> = BTreeMap::new();
    for exclusion in final_exclusions {
        if let Some(parent) = exclusion.nearest_ancestor_in(&final_hosts) {
            scoped
                .entry(parent.clone())
                .or_default()
                .push(exclusion.clone());
        }
    }

    let normal = final_hosts
        .into_iter()
        .filter(|host| !scoped.contains_key(host))
        .collect();
    build_block_rules(normal, scoped)
}

/// Groups `normal` hosts (already sorted) into chunks of [`GROUP_SIZE`], then
/// appends one rule per scoped parent with its excluded subdomains.
fn build_block_rules(normal: Vec<Domain>, scoped: BTreeMap<Domain, Vec<Domain>>) -> Vec<DnrRule> {
    let mut rules = Vec::with_capacity(normal.len().div_ceil(GROUP_SIZE) + scoped.len());
    let mut hosts = normal.into_iter().peekable();
    while hosts.peek().is_some() {
        let group: Vec<Domain> = hosts.by_ref().take(GROUP_SIZE).collect();
        let id = next_rule_id(&rules);
        rules.push(DnrRule::block_domains(id, group, Vec::new()));
    }
    for (parent, excluded) in scoped {
        let id = next_rule_id(&rules);
        rules.push(DnrRule::block_domains(id, vec![parent], excluded));
    }
    rules
}

/// Answers "is this host already blocked by the whole-domain rules?" in
/// O(depth · log n), honouring each rule's `excludedRequestDomains`.
struct WholeDomainIndex<'r> {
    excluded_by_entry: BTreeMap<&'r str, &'r [Domain]>,
}

impl<'r> WholeDomainIndex<'r> {
    fn new(domain_rules: &'r [DnrRule]) -> Self {
        let mut excluded_by_entry = BTreeMap::new();
        for rule in domain_rules {
            for host in &rule.condition.request_domains {
                excluded_by_entry.insert(
                    host.as_str(),
                    rule.condition.excluded_request_domains.as_slice(),
                );
            }
        }
        WholeDomainIndex { excluded_by_entry }
    }

    /// True if `host` and every one of its subdomains are blocked: some entry
    /// covers `host` and none of that entry's exclusions overlaps it.
    fn blocks_subtree(&self, host: &Domain) -> bool {
        std::iter::once(host.as_str())
            .chain(host.ancestors())
            .any(|entry| {
                self.excluded_by_entry.get(entry).is_some_and(|excluded| {
                    !excluded
                        .iter()
                        .any(|exclusion| host.is_within(exclusion) || exclusion.is_within(host))
                })
            })
    }

    fn blocks(&self, host: &Domain) -> bool {
        std::iter::once(host.as_str())
            .chain(host.ancestors())
            .any(|entry| {
                self.excluded_by_entry.get(entry).is_some_and(|excluded| {
                    !excluded.iter().any(|exclusion| host.is_within(exclusion))
                })
            })
    }
}

/// Merges the typed blocks of all lists and removes everything that would be
/// redundant in the output:
///
/// 1. third-party conditions lose the default types for hosts the whole-domain
///    rules already block (and disappear if nothing is left);
/// 2. a host is dropped if a group whose condition dominates its own lists the
///    host itself (other group) or one of its ancestors (any such group).
fn compile_typed_groups(
    parsed: &[ParsedSource],
    index: &WholeDomainIndex<'_>,
) -> (BTreeMap<TypedCondition, Vec<Domain>>, TypedReport) {
    let mut report = TypedReport::default();
    let mut merged: BTreeMap<&TypedCondition, BTreeSet<&Domain>> = BTreeMap::new();
    for source in parsed {
        for (condition, hosts) in &source.typed {
            merged.entry(condition).or_default().extend(hosts);
        }
    }

    let mut reduced: BTreeMap<TypedCondition, BTreeSet<Domain>> = BTreeMap::new();
    for (condition, hosts) in merged {
        for host in hosts {
            report.candidates += 1;
            let remaining = if index.blocks(host) {
                match condition.minus_whole_domain_block() {
                    None => {
                        report.covered_by_domain_rules += 1;
                        continue;
                    }
                    Some(rest) if rest != *condition => {
                        report.types_narrowed += 1;
                        rest
                    }
                    Some(unchanged) => unchanged,
                }
            } else {
                condition.clone()
            };
            reduced.entry(remaining).or_default().insert(host.clone());
        }
    }

    let mut groups: BTreeMap<TypedCondition, Vec<Domain>> = BTreeMap::new();
    for (condition, hosts) in &reduced {
        for host in hosts {
            let covered = reduced.iter().any(|(other, other_hosts)| {
                other.dominates(condition)
                    && (host.has_ancestor_in(other_hosts)
                        || (other != condition && other_hosts.contains(host)))
            });
            if covered {
                report.parent_covered += 1;
            } else {
                report.kept += 1;
                groups
                    .entry(condition.clone())
                    .or_default()
                    .push(host.clone());
            }
        }
    }
    (groups, report)
}

/// Appends one rule per [`GROUP_SIZE`] chunk of each group, in key order, with
/// IDs continuing after the existing rules. Returns the number of rules added.
fn append_grouped_rules<K>(
    rules: &mut Vec<DnrRule>,
    groups: BTreeMap<K, Vec<Domain>>,
    make_rule: impl Fn(u32, Vec<Domain>, &K) -> DnrRule,
) -> u64 {
    let before = rules.len();
    for (key, hosts) in groups {
        let mut hosts = hosts.into_iter().peekable();
        while hosts.peek().is_some() {
            let chunk: Vec<Domain> = hosts.by_ref().take(GROUP_SIZE).collect();
            let id = next_rule_id(rules);
            rules.push(make_rule(id, chunk, &key));
        }
    }
    (rules.len() - before) as u64
}

/// Merges the path filters of all lists, dropping those whose every request the
/// whole-domain rules already block: third-party filters limited to
/// [`DEFAULT_BLOCK_TYPES`](crate::DEFAULT_BLOCK_TYPES) on a host whose whole
/// subtree is blocked (a `||host/` filter also matches subdomains).
fn compile_path_filters<'p>(
    parsed: &'p [ParsedSource],
    index: &WholeDomainIndex<'_>,
) -> (Vec<&'p PathFilter>, PathReport) {
    let merged: BTreeSet<&PathFilter> = parsed.iter().flat_map(|source| &source.paths).collect();
    let mut report = PathReport {
        candidates: count(merged.len()),
        ..PathReport::default()
    };
    let kept: Vec<&PathFilter> = merged
        .into_iter()
        .filter(|filter| {
            let covered =
                filter.is_subsumed_by_whole_domain_block() && index.blocks_subtree(filter.host());
            report.covered_by_domain_rules += u64::from(covered);
            !covered
        })
        .collect();
    (kept, report)
}
