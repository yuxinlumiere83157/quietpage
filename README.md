# Quietpage

[![CI](https://github.com/yuxinlumiere83157/quietpage/actions/workflows/ci.yml/badge.svg)](https://github.com/yuxinlumiere83157/quietpage/actions/workflows/ci.yml)

English | [简体中文](README.zh-CN.md)

Quietpage is a small Chrome extension (Manifest V3) that blocks ad and tracking requests with static `declarativeNetRequest` rules and hides promoted listings on a few specific sites. It is a personal project in early development (version 0.1.0).

The block rules are compiled at build time by a Rust tool from pinned snapshots of [anti-AD](https://github.com/privacy-protection-tools/anti-AD) and [EasyList](https://easylist.to/). The extension itself has no runtime dependencies and makes no network requests of its own.

## Features

- **Network blocking.** 1,880 static rules:
  - 216 whole-domain rules covering 107,660 domains;
  - 10 rules restricted to resource types, for 35 EasyList hosts (for example `||host^$script,third-party`);
  - 1,652 EasyList host-and-path rules (for example `||host/ads/`);
  - 2 narrowly scoped allow rules for documented false positives (third-party images on two sites).
- **MSN** (`www.msn.com`): removes sponsored tiles from the shortcut bar by cleaning the JSON the page reads, and hides sponsored news-feed cards inside the page's shadow DOM.
- **Trade Me** (`www.trademe.co.nz`): hides "Sponsored" listings in the Marketplace search gallery.
- **Amazon Australia** (`www.amazon.com.au`): hides sponsored product cards, sponsored carousels and Sponsored Brands video modules in desktop search results.
- **Per-site pause.** Click the toolbar icon to pause or resume filtering for the current site. Pausing applies to the exact origin (scheme, host and port), covers the page and its frames, and persists across browser restarts.

Site rules require two independent signals before hiding anything, so ordinary entries that merely mention "Sponsored" are left alone. How each rule was derived is described in [docs/sites](docs/sites/README.md).

## Install

Quietpage is not published in the Chrome Web Store. It is distributed as a ZIP on the [Releases](https://github.com/yuxinlumiere83157/quietpage/releases) page and loaded unpacked:

1. Download `quietpage-X.Y.Z.zip` and `quietpage-X.Y.Z.sha256` from the latest release, and check the download with `shasum -a 256 -c quietpage-X.Y.Z.sha256` (on Windows: `certutil -hashfile quietpage-X.Y.Z.zip SHA256` and compare with the file).
2. Unzip it to a permanent folder.
3. Open `chrome://extensions` (or `edge://extensions`), enable **Developer mode**, click **Load unpacked** and select that folder.

To build from source instead, follow [Build](#build) and use `dist/`, or unzip the package built with `pnpm run package:candidate`.

To update, quit the browser, replace the files in the same folder with the new release (keep the folder so the extension ID and pause settings are kept), start the browser and click **Reload** on the Quietpage card. A restart alone can leave the previous static ruleset active.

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
```

CI runs the unit tests, fixture checks, production build and reproducibility check on Ubuntu, macOS and Windows. Browser tests use Microsoft Edge by default; set `TEST_BROWSER` to another Chromium-based browser if needed. See [docs/testing.md](docs/testing.md) for site replays, long-session tests, the HTTPS pause matrix and performance scripts.

## Documentation

- [Architecture](docs/architecture.md): build pipeline, domain compiler, site rules and pause synchronisation.
- [Testing](docs/testing.md)
- [Releasing](docs/releasing.md): block list refreshes and the release workflow.
- [Site notes](docs/sites/README.md)
- [Changelog](CHANGELOG.md)

## Known limitations

- Coverage is limited to the static block lists and the three sites above. There is no element hiding on other sites and no handling of video ads.
- EasyList path rules do not match URLs with an explicit non-default port, as in DNR and ABP generally.
- Site rules depend on the current page structure of each site and were checked on desktop pages in English (New Zealand region). Changes on those sites can stop a rule from matching; rules are written so that they then hide nothing rather than the wrong thing.
- Hidden MSN feed cards keep their grid slot, so an empty cell can remain.
- Some Amazon AU modules labelled "Sponsored" do not carry both required signals and are not hidden.

## License

The code in this repository is released under the [MIT License](LICENSE).

The block lists are not included in the repository; they are downloaded at build time and keep their own licences:

- **anti-AD** ([privacy-protection-tools/anti-AD](https://github.com/privacy-protection-tools/anti-AD)): MIT License, Copyright (c) 2017-2019 gently. Pinned to commit `3c730d21fb1e88f810c6c481f34300bbd2e06891`, SHA-256 `d8271267916e4729b106341d3b8d328d3e7cb8917528681b4ca986612b9ca878`.
- **EasyList** ([easylist/easylist](https://github.com/easylist/easylist)): GPL-3.0-or-later or CC-BY-SA-3.0-or-later, at your choice. Attribution: "The EasyList authors (https://easylist.to/)", see the [licence page](https://easylist.to/pages/licence.html). Pinned to commit `ac87e309989b4208be82475803f0d5fbb4fd4e98`; the SHA-256 of each of the eight list parts is pinned in [lists.lock.json](lists.lock.json).

Rule files you build from these lists are derived from them; if you distribute a build, follow the terms of the upstream licences.
