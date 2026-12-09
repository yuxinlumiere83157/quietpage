# Architecture

Quietpage is a Manifest V3 extension with two independent parts:

- **Static network blocking.** One `declarativeNetRequest` ruleset (`anti_ad.json`), compiled at build time from pinned upstream lists.
- **Site rules.** Small per-site content scripts or stylesheets that hide promoted entries on a few sites. They are registered at runtime so that each site can be paused.

Everything is produced by `build.mjs`; the extension has no runtime dependencies and makes no network requests of its own.

```
domains.txt, easylist.txt ──► domain-compiler (Rust) ──► dist/anti_ad.json
rules/*.json ──► build.mjs ──► dist/<site>.js / <site>.css, manifest.json, pause-sync.js
runtime/*, popup/*, background.js ─┘
```

## Build

`node build.mjs --mode prod --domains domains.txt --domains easylist.txt`:

1. Validates every file in `rules/` (IDs, exact origins, JSON paths, CSS selectors) and generates one script per site with JSON or Shadow DOM rules, and one stylesheet per site with `hideSelectors`.
2. Runs the domain compiler (`cargo run --locked -p domain-compiler`) on the input lists and writes `anti_ad.json`. A compile report with per-source counts and skip reasons goes to `target/compile-report.json`.
3. Writes `manifest.json` with `declarativeNetRequest`, `scripting`, `activeTab` and one exact host permission per site (`https://<host>/*`); `minimum_chrome_version` is 111.

`scripts/check-budget.mjs` then rejects builds with `<all_urls>`, static `content_scripts`, host permissions that do not match a site rule exactly, or files over their size budget (popup 8 KiB, background plus pause sync 8 KiB, each site file 16 KiB).

The `demo` mode adds a local demo site and registers site files statically; it is used by `pnpm run smoke`.

## Domain compiler (`crates/domain-compiler`)

A Rust library with a thin CLI. Input lists are either plain host lists (anti-AD) or Adblock Plus syntax (EasyList); the format is detected from the `[Adblock Plus` header.

- **Types carry the invariants.**
  - Hosts are a validated, lower-case `Domain`.
  - Resource types, domain types and rule actions are enums.
  - A path filter (`PathFilter`) can only be built through a fallible constructor.
  - Every ABP line that is not compiled maps to exactly one `SkipReason`. Counts use exhaustive matches, so a new reason cannot be left uncounted.
- **What is compiled from ABP lists.**
  - Whole-host rules: `||host^`.
  - Host rules restricted to resource types, with optional `third-party`: `||host^$script,third-party`.
  - Host-and-path rules: `||host/path`, compiled to a DNR `urlFilter` with `isUrlFilterCaseSensitive: false`.
  - `@@` exceptions in the same list remove or narrow the matching block rules. A block rule that overlaps a narrower exception is skipped rather than over-blocking.
- **Deduplication.**
  - Hosts already covered by a blocked parent domain are dropped.
  - Typed and path rules that a whole-domain rule already covers are dropped.
  - Hosts are grouped into rules of at most 500 sorted entries, so the output is deterministic and independent of input order.
- **Priorities.** Blocks are priority 1. Scoped allow rules from `scoped-exceptions.json` are priority 2: third-party images from one domain on one site, for documented false positives. The per-site pause rule is priority 100.

Serialization uses `serde` with fields declared in key order, so the JSON is byte-stable. The library has unit tests, doc tests, CLI tests and fixed-seed property tests.

## Site rules at runtime

A site rule (`rules/<id>.json`) can use any combination of:

- **`jsonRules`.** Remove array entries whose field equals a value in a JSON response from a given origin and path. The generated script runs in the page's `MAIN` world at `document_start`, wraps `Response.prototype.json` (`runtime/reader.js`) and passes through anything it does not recognise unchanged.
- **`shadowCardFilters`.** Hide cards inside a known chain of open shadow roots when a host selector and a selector inside the card's shadow root both match (`runtime/cleaners/shadow-card-filter.js`). It follows appended and recycled cards with `MutationObserver` and restores cards that leave the chain.
- **`hideSelectors`.** A plain stylesheet with `display: none !important`.

In production builds the site files are registered with `chrome.scripting.registerContentScripts` as `<id>:js` and `<id>:css`, not declared in the manifest.

## Pausing a site

Clicking the toolbar icon opens the popup. It pauses or resumes the exact origin of the current tab (scheme, host and port):

1. A dynamic DNR rule with priority 100, `allowAllRequests` and `resourceTypes: ["main_frame"]` lets the page and its frames bypass the static rules.
2. `syncSiteScripts()` (`runtime/pause-sync.js`) derives `excludeMatches` for every registered site script from the current pause rules. It registers or updates the scripts so that a paused origin (for example `https://www.msn.com:443/*`) gets no site script. Other ports of the same host are unaffected.

The background service worker runs the same synchronisation on install, on browser start and when permissions change, under a Web Lock. Site scripts are therefore correct after an update or restart even if the popup is never opened. If the popup's script update fails, it reverts the DNR change and resynchronises from the actual rules.

## Packaging

`scripts/package-candidate.mjs` builds into a temporary directory and checks the budget. It then writes a ZIP with `scripts/zip.mjs`:

- fixed file order and timestamps (1980-01-01);
- Unix mode 0644;
- DEFLATE level 9.

It reads the ZIP back to verify it before replacing any previous package. `scripts/check-reproducible.mjs` builds twice from scratch and requires identical bytes. The upstream lists are pinned by commit and per-file SHA-256 in `lists.lock.json`; `scripts/restore-domains.mjs` downloads and verifies them.
