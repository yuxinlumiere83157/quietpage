# Testing

Tests fall into three groups:

- Unit tests and offline checks. They run on every platform and in CI.
- Browser tests. They launch a Chromium-based browser against local fixtures.
- Optional live-site and performance runs.

Run all commands from the repository root after `node scripts/restore-domains.mjs` and `pnpm run build`.

Browser tests use Microsoft Edge at its default Windows path unless `TEST_BROWSER` (or `--browser <path>`) points to another Chromium-based browser. Local test hosts are resolved to `127.0.0.1` with `--host-resolver-rules`, so no network access is needed unless a test says so.

## Unit tests and offline checks

```sh
pnpm run test                                  # cargo test --locked && node --test
node tests/fixtures/sites/amazon-au/check.mjs  # Amazon AU fixture, selectors, sanitization
node tests/fixtures/sites/trademe/check.mjs    # Trade Me fixture and JSON reference cleaner
node scripts/check-reproducible.mjs            # two independent packages must be byte-identical
node scripts/check-docs-counts.mjs             # README and CHANGELOG numbers match the build
```

`pnpm run test` covers:

- **Domain compiler.** Rust unit tests and doc tests, CLI tests, and property tests with a fixed seed. The property tests check that coverage, grouping and the output are the same regardless of input order.
- **Element hiding compiler.** Unit tests for rule parsing, domain lists, page exceptions, selector validation and the id/class index. A fixed-seed property test (`crates/domain-compiler/src/tests/cosmetic_properties.rs`, 400 cases) generates random lists of generic and site rules (exact and wildcard sites such as `a.*` and `a.co.*`), `~site` exclusions, `#@#` exceptions and `$generichide`/`$elemhide`/`$document` exceptions, and compares what the compiled data hides on random hosts and pages with a direct evaluation of the source rules. It also checks that the output does not depend on line order.
- **Build and packaging scripts.** Budget checks (including the permission allowlist, the element hiding and strict blocking data formats, the warning page and the shape of the tracking parameter rules), deterministic ZIP output, and verified restore of the pinned lists.
- **Runtime logic.** The JSON cleaner, the response reader, site pause synchronisation (including the element hiding script), scoped exceptions, the element hiding lookup (including wildcard sites, and a check that the extension and the compiler use the same set of second-level labels) and message handling in the background worker (`tests/cosmetic.test.mjs`), and the Trade Me and Amazon AU rule definitions.
- **Custom rules.** Network and element hiding lines (`tests/custom-rules.test.mjs`): conversion, per-line errors, and the same lines through the compiler binary, which must compile what the extension accepts, for the same sites. Custom element hiding in the worker: sites, wildcards and exclusions, independence from the list switches, paused sites, and saving a picked rule (`tests/cosmetic.test.mjs`).
- **Selector validation.** `tests/selector.test.mjs` runs `runtime/selector.js` on valid, invalid and extended-syntax examples, then writes every selector of the pinned lists (when restored), the examples, and 20,000 seeded random single-character edits of them into three compiler inputs, one per expected outcome, and checks that the compiler compiles exactly the first and reports the others as procedural and invalid. Raising the count or changing the seed in the test is a quick way to look for further differences.
- **Strict blocking and tracking parameters.** The compiler's `$document`, host list and `$removeparam` handling (Rust unit and doc tests); the dynamic redirect rules, "continue once" session rules and their removal with the tab (`tests/strict.test.mjs`); the allowed sites and the tracking parameter switch in the settings (`tests/settings.test.mjs`); and the tracking parameter rules, checked against an emulation of Chrome's URL filter matching on addresses that should and should not change, and the source comment of every built-in parameter (`tests/tracking-params.test.mjs`).
- **Selector proposal.** `tests/picker.test.mjs` loads `runtime/picker.js` into a separate context and checks the generated-name heuristic, the escaping, the preference order (id, classes, attribute, path) and that every proposed selector passes the rule validation.
- **Pure logic of the browser harnesses.** Statistics, argument parsing, fixture generators.

CI runs these on Ubuntu, macOS and Windows, followed by the production build, the budget check, the documentation count check and the reproducibility check, and then the same build, budget check and reproducibility check for Firefox.

