//! Element hiding rules of Adblock Plus lists.
//!
//! Compiled:
//! - `##selector`: hide on every site (generic);
//! - `a.test,b.test##selector`: hide on those sites and their subdomains;
//! - `name.*` in the domain list: any site `name.<suffix>` (see [`level_keys`]);
//! - `~a.test` in the domain list: not on that site (for a generic rule, an
//!   exception on that site);
//! - `a.test#@#selector` and `#@#selector`: element hiding exceptions;
//! - `@@||host^$generichide` / `$elemhide` / `$document` and
//!   `@@$generichide,domain=a.test|b.test`: no generic rules, or no hiding at
//!   all, on pages of those sites.
//!
//! Extended syntax (`#?#`, `:has-text()`, …) is counted as
//! [`SkipReason::Procedural`], script and style injection (`#$#`, `#%#`,
//! `##+js(…)`) as [`SkipReason::Scriptlet`], and selectors that fail CSS
//! validation as [`SkipReason::InvalidSelector`]. Wildcard exclusions
//! (`~name.*`) and wildcards in page exceptions are not supported.
//!
//! Each list is compiled on its own, like the network rules: exceptions only
//! apply to the rules of the same list.

use crate::{
    domain::Domain,
    report::count,
    selector::{HideSelector, SelectorKey, parse_hide_selectors},
    skip::{SkipCounts, SkipReason},
    source::SourceText,
};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

/// The element hiding marker of a rule line, and where it starts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Marker {
    Hide,
    Unhide,
    Procedural,
    Scriptlet,
}

/// Every marker that starts the cosmetic part of a line, longest first.
const MARKERS: [(&str, Marker); 8] = [
    ("#@?#", Marker::Procedural),
    ("#@$#", Marker::Scriptlet),
    ("#@%#", Marker::Scriptlet),
    ("#@#", Marker::Unhide),
    ("#?#", Marker::Procedural),
    ("#$#", Marker::Scriptlet),
    ("#%#", Marker::Scriptlet),
    ("##", Marker::Hide),
];

/// Finds the first cosmetic marker in `line`: `(domains, marker, body)`.
fn split_cosmetic(line: &str) -> Option<(&str, Marker, &str)> {
    let mut search = 0;
    while let Some(offset) = line[search..].find('#') {
        let start = search + offset;
        let rest = &line[start..];
        if let Some((text, marker)) = MARKERS.iter().find(|(text, _)| rest.starts_with(text)) {
            return Some((&line[..start], *marker, &rest[text.len()..]));
        }
        search = start + 1;
    }
    None
}

/// True if a line is an element hiding, extended or scriptlet rule. The network
/// rule pass uses this to count such lines as [`SkipReason::Cosmetic`].
pub(crate) fn is_cosmetic_line(line: &str) -> bool {
    split_cosmetic(line).is_some()
}

/// Page-level hiding exception kinds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PageException {
    GenericHide,
    ElemHide,
}

/// Second-level labels under which country code domains commonly register
/// names (`co.uk`, `com.au`). A wildcard site `name.*` matches `name` followed
/// by one label, or by two labels when the first of them is in this set. This
/// approximates the public suffixes without shipping the Public Suffix List;
/// the extension's runtime (`runtime/cosmetic.js`) uses the same set.
pub const WILDCARD_SUFFIX_LABELS: [&str; 17] = [
    "ac", "co", "com", "edu", "go", "gob", "gov", "ltd", "me", "mil", "ne", "net", "nic", "or",
    "org", "plc", "sch",
];

/// The site keys that match one host level, most specific first: the level
/// itself, then `name.*` for a one-label suffix, then `name.*` for a two-label
/// suffix listed in [`WILDCARD_SUFFIX_LABELS`].
///
/// ```
/// use domain_compiler::level_keys;
///
/// assert_eq!(level_keys("amazon.co.uk"), ["amazon.co.uk", "amazon.co.*", "amazon.*"]);
/// assert_eq!(level_keys("amazon.de"), ["amazon.de", "amazon.*"]);
/// assert_eq!(level_keys("shop.example.uk"), ["shop.example.uk", "shop.example.*"]);
/// assert_eq!(level_keys("test"), ["test"]);
/// ```
pub fn level_keys(level: &str) -> Vec<String> {
    let mut keys = vec![level.to_owned()];
    let labels: Vec<&str> = level.split('.').collect();
    let n = labels.len();
    if n >= 2 {
        keys.push(format!("{}.*", labels[..n - 1].join(".")));
    }
    if n >= 3 && WILDCARD_SUFFIX_LABELS.contains(&labels[n - 2]) {
        keys.push(format!("{}.*", labels[..n - 2].join(".")));
    }
    keys
}

