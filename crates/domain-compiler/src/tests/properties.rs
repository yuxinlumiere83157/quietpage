//! Property tests with a hand-written, fixed-seed generator (no external crates).
//!
//! Each case builds a random plain list and a random Adblock Plus list over a
//! deliberately small label alphabet, so parents, children, duplicates, case
//! variants and exceptions collide often. Invariants checked on every case:
//!
//! 1. no whole-domain output host is covered by another whole-domain output
//!    host's rule (a strict ancestor in `requestDomains` whose rule does not
//!    exclude it); no typed output host is already fully blocked by the
//!    whole-domain rules, or by an ancestor (or itself) in a typed group whose
//!    condition covers its own;
//! 2. every host-list rule's `requestDomains` is strictly sorted and has
//!    1..=500 entries; path rules come last, sorted by `urlFilter`, each
//!    distinct, ASCII and not already fully blocked by the whole-domain rules;
//! 3. shuffling the lines of every list and the order of the lists yields
//!    byte-identical output.

use crate::{
    CompileError, DnrRule, Domain, GROUP_SIZE, RuleAction, SourceText, TypedCondition, compile,
};

/// SplitMix64: tiny, fast, and fully deterministic for a given seed.
pub(super) struct Rng(pub(super) u64);

impl Rng {
    pub(super) fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    pub(super) fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }

    pub(super) fn chance(&mut self, percent: usize) -> bool {
        self.below(100) < percent
    }

    pub(super) fn pick<'a>(&mut self, items: &[&'a str]) -> &'a str {
        items[self.below(items.len())]
    }

    pub(super) fn shuffle<T>(&mut self, items: &mut [T]) {
        for i in (1..items.len()).rev() {
            items.swap(i, self.below(i + 1));
        }
    }
}

const LABELS: [&str; 8] = ["a", "b", "ad", "cdn", "x-1", "t2", "img", "s"];
const SUFFIXES: [&str; 3] = ["test", "example", "co.test"];

fn random_host(rng: &mut Rng) -> String {
    let depth = 1 + rng.below(3);
    let mut labels: Vec<&str> = (0..depth).map(|_| rng.pick(&LABELS)).collect();
    labels.push(rng.pick(&SUFFIXES));
    let host = labels.join(".");
    if rng.chance(10) {
        host.to_ascii_uppercase()
    } else {
        host
    }
}

struct Case {
    plain: Vec<String>,
    abp: Vec<String>,
    has_exceptions: bool,
}

fn random_case(rng: &mut Rng, size: usize) -> Case {
    let plain: Vec<String> = (0..size).map(|_| random_host(rng)).collect();
    let mut abp = Vec::new();
    let mut has_exceptions = false;
    for _ in 0..size {
        let host = random_host(rng);
        let line = match rng.below(10) {
            0..=3 => format!("||{host}^"),
            4 => format!("||{host}^$third-party"),
            5 if rng.chance(50) => {
                has_exceptions = true;
                format!("@@||{host}^")
            }
            5 => format!("{host}##.ad"),
            6 if rng.chance(50) => match rng.below(4) {
                0 => format!("||{host}/ads/banner.js"),
                1 => format!("||{host}/AD/*.js^$script,third-party"),
                2 => format!("||{host}/p.gif|$image,3p"),
                _ => format!("||{host}/frame$subdocument"),
            },
            6 => format!("@@||{host}/ok.js"),
            7 => match rng.below(4) {
                0 => format!("||{host}^$script,third-party"),
                1 => format!("||{host}^$image"),
                2 => format!("||{host}^$script,stylesheet,3p"),
                _ => format!("||{host}^$subdocument,script,image,third-party"),
            },
            8 => format!("! comment about {host}"),
            _ => format!("||{host}^$domain=site.test"),
        };
        abp.push(line);
    }
    // At least one unconditional block so the list is never empty.
    abp.push("||anchor.example^".to_owned());
    Case {
        plain,
        abp,
        has_exceptions,
    }
}

fn render(case: &Case, rng: Option<&mut Rng>) -> (String, String) {
    let mut plain = case.plain.clone();
    let mut abp = case.abp.clone();
    let mut swap_sources = false;
    if let Some(rng) = rng {
        rng.shuffle(&mut plain);
        rng.shuffle(&mut abp);
        swap_sources = rng.chance(50);
    }
    let plain_text = format!("#TOTAL_LINES={}\n{}\n", plain.len(), plain.join("\n"));
    let abp_text = format!("[Adblock Plus 2.0]\n{}\n", abp.join("\n"));
    if swap_sources {
        (abp_text, plain_text)
    } else {
        (plain_text, abp_text)
    }
}