`check-docs-counts.mjs` compares the rule and domain counts, the element hiding counts and the pinned list versions in `README.md` and `README.zh-CN.md`, and the newest rule count in `CHANGELOG.md`, with `dist/<ruleset>.json`, `dist/cosmetic/<ruleset>.json` and `target/compile-reports/<ruleset>.json`. A change that refreshes the block lists therefore has to update both READMEs and add a changelog entry in the same pull request.

## Browser smoke tests

```sh
pnpm run smoke                              # demo build: DNR list rules, path rules, JSON cleaning and CSS hiding
pnpm run smoke:pause                        # per-site pause, port isolation, restart, resume
node tests/pause/smoke.mjs --partial-failure
pnpm run smoke:msn                          # MSN script registration with pause/resume
pnpm run smoke:settings                     # options page and popup
pnpm run smoke:upgrade                      # in-place upgrade from v0.1.0
pnpm run smoke:cosmetic                     # element hiding on offline fixture pages
pnpm run smoke:picker                       # temporary removal and the element picker
pnpm run smoke:strict                       # strict blocking and the warning page
pnpm run smoke:params                       # tracking parameter removal
FIREFOX_BINARY=<path> pnpm run smoke:firefox  # the Firefox build in Firefox Developer Edition or Nightly
```

- `smoke` checks that a request to a listed domain and a request matching an EasyList path rule are blocked, and that a control request on the same host is sent.
- `smoke:pause` installs the production build and waits until the static ruleset is active before its first assertion: `getEnabledRulesets()` must report `anti_ad`, and a local probe request must be blocked. It then pauses a site through the real popup and checks that the main frame and subframes of that exact origin are allowed, while other ports and hosts stay filtered.
- `--partial-failure` makes site-script registration fail part way through a pause and a resume. It checks that rules and script exclusions end up consistent and that a retry from the popup succeeds.
- `smoke:settings` drives the options page and the popup of the production build: a custom block rule and a custom `@@` exception over a list rule take effect on a local page, an unsupported line is reported with its line number, the popup shows one blocked request, the two matched custom rules and the toolbar badge count, and the copied diagnostics contain the expected lines. It then pauses the site from the popup, removes it from the options page, switches a list off and imports a settings file (a malformed file is rejected without changes). Reading matched rules needs `activeTab` from a toolbar click, which headless Chrome cannot produce, so this test loads a copy of the build with the `declarativeNetRequestFeedback` permission added; the popup code is unchanged.
- `smoke:upgrade` builds the `v0.1.0` tag from `git archive`, installs it, pauses a site with the 0.1.0 popup, replaces the files in the same folder with the current `dist/` and loads the folder again, as an update does. The paused site must still be paused (migrated into the settings store), other hosts filtered, and the default lists enabled. A list switched off in the options page must stay off after a further reload, although Chrome resets rulesets to the manifest defaults. Requires the `v0.1.0` tag locally and the restored `domains.txt` and `easylist.txt`.

- `smoke:cosmetic` builds a production extension from a host list fixture and `tests/fixtures/cosmetic/list.txt`, checks the compile report's skip counts and the `<all_urls>` permission, and loads `tests/fixtures/cosmetic/page.html` (with a cross-site frame) on several local hosts. Every element on the page and in the frame has a `data-name` and an expected state. Hidden: generic rules by class, id and attribute, a selector with a combinator, site rules (two of them in a rule with an invalid selector), an element inserted later and an element whose class changes later, and in the frame a generic rule and an element that the site's `#@#` exception does not cover, because the frame is another site. Visible: the same class outside the combinator's structure, look-alike class names, a `#@#` exception, a `~site` exclusion, a procedural rule and ordinary content. It then checks `$generichide` (only site rules apply), `$elemhide` and `$document` (nothing hidden), and a `wild.*` site rule on `wild.test` and `www.wild.co.uk` (hidden) and `wild.example.uk` (not hidden), pauses the site from the popup (nothing hidden, in the frame either; the listed image loads), checks that another site is still filtered, resumes, and switches the list off and on in the options page (element hiding and network rule together).

