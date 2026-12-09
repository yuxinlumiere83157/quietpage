//! Strongly typed Chrome `declarativeNetRequest` static rules.
//!
//! The structs here serialize straight to the JSON that Chrome reads. Field
//! declaration order is part of the output format: fields are declared in
//! alphabetical order of their JSON keys, which keeps the bytes identical to the
//! earlier `serde_json::Value` based output (whose maps were key-sorted).

use crate::{domain::Domain, skip::SkipReason};
use serde::Serialize;
use std::collections::BTreeSet;

/// Number of `requestDomains` per grouped block rule.
pub const GROUP_SIZE: usize = 500;

/// Resource types covered by whole-domain block rules, in their historical output order.
pub const DEFAULT_BLOCK_TYPES: [ResourceType; 6] = [
    ResourceType::Image,
    ResourceType::Script,
    ResourceType::Xmlhttprequest,
    ResourceType::Ping,
    ResourceType::Media,
    ResourceType::SubFrame,
];

/// A DNR resource type that the compiler may emit.
///
/// Variants are declared in alphabetical order of their DNR names, so the
/// derived `Ord` (and therefore every `BTreeSet<ResourceType>`) sorts exactly
/// like the strings would. `main_frame` is deliberately absent: the compiler
/// never blocks top-level navigations.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
pub enum ResourceType {
    /// `font`
    #[serde(rename = "font")]
    Font,
    /// `image`
    #[serde(rename = "image")]
    Image,
    /// `media`
    #[serde(rename = "media")]
    Media,
    /// `object`
    #[serde(rename = "object")]
    Object,
    /// `other`
    #[serde(rename = "other")]
    Other,
    /// `ping`
    #[serde(rename = "ping")]
    Ping,
    /// `script`
    #[serde(rename = "script")]
    Script,
    /// `stylesheet`
    #[serde(rename = "stylesheet")]
    Stylesheet,
    /// `sub_frame`
    #[serde(rename = "sub_frame")]
    SubFrame,
    /// `websocket`
    #[serde(rename = "websocket")]
    Websocket,
    /// `xmlhttprequest`
    #[serde(rename = "xmlhttprequest")]
    Xmlhttprequest,
}

impl ResourceType {
    /// The DNR spelling, e.g. `sub_frame`.
    pub fn dnr_name(self) -> &'static str {
        match self {
            ResourceType::Font => "font",
            ResourceType::Image => "image",
            ResourceType::Media => "media",
            ResourceType::Object => "object",
            ResourceType::Other => "other",
            ResourceType::Ping => "ping",
            ResourceType::Script => "script",
            ResourceType::Stylesheet => "stylesheet",
            ResourceType::SubFrame => "sub_frame",
            ResourceType::Websocket => "websocket",
            ResourceType::Xmlhttprequest => "xmlhttprequest",
        }
    }

    /// Parses a DNR spelling (`sub_frame`, not `subdocument`).
    ///
    /// ```
    /// use domain_compiler::ResourceType;
    ///
    /// assert_eq!(ResourceType::from_dnr_name("sub_frame"), Some(ResourceType::SubFrame));
    /// assert_eq!(ResourceType::from_dnr_name("main_frame"), None);
    /// ```
    pub fn from_dnr_name(name: &str) -> Option<Self> {
        Some(match name {
            "font" => ResourceType::Font,
            "image" => ResourceType::Image,
            "media" => ResourceType::Media,
            "object" => ResourceType::Object,
            "other" => ResourceType::Other,
            "ping" => ResourceType::Ping,
            "script" => ResourceType::Script,
            "stylesheet" => ResourceType::Stylesheet,
            "sub_frame" => ResourceType::SubFrame,
            "websocket" => ResourceType::Websocket,
            "xmlhttprequest" => ResourceType::Xmlhttprequest,
            _ => return None,
        })
    }

    /// True for the six types that whole-domain block rules cover.
    pub fn is_default_block_type(self) -> bool {
        DEFAULT_BLOCK_TYPES.contains(&self)
    }
}

