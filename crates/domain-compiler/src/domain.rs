//! Validated, lower-cased host names.
//!
//! [`Domain`] is the only way host names enter the compiler: it can only be built
//! through [`TryFrom<&str>`] or [`FromStr`], and construction both lower-cases and
//! validates the input. Every later stage can therefore rely on two invariants
//! without re-checking them: the value is a syntactically valid multi-label host
//! name, and it is lower-case ASCII.

use serde::Serialize;
use std::{borrow::Borrow, collections::BTreeSet, fmt, str::FromStr};

/// Maximum length of a host name in its textual form.
const MAX_DOMAIN_LEN: usize = 253;
/// Maximum length of a single label.
const MAX_LABEL_LEN: usize = 63;

/// A validated, lower-cased host name such as `ads.example.com`.
///
/// Invariants (enforced at construction, never re-checked):
/// - at least two non-empty labels separated by `.`;
/// - at most 253 bytes, each label at most 63 bytes;
/// - labels contain only ASCII letters, digits and `-`, and do not start or end with `-`;
/// - all letters are lower-case.
///
/// `Domain` orders and compares exactly like its string form, and implements
/// [`Borrow<str>`], so a `BTreeSet<Domain>` can be probed with `&str` suffixes.
///
/// ```
/// use domain_compiler::Domain;
///
/// let host = Domain::try_from("Ads.Example.COM").unwrap();
/// assert_eq!(host.as_str(), "ads.example.com");
/// assert!(Domain::try_from("localhost").is_err());
/// assert!("-bad.example".parse::<Domain>().is_err());
/// ```
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct Domain(String);

/// Why a string was rejected as a [`Domain`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DomainError {
    /// The input has no `.` separator (single-label names are never blocked).
    SingleLabel,
    /// The input is longer than 253 bytes.
    TooLong,
    /// A label is empty (`a..b`, leading or trailing dot).
    EmptyLabel,
    /// A label is longer than 63 bytes.
    LabelTooLong,
    /// A label starts or ends with `-`.
    HyphenEdge,
    /// A label contains a byte other than ASCII alphanumerics and `-`.
    InvalidCharacter,
}

impl fmt::Display for DomainError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let text = match self {
            DomainError::SingleLabel => "host name needs at least two labels",
            DomainError::TooLong => "host name is longer than 253 bytes",
            DomainError::EmptyLabel => "host name has an empty label",
            DomainError::LabelTooLong => "host name label is longer than 63 bytes",
            DomainError::HyphenEdge => "host name label starts or ends with '-'",
            DomainError::InvalidCharacter => {
                "host name contains a character other than a-z, 0-9, '-' and '.'"
            }
        };
        f.write_str(text)
    }
}

impl std::error::Error for DomainError {}

fn validate(host: &str) -> Result<(), DomainError> {
    if !host.contains('.') {
        return Err(DomainError::SingleLabel);
    }
    if host.len() > MAX_DOMAIN_LEN {
        return Err(DomainError::TooLong);
    }
    for label in host.split('.') {
        if label.is_empty() {
            return Err(DomainError::EmptyLabel);
        }
        if label.len() > MAX_LABEL_LEN {
            return Err(DomainError::LabelTooLong);
        }
        if label.starts_with('-') || label.ends_with('-') {
            return Err(DomainError::HyphenEdge);
        }
        if !label
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Err(DomainError::InvalidCharacter);
        }
    }
    Ok(())
}

/// Validates without allocating; used to classify borrowed slices before a
/// [`Domain`] is built.
pub(crate) fn is_valid_host(host: &str) -> bool {
    validate(host).is_ok()
}

impl TryFrom<&str> for Domain {
    type Error = DomainError;

    /// Validates `value` and stores its lower-cased form. No trimming is done:
    /// surrounding whitespace is an [`DomainError::InvalidCharacter`].
    fn try_from(value: &str) -> Result<Self, Self::Error> {
        validate(value)?;
        Ok(Domain(value.to_ascii_lowercase()))
    }
}

impl FromStr for Domain {
    type Err = DomainError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Domain::try_from(s)
    }
}

