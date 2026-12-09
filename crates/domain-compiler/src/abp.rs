//! Adblock Plus filter lists (EasyList).
//!
//! Only a narrow, unambiguous subset is compiled; every other rule line is
//! counted under a [`SkipReason`]. Lines are classified as borrowed `&str`
//! slices of the input, and a [`Domain`] is only allocated for hosts that are
//! actually kept.

use crate::{
    dnr::{PathFilter, ResourceType, TypedCondition},
    domain::{self, Domain},
    error::CompileError,
    skip::SkipReason,
    source::{ListSource, ParsedSource, SourceKind, SourceStats, SourceText},
};
use std::collections::{BTreeMap, BTreeSet};

/// An Adblock Plus list.
///
/// Compiled subset:
/// - `||host^`, optionally with `$third-party`, `$3p` or `$all`: whole-host block;
/// - `||host^$type[,type…][,third-party]`: block of those resource types only;
/// - `||host/path[$type…][,third-party]`: one `urlFilter` block per line;
/// - `@@||host^` with broad options: whole-host exception (removes blocks of that
///   host and its subdomains from this list).
///
/// `@@||host/path` exceptions are counted as [`SkipReason::PathException`] and
/// not compiled; typed and path blocks on an overlapping host are then skipped.
///
/// ```
/// use domain_compiler::{AbpList, ListSource, SkipReason, SourceText};
///
/// let text = "[Adblock Plus 2.0]\n||ads.test^\n||cdn.test^$script,3p\n||cdn.test/ad.js\n@@||ok.test/x.js\nexample.com##.ad\n";
/// let parsed = AbpList::new(SourceText::new("easylist.txt", text)).parse().unwrap();
/// assert_eq!(parsed.blocked.len(), 1);
/// assert_eq!(parsed.typed.values().map(|hosts| hosts.len()).sum::<usize>(), 1);
/// let filters: Vec<&str> = parsed.paths.iter().map(|path| path.url_filter()).collect();
/// assert_eq!(filters, ["||cdn.test/ad.js"]);
/// assert_eq!(parsed.stats.skipped.get(SkipReason::PathException), 1);
/// assert_eq!(parsed.stats.skipped.get(SkipReason::Cosmetic), 1);
/// ```
#[derive(Debug, Clone, Copy)]
pub struct AbpList<'a> {
    input: SourceText<'a>,
}

impl<'a> AbpList<'a> {
    /// Wraps an Adblock Plus list text.
    pub fn new(input: SourceText<'a>) -> Self {
        AbpList { input }
    }
}

