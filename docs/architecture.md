# Architecture

Quietpage is a Manifest V3 extension with four parts:

- **Static network blocking.** One `declarativeNetRequest` ruleset per block list (`anti_ad.json`, `easylist.json`, `easyprivacy.json`, `easylist_china.json`), compiled at build time from pinned upstream lists.
- **Element hiding.** The `##` rules of the Adblock Plus lists, compiled into one data file per list (`cosmetic/<ruleset>.json`) and injected as user stylesheets by the background worker, only the selectors that can match the page.
- **Site rules.** Small per-site content scripts or stylesheets that hide promoted entries on a few sites. They are registered at runtime so that each site can be paused.
- **Settings.** List switches, custom rules and paused sites, stored in `chrome.storage.local` and applied by the background worker, the popup and the options page.
- **Element picker.** A script injected into the current page from the popup that turns a clicked element into a custom element hiding rule, or removes clicked elements until the page is reloaded.

Everything is produced by `build.mjs`; the extension has no runtime dependencies and makes no network requests of its own.

```
lists.lock.json ──► restore-domains.mjs ──► domains.txt, easylist.txt, easyprivacy.txt, easylistchina.txt, urlhaus.txt
each list file ──► domain-compiler (Rust) ──► dist/<ruleset>.json, dist/cosmetic/<ruleset>.json, dist/strict/<ruleset>.json
rules/*.json ──► build.mjs ──► dist/<site>.js / <site>.css, manifest.json, pause-sync.js, lists.js
runtime/*, popup/*, options/*, locales/*, background.js ─┘
```

## Build

`node build.mjs --mode prod --lists lists.lock.json`:

1. Validates every file in `rules/` (IDs, exact origins, JSON paths, CSS selectors) and generates one script per site with JSON or Shadow DOM rules, and one stylesheet per site with `hideSelectors`.
2. Runs the domain compiler (`cargo run --locked -p domain-compiler`) once per list in the lock file and writes `<ruleset>.json`, where the ruleset ID is the list ID with `-` replaced by `_`. Each list's `defaultEnabled` becomes the ruleset's `enabled` flag in the manifest. In production builds it also writes the list's element hiding rules to `cosmetic/<ruleset>.json` (`--cosmetic`); a list without element hiding rules gets no file. Production builds likewise write the list's strict blocking hosts to `strict/<ruleset>.json` (`--strict`). A list marked `strict` in the lock file is a host list used for strict blocking only: it is compiled with `--no-network --hosts` and gets no ruleset. A compile report per list, with per-source counts and skip reasons for both parts, goes to `target/compile-reports/<ruleset>.json` (`--report-dir` changes the directory).
3. Writes `lists.js` with the name, licence, homepage, default state, rule count, allow-rule IDs, element hiding data path and strict blocking data path and host count of each list, for the background worker, the popup and the options page.
4. Writes `manifest.json` with `declarativeNetRequest`, `storage`, `activeTab`, `scripting`, the popup, the options page and `default_locale`; `minimum_chrome_version` is 111. The host permission is `<all_urls>` when a list has element hiding rules, which run on every site, or strict blocking hosts, because Chrome only redirects requests to hosts the extension has access to; with strict blocking, `blocked.html` is the only web-accessible resource; a build without them gets one exact host permission per site rule (`https://<host>/*`).

`--domains <file>…` instead compiles the given files together into a single `anti_ad` ruleset; tests use it for small fixtures.

`scripts/check-budget.mjs` then checks the build against explicit allowlists. It rejects:

- API permissions other than `declarativeNetRequest`, `activeTab`, `storage` and `scripting`, and any optional permission;
- host permissions other than exactly `["<all_urls>"]` when element hiding data is present, or other than the exact site rule origins when it is not;
- static `content_scripts` and `web_accessible_resources`;
- element hiding data that does not parse as the compiler's format, that belongs to no declared ruleset, or whose selectors could end a CSS rule early (braces, semicolons or comments outside strings);
- translations whose message keys differ between locales;
- files over their size budget: popup 12 KiB, options page 16 KiB, background modules 64 KiB together, each site file 16 KiB, the element hiding content script 8 KiB, the element picker 24 KiB, element hiding data 3 MiB together.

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

### Element hiding rules

A second pass over the same list (`compile_cosmetic`, `src/cosmetic.rs`) reads the element hiding part. It does not change the network rules, which still count these lines as `cosmetic` skips.

