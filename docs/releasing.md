# Releasing

## Refreshing the block lists

The anti-AD and EasyList snapshots are pinned by commit and SHA-256 in `scripts/restore-domains.mjs`. A pull request that moves them to newer snapshots must, in the same change:

1. Update the pins (`ANTI_AD`, `EASYLIST_COMMIT`, `EASYLIST_PARTS`), then run `node scripts/restore-domains.mjs` and `pnpm run build`.
2. Update the rule counts, domain counts and pinned commits in both `README.md` and `README.zh-CN.md`.
3. Add an entry under `[Unreleased]` in `CHANGELOG.md` that names the new snapshots and the new total, for example "Updated the anti-AD and EasyList snapshots (1,912 rules)."

CI runs on every pull request and on `main`. After the build it runs `node scripts/check-docs-counts.mjs`, which fails if either README or the newest rule count in the changelog does not match the built ruleset.

To ship a refresh as a release, make the version bump described below in the same pull request. Merging it then publishes the release without a manual tag.

## Making a release

1. In a pull request, set `version` in `package.json` (the manifest version is taken from it).
2. In `CHANGELOG.md`, rename `[Unreleased]` to `[X.Y.Z] - YYYY-MM-DD`, add a new empty `[Unreleased]` section, and update the links at the bottom:

   ```
   [Unreleased]: https://github.com/yuxinlumiere83157/quietpage/compare/vX.Y.Z...HEAD
   [X.Y.Z]: https://github.com/yuxinlumiere83157/quietpage/compare/vPREVIOUS...vX.Y.Z
   ```

3. Merge the pull request once CI passes.

When a push to `main` changes `package.json` and the version has no `vX.Y.Z` tag yet, the release workflow (`.github/workflows/release.yml`):

- checks that the changelog has a dated section and a link for the version (`scripts/release-notes.mjs`);
- runs the unit tests, the production build and the documentation count check;
- packages the extension with `scripts/package-candidate.mjs`;
- creates the annotated tag `vX.Y.Z` on the merge commit;
- publishes a GitHub release with `quietpage-X.Y.Z.zip`, `.sha256` and `.metadata.json`, using the changelog section as the release notes.

If any check fails, no tag is created. Fix the problem and re-run the workflow, or push a follow-up change to `package.json`. Pushing a `vX.Y.Z` tag by hand also works: the workflow then checks that the tag matches `package.json` and publishes that tag. A `package.json` change that keeps an already tagged version does not start a release.

Versions below 1.0.0 and versions with a pre-release suffix (for example `1.0.0-rc.1`) are published as pre-releases. Running the workflow manually from the Actions tab does everything except tagging and publishing and shows the checksums in the job summary.

The packages are reproducible, so anyone can check a release asset by building the tag and comparing the ZIP bytes.
