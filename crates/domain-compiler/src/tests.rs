//! End-to-end regression tests for the compiler. Compiled rules are
//! converted to `serde_json::Value` for assertions.

use crate::{CompileError, DnrRule, ScopedException, SourceText};
use serde_json::{Value, json};
use std::collections::BTreeSet;

fn to_values(rules: Vec<DnrRule>) -> Vec<Value> {
    rules
        .iter()
        .map(|rule| serde_json::to_value(rule).unwrap())
        .collect()
}

fn compile_sources_with_exceptions(
    sources: &[&str],
    exceptions: &[ScopedException],
) -> Result<Vec<Value>, CompileError> {
    let names: Vec<String> = (1..=sources.len())
        .map(|i| format!("input-{i}.txt"))
        .collect();
    let inputs: Vec<SourceText<'_>> = names
        .iter()
        .zip(sources)
        .map(|(name, text)| SourceText::new(name, text))
        .collect();
    crate::compile(&inputs, exceptions).map(to_values)
}

fn compile_sources(sources: &[&str]) -> Result<Vec<Value>, CompileError> {
    compile_sources_with_exceptions(sources, &[])
}

fn compile(source: &str) -> Result<Vec<Value>, CompileError> {
    compile_sources(&[source])
}

fn parse_scoped_exceptions(source: &str) -> Result<Vec<ScopedException>, CompileError> {
    crate::parse_scoped_exceptions("scoped-exceptions.json", source)
}

fn domain_matches_entry(host: &str, domain: &str) -> bool {
    host == domain
        || (host.len() > domain.len()
            && host.ends_with(domain)
            && host.as_bytes()[host.len() - domain.len() - 1] == b'.')
}

fn rules_block_host(rules: &[Value], host: &str) -> bool {
    rules.iter().any(|rule| {
        let cond = &rule["condition"];
        let listed = |key: &str| {
            cond.get(key).and_then(Value::as_array).is_some_and(|list| {
                list.iter()
                    .any(|d| domain_matches_entry(host, d.as_str().unwrap()))
            })
        };
        rule["action"]["type"] == "block"
            && listed("requestDomains")
            && !listed("excludedRequestDomains")
    })
}

fn rule_matches_request(
    rule: &Value,
    initiator: &str,
    request_host: &str,
    domain_type: &str,
    resource_type: &str,
) -> bool {
    let cond = &rule["condition"];
    if let Some(dt) = cond.get("domainType").and_then(Value::as_str)
        && dt != domain_type
    {
        return false;
    }
    if let Some(types) = cond.get("resourceTypes").and_then(Value::as_array)
        && !types.iter().any(|t| t.as_str() == Some(resource_type))
    {
        return false;
    }
    if let Some(req_domains) = cond.get("requestDomains").and_then(Value::as_array)
        && !req_domains
            .iter()
            .any(|d| domain_matches_entry(request_host, d.as_str().unwrap()))
    {
        return false;
    }
    if let Some(exc_req) = cond.get("excludedRequestDomains").and_then(Value::as_array)
        && exc_req
            .iter()
            .any(|d| domain_matches_entry(request_host, d.as_str().unwrap()))
    {
        return false;
    }
    if let Some(init_domains) = cond.get("initiatorDomains").and_then(Value::as_array)
        && !init_domains
            .iter()
            .any(|d| domain_matches_entry(initiator, d.as_str().unwrap()))
    {
        return false;
    }
    if let Some(exc_init) = cond
        .get("excludedInitiatorDomains")
        .and_then(Value::as_array)
        && exc_init
            .iter()
            .any(|d| domain_matches_entry(initiator, d.as_str().unwrap()))
    {
        return false;
    }
    true
}

/// Simulates Chrome DNR action resolution for static block/allow rules:
/// higher priority wins; on tie, `allow` takes precedence over `block`.
fn evaluate_request(
    rules: &[Value],
    initiator: &str,
    request_host: &str,
    domain_type: &str,
    resource_type: &str,
) -> &'static str {
    let mut best: Option<(u64, u8, &'static str)> = None;
    for rule in rules {
        if !rule_matches_request(rule, initiator, request_host, domain_type, resource_type) {
            continue;
        }
        let priority = rule.get("priority").and_then(Value::as_u64).unwrap_or(1);
        let (rank, action) = match rule["action"]["type"].as_str() {
            Some("allow") => (2, "allow"),
            Some("block") => (1, "block"),
            _ => continue,
        };
        let candidate = (priority, rank, action);
        if best.is_none_or(|cur| (candidate.0, candidate.1) > (cur.0, cur.1)) {
            best = Some(candidate);
        }
    }
    best.map_or("no_match", |(_, _, action)| action)
}