/// The levels of a host, nearest first: the host, then its ancestors.
fn levels(host: &Domain) -> impl Iterator<Item = &str> {
    std::iter::once(host.as_str()).chain(host.ancestors())
}

/// One included site of a domain list.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
enum Site {
    /// `a.test`: that site and its subdomains.
    Exact(Domain),
    /// `name.*` (stored as `name.*`): every `name.<suffix>` site and its
    /// subdomains.
    Wildcard(String),
}

impl Site {
    fn parse(entry: &str) -> Option<Site> {
        match entry.strip_suffix(".*") {
            // The name must be a valid host once a suffix is added.
            Some(name) => Domain::try_from(format!("{name}.test").as_str())
                .ok()
                .map(|_| Site::Wildcard(format!("{}.*", name.to_ascii_lowercase()))),
            None => Domain::try_from(entry).ok().map(Site::Exact),
        }
    }

    /// The key of this site in the output's `sites` map.
    fn key(&self) -> &str {
        match self {
            Site::Exact(domain) => domain.as_str(),
            Site::Wildcard(key) => key,
        }
    }

    /// True if this site's rules apply on `host`.
    fn covers(&self, host: &Domain) -> bool {
        match self {
            Site::Exact(site) => host.is_within(site),
            Site::Wildcard(key) => levels(host).any(|level| level_keys(level).contains(key)),
        }
    }
}

/// The sites of a domain list: `a.test,name.*,~b.a.test`.
#[derive(Debug, Default)]
struct DomainList {
    include: BTreeSet<Site>,
    exclude: BTreeSet<Domain>,
    /// Some entry was not a valid domain (regular expression, IDN, wildcard
    /// exclusion, …).
    had_invalid: bool,
    /// Some entry was a wildcard exclusion (`~name.*`).
    had_wildcard_exclusion: bool,
}

impl DomainList {
    /// Whether a rule with this domain list applies on `host`: the most specific
    /// entry that `host` is within decides (the longest matching host level;
    /// within a level an exact site before `name.*`); with none, only a rule
    /// without included sites applies.
    fn applies_to(&self, host: &Domain) -> bool {
        for level in levels(host) {
            if self.exclude.contains(level) {
                return false;
            }
            for key in level_keys(level) {
                if self.include.iter().any(|site| site.key() == key) {
                    return true;
                }
            }
        }
        self.include.is_empty()
    }
}

fn parse_domain_list(text: &str, separator: char) -> DomainList {
    let mut list = DomainList::default();
    for entry in text
        .split(separator)
        .map(str::trim)
        .filter(|e| !e.is_empty())
    {
        match entry.strip_prefix('~') {
            Some(name) if name.ends_with(".*") => {
                list.had_invalid = true;
                list.had_wildcard_exclusion = true;
            }
            Some(name) => match Domain::try_from(name) {
                Ok(domain) => {
                    list.exclude.insert(domain);
                }
                Err(_) => list.had_invalid = true,
            },
            None => match Site::parse(entry) {
                Some(site) => {
                    list.include.insert(site);
                }
                None => list.had_invalid = true,
            },
        }
    }
    list
}