- `smoke:picker` builds the same fixture extension as `smoke:cosmetic` and loads `tests/fixtures/picker/page.html`, whose styles try to hide and restyle the picker, on `picker.test`. It opens the shipped popup for that tab and works the picker with mouse and key events at screen positions; the panel's buttons are found through the closed shadow root with `DOM.getDocument({pierce: true})`. Temporary removal hides the clicked element, Esc ends it and a reload brings the element back. The picker proposes `div.sponsored-card.card > p` for a click in an ad card (the cards also carry generated class names), widens it to the card and narrows it back, counts two matches, previews and saves the rule; both ad cards are hidden at once, and the page's own click handler saw none of the clicks. A second pick ended with Esc saves nothing and undoes its preview. The rule then applies after a reload and with the list switched off, not on the paused site (where the popup does not offer the picker), again after resuming, and no longer after it is deleted in the options page. Finally, element hiding rules typed into the options page apply, and the unsupported lines are reported with their line numbers.

- `smoke:strict` builds a production extension from three fixture lists: a host list, `tests/fixtures/strict/list.txt` (an Adblock Plus list with `$document` and `$removeparam` rules) and `tests/fixtures/strict/hosts.txt` (a host list marked `strict`, which gets no ruleset). It checks the budget, the manifest and the compile reports (one `$document` rule accepted, one exception, one with a path skipped; one `$removeparam` rule compiled, one regular expression skipped). Every host resolves to a local server that records the requests. Navigations to a listed site and to a subdomain open the warning page with the address and the list name, and the site gets no request; the `@@` exception, the skipped rule and an unlisted site load. "Go back" returns to the previous page. "Continue once" loads the site and its other pages in that tab, while another listed site and the same site in a second tab still get the warning page; closing the second tab removes its session rule, and after a browser restart the site is blocked again. "Always allow this site" loads the site and its subdomains, the options page lists it, and removing it there blocks the site again. A frame from a listed site inside another page loads normally, and the warning page loaded in a frame has its buttons disabled. A paused site loads, and switching either list off in the options page stops its blocking only.
- `smoke:params` uses the same build, whose tracking parameters are the built-in list plus `qp_fixture` from the fixture list. On a local server that records the requested addresses, it checks that a navigation loses the listed parameters and keeps the others in order (the server never sees the removed ones), that a parameter without a value is removed, that look-alike names (`utm_sourcex`, `my_fbclid`, `UTM_SOURCE`), a listed name in the path and an address with `&utm_source=` in its path are left unchanged with a single request, and that a frame and an image requested by the page keep their parameters. A paused site keeps its parameters while another site does not; switching the setting off in the options page disables the ruleset and nothing is removed, switching it on removes them again, and the setting stays off after a browser restart.
- `smoke:firefox` builds the `smoke:strict` fixture extension, which also has element hiding rules, with `--target firefox`, and drives Firefox over WebDriver BiDi (`tests/firefox/bidi.mjs`, no dependencies). Extension pages are opened from the browser window, which needs `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1` (set by the test). Firefox sends every request through a local proxy that serves a page for any host, so nothing leaves the machine. The extension is installed permanently from a ZIP, which Firefox allows for unsigned add-ons only in Developer Edition and Nightly with `xpinstall.signatures.required` off. The test checks list rules and element hiding (generic and per site), tracking parameter removal, the warning page and its three choices (including the session rule going with its tab), the `$document` exception, frames, paused sites, list and tracking parameter switches, the settings and rules after a browser restart, temporary removal and the element picker with real mouse and keyboard input, and an update installed over the extension keeping the settings, the pause and the picked rule.

## Site replays

Each replay serves a sanitized fixture under the real site URL (intercepted locally), loads `dist`, and toggles pause through the extension popup.