/// What one trimmed ABP line means to the compiler. Hosts are unvalidated slices.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AbpLine<'a> {
    /// Blank line, `!` comment or `[Adblock Plus …]` header.
    Comment,
    /// Whole-host third-party block candidate.
    BlockHost(&'a str),
    /// Resource-type-restricted block candidate.
    TypedHost(&'a str, TypedCondition),
    /// `||host/path` block candidate; `types` empty means Chrome's default types.
    PathBlock {
        /// Unvalidated host.
        host: &'a str,
        /// Everything from the first `/` up to the options.
        path: &'a str,
        /// Blocked types (empty: default).
        types: BTreeSet<ResourceType>,
        /// `third-party`/`3p` was given.
        third_party: bool,
    },
    /// Whole-host exception candidate.
    AllowHost(&'a str),
    /// A network exception narrower than a whole host (path, `domain=`, …).
    /// It is not compiled, but typed rules that overlap its host are skipped.
    NarrowAllow(&'a str, SkipReason),
    /// A rule line that is not compiled.
    Skip(SkipReason),
}

const COSMETIC_MARKERS: [&str; 4] = ["##", "#@#", "#?#", "#$#"];

/// Options that are not resource types. Rules using them are not compiled.
const NON_TYPE_OPTIONS: [&str; 33] = [
    "~third-party",
    "~3p",
    "first-party",
    "1p",
    "~first-party",
    "~1p",
    "strict1p",
    "strict3p",
    "document",
    "doc",
    "~document",
    "~doc",
    "popup",
    "popunder",
    "important",
    "match-case",
    "~match-case",
    "badfilter",
    "elemhide",
    "ehide",
    "generichide",
    "ghide",
    "specifichide",
    "shide",
    "genericblock",
    "collapse",
    "~collapse",
    "inline-script",
    "inline-font",
    "empty",
    "mp4",
    "cname",
    "all",
];

/// Exception options that only affect page-level behaviour (hiding, popups,
/// whole-document allowlisting), never which subresource requests are blocked.
const PAGE_LEVEL_OPTIONS: [&str; 10] = [
    "generichide",
    "ghide",
    "elemhide",
    "ehide",
    "specifichide",
    "shide",
    "genericblock",
    "document",
    "doc",
    "popup",
];

/// Options of an `@@||host^$…` exception that do not narrow it below "all
/// third-party requests to this host" in a way that matters for blocking.
fn is_broad_3p_allow_options(opts: &str) -> bool {
    !opts.is_empty()
        && opts.split(',').all(|opt| {
            !opt.is_empty()
                && !opt.starts_with("domain=")
                && !matches!(
                    opt,
                    "~third-party"
                        | "~3p"
                        | "1p"
                        | "first-party"
                        | "generichide"
                        | "elemhide"
                        | "specifichide"
                        | "document"
                        | "doc"
                        | "popup"
                )
        })
}

/// Maps a canonical ABP resource-type option to its DNR type.
///
/// Only ABP's own spellings are accepted (`subdocument`, not `frame`;
/// `xmlhttprequest`, not `xhr`). `webrtc` has no DNR equivalent.
fn abp_resource_type(opt: &str) -> Option<ResourceType> {
    Some(match opt {
        "script" => ResourceType::Script,
        "image" => ResourceType::Image,
        "stylesheet" => ResourceType::Stylesheet,
        "object" => ResourceType::Object,
        "xmlhttprequest" => ResourceType::Xmlhttprequest,
        "subdocument" => ResourceType::SubFrame,
        "ping" => ResourceType::Ping,
        "media" => ResourceType::Media,
        "font" => ResourceType::Font,
        "websocket" => ResourceType::Websocket,
        "other" => ResourceType::Other,
        _ => return None,
    })
}

/// How the options of a `||host^$opts` block rule are compiled.
#[derive(Debug, Clone, PartialEq, Eq)]
enum BlockOptions {
    /// Only `third-party`, `3p` and/or `all`: a whole-host block.
    WholeHost,
    /// Resource types, optionally with `third-party`/`3p`.
    Typed(TypedCondition),
    /// Not compiled.
    Skip(SkipReason),
}

/// Options of a block rule that the compiler understands.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct RuleOptions {
    types: BTreeSet<ResourceType>,
    third_party: bool,
    all: bool,
}

/// Parses a block rule's option list, accepting only resource types,
/// `third-party`/`3p` and `all`.
fn parse_options(opts: &str) -> Result<RuleOptions, SkipReason> {
    if opts.is_empty() {
        return Err(SkipReason::Malformed);
    }
    let mut parsed = RuleOptions::default();
    let (mut domain_scoped, mut unsupported, mut negated, mut unknown, mut empty_option) =
        (false, false, false, false, false);
    for opt in opts.split(',') {
        match opt {
            "third-party" | "3p" => parsed.third_party = true,
            "all" => parsed.all = true,
            "" => empty_option = true,
            _ if opt.starts_with("domain=") => domain_scoped = true,
            _ => {
                if let Some(kind) = abp_resource_type(opt) {
                    parsed.types.insert(kind);
                } else if opt
                    .strip_prefix('~')
                    .is_some_and(|t| abp_resource_type(t).is_some())
                {
                    negated = true;
                } else if opt.contains('=') || NON_TYPE_OPTIONS.contains(&opt) {
                    unsupported = true;
                } else {
                    unknown = true;
                }
            }
        }
    }
    // Precedence when several problems occur: the most specific reason wins.
    if domain_scoped {
        Err(SkipReason::DomainScoped)
    } else if unsupported || (parsed.all && !parsed.types.is_empty()) {
        Err(SkipReason::UnsupportedOption)
    } else if negated {
        Err(SkipReason::NegatedType)
    } else if unknown {
        Err(SkipReason::UnknownType)
    } else if empty_option {
        Err(SkipReason::Malformed)
    } else {
        Ok(parsed)
    }
}

fn classify_block_options(opts: &str) -> BlockOptions {
    match parse_options(opts) {
        Err(reason) => BlockOptions::Skip(reason),
        Ok(parsed) if parsed.types.is_empty() => BlockOptions::WholeHost,
        Ok(RuleOptions {
            types, third_party, ..
        }) => BlockOptions::Typed(TypedCondition { types, third_party }),
    }
}

/// Classifies `||host/path[$opts]`, given the host and everything after it.
///
/// Options follow the typed-rule grammar except that `all` (which would add
/// `main_frame` and popups) is not translated. Precedence: options, then (at
/// parse time) the host, then the URL pattern itself.
fn classify_path_rule<'a>(host: &'a str, tail: &'a str) -> AbpLine<'a> {
    let (path, opts) = match tail.split_once('$') {
        None => (tail, None),
        Some((path, opts)) if !opts.contains('$') => (path, Some(opts)),
        // Several `$`: where the options start is ambiguous.
        Some(_) => return AbpLine::Skip(SkipReason::Malformed),
    };
    let (types, third_party) = match opts.map(parse_options) {
        None => (BTreeSet::new(), false),
        Some(Err(reason)) => return AbpLine::Skip(reason),
        Some(Ok(RuleOptions { all: true, .. })) => {
            return AbpLine::Skip(SkipReason::UnsupportedOption);
        }
        Some(Ok(RuleOptions {
            types, third_party, ..
        })) => (types, third_party),
    };
    AbpLine::PathBlock {
        host,
        path,
        types,
        third_party,
    }
}

/// Classifies the part of an `@@` line after the `@@`.
fn classify_exception(rest: &str) -> AbpLine<'_> {
    let Some(anchored) = rest.strip_prefix("||") else {
        return AbpLine::Skip(SkipReason::Exception);
    };
    // Whole-host exceptions: the historical rule, kept byte-for-byte.
    if let Some((raw_host, tail)) = anchored.split_once('^')
        && !tail.bytes().any(|b| b.is_ascii_whitespace())
        && domain::is_valid_host(raw_host)
    {
        let applies = match tail.strip_prefix('$') {
            None => tail.is_empty(),
            Some(opts) => is_broad_3p_allow_options(opts),
        };
        if applies {
            return AbpLine::AllowHost(raw_host);
        }
    }
    // Anything else names a host but allows less than all of it.
    let host_end = anchored
        .find(['^', '/', '$', '*', '|', ':'])
        .unwrap_or(anchored.len());
    let host = &anchored[..host_end];
    let reason = if !host.is_empty() && anchored[host_end..].starts_with('/') {
        SkipReason::PathException
    } else {
        SkipReason::Exception
    };
    let page_level = anchored
        .rsplit_once('$')
        .is_some_and(|(_, opts)| opts.split(',').any(|opt| PAGE_LEVEL_OPTIONS.contains(&opt)));
    if host.is_empty() || page_level {
        AbpLine::Skip(reason)
    } else {
        AbpLine::NarrowAllow(host, reason)
    }
}

/// Classifies one trimmed line of an Adblock Plus list.
pub(crate) fn classify_line(line: &str) -> AbpLine<'_> {
    if line.is_empty() || line.starts_with('!') || line.starts_with('[') {
        return AbpLine::Comment;
    }
    if COSMETIC_MARKERS.iter().any(|marker| line.contains(marker)) {
        return AbpLine::Skip(SkipReason::Cosmetic);
    }
    if let Some(rest) = line.strip_prefix("@@") {
        return classify_exception(rest);
    }

    let Some(rest) = line.strip_prefix("||") else {
        let is_regex =
            line.len() > 1 && line.starts_with('/') && (line.ends_with('/') || line.contains("/$"));
        return AbpLine::Skip(if is_regex {
            SkipReason::Regex
        } else {
            SkipReason::GenericPattern
        });
    };
    let host_end = rest.find(['/', '^', '$', '*', '|']).unwrap_or(rest.len());
    if host_end > 0 && rest[host_end..].starts_with('/') {
        return classify_path_rule(&rest[..host_end], &rest[host_end..]);
    }
    // Not `||host/…` and no `^`: `||ads.test$script`, `||ad*.test`, …
    let Some((raw_host, tail)) = rest.split_once('^') else {
        return AbpLine::Skip(SkipReason::GenericPattern);
    };
    if raw_host.contains('/') {
        return AbpLine::Skip(SkipReason::PathRule);
    }
    if raw_host.contains('*') {
        return AbpLine::Skip(SkipReason::GenericPattern);
    }
    if tail.bytes().any(|b| b.is_ascii_whitespace()) {
        return AbpLine::Skip(SkipReason::Malformed);
    }
    if tail.is_empty() {
        return AbpLine::BlockHost(raw_host);
    }
    match tail.strip_prefix('$') {
        Some(opts) => match classify_block_options(opts) {
            BlockOptions::WholeHost => AbpLine::BlockHost(raw_host),
            BlockOptions::Typed(condition) => AbpLine::TypedHost(raw_host, condition),
            BlockOptions::Skip(reason) => AbpLine::Skip(reason),
        },
        None if tail.contains('/') => AbpLine::Skip(SkipReason::PathRule),
        None => AbpLine::Skip(SkipReason::GenericPattern),
    }
}