fn compile_pair(first: &str, second: &str) -> Result<Vec<DnrRule>, CompileError> {
    compile(
        &[
            SourceText::new("one.txt", first),
            SourceText::new("two.txt", second),
        ],
        &[],
    )
}

fn block_rules(rules: &[DnrRule]) -> impl Iterator<Item = &DnrRule> {
    rules
        .iter()
        .filter(|rule| rule.action.kind == RuleAction::Block)
}

/// Whole-domain block rules keep Chrome's implicit default priority.
fn whole_domain_rules(rules: &[DnrRule]) -> impl Iterator<Item = &DnrRule> {
    block_rules(rules).filter(|rule| rule.priority.is_none())
}

/// Path block rules carry a `urlFilter`.
fn path_rules(rules: &[DnrRule]) -> impl Iterator<Item = &DnrRule> {
    block_rules(rules).filter(|rule| rule.condition.url_filter.is_some())
}

/// Typed block rules carry an explicit priority and no `urlFilter`.
fn typed_rules(rules: &[DnrRule]) -> impl Iterator<Item = (&DnrRule, TypedCondition)> {
    block_rules(rules)
        .filter(|rule| rule.priority.is_some() && rule.condition.url_filter.is_none())
        .map(|rule| {
            let condition = TypedCondition {
                types: rule.condition.resource_types.iter().copied().collect(),
                third_party: rule.condition.domain_type.is_some(),
            };
            (rule, condition)
        })
}

fn whole_domain_blocks(rules: &[DnrRule], host: &Domain) -> bool {
    whole_domain_rules(rules).any(|rule| rule.blocks_host(host))
}

fn assert_typed_not_redundant(rules: &[DnrRule], label: &str) {
    for (rule, condition) in typed_rules(rules) {
        for host in &rule.condition.request_domains {
            assert!(
                !(condition.minus_whole_domain_block().is_none()
                    && whole_domain_blocks(rules, host)),
                "{label}: typed {host} (rule {}) is already blocked by whole-domain rules",
                rule.id
            );
            for (other, other_condition) in typed_rules(rules) {
                if !other_condition.dominates(&condition) {
                    continue;
                }
                for entry in &other.condition.request_domains {
                    let same_group = other_condition == condition;
                    let covers = host.is_within(entry) && (entry != host || !same_group);
                    assert!(
                        !covers,
                        "{label}: typed {host} (rule {}) is covered by {entry} (rule {})",
                        rule.id, other.id
                    );
                }
            }
        }
    }
}

fn assert_no_covered_output(rules: &[DnrRule], strict: bool, label: &str) {
    for rule in whole_domain_rules(rules) {
        for host in &rule.condition.request_domains {
            for other in whole_domain_rules(rules) {
                let excluded = other
                    .condition
                    .excluded_request_domains
                    .iter()
                    .any(|entry| host.is_within(entry));
                for entry in &other.condition.request_domains {
                    let covers = entry != host && host.is_within(entry);
                    assert!(
                        !(covers && (strict || !excluded)),
                        "{label}: {host} is covered by {entry} (rule {})",
                        other.id
                    );
                }
            }
        }
    }
}

fn assert_groups_sorted_and_bounded(rules: &[DnrRule], label: &str) {
    for rule in block_rules(rules).filter(|rule| rule.condition.url_filter.is_none()) {
        let hosts: &[Domain] = &rule.condition.request_domains;
        assert!(
            !hosts.is_empty() && hosts.len() <= GROUP_SIZE,
            "{label}: rule {} size {}",
            rule.id,
            hosts.len()
        );
        assert!(
            hosts.windows(2).all(|w| w[0] < w[1]),
            "{label}: rule {} not strictly sorted",
            rule.id
        );
    }
}

/// True if the whole-domain rules block `host` and every subdomain of it.
fn whole_domain_blocks_subtree(rules: &[DnrRule], host: &Domain) -> bool {
    whole_domain_rules(rules).any(|rule| {
        rule.condition
            .request_domains
            .iter()
            .any(|entry| host.is_within(entry))
            && !rule
                .condition
                .excluded_request_domains
                .iter()
                .any(|excluded| host.is_within(excluded) || excluded.is_within(host))
    })
}

