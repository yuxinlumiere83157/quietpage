//! Tracking parameters: query parameters removed from the URL of top-level navigations.
//!
//! Compiled from `$removeparam=name` rules of Adblock Plus inputs (`$queryprune` is an older
//! spelling of the same option). Only rules that apply to every site and name one parameter
//! are compiled, because Chrome's `queryTransform.removeParams` removes parameters by exact
//! name; regular expressions, negations, site-specific rules and exceptions are counted as
//! skipped. The extension builds one redirect rule from the names.

use crate::{
    report::count,
    skip::{SkipCounts, SkipReason},
    source::SourceText,
};
use serde::Serialize;
use std::collections::BTreeSet;

/// Counters for one input.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParamsSourceReport {
    /// Display name of the input.
    pub name: String,
    /// Compiled `$removeparam` lines (duplicates included).
    pub accepted_lines: u64,
    /// Sum of `skipped`.
    pub skipped_total: u64,
    /// `$removeparam` lines that were not compiled, by reason.
    pub skipped: SkipCounts,
}

/// The tracking parameter part of the compile report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ParamsReport {
    /// Per-input counters, in input order. Inputs that are not Adblock Plus lists count nothing.
    pub sources: Vec<ParamsSourceReport>,
    /// Distinct parameter names.
    pub params: u64,
}

/// Parameter names and report.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParamsCompilation {
    /// Sorted, distinct parameter names.
    pub params: Vec<String>,
    /// Counters.
    pub report: ParamsReport,
}

/// The parameter name of a compiled rule, `Ok(None)` for lines without `$removeparam`.
fn classify(line: &str) -> Result<Option<&str>, SkipReason> {
    if line.is_empty()
        || line.starts_with('!')
        || line.starts_with('[')
        || crate::cosmetic::is_cosmetic_line(line)
    {
        return Ok(None);
    }
    let Some((pattern, opts)) = line.rsplit_once('$') else {
        return Ok(None);
    };
    let mut value = None;
    let mut other_options = false;
    let mut domain_scoped = false;
    for opt in opts.split(',') {
        if let Some(rest) = opt
            .strip_prefix("removeparam")
            .or_else(|| opt.strip_prefix("queryprune"))
            && (rest.is_empty() || rest.starts_with('='))
        {
            value = Some(rest.strip_prefix('=').unwrap_or_default());
        } else if opt.starts_with("domain=") {
            domain_scoped = true;
        } else {
            other_options = true;
        }
    }
    let Some(value) = value else {
        return Ok(None);
    };
    if pattern.starts_with("@@") {
        return Err(SkipReason::Exception);
    }
    if domain_scoped || !matches!(pattern, "" | "*") {
        return Err(SkipReason::DomainScoped);
    }
    if value.starts_with('/') {
        return Err(SkipReason::Regex);
    }
    if other_options || value.is_empty() || value.starts_with('~') {
        return Err(SkipReason::UnsupportedOption);
    }
    if !value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
    {
        return Err(SkipReason::Malformed);
    }
    Ok(Some(value))
}

/// Collects the parameter names of the `$removeparam` rules in `inputs`.
///
/// ```
/// use domain_compiler::{SourceText, compile_params};
///
/// let list = SourceText::new("params.txt", "[Adblock Plus 2.0]\n$removeparam=utm_source\n*$removeparam=fbclid\n$removeparam=/^utm_/\n||site.test^$removeparam=ref\n");
/// let compiled = compile_params(&[list]);
/// assert_eq!(compiled.params, ["fbclid", "utm_source"]);
/// assert_eq!(compiled.report.sources[0].skipped_total, 2);
/// ```
pub fn compile_params(inputs: &[SourceText<'_>]) -> ParamsCompilation {
    let mut params = BTreeSet::new();
    let mut sources = Vec::with_capacity(inputs.len());
    for input in inputs {
        let mut report = ParamsSourceReport {
            name: input.name.to_owned(),
            accepted_lines: 0,
            skipped_total: 0,
            skipped: SkipCounts::default(),
        };
        let is_abp = input
            .text
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .is_some_and(|first| first.starts_with("[Adblock Plus"));
        if is_abp {
            for line in input.text.lines() {
                match classify(line.trim()) {
                    Ok(None) => {}
                    Ok(Some(name)) => {
                        report.accepted_lines += 1;
                        params.insert(name.to_owned());
                    }
                    Err(reason) => report.skipped.record(reason),
                }
            }
        }
        report.skipped_total = report.skipped.total();
        sources.push(report);
    }
    ParamsCompilation {
        report: ParamsReport {
            sources,
            params: count(params.len()),
        },
        params: params.into_iter().collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_removeparam_rules() {
        for (line, name) in [
            ("$removeparam=utm_source", "utm_source"),
            ("*$removeparam=fbclid", "fbclid"),
            ("$queryprune=gclid", "gclid"),
            ("$removeparam=__s", "__s"),
            ("$removeparam=li_fat_id", "li_fat_id"),
        ] {
            assert_eq!(classify(line), Ok(Some(name)), "{line}");
        }
        for line in [
            "||ads.test^",
            "||ads.test^$script",
            "a.test##.ad",
            "! $removeparam=x",
            "",
        ] {
            assert_eq!(classify(line), Ok(None), "{line}");
        }
        for (line, reason) in [
            ("@@||a.test^$removeparam=ref", SkipReason::Exception),
            ("||a.test^$removeparam=ref", SkipReason::DomainScoped),
            ("$removeparam=ref,domain=a.test", SkipReason::DomainScoped),
            ("$removeparam=/^utm_/", SkipReason::Regex),
            ("$removeparam=~keep", SkipReason::UnsupportedOption),
            ("$removeparam", SkipReason::UnsupportedOption),
            ("$removeparam=ref,document", SkipReason::UnsupportedOption),
            ("$removeparam=a b", SkipReason::Malformed),
        ] {
            assert_eq!(classify(line), Err(reason), "{line}");
        }
    }

    #[test]
    fn merges_inputs_and_ignores_host_lists() {
        let a = "[Adblock Plus 2.0]\n$removeparam=b\n$removeparam=a\n";
        let b = "[Adblock Plus 2.0]\n$removeparam=a\n$removeparam=/x/\n";
        let plain = "removeparam.test\n";
        let compiled = compile_params(&[
            SourceText::new("a.txt", a),
            SourceText::new("b.txt", b),
            SourceText::new("domains.txt", plain),
        ]);
        assert_eq!(compiled.params, ["a", "b"]);
        assert_eq!(compiled.report.params, 2);
        let accepted: Vec<u64> = compiled
            .report
            .sources
            .iter()
            .map(|s| s.accepted_lines)
            .collect();
        assert_eq!(accepted, [2, 1, 0]);
        assert_eq!(compiled.report.sources[1].skipped.get(SkipReason::Regex), 1);
    }
}