impl Domain {
    /// The lower-cased host name.
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Strict ancestors of this host, nearest first, as suffix slices.
    ///
    /// The last item is the top-level label, which is never a valid `Domain`
    /// itself; callers only use the suffixes as set lookup keys.
    ///
    /// ```
    /// use domain_compiler::Domain;
    ///
    /// let host: Domain = "a.b.example.com".parse().unwrap();
    /// let parents: Vec<&str> = host.ancestors().collect();
    /// assert_eq!(parents, ["b.example.com", "example.com", "com"]);
    /// ```
    pub fn ancestors(&self) -> impl Iterator<Item = &str> {
        let host = self.as_str();
        host.match_indices('.')
            .map(move |(dot, _)| &host[dot + 1..])
    }

    /// True if `self` equals `other` or is a subdomain of it, i.e. a DNR
    /// `requestDomains: [other]` entry matches requests to `self`.
    ///
    /// ```
    /// use domain_compiler::Domain;
    ///
    /// let parent: Domain = "example.com".parse().unwrap();
    /// let child: Domain = "cdn.example.com".parse().unwrap();
    /// let lookalike: Domain = "notexample.com".parse().unwrap();
    /// assert!(child.is_within(&parent));
    /// assert!(parent.is_within(&parent));
    /// assert!(!lookalike.is_within(&parent));
    /// assert!(!parent.is_within(&child));
    /// ```
    pub fn is_within(&self, other: &Domain) -> bool {
        let (host, base) = (self.as_str(), other.as_str());
        host == base
            || (host.len() > base.len()
                && host.ends_with(base)
                && host.as_bytes()[host.len() - base.len() - 1] == b'.')
    }
}

impl Domain {
    /// True if a strict ancestor of `self` is in `hosts`.
    ///
    /// ```
    /// use std::collections::BTreeSet;
    /// use domain_compiler::Domain;
    ///
    /// let hosts: BTreeSet<Domain> = ["example.com".parse().unwrap()].into();
    /// assert!("a.example.com".parse::<Domain>().unwrap().has_ancestor_in(&hosts));
    /// assert!(!"example.com".parse::<Domain>().unwrap().has_ancestor_in(&hosts));
    /// ```
    pub fn has_ancestor_in(&self, hosts: &BTreeSet<Domain>) -> bool {
        self.ancestors().any(|parent| hosts.contains(parent))
    }

    /// The nearest strict ancestor of `self` that is in `hosts`.
    pub fn nearest_ancestor_in<'s>(&self, hosts: &'s BTreeSet<Domain>) -> Option<&'s Domain> {
        self.ancestors().find_map(|parent| hosts.get(parent))
    }

    /// Walks up from `self`: true if an ancestor in `same_kind` is reached before
    /// any ancestor in `opposite_kind`.
    ///
    /// Used to decide whether a block (or exclusion) is redundant because a
    /// nearer ancestor of the same kind already expresses it.
    pub fn is_covered_by_ancestor(
        &self,
        same_kind: &BTreeSet<Domain>,
        opposite_kind: &BTreeSet<Domain>,
    ) -> bool {
        for parent in self.ancestors() {
            if opposite_kind.contains(parent) {
                return false;
            }
            if same_kind.contains(parent) {
                return true;
            }
        }
        false
    }
}

impl Borrow<str> for Domain {
    fn borrow(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for Domain {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_each_invalid_shape_with_its_reason() {
        let cases = [
            ("localhost", DomainError::SingleLabel),
            ("a..test", DomainError::EmptyLabel),
            (".a.test", DomainError::EmptyLabel),
            ("-a.test", DomainError::HyphenEdge),
            ("a-.test", DomainError::HyphenEdge),
            ("*.test", DomainError::InvalidCharacter),
            ("a.test/path", DomainError::InvalidCharacter),
            (" a.test", DomainError::InvalidCharacter),
        ];
        for (input, reason) in cases {
            assert_eq!(Domain::try_from(input), Err(reason), "{input}");
        }
        let long_label = format!("{}.test", "a".repeat(64));
        assert_eq!(
            Domain::try_from(long_label.as_str()),
            Err(DomainError::LabelTooLong)
        );
        let long_host = format!("{}test", "abcdefghi.".repeat(26));
        assert_eq!(
            Domain::try_from(long_host.as_str()),
            Err(DomainError::TooLong)
        );
    }

    #[test]
    fn orders_like_its_string_form() {
        let mut hosts: Vec<Domain> = ["z.test", "A.test", "a.b.test"]
            .iter()
            .map(|s| s.parse().unwrap())
            .collect();
        hosts.sort();
        let names: Vec<&str> = hosts.iter().map(Domain::as_str).collect();
        assert_eq!(names, ["a.b.test", "a.test", "z.test"]);
    }
}
