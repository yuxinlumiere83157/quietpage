import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { changelogSection, isPrerelease, releaseInfo } from './release-notes.mjs';

const changelog = `# Changelog

## [Unreleased]

### Fixed

- Pending fix.

## [0.2.0] - 2027-01-15

### Changed

- Refreshed lists (1,900 rules).

## [0.1.0] - 2026-12-09

First public version.

[Unreleased]: https://example.test/compare/v0.2.0...HEAD
[0.2.0]: https://example.test/compare/v0.1.0...v0.2.0
[0.1.0]: https://example.test/releases/tag/v0.1.0
`;

describe('release-notes', () => {
  it('extracts one version section without the next section or the link references', () => {
    assert.equal(changelogSection(changelog, '0.2.0'), '### Changed\n\n- Refreshed lists (1,900 rules).');
    assert.equal(changelogSection(changelog, '0.1.0'), 'First public version.');
  });

  it('requires a dated section and a link reference for the version', () => {
    assert.throws(() => changelogSection(changelog, '0.3.0'), /no "## \[0\.3\.0\] - YYYY-MM-DD" section/);
    assert.throws(() => changelogSection(changelog.replace(/^\[0\.2\.0\]: .*\n/m, ''), '0.2.0'), /no link reference/);
    assert.throws(() => changelogSection(changelog.replace('### Changed\n\n- Refreshed lists (1,900 rules).\n', ''), '0.2.0'), /is empty/);
  });

  it('treats 0.x and suffixed versions as pre-releases', () => {
    assert.equal(isPrerelease('0.2.0'), true);
    assert.equal(isPrerelease('1.0.0-rc.1'), true);
    assert.equal(isPrerelease('1.0.0'), false);
    assert.throws(() => isPrerelease('1.0'), /not a semantic version/);
  });

  it('rejects a tag that does not match package.json', () => {
    assert.throws(() => releaseInfo({ changelog, version: '0.2.0', tag: 'v0.2.1' }), /does not match/);
  });

  it('builds notes with the changelog section and the asset list', () => {
    const info = releaseInfo({ changelog, version: '0.2.0', tag: 'v0.2.0', repoUrl: 'https://example.test' });
    assert.equal(info.prerelease, true);
    assert.ok(info.notes.startsWith('### Changed\n\n- Refreshed lists (1,900 rules).\n\n### Assets'));
    assert.ok(info.notes.includes('`quietpage-0.2.0.zip`'));
    assert.ok(info.notes.includes('(see [Install](https://example.test#install))'));
    assert.ok(info.notes.includes('--name quietpage-0.2.0`'));
    assert.ok(info.notes.includes('`quietpage-0.2.0-firefox.zip`'));
    assert.match(info.notes, /not signed by Mozilla, so it installs only in Firefox Developer Edition or Nightly with signature checking turned off .*, or as a temporary add-on/);
    assert.ok(info.notes.includes('`--target firefox --name quietpage-0.2.0-firefox`'));
  });
});
