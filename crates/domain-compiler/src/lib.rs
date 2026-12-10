#![forbid(unsafe_code)]
#![warn(missing_docs)]
//! Build-time compiler from host block lists to Chrome `declarativeNetRequest`
//! static rules for Quietpage.
//!
//! The pipeline is: [`SourceText`] → [`ListSource`] ([`PlainDomainList`] or
//! [`AbpList`], chosen by [`parse_source`]) → [`ParsedSource`] host sets →
//! [`compile`] → [`DnrRule`]s, serialized with `serde_json`.
//!
//! Invariants are carried by types rather than re-checked: every host is a
//! validated, lower-cased [`Domain`]; rule actions, domain types and resource
//! types are enums; every skipped ABP line has exactly one [`SkipReason`].
//!
//! ```
//! use domain_compiler::{SourceText, compile, parse_scoped_exceptions};
//!
//! let list = SourceText::new("domains.txt", "#TOTAL_LINES=1\ncdn.ads.test\n");
//! let exceptions = parse_scoped_exceptions(
//!     "scoped-exceptions.json",
//!     r#"[{"initiatorDomain": "shop.test", "requestDomain": "cdn.ads.test", "resourceTypes": ["image"]}]"#,
//! )
//! .unwrap();
//! let rules = compile(&[list], &exceptions).unwrap();
//! let json = serde_json::to_string(&rules).unwrap();
//! assert!(json.contains(r#""action":{"type":"allow"}"#));
//! assert!(json.contains(r#""priority":2"#));
//! ```

mod abp;
mod compile;
mod cosmetic;
mod dnr;
mod domain;
mod error;
mod exceptions;
mod params;
mod plain;
mod report;
mod selector;
mod skip;
mod source;
mod strict;

#[cfg(test)]
mod tests;

pub use abp::AbpList;
pub use compile::{Compilation, compile, compile_with_report};
pub use cosmetic::{
    CosmeticCompilation, CosmeticOutputReport, CosmeticReport, CosmeticRules, CosmeticSourceReport,
    GenericRules, SiteRules, WILDCARD_SUFFIX_LABELS, compile_cosmetic, level_keys,
};
pub use dnr::{
    Action, Condition, DEFAULT_BLOCK_TYPES, DnrRule, DomainType, GROUP_SIZE, PathFilter, Priority,
    ResourceType, RuleAction, TypedCondition,
};
pub use domain::{Domain, DomainError};
pub use error::CompileError;
pub use exceptions::{ScopedException, parse_scoped_exceptions};
pub use params::{ParamsCompilation, ParamsReport, ParamsSourceReport, compile_params};
pub use plain::PlainDomainList;
pub use report::{CompileReport, OutputReport, PathReport, SourceReport, TypedReport};
pub use skip::{SkipCounts, SkipReason};
pub use source::{
    ListSource, ParsedSource, SourceKind, SourceStats, SourceText, detect_source, parse_source,
};
pub use strict::{
    StrictCompilation, StrictFormat, StrictHosts, StrictOutputReport, StrictReport,
    StrictSourceReport, compile_strict,
};