#[test]
fn normalizes_before_grouping() {
    let rules = compile("#TOTAL_LINES=3\nZ.test\na.test\nz.test").unwrap();
    assert_eq!(
        rules[0]["condition"]["requestDomains"],
        json!(["a.test", "z.test"])
    );
    assert!(
        rules[0]["condition"]
            .get("excludedRequestDomains")
            .is_none()
    );
}

#[test]
fn rejects_bad_inputs() {
    for source in [
        "",
        "#TOTAL_LINES=2\na.test",
        "*.test",
        "a..test",
        "-a.test",
        "a.test/path",
        "[Adblock Plus 2.0]\n! only comments",
    ] {
        assert!(compile(source).is_err());
    }
}

#[test]
fn splits_large_groups() {
    let source = (0..501)
        .map(|i| format!("d{i}.test"))
        .collect::<Vec<_>>()
        .join("\n");
    let rules = compile(&source).unwrap();
    assert_eq!(rules.len(), 2);
    assert_eq!(rules[1]["id"], 2);
    assert_eq!(
        rules[1]["condition"]["requestDomains"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn prunes_subdomains_covered_by_parent_domain() {
    let source = [
        "#TOTAL_LINES=6",
        "a.example.test",
        "deep.sub.example.test",
        "example.test",
        "notexample.test",
        "s1.only-sub.test",
        "s2.only-sub.test",
    ]
    .join("\n");
    let rules = compile(&source).unwrap();
    assert_eq!(
        rules[0]["condition"]["requestDomains"],
        json!([
            "example.test",
            "notexample.test",
            "s1.only-sub.test",
            "s2.only-sub.test"
        ])
    );
}

#[test]
fn extracts_safe_abp_domains_and_merges_across_sources() {
    let plain = "#TOTAL_LINES=2\nparent.test\nshared.test";
    let abp = [
        "[Adblock Plus 2.0]",
        "! Title: EasyList sample",
        "||AdServer.test^",
        "||thirdparty-ad.test^$third-party",
        "||3p-short.test^$3p",
        "||sub.parent.test^",
        "||shared.test^",
        "||cdn.safe.test/ads/banner.js",
        "||popup-only.test^$popup",
        "||scoped.test^$third-party,domain=news.example",
        "||script-only.test^$script,third-party",
        "||allowlisted.test^",
        "@@||allowlisted.test^$image,stylesheet",
        "||kept-with-generichide.test^",
        "@@||kept-with-generichide.test^$generichide",
        "example.com##.ad-slot",
    ]
    .join("\n");
    let rules = compile_sources(&[plain, &abp]).unwrap();
    // `$script,third-party` compiles to a separate typed rule and `||host/path`
    // to a `urlFilter` rule; the whole-domain rule below is unchanged.
    assert_eq!(rules.len(), 3);
    assert!(
        rules[0]["condition"]
            .get("excludedRequestDomains")
            .is_none()
    );
    assert_eq!(
        rules[0]["condition"]["requestDomains"],
        json!([
            "3p-short.test",
            "adserver.test",
            "kept-with-generichide.test",
            "parent.test",
            "shared.test",
            "thirdparty-ad.test"
        ])
    );
    assert_eq!(
        rules[1],
        json!({
            "action": {"type": "block"},
            "condition": {
                "domainType": "thirdParty",
                "requestDomains": ["script-only.test"],
                "resourceTypes": ["script"]
            },
            "id": 2,
            "priority": 1
        })
    );
    assert_eq!(
        rules[2],
        json!({
            "action": {"type": "block"},
            "condition": {
                "isUrlFilterCaseSensitive": false,
                "urlFilter": "||cdn.safe.test/ads/banner.js"
            },
            "id": 3,
            "priority": 1
        })
    );
}

#[test]
fn excludes_allowed_subdomain_when_parent_is_blocked_and_preserves_normal_fast_path() {
    let abp = [
        "[Adblock Plus 2.0]",
        "||normal.test^",
        "||parent.test^",
        "||good.parent.test^",
        "@@||good.parent.test^",
        "@@||deep.good.parent.test^",
    ]
    .join("\n");
    let rules = compile(&abp).unwrap();
    assert_eq!(rules.len(), 2);
    assert_eq!(rules[0]["id"], 1);
    assert_eq!(
        rules[0]["condition"]["requestDomains"],
        json!(["normal.test"])
    );
    assert!(
        rules[0]["condition"]
            .get("excludedRequestDomains")
            .is_none()
    );

    assert_eq!(rules[1]["id"], 2);
    assert_eq!(
        rules[1]["condition"]["requestDomains"],
        json!(["parent.test"])
    );
    assert_eq!(
        rules[1]["condition"]["excludedRequestDomains"],
        json!(["good.parent.test"])
    );

    assert!(rules_block_host(&rules, "normal.test"));
    assert!(rules_block_host(&rules, "parent.test"));
    assert!(!rules_block_host(&rules, "good.parent.test"));
    assert!(!rules_block_host(&rules, "deep.good.parent.test"));
}

#[test]
fn sibling_domains_keep_blocked_siblings_and_allow_exempted_sibling() {
    let abp = [
        "[Adblock Plus 2.0]",
        "||parent.test^",
        "||bad.parent.test^",
        "||good.parent.test^",
        "@@||good.parent.test^",
        "||bad.sib.test^",
        "||good.sib.test^",
        "@@||good.sib.test^",
    ]
    .join("\n");
    let rules = compile(&abp).unwrap();
    assert_eq!(rules.len(), 2);
    assert_eq!(
        rules[0]["condition"]["requestDomains"],
        json!(["bad.sib.test"])
    );
    assert!(
        rules[0]["condition"]
            .get("excludedRequestDomains")
            .is_none()
    );
    assert_eq!(
        rules[1]["condition"]["requestDomains"],
        json!(["parent.test"])
    );
    assert_eq!(
        rules[1]["condition"]["excludedRequestDomains"],
        json!(["good.parent.test"])
    );

    assert!(rules_block_host(&rules, "parent.test"));
    assert!(rules_block_host(&rules, "bad.parent.test"));
    assert!(!rules_block_host(&rules, "good.parent.test"));
    assert!(rules_block_host(&rules, "bad.sib.test"));
    assert!(!rules_block_host(&rules, "good.sib.test"));
}

#[test]
fn merges_same_domain_across_sources_with_source_local_exception_semantics() {
    let plain = "#TOTAL_LINES=1\nshared.test";
    let abp_both_block = "[Adblock Plus 2.0]\n||shared.test^";
    let rules_both = compile_sources(&[plain, abp_both_block]).unwrap();
    assert_eq!(rules_both.len(), 1);
    assert_eq!(
        rules_both[0]["condition"]["requestDomains"],
        json!(["shared.test"])
    );
    assert!(rules_block_host(&rules_both, "shared.test"));

    let abp_with_exc = "[Adblock Plus 2.0]\n||shared.test^\n@@||shared.test^\n||other.test^";
    let rules_exc = compile_sources(&[plain, abp_with_exc]).unwrap();
    assert_eq!(rules_exc.len(), 1);
    assert_eq!(
        rules_exc[0]["condition"]["requestDomains"],
        json!(["other.test", "shared.test"])
    );
    assert!(
        rules_exc[0]["condition"]
            .get("excludedRequestDomains")
            .is_none()
    );
    assert!(rules_block_host(&rules_exc, "shared.test"));
    assert!(rules_block_host(&rules_exc, "other.test"));
}

#[test]
fn exception_only_in_abp_does_not_override_plain_source_blocks() {
    let plain = "#TOTAL_LINES=2\nantiad-only.test\nantiad-parent.test";
    let abp = [
        "[Adblock Plus 2.0]",
        "||el-only.test^",
        "@@||antiad-only.test^",
        "@@||good.antiad-parent.test^",
    ]
    .join("\n");
    let rules = compile_sources(&[plain, &abp]).unwrap();
    assert_eq!(rules.len(), 1);
    assert!(
        rules[0]["condition"]
            .get("excludedRequestDomains")
            .is_none()
    );
    assert_eq!(
        rules[0]["condition"]["requestDomains"],
        json!(["antiad-only.test", "antiad-parent.test", "el-only.test"])
    );
    assert!(rules_block_host(&rules, "el-only.test"));
    assert!(rules_block_host(&rules, "antiad-only.test"));
    assert!(rules_block_host(&rules, "antiad-parent.test"));
    assert!(rules_block_host(&rules, "bad.antiad-parent.test"));
    assert!(rules_block_host(&rules, "good.antiad-parent.test"));
}

#[test]
fn preserves_plain_block_nested_under_abp_excluded_subdomain() {
    let plain = "#TOTAL_LINES=1\nsub.good.parent.test";
    let abp = [
        "[Adblock Plus 2.0]",
        "||parent.test^",
        "@@||good.parent.test^",
    ]
    .join("\n");
    let rules = compile_sources(&[plain, &abp]).unwrap();
    assert_eq!(rules.len(), 2);
    assert_eq!(
        rules[0]["condition"]["requestDomains"],
        json!(["sub.good.parent.test"])
    );
    assert!(
        rules[0]["condition"]
            .get("excludedRequestDomains")
            .is_none()
    );
    assert_eq!(
        rules[1]["condition"]["requestDomains"],
        json!(["parent.test"])
    );
    assert_eq!(
        rules[1]["condition"]["excludedRequestDomains"],
        json!(["good.parent.test"])
    );

    assert!(rules_block_host(&rules, "parent.test"));
    assert!(rules_block_host(&rules, "bad.parent.test"));
    assert!(!rules_block_host(&rules, "good.parent.test"));
    assert!(!rules_block_host(&rules, "other.good.parent.test"));
    assert!(rules_block_host(&rules, "sub.good.parent.test"));
    assert!(rules_block_host(&rules, "deep.sub.good.parent.test"));
}

#[test]
fn excludes_implicit_subdomain_and_multiple_siblings_under_blocked_parent() {
    let abp = [
        "[Adblock Plus 2.0]",
        "||parent.test^",
        "@@||good2.parent.test^",
        "@@||good1.parent.test^",
    ]
    .join("\n");
    let rules = compile(&abp).unwrap();
    assert_eq!(rules.len(), 1);
    assert_eq!(rules[0]["id"], 1);
    assert_eq!(
        rules[0]["condition"]["requestDomains"],
        json!(["parent.test"])
    );
    assert_eq!(
        rules[0]["condition"]["excludedRequestDomains"],
        json!(["good1.parent.test", "good2.parent.test"])
    );
    assert!(rules_block_host(&rules, "parent.test"));
    assert!(rules_block_host(&rules, "bad.parent.test"));
    assert!(!rules_block_host(&rules, "good1.parent.test"));
    assert!(!rules_block_host(&rules, "good2.parent.test"));
    assert!(!rules_block_host(&rules, "nested.good2.parent.test"));
}

#[test]
fn drops_abp_subdomain_exclusion_when_other_source_blocks_same_parent() {
    let plain = "#TOTAL_LINES=1\nparent.test";
    let abp = [
        "[Adblock Plus 2.0]",
        "||parent.test^",
        "@@||good.parent.test^",
    ]
    .join("\n");
    let rules = compile_sources(&[plain, &abp]).unwrap();
    assert_eq!(rules.len(), 1);
    assert_eq!(
        rules[0]["condition"]["requestDomains"],
        json!(["parent.test"])
    );
    assert!(
        rules[0]["condition"]
            .get("excludedRequestDomains")
            .is_none()
    );
    assert!(rules_block_host(&rules, "parent.test"));
    assert!(rules_block_host(&rules, "good.parent.test"));
}

#[test]
fn scoped_image_exceptions_allow_exact_and_dnr_inherited_subdomains_only() {
    let plain = "#TOTAL_LINES=3\naws-v2-cdn.token.im\nfiles.kaiten.ru\ntracker.example";
    let exceptions_json = r#"[
        {
            "initiatorDomain": "tokenlon.im",
            "requestDomain": "aws-v2-cdn.token.im",
            "resourceTypes": ["image"],
            "reason": "Tokenlon swap token icons"
        },
        {
            "initiatorDomain": "faq-ru.kaiten.site",
            "requestDomain": "files.kaiten.ru",
            "resourceTypes": ["image"],
            "reason": "Kaiten FAQ images"
        }
    ]"#;
    let exceptions = parse_scoped_exceptions(exceptions_json).unwrap();
    let rules = compile_sources_with_exceptions(&[plain], &exceptions).unwrap();

    // 1 block rule + 2 scoped allow rules
    assert_eq!(rules.len(), 3);
    assert_eq!(rules[0]["id"], 1);
    assert_eq!(rules[0]["action"]["type"], "block");
    // Both CDNs remain in the block rule (never removed from raw blocklist)
    assert!(rules_block_host(&rules, "aws-v2-cdn.token.im"));
    assert!(rules_block_host(&rules, "files.kaiten.ru"));

    // Allow rules are deterministically sorted and use priority 2 (< site pause priority 100)
    assert_eq!(rules[1]["id"], 2);
    assert_eq!(rules[1]["priority"], 2);
    assert_eq!(rules[1]["action"]["type"], "allow");
    assert_eq!(
        rules[1]["condition"]["initiatorDomains"],
        json!(["faq-ru.kaiten.site"])
    );
    assert_eq!(
        rules[1]["condition"]["requestDomains"],
        json!(["files.kaiten.ru"])
    );
    assert_eq!(rules[1]["condition"]["domainType"], "thirdParty");
    assert_eq!(rules[1]["condition"]["resourceTypes"], json!(["image"]));

    assert_eq!(rules[2]["id"], 3);
    assert_eq!(rules[2]["priority"], 2);
    assert_eq!(rules[2]["action"]["type"], "allow");
    assert_eq!(
        rules[2]["condition"]["initiatorDomains"],
        json!(["tokenlon.im"])
    );
    assert_eq!(
        rules[2]["condition"]["requestDomains"],
        json!(["aws-v2-cdn.token.im"])
    );
    assert_eq!(rules[2]["condition"]["domainType"], "thirdParty");
    assert_eq!(rules[2]["condition"]["resourceTypes"], json!(["image"]));

    // Positive cases: correct initiator + correct target + image => allow
    assert_eq!(
        evaluate_request(
            &rules,
            "tokenlon.im",
            "aws-v2-cdn.token.im",
            "thirdParty",
            "image"
        ),
        "allow"
    );
    assert_eq!(
        evaluate_request(
            &rules,
            "faq-ru.kaiten.site",
            "files.kaiten.ru",
            "thirdParty",
            "image"
        ),
        "allow"
    );

    // Negative cases: other initiators accessing same target => block
    assert_eq!(
        evaluate_request(
            &rules,
            "other.example",
            "aws-v2-cdn.token.im",
            "thirdParty",
            "image"
        ),
        "block"
    );
    assert_eq!(
        evaluate_request(
            &rules,
            "other.example",
            "files.kaiten.ru",
            "thirdParty",
            "image"
        ),
        "block"
    );

    // Negative cases: same initiator requesting script / xmlhttprequest => block
    for rtype in ["script", "xmlhttprequest"] {
        assert_eq!(
            evaluate_request(
                &rules,
                "tokenlon.im",
                "aws-v2-cdn.token.im",
                "thirdParty",
                rtype
            ),
            "block"
        );
        assert_eq!(
            evaluate_request(
                &rules,
                "faq-ru.kaiten.site",
                "files.kaiten.ru",
                "thirdParty",
                rtype
            ),
            "block"
        );
    }

    // Negative cases: cross-pairing the two sites and two CDNs => block
    assert_eq!(
        evaluate_request(
            &rules,
            "tokenlon.im",
            "files.kaiten.ru",
            "thirdParty",
            "image"
        ),
        "block"
    );
    assert_eq!(
        evaluate_request(
            &rules,
            "faq-ru.kaiten.site",
            "aws-v2-cdn.token.im",
            "thirdParty",
            "image"
        ),
        "block"
    );

    // Subdomain boundary cases (explicit DNR subdomain inheritance):
    // Initiator subdomains inherit allow for image, remain blocked for script
    assert_eq!(
        evaluate_request(
            &rules,
            "app.tokenlon.im",
            "aws-v2-cdn.token.im",
            "thirdParty",
            "image"
        ),
        "allow"
    );
    assert_eq!(
        evaluate_request(
            &rules,
            "app.tokenlon.im",
            "aws-v2-cdn.token.im",
            "thirdParty",
            "script"
        ),
        "block"
    );
    assert_eq!(
        evaluate_request(
            &rules,
            "sub.faq-ru.kaiten.site",
            "files.kaiten.ru",
            "thirdParty",
            "image"
        ),
        "allow"
    );
    assert_eq!(
        evaluate_request(
            &rules,
            "sub.faq-ru.kaiten.site",
            "files.kaiten.ru",
            "thirdParty",
            "script"
        ),
        "block"
    );
    // Parent / sibling / lookalike initiators remain blocked
    assert_eq!(
        evaluate_request(
            &rules,
            "not-tokenlon.im",
            "aws-v2-cdn.token.im",
            "thirdParty",
            "image"
        ),
        "block"
    );
    assert_eq!(
        evaluate_request(
            &rules,
            "kaiten.site",
            "files.kaiten.ru",
            "thirdParty",
            "image"
        ),
        "block"
    );
    assert_eq!(
        evaluate_request(
            &rules,
            "other.kaiten.site",
            "files.kaiten.ru",
            "thirdParty",
            "image"
        ),
        "block"
    );

    // Target subdomains inherit allow for image from matching initiator, remain blocked otherwise
    assert_eq!(
        evaluate_request(
            &rules,
            "tokenlon.im",
            "edge.aws-v2-cdn.token.im",
            "thirdParty",
            "image"
        ),
        "allow"
    );
    assert_eq!(
        evaluate_request(
            &rules,
            "other.example",
            "edge.aws-v2-cdn.token.im",
            "thirdParty",
            "image"
        ),
        "block"
    );
    assert_eq!(
        evaluate_request(
            &rules,
            "tokenlon.im",
            "edge.aws-v2-cdn.token.im",
            "thirdParty",
            "script"
        ),
        "block"
    );
    assert_eq!(
        evaluate_request(
            &rules,
            "faq-ru.kaiten.site",
            "cdn.files.kaiten.ru",
            "thirdParty",
            "image"
        ),
        "allow"
    );
    assert_eq!(
        evaluate_request(
            &rules,
            "other.example",
            "cdn.files.kaiten.ru",
            "thirdParty",
            "image"
        ),
        "block"
    );
    assert_eq!(
        evaluate_request(
            &rules,
            "faq-ru.kaiten.site",
            "cdn.files.kaiten.ru",
            "thirdParty",
            "script"
        ),
        "block"
    );
}

#[test]
fn scoped_exceptions_are_pruned_when_target_is_not_blocked_and_order_is_deterministic() {
    let old_plain = "#TOTAL_LINES=1\ntracker.example";
    let exceptions_a = parse_scoped_exceptions(
        r#"[
            {"initiatorDomain": "tokenlon.im", "requestDomain": "aws-v2-cdn.token.im", "resourceTypes": ["image"]},
            {"initiatorDomain": "faq-ru.kaiten.site", "requestDomain": "files.kaiten.ru", "resourceTypes": ["image"]}
        ]"#,
    )
    .unwrap();
    let exceptions_b = parse_scoped_exceptions(
        r#"[
            {"initiatorDomain": "faq-ru.kaiten.site", "requestDomain": "files.kaiten.ru", "resourceTypes": ["image"]},
            {"initiatorDomain": "tokenlon.im", "requestDomain": "aws-v2-cdn.token.im", "resourceTypes": ["image"]}
        ]"#,
    )
    .unwrap();

    // When targets are not in the blocklist (e.g. old snapshot), no allow rules are emitted
    let rules_old = compile_sources_with_exceptions(&[old_plain], &exceptions_a).unwrap();
    assert_eq!(rules_old.len(), 1);
    assert_eq!(rules_old[0]["action"]["type"], "block");

    // Reordered exception lists produce byte-identical output and unique sequential IDs
    let new_plain = "#TOTAL_LINES=2\naws-v2-cdn.token.im\nfiles.kaiten.ru";
    let rules_a = compile_sources_with_exceptions(&[new_plain], &exceptions_a).unwrap();
    let rules_b = compile_sources_with_exceptions(&[new_plain], &exceptions_b).unwrap();
    assert_eq!(
        serde_json::to_vec(&rules_a).unwrap(),
        serde_json::to_vec(&rules_b).unwrap()
    );
    let ids: BTreeSet<u64> = rules_a.iter().map(|r| r["id"].as_u64().unwrap()).collect();
    assert_eq!(ids.len(), rules_a.len());
}