/// Classifies `@@…$generichide` / `$elemhide` / `$document` lines. `None` for
/// every other line. `$document` turns off all blocking on the page, so it
/// turns off element hiding as well.
fn classify_page_exception(
    line: &str,
) -> Option<Result<(PageException, BTreeSet<Domain>), SkipReason>> {
    let rest = line.strip_prefix("@@")?;
    let (pattern, options) = rest.rsplit_once('$')?;
    let mut kind = None;
    let mut domains = None;
    let mut other = false;
    for option in options.split(',') {
        match option {
            "elemhide" | "ehide" | "document" | "doc" => kind = Some(PageException::ElemHide),
            "generichide" | "ghide" => {
                kind.get_or_insert(PageException::GenericHide);
            }
            // Other page-level options on the same line do not narrow it.
            "genericblock" => {}
            _ => match option.strip_prefix("domain=") {
                Some(list) => domains = Some(list),
                None => other = true,
            },
        }
    }
    let kind = kind?;
    if other {
        return Some(Err(SkipReason::UnsupportedOption));
    }
    let sites = match (pattern, domains) {
        ("", Some(list)) => {
            let list = parse_domain_list(list, '|');
            // Wildcards are not supported here: only exact sites are kept.
            let sites: BTreeSet<Domain> = list
                .include
                .into_iter()
                .filter_map(|site| match site {
                    Site::Exact(domain) => Some(domain),
                    Site::Wildcard(_) => None,
                })
                .collect();
            if sites.is_empty() || !list.exclude.is_empty() || list.had_wildcard_exclusion {
                return Some(Err(SkipReason::InvalidDomain));
            }
            sites
        }
        (_, Some(_)) => return Some(Err(SkipReason::DomainScoped)),
        (pattern, None) => {
            let Some(anchored) = pattern.strip_prefix("||") else {
                return Some(Err(SkipReason::GenericPattern));
            };
            let host = anchored
                .strip_suffix('^')
                .or_else(|| anchored.strip_suffix('/'))
                .unwrap_or(anchored);
            if host.contains(['/', '*', '^', '|', ':', '?']) {
                return Some(Err(SkipReason::PathException));
            }
            match Domain::try_from(host) {
                Ok(domain) => BTreeSet::from([domain]),
                Err(_) => return Some(Err(SkipReason::InvalidDomain)),
            }
        }
    };
    Some(Ok((kind, sites)))
}

/// Element hiding rules for one site.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SiteRules {
    /// Selectors hidden on this site and its subdomains.
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    pub hide: BTreeSet<String>,
    /// Element hiding exceptions (`site#@#selector`): never hidden on this site
    /// and its subdomains, whichever rule hides them.
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    pub allow: BTreeSet<String>,
    /// Exclusions from site rules (`a.test,~m.a.test##…` gives `m.a.test`):
    /// not hidden on this site and its subdomains by rules for parent sites.
    /// A rule for this site or a subdomain still hides them.
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    pub exclude: BTreeSet<String>,
    /// Exclusions from generic rules (`~site##…`): generic selectors not used
    /// on this site and its subdomains.
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    pub generic_exclude: BTreeSet<String>,
}

/// Generic selectors grouped by what a page must contain for them to match.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct GenericRules {
    /// By element id (lower-cased).
    pub ids: BTreeMap<String, BTreeSet<String>>,
    /// By class name (lower-cased).
    pub classes: BTreeMap<String, BTreeSet<String>>,
    /// Selectors without a required id or class; they apply to every page.
    pub other: BTreeSet<String>,
}

/// The compiled element hiding rules of one list, as written to the output file.
///
/// Every collection is sorted, so the same input always gives the same bytes.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CosmeticRules {
    /// Rules for every site.
    pub generic: GenericRules,
    /// Rules and exceptions per site, keyed by domain or by `name.*` (see
    /// [`level_keys`]).
    pub sites: BTreeMap<String, SiteRules>,
    /// Sites where generic rules do not apply (`$generichide`).
    pub generic_hide: BTreeSet<String>,
    /// Sites where no element is hidden (`$elemhide`, `$document`).
    pub elem_hide: BTreeSet<String>,
}

/// Counters for one input list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CosmeticSourceReport {
    /// Display name of the input.
    pub name: String,
    /// `##` lines with at least one compiled selector.
    pub hide_lines: u64,
    /// `#@#` lines with at least one compiled selector.
    pub unhide_lines: u64,
    /// Compiled `$generichide`, `$elemhide` and `$document` exception lines.
    pub page_exception_lines: u64,
    /// Sum of `skipped`.
    pub skipped_total: u64,
    /// Lines (and, for invalid selectors, selectors) not compiled, by reason.
    pub skipped: SkipCounts,
}

/// Counters for the compiled rules.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CosmeticOutputReport {
    /// Distinct generic selectors.
    pub generic_selectors: u64,
    /// Generic selectors looked up by id or class.
    pub generic_keyed: u64,
    /// Generic selectors that apply to every page.
    pub generic_other: u64,
    /// Sites with rules or exceptions.
    pub sites: u64,
    /// Site-specific selectors, counted once per site.
    pub site_selectors: u64,
    /// Exceptions and exclusions, counted once per site.
    pub site_exceptions: u64,
    /// Sites with `$generichide`.
    pub generic_hide_sites: u64,
    /// Sites with `$elemhide`.
    pub elem_hide_sites: u64,
}

