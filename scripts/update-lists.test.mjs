import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  bumpPatch,
  changelogDate,
  changelogEntry,
  formatLimitCheck,
  formatSummary,
  ruleCountChanges,
  latestCommit,
  planUpdate,
  replacePhrases,
  scopedExceptionStatus,
  updateChangelog,
} from './update-lists.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');
const commit = c => c.repeat(40);
const lock = {
  lists: [
    { id: 'one', name: 'One', repository: 'o/one', license: 'MIT', commit: commit('a'), output: 'one.txt', files: [{ path: 'one.txt', sha256: sha('one v1') }] },
    { id: 'two', name: 'Two', repository: 'o/two', license: 'MIT', source: 'https://two.test/', commit: commit('b'), output: 'two.txt', files: [{ path: 'x.txt', sha256: sha('x v1') }, { path: 'y.txt', sha256: sha('y v1') }] },
  ],
};

function upstream(commits, files) {
  return {
    resolveCommit: async repository => commits[repository],
    fetchBytes: async url => {
      if (!(url in files)) throw new Error(`unexpected ${url}`);
      return Buffer.from(files[url]);
    },
  };
}

describe('update-lists', () => {
  it('reads the HEAD commit from git ls-remote', () => {
    const run = (cmd, args) => {
      assert.deepEqual([cmd, ...args], ['git', 'ls-remote', 'https://github.com/o/one.git', 'HEAD']);
      return `${commit('c')}\tHEAD\n`;
    };
    assert.equal(latestCommit('o/one', undefined, run), commit('c'));
    assert.throws(() => latestCommit('o/one', undefined, () => ''), /cannot resolve HEAD/);
    const branchRun = (cmd, args) => {
      assert.deepEqual(args.slice(-1), ['refs/heads/gh-pages']);
      return `${commit('d')}\trefs/heads/gh-pages\n`;
    };
    assert.equal(latestCommit('o/one', 'gh-pages', branchRun), commit('d'));
  });

  it('follows the pinned branch', async () => {
    const raw = (repo, c, path) => `https://raw.githubusercontent.com/${repo}/${c}/${path}`;
    const snapshotLock = {
      lists: [
        { ...lock.lists[0], id: 'main', repository: 'o/hosts', commit: commit('a') },
        { id: 'pages', name: 'Pages', repository: 'o/hosts', license: 'CC0-1.0', branch: 'gh-pages', commit: commit('b'),
          strict: true, output: 'pages.txt', files: [{ path: 'hosts.txt', sha256: sha('hosts v1') }] },
      ],
    };
    const resolved = [];
    const result = await planUpdate(snapshotLock, {
      resolveCommit: async (repository, branch) => {
        resolved.push([repository, branch]);
        return branch === 'gh-pages' ? commit('d') : commit('a');
      },
      fetchBytes: async url => {
        assert.equal(url, raw('o/hosts', commit('d'), 'hosts.txt'));
        return Buffer.from('hosts v2');
      },
    });
    assert.deepEqual(resolved, [['o/hosts', undefined], ['o/hosts', 'gh-pages']], 'one lookup per repository and branch');
    assert.deepEqual(result.changed, ['pages']);
    assert.equal(result.lock.lists[0].commit, commit('a'));
    assert.equal(result.lock.lists[1].commit, commit('d'));
  });

  it('pins a newer commit only when a file changed', async () => {
    const raw = (repo, c, path) => `https://raw.githubusercontent.com/${repo}/${c}/${path}`;
    const files = {
      [raw('o/one', commit('c'), 'one.txt')]: 'one v1',
      [raw('o/two', commit('d'), 'x.txt')]: 'x v1',
      [raw('o/two', commit('d'), 'y.txt')]: 'y v2',
    };
    const { lock: next, changed } = await planUpdate(lock, upstream({ 'o/one': commit('c'), 'o/two': commit('d') }, files));
    assert.deepEqual(changed, ['two']);
    assert.equal(next.lists[0].commit, commit('a'), 'unchanged file keeps the old commit');
    assert.equal(next.lists[1].commit, commit('d'));
    assert.deepEqual(next.lists[1].files.map(f => f.sha256), [sha('x v1'), sha('y v2')]);
    assert.equal(lock.lists[1].commit, commit('b'), 'input lock is not modified');
  });

  it('moves lists from the same repository together', async () => {
    const raw = (repo, c, path) => `https://raw.githubusercontent.com/${repo}/${c}/${path}`;
    const shared = {
      lists: [
        { ...lock.lists[0], id: 'three', repository: 'o/shared', commit: commit('e') },
        { ...lock.lists[1], id: 'four', repository: 'o/shared', commit: commit('e') },
      ],
    };
    const files = {
      [raw('o/shared', commit('f'), 'one.txt')]: 'one v1',
      [raw('o/shared', commit('f'), 'x.txt')]: 'x v1',
      [raw('o/shared', commit('f'), 'y.txt')]: 'y v2',
    };
    const { lock: next, changed } = await planUpdate(shared, upstream({ 'o/shared': commit('f') }, files));
    assert.deepEqual(changed, ['four']);
    assert.deepEqual(next.lists.map(list => list.commit), [commit('f'), commit('f')], 'unchanged list follows its repository');
    assert.deepEqual(next.lists[0].files, shared.lists[0].files);

    const unchanged = { ...files, [raw('o/shared', commit('f'), 'y.txt')]: 'y v1' };
    const same = await planUpdate(shared, upstream({ 'o/shared': commit('f') }, unchanged));
    assert.deepEqual(same.changed, []);
    assert.deepEqual(same.lock, shared);
  });

  it('reports no change when upstream HEAD is the pinned commit', async () => {
    const { changed } = await planUpdate(lock, upstream({ 'o/one': commit('a'), 'o/two': commit('b') }, {}));
    assert.deepEqual(changed, []);
  });

  it('dates the changelog in Pacific/Auckland, whatever the time zone of the runner', () => {
    // Evening in UTC is already the next morning in New Zealand (UTC+13 in December).
    assert.equal(changelogDate(new Date('2026-12-09T17:55:00Z')), '2026-12-10');
    assert.equal(changelogDate(new Date('2026-12-09T10:59:59Z')), '2026-12-09');
    assert.equal(changelogDate(new Date('2026-12-09T11:00:00Z')), '2026-12-10');
    // UTC+12 in July.
    assert.equal(changelogDate(new Date('2026-07-01T11:59:59Z')), '2026-07-01');
    assert.equal(changelogDate(new Date('2026-07-01T12:00:00Z')), '2026-07-02');
  });

  it('bumps the patch version', () => {
    assert.equal(bumpPatch('0.1.9'), '0.1.10');
    assert.throws(() => bumpPatch('1.0.0-rc.1'), /expected X.Y.Z/);
  });

  it('replaces README phrases and fails when the README was already stale', () => {
    assert.equal(replacePhrases('1,880 static rules, (version 0.1.0)', ['1,880 static rules', '(version 0.1.0)'], ['1,900 static rules', '(version 0.1.1)'], 'README.md'),
      '1,900 static rules, (version 0.1.1)');
    assert.throws(() => replacePhrases('1,870 static rules', ['1,880 static rules'], ['1,900 static rules'], 'README.md'), /README.md: expected "1,880 static rules"/);
  });

  it('moves unreleased entries into a dated section with the refresh entry', () => {
    const changelog = [
      '# Changelog', '', '## [Unreleased]', '', '### Fixed', '', '- A fix.', '', '## [0.1.0] - 2026-12-09', '', 'First.', '',
      '[Unreleased]: https://r.test/compare/v0.1.0...HEAD', '[0.1.0]: https://r.test/releases/tag/v0.1.0', '',
    ].join('\n');
    const out = updateChangelog(changelog, { version: '0.1.1', previous: '0.1.0', date: '2026-12-14', entry: 'Updated (1,900 rules).', repoUrl: 'https://r.test' });
    assert.equal(out, [
      '# Changelog', '', '## [Unreleased]', '', '## [0.1.1] - 2026-12-14', '', '### Changed', '', '- Updated (1,900 rules).', '', '### Fixed', '', '- A fix.', '',
      '## [0.1.0] - 2026-12-09', '', 'First.', '',
      '[Unreleased]: https://r.test/compare/v0.1.1...HEAD', '[0.1.1]: https://r.test/compare/v0.1.0...v0.1.1', '[0.1.0]: https://r.test/releases/tag/v0.1.0', '',
    ].join('\n'));
  });

  it('adds the refresh entry first under an existing Changed heading', () => {
    const changelog = '## [Unreleased]\n\n### Changed\n\n- Other.\n\n## [0.1.0] - 2026-12-09\n\nFirst.\n\n[Unreleased]: x\n';
    const out = updateChangelog(changelog, { version: '0.1.1', previous: '0.1.0', date: '2026-12-14', entry: 'Updated (5 rules).', repoUrl: 'https://r.test' });
    assert.match(out, /## \[0\.1\.1\] - 2026-12-14\n\n### Changed\n\n- Updated \(5 rules\)\.\n- Other\.\n\n## \[0\.1\.0\]/);
  });

  it('names only the changed lists in the changelog entry', () => {
    assert.equal(changelogEntry(lock, ['two'], 1900), 'Updated the block lists: Two to `bbbbbbb` (1,900 rules).');
  });

  it('checks that the scoped allow rules still override a block rule', () => {
    const rules = [
      { id: 1, action: { type: 'block' }, condition: { requestDomains: ['cdn.test'] } },
      { id: 2, action: { type: 'block' }, condition: { urlFilter: '||gone.test/ads/' } },
      { id: 3, action: { type: 'allow' }, condition: { initiatorDomains: ['site.test'], requestDomains: ['img.cdn.test'] } },
    ];
    const lists = [{ name: 'Other', rules: [rules[1]] }, { name: 'One', rules }];
    assert.deepEqual(scopedExceptionStatus(lists, [
      { initiatorDomain: 'site.test', requestDomain: 'img.cdn.test' },
      { initiatorDomain: 'other.test', requestDomain: 'gone.test' },
    ]), [
      { initiatorDomain: 'site.test', requestDomain: 'img.cdn.test', list: 'One', allowRuleId: 3, blockRuleId: 1 },
      { initiatorDomain: 'other.test', requestDomain: 'gone.test', list: null, allowRuleId: null, blockRuleId: null },
    ]);
  });

  it('summarises counts, sources and allow rules', () => {
    const counts = { total: 10, wholeDomainRules: 5, wholeDomainHosts: 1000, typedRules: 1, typedHosts: 2, pathRules: 3, allowRules: 1 };
    const summary = formatSummary({
      oldLock: lock,
      newLock: { lists: [lock.lists[0], { ...lock.lists[1], commit: commit('d') }] },
      changed: ['two'],
      before: { lists: [
        { id: 'one', name: 'One', counts, report: { sources: [{ name: 'one.txt', kept: 10, skippedTotal: 0 }] } },
        { id: 'two', name: 'Two', counts, report: { sources: [{ name: 'two.txt', kept: 90, skippedTotal: 5 }] } },
      ] },
      after: { lists: [
        { id: 'one', name: 'One', counts, report: { sources: [{ name: 'one.txt', kept: 10, skippedTotal: 0 }] } },
        { id: 'two', name: 'Two', counts: { ...counts, total: 12, wholeDomainHosts: 1100 }, report: { sources: [{ name: 'two.txt', kept: 95, skippedTotal: 4 }] },
          cosmetic: { genericSelectors: 120, siteSelectors: 30, sites: 9 } },
      ] },
      exceptions: [
        { initiatorDomain: 'site.test', requestDomain: 'img.cdn.test', list: 'Two', allowRuleId: 3, blockRuleId: 1 },
        { initiatorDomain: 'site.test', requestDomain: 'gone.test', list: null, allowRuleId: null, blockRuleId: null },
      ],
      oldVersion: '0.1.0',
      newVersion: '0.1.1',
    });
    assert.match(summary, /\| Two \(o\/two\) \| `bbbbbbb` \| `ddddddd` \| yes \|/);
    assert.match(summary, /\| One \| 10 \| 1,000 \| 1 \| 3 \| 1 \|/);
    assert.match(summary, /\| Two \| 10 → 12 \(\+2\) \| 1,000 → 1,100 \(\+100\) \| 1 \| 3 \| 1 \|/);
    assert.match(summary, /\| All lists \| 20 → 22 \(\+2\) \|/);
    assert.match(summary, /\| two\.txt \| 90 \| 95 \| 5 \| 4 \|/);
    assert.match(summary, /### Element hiding\n\n\| List \| Generic selectors \| Site selectors \| Sites \|\n\|---\|---\|---\|---\|\n\| Two \| 0 → 120 \(\+120\) \| 0 → 30 \(\+30\) \| 0 → 9 \(\+9\) \|\n\n/);
    assert.match(summary, /`img\.cdn\.test` on `site\.test`: still needed: Two blocks it with rule 1 and allows it with rule 3\./);
    assert.match(summary, /`gone\.test` on `site\.test`: no list blocks it any more/);
    assert.match(summary, /Version: 0\.1\.0 → 0\.1\.1\./);
  });

  it('summarises lists used for strict blocking only', () => {
    const counts = { total: 10, wholeDomainRules: 5, wholeDomainHosts: 1000, typedRules: 1, typedHosts: 2, pathRules: 3, allowRules: 0 };
    const hostsLock = { lists: [lock.lists[0], { id: 'hosts', name: 'Hosts', repository: 'o/hosts', branch: 'gh-pages', commit: commit('e'), strict: true, files: [] }] };
    const strictReport = hosts => ({ strict: { sources: [{ name: 'hosts.txt', acceptedLines: hosts, skippedTotal: 0 }], output: { hosts } } });
    const one = { id: 'one', name: 'One', counts, rules: [], report: { sources: [{ name: 'one.txt', kept: 10, skippedTotal: 0 }] }, strict: { hosts: 5 } };
    const summary = formatSummary({
      oldLock: hostsLock,
      newLock: { lists: [hostsLock.lists[0], { ...hostsLock.lists[1], commit: commit('f') }] },
      changed: ['hosts'],
      before: { lists: [one, { id: 'hosts', name: 'Hosts', counts: null, rules: null, report: strictReport(100), strict: { hosts: 100 } }] },
      after: { lists: [one, { id: 'hosts', name: 'Hosts', counts: null, rules: null, report: strictReport(120), strict: { hosts: 120 } }] },
      exceptions: [],
      oldVersion: '0.1.0',
      newVersion: '0.1.1',
    });
    assert.match(summary, /\| All lists \| 10 \|/);
    assert.doesNotMatch(summary, /\| Hosts \| 10 \|/);
    assert.match(summary, /### Strict blocking\n\n\| List \| Hosts \|\n\|---\|---\|\n\| One \| 5 \|\n\| Hosts \| 100 → 120 \(\+20\) \|\n/);
    assert.match(summary, /\| hosts\.txt \| 100 \| 120 \| 0 \| 0 \|/);
    assert.deepEqual(scopedExceptionStatus([{ name: 'Hosts', rules: null }], [{ initiatorDomain: 'a.test', requestDomain: 'b.test' }])[0].list, null);
  });

  it('checks each count of each list against the automatic merge limit', () => {
    const list = (id, total, generic, site, hosts) => ({
      id, name: id.toUpperCase(),
      counts: total === null ? null : { total },
      cosmetic: generic === null ? null : { genericSelectors: generic, siteSelectors: site, sites: 1 },
      strict: hosts === null ? null : { hosts },
    });
    const before = { lists: [list('a', 1000, 100, 100, null), list('b', null, null, null, 2000), list('c', 50, null, null, 0)] };
    const within = { lists: [list('a', 1100, 90, 90, null), list('b', null, null, null, 1801), list('c', 50, null, null, 0)] };
    const changes = ruleCountChanges(before, within);
    assert.deepEqual(changes.map(c => [c.list, c.kind, c.before, c.after, c.within]), [
      ['A', 'block rules', 1000, 1100, true],
      ['A', 'element hiding selectors', 200, 180, true],
      ['B', 'strict blocking hosts', 2000, 1801, true],
      ['C', 'block rules', 50, 50, true],
    ]);
    assert.match(formatLimitCheck(changes), /^### Automatic merge\n\nEvery count changed by at most 10%\.\n$/);

    const outside = { lists: [list('a', 1101, 100, 100, null), list('b', null, null, null, 1799), list('c', 50, null, null, 3)] };
    const bad = ruleCountChanges(before, outside).filter(c => !c.within);
    assert.deepEqual(bad.map(c => [c.list, c.kind]), [['A', 'block rules'], ['B', 'strict blocking hosts'], ['C', 'strict blocking hosts']]);
    const text = formatLimitCheck(ruleCountChanges(before, outside));
    assert.match(text, /- A, block rules: 1,000 → 1,101 \(\+10\.1%\)/);
    assert.match(text, /- B, strict blocking hosts: 2,000 → 1,799 \(-10\.1%\)/);
    assert.match(text, /- C, strict blocking hosts: 0 → 3 \(new\)/);

    // A list that disappears or appears is outside the limit.
    assert.equal(ruleCountChanges({ lists: [list('a', 10, null, null, null)] }, { lists: [] })[0].within, false);
    assert.equal(ruleCountChanges({ lists: [] }, { lists: [list('a', 10, null, null, null)] })[0].within, false);
  });
});
