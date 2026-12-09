# Architecture

Quietpage is a Manifest V3 extension with three parts:

- **Static network blocking.** One `declarativeNetRequest` ruleset per block list (`anti_ad.json`, `easylist.json`, `easyprivacy.json`, `easylist_china.json`), compiled at build time from pinned upstream lists.
- **Site rules.** Small per-site content scripts or stylesheets that hide promoted entries on a few sites. They are registered at runtime so that each site can be paused.
- **Settings.** List switches, custom rules and paused sites, stored in `chrome.storage.local` and applied by the background worker, the popup and the options page.

Everything is produced by `build.mjs`; the extension has no runtime dependencies and makes no network requests of its own.

```
lists.lock.json ──► restore-domains.mjs ──► domains.txt, easylist.txt, easyprivacy.txt, easylistchina.txt
each list file ──► domain-compiler (Rust) ──► dist/<ruleset>.json
rules/*.json ──► build.mjs ──► dist/<site>.js / <site>.css, manifest.json, pause-sync.js, lists.js
runtime/*, popup/*, options/*, locales/*, background.js ─┘
```

## Build

`node build.mjs --mode prod --lists lists.lock.json`:

1. Validates every file in `rules/` (IDs, exact origins, JSON paths, CSS selectors) and generates one script per site with JSON or Shadow DOM rules, and one stylesheet per site with `hideSelectors`.
2. Runs the domain compiler (`cargo run --locked -p domain-compiler`) once per list in the lock file and writes `<ruleset>.json`, where the ruleset ID is the list ID with `-` replaced by `_`. Each list's `defaultEnabled` becomes the ruleset's `enabled` flag in the manifest. A compile report per list, with per-source counts and skip reasons, goes to `target/compile-reports/<ruleset>.json`.
3. Writes `lists.js` with the name, licence, homepage, default state, rule count and allow-rule IDs of each list, for the popup and the options page.
4. Writes `manifest.json` with `declarativeNetRequest`, `storage`, `activeTab`, `scripting` and one exact host permission per site (`https://<host>/*`), the popup, the options page and `default_locale`; `minimum_chrome_version` is 111.

`--domains <file>…` instead compiles the given files together into a single `anti_ad` ruleset; tests use it for small fixtures.

`scripts/check-budget.mjs` then rejects builds with `<all_urls>`, static `content_scripts`, host permissions that do not match a site rule exactly, permissions beyond the list above, translations whose message keys differ between locales, or files over their size budget (popup 12 KiB, options page 16 KiB, background modules 32 KiB together, each site file 16 KiB).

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
- **Priorities.** Blocks are priority 1. Scoped allow rules from `scoped-exceptions.json` are priority 2: third-party images from one domain on one site, for documented false positives. Custom `@@` rules are priority 3 and the per-site pause rule is priority 100 (see below).

Serialization uses `serde` with fields declared in key order, so the JSON is byte-stable. The library has unit tests, doc tests, CLI tests and fixed-seed property tests.

## Several lists

Each list is compiled on its own, with no deduplication or exception sharing across lists:

- A list can be switched off without changing what the others block. Removing hosts from one list because another list also blocks them would leave them unblocked once that other list is off.
- `@@` exceptions apply within their own list, as they do in the compiler for a single list. An exception in EasyList therefore does not unblock a host that anti-AD lists. This keeps each list's behaviour the same as when it is used alone.
- The entries in `scoped-exceptions.json` are passed to every list. An allow rule is only emitted in a list that blocks its request domain, so a list that does not block the host gets no allow rule.

The cost is duplicated hosts: in the current build 111,324 distinct request domains appear in 168,024 rule entries. The static rule count (8,851 rules, at most 500 hosts per rule) stays well below Chrome's guaranteed limit of 30,000 enabled static rules per extension.

## Settings

`runtime/settings.js` keeps one versioned object under the `settings` key of `chrome.storage.local`:

```json
{ "version": 1, "lists": { "anti_ad": true, "easylist": true, "easyprivacy": true, "easylist_china": false },
  "pausedOrigins": ["https://www.example.com"], "customRules": "||ads.example^" }
```