#[test]
fn rejects_invalid_scoped_exceptions() {
    for bad in [
        "{}",
        r#"[{"initiatorDomain": "bad", "requestDomain": "a.test", "resourceTypes": ["image"]}]"#,
        r#"[{"initiatorDomain": "a.test", "requestDomain": "a.test", "resourceTypes": ["image"]}]"#,
        r#"[{"initiatorDomain": "a.test", "requestDomain": "b.test", "resourceTypes": []}]"#,
        r#"[{"initiatorDomain": "a.test", "requestDomain": "b.test", "resourceTypes": ["main_frame"]}]"#,
        r#"[{"initiatorDomain": "a.test", "requestDomain": "b.test", "resourceTypes": ["image"], "extra": true}]"#,
        r#"[{"initiatorDomain": "a.test", "requestDomain": "b.test", "resourceTypes": ["image"]}, {"initiatorDomain": "A.TEST", "requestDomain": "B.TEST", "resourceTypes": ["image"]}]"#,
    ] {
        assert!(
            parse_scoped_exceptions(bad).is_err(),
            "expected error for {bad}"
        );
    }
}

mod cosmetic_properties;
mod properties;

mod typed {
    use super::*;
    use crate::compile_with_report;

    const PLAIN: &str = "#TOTAL_LINES=2\nwhole.test\nexcl-parent.test";

