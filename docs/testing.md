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
```

`pnpm run test` covers:

- **Domain compiler.** Rust unit tests and doc tests, CLI tests, and property tests with a fixed seed. The property tests check that coverage, grouping and the output are the same regardless of input order.
- **Build and packaging scripts.** Budget checks, deterministic ZIP output, and verified restore of the pinned lists.
- **Runtime logic.** The JSON cleaner, the response reader, site pause synchronisation, scoped exceptions, and the Trade Me and Amazon AU rule definitions.
- **Pure logic of the browser harnesses.** Statistics, argument parsing, fixture generators.

CI runs these on Ubuntu, macOS and Windows, followed by the production build, the budget check and the reproducibility check.

## Browser smoke tests

```sh
pnpm run smoke                              # demo build: DNR list rules, path rules, JSON cleaning and CSS hiding
pnpm run smoke:pause                        # per-site pause, port isolation, restart, resume
node tests/pause/smoke.mjs --partial-failure
pnpm run smoke:msn                          # MSN script registration with pause/resume
```

- `smoke` checks that a request to a listed domain and a request matching an EasyList path rule are blocked, and that a control request on the same host is sent.
- `smoke:pause` installs the production build and waits until the static ruleset is active before its first assertion: `getEnabledRulesets()` must report `anti_ad`, and a local probe request must be blocked. It then pauses a site through the real popup and checks that the main frame and subframes of that exact origin are allowed, while other ports and hosts stay filtered.
- `--partial-failure` makes site-script registration fail part way through a pause and a resume. It checks that rules and script exclusions end up consistent and that a retry from the popup succeeds.

## Site replays

Each replay serves a sanitized fixture under the real site URL (intercepted locally), loads `dist`, and toggles pause through the extension popup.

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
