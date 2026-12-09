# Changelog

All notable changes to this project are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-09

First public version.

### Added

- Static `declarativeNetRequest` ruleset compiled at build time from pinned anti-AD and EasyList snapshots (1,880 rules):
  - whole-domain block rules;
  - EasyList host rules restricted to resource types, with optional `third-party`;
  - EasyList `||host/path` rules compiled to `urlFilter`.
- Domain compiler in Rust (`crates/domain-compiler`):
  - validated host type, exhaustive skip reasons, and parent-domain and cross-rule deduplication;
  - deterministic grouping and an optional `--report` with per-source counts;
  - unit, doc, CLI and property tests.
- Two scoped allow rules for third-party images on two sites, configured in `scoped-exceptions.json`.
- MSN: removal of sponsored shortcut-bar tiles (JSON cleaning) and hiding of sponsored news-feed cards inside open shadow roots, using two signals per card.
- Trade Me: hiding of sponsored listings in the Marketplace search gallery (CSS).
- Amazon Australia: hiding of sponsored product cards, sponsored carousels and Sponsored Brands video modules in desktop search results (CSS).
- Per-site pause and resume from the toolbar popup, by exact origin, kept in sync with site script registrations and persisted across restarts.
- Build-time budget checks for permissions and file sizes, and deterministic, verified ZIP packaging.
- Reproducible-packaging check (`scripts/check-reproducible.mjs`).
- CI on Ubuntu, macOS and Windows.
- Sanitized site fixtures, offline browser replays, smoke tests, long-session and performance harnesses.

[Unreleased]: https://github.com/yuxinlumiere83157/quietpage/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/yuxinlumiere83157/quietpage/releases/tag/v0.1.0