    fn abp(lines: &[&str]) -> String {
        let mut all = vec!["[Adblock Plus 2.0]", "||anchor.test^"];
        all.extend_from_slice(lines);
        all.join("\n")
    }

    fn typed_rules(rules: &[Value]) -> Vec<&Value> {
        rules
            .iter()
            .filter(|r| r.get("priority") == Some(&json!(1)))
            .collect()
    }

    #[test]
    fn groups_by_condition_after_existing_rules_at_priority_one() {
        let exceptions = parse_scoped_exceptions(
            r#"[{"initiatorDomain": "site.test", "requestDomain": "whole.test", "resourceTypes": ["image"]}]"#,
        )
        .unwrap();
        let list = abp(&[
            "||b.test^$script,third-party",
            "||a.test^$script,3p",
            "||c.test^$image",
            "||d.test^$subdocument,third-party",
        ]);
        let rules = compile_sources_with_exceptions(&[PLAIN, &list], &exceptions).unwrap();
        // 1 whole-domain rule, 1 scoped allow, then 3 typed groups.
        assert_eq!(rules.len(), 5);
        assert_eq!(rules[1]["priority"], 2);
        let typed = typed_rules(&rules);
        let ids: Vec<u64> = typed.iter().map(|r| r["id"].as_u64().unwrap()).collect();
        assert_eq!(ids, [3, 4, 5]);
        // Group order follows (types, thirdParty): image < script < sub_frame.
        assert_eq!(
            typed[0]["condition"],
            json!({"requestDomains": ["c.test"], "resourceTypes": ["image"]})
        );
        assert_eq!(
            typed[1]["condition"],
            json!({"domainType": "thirdParty", "requestDomains": ["a.test", "b.test"], "resourceTypes": ["script"]})
        );
        assert_eq!(
            typed[2]["condition"],
            json!({"domainType": "thirdParty", "requestDomains": ["d.test"], "resourceTypes": ["sub_frame"]})
        );
        // Priority order: typed block (1) < scoped allow (2) < site pause (100).
        assert!(typed.iter().all(|r| r["priority"] == 1));
    }

