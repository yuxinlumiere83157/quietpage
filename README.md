# Quietpage

[![CI](https://github.com/yuxinlumiere83157/quietpage/actions/workflows/ci.yml/badge.svg)](https://github.com/yuxinlumiere83157/quietpage/actions/workflows/ci.yml)

English | [简体中文](README.zh-CN.md)

Quietpage is a small Chrome extension (Manifest V3) that blocks ad and tracking requests with static `declarativeNetRequest` rules and hides promoted listings on a few specific sites. It is a personal project in early development (version 0.2.0).

The block rules are compiled at build time by a Rust tool from pinned snapshots of [anti-AD](https://github.com/privacy-protection-tools/anti-AD), [EasyList, EasyPrivacy](https://easylist.to/) and [EasyList China](https://github.com/easylist/easylistchina). The extension itself has no runtime dependencies and makes no network requests of its own.

## Features

- **Network blocking.** Each block list is compiled into its own static ruleset and can be switched on or off in the settings page: 8,851 static rules in 4 lists, 5,952 of them in the lists that are on by default.

  | List | Default | Rules | Whole-domain hosts | Rules restricted to resource types | Host-and-path rules | Allow rules |
  |---|---|---|---|---|---|---|
  | anti-AD | on | 205 | 101,242 | 0 | 0 | 2 |
  | EasyList | on | 1,763 | 48,982 | 12 | 1,653 | 0 |
  | EasyPrivacy | on | 3,984 | 11,682 | 17 | 3,939 | 0 |
  | EasyList China | off | 2,899 | 5,918 | 7 | 2,880 | 0 |

  Whole-domain hosts are blocked for third-party requests of the common resource types; rules restricted to resource types come from entries such as `||host^$script,third-party`, and host-and-path rules from entries such as `||host/ads/`. The two allow rules are narrowly scoped exceptions for documented false positives (third-party images on two sites). EasyList China is off by default: it targets Chinese-language sites, and anti-AD, which is on, already blocks about half of its hosts. Turn it on if you often visit such sites.
- **Custom rules.** Adblock Plus network rules entered in the settings page: `||host^` and `||host/path`, with `$third-party` and resource type options, and `@@` exceptions. Unsupported lines are listed with their line number and the reason. Exceptions take precedence over all list rules.
- **Per-site pause.** Click the toolbar icon to pause or resume filtering for the current site. Pausing applies to the exact origin (scheme, host and port), covers the page and its frames, and persists across browser restarts and updates. The settings page lists the paused sites and can remove them.
- **Toolbar popup.** Shows the number of blocked requests on the current page (also as the toolbar badge) and the rules that matched, and copies a diagnostics summary (page URL, extension version, enabled lists, matched rules) for bug reports.
- **Import and export.** List switches, custom rules and paused sites can be exported to a JSON file and imported again.
- **English and Simplified Chinese** user interface, following the browser language.
- **MSN** (`www.msn.com`): removes sponsored tiles from the shortcut bar by cleaning the JSON the page reads, and hides sponsored news-feed cards inside the page's shadow DOM.
- **Trade Me** (`www.trademe.co.nz`): hides "Sponsored" listings in the Marketplace search gallery.
- **Amazon Australia** (`www.amazon.com.au`): hides sponsored product cards, sponsored carousels and Sponsored Brands video modules in desktop search results.

Site rules require two independent signals before hiding anything, so ordinary entries that merely mention "Sponsored" are left alone. How each rule was derived is described in [docs/sites](docs/sites/README.md).

## Install

Quietpage is not published in the Chrome Web Store. It is distributed as a ZIP on the [Releases](https://github.com/yuxinlumiere83157/quietpage/releases) page and loaded unpacked:

1. Download `quietpage-X.Y.Z.zip` and `quietpage-X.Y.Z.sha256` from the latest release, and check the download with `shasum -a 256 -c quietpage-X.Y.Z.sha256` (on Windows: `certutil -hashfile quietpage-X.Y.Z.zip SHA256` and compare with the file).
2. Unzip it to a permanent folder.
3. Open `chrome://extensions` (or `edge://extensions`), enable **Developer mode**, click **Load unpacked** and select that folder.

To build from source instead, follow [Build](#build) and use `dist/`, or unzip the package built with `pnpm run package:candidate`.

To update, quit the browser, replace the files in the same folder with the new release (keep the folder so the extension ID and settings are kept), start the browser and click **Reload** on the Quietpage card. A restart alone can leave the previous static rulesets active. Settings are kept across updates; sites paused with version 0.1.0 are carried over.

## Build

Requires Rust (stable), Node.js 24 and pnpm 11.

```sh
node scripts/restore-domains.mjs   # download the pinned lists and verify their SHA-256
pnpm run build                     # build dist/ and check permissions and size budgets
pnpm run package:candidate         # deterministic ZIP with .sha256 and metadata in dist-candidate/
```

Packages are reproducible: `node scripts/check-reproducible.mjs` builds twice from scratch and compares the bytes.

## Test

```sh
pnpm run test          # Rust and Node unit tests
pnpm run smoke         # browser smoke test against local fixtures
pnpm run smoke:pause   # per-site pause, port isolation, restart and resume
pnpm run smoke:settings  # settings page and popup: lists, custom rules, paused sites, import, matched rules
pnpm run smoke:upgrade   # in-place upgrade from v0.1.0 keeps paused sites and list switches
```

CI runs the unit tests, fixture checks, production build and reproducibility check on Ubuntu, macOS and Windows. Browser tests use Microsoft Edge by default; set `TEST_BROWSER` to another Chromium-based browser if needed. See [docs/testing.md](docs/testing.md) for site replays, long-session tests, the HTTPS pause matrix and performance scripts.

## Documentation

- [Architecture](docs/architecture.md): build pipeline, domain compiler, block list rulesets, settings, site rules and pause synchronisation.
- [Testing](docs/testing.md)
- [Releasing](docs/releasing.md): block list refreshes and the release workflow.
- [Site notes](docs/sites/README.md)
- [Changelog](CHANGELOG.md)

## Known limitations

- Coverage is limited to the block lists, custom network rules and the three sites above. There is no element hiding on other sites and no handling of video ads.
- Custom rules support the network rule subset described above; element hiding, regular expressions, `domain=` and other options are reported as unsupported.
- The lists are compiled independently, so a host listed in several lists is stored once per list, and an `@@` exception in one list does not affect the others.
- The popup shows matched rules only when it is opened from the toolbar button, which grants it access to the current tab.
- EasyList path rules do not match URLs with an explicit non-default port, as in DNR and ABP generally.
- Site rules depend on the current page structure of each site and were checked on desktop pages in English (New Zealand region). Changes on those sites can stop a rule from matching; rules are written so that they then hide nothing rather than the wrong thing.
- Hidden MSN feed cards keep their grid slot, so an empty cell can remain.
- Some Amazon AU modules labelled "Sponsored" do not carry both required signals and are not hidden.

## License

The code in this repository is released under the [MIT License](LICENSE).

The block lists are not included in the repository; they are downloaded at build time and keep their own licences:

- **anti-AD** ([privacy-protection-tools/anti-AD](https://github.com/privacy-protection-tools/anti-AD)): MIT License, Copyright (c) 2017-2019 gently. Pinned to commit `3c730d21fb1e88f810c6c481f34300bbd2e06891`, SHA-256 `d8271267916e4729b106341d3b8d328d3e7cb8917528681b4ca986612b9ca878`.
- **EasyList** and **EasyPrivacy** ([easylist/easylist](https://github.com/easylist/easylist)): GPL-3.0-or-later or CC-BY-SA-3.0-or-later, at your choice. Attribution: "The EasyList authors (https://easylist.to/)", see the [licence page](https://easylist.to/pages/licence.html). Pinned to commit `ac87e309989b4208be82475803f0d5fbb4fd4e98`; the SHA-256 of each list part (8 for EasyList, 13 for EasyPrivacy) is pinned in [lists.lock.json](lists.lock.json).
- **EasyList China** ([easylist/easylistchina](https://github.com/easylist/easylistchina)): same licence as EasyList, see the [licence page](https://easylist.to/pages/licence.html). Pinned to commit `59b2f6605be784ac1bab81dbcce9ae2994ac1f85`, SHA-256 `a9e6bf62413761c101380ccdf4403bc7a77fcdf393915f256cbf9c8dbca7a9d6`.

Rule files you build from these lists are derived from them; if you distribute a build, follow the terms of the upstream licences.