- **Compiled.**
  - `##selector` (generic) and `a.example,b.example##selector` (for those sites and their subdomains).
  - Wildcard sites, `example.*##selector`: `example` followed by one label (`example.de`), or by two labels when the first is a common second-level label of country code domains (`example.co.uk`, `example.com.au`; the set is `WILDCARD_SUFFIX_LABELS` in `src/cosmetic.rs`), and their subdomains. This approximates the public suffixes without shipping the Public Suffix List: `example.*` does not match `example.blogspot.com`, and it does match `example.ltd.uk`. Within one host level, an exact site is more specific than a wildcard.
  - `~site` in the domain list. As in Adblock Plus, the most specific matching entry decides, so `a.example,~m.a.example,x.m.a.example##…` applies on `x.m.a.example` again.
  - `#@#selector` (everywhere) and `site#@#selector` element hiding exceptions.
  - `@@||host^$generichide` and `$elemhide` (also `@@$generichide,domain=a|b`): no generic rules, or no element hiding at all, on pages of those hosts. `@@||host^$document` turns off all filtering on a page in Adblock Plus, so it turns off element hiding there like `$elemhide`. The network rules do not have page-level exceptions, so requests from such a page are still blocked.
- **Skipped and counted.** Extended syntax that a stylesheet cannot express (`#?#`, `:has-text()`, `:-abp-contains()`, `:xpath()`, `:upward()`, …) is `procedural`; rules that run script or inject styles (`#$#`, `#%#`, `##+js(…)`, `##selector {property: value}`) are `scriptlet`; selectors that fail validation are `invalidSelector`. Domain lists with wildcard exclusions (`~example.*`), regular expressions, single labels or non-ASCII names are `invalidDomain`, as are wildcards in page exceptions, and page exceptions with paths or other options are skipped like the corresponding network exceptions. The compile report lists every count.
- **Selector validation.** Every selector is parsed at build time with the `selectors` and `cssparser` crates (MPL-2.0, from the Servo project; the parser Firefox uses). They implement the selector grammar of current browsers, including `:is()`, `:where()`, `:not()` with selector lists and `:has()`, and allow a narrow configuration: no pseudo-elements, no namespaces, a fixed list of state pseudo-classes, and the procedural pseudo-classes rejected by name. A rule with several selectors is split at top-level commas first and each selector is validated alone, so an invalid one drops only itself. The output uses the canonical serialization from the parser.
- **Index.** Each generic selector is keyed by the id or class that its rightmost compound requires (`div.wrap > a.sponsor` → class `sponsor`); the few selectors without one are kept apart and apply to every page. About 97% of EasyList's generic selectors have a key.
- **Exceptions within the list.** A global `#@#` removes the selector from the list. Site exceptions are kept only for selectors the list hides somewhere. An exclusion is dropped where another rule of the same list still hides the selector on that site.

Output (`cosmetic/<ruleset>.json`, all keys and arrays sorted):

```json
{ "generic": { "ids": { "ad_top": ["#ad_top"] }, "classes": { "banner": [".banner", "div > .banner"] }, "other": ["[data-ad]"] },
  "sites": { "news.example": { "hide": [".promo"], "allow": [".banner"], "exclude": [], "genericExclude": [] } },
  "genericHide": ["shop.example"], "elemHide": [] }
```

`hide` applies to the site and its subdomains; `allow` (`#@#`) always wins for the site and its subdomains; `exclude` (from `~site` in a site rule) cancels rules for parent sites but not rules for the site itself or narrower ones; `genericExclude` (from `~site` in a generic rule) removes generic selectors. `CosmeticRules::hidden_on` states the lookup, and the property tests check it against a direct evaluation of the source rules on random rule sets and pages.

## Several lists

Each list is compiled on its own, with no deduplication or exception sharing across lists:

- A list can be switched off without changing what the others block. Removing hosts from one list because another list also blocks them would leave them unblocked once that other list is off.
- `@@` exceptions apply within their own list, as they do in the compiler for a single list. An exception in EasyList therefore does not unblock a host that anti-AD lists. This keeps each list's behaviour the same as when it is used alone.
- Element hiding exceptions (`#@#`, `$generichide`, `$elemhide`) also apply only to the element hiding rules of their own list.
- The entries in `scoped-exceptions.json` are passed to every list. An allow rule is only emitted in a list that blocks its request domain, so a list that does not block the host gets no allow rule.

