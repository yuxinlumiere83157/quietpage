//! Evidence-backed scoped allow exceptions (`scoped-exceptions.json`).

use crate::{
    dnr::{DnrRule, ResourceType},
    domain::Domain,
    error::CompileError,
};
use serde::{Deserialize, Deserializer, de};
use std::collections::BTreeSet;

/// "Allow `resource_types` from `request_domain` when initiated by `initiator_domain`".
///
/// Ordering is lexicographic over (initiator, request, types), which fixes the
/// order and IDs of the emitted allow rules regardless of the file's order.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(try_from = "RawException")]
pub struct ScopedException {
    /// Site whose requests are allowed (and its subdomains).
    pub initiator_domain: Domain,
    /// Blocked host that is allowed for that site (and its subdomains).
    pub request_domain: Domain,
    /// Sorted, de-duplicated resource types; a subset of the default block types.
    pub resource_types: Vec<ResourceType>,
}

/// A host name in the exception file; surrounding whitespace is ignored.
struct ConfigDomain(Domain);

impl<'de> Deserialize<'de> for ConfigDomain {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        let trimmed = raw.trim();
        Domain::try_from(trimmed)
            .map(ConfigDomain)
            .map_err(|reason| de::Error::custom(format!("invalid domain `{trimmed}`: {reason}")))
    }
}

/// A resource type allowed in the exception file: one of the default block types.
struct ConfigResourceType(ResourceType);

impl<'de> Deserialize<'de> for ConfigResourceType {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        ResourceType::from_dnr_name(&raw)
            .filter(|kind| kind.is_default_block_type())
            .map(ConfigResourceType)
            .ok_or_else(|| de::Error::custom(format!("unsupported resourceType: {raw}")))
    }
}

/// `reason` is free text, but must be a string when present (not `null`).
fn reason_text<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<String>, D::Error> {
    String::deserialize(deserializer).map(Some)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RawException {
    initiator_domain: ConfigDomain,
    request_domain: ConfigDomain,
    resource_types: Vec<ConfigResourceType>,
    #[serde(rename = "reason", default, deserialize_with = "reason_text")]
    _reason: Option<String>,
}

impl TryFrom<RawException> for ScopedException {
    type Error = String;

    fn try_from(raw: RawException) -> Result<Self, Self::Error> {
        if raw.resource_types.is_empty() {
            return Err("resourceTypes must not be empty".to_owned());
        }
        let (initiator_domain, request_domain) = (raw.initiator_domain.0, raw.request_domain.0);
        if initiator_domain == request_domain {
            return Err("initiatorDomain and requestDomain must differ".to_owned());
        }
        let types: BTreeSet<ResourceType> = raw.resource_types.into_iter().map(|t| t.0).collect();
        Ok(ScopedException {
            initiator_domain,
            request_domain,
            resource_types: types.into_iter().collect(),
        })
    }
}

/// Parses and validates the scoped exception file.
///
/// The result is sorted; duplicates (after lower-casing) are rejected. Errors
/// carry the file name plus the JSON line and column.
///
/// ```
/// use domain_compiler::parse_scoped_exceptions;
///
/// let json = r#"[{"initiatorDomain": "site.test", "requestDomain": "CDN.test", "resourceTypes": ["image"]}]"#;
/// let parsed = parse_scoped_exceptions("exceptions.json", json).unwrap();
/// assert_eq!(parsed[0].request_domain.as_str(), "cdn.test");
///
/// let err = parse_scoped_exceptions("exceptions.json", "[\n {\"initiatorDomain\": 1}]").unwrap_err();
/// assert!(err.to_string().starts_with("exceptions.json:2:"));
/// ```
pub fn parse_scoped_exceptions(
    name: &str,
    text: &str,
) -> Result<Vec<ScopedException>, CompileError> {
    let mut exceptions: Vec<ScopedException> = serde_json::from_str(text).map_err(|error| {
        let (line, column) = (error.line(), error.column());
        let full = error.to_string();
        let suffix = format!(" at line {line} column {column}");
        let message = full.strip_suffix(&suffix).unwrap_or(&full).to_owned();
        CompileError::ScopedExceptions {
            source: name.to_owned(),
            line,
            column,
            message,
        }
    })?;

    let mut seen = BTreeSet::new();
    for (index, exception) in exceptions.iter().enumerate() {
        if !seen.insert(exception) {
            return Err(CompileError::DuplicateScopedException {
                source: name.to_owned(),
                index,
            });
        }
    }
    exceptions.sort();
    Ok(exceptions)
}

/// Appends one scoped allow rule per exception whose request domain is blocked by
/// one of `rules` (the whole-domain block rules). Exceptions for hosts that are
/// not blocked are dropped, so stale entries never widen what is allowed.
pub(crate) fn append_scoped_allows(rules: &mut Vec<DnrRule>, exceptions: &[ScopedException]) {
    let mut sorted: Vec<&ScopedException> = exceptions.iter().collect();
    sorted.sort();
    sorted.dedup();

    let block_count = rules.len();
    for exception in sorted {
        if !rules[..block_count]
            .iter()
            .any(|rule| rule.blocks_host(&exception.request_domain))
        {
            continue;
        }
        let id = next_rule_id(rules);
        rules.push(DnrRule::scoped_allow(
            id,
            exception.initiator_domain.clone(),
            exception.request_domain.clone(),
            exception.resource_types.clone(),
        ));
    }
}

/// The ID for the next rule appended to `rules` (IDs are 1-based and contiguous).
pub(crate) fn next_rule_id(rules: &[DnrRule]) -> u32 {
    u32::try_from(rules.len() + 1).unwrap_or(u32::MAX)
}