/// The element hiding part of the compile report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CosmeticReport {
    /// Per-input counters, in input order.
    pub sources: Vec<CosmeticSourceReport>,
    /// Totals over the compiled rules.
    pub output: CosmeticOutputReport,
}

/// A parsed hiding rule before merging.
struct HideRule {
    sites: DomainList,
    selector: HideSelector,
}

/// What the parse of all inputs collected.
#[derive(Default)]
struct Collected {
    hide: Vec<HideRule>,
    /// `(sites, selector)`; empty sites: everywhere.
    unhide: Vec<(BTreeSet<Site>, String)>,
    generic_hide: BTreeSet<Domain>,
    elem_hide: BTreeSet<Domain>,
}

/// Parses one cosmetic line into `collected`, updating `report`.
fn parse_line(line: &str, collected: &mut Collected, report: &mut CosmeticSourceReport) {
    if line.is_empty() || line.starts_with('!') || line.starts_with('[') {
        return;
    }
    if let Some(result) = classify_page_exception(line) {
        match result {
            Ok((kind, sites)) => {
                report.page_exception_lines += 1;
                match kind {
                    PageException::GenericHide => collected.generic_hide.extend(sites),
                    PageException::ElemHide => collected.elem_hide.extend(sites),
                }
            }
            Err(reason) => report.skipped.record(reason),
        }
        return;
    }
    let Some((domains, marker, body)) = split_cosmetic(line) else {
        return;
    };
    let body = body.trim();
    let reason = match marker {
        Marker::Procedural => Some(SkipReason::Procedural),
        Marker::Scriptlet => Some(SkipReason::Scriptlet),
        Marker::Hide | Marker::Unhide if body.starts_with("+js(") => Some(SkipReason::Scriptlet),
        // uBO style injection: `selector { property: value }` changes styles
        // instead of hiding, so none of its selectors may be hidden.
        Marker::Hide | Marker::Unhide if body.ends_with('}') && body.contains('{') => {
            Some(SkipReason::Scriptlet)
        }
        // uBO HTML filters (`##^…`) work on the response body, not the page.
        Marker::Hide | Marker::Unhide if body.starts_with('^') => Some(SkipReason::Procedural),
        Marker::Hide | Marker::Unhide if body.is_empty() => Some(SkipReason::Malformed),
        Marker::Hide | Marker::Unhide => None,
    };
    if let Some(reason) = reason {
        report.skipped.record(reason);
        return;
    }
    let sites = parse_domain_list(domains, ',');
    // A dropped wildcard exclusion would hide where the rule says not to.
    if sites.had_wildcard_exclusion
        || (sites.had_invalid && sites.include.is_empty() && !domains.trim().is_empty())
    {
        report.skipped.record(SkipReason::InvalidDomain);
        return;
    }
    let mut compiled = false;
    for parsed in parse_hide_selectors(body) {
        match parsed {
            Err(reason) => report.skipped.record(reason),
            Ok(selector) => {
                compiled = true;
                if marker == Marker::Hide {
                    collected.hide.push(HideRule {
                        sites: DomainList {
                            include: sites.include.clone(),
                            exclude: sites.exclude.clone(),
                            had_invalid: false,
                            had_wildcard_exclusion: false,
                        },
                        selector,
                    });
                } else if sites.exclude.is_empty() {
                    collected.unhide.push((sites.include.clone(), selector.css));
                } else {
                    // `~a.test#@#…` has no clear meaning; leave the rule alone.
                    report.skipped.record(SkipReason::UnsupportedOption);
                    return;
                }
            }
        }
    }
    if compiled {
        match marker {
            Marker::Hide => report.hide_lines += 1,
            _ => report.unhide_lines += 1,
        }
    }
}