    #[test]
    fn drops_or_narrows_hosts_already_blocked_by_whole_domain_rules() {
        let list = abp(&[
            "||cdn.whole.test^$script,third-party",
            "||whole.test^$script,stylesheet,third-party",
            "||x.whole.test^$script",
            "||new.test^$script,third-party",
        ]);
        let compiled = compile_with_report(
            &[
                SourceText::new("p.txt", PLAIN),
                SourceText::new("e.txt", &list),
            ],
            &[],
        )
        .unwrap();
        let rules: Vec<Value> = compiled
            .rules
            .iter()
            .map(|r| serde_json::to_value(r).unwrap())
            .collect();
        let typed = typed_rules(&rules);
        let summary: Vec<(Value, Value, bool)> = typed
            .iter()
            .map(|r| {
                let c = &r["condition"];
                (
                    c["requestDomains"].clone(),
                    c["resourceTypes"].clone(),
                    c.get("domainType").is_some(),
                )
            })
            .collect();
        assert_eq!(
            summary,
            [
                (json!(["x.whole.test"]), json!(["script"]), false),
                (json!(["new.test"]), json!(["script"]), true),
                (json!(["whole.test"]), json!(["stylesheet"]), true),
            ]
        );
        let report = compiled.report.output.typed;
        assert_eq!(
            (
                report.candidates,
                report.covered_by_domain_rules,
                report.types_narrowed,
                report.kept,
                report.rules
            ),
            (4, 1, 1, 3, 3)
        );
    }