fn assert_path_rules(rules: &[DnrRule], label: &str) {
    let first = rules
        .iter()
        .position(|rule| rule.condition.url_filter.is_some())
        .unwrap_or(rules.len());
    assert!(
        rules[first..]
            .iter()
            .all(|rule| rule.condition.url_filter.is_some()),
        "{label}: path rules must come last"
    );
    let mut seen = std::collections::BTreeSet::new();
    let mut previous = "";
    for rule in path_rules(rules) {
        let filter = rule.condition.url_filter.as_deref().unwrap_or_default();
        assert!(
            filter >= previous,
            "{label}: {filter} sorted after {previous}"
        );
        previous = filter;
        assert!(
            filter.is_ascii() && filter.starts_with("||"),
            "{label}: {filter}"
        );
        assert!(
            rule.condition.request_domains.is_empty(),
            "{label}: {filter}"
        );
        assert_eq!(rule.condition.is_url_filter_case_sensitive, Some(false));
        let condition = serde_json::to_string(&rule.condition).unwrap();
        assert!(seen.insert(condition), "{label}: duplicate {filter}");

        let host: Domain = filter[2..filter.find('/').unwrap()].parse().unwrap();
        let types = &rule.condition.resource_types;
        let subsumed = rule.condition.domain_type.is_some()
            && !types.is_empty()
            && types.iter().all(|kind| kind.is_default_block_type());
        assert!(
            !(subsumed && whole_domain_blocks_subtree(rules, &host)),
            "{label}: {filter} (rule {}) is already blocked by whole-domain rules",
            rule.id
        );
    }
}

fn check_case(case: &Case, rng: &mut Rng, label: &str) {
    let (first, second) = render(case, None);
    let rules = compile_pair(&first, &second).unwrap_or_else(|e| panic!("{label}: {e}"));
    let bytes = serde_json::to_vec(&rules).unwrap();

    assert_no_covered_output(&rules, !case.has_exceptions, label);
    assert_typed_not_redundant(&rules, label);
    assert_groups_sorted_and_bounded(&rules, label);
    assert_path_rules(&rules, label);
    let ids: Vec<u32> = rules.iter().map(|rule| rule.id).collect();
    assert_eq!(
        ids,
        (1..=rules.len() as u32).collect::<Vec<_>>(),
        "{label}: ids"
    );

    for round in 0..3 {
        let (a, b) = render(case, Some(rng));
        let shuffled = compile_pair(&a, &b).unwrap();
        assert_eq!(
            serde_json::to_vec(&shuffled).unwrap(),
            bytes,
            "{label}: shuffle round {round}"
        );
    }
}

#[test]
fn random_small_cases_hold_all_invariants() {
    let mut rng = Rng(0x5157_4945_5450_4147);
    let mut with_exclusions = 0;
    let mut with_paths = 0;
    for index in 0..300 {
        let size = 1 + rng.below(60);
        let case = random_case(&mut rng, size);
        check_case(&case, &mut rng, &format!("case {index}"));
        let (first, second) = render(&case, None);
        let rules = compile_pair(&first, &second).unwrap();
        if rules
            .iter()
            .any(|rule| !rule.condition.excluded_request_domains.is_empty())
        {
            with_exclusions += 1;
        }
        if path_rules(&rules).next().is_some() {
            with_paths += 1;
        }
    }
    // The generator must actually reach the excludedRequestDomains path.
    assert!(
        with_exclusions >= 20,
        "only {with_exclusions} cases produced exclusions"
    );
    assert!(
        with_paths >= 100,
        "only {with_paths} cases produced path rules"
    );
}

#[test]
fn random_large_cases_split_into_bounded_groups() {
    let mut rng = Rng(0x0D0A_1105_2026_1209);
    for index in 0..4 {
        let mut case = random_case(&mut rng, 40);
        // Many distinct, unrelated hosts so grouping crosses several 500-host boundaries.
        case.plain
            .extend((0..1_700).map(|i| format!("h{i}-{}.test", rng.below(1_000_000))));
        check_case(&case, &mut rng, &format!("large case {index}"));
        let (first, second) = render(&case, None);
        let rules = compile_pair(&first, &second).unwrap();
        assert!(
            block_rules(&rules).count() >= 4,
            "large case {index} should need several groups"
        );
    }
}
