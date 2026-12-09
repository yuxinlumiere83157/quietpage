//! Property tests for element hiding rules, with the fixed-seed generator of
//! the network rule property tests.
//!
//! Each case is a random list of hiding rules, exclusions, exceptions and
//! `$generichide` / `$elemhide` / `$document` lines over a small set of hosts,
//! wildcard sites (`name.*`) and selectors, so rules for parents, children,
//! siblings and wildcards collide often. Invariants:
//!
//! 1. shuffling the lines yields byte-identical output;
//! 2. every generic selector is stored once, under an id or class that it
//!    requires, or under `other`;
//! 3. for random pages (host, ids, classes), [`CosmeticRules::hidden_on`] on the
//!    compiled output equals a direct evaluation of the source rules.

use super::properties::Rng;
use crate::{CosmeticRules, Domain, SourceText, WILDCARD_SUFFIX_LABELS, compile_cosmetic};
use std::collections::BTreeSet;

const HOSTS: [&str; 11] = [
    "a.test",
    "m.a.test",
    "x.m.a.test",
    "n.a.test",
    "b.test",
    "s.b.test",
    "c.example",
    "w.c.example",
    "a.co.uk",
    "m.a.co.uk",
    "a.example.uk",
];

/// Wildcard sites, only ever included (wildcard exclusions are not compiled).
const WILDCARDS: [&str; 5] = ["a.*", "m.a.*", "a.co.*", "co.*", "c.*"];

/// Selectors with the id or class a page needs for them to match (`None`: any page).
const SELECTORS: [(&str, Option<(bool, &str)>); 7] = [
    ("#ad", Some((true, "ad"))),
    (".ad", Some((false, "ad"))),
    (".promo", Some((false, "promo"))),
    ("div.box > .promo", Some((false, "promo"))),
    ("#top.banner", Some((true, "top"))),
    ("[data-ad]", None),
    ("aside:has(> .sponsor)", None),
];

const TOKENS: [&str; 5] = ["ad", "promo", "top", "banner", "sponsor"];

/// One source rule, kept for the direct evaluation.
#[derive(Debug, Clone)]
enum Rule {
    Hide {
        include: Vec<&'static str>,
        exclude: Vec<&'static str>,
        selector: usize,
    },
    Allow {
        sites: Vec<&'static str>,
        selector: usize,
    },
    GenericHide(&'static str),
    ElemHide(&'static str),
    Document(&'static str),
}

fn pick_sites(rng: &mut Rng, max: usize) -> Vec<&'static str> {
    pick(rng, max, false)
}

fn pick_included(rng: &mut Rng, max: usize) -> Vec<&'static str> {
    pick(rng, max, true)
}

fn pick(rng: &mut Rng, max: usize, wildcards: bool) -> Vec<&'static str> {
    let count = rng.below(max + 1);
    let mut sites: Vec<&'static str> = (0..count)
        .map(|_| {
            if wildcards && rng.chance(35) {
                WILDCARDS[rng.below(WILDCARDS.len())]
            } else {
                HOSTS[rng.below(HOSTS.len())]
            }
        })
        .collect();
    sites.sort_unstable();
    sites.dedup();
    sites
}

fn random_rules(rng: &mut Rng, size: usize) -> Vec<Rule> {
    (0..size)
        .map(|_| match rng.below(20) {
            0 => Rule::GenericHide(HOSTS[rng.below(HOSTS.len())]),
            1 if rng.chance(50) => Rule::ElemHide(HOSTS[rng.below(HOSTS.len())]),
            1 => Rule::Document(HOSTS[rng.below(HOSTS.len())]),
            2..=4 => Rule::Allow {
                sites: if rng.chance(20) {
                    Vec::new()
                } else {
                    pick_included(rng, 2)
                },
                selector: rng.below(SELECTORS.len()),
            },
            _ => {
                let include = if rng.chance(40) {
                    Vec::new()
                } else {
                    pick_included(rng, 2)
                };
                let exclude: Vec<_> = pick_sites(rng, 2)
                    .into_iter()
                    .filter(|site| !include.contains(site))
                    .collect();
                Rule::Hide {
                    include,
                    exclude,
                    selector: rng.below(SELECTORS.len()),
                }
            }
        })
        .collect()
}

fn render(rule: &Rule) -> String {
    match rule {
        Rule::Hide {
            include,
            exclude,
            selector,
        } => {
            let domains: Vec<String> = include
                .iter()
                .map(|site| (*site).to_owned())
                .chain(exclude.iter().map(|site| format!("~{site}")))
                .collect();
            format!("{}##{}", domains.join(","), SELECTORS[*selector].0)
        }
        Rule::Allow { sites, selector } => {
            format!("{}#@#{}", sites.join(","), SELECTORS[*selector].0)
        }
        Rule::GenericHide(site) => format!("@@||{site}^$generichide"),
        Rule::ElemHide(site) => format!("@@||{site}^$elemhide"),
        Rule::Document(site) => format!("@@||{site}^$document"),
    }
}

fn compile_lines(lines: &[String]) -> CosmeticRules {
    let text = format!("[Adblock Plus 2.0]\n{}\n", lines.join("\n"));
    compile_cosmetic(&[SourceText::new("list.txt", &text)]).rules
}