The cost is duplicated hosts: in the current build 112,337 distinct request domains appear in 170,248 rule entries. The static rule count (8,855 rules, at most 500 hosts per rule) stays well below Chrome's guaranteed limit of 30,000 enabled static rules per extension.

## Strict blocking

The compiler collects whole-site blocks from two kinds of input (`src/strict.rs`):

- Adblock Plus lists: `||host^$document` (also `$doc`, optionally with `popup`). `@@||host^$document` exceptions remove the host and its subdomains; an exception for a subdomain of a blocked host becomes an `excluded` entry. Rules with paths, wildcard patterns, regular expressions, `domain=` or other options are skipped and counted in the report.
- Host lists (`--hosts`): one host per line, optionally after `0.0.0.0`, `127.0.0.1`, `::` or `::1`.

Hosts covered by a listed parent are dropped. The output, `{ "hosts": [...], "excluded": [...] }`, is a data file and not a ruleset, because the redirect target is the extension's own `blocked.html`, whose `chrome-extension://` origin is only known at run time.

`runtime/strict.js` turns each enabled list with strict blocking hosts into one dynamic rule (IDs from 20000, priority 2): `main_frame` requests whose host is one of the list's hosts or their subdomains, minus the excluded hosts and the always-allowed sites, are redirected with `regexSubstitution` to `blocked.html?list=<ruleset>#<URL>`. Only top-level navigations are matched; sub-frames and other resources are left to the network rules. The pause rules (priority 100, `allowAllRequests`) take precedence, so a paused site is never redirected.

The warning page reads the address from its fragment and offers three actions:

- **Go back** returns to the previous page, or closes the tab when there is none.
- **Continue once** adds a session rule (priority 4, `allow`) for the host and that tab only, then opens the address. Session rules end with the browser session; the background worker removes a tab's rules when the tab is closed.
- **Always allow this site** adds the exact host name to `allowedSites` in the settings and opens the address.

## Tracking parameters

Production builds run the compiler once more with `--no-network --params` over the Adblock Plus lists of the lock file and the built-in `lists/tracking-parameters.txt` (`src/params.rs`). It collects the names of `$removeparam=name` rules that apply to every site; rules with regular expressions, negations, `domain=` or a host pattern, and exceptions are skipped and counted, because Chrome removes parameters by exact name only. The pinned lists have no `$removeparam` rules at present, so the names come from the built-in list, which gives the documentation of each parameter.

`build.mjs` writes the names into a static ruleset `tracking_params` with two rules per name, for `main_frame` requests whose address contains `?name` or `&name` followed by `=`, `&` or the end (URL filters `?name^` and `&name^`, case-sensitive). Each rule is a `redirect` with `transform.queryTransform.removeParams` listing every name, so a single redirect removes all of them; other navigations are not redirected at all. A single regular expression listing all names would be simpler, but Chrome rejects it (`isRegexSupported` reports `memoryLimitExceeded` for the 2 KB limit), and indexed URL filters are cheaper to match. When a filter matches outside the query string (`/a&utm_source=1/`), there is nothing to remove and Chrome does not redirect. The ruleset is switched by `removeTrackingParams` in the settings. The pause rules have a higher priority and allow the whole page, so paused sites keep their parameters; the strict blocking redirect also has a higher priority.

## Settings

`runtime/settings.js` keeps one versioned object under the `settings` key of `chrome.storage.local`:

```json
{ "version": 1, "lists": { "anti_ad": true, "easylist": true, "easyprivacy": true, "easylist_china": true },
  "pausedOrigins": ["https://www.example.com"], "customRules": "||ads.example^", "allowedSites": ["www.example.org"],
  "removeTrackingParams": true }
```

- **Applying.** `applySettings()` makes Chrome match the stored object: one `updateEnabledRulesets` call for the list switches and the tracking parameter switch, and one `updateDynamicRules` call that replaces all dynamic rules when they differ from the expected ones. Pause rules get IDs 1 to 9999, custom rules start at 10000 and strict blocking rules at 20000. Lists used for strict blocking only have no ruleset to enable. It then synchronises the content scripts: the site scripts, and the element hiding script while at least one list with element hiding rules is on or there are custom element hiding rules.
- **Changes.** The popup and the options page call `updateSettings()`, which applies the new settings first and stores them only if that worked. If applying fails, the previous settings are applied again and the error is shown. All of this runs under the `site-pause` Web Lock, which the background worker also uses.
- **Background worker.** On install, update, browser start and worker start it loads and applies the stored settings. This matters on updates: Chrome resets enabled rulesets to the manifest defaults when an extension is updated or reloaded.
- **Migration.** Version 0.1.0 stored nothing but the pause rules themselves. When no settings object exists yet, the paused origins are read from the existing dynamic pause rules, and lists get their defaults.
- **Import and export.** The export is the settings object plus `format: "quietpage-settings"` and the extension version. Import checks the format and every field, drops unknown lists and fills in missing ones with their defaults.