    #[test]
    fn honours_excluded_subdomains_when_checking_whole_domain_coverage() {
        let list = abp(&[
            "||parent.test^",
            "@@||good.parent.test^",
            "||ads.good.parent.test^$script,third-party",
        ]);
        // ads.good.parent.test is deducted by the @@ exception of its own list.
        let rules = compile_sources(&[&list]).unwrap();
        assert!(typed_rules(&rules).is_empty());

        // From another list the same typed rule survives: parent.test's rule excludes it.
        let other = abp(&["||ads.good.parent.test^$script,third-party"]);
        let rules = compile_sources(&[&list, &other]).unwrap();
        let typed = typed_rules(&rules);
        assert_eq!(typed.len(), 1);
        assert_eq!(
            typed[0]["condition"]["requestDomains"],
            json!(["ads.good.parent.test"])
        );
    }

    #[test]
    fn prunes_hosts_covered_by_parent_or_broader_group() {
        let list = abp(&[
            "||p.test^$script",
            "||a.p.test^$script",
            "||b.p.test^$script,third-party",
            "||p.test^$script,image,third-party",
            "||q.test^$image,third-party",
            "||q.test^$image",
        ]);
        let rules = compile_sources(&[&list]).unwrap();
        let typed: Vec<(Value, Value)> = typed_rules(&rules)
            .iter()
            .map(|r| {
                (
                    r["condition"]["requestDomains"].clone(),
                    r["condition"]["resourceTypes"].clone(),
                )
            })
            .collect();
        assert_eq!(
            typed,
            [
                (json!(["q.test"]), json!(["image"])),
                (json!(["p.test"]), json!(["image", "script"])),
                (json!(["p.test"]), json!(["script"])),
            ]
        );
    }