/// True if `host` and some narrow exception host are equal or one contains the other.
fn overlaps_narrow_allow(host: &Domain, narrow: &BTreeSet<Domain>) -> bool {
    narrow.contains(host)
        || host.has_ancestor_in(narrow)
        || narrow.iter().any(|allowed| allowed.is_within(host))
}

impl ListSource for AbpList<'_> {
    fn kind(&self) -> SourceKind {
        SourceKind::AdblockPlus
    }

    fn parse(&self) -> Result<ParsedSource, CompileError> {
        let mut blocked = BTreeSet::new();
        let mut allowed = BTreeSet::new();
        let mut narrow_allowed = BTreeSet::new();
        let mut typed_candidates: Vec<(Domain, TypedCondition)> = Vec::new();
        let mut path_candidates: Vec<PathFilter> = Vec::new();
        let mut stats = SourceStats::default();

        for line in self.input.text.lines() {
            stats.total_lines += 1;
            match classify_line(line.trim()) {
                AbpLine::Comment => {}
                AbpLine::BlockHost(raw) => match Domain::try_from(raw) {
                    Ok(host) => {
                        stats.accepted_lines += 1;
                        blocked.insert(host);
                    }
                    Err(_) => stats.skipped.record(SkipReason::InvalidDomain),
                },
                AbpLine::TypedHost(raw, condition) => match Domain::try_from(raw) {
                    Ok(host) => {
                        stats.typed_lines += 1;
                        typed_candidates.push((host, condition));
                    }
                    Err(_) => stats.skipped.record(SkipReason::InvalidDomain),
                },
                AbpLine::PathBlock {
                    host,
                    path,
                    types,
                    third_party,
                } => match Domain::try_from(host)
                    .map_err(|_| SkipReason::InvalidDomain)
                    .and_then(|host| PathFilter::new(host, path, types, third_party))
                {
                    Ok(filter) => {
                        stats.path_lines += 1;
                        path_candidates.push(filter);
                    }
                    Err(reason) => stats.skipped.record(reason),
                },
                AbpLine::AllowHost(raw) => match Domain::try_from(raw) {
                    Ok(host) => {
                        allowed.insert(host);
                    }
                    Err(_) => stats.skipped.record(SkipReason::Exception),
                },
                AbpLine::NarrowAllow(raw, reason) => {
                    stats.skipped.record(reason);
                    if let Ok(host) = Domain::try_from(raw) {
                        narrow_allowed.insert(host);
                    }
                }
                AbpLine::Skip(reason) => stats.skipped.record(reason),
            }
        }

        let covered_by_allow =
            |host: &Domain| allowed.contains(host) || host.has_ancestor_in(&allowed);

        let before = blocked.len();
        blocked.retain(|host: &Domain| !covered_by_allow(host));
        stats.exception_deducted = (before - blocked.len()) as u64;
        if blocked.is_empty() {
            return Err(CompileError::NoUsableAbpRules {
                source: self.input.name.to_owned(),
            });
        }

        let mut typed: BTreeMap<TypedCondition, BTreeSet<Domain>> = BTreeMap::new();
        for (host, condition) in typed_candidates {
            if covered_by_allow(&host) {
                stats.typed_exception_deducted += 1;
            } else if overlaps_narrow_allow(&host, &narrow_allowed) {
                stats.skipped.record(SkipReason::ExceptionConflict);
            } else {
                typed.entry(condition).or_default().insert(host);
            }
        }

        let mut paths = BTreeSet::new();
        for filter in path_candidates {
            if covered_by_allow(filter.host()) {
                stats.path_exception_deducted += 1;
            } else if overlaps_narrow_allow(filter.host(), &narrow_allowed) {
                stats.skipped.record(SkipReason::ExceptionConflict);
            } else {
                paths.insert(filter);
            }
        }

        let exclusions = allowed
            .iter()
            .filter(|host| !host.has_ancestor_in(&allowed) && host.has_ancestor_in(&blocked))
            .cloned()
            .collect();
        Ok(ParsedSource {
            name: self.input.name.to_owned(),
            kind: SourceKind::AdblockPlus,
            blocked,
            exclusions,
            typed,
            paths,
            stats,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn skip_reason(line: &str) -> Option<SkipReason> {
        match classify_line(line) {
            AbpLine::Skip(reason) | AbpLine::NarrowAllow(_, reason) => Some(reason),
            AbpLine::Comment
            | AbpLine::BlockHost(_)
            | AbpLine::TypedHost(..)
            | AbpLine::PathBlock { .. }
            | AbpLine::AllowHost(_) => None,
        }
    }

    fn typed(types: &[ResourceType], third_party: bool) -> TypedCondition {
        TypedCondition {
            types: types.iter().copied().collect(),
            third_party,
        }
    }

    fn parse(text: &str) -> ParsedSource {
        AbpList::new(SourceText::new("t.txt", text))
            .parse()
            .unwrap()
    }

    #[test]
    fn classifies_compiled_lines() {
        assert_eq!(classify_line("||ads.test^"), AbpLine::BlockHost("ads.test"));
        assert_eq!(
            classify_line("||ads.test^$third-party"),
            AbpLine::BlockHost("ads.test")
        );
        assert_eq!(
            classify_line("||ads.test^$3p,all"),
            AbpLine::BlockHost("ads.test")
        );
        assert_eq!(classify_line("@@||ok.test^"), AbpLine::AllowHost("ok.test"));
        assert_eq!(
            classify_line("@@||ok.test^$image,stylesheet"),
            AbpLine::AllowHost("ok.test")
        );
        for comment in ["", "! Title: x", "[Adblock Plus 2.0]"] {
            assert_eq!(classify_line(comment), AbpLine::Comment);
        }
    }

    #[test]
    fn classifies_typed_rules_and_maps_subdocument_to_sub_frame() {
        use ResourceType::{Image, Script, SubFrame, Xmlhttprequest};
        assert_eq!(
            classify_line("||ads.test^$script"),
            AbpLine::TypedHost("ads.test", typed(&[Script], false))
        );
        assert_eq!(
            classify_line("||ads.test^$script,third-party,xmlhttprequest"),
            AbpLine::TypedHost("ads.test", typed(&[Script, Xmlhttprequest], true))
        );
        assert_eq!(
            classify_line("||ads.test^$subdocument,image,3p"),
            AbpLine::TypedHost("ads.test", typed(&[Image, SubFrame], true))
        );
    }

    #[test]
    fn skip_reason_cosmetic() {
        for line in [
            "example.com##.ad",
            "##.banner",
            "example.com#@#.ad",
            "x.com#?#div:-abp-has(.ad)",
            "x.com#$#abort-on-property-read ads",
        ] {
            assert_eq!(skip_reason(line), Some(SkipReason::Cosmetic), "{line}");
        }
    }

    #[test]
    fn skip_reason_exception() {
        for line in [
            "@@||ok.test^$generichide",
            "@@||ok.test^$domain=a.test",
            "@@/ads/good.js",
            "@@||ok.test^*/path",
        ] {
            assert_eq!(skip_reason(line), Some(SkipReason::Exception), "{line}");
        }
        assert_eq!(
            classify_line("@@||ok.test^$domain=a.test"),
            AbpLine::NarrowAllow("ok.test", SkipReason::Exception)
        );
        assert_eq!(
            classify_line("@@||ok.test^$generichide"),
            AbpLine::Skip(SkipReason::Exception)
        );
    }

    #[test]
    fn skip_reason_path_exception() {
        for line in [
            "@@||ok.test/path",
            "@@||ok.test/path^",
            "@@||ok.test/ads.js$script,domain=a.test",
            "@@||ok.test/page$document",
        ] {
            assert_eq!(skip_reason(line), Some(SkipReason::PathException), "{line}");
        }
        assert_eq!(
            classify_line("@@||ok.test/path^"),
            AbpLine::NarrowAllow("ok.test", SkipReason::PathException)
        );
        assert_eq!(
            classify_line("@@||ok.test/page$document"),
            AbpLine::Skip(SkipReason::PathException),
            "page-level exceptions do not block typed or path rules"
        );
        let parsed = parse(
            "[Adblock Plus 2.0]\n||anchor.test^\n||ok.test/ads/x.js\n@@||ok.test/ads/y.js\n@@||ok.test/ads/z.js^$script\n",
        );
        assert_eq!(parsed.stats.skipped.get(SkipReason::PathException), 2);
        assert!(
            parsed.paths.is_empty(),
            "the overlapping path block is skipped"
        );
    }

    #[test]
    fn skip_reason_path_rule() {
        for line in ["||cdn.test^*/ads/", "||cdn.test^/ads", "||ad*.test/x^"] {
            assert_eq!(skip_reason(line), Some(SkipReason::PathRule), "{line}");
        }
        let parsed =
            parse("[Adblock Plus 2.0]\n||anchor.test^\n||cdn.test/a|b\n||cdn.test/a||b.js\n");
        assert_eq!(parsed.stats.skipped.get(SkipReason::PathRule), 2);
        assert!(parsed.paths.is_empty());
    }

    #[test]
    fn skip_reason_non_ascii_url_filter() {
        let parsed = parse(
            "[Adblock Plus 2.0]\n||anchor.test^\n||cdn.test/werbung/anzeige-\u{fc}ber.js\n||cdn.test/\u{5e7f}\u{544a}/$image\n||cdn.test/ok.js\n",
        );
        assert_eq!(parsed.stats.skipped.get(SkipReason::NonAsciiUrlFilter), 2);
        assert_eq!(parsed.stats.path_lines, 1);
        let filters: Vec<&str> = parsed.paths.iter().map(PathFilter::url_filter).collect();
        assert_eq!(filters, ["||cdn.test/ok.js"]);
    }

    #[test]
    fn classifies_path_rules_with_typed_options() {
        use ResourceType::{Script, SubFrame};
        assert_eq!(
            classify_line("||cdn.test/ads/*.js^$script,third-party"),
            AbpLine::PathBlock {
                host: "cdn.test",
                path: "/ads/*.js^",
                types: [Script].into(),
                third_party: true,
            }
        );
        assert_eq!(
            classify_line("||cdn.test/frame|$subdocument"),
            AbpLine::PathBlock {
                host: "cdn.test",
                path: "/frame|",
                types: [SubFrame].into(),
                third_party: false,
            }
        );
        assert_eq!(
            classify_line("||Cdn.Test/Ads/"),
            AbpLine::PathBlock {
                host: "Cdn.Test",
                path: "/Ads/",
                types: BTreeSet::new(),
                third_party: false,
            }
        );
        for (line, reason) in [
            ("||cdn.test/ads/$domain=a.test", SkipReason::DomainScoped),
            ("||cdn.test/ads/$all", SkipReason::UnsupportedOption),
            (
                "||cdn.test/ads/$~third-party",
                SkipReason::UnsupportedOption,
            ),
            ("||cdn.test/ads/$~script", SkipReason::NegatedType),
            ("||cdn.test/ads/$xhr", SkipReason::UnknownType),
            ("||cdn.test/ads/$", SkipReason::Malformed),
            ("||cdn.test/a$b$script", SkipReason::Malformed),
        ] {
            assert_eq!(skip_reason(line), Some(reason), "{line}");
        }
    }

    #[test]
    fn parses_path_rules_into_filters() {
        let parsed = parse(
            "[Adblock Plus 2.0]\n||anchor.test^\n||Cdn.Test/Ads/\n||cdn.test/Ads/\n||bad..test/x\n||cdn.test/a b\n||gone.test/ad.js\n@@||gone.test^\n",
        );
        let filters: Vec<&str> = parsed.paths.iter().map(PathFilter::url_filter).collect();
        assert_eq!(
            filters,
            ["||cdn.test/Ads/"],
            "host lower-cased, path kept, de-duplicated"
        );
        assert_eq!(parsed.stats.path_lines, 3);
        assert_eq!(parsed.stats.path_exception_deducted, 1);
        assert_eq!(parsed.stats.skipped.get(SkipReason::InvalidDomain), 1);
    }

    #[test]
    fn skip_reason_domain_scoped() {
        for line in [
            "||ads.test^$domain=news.test",
            "||ads.test^$script,domain=a.test|b.test",
            "||ads.test^$popup,domain=a.test",
        ] {
            assert_eq!(skip_reason(line), Some(SkipReason::DomainScoped), "{line}");
        }
    }

    #[test]
    fn skip_reason_unsupported_option() {
        for line in [
            "||ads.test^$popup",
            "||ads.test^$important",
            "||ads.test^$~third-party",
            "||ads.test^$csp=script-src",
            "||ads.test^$script,document",
            "||ads.test^$script,all",
        ] {
            assert_eq!(
                skip_reason(line),
                Some(SkipReason::UnsupportedOption),
                "{line}"
            );
        }
    }

    #[test]
    fn skip_reason_negated_type() {
        for line in [
            "||ads.test^$~image",
            "||ads.test^$~script,third-party",
            "||ads.test^$script,~subdocument",
        ] {
            assert_eq!(skip_reason(line), Some(SkipReason::NegatedType), "{line}");
        }
    }

    #[test]
    fn skip_reason_unknown_type() {
        for line in [
            "||ads.test^$webrtc",
            "||ads.test^$xhr",
            "||ads.test^$script,frame",
        ] {
            assert_eq!(skip_reason(line), Some(SkipReason::UnknownType), "{line}");
        }
    }

    #[test]
    fn skip_reason_regex() {
        for line in [r"/banner\d+\.gif/", r"/^https?:\/\/ads\./$script"] {
            assert_eq!(skip_reason(line), Some(SkipReason::Regex), "{line}");
        }
    }

    #[test]
    fn skip_reason_generic_pattern() {
        for line in [
            "/ads/*",
            "-ad-banner.",
            "|http://ads.",
            "||ad*.test^",
            "||ads.test$script",
            "||ads.test^|",
        ] {
            assert_eq!(
                skip_reason(line),
                Some(SkipReason::GenericPattern),
                "{line}"
            );
        }
    }

    #[test]
    fn skip_reason_invalid_domain_is_counted_at_parse_time() {
        let parsed = parse(
            "[Adblock Plus 2.0]\n||ok.test^\n||bad..test^\n||-bad.test^$3p\n||x_y.test^$script\n",
        );
        assert_eq!(parsed.stats.skipped.get(SkipReason::InvalidDomain), 3);
        assert_eq!(parsed.stats.accepted_lines, 1);
    }

    #[test]
    fn skip_reason_malformed() {
        for line in [
            "||ads.test^$",
            "||ads.test^$third-party,",
            "||ads.test^ $3p",
        ] {
            assert_eq!(skip_reason(line), Some(SkipReason::Malformed), "{line}");
        }
    }

    #[test]
    fn skip_reason_exception_conflict() {
        let parsed = parse(
            "[Adblock Plus 2.0]\n||anchor.test^\n||cdn.test^$script\n@@||cdn.test/ok.js\n||sub.img.test^$image,3p\n@@||img.test^$domain=site.test\n||far.test^$script\n@@||x.far.test^$generichide",
        );
        assert_eq!(parsed.stats.skipped.get(SkipReason::ExceptionConflict), 2);
        let hosts: Vec<&str> = parsed
            .typed
            .values()
            .flatten()
            .map(Domain::as_str)
            .collect();
        assert_eq!(hosts, ["far.test"], "page-level exceptions do not conflict");
    }

    #[test]
    fn counts_exception_deductions_and_lines() {
        let parsed = parse(
            "[Adblock Plus 2.0]\n! c\n||a.test^\n||b.a.test^\n||c.test^\n@@||a.test^\n||x.a.test^$script\n",
        );
        assert_eq!(parsed.stats.total_lines, 7);
        assert_eq!(parsed.stats.accepted_lines, 3);
        assert_eq!(parsed.stats.exception_deducted, 2);
        assert_eq!(parsed.stats.typed_lines, 1);
        assert_eq!(parsed.stats.typed_exception_deducted, 1);
        assert_eq!(parsed.blocked.len(), 1);
        assert!(parsed.typed.is_empty());
    }
}