### Custom rules

`runtime/custom-rules.js` converts the custom rules text into dynamic rules, accepting the same subset as the domain compiler and producing the same conditions (`tests/custom-rules.test.mjs` compares both on the same lines). Block rules are priority 1. `@@` rules become allow rules with priority 3, above the static scoped allows; `@@||host^` without options allows every request to the host. Unsupported lines are reported with their line number and a reason code, which the options page translates.

Lines with an element hiding marker are read as in the compiler: the first `##`, `#@#`, `#?#`, `#$#` (and the other markers) splits the domains from the body. `[sites]##selector` becomes `{include, exclude, selectors}`, where `include` holds hosts and `name.*` wildcard sites and `exclude` the `~host` entries; a rule applies on a host when its most specific matching level is an included site rather than an exclusion, and a rule without sites applies everywhere except its exclusions (the same as `DomainList::applies_to`). Exceptions, extended selectors, scriptlets, HTML filters and style rules are reported; so is a line with an invalid site or with any selector that fails validation, where the compiler would keep the valid parts of the line.

Selectors are validated by `runtime/selector.js`, a JavaScript version of the compiler's configuration of Servo's `selectors` and `cssparser` crates (`src/selector.rs`): the same tokenizer, block nesting, combinators, attribute operators, `An+B` syntax, the same lists of state and structural pseudo-classes, forgiving `:is()` and `:where()` lists (with cssparser's check for stray `)`, `]` and bad strings in the dropped part), `:not()` and one level of `:has()`. `tests/selector.test.mjs` compares the two validators on edge cases, on every selector of the pinned lists and on 20,000 seeded random edits of these, and checks that both classify each selector as valid, invalid or extended syntax the same way.

The element hiding rules are not dynamic rules: `runtime/cosmetic.js` converts the stored text again when it changes and adds the matching selectors to the first message of every frame (see [Element hiding](#element-hiding)), whichever lists are on.

### Popup

The popup shows the pause state of the current origin, the number of blocked requests on the page and the matched rules, from `declarativeNetRequest.getMatchedRules({tabId})`. Opening the popup from the toolbar grants `activeTab` for that tab, which this call requires; no `declarativeNetRequestFeedback` permission is requested. Matches are labelled by list and rule ID, as a custom rule with its text, or as the pause rule; allow rules are not counted as blocked. The background worker turns on `displayActionCountAsBadgeText`, so the toolbar badge shows Chrome's own count. "Copy diagnostics" puts the page URL, extension and browser version, list switches, custom rule counts and matched rules on the clipboard.

### Element picker and temporary removal

The popup's two buttons inject `picker.js` into the top frame of the current tab with `chrome.scripting.executeScript` (the `<all_urls>` host permission of element hiding covers it; the button is not shown in builds without it) and call `quietpagePicker.start('remove' | 'pick')`. The picker is not a registered content script, so it costs nothing on pages where it is not used.

- **Isolation.** The interface is a closed shadow root on a `quietpage-picker` element appended to the document element, positioned fixed over the viewport with `pointer-events: none` and inline `!important` styles, so page rules cannot hide or restyle it and the page below stays hit-testable; only the panel takes the pointer. While a mode is on, mouse, pointer and key events aimed at the page are stopped in the capture phase on `window`, and events inside the panel stop at the panel, so page handlers do not see them.
- **Temporary removal.** A click sets `display: none !important` inline on the element under the pointer. Nothing is stored; a reload restores the page.
- **Selector proposal.** For the clicked element: a stable, unique id; else up to three stable classes, rarest in the document first; else a stable attribute (`data-testid`, `data-qa`, `name`, `role` and similar); else a `>` path from the nearest ancestor that has one of these (at most five steps, stopping at `body`), with `:nth-of-type()` only for steps that have nothing better. A name counts as unstable when it looks generated (a run of four digits or more, CSS-in-JS and CSS module hashes, letter–digit or case jumbles) or describes a state (`active`, `is-open`, …). "Wider" moves the selection to the parent, "Narrower" back down the same path. The count and the outlines come from `document.querySelectorAll` on the selector text, which can also be edited; the preview hides the matches with inline styles and restores them when it is turned off or the picker closes.
- **Saving.** The picker sends the selector to the background worker (`picker-save`), which accepts it only from a top frame, validates `site##selector` with `compileCustomRules` (the site is the page's host without a leading `www.`), appends the line to the custom rules with `updateSettings()` unless it is already there, and inserts it into the page at once unless the site is paused. The popup does not offer the picker on a paused site.

User interface strings are in `locales/<locale>/messages.json` (English and Simplified Chinese), copied to `_locales/` by the build and applied with `chrome.i18n` (`runtime/i18n.js`).

## Site rules at runtime

A site rule (`rules/<id>.json`) can use any combination of:

- **`jsonRules`.** Remove array entries whose field equals a value in a JSON response from a given origin and path. The generated script runs in the page's `MAIN` world at `document_start`, wraps `Response.prototype.json` (`runtime/reader.js`) and passes through anything it does not recognise unchanged.
- **`shadowCardFilters`.** Hide cards inside a known chain of open shadow roots when a host selector and a selector inside the card's shadow root both match (`runtime/cleaners/shadow-card-filter.js`). It follows appended and recycled cards with `MutationObserver` and restores cards that leave the chain.
- **`hideSelectors`.** A plain stylesheet with `display: none !important`.

In production builds the site files are registered with `chrome.scripting.registerContentScripts` as `<id>:js` and `<id>:css`, not declared in the manifest.

## Element hiding

EasyList has about 13,600 generic selectors and EasyList China about 800. Injecting all of them into every page and frame would make the browser match every one of them against every element, on every page, including pages where none can match. Instead the selectors are injected on demand:

1. **Content script** (`runtime/cosmetic-content.js`, registered as `cosmetic` for `http://*/*` and `https://*/*`, all frames, `document_start`, isolated world, paused origins in `excludeMatches`). It collects the ids and class names in the frame, lower-cased, and sends the ones it has not sent before, at most one message every 100 ms. The first message goes out at document start. While the document is loading, each tick reads the elements parsed since the previous tick from the live `getElementsByTagName('*')` collection; the parser adds elements in document order, so a cursor into the collection is enough. At the first tick after `DOMContentLoaded`, a `MutationObserver` (added nodes, and `id` and `class` attribute changes) takes over and one full scan picks up elements that scripts inserted elsewhere and classes they changed while the page loaded. Observer records are processed at the next tick, not in the observer callback.
2. **Background worker** (`runtime/cosmetic.js`). For each message it checks that the tab's top-level origin is not paused. With the first message of a frame it adds the custom element hiding rules that apply to the frame's host (see [Custom rules](#custom-rules)). It takes the lists that are switched on and have element hiding data, and loads each list's data once per worker lifetime. For the frame's host and its parents, and the wildcard sites that match each of them (`levelKeys`, the same as `level_keys` in the compiler), it works out the site selectors (first message only), whether generic rules apply (`$generichide`, `$elemhide`) and which selectors are excepted, then adds the generic selectors keyed by the reported ids and classes, plus the unkeyed ones on the first message.
3. **Injection.** The selectors go to `chrome.scripting.insertCSS` for that document, with `origin: "USER"`, as one rule per selector (`selector{display:none!important}`). A user-origin `!important` declaration wins over the page's own `!important` styles, and a selector that the browser rejects only drops its own rule.
4. **Stop.** When no generic rule can apply in a frame (paused site, `$generichide`, `$elemhide`, or every list off), the worker answers `active: false` and the content script disconnects its observer. With every list off and custom element hiding rules present, a frame therefore sends one message and stops.

Trade-offs:

- Every frame costs one message round trip to the worker per batch of new names, and the worker has to be running. Loading the data (about 1.3 MB of JSON for all lists) happens once per worker start. In exchange, a page only gets the selectors whose id or class it contains: on the long test page of `tests/perf/compare.mjs`, about 560 of the 14,433 generic selectors, most of them the unkeyed ones.
- A selector is keyed by one id or class of its rightmost compound. A selector whose key name never occurs on the page cannot match there, so nothing is lost by not injecting it. Selectors with no such name (attribute or tag selectors, about 3% of the list) are injected on every page.
- No `MutationObserver` while the page is parsed. An observer on the document gets one record for every node the parser inserts; in the warm navigation benchmark of `tests/perf/compare.mjs` (a 300-item page) that alone added about 3.5 ms, or 35%, to the load event, while the round trip and the stylesheet insertion did not measurably add anything. The cursor costs one pass over the new elements per tick. What a script changes during loading outside the end of the document is picked up by the catch-up scan instead of at the next tick. The catch-up scan and the observer start run in the tick, not in the `DOMContentLoaded` handler, so they do not delay the page's own handlers or its load event; done in the handler, they added another 1.3 ms (14%) to the same benchmark.
- Hiding is only as early as the round trip: elements present at the first batch are hidden after one message, typically within a frame or two of the content script's first run. Site rules and unkeyed generic rules go with the first message.
- Styles that were injected stay until the page is reloaded: pausing a site or switching a list off takes effect on the next load, as for the network rules.
- Not covered: frames without a URL of their own (`about:blank`, `srcdoc`), elements inside shadow roots, `#?#` and other procedural rules, scriptlets, and pseudo-elements in selectors (`::before`, `::after`; hiding them would need a style other than `display: none`).

The network rules and the element hiding rules of a list are switched together: the same `lists` entry in the settings enables the ruleset and selects the list's data in the worker. The site rules for MSN, Trade Me and Amazon Australia are separate registrations (`<id>:js`, `<id>:css`) and are not affected.

## Pausing a site

Clicking the toolbar icon opens the popup. It pauses or resumes the exact origin of the current tab (scheme, host and port) by adding it to or removing it from `pausedOrigins`. Applying the settings then:

1. writes one dynamic DNR rule per paused origin, with priority 100, `allowAllRequests` and `resourceTypes: ["main_frame"]`, so the page and its frames bypass the static and custom rules;
2. runs `syncSiteScripts()` (`runtime/pause-sync.js`), which derives `excludeMatches` for every registered site script and the element hiding script from the pause rules. It registers or updates the scripts so that a paused origin (for example `https://www.msn.com:443/*`) gets no site script and no element hiding script. Other ports of the same host are unaffected.
3. For frames of other origins inside a paused page, which `excludeMatches` does not cover, the background worker checks the tab's top-level origin and injects nothing.

Because the background worker applies the settings on install, update and browser start, the pause rules and site scripts are correct after an update or restart even if the popup is never opened. If the script update fails, the previous settings are applied again.

## Firefox

`node build.mjs --target firefox` builds the same files into `dist-firefox/`; only the manifest differs (`firefoxManifest()` in `build.mjs`):

- the background modules run as an event page, `background: { scripts: ['background.js'], type: 'module' }`, because Firefox does not run extension service workers;
- `browser_specific_settings.gecko` holds the add-on ID, the minimum version (128, the first with content scripts registered in the page's main world, which the MSN rule uses) and `data_collection_permissions: { required: ['none'] }`;
- there is no `minimum_chrome_version`.

The permissions are the same. The budget check recognises a Firefox manifest by `browser_specific_settings` and requires these keys and that background shape. Apart from one feature check in the popup, no code is specific to Firefox: it supports the `chrome` namespace with promises and every API the extension uses (static, dynamic and session DNR rules with redirects, `queryTransform` and `regexSubstitution`, registered content scripts, `scripting.insertCSS` as a user stylesheet, `storage`). The exceptions are `declarativeNetRequest.getMatchedRules`, which Firefox offers only with the `declarativeNetRequestFeedback` permission (shown as "Read your browsing history"), and `setExtensionActionOptions`, which it does not have; the popup says that matched rules are not reported, and the badge count is not shown.

Firefox stops the event page when it is idle and starts it again for the next event, as Chrome does with the service worker, and the settings are applied on install, update and browser start in the same way.

## Packaging

`scripts/package-candidate.mjs` builds into a temporary directory and checks the budget. It then writes a ZIP with `scripts/zip.mjs`:

- fixed file order and timestamps (1980-01-01);
- Unix mode 0644;
- DEFLATE level 9.

It reads the ZIP back to verify it before replacing any previous package. `--target firefox` packages the Firefox build (`quietpage-X.Y.Z-firefox-<sha>.zip` by default). `scripts/check-reproducible.mjs` builds twice from scratch and requires identical bytes. The upstream lists are pinned by commit and per-file SHA-256 in `lists.lock.json`; `scripts/restore-domains.mjs` downloads and verifies them.