/// Merges the parsed rules of one list into its output form.
fn merge(collected: Collected) -> CosmeticRules {
    let global_unhide: BTreeSet<String> = collected
        .unhide
        .iter()
        .filter(|(sites, _)| sites.is_empty())
        .map(|(_, css)| css.clone())
        .collect();
    let hide: Vec<HideRule> = collected
        .hide
        .into_iter()
        .filter(|rule| !global_unhide.contains(&rule.selector.css))
        .collect();
    // Every rule hiding a selector, to check exclusions against.
    let mut by_selector: BTreeMap<&str, Vec<&DomainList>> = BTreeMap::new();
    for rule in &hide {
        by_selector
            .entry(&rule.selector.css)
            .or_default()
            .push(&rule.sites);
    }
    // An exclusion (`~site`) only stops its own rule: when another rule of the
    // same kind (generic or site) still hides the selector on that site, it is
    // not an exclusion there.
    let hidden_elsewhere = |css: &str, site: &Domain, generic: bool| {
        by_selector[css]
            .iter()
            .any(|sites| sites.include.is_empty() == generic && sites.applies_to(site))
    };

    let mut generic: BTreeMap<String, SelectorKey> = BTreeMap::new();
    let mut sites: BTreeMap<String, SiteRules> = BTreeMap::new();
    for rule in &hide {
        let css = &rule.selector.css;
        for site in &rule.sites.include {
            sites
                .entry(site.key().to_owned())
                .or_default()
                .hide
                .insert(css.clone());
        }
        let is_generic = rule.sites.include.is_empty();
        for site in &rule.sites.exclude {
            // A site rule's exclusion only matters inside one of its sites.
            let relevant = is_generic || rule.sites.include.iter().any(|i| i.covers(site));
            if relevant && !hidden_elsewhere(css, site, is_generic) {
                let rules = sites.entry(site.as_str().to_owned()).or_default();
                let exclusions = if is_generic {
                    &mut rules.generic_exclude
                } else {
                    &mut rules.exclude
                };
                exclusions.insert(css.clone());
            }
        }
        if rule.sites.include.is_empty() {
            generic.insert(css.clone(), rule.selector.key.clone());
        }
    }
    // Site exceptions are kept only for selectors this list hides somewhere.
    let hidden: BTreeSet<&String> = generic
        .keys()
        .chain(sites.values().flat_map(|rules| rules.hide.iter()))
        .collect();
    let mut exceptions: Vec<(String, String)> = Vec::new();
    for (site_list, css) in &collected.unhide {
        if hidden.contains(css) {
            exceptions.extend(
                site_list
                    .iter()
                    .map(|site| (site.key().to_owned(), css.clone())),
            );
        }
    }
    for (site, css) in exceptions {
        sites.entry(site).or_default().allow.insert(css);
    }

    let mut output = CosmeticRules::default();
    for (css, key) in generic {
        match key {
            SelectorKey::Id(id) => output.generic.ids.entry(id).or_default().insert(css),
            SelectorKey::Class(class) => {
                output.generic.classes.entry(class).or_default().insert(css)
            }
            SelectorKey::None => output.generic.other.insert(css),
        };
    }
    output.sites = sites;
    output.generic_hide = collected
        .generic_hide
        .iter()
        .map(|d| d.as_str().to_owned())
        .collect();
    output.elem_hide = collected
        .elem_hide
        .iter()
        .map(|d| d.as_str().to_owned())
        .collect();
    output
}

impl CosmeticRules {
    /// The selectors hidden on a page of `host` whose elements carry the given
    /// ids and class names (lower-cased). This is the reference for the
    /// extension's runtime lookup:
    ///
    /// 1. nothing on a `$elemhide` site (or its subdomains);
    /// 2. site rules, from the top-level parent down to `host`: at each level,
    ///    the keys of [`level_keys`] from the least specific (`name.*`) to the
    ///    level itself; for each key, its site rule exclusions are removed
    ///    first, then its selectors added;
    /// 3. generic rules whose id or class occurs on the page, unless the site
    ///    has `$generichide` or a level has a generic exclusion for the selector;
    /// 4. exceptions (`#@#`) of any level removed last.
    pub fn hidden_on<'p>(
        &self,
        host: &Domain,
        ids: impl IntoIterator<Item = &'p str>,
        classes: impl IntoIterator<Item = &'p str>,
    ) -> BTreeSet<&str> {
        let mut levels: Vec<&str> = levels(host).collect();
        levels.reverse();
        if levels.iter().any(|level| self.elem_hide.contains(*level)) {
            return BTreeSet::new();
        }
        let mut hidden: BTreeSet<&str> = BTreeSet::new();
        let mut excluded: BTreeSet<&str> = BTreeSet::new();
        let mut allowed: BTreeSet<&str> = BTreeSet::new();
        let keys = levels
            .iter()
            .flat_map(|level| level_keys(level).into_iter().rev());
        for rules in keys.filter_map(|key| self.sites.get(&key)) {
            for css in &rules.exclude {
                hidden.remove(css.as_str());
            }
            excluded.extend(rules.generic_exclude.iter().map(String::as_str));
            hidden.extend(rules.hide.iter().map(String::as_str));
            allowed.extend(rules.allow.iter().map(String::as_str));
        }
        if !levels
            .iter()
            .any(|level| self.generic_hide.contains(*level))
        {
            let by_id = ids.into_iter().filter_map(|id| self.generic.ids.get(id));
            let by_class = classes
                .into_iter()
                .filter_map(|class| self.generic.classes.get(class));
            let generic = by_id
                .chain(by_class)
                .flatten()
                .chain(&self.generic.other)
                .map(String::as_str)
                .filter(|css| !excluded.contains(css));
            hidden.extend(generic);
        }
        hidden.retain(|css| !allowed.contains(css));
        hidden
    }

    /// Totals for the report.
    pub fn summary(&self) -> CosmeticOutputReport {
        let keyed = self
            .generic
            .ids
            .values()
            .chain(self.generic.classes.values())
            .map(BTreeSet::len)
            .sum();
        CosmeticOutputReport {
            generic_selectors: count(keyed + self.generic.other.len()),
            generic_keyed: count(keyed),
            generic_other: count(self.generic.other.len()),
            sites: count(self.sites.len()),
            site_selectors: count(self.sites.values().map(|rules| rules.hide.len()).sum()),
            site_exceptions: count(
                self.sites
                    .values()
                    .map(|rules| {
                        rules.allow.len() + rules.exclude.len() + rules.generic_exclude.len()
                    })
                    .sum(),
            ),
            generic_hide_sites: count(self.generic_hide.len()),
            elem_hide_sites: count(self.elem_hide.len()),
        }
    }
}