The replays check the site rules alone, so they first switch every block list off in the options page (`tests/list-switches.mjs`). EasyList's own element hiding rules for msn.com and trademe.co.nz are broader than the site rules: `[id^="nativead"]` and `.tm-display-s-listing__cards-flex:has(tm-sponsored-listings-tag)` also hide two of the counterexamples that the site rules must leave visible (an MSN card moved out of the feed, and a Trade Me card with the sponsored tag nested deeper than its direct child). With `--keep-lists` the replays run with the lists on: the site rules then hide the same promoted cards, and those two counterexamples are hidden as well. The Amazon AU replay passes either way. `lifecycle.mjs` takes the same option.

```sh
node tests/msn-feed/replay.mjs --real-fixture --extension dist --site-url https://www.msn.com/en-nz
node tests/trademe/replay.mjs --extension dist
node tests/amazon-au/replay.mjs --extension dist
```

- **MSN feed.** Uses the five-level shadow DOM fixture. Checks:
  - single-signal and same-size counterexamples stay visible;
  - scroll appends;
  - a reused card hides or reappears when it switches between promoted and normal;
  - the grid keeps its layout;
  - pause → enable → pause works through the popup.

  Without `--extension` the runner checks only the harness itself and reports product assertions as skipped. `--inject-bug <name>` runs negative controls that must fail.
- **Trade Me and Amazon AU.** Check that:
  - only the CSS registration exists;
  - promoted cards are hidden and every negative case stays visible and clickable;
  - ordinary cards fill the space;
  - pausing writes `excludeMatches` for that origin only.

## Long sessions (MSN feed)

```sh
node tests/msn-feed/lifecycle.mjs --mode regression --extension dist --site-url https://www.msn.com/en-nz
node tests/msn-feed/soak.mjs --extension dist --site-url https://www.msn.com/en-nz --pairs 3
```

- `lifecycle.mjs --mode regression` removes and replaces feed containers, moves cards out of the filtered chain and re-attaches them. It then uses forced GC with `WeakRef` sentinels and heap-snapshot retaining paths to check that the extension does not keep removed nodes alive.
- `--mode full` adds an interleaved enabled-vs-paused benchmark.
- `soak.mjs` runs interleaved paused/enabled sessions of at least 10 minutes each with a bounded number of live cards. It records renderer CPU, JS heap, DOM node counts and observer counts at fixed checkpoints, and checks card visibility at each checkpoint. Process-tree memory sampling is Windows-only.

## Pause persistence across restarts (Windows)

```sh
pnpm run smoke:persistence                       # --group normal
node tests/pause/restart-persistence.mjs --group cdp
```

The `normal` group installs the build once through "Load unpacked" and the native folder picker (driven by `tests/pause/picker.ps1`), pauses a site, fully quits the browser and restarts it with the same profile and no install flags. The pause rule and script exclusions must survive the restart.

The `cdp` group shows why this matters. Chrome does not persist extensions installed with the CDP `Extensions.loadUnpacked` command, so after a restart the extension is gone. Requests are then "allowed" only because nothing is filtering them. Persistence tests therefore use a normal installation.

## HTTPS pause matrix

```sh
node tests/site-pause-probe/probe.mjs --all-browsers --out <report.json>
node tests/site-pause-probe/accept.mjs <report.json>
```

`probe.mjs` uses a standalone test extension and local HTTP/HTTPS servers. It checks how `excludeMatches` and DNR pause rules behave for default and non-default ports, pausing two origins and resuming one, restarts, and failures between the DNR and scripting updates (rollback and `reconcile()`). `accept.mjs` fails unless one browser run passes all 11 required scenarios with nothing untested.

Self-signed HTTPS on loopback can be intercepted by security software on the host. In that case, run the probe in the provided container:

```sh
docker build -t quietpage-https-probe -f tests/site-pause-probe/Dockerfile tests/site-pause-probe
docker run --rm -v "$PWD:/work" quietpage-https-probe node tests/site-pause-probe/probe.mjs --browser /usr/bin/chromium --out /work/<report.json>
docker run --rm -v "$PWD:/work" quietpage-https-probe node tests/site-pause-probe/product-popup-https.mjs --browser /usr/bin/chromium --dist /work/dist --out /work/<popup-report.json>
```

`product-popup-https.mjs` repeats the key cases with the real popup and production build over TLS. `probe.mjs --legacy` reproduces why pause is not implemented with `unregisterContentScripts`: doing so also affects other ports of the same host.

