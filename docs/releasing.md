# Releasing

## Refreshing the block lists

To add a list, add an entry to `lists.lock.json` (ID, name, repository, licence, commit, output file, files with SHA-256, and `defaultEnabled`; optionally `branch` to follow a branch other than the default one, and `strict` for a host list used for strict blocking only) after checking that its licence allows distributing rules derived from it, run `node scripts/restore-domains.mjs`, and add the list's row and licence to both READMEs.

`lists.lock.json` pins every upstream list to a commit, with the SHA-256 of each file taken from it and the list's licence. `scripts/restore-domains.mjs` downloads exactly these files and fails on any hash mismatch. The Malicious Hosts Blocklist is published on a `gh-pages` branch that is replaced by a single new commit on every update; GitHub still serves files at the replaced commits, which the build relies on, and the list refresh moves the pin to the current one.

`node scripts/update-lists.mjs` refreshes the pins. For each list it resolves the upstream `HEAD` commit (or the head of the list's `branch`), downloads the pinned files at that commit and compares their hashes; a list whose files did not change keeps its old commit. If anything changed, it:

1. builds the old and the new pins and compares the compile reports of each list;
2. writes the new pins to `lists.lock.json`;
3. updates the counts, pinned commits and version in `README.md` and `README.zh-CN.md`;
4. bumps the patch version in `package.json` and moves `[Unreleased]` into a `CHANGELOG.md` section dated today in Pacific/Auckland, with an entry such as "Updated the block lists: anti-AD to `593d3d7`, EasyList to `93725cf` (N rules)." N is the total rule count of all lists.

It prints a summary of the changes: rule and domain counts per list, kept and skipped entries per source, and whether the two scoped image allow rules still override a block rule in some list (the compiler drops an allow rule from a list that no longer blocks its host). `--summary-file <path>` also writes the summary as Markdown.

The **Refresh block lists** workflow (`.github/workflows/refresh-lists.yml`) runs this every Monday and can be started from the Actions tab. The Malicious Hosts Blocklist changes about twice a day, so nearly every weekly run finds a change. When the lists changed, it runs the unit tests, the production build with the documentation count check, and the reproducibility check, and opens a pull request from `chore/refresh-lists` with the summary and the result of each check. A later run replaces the branch and updates the open pull request. CI on pull requests opened with the workflow token waits for a maintainer's approval in the Actions tab; it does not need to be approved, because the checks that ran in the refresh workflow (linked in the pull request) are the ones the merge relies on. When the workflow merges the pull request itself, that waiting CI run ends as a failure without having started a job, so the workflow removes it.

The workflow merges the pull request itself, and the release is published, when all of these hold:

- every check in the refresh workflow passed;
- for every list, each of these counts changed by at most 10% of its previous value: block rules, element hiding selectors (generic and site-specific), and strict blocking hosts. A count that was zero and is not any more, or a list that was added or removed, is outside the limit;
- `main` has not changed since the run started, so the merged commit is the one that was checked.

The summary in the pull request ends with an "Automatic merge" section that names every count outside the limit. The merge is a merge commit, `Merge branch 'chore/refresh-lists'`. A merge made with the workflow token does not start other workflows, so the refresh workflow then starts the release workflow on `main` with `publish` on, which tags and publishes the new patch version as described below.

Otherwise the pull request stays open for a maintainer: review the summary and merge it by hand (which publishes the release), or close it. When a check failed, the refresh run is marked as failed. If `main` moved during the run, the next run prepares the refresh again from the new `main`.

The repository setting "Allow GitHub Actions to create and approve pull requests" (Settings → Actions → General) must be enabled for the workflow to open the pull request.

CI runs on every pull request and on `main`. After the build it runs `node scripts/check-docs-counts.mjs`, which fails if the block list table in either README or the newest rule count in the changelog does not match the built rulesets, or if the READMEs do not quote the pinned commits and the package version.

## Making a release

1. In a pull request, set `version` in `package.json` (the manifest version is taken from it).
2. In `CHANGELOG.md`, rename `[Unreleased]` to `[X.Y.Z] - YYYY-MM-DD`, add a new empty `[Unreleased]` section, and update the links at the bottom:

   ```
   [Unreleased]: https://github.com/yuxinlumiere83157/quietpage/compare/vX.Y.Z...HEAD
   [X.Y.Z]: https://github.com/yuxinlumiere83157/quietpage/compare/vPREVIOUS...vX.Y.Z
   ```

3. Merge the pull request once CI passes.

When a push to `main` changes `package.json` and the version has no `vX.Y.Z` tag yet (or the workflow is started on `main` with **publish** on), the release workflow (`.github/workflows/release.yml`):

- checks that the changelog has a dated section and a link for the version (`scripts/release-notes.mjs`);
- runs the unit tests, the production build and the documentation count check;
- packages the extension with `scripts/package-candidate.mjs`;
- creates the annotated tag `vX.Y.Z` on the merge commit;
- publishes a GitHub release with `quietpage-X.Y.Z.zip` for Chrome and `quietpage-X.Y.Z-firefox.zip` for Firefox, each with its `.sha256` and `.metadata.json`, using the changelog section as the release notes.

If any check fails, no tag is created. Fix the problem and re-run the workflow, or push a follow-up change to `package.json`. Pushing a `vX.Y.Z` tag by hand also works: the workflow then checks that the tag matches `package.json` and publishes that tag. A `package.json` change that keeps an already tagged version does not start a release.

Versions below 1.0.0 and versions with a pre-release suffix (for example `1.0.0-rc.1`) are published as pre-releases. Running the workflow manually from the Actions tab does everything except tagging and publishing and shows the checksums in the job summary. Running it manually on `main` with **publish** on releases the version in `package.json` as a push to `main` would (the list refresh workflow uses this); it does nothing if that version is already tagged, and it is refused on other branches.

The packages are reproducible, so anyone can check a release asset by building the tag and comparing the ZIP bytes.