/// The condition of a resource-type-restricted block (`||host^$script,third-party`).
///
/// Ordering (types first, then the third-party flag) fixes the order in which
/// typed rule groups are emitted.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct TypedCondition {
    /// Non-empty set of blocked resource types.
    pub types: BTreeSet<ResourceType>,
    /// `true` adds `domainType: "thirdParty"`; `false` also blocks first-party requests.
    pub third_party: bool,
}

impl TypedCondition {
    /// True if every request this condition matches is also matched by an
    /// `other` condition: `other` has a superset of the types and is at least
    /// as broad on the first-/third-party axis.
    ///
    /// ```
    /// use domain_compiler::{ResourceType, TypedCondition};
    ///
    /// let script_3p = TypedCondition { types: [ResourceType::Script].into(), third_party: true };
    /// let script_any = TypedCondition { types: [ResourceType::Script, ResourceType::Image].into(), third_party: false };
    /// assert!(script_any.dominates(&script_3p));
    /// assert!(!script_3p.dominates(&script_any));
    /// ```
    pub fn dominates(&self, other: &TypedCondition) -> bool {
        self.types.is_superset(&other.types) && (!self.third_party || other.third_party)
    }

    /// The part of this condition not already blocked by a whole-domain rule
    /// (which covers third-party requests of [`DEFAULT_BLOCK_TYPES`]), or `None`
    /// if nothing is left. Only third-party conditions can be reduced.
    pub fn minus_whole_domain_block(&self) -> Option<TypedCondition> {
        if !self.third_party {
            return Some(self.clone());
        }
        let types: BTreeSet<ResourceType> = self
            .types
            .iter()
            .copied()
            .filter(|kind| !kind.is_default_block_type())
            .collect();
        (!types.is_empty()).then_some(TypedCondition {
            types,
            third_party: true,
        })
    }
}

/// A compiled `||host/path` block: an ASCII DNR `urlFilter` anchored at a
/// host, plus the option grammar of typed rules.
///
/// The fields are private and [`PathFilter::new`] is the only constructor, so
/// every value satisfies: the filter is `||` + a valid [`Domain`] + a path
/// starting with `/`; it is printable ASCII without whitespace; `|` appears
/// only as a final end anchor. The derived `Ord` sorts by `urlFilter` first,
/// which fixes the order of path rules in the output.
///
/// ```
/// use domain_compiler::{Domain, PathFilter, ResourceType, SkipReason};
///
/// let host: Domain = "Cdn.Test".parse().unwrap();
/// let filter = PathFilter::new(host.clone(), "/ads/*.js", [ResourceType::Script].into(), true).unwrap();
/// assert_eq!(filter.url_filter(), "||cdn.test/ads/*.js");
/// assert_eq!(
///     PathFilter::new(host.clone(), "/caf\u{e9}/ad.png", Default::default(), false),
///     Err(SkipReason::NonAsciiUrlFilter),
/// );
/// assert_eq!(
///     PathFilter::new(host, "/a|b", Default::default(), false),
///     Err(SkipReason::PathRule),
/// );
/// ```
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PathFilter {
    url_filter: String,
    host: Domain,
    types: BTreeSet<ResourceType>,
    third_party: bool,
}

impl PathFilter {
    /// Builds the filter `||{host}{path}`.
    ///
    /// `types` may be empty, meaning Chrome's default (every type except
    /// `main_frame`, as in ABP without type options).
    ///
    /// # Errors
    ///
    /// - [`SkipReason::NonAsciiUrlFilter`] if `path` contains non-ASCII characters;
    /// - [`SkipReason::Malformed`] if it does not start with `/` or contains
    ///   whitespace or control characters;
    /// - [`SkipReason::PathRule`] if it contains `|` anywhere but at the end
    ///   (DNR only accepts `|` as a start or end anchor).
    pub fn new(
        host: Domain,
        path: &str,
        types: BTreeSet<ResourceType>,
        third_party: bool,
    ) -> Result<Self, SkipReason> {
        if !path.is_ascii() {
            return Err(SkipReason::NonAsciiUrlFilter);
        }
        if !path.starts_with('/') || path.bytes().any(|b| !b.is_ascii_graphic()) {
            return Err(SkipReason::Malformed);
        }
        if path[..path.len() - 1].contains('|') {
            return Err(SkipReason::PathRule);
        }
        Ok(PathFilter {
            url_filter: format!("||{host}{path}"),
            host,
            types,
            third_party,
        })
    }