fn within(host: &str, site: &str) -> bool {
    host == site || host.ends_with(&format!(".{site}"))
}

/// How specifically `site` matches `host`, if it does: the length of the
/// host level it matches, then exact site (2) before `name.*` with a one-label
/// suffix (1) before `name.*` with a two-label suffix (0).
fn rank(host: &str, site: &str) -> Option<(usize, u8)> {
    let labels: Vec<&str> = host.split('.').collect();
    (0..labels.len())
        .filter_map(|start| {
            let level = &labels[start..];
            let len = level.join(".").len();
            if let Some(name) = site.strip_suffix(".*") {
                let name: Vec<&str> = name.split('.').collect();
                let suffix = level.len().checked_sub(name.len())?;
                if level[..level.len() - suffix] != name[..] {
                    return None;
                }
                match suffix {
                    1 => Some((len, 1)),
                    2 if WILDCARD_SUFFIX_LABELS.contains(&level[level.len() - 2]) => Some((len, 0)),
                    _ => None,
                }
            } else {
                (level.join(".") == site).then_some((len, 2))
            }
        })
        .max()
}

/// Adblock Plus domain lists: the most specific entry the host is within decides.
fn applies(include: &[&str], exclude: &[&str], host: &str) -> bool {
    let best = |sites: &[&str]| sites.iter().filter_map(|site| rank(host, site)).max();
    match (best(include), best(exclude)) {
        (None, None) => include.is_empty(),
        (Some(_), None) => true,
        (None, Some(_)) => false,
        (Some(i), Some(e)) => i > e,
    }
}

/// Element hiding semantics evaluated directly on the source rules.
fn expected_hidden(
    rules: &[Rule],
    host: &str,
    ids: &[&str],
    classes: &[&str],
) -> BTreeSet<&'static str> {
    let page_has = |key: Option<(bool, &str)>| match key {
        None => true,
        Some((true, id)) => ids.contains(&id),
        Some((false, class)) => classes.contains(&class),
    };
    let elem_hide = rules.iter().any(
        |rule| matches!(rule, Rule::ElemHide(site) | Rule::Document(site) if within(host, site)),
    );
    let generic_hide = rules
        .iter()
        .any(|rule| matches!(rule, Rule::GenericHide(site) if within(host, site)));
    if elem_hide {
        return BTreeSet::new();
    }
    let allowed = |selector: usize| {
        rules.iter().any(|rule| match rule {
            Rule::Allow { sites, selector: s } => {
                *s == selector
                    && (sites.is_empty() || sites.iter().any(|site| rank(host, site).is_some()))
            }
            _ => false,
        })
    };
    rules
        .iter()
        .filter_map(|rule| match rule {
            Rule::Hide {
                include,
                exclude,
                selector,
            } => {
                let applies = applies(include, exclude, host);
                let generic = include.is_empty();
                let usable = !generic || (!generic_hide && page_has(SELECTORS[*selector].1));
                (applies && usable && !allowed(*selector)).then_some(SELECTORS[*selector].0)
            }
            _ => None,
        })
        .collect()
}

#[test]
fn random_rule_sets_compile_to_the_same_hiding() {
    let mut rng = Rng(0x00C0_5E71_C0DE_2026);
    for case in 0..400 {
        let size = 1 + rng.below(14);
        let rules = random_rules(&mut rng, size);
        let mut lines: Vec<String> = rules.iter().map(render).collect();
        let compiled = compile_lines(&lines);

        rng.shuffle(&mut lines);
        assert_eq!(
            serde_json::to_string(&compile_lines(&lines)).unwrap(),
            serde_json::to_string(&compiled).unwrap(),
            "case {case}: line order changed the output"
        );

        let generic = &compiled.generic;
        let mut seen = BTreeSet::new();
        for (bucket, prefix) in [(&generic.ids, '#'), (&generic.classes, '.')] {
            for (token, selectors) in bucket {
                for css in selectors {
                    assert!(
                        css.contains(&format!("{prefix}{token}")),
                        "case {case}: {css} under {token}"
                    );
                    assert!(seen.insert(css.clone()), "case {case}: {css} stored twice");
                }
            }
        }
        for css in &generic.other {
            assert!(seen.insert(css.clone()), "case {case}: {css} stored twice");
        }

        for _ in 0..12 {
            let host = HOSTS[rng.below(HOSTS.len())];
            let ids: Vec<&str> = TOKENS.iter().copied().filter(|_| rng.chance(50)).collect();
            let classes: Vec<&str> = TOKENS.iter().copied().filter(|_| rng.chance(50)).collect();
            let domain: Domain = host.parse().unwrap();
            let actual = compiled.hidden_on(&domain, ids.iter().copied(), classes.iter().copied());
            let expected = expected_hidden(&rules, host, &ids, &classes);
            assert_eq!(
                actual,
                expected,
                "case {case}: host {host}, ids {ids:?}, classes {classes:?}\nrules:\n{}",
                rules.iter().map(render).collect::<Vec<_>>().join("\n")
            );
        }
    }
}
