//! Strict blocking: hosts whose pages are replaced by a warning page.
//!
//! Two kinds of input contribute hosts:
//! - Adblock Plus lists: `||host^$document` block rules (`$doc` and an added `$popup` are
//!   accepted too). `@@||host^$document` exceptions remove the host and its subdomains, or,
//!   when they name a subdomain of a listed host, are kept as exclusions.
//! - Host lists given as strict lists: every host line, in plain (`host`) or hosts-file
//!   (`0.0.0.0 host`) form.
//!
//! Only top-level navigations are affected; the extension turns the hosts into one
//! `main_frame` redirect rule per list at run time.

use crate::{
    domain::Domain,
    report::count,
    skip::{SkipCounts, SkipReason},
    source::SourceText,
};
use serde::Serialize;
use std::collections::BTreeSet;

/// How the lines of one input are read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StrictFormat {
    /// An Adblock Plus list: only `$document` rules count.
    AdblockPlus,
    /// A host list given as a strict list: every host counts.
    Hosts,
    /// A host list that is not a strict list: ignored.
    Ignored,
}

/// Counters for one input.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StrictSourceReport {
    /// Display name of the input.
    pub name: String,
    /// How the input was read.
    pub format: StrictFormat,
    /// Lines that produced a host (duplicates included).
    pub accepted_lines: u64,
    /// Compiled `@@||host^$document` exception lines.
    pub exception_lines: u64,
    /// Sum of `skipped`.
    pub skipped_total: u64,
    /// Lines with `$document` (or, in host lists, host lines) that were not compiled.
    pub skipped: SkipCounts,
}

/// Counters for the compiled hosts.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StrictOutputReport {
    /// Distinct hosts before exceptions.
    pub candidates: u64,
    /// Hosts removed because an exception names them or one of their parents.
    pub exception_removed: u64,
    /// Hosts not emitted because a parent is emitted.
    pub parent_covered: u64,
    /// Emitted hosts.
    pub hosts: u64,
    /// Emitted exclusions (subdomains of emitted hosts that are not blocked).
    pub excluded: u64,
}

/// The strict blocking part of the compile report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StrictReport {
    /// Per-input counters, in input order.
    pub sources: Vec<StrictSourceReport>,
    /// Totals over the compiled hosts.
    pub output: StrictOutputReport,
}

/// The data file: sorted hosts (a host covers its subdomains) and sorted exclusions.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct StrictHosts {
    /// Hosts whose pages are blocked, subdomains included.
    pub hosts: Vec<String>,
    /// Subdomains of `hosts` that are not blocked.
    pub excluded: Vec<String>,
}

impl StrictReport {
    /// One line for the build log.
    pub fn summary(&self) -> String {
        let o = &self.output;
        let accepted: u64 = self.sources.iter().map(|s| s.accepted_lines).sum();
        let skipped: u64 = self.sources.iter().map(|s| s.skipped_total).sum();
        format!(
            "strict blocking: {} hosts ({} lines, {} removed by exceptions, {} parent-covered, {} excluded), {} skipped",
            o.hosts, accepted, o.exception_removed, o.parent_covered, o.excluded, skipped
        )
    }
}

/// Hosts and report.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StrictCompilation {
    /// The data file contents.
    pub rules: StrictHosts,
    /// Counters.
    pub report: StrictReport,
}

/// What one trimmed ABP line means to the strict pass.
#[derive(Debug, Clone, PartialEq, Eq)]
enum StrictLine<'a> {
    /// Not a `$document` rule.
    Ignore,
    /// `||host^$document`.
    Block(&'a str),
    /// `@@||host^$document`.
    Allow(&'a str),
    /// A `$document` rule in a form that is not compiled.
    Skip(SkipReason),
}

fn is_document_option(opt: &str) -> bool {
    matches!(opt, "document" | "doc")
}

/// Classifies a trimmed Adblock Plus line for the strict pass.
fn classify(line: &str) -> StrictLine<'_> {
    if line.is_empty()
        || line.starts_with('!')
        || line.starts_with('[')
        || crate::cosmetic::is_cosmetic_line(line)
    {
        return StrictLine::Ignore;
    }
    let (rest, exception) = match line.strip_prefix("@@") {
        Some(rest) => (rest, true),
        None => (line, false),
    };
    let Some((pattern, opts)) = rest.rsplit_once('$') else {
        return StrictLine::Ignore;
    };
    if !opts.split(',').any(is_document_option) {
        return StrictLine::Ignore;
    }
    if pattern.starts_with('/') && pattern.len() > 1 && pattern.ends_with('/') {
        return StrictLine::Skip(SkipReason::Regex);
    }
    if opts.split(',').any(|opt| opt.starts_with("domain=")) {
        return StrictLine::Skip(SkipReason::DomainScoped);
    }
    // An exception may carry page-level options as well (`$document,subdocument`,
    // `$document,elemhide`): the document part is what matters here.
    if !exception
        && !opts
            .split(',')
            .all(|opt| is_document_option(opt) || opt == "popup")
    {
        return StrictLine::Skip(SkipReason::UnsupportedOption);
    }
    let Some(anchored) = pattern.strip_prefix("||") else {
        return StrictLine::Skip(SkipReason::GenericPattern);
    };
    let Some(host) = anchored.strip_suffix('^') else {
        let host_end = anchored
            .find(['/', '^', '*', '|'])
            .unwrap_or(anchored.len());
        return StrictLine::Skip(if anchored[host_end..].starts_with('/') {
            if exception {
                SkipReason::PathException
            } else {
                SkipReason::PathRule
            }
        } else {
            SkipReason::GenericPattern
        });
    };
    if host.contains(['/', '*', '^', '|']) {
        return StrictLine::Skip(SkipReason::GenericPattern);
    }
    if exception {
        StrictLine::Allow(host)
    } else {
        StrictLine::Block(host)
    }
}