    /// The DNR `urlFilter`.
    pub fn url_filter(&self) -> &str {
        &self.url_filter
    }

    /// The host the filter is anchored at; it also matches its subdomains.
    pub fn host(&self) -> &Domain {
        &self.host
    }

    /// Blocked resource types; empty means Chrome's default.
    pub fn types(&self) -> &BTreeSet<ResourceType> {
        &self.types
    }

    /// True if only third-party requests are blocked.
    pub fn third_party(&self) -> bool {
        self.third_party
    }

    /// True if a whole-domain block of the host (third-party requests of
    /// [`DEFAULT_BLOCK_TYPES`]) already blocks every request this filter matches.
    pub fn is_subsumed_by_whole_domain_block(&self) -> bool {
        self.third_party
            && !self.types.is_empty()
            && self.types.iter().all(|kind| kind.is_default_block_type())
    }
}

/// `condition.domainType`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DomainType {
    /// Only requests whose request domain differs from the initiator's site.
    ThirdParty,
}

/// `action.type`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RuleAction {
    /// Cancel the request.
    Block,
    /// Let the request through, overriding lower-priority blocks.
    Allow,
}

/// `action` object of a rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Action {
    /// `action.type`.
    #[serde(rename = "type")]
    pub kind: RuleAction,
}

/// Rule priority. Absent priorities mean 1 in Chrome.
///
/// The ordering that matters at runtime: whole-domain blocks (1, implicit) and
/// typed/path blocks (1, explicit) < scoped image allows (2) < site pause
/// `allowAllRequests` (100, set at runtime, not by this compiler).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(transparent)]
pub struct Priority(u32);

impl Priority {
    /// Explicit priority of compiler-generated typed and path block rules.
    pub const BLOCK: Priority = Priority(1);
    /// Priority of scoped allow rules: above every static block, below site pause.
    pub const SCOPED_ALLOW: Priority = Priority(2);

    /// The numeric value.
    pub fn get(self) -> u32 {
        self.0
    }
}

/// `condition` object of a rule. Empty lists and `None` are omitted from the JSON.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Condition {
    /// `domainType`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub domain_type: Option<DomainType>,
    /// `excludedRequestDomains`.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub excluded_request_domains: Vec<Domain>,
    /// `initiatorDomains`.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub initiator_domains: Vec<Domain>,
    /// `isUrlFilterCaseSensitive`. Set to `false` on path rules: ABP patterns
    /// are case-insensitive, while Chrome before 118 defaulted to `true`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_url_filter_case_sensitive: Option<bool>,
    /// `requestDomains`.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub request_domains: Vec<Domain>,
    /// `resourceTypes`. Empty means Chrome's default: every type except `main_frame`.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub resource_types: Vec<ResourceType>,
    /// `urlFilter` (path rules only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url_filter: Option<String>,
}

/// One static DNR rule.
///
/// ```
/// use domain_compiler::{DnrRule, Domain};
///
/// let rule = DnrRule::block_domains(1, vec!["ads.test".parse::<Domain>().unwrap()], Vec::new());
/// assert_eq!(
///     serde_json::to_string(&rule).unwrap(),
///     r#"{"action":{"type":"block"},"condition":{"domainType":"thirdParty","requestDomains":["ads.test"],"resourceTypes":["image","script","xmlhttprequest","ping","media","sub_frame"]},"id":1}"#,
/// );
/// ```
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DnrRule {
    /// What to do with matching requests.
    pub action: Action,
    /// Which requests match.
    pub condition: Condition,
    /// 1-based rule ID, unique within the ruleset.
    pub id: u32,
    /// Explicit priority; `None` means Chrome's default of 1.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<Priority>,
}

