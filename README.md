# Quietpage

[![CI](https://github.com/yuxinlumiere83157/quietpage/actions/workflows/ci.yml/badge.svg)](https://github.com/yuxinlumiere83157/quietpage/actions/workflows/ci.yml)

English | [简体中文](README.zh-CN.md)

Quietpage is a small Chrome extension (Manifest V3) that blocks ad and tracking requests with static `declarativeNetRequest` rules, hides ad elements with the element hiding rules of the same lists, shows a warning page instead of known malicious or unwanted sites, removes tracking parameters from the addresses of pages you open, and hides promoted listings on a few specific sites. A Firefox build is also available, not signed by Mozilla (see [Firefox](#firefox)). It is a personal project, now in maintenance: the block lists refresh automatically every week (version 0.6.2).

The block rules and element hiding rules are compiled at build time by a Rust tool from pinned snapshots of [anti-AD](https://github.com/privacy-protection-tools/anti-AD), [EasyList, EasyPrivacy](https://easylist.to/) and [EasyList China](https://github.com/easylist/easylistchina), and the strict blocking hosts from EasyList and the [Malicious Hosts Blocklist](https://gitlab.com/malware-filter/urlhaus-filter) based on [URLhaus](https://urlhaus.abuse.ch/). The extension itself has no runtime dependencies and makes no network requests of its own.

## Features

- **Network blocking.** Each block list is compiled into its own static ruleset and can be switched on or off in the settings page: 8,910 static rules in 4 lists, all on by default.

  | List | Default | Rules | Whole-domain hosts | Rules restricted to resource types | Host-and-path rules | Allow rules |
  |---|---|---|---|---|---|---|
  | anti-AD | on | 211 | 105,472 | 0 | 0 | 0 |
  | EasyList | on | 1,778 | 53,813 | 12 | 1,658 | 0 |
  | EasyPrivacy | on | 4,019 | 11,890 | 17 | 3,974 | 0 |
  | EasyList China | on | 2,902 | 5,705 | 7 | 2,883 | 0 |

  Whole-domain hosts are blocked for third-party requests of the common resource types; rules restricted to resource types come from entries such as `||host^$script,third-party`, and host-and-path rules from entries such as `||host/ads/`. Allow rules are narrowly scoped exceptions for documented false positives, listed in `crates/domain-compiler/scoped-exceptions.json`; there are none at present. EasyList China targets Chinese-language sites; about half of its hosts are also in anti-AD. Lists you do not need can be switched off.
- **Element hiding.** The `##` rules of EasyList, EasyPrivacy and EasyList China hide leftover ad elements and empty ad slots on all sites. The selectors are validated at build time, and each page only gets the selectors that can match it: the content script reports the ids and class names on the page, and the background worker injects the matching rules as a user stylesheet. Site rules for wildcard sites (`example.*`) and site exceptions (`#@#`, `~site`, `$generichide`, `$elemhide`, `$document`) are applied. A list's switch turns its network rules and its element hiding rules on or off together, and a paused site gets no element hiding.

  | List | Generic selectors | Site-specific selectors | Sites with own rules |
  |---|---|---|---|
  | EasyList | 13,632 | 17,348 | 8,447 |
  | EasyPrivacy | 2 | 0 | 0 |
  | EasyList China | 790 | 6,361 | 2,206 |

  Extended rules that a stylesheet cannot express (`#?#`, `:has-text()`, `:-abp-contains()` and similar) and scriptlets (`#$#`, `+js()`) are not supported; the build report counts them.
- **Strict blocking.** Opening a page on a listed site shows Quietpage's warning page instead, with the blocked address and the list that contains it. From there you can go back, continue once (the site is allowed in this tab until the tab is closed or the browser is restarted) or always allow the site (its host name is added to the allowed sites in the settings page, where it can be removed again). Only top-level page loads are checked: resources a page embeds from these sites, including frames, are handled by the network rules. Paused sites are not checked.

  | List | Default | Sites |
  |---|---|---|
  | EasyList | on | 541 |
  | Malicious Hosts Blocklist (URLhaus) | on | 3,082 |

  The EasyList sites come from its `||host^$document` rules, which block whole sites; EasyList's switch turns them on and off together with its other rules. The Malicious Hosts Blocklist lists hosts that served malware according to [URLhaus](https://urlhaus.abuse.ch/), without popular domains, and has its own switch. A listed site's subdomains are blocked too, and `@@||host^$document` exceptions are applied. `$document` rules with a path or a wildcard pattern are skipped; the build report counts them.
- **Tracking parameters.** Opening a page whose address contains common tracking parameters, such as `utm_source`, `gclid` or `fbclid`, loads it without them; other parameters are kept. The 27 parameters are listed in [lists/tracking-parameters.txt](lists/tracking-parameters.txt) with the documentation that defines each of them. `$removeparam` rules in the pinned lists would be added at build time, but those lists have none at present. Only the addresses of top-level page loads are changed, not links or the requests a page makes, and paused sites are left alone. On by default; the settings page has a switch.
- **Custom rules.** Adblock Plus rules entered in the settings page:
  - network rules: `||host^` and `||host/path`, with `$third-party` and resource type options, and `@@` exceptions, which take precedence over all list rules;
  - element hiding rules: `example.com##.banner` for a site and its subdomains, `##.banner` for every site, with several sites separated by commas, `~site` exclusions and wildcard sites (`example.*`). Selectors are checked by the same rules as the list compiler. Custom element hiding rules apply whichever lists are switched on, and not on paused sites.

  Unsupported lines are listed with their line number and the reason. The settings page also lists the element hiding rules on their own, each with a button that deletes it.
- **Element picker.** From the toolbar popup, pick an element on the current page to hide it on that site from then on. The picker proposes a selector from the element's id, classes or a stable attribute, leaving out names that look generated (hashes, long numbers) and state classes; it can widen the selection to the parent element and narrow it again, shows how many elements the selector matches on the page and previews the result. The selector can also be edited. Saving adds `site##selector` to the custom rules (the page's host name without a leading `www.`), and the rule applies at once. Press Esc to leave without saving. The picker's panel sits in the bottom right corner of the page; **Move panel** moves it to the top and back when it covers what you want to pick.
- **Temporary removal.** Also from the popup: click elements to remove them from the current page view; they come back when the page is reloaded.
- **Per-site pause.** Click the toolbar icon to pause or resume filtering for the current site. Pausing applies to the exact origin (scheme, host and port), covers the page and its frames, and persists across browser restarts and updates. The settings page lists the paused sites and can remove them.
- **Toolbar popup.** Shows the number of blocked requests on the current page (also as the toolbar badge) and the rules that matched (in Chrome; see [Known limitations](#known-limitations) for Firefox), and copies a diagnostics summary (page URL, extension version, enabled lists, matched rules) for bug reports.
- **Import and export.** List switches, the tracking parameter switch, custom rules, paused sites and always-allowed sites can be exported to a JSON file and imported again.
- **English and Simplified Chinese** user interface, following the browser language.
- **MSN** (`www.msn.com`): removes sponsored tiles from the shortcut bar by cleaning the JSON the page reads, and hides sponsored news-feed cards inside the page's shadow DOM.
- **Trade Me** (`www.trademe.co.nz`): hides "Sponsored" listings in the Marketplace search gallery.
- **Amazon Australia** (`www.amazon.com.au`): hides sponsored product cards, sponsored carousels and Sponsored Brands video modules in desktop search results.

Site rules require two independent signals before hiding anything, so ordinary entries that merely mention "Sponsored" are left alone. How each rule was derived is described in [docs/sites](docs/sites/README.md).

## Permissions and privacy

| Permission | Used for |
|---|---|
| `declarativeNetRequest` | Blocking requests with the compiled rulesets, custom rules and pause rules. Chrome applies these rules itself; the extension does not see the requests. |
| `storage` | Keeping the settings (list switches, custom rules including element hiding rules, paused sites, always-allowed sites) in the browser's local extension storage. |
| `activeTab` | Reading the current tab's address and matched rules when the toolbar popup is opened. |
| `scripting` | Registering the content scripts for element hiding and the three site rules, inserting the element hiding styles, and starting the element picker in the current page when you choose it in the popup. |
| Host access to all sites (`<all_urls>`) | Element hiding runs on every site, so the content script and the inserted styles need access to every page. Chrome also only lets the extension redirect page loads, to the warning page or to the address without tracking parameters, for sites it has access to. |

Chrome shows the host access as "Read and change all your data on all websites". The content script only reads the ids and class names of elements, and only sends them to the extension's own background worker. Quietpage does not collect, store or upload any browsing data, has no analytics and makes no network requests of its own; everything stays in the browser. The build fails if the manifest asks for any permission beyond the ones above. The Firefox build asks for the same permissions; Firefox shows the host access as "Access your data for all websites".

## Install

Quietpage is not published in the Chrome Web Store. It is distributed as a ZIP on the [Releases](https://github.com/yuxinlumiere83157/quietpage/releases) page and loaded unpacked:

1. Download `quietpage-X.Y.Z.zip` and `quietpage-X.Y.Z.sha256` from the latest release, and check the download with `shasum -a 256 -c quietpage-X.Y.Z.sha256` (on Windows: `certutil -hashfile quietpage-X.Y.Z.zip SHA256` and compare with the file).
2. Unzip it to a permanent folder.
3. Open `chrome://extensions` (or `edge://extensions`), enable **Developer mode**, click **Load unpacked** and select that folder.

To build from source instead, follow [Build](#build) and use `dist/`, or unzip the package built with `pnpm run package:candidate`.

To update, quit the browser, replace the files in the same folder with the new release (keep the folder so the extension ID and settings are kept), start the browser and click **Reload** on the Quietpage card. A restart alone can leave the previous static rulesets active. Settings are kept across updates; sites paused with version 0.1.0 are carried over.

### Firefox

`quietpage-X.Y.Z-firefox.zip` is the same extension for Firefox. It is not signed by Mozilla, and release versions of Firefox only install signed add-ons permanently, so there are two ways to use it:

- **Firefox Developer Edition or Nightly**: in `about:config`, set `xpinstall.signatures.required` to `false`. Then open `about:addons`, choose **Install Add-on From File…** in the gear menu and select the ZIP. The add-on stays installed across restarts, and installing a newer ZIP the same way updates it with the settings kept.
- **Any Firefox, for a try**: open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…** and select the ZIP. A temporary add-on is removed, with its settings, when Firefox quits.

Element hiding and strict blocking need the access to all websites; if it is turned off in the add-on's **Permissions** tab in `about:addons`, they stop working.

## Build

Requires Rust (stable), Node.js 24 and pnpm 11.

```sh
node scripts/restore-domains.mjs   # download the pinned lists and verify their SHA-256
pnpm run build                     # build dist/ and check permissions and size budgets
pnpm run package:candidate         # deterministic ZIP with .sha256 and metadata in dist-candidate/
node build.mjs --mode prod --target firefox --lists lists.lock.json   # Firefox build in dist-firefox/
```

`node scripts/package-candidate.mjs --target firefox` packages the Firefox build. It has the same files as the Chrome build; only `manifest.json` differs (see [Firefox](docs/architecture.md#firefox)).

Packages are reproducible: `node scripts/check-reproducible.mjs` builds twice from scratch and compares the bytes.

## Test

```sh
pnpm run test          # Rust and Node unit tests
pnpm run smoke         # browser smoke test against local fixtures
pnpm run smoke:pause   # per-site pause, port isolation, restart and resume
pnpm run smoke:settings  # settings page and popup: lists, custom rules, paused sites, import, matched rules
pnpm run smoke:upgrade   # in-place upgrade from v0.1.0 keeps paused sites and list switches
pnpm run smoke:cosmetic  # element hiding: site and generic rules, exceptions, pause, list switches
pnpm run smoke:picker    # temporary removal, element picker, saved and typed element hiding rules
pnpm run smoke:strict    # strict blocking: warning page and its three choices, frames, pause, list switches
pnpm run smoke:params    # tracking parameters: removed, others kept, pause, settings switch
pnpm run smoke:firefox   # the Firefox build in Firefox: blocking, element hiding, strict blocking, tracking parameters, pause, picker, restart, update
```

CI runs the unit tests, fixture checks, production build and reproducibility check on Ubuntu, macOS and Windows. Browser tests use Microsoft Edge by default; set `TEST_BROWSER` to another Chromium-based browser if needed. `smoke:firefox` needs Firefox Developer Edition or Nightly, given in `FIREFOX_BINARY`; CI builds and checks the Firefox package but does not run it in a browser. See [docs/testing.md](docs/testing.md) for site replays, long-session tests, the HTTPS pause matrix and performance scripts.

## Documentation

- [Architecture](docs/architecture.md): build pipeline, domain compiler, block list rulesets, element hiding, settings, site rules and pause synchronisation.
- [Testing](docs/testing.md)
- [Releasing](docs/releasing.md): block list refreshes and the release workflow.
- [Site notes](docs/sites/README.md)
- [Changelog](CHANGELOG.md)

## Known limitations

- Coverage is limited to the block lists, custom network rules and the three sites above. There is no handling of video ads.
- Element hiding uses plain CSS selectors only. Extended and scriptlet rules are skipped, as are selectors with pseudo-elements such as `::before`. A wildcard site such as `example.*` matches `example` followed by one label, or by two labels when the first is a common second level such as `co` or `com` (`example.co.uk`, `example.com.au`); this is an approximation of the Public Suffix List. Element hiding does not reach frames without their own URL (`about:blank`, `srcdoc`) or elements inside shadow roots.
- Element hiding styles are inserted after a short round trip to the background worker, so an ad element can be visible for a moment while the page loads. Styles already inserted stay until the page is reloaded, also after pausing the site or switching a list off.
- Custom rules support the network rule subset and the element hiding rules described above. Regular expressions, `domain=` and other options, element hiding exceptions (`#@#`), extended selectors and scriptlets are reported as unsupported. A custom element hiding line with one unsupported selector in a list is rejected as a whole, while the list compiler keeps the valid selectors of such a line.
- The element picker and temporary removal work on the top-level page only: elements inside frames, and inside shadow roots, cannot be picked or removed. A proposed selector depends on the page's current markup and may need to be widened or edited for elements whose classes change between page loads. A rule deleted in the settings page stays applied in open pages until they are reloaded.
- Strict blocking works on host names: a site is blocked as a whole, with its subdomains, and "always allow" applies to the exact host name shown (`www.example.com` and `example.com` are separate). The warning page has to be loadable by the redirect, so any site can find out whether Quietpage is installed by trying to load it.
- Tracking parameters are removed by exact name, and only from the query string: names in other letter cases and parameters inside the fragment (`#...`) are kept. A site that needs one of the parameters can be paused.
- The lists are compiled independently, so a host listed in several lists is stored once per list, and an `@@` exception in one list does not affect the others.
- The popup shows matched rules only when it is opened from the toolbar button, which grants it access to the current tab.
- EasyList path rules do not match URLs with an explicit non-default port, as in DNR and ABP generally.
- Firefox: the package is unsigned (see [Firefox](#firefox)). It has been tested with Firefox Developer Edition 163 on macOS; the manifest allows Firefox 128 and later, but earlier versions have not been tested. The popup shows neither the number of blocked requests nor the matched rules, which Firefox reports only to extensions with its "Read your browsing history" permission (Quietpage does not ask for it), and the toolbar button shows no count.
- Site rules depend on the current page structure of each site and were checked on desktop pages in English (New Zealand region). Changes on those sites can stop a rule from matching; rules are written so that they then hide nothing rather than the wrong thing.
- Hidden MSN feed cards keep their grid slot, so an empty cell can remain.
- Some Amazon AU modules labelled "Sponsored" do not carry both required signals and are not hidden.

## License

The code in this repository is released under the [MIT License](LICENSE).

The block lists are downloaded at build time and keep their own licences:

- **anti-AD** ([privacy-protection-tools/anti-AD](https://github.com/privacy-protection-tools/anti-AD)): MIT License, Copyright (c) 2017-2019 gently. Pinned to commit `87ecaab199af369ead068829dae9f2e950e86365`, SHA-256 `c764cb0984894d531165bc108599c705de2df9957a169c0127671ac03d88e3bf`.
- **EasyList** and **EasyPrivacy** ([easylist/easylist](https://github.com/easylist/easylist)): GPL-3.0-or-later or CC-BY-SA-3.0-or-later, at your choice. Attribution: "The EasyList authors (https://easylist.to/)", see the [licence page](https://easylist.to/pages/licence.html). Pinned to commit `bc70acb8beb16405a8753f5211d278da03c89525`; the SHA-256 of each list part (13 for EasyList, 13 for EasyPrivacy) is pinned in [lists.lock.json](lists.lock.json).
- **EasyList China** ([easylist/easylistchina](https://github.com/easylist/easylistchina)): same licence as EasyList, see the [licence page](https://easylist.to/pages/licence.html). Pinned to commit `ccb5efd69516209a4e879929850403c29c64bd81`, SHA-256 `72f45aa3b601181a0de72ca806efe66d914953333d62926c62589e0e8eb1092e`.
- **Malicious Hosts Blocklist** ([curbengh/urlhaus-filter](https://github.com/curbengh/urlhaus-filter), a mirror of [malware-filter/urlhaus-filter](https://gitlab.com/malware-filter/urlhaus-filter)): CC0-1.0 and MIT License, Copyright (c) 2023 Ming Di Leom. It is built from [URLhaus](https://urlhaus.abuse.ch/) data by abuse.ch (CC0). The list is taken from the `gh-pages` branch, file `urlhaus-filter-hosts.txt`. Pinned to commit `66656f81de4cafb4e8fc078873e6a832bf5fbdd8`, SHA-256 `72aad2365b4803f5b975560db4f94d64bc273dc4dd79b84cee4b7872a22f7c35`.

Rule files you build from these lists are derived from them; if you distribute a build, follow the terms of the upstream licences.