- **Applying.** `applySettings()` makes Chrome match the stored object: one `updateEnabledRulesets` call for the list switches, and one `updateDynamicRules` call that replaces all dynamic rules when they differ from the expected ones. Pause rules get IDs 1 to 9999 and custom rules start at 10000. It then synchronises the site scripts.
- **Changes.** The popup and the options page call `updateSettings()`, which applies the new settings first and stores them only if that worked. If applying fails, the previous settings are applied again and the error is shown. All of this runs under the `site-pause` Web Lock, which the background worker also uses.
- **Background worker.** On install, update, browser start and worker start it loads and applies the stored settings. This matters on updates: Chrome resets enabled rulesets to the manifest defaults when an extension is updated or reloaded.
- **Migration.** Version 0.1.0 stored nothing but the pause rules themselves. When no settings object exists yet, the paused origins are read from the existing dynamic pause rules, and lists get their defaults.
- **Import and export.** The export is the settings object plus `format: "quietpage-settings"` and the extension version. Import checks the format and every field, drops unknown lists and fills in missing ones with their defaults.

### Custom rules

`runtime/custom-rules.js` converts the custom rules text into dynamic rules, accepting the same subset as the domain compiler and producing the same conditions (`tests/custom-rules.test.mjs` compares both on the same lines). Block rules are priority 1. `@@` rules become allow rules with priority 3, above the static scoped allows; `@@||host^` without options allows every request to the host. Unsupported lines are reported with their line number and a reason code, which the options page translates.

### Popup

The popup shows the pause state of the current origin, the number of blocked requests on the page and the matched rules, from `declarativeNetRequest.getMatchedRules({tabId})`. Opening the popup from the toolbar grants `activeTab` for that tab, which this call requires; no `declarativeNetRequestFeedback` permission is requested. Matches are labelled by list and rule ID, as a custom rule with its text, or as the pause rule; allow rules are not counted as blocked. The background worker turns on `displayActionCountAsBadgeText`, so the toolbar badge shows Chrome's own count. "Copy diagnostics" puts the page URL, extension and browser version, list switches, custom rule counts and matched rules on the clipboard.

User interface strings are in `locales/<locale>/messages.json` (English and Simplified Chinese), copied to `_locales/` by the build and applied with `chrome.i18n` (`runtime/i18n.js`).

## Site rules at runtime

A site rule (`rules/<id>.json`) can use any combination of:

- **`jsonRules`.** Remove array entries whose field equals a value in a JSON response from a given origin and path. The generated script runs in the page's `MAIN` world at `document_start`, wraps `Response.prototype.json` (`runtime/reader.js`) and passes through anything it does not recognise unchanged.
- **`shadowCardFilters`.** Hide cards inside a known chain of open shadow roots when a host selector and a selector inside the card's shadow root both match (`runtime/cleaners/shadow-card-filter.js`). It follows appended and recycled cards with `MutationObserver` and restores cards that leave the chain.
- **`hideSelectors`.** A plain stylesheet with `display: none !important`.

In production builds the site files are registered with `chrome.scripting.registerContentScripts` as `<id>:js` and `<id>:css`, not declared in the manifest.

## Pausing a site

Clicking the toolbar icon opens the popup. It pauses or resumes the exact origin of the current tab (scheme, host and port) by adding it to or removing it from `pausedOrigins`. Applying the settings then:

1. writes one dynamic DNR rule per paused origin, with priority 100, `allowAllRequests` and `resourceTypes: ["main_frame"]`, so the page and its frames bypass the static and custom rules;
2. runs `syncSiteScripts()` (`runtime/pause-sync.js`), which derives `excludeMatches` for every registered site script from the pause rules. It registers or updates the scripts so that a paused origin (for example `https://www.msn.com:443/*`) gets no site script. Other ports of the same host are unaffected.

Because the background worker applies the settings on install, update and browser start, the pause rules and site scripts are correct after an update or restart even if the popup is never opened. If the script update fails, the previous settings are applied again.

## Packaging

`scripts/package-candidate.mjs` builds into a temporary directory and checks the budget. It then writes a ZIP with `scripts/zip.mjs`:

- fixed file order and timestamps (1980-01-01);
- Unix mode 0644;
- DEFLATE level 9.

It reads the ZIP back to verify it before replacing any previous package. `scripts/check-reproducible.mjs` builds twice from scratch and requires identical bytes. The upstream lists are pinned by commit and per-file SHA-256 in `lists.lock.json`; `scripts/restore-domains.mjs` downloads and verifies them.