impl DnrRule {
    /// A third-party block rule for `domains` (and their subdomains) minus `excluded`,
    /// covering [`DEFAULT_BLOCK_TYPES`], with the implicit default priority.
    pub fn block_domains(id: u32, domains: Vec<Domain>, excluded: Vec<Domain>) -> Self {
        DnrRule {
            action: Action {
                kind: RuleAction::Block,
            },
            condition: Condition {
                domain_type: Some(DomainType::ThirdParty),
                excluded_request_domains: excluded,
                request_domains: domains,
                resource_types: DEFAULT_BLOCK_TYPES.to_vec(),
                ..Condition::default()
            },
            id,
            priority: None,
        }
    }

    /// A resource-type-restricted block at explicit [`Priority::BLOCK`].
    ///
    /// ```
    /// use domain_compiler::{DnrRule, ResourceType, TypedCondition};
    ///
    /// let condition = TypedCondition { types: [ResourceType::Script].into(), third_party: true };
    /// let rule = DnrRule::block_typed(219, vec!["ads.test".parse().unwrap()], &condition);
    /// assert_eq!(
    ///     serde_json::to_string(&rule).unwrap(),
    ///     r#"{"action":{"type":"block"},"condition":{"domainType":"thirdParty","requestDomains":["ads.test"],"resourceTypes":["script"]},"id":219,"priority":1}"#,
    /// );
    /// ```
    pub fn block_typed(id: u32, domains: Vec<Domain>, condition: &TypedCondition) -> Self {
        DnrRule {
            action: Action {
                kind: RuleAction::Block,
            },
            condition: Condition {
                domain_type: condition.third_party.then_some(DomainType::ThirdParty),
                request_domains: domains,
                resource_types: condition.types.iter().copied().collect(),
                ..Condition::default()
            },
            id,
            priority: Some(Priority::BLOCK),
        }
    }

    /// A `urlFilter` block for one [`PathFilter`] at explicit [`Priority::BLOCK`].
    ///
    /// ```
    /// use domain_compiler::{DnrRule, PathFilter};
    ///
    /// let filter = PathFilter::new("cdn.test".parse().unwrap(), "/ads/", Default::default(), false).unwrap();
    /// assert_eq!(
    ///     serde_json::to_string(&DnrRule::block_path(230, &filter)).unwrap(),
    ///     r#"{"action":{"type":"block"},"condition":{"isUrlFilterCaseSensitive":false,"urlFilter":"||cdn.test/ads/"},"id":230,"priority":1}"#,
    /// );
    /// ```
    pub fn block_path(id: u32, filter: &PathFilter) -> Self {
        DnrRule {
            action: Action {
                kind: RuleAction::Block,
            },
            condition: Condition {
                domain_type: filter.third_party.then_some(DomainType::ThirdParty),
                is_url_filter_case_sensitive: Some(false),
                resource_types: filter.types.iter().copied().collect(),
                url_filter: Some(filter.url_filter.clone()),
                ..Condition::default()
            },
            id,
            priority: Some(Priority::BLOCK),
        }
    }

    /// A third-party allow rule scoped to one initiator, one request domain and `types`,
    /// at [`Priority::SCOPED_ALLOW`].
    pub fn scoped_allow(
        id: u32,
        initiator: Domain,
        request: Domain,
        types: Vec<ResourceType>,
    ) -> Self {
        DnrRule {
            action: Action {
                kind: RuleAction::Allow,
            },
            condition: Condition {
                domain_type: Some(DomainType::ThirdParty),
                initiator_domains: vec![initiator],
                request_domains: vec![request],
                resource_types: types,
                ..Condition::default()
            },
            id,
            priority: Some(Priority::SCOPED_ALLOW),
        }
    }

    /// True if this is a block rule whose request-domain condition matches `host`
    /// (ignoring initiator, domain type and resource type).
    pub fn blocks_host(&self, host: &Domain) -> bool {
        match self.action.kind {
            RuleAction::Allow => false,
            RuleAction::Block => {
                self.condition
                    .request_domains
                    .iter()
                    .any(|entry| host.is_within(entry))
                    && !self
                        .condition
                        .excluded_request_domains
                        .iter()
                        .any(|entry| host.is_within(entry))
            }
        }
    }
}
