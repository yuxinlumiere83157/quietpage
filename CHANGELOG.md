# Changelog

All notable changes to this project are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.6.3] - 2026-12-29

### Changed

- Updated the block lists: EasyList to `b44f811`, EasyPrivacy to `b44f811`, EasyList China to `aa59474`, Malicious Hosts Blocklist (URLhaus) to `712a9eb` (8,913 rules).

## [0.6.2] - 2026-12-28

### Changed

- Updated the block lists: anti-AD to `87ecaab`, EasyList to `bc70acb`, EasyPrivacy to `bc70acb`, EasyList China to `ccb5efd`, Malicious Hosts Blocklist (URLhaus) to `66656f8` (8,910 rules).

### Fixed

- The scheduled weekly list refresh found and checked new list versions but skipped its pull request, so the lists stayed at their 10 December versions. It now opens the pull request on scheduled runs, as it already did when started by hand.

## [0.6.1] - 2026-12-10

### Changed

- Updated the block lists: EasyList to `5cf066d`, EasyPrivacy to `5cf066d` (8,857 rules).

## [0.6.0] - 2026-12-10

### Added

- A Firefox build: `node build.mjs --target firefox` and `scripts/package-candidate.mjs --target firefox` produce the same extension with a Firefox manifest (an event page background script, an add-on ID, Firefox 128 or later). Releases include `quietpage-X.Y.Z-firefox.zip`, which is not signed by Mozilla; the README describes how to install it in Firefox Developer Edition or Nightly, or as a temporary add-on.
- `pnpm run smoke:firefox`, a browser test of the Firefox build in Firefox Developer Edition or Nightly over WebDriver BiDi: blocking, element hiding, strict blocking, tracking parameters, pause, switches, the picker, temporary removal, a restart and an in-place update.
- CI builds the Firefox package, checks its budget and reproducibility, and the release workflow publishes it with its checksum and metadata.

### Changed

- The popup says when the browser does not report matched rules (Firefox without the `declarativeNetRequestFeedback` permission) instead of showing an empty list.
- The weekly list refresh merges its pull request and publishes the patch release itself when every check passed and every list's block rules, element hiding selectors and strict blocking hosts changed by at most 10%; otherwise the pull request is left open (see `docs/releasing.md`). The release workflow can be started on `main` with `publish` on to release the version in `package.json`.

## [0.5.1] - 2026-12-10

### Fixed

- The panel of the element picker and of temporary removal moved to the other corner of the page whenever the pointer reached it before an element was selected, so its buttons, including "Done" in temporary removal, could not be clicked. The panel now stays in place, and a **Move panel** button moves it.

## [0.5.0] - 2026-12-10

### Added

- Strict blocking: opening a page on a site from a strict blocking list shows a warning page with the blocked address and the list, and the choice to go back, continue once in that tab, or always allow the site. Only top-level page loads are redirected, and paused sites are not affected. The settings page lists the always-allowed sites, which are included in exported settings.
- Strict blocking hosts from EasyList's `||host^$document` rules (543 sites), compiled by the domain compiler with `@@||host^$document` exceptions applied; `$document` rules with paths or patterns are skipped and counted.
- Tracking parameter removal: top-level page loads whose address contains one of 27 tracking parameters (`utm_*`, `gclid`, `fbclid`, `msclkid` and others, each with its source in `lists/tracking-parameters.txt`) are redirected to the address without them, using static redirect rules with `queryTransform`. On by default, with a switch in the settings page; paused sites are not changed. The compiler also collects `$removeparam` rules from the lists (none in the pinned versions).
- The Malicious Hosts Blocklist (URLhaus) as a separate list for strict blocking (2,481 sites), on by default. It is taken from the upstream `gh-pages` branch and pinned to a commit like the other lists.
- `pnpm run smoke:strict` and `pnpm run smoke:params`, browser tests of strict blocking (the three choices on the warning page, frames, paused sites, list switches) and of tracking parameter removal.

## [0.4.0] - 2026-12-10

### Added

- Custom element hiding rules in the settings page: `site##selector` and `##selector`, with several sites, `~site` exclusions and wildcard sites (`example.*`). Selectors are validated in the extension by the same rules as the compiler; a differential test compares both on the selectors of the pinned lists and on generated variations. Unsupported lines (`#@#`, extended selectors, scriptlets, HTML filters, style rules, invalid selectors or sites) are reported per line. Custom element hiding rules apply whichever lists are on and not on paused sites, and the settings page lists them with a delete button each.
- Element picker, started from the popup: hover highlights, a click selects, and a proposed selector built from stable ids, classes or attributes (generated-looking names and state classes are left out) can be widened to the parent, narrowed back, edited, counted and previewed before it is saved as `site##selector`, which applies at once. The picker's interface is in a shadow root and does not take the page's styles; Esc leaves it.
- Temporary removal, started from the popup: clicked elements are removed from the current page view until it is reloaded.
- `pnpm run smoke:picker`, a browser test of temporary removal, the picker and custom element hiding rules on an offline fixture page.