/// The host of a plain or hosts-file line, or `None` for blank and comment lines.
fn host_line(line: &str) -> Option<Result<&str, SkipReason>> {
    let line = line.split('#').next().unwrap_or_default().trim();
    if line.is_empty() {
        return None;
    }
    let mut fields = line.split_ascii_whitespace();
    let first = fields.next()?;
    let host = match (fields.next(), fields.next()) {
        (None, _) => first,
        (Some(host), None) if matches!(first, "0.0.0.0" | "127.0.0.1" | "::" | "::1") => host,
        _ => return Some(Err(SkipReason::Malformed)),
    };
    Some(Ok(host))
}

fn is_abp(text: &str) -> bool {
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .is_some_and(|first| first.starts_with("[Adblock Plus"))
}

/// Collects the strict blocking hosts of `inputs`.
///
/// Adblock Plus inputs contribute their `$document` rules. Other inputs are host lists:
/// with `hosts_are_strict` every host in them is blocked, otherwise they are ignored.
///
/// ```
/// use domain_compiler::{SourceText, compile_strict};
///
/// let easylist = SourceText::new("easylist.txt", "[Adblock Plus 2.0]\n||scam.test^$document\n||ads.test^\n||x.test/page$document\n@@||ok.scam.test^$document\n");
/// let malware = SourceText::new("hosts.txt", "# comment\n0.0.0.0 bad.test\nworse.test\n");
/// let compiled = compile_strict(&[easylist, malware], true);
/// assert_eq!(compiled.rules.hosts, ["bad.test", "scam.test", "worse.test"]);
/// assert_eq!(compiled.rules.excluded, ["ok.scam.test"]);
/// assert_eq!(compiled.report.sources[0].skipped_total, 1);
/// ```
pub fn compile_strict(inputs: &[SourceText<'_>], hosts_are_strict: bool) -> StrictCompilation {
    let mut blocked = BTreeSet::new();
    let mut allowed = BTreeSet::new();
    let mut sources = Vec::with_capacity(inputs.len());
    for input in inputs {
        let format = if is_abp(input.text) {
            StrictFormat::AdblockPlus
        } else if hosts_are_strict {
            StrictFormat::Hosts
        } else {
            StrictFormat::Ignored
        };
        let mut report = StrictSourceReport {
            name: input.name.to_owned(),
            format,
            accepted_lines: 0,
            exception_lines: 0,
            skipped_total: 0,
            skipped: SkipCounts::default(),
        };
        for line in input.text.lines() {
            match format {
                StrictFormat::Ignored => break,
                StrictFormat::AdblockPlus => match classify(line.trim()) {
                    StrictLine::Ignore => {}
                    StrictLine::Skip(reason) => report.skipped.record(reason),
                    StrictLine::Block(raw) => match Domain::try_from(raw) {
                        Ok(host) => {
                            report.accepted_lines += 1;
                            blocked.insert(host);
                        }
                        Err(_) => report.skipped.record(SkipReason::InvalidDomain),
                    },
                    StrictLine::Allow(raw) => match Domain::try_from(raw) {
                        Ok(host) => {
                            report.exception_lines += 1;
                            allowed.insert(host);
                        }
                        Err(_) => report.skipped.record(SkipReason::InvalidDomain),
                    },
                },
                StrictFormat::Hosts => match host_line(line) {
                    None => {}
                    Some(Err(reason)) => report.skipped.record(reason),
                    Some(Ok(raw)) => match Domain::try_from(raw) {
                        Ok(host) => {
                            report.accepted_lines += 1;
                            blocked.insert(host);
                        }
                        Err(_) => report.skipped.record(SkipReason::InvalidDomain),
                    },
                },
            }
        }
        report.skipped_total = report.skipped.total();
        sources.push(report);
    }

    let mut output = StrictOutputReport {
        candidates: count(blocked.len()),
        ..StrictOutputReport::default()
    };
    let before = blocked.len();
    blocked.retain(|host| !allowed.contains(host) && !host.has_ancestor_in(&allowed));
    output.exception_removed = count(before - blocked.len());
    let hosts: BTreeSet<&Domain> = blocked
        .iter()
        .filter(|host| !host.has_ancestor_in(&blocked))
        .collect();
    output.parent_covered = count(blocked.len() - hosts.len());
    let excluded: Vec<String> = allowed
        .iter()
        .filter(|host| host.has_ancestor_in(&blocked) && !host.has_ancestor_in(&allowed))
        .map(|host| host.as_str().to_owned())
        .collect();
    output.hosts = count(hosts.len());
    output.excluded = count(excluded.len());
    StrictCompilation {
        rules: StrictHosts {
            hosts: hosts.iter().map(|host| host.as_str().to_owned()).collect(),
            excluded,
        },
        report: StrictReport { sources, output },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn abp(lines: &str) -> String {
        format!("[Adblock Plus 2.0]\n{lines}\n")
    }

    #[test]
    fn classifies_document_rules() {
        assert_eq!(classify("||a.test^$document"), StrictLine::Block("a.test"));
        assert_eq!(classify("||a.test^$doc"), StrictLine::Block("a.test"));
        assert_eq!(
            classify("||a.test^$document,popup"),
            StrictLine::Block("a.test")
        );
        assert_eq!(
            classify("@@||a.test^$document"),
            StrictLine::Allow("a.test")
        );
        assert_eq!(
            classify("@@||a.test^$document,subdocument"),
            StrictLine::Allow("a.test")
        );
        for line in [
            "||a.test^",
            "||a.test^$script",
            "||a.test^$popup",
            "@@||a.test^$elemhide",
            "a.test##.ad",
            "! ||a.test^$document",
            "",
        ] {
            assert_eq!(classify(line), StrictLine::Ignore, "{line}");
        }
        for (line, reason) in [
            (
                "||a.test^$document,third-party",
                SkipReason::UnsupportedOption,
            ),
            ("||a.test^$document,script", SkipReason::UnsupportedOption),
            ("||a.test^$document,domain=b.test", SkipReason::DomainScoped),
            ("||a.test/page$document", SkipReason::PathRule),
            ("||a.test/*?x=$document", SkipReason::PathRule),
            ("@@||a.test/page$document", SkipReason::PathException),
            ("||a.$document", SkipReason::GenericPattern),
            ("||a.test^*x$document", SkipReason::GenericPattern),
            ("a.test$document", SkipReason::GenericPattern),
            ("/scam[0-9]/$document", SkipReason::Regex),
        ] {
            assert_eq!(classify(line), StrictLine::Skip(reason), "{line}");
        }
    }

    #[test]
    fn exceptions_remove_or_exclude_hosts() {
        let text = abp(
            "||a.test^$document\n||b.test^$document\n||c.b.test^$document\n||d.test^$document\n\
             @@||a.test^$document\n@@||ok.d.test^$document\n@@||b.test^$document,subdocument\n@@||elsewhere.test^$document",
        );
        let compiled = compile_strict(&[SourceText::new("l.txt", &text)], false);
        assert_eq!(compiled.rules.hosts, ["d.test"]);
        assert_eq!(compiled.rules.excluded, ["ok.d.test"]);
        let output = compiled.report.output;
        assert_eq!(
            (
                output.candidates,
                output.exception_removed,
                output.hosts,
                output.excluded
            ),
            (4, 3, 1, 1)
        );
        assert_eq!(compiled.report.sources[0].exception_lines, 4);
    }

    #[test]
    fn parents_cover_subdomains() {
        let text = abp("||x.test^$document\n||a.x.test^$doc\n||y.test^$document");
        let compiled = compile_strict(&[SourceText::new("l.txt", &text)], false);
        assert_eq!(compiled.rules.hosts, ["x.test", "y.test"]);
        assert_eq!(compiled.report.output.parent_covered, 1);
        assert_eq!(compiled.report.sources[0].accepted_lines, 3);
    }

    #[test]
    fn host_lists_count_only_when_strict() {
        let hosts = "# Title: test\n0.0.0.0 a.test\n127.0.0.1 b.test # note\nc.test\n0.0.0.0 localhost\n1.2.3.4 d.test\na.test b.test c.test\n\n";
        let input = [SourceText::new("hosts.txt", hosts)];
        let strict = compile_strict(&input, true);
        assert_eq!(strict.rules.hosts, ["a.test", "b.test", "c.test"]);
        let source = &strict.report.sources[0];
        assert_eq!(source.format, StrictFormat::Hosts);
        assert_eq!(source.accepted_lines, 3);
        assert_eq!(source.skipped.get(SkipReason::InvalidDomain), 1);
        assert_eq!(source.skipped.get(SkipReason::Malformed), 2);

        let ignored = compile_strict(&input, false);
        assert!(ignored.rules.hosts.is_empty());
        assert_eq!(ignored.report.sources[0].format, StrictFormat::Ignored);
        assert_eq!(ignored.report.sources[0].accepted_lines, 0);
    }

    #[test]
    fn invalid_hosts_are_counted() {
        let text = abp("||-bad.test^$document\n@@||x_y^$document\n||good.test^$document");
        let compiled = compile_strict(&[SourceText::new("l.txt", &text)], false);
        assert_eq!(compiled.rules.hosts, ["good.test"]);
        assert_eq!(
            compiled.report.sources[0]
                .skipped
                .get(SkipReason::InvalidDomain),
            2
        );
    }
}