## Live-site controls (optional)

These need network access. Ad delivery varies by time, region and session.

```sh
pnpm run smoke:msn:live                              # MSN shortcut bar
node tests/msn-feed/live-control.mjs                 # MSN shortcut bar and feed
node tests/trademe/live-control.mjs --extension dist
node tests/amazon-au/live-control.mjs --extension dist
```

Each run uses a fresh signed-out profile and goes through enabled → paused → resumed. A category with no promoted items in a run is reported as `INSUFFICIENT_SAMPLES` rather than as a pass or a failure. `tests/msn-feed/live-lcp.mjs` compares LCP and article text with the extension paused and enabled.

## Comparing two builds (any platform)

```sh
node tests/perf/compare.mjs --a <dist-a> --b <dist-b> --rounds 12 --warm-navs 5 [--out <samples.json>]
```

`compare.mjs` launches the browser once per build and round with a fresh profile, alternating the order (AB, BA, ...), and reports the medians of:

- cold start: from starting the browser to the load event of the first page (a 300-item feed);
- warm navigation: the load event of five further navigations to the same page, after a 3 s settle time so that a freshly installed build has registered its content scripts;
- long page scroll: 240 scroll steps through a 2,000-item page that appends 200 items every 40 steps, as total time and the 95th percentile of frame intervals.

The pages are served from loopback and carry class names that EasyList hides, so element hiding has work to do; the script also counts the hidden ad slots of each build.

Result for 0.3.0 against 0.2.1 (2026-12-10, macOS on Apple silicon, Chrome 158, 12 launches each, medians):

| Metric | 0.2.1 | 0.3.0 | Change |
|---|---|---|---|
| Cold start (ms) | 389.5 | 394.6 | +1.3% |
| Warm navigation (ms) | 9.35 | 9.96 | +6.6% |
| Long page scroll, total (ms) | 3,976 | 3,985 | +0.2% |
| Long page scroll, p95 frame (ms) | 17.4 | 17.5 | +0.6% |