### Changed

- The background modules' size budget is 64 KiB (from 32 KiB), for the selector validation module.

## [0.3.1] - 2026-12-10

### Added

- Element hiding rules for wildcard sites (`example.*##…`, 64 sites in EasyList), in the compiler and in the extension. A wildcard site matches the name followed by one label, or by two labels when the first is a common second level of country code domains (`co.uk`, `com.au`, …).

### Changed

- `@@||host^$document` exceptions turn off element hiding on that host, like `$elemhide`.
- Domain lists with a wildcard exclusion (`~example.*`) are skipped and counted as invalid instead of compiled without the exclusion.

## [0.3.0] - 2026-12-10

### Added

- Element hiding: the `##` rules of EasyList, EasyPrivacy and EasyList China hide ad elements on all sites.
  - The compiler reads generic and site rules, `~site` exclusions, `#@#` exceptions and `$generichide` and `$elemhide` page exceptions, validates every selector with a CSS parser and writes one data file per list (`cosmetic/<ruleset>.json`), indexed by site and by the id or class each generic selector needs.
  - Extended rules (`#?#`, `:has-text()`, `:-abp-` and similar), scriptlets and style rules are skipped and counted in the compile report, as are invalid selectors; an invalid selector drops only itself.
  - A content script reports the ids and class names on each page, and the background worker inserts the matching selectors as a user stylesheet.
  - Paused sites get no element hiding; a list's switch controls its network rules and its element hiding rules together.
- The element hiding parts of EasyList (general, specific, specific for Adblock Plus, adult specific, general allowlist) in `lists.lock.json`.
- `pnpm run smoke:cosmetic`, a browser test of element hiding on offline fixture pages, and `tests/perf/compare.mjs`, which compares two builds on the same pages.
- Permissions and privacy section in the READMEs.

### Changed

- The extension asks for host access to all sites (`<all_urls>`), which element hiding needs. The build check now accepts exactly this host permission when element hiding data is present, and still rejects any other new permission.

## [0.2.1] - 2026-12-10

### Changed

- Updated the block lists: anti-AD to `593d3d7`, EasyList to `a8fc9d3`, EasyPrivacy to `a8fc9d3` (8,855 rules).

### Removed

- The scoped allow rules for third-party images on tokenlon.im and faq-ru.kaiten.site: the updated anti-AD list no longer blocks `aws-v2-cdn.token.im` or `files.kaiten.ru`.

## [0.2.0] - 2026-12-10

### Added

- EasyPrivacy and EasyList China block lists, pinned in `lists.lock.json` like the others.
- Settings page:
  - switch each block list on or off;
  - custom Adblock Plus network rules (`||host^`, `||host/path`, `$third-party`, resource types, `@@` exceptions), converted to dynamic rules, with a per-line message for each unsupported line;
  - list of paused sites, with removal;
  - export and import of all settings as JSON.
- Toolbar popup: number of blocked requests on the page (also shown on the toolbar badge), the rules that matched on the page, and a button that copies diagnostics.
- English and Simplified Chinese user interface.
- Smoke tests for the settings page and popup (`pnpm run smoke:settings`) and for an in-place upgrade from 0.1.0 (`pnpm run smoke:upgrade`).

### Changed

- Each block list is compiled into its own static ruleset (8,851 rules in four lists, all on by default). Previously anti-AD and EasyList were merged into one ruleset of 1,880 rules.
- Settings are kept in `chrome.storage.local` and applied by the background worker on install, update and browser start; sites paused with 0.1.0 are carried over.
- The extension now has a background worker and the `storage` permission in every build that has the popup.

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

[Unreleased]: https://github.com/yuxinlumiere83157/quietpage/compare/v0.6.3...HEAD
[0.6.3]: https://github.com/yuxinlumiere83157/quietpage/compare/v0.6.2...v0.6.3
[0.6.2]: https://github.com/yuxinlumiere83157/quietpage/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/yuxinlumiere83157/quietpage/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/yuxinlumiere83157/quietpage/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/yuxinlumiere83157/quietpage/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/yuxinlumiere83157/quietpage/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/yuxinlumiere83157/quietpage/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/yuxinlumiere83157/quietpage/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/yuxinlumiere83157/quietpage/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/yuxinlumiere83157/quietpage/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/yuxinlumiere83157/quietpage/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/yuxinlumiere83157/quietpage/releases/tag/v0.1.0