/// The compiled rules and the report.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CosmeticCompilation {
    /// Output rules.
    pub rules: CosmeticRules,
    /// Counters.
    pub report: CosmeticReport,
}

/// Compiles the element hiding rules of `inputs`, treated as one list.
///
/// Plain host lists contribute nothing. An input with no element hiding rules
/// gives empty output.
///
/// ```
/// use domain_compiler::{SourceText, compile_cosmetic};
///
/// let list = "[Adblock Plus 2.0]\n##.ad\nnews.test##.promo\nnews.test#@#.ad\n@@||shop.test^$generichide\n";
/// let compiled = compile_cosmetic(&[SourceText::new("easylist.txt", list)]);
/// assert!(compiled.rules.generic.classes["ad"].contains(".ad"));
/// assert!(compiled.rules.sites["news.test"].hide.contains(".promo"));
/// assert!(compiled.rules.sites["news.test"].allow.contains(".ad"));
/// assert!(compiled.rules.generic_hide.contains("shop.test"));
/// ```
pub fn compile_cosmetic(inputs: &[SourceText<'_>]) -> CosmeticCompilation {
    let mut collected = Collected::default();
    let mut sources = Vec::with_capacity(inputs.len());
    for input in inputs {
        let mut report = CosmeticSourceReport {
            name: input.name.to_owned(),
            hide_lines: 0,
            unhide_lines: 0,
            page_exception_lines: 0,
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
                parse_line(line.trim(), &mut collected, &mut report);
            }
        }
        report.skipped_total = report.skipped.total();
        sources.push(report);
    }
    let rules = merge(collected);
    let output = rules.summary();
    CosmeticCompilation {
        rules,
        report: CosmeticReport { sources, output },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn compile(text: &str) -> CosmeticCompilation {
        let list = format!("[Adblock Plus 2.0]\n{text}");
        compile_cosmetic(&[SourceText::new("t.txt", &list)])
    }

    fn skipped(text: &str, reason: SkipReason) -> u64 {
        compile(text).report.sources[0].skipped.get(reason)
    }

    #[test]
    fn finds_the_first_marker_and_ignores_network_lines() {
        assert_eq!(
            split_cosmetic("a.test##.ad"),
            Some(("a.test", Marker::Hide, ".ad"))
        );
        assert_eq!(
            split_cosmetic("a.test#@#.ad"),
            Some(("a.test", Marker::Unhide, ".ad"))
        );
        assert_eq!(
            split_cosmetic("a.test#@?#.x"),
            Some(("a.test", Marker::Procedural, ".x"))
        );
        assert_eq!(split_cosmetic("###ad"), Some(("", Marker::Hide, "#ad")));
        assert_eq!(
            split_cosmetic("a.test#$#abort"),
            Some(("a.test", Marker::Scriptlet, "abort"))
        );
        assert_eq!(split_cosmetic("||ads.test/#x"), None);
        assert_eq!(split_cosmetic("||ads.test^"), None);
    }

    #[test]
    fn indexes_generic_rules_by_id_and_class() {
        let rules = compile("###ad_300\n##.banner\n##div.wrap > a.sponsor\n##[data-ad]\n").rules;
        assert_eq!(
            rules.generic.ids["ad_300"],
            BTreeSet::from(["#ad_300".to_owned()])
        );
        assert_eq!(
            rules.generic.classes["banner"],
            BTreeSet::from([".banner".to_owned()])
        );
        assert!(rules.generic.classes["sponsor"].contains("div.wrap > a.sponsor"));
        assert_eq!(
            rules.generic.other,
            BTreeSet::from(["[data-ad]".to_owned()])
        );
    }

    #[test]
    fn site_rules_and_exclusions() {
        let rules =
            compile("a.test,b.test##.x\na.test,~m.a.test,~other.test##.y\n~c.test##.z\n").rules;
        assert!(rules.sites["a.test"].hide.contains(".x"));
        assert!(rules.sites["b.test"].hide.contains(".x"));
        assert!(rules.sites["m.a.test"].exclude.contains(".y"));
        assert!(
            !rules.sites.contains_key("other.test"),
            "exclusion outside the included sites"
        );
        assert!(rules.generic.classes["z"].contains(".z"));
        assert!(rules.sites["c.test"].generic_exclude.contains(".z"));
    }

    #[test]
    fn an_exclusion_does_not_cancel_another_rule() {
        let rules = compile("~c.test##.z\n##.z\na.test,~m.a.test##.y\nm.a.test##.y\n").rules;
        assert!(
            !rules.sites.contains_key("c.test"),
            "##.z still hides on c.test"
        );
        assert!(rules.sites["m.a.test"].exclude.is_empty());
        assert!(rules.sites["m.a.test"].hide.contains(".y"));
    }

    #[test]
    fn exceptions_apply_within_the_list_only_when_used() {
        let rules = compile("##.ad\na.test#@#.ad\na.test#@#.unused\n#@#.gone\n##.gone\n").rules;
        assert!(rules.sites["a.test"].allow.contains(".ad"));
        assert!(
            !rules
                .sites
                .get("a.test")
                .is_some_and(|r| r.allow.contains(".unused"))
        );
        assert!(
            !rules.generic.classes.contains_key("gone"),
            "a global exception removes the rule"
        );
    }

    #[test]
    fn page_exceptions() {
        let rules = compile(
            "@@||a.test^$generichide\n@@||b.test^$elemhide\n@@$generichide,domain=c.test|d.test\n@@||e.test^$genericblock,generichide\n",
        )
        .rules;
        assert_eq!(
            rules.generic_hide,
            BTreeSet::from(["a.test", "c.test", "d.test", "e.test"].map(String::from))
        );
        assert_eq!(rules.elem_hide, BTreeSet::from(["b.test".to_owned()]));
        assert_eq!(
            skipped("@@||a.test/search?$generichide", SkipReason::PathException),
            1
        );
        assert_eq!(
            skipped(
                "@@||a.test^$elemhide,subdocument,domain=b.test",
                SkipReason::UnsupportedOption
            ),
            1
        );
        assert_eq!(
            skipped("@@://localhost/$generichide", SkipReason::GenericPattern),
            1
        );
        assert_eq!(
            compile("@@||a.test^$third-party").report.sources[0].skipped_total,
            0,
            "network exception"
        );
    }

    #[test]
    fn wildcard_sites() {
        let rules = compile("shop.*,a.test##.x\nread.Shop.*##.y\nshop.*#@#.z\n##.z\n").rules;
        assert!(rules.sites["shop.*"].hide.contains(".x"));
        assert!(rules.sites["a.test"].hide.contains(".x"));
        assert!(rules.sites["read.shop.*"].hide.contains(".y"));
        assert!(rules.sites["shop.*"].allow.contains(".z"));
        let hidden = |host: &str| -> Vec<String> {
            let domain: Domain = host.parse().unwrap();
            rules
                .hidden_on(&domain, [], ["z"])
                .into_iter()
                .map(str::to_owned)
                .collect()
        };
        assert_eq!(hidden("shop.de"), [".x"]);
        assert_eq!(hidden("www.shop.co.uk"), [".x"]);
        assert_eq!(hidden("read.shop.com.au"), [".x", ".y"]);
        assert_eq!(
            hidden("shop.example.uk"),
            [".z"],
            "example is not a known second level"
        );
        assert_eq!(hidden("myshop.de"), [".z"]);
    }

    #[test]
    fn wildcard_sites_and_exclusions() {
        let rules = compile("shop.*,~shop.de,~m.shop.fr##.x\nshop.fr##.y\n").rules;
        assert!(rules.sites["shop.de"].exclude.contains(".x"));
        assert!(rules.sites["m.shop.fr"].exclude.contains(".x"));
        assert!(
            !rules.sites.contains_key("other.de"),
            "exclusion outside the included sites"
        );
        let hidden = |host: &str| {
            let domain: Domain = host.parse().unwrap();
            rules.hidden_on(&domain, [], []).len()
        };
        assert_eq!(hidden("shop.de"), 0);
        assert_eq!(hidden("www.shop.de"), 0);
        assert_eq!(hidden("shop.fr"), 2);
        assert_eq!(hidden("m.shop.fr"), 1, ".y is not excluded");
        assert_eq!(hidden("shop.co.uk"), 1);
    }

    #[test]
    fn document_exceptions_turn_off_element_hiding() {
        let compiled = compile(
            "@@||a.test^$document\n@@||b.test^$doc,generichide\n@@||c.test^$document,subdocument\n",
        );
        assert_eq!(
            compiled.rules.elem_hide,
            BTreeSet::from(["a.test", "b.test"].map(String::from))
        );
        assert_eq!(compiled.report.sources[0].page_exception_lines, 2);
        assert_eq!(
            compiled.report.sources[0]
                .skipped
                .get(SkipReason::UnsupportedOption),
            1
        );
        assert_eq!(
            skipped("@@$elemhide,domain=shop.*", SkipReason::InvalidDomain),
            1,
            "no wildcards in page exceptions"
        );
        assert_eq!(
            compile("@@$elemhide,domain=shop.*|a.test").rules.elem_hide,
            BTreeSet::from(["a.test".to_owned()])
        );
    }

    #[test]
    fn counts_what_it_does_not_compile() {
        assert_eq!(
            skipped("a.test#?#div:-abp-has(.x)", SkipReason::Procedural),
            1
        );
        assert_eq!(
            skipped("a.test##div:has-text(Ad)", SkipReason::Procedural),
            1
        );
        assert_eq!(
            skipped("a.test##^script:has-text(ad)", SkipReason::Procedural),
            1
        );
        assert_eq!(
            skipped("a.test#$#abort-on-property-read x", SkipReason::Scriptlet),
            1
        );
        assert_eq!(skipped("a.test##+js(noeval)", SkipReason::Scriptlet), 1);
        assert_eq!(skipped("a.test#%#window.x=1", SkipReason::Scriptlet), 1);
        assert_eq!(
            skipped(
                "a.test##.a, .b {min-height:0 !important;}",
                SkipReason::Scriptlet
            ),
            1
        );
        assert!(compile("a.test##.a, .b {top:0}").rules.sites.is_empty());
        assert_eq!(
            skipped("a.test##div::after", SkipReason::InvalidSelector),
            1
        );
        assert_eq!(
            skipped("a.test,~example.*##.ad", SkipReason::InvalidDomain),
            1
        );
        assert_eq!(skipped("~example.*##.ad", SkipReason::InvalidDomain), 1);
        assert_eq!(skipped("*.*##.ad", SkipReason::InvalidDomain), 1);
        assert_eq!(skipped("/re/##.ad", SkipReason::InvalidDomain), 1);
        assert_eq!(skipped("a.test##", SkipReason::Malformed), 1);
    }

    #[test]
    fn keeps_the_valid_selectors_of_a_rule() {
        let compiled = compile("a.test##.a, div::before, .b\n");
        assert_eq!(
            compiled.rules.sites["a.test"].hide,
            BTreeSet::from([".a".to_owned(), ".b".to_owned()])
        );
        assert_eq!(
            compiled.report.sources[0]
                .skipped
                .get(SkipReason::InvalidSelector),
            1
        );
        assert_eq!(compiled.report.sources[0].hide_lines, 1);
    }

    #[test]
    fn plain_lists_have_no_cosmetic_rules() {
        let compiled = compile_cosmetic(&[SourceText::new("domains.txt", "ads.test\n##.x\n")]);
        assert_eq!(compiled.rules, CosmeticRules::default());
    }
}