0.3.0 hid all 128 ad slots of the long page, 0.2.1 none. A first version of the element hiding content script, with a `MutationObserver` active while the page was parsed, measured +36% on warm navigation; [Element hiding](architecture.md#element-hiding) describes what changed. Absolute times depend on the machine.

Result for 0.4.0 against 0.3.1 (2026-12-10, same machine and settings), which checks that the element picker costs nothing while it is not used:

| Metric | 0.3.1 | 0.4.0 | Change |
|---|---|---|---|
| Cold start (ms) | 384.1 | 388.7 | +1.2% |
| Warm navigation (ms) | 10.00 | 9.86 | -1.4% |
| Long page scroll, total (ms) | 3,982 | 3,981 | -0.0% |
| Long page scroll, p95 frame (ms) | 17.45 | 17.35 | -0.6% |

Both builds hid all 128 ad slots.

Result for 0.5.0 against 0.4.0 (2026-12-10, same machine and settings), which checks that strict blocking and tracking parameter removal do not slow down page loads that they do not change:

| Metric | 0.4.0 | 0.5.0 | Change |
|---|---|---|---|
| Cold start (ms) | 392.7 | 387.3 | -1.4% |
| Warm navigation (ms) | 9.95 | 9.88 | -0.6% |
| Long page scroll, total (ms) | 3,982 | 3,981 | -0.0% |
| Long page scroll, p95 frame (ms) | 17.5 | 17.4 | -0.6% |

Both builds hid all 128 ad slots.

Result for 0.6.0 against 0.5.1 (2026-12-10, same machine and settings), which checks that the Chrome build is not slowed down by the changes made for the Firefox build:

| Metric | 0.5.1 | 0.6.0 | Change |
|---|---|---|---|
| Cold start (ms) | 396.4 | 394.8 | -0.4% |
| Warm navigation (ms) | 10.21 | 10.33 | +1.2% |
| Long page scroll, total (ms) | 3,985 | 3,984 | -0.0% |
| Long page scroll, p95 frame (ms) | 17.4 | 17.5 | +0.6% |

Both builds hid all 128 ad slots.

## Performance (Windows, optional)

The performance scripts compare a browser without the extension against one with the build loaded. Both use the same binary, offline loopback pages and fixed request counts. Runs are interleaved AB/BA and each launch uses a fresh profile. Every navigation is validated against server-side hit counts, so a run with missing or unexpected requests fails instead of producing numbers.

```sh
node tests/perf/benchmark.mjs                          # cold start, warm navigation, process-tree memory
node tests/perf/benchmark.mjs --rule-cost --rounds 8   # empty ruleset vs production ruleset
node tests/perf/warm-restart.mjs --dist <unpacked-dir> --candidate-zip <zip>
node tests/perf/attribution.mjs <dist> <zip> <browser> <out.json> [components|scale|idle]
node tests/perf/block-benefit.mjs <dist> <zip> <browser> <out.json>
```

- `warm-restart.mjs` measures restarts of an existing profile after a normal installation.
- `attribution.mjs` splits the overhead between the manifest, the static DNR ruleset and the site scripts.
- `block-benefit.mjs` measures the effect of blocking synthetic ad scripts.

Memory is the Working Set and Private Bytes of the whole browser process tree, collected through `Win32_Process`. Results depend on the machine and on background load, so the scripts print raw values and medians rather than a single figure.

## Verification records

Two checks that other documents refer to. Checks that can be repeated with this repository give the command; one-off checks give the date and method.

### Domain compiler restructuring: output equivalence

The domain compiler was restructured from a single binary into a library with a thin CLI (typed hosts, rules and skip reasons). The output was meant to stay the same, and this was checked on 2026-12-09 in two ways:

- **Pinned snapshots.** `anti_ad.json` built from the pinned anti-AD and EasyList snapshots had the same SHA-256 before and after the change. The ruleset had 218 rules at the time; EasyList path rules were added later.
- **Differential test.** The old and new binaries compiled 300 random inputs from a fixed-seed generator, and the outputs were compared byte for byte. Each input was a plain host list (1–80 hosts), an Adblock Plus list mixing 14 line forms (block and `@@` exception rules, `$third-party`, `$image`, `$script`, `$domain=`, `$popup`, path rules, cosmetic rules, comments and malformed lines) and a fixed scoped-exceptions file. Result: 283 outputs were byte-identical and 17 inputs were rejected by both versions (Adblock Plus lists left with no rules after exceptions). There were no mismatches.

Both were one-off checks, because the compiler before the change is not part of this repository's history. What can be rerun is `cargo test --locked -p domain-compiler`. Its fixed-seed property tests (`crates/domain-compiler/src/tests/properties.rs`, 300 small and 4 large random cases) check that no output rule repeats what another already covers, that groups are sorted and bounded, and that shuffling the input lines and lists gives byte-identical output. `node scripts/check-reproducible.mjs` checks that the current build is byte-stable.

### `smoke:pause` startup race

- **Symptom.** `smoke:pause` failed intermittently at its first assertion: images on the test page that should have been blocked (`/main.gif`, `/child.gif`) were loaded. When the first assertion passed, the rest of the run passed too.
- **Cause.** The test navigated as soon as the extension was installed. Chrome enables a static ruleset asynchronously after installation, so the first navigation could run before `anti_ad` was active.
- **Fix.** Before its first assertion, the test now polls until `chrome.declarativeNetRequest.getEnabledRulesets()` includes `anti_ad` and a request from a local probe page to a listed host is actually blocked. There is no fixed sleep: the wait ends as soon as both signals hold, and the test fails with a timeout error if they do not hold within 20 s. Each run prints `Static ruleset ready after N ms`.
- **Result** (2026-12-09, macOS, Chrome 158 through `TEST_BROWSER`, same machine for all runs). Before the fix, the unchanged test failed 2 of 4 consecutive runs. After the fix, it passed 10 of 10 runs with the current 1,880-rule build and 3 of 3 with an earlier 218-rule build. The ruleset was ready after about 100–200 ms.

To repeat the check, run `pnpm run smoke:pause` several times and compare the printed readiness times.