    #[test]
    fn splits_typed_groups_at_500() {
        let mut lines: Vec<String> = (0..1001)
            .map(|i| format!("||t{i}.test^$script,third-party"))
            .collect();
        lines.insert(0, "||anchor.test^".to_owned());
        lines.insert(0, "[Adblock Plus 2.0]".to_owned());
        let rules = compile_sources(&[&lines.join("\n")]).unwrap();
        let sizes: Vec<usize> = typed_rules(&rules)
            .iter()
            .map(|r| r["condition"]["requestDomains"].as_array().unwrap().len())
            .collect();
        assert_eq!(sizes, [500, 500, 1]);
    }
}

mod path {
    use super::*;
    use crate::compile_with_report;

    fn abp(lines: &[&str]) -> String {
        let mut all = vec!["[Adblock Plus 2.0]", "||anchor.test^"];
        all.extend_from_slice(lines);
        all.join("\n")
    }

    fn url_filters(rules: &[Value]) -> Vec<&str> {
        rules
            .iter()
            .filter_map(|r| r["condition"]["urlFilter"].as_str())
            .collect()
    }

    #[test]
    fn one_rule_per_filter_after_typed_rules_sorted_and_merged_across_lists() {
        let exceptions = parse_scoped_exceptions(
            r#"[{"initiatorDomain": "site.test", "requestDomain": "anchor.test", "resourceTypes": ["image"]}]"#,
        )
        .unwrap();
        let first = abp(&[
            "||z.test/ad.js",
            "||cdn.test/b/$script,third-party",
            "||typed.test^$script",
        ]);
        let second = abp(&["||CDN.test/a/*.gif^$image", "||z.test/ad.js"]);
        let rules = compile_sources_with_exceptions(&[&first, &second], &exceptions).unwrap();
        // whole-domain, scoped allow, typed, then three path rules.
        assert_eq!(rules.len(), 6);
        assert_eq!(
            rules[2]["condition"]["requestDomains"],
            json!(["typed.test"])
        );
        assert_eq!(
            url_filters(&rules),
            ["||cdn.test/a/*.gif^", "||cdn.test/b/", "||z.test/ad.js"]
        );
        assert_eq!(
            rules[4],
            json!({
                "action": {"type": "block"},
                "condition": {
                    "domainType": "thirdParty",
                    "isUrlFilterCaseSensitive": false,
                    "resourceTypes": ["script"],
                    "urlFilter": "||cdn.test/b/"
                },
                "id": 5,
                "priority": 1
            })
        );
        let ids: Vec<u64> = rules.iter().map(|r| r["id"].as_u64().unwrap()).collect();
        assert_eq!(ids, [1, 2, 3, 4, 5, 6]);
        assert!(rules[3..].iter().all(|r| r["priority"] == 1));
        assert!(
            url_filters(&rules)
                .iter()
                .all(|filter| !filter.contains("regex")),
            "never regexFilter"
        );
    }

    #[test]
    fn drops_only_filters_the_whole_domain_rules_fully_block() {
        let plain = "#TOTAL_LINES=1\nwhole.test";
        let list = abp(&[
            "||parent.test^",
            "||whole.test/a.gif$image,third-party",
            "||sub.whole.test/b.js$script,image,3p",
            "||whole.test/c.css$stylesheet,third-party",
            "||whole.test/d.gif$image",
            "||whole.test/e",
            "||parent.test/f.gif$image,3p",
            "@@||ok.parent.test^",
        ]);
        let sources = [
            SourceText::new("domains.txt", plain),
            SourceText::new("easylist.txt", &list),
        ];
        let compiled = compile_with_report(&sources, &[]).unwrap();
        let rules: Vec<Value> = compiled
            .rules
            .iter()
            .map(|rule| serde_json::to_value(rule).unwrap())
            .collect();
        // Kept: not default types, first-party too, all types, or a subdomain
        // of the host is carved out of the whole-domain block (the plain list
        // does not block parent.test, so the easylist `@@` exclusion survives).
        assert_eq!(
            url_filters(&rules),
            [
                "||parent.test/f.gif",
                "||whole.test/c.css",
                "||whole.test/d.gif",
                "||whole.test/e"
            ]
        );
        let path = compiled.report.output.path;
        assert_eq!(
            (path.candidates, path.covered_by_domain_rules, path.rules),
            (6, 2, 4)
        );
    }
}
