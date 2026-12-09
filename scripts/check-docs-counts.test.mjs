import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkDocs, countsFromBuild, expectedPhrases, pinsFromLock } from './check-docs-counts.mjs';

const block = condition => ({ action: { type: 'block' }, condition });
const rules = [
  block({ requestDomains: ['a.test', 'b.test', 'c.test'] }),
  block({ requestDomains: ['d.test'] }),
  block({ requestDomains: ['e.test', 'f.test'], resourceTypes: ['script'] }),
  block({ urlFilter: '||g.test/ads/' }),
  { action: { type: 'allow' }, condition: { requestDomains: ['h.test'], resourceTypes: ['image'] } },
];
const report = { output: { rules: 5, typed: { rules: 1, kept: 2 }, path: { rules: 1 } } };
const lock = {
  lists: [
    { id: 'one', commit: 'a'.repeat(40), files: [{ path: 'one.txt', sha256: 'b'.repeat(64) }] },
    { id: 'two', commit: 'c'.repeat(40), files: [{ path: 'x.txt', sha256: 'e'.repeat(64) }, { path: 'y.txt', sha256: 'f'.repeat(64) }] },
  ],
};
const pins = pinsFromLock(lock, '0.2.0');

function docsFor(counts, changelog = `## [0.2.0]\n\n- Refreshed lists (${counts.total} rules).\n`) {
  const phrases = expectedPhrases(counts, pins);
  return {
    'README.md': phrases['README.md'].join('\n'),
    'README.zh-CN.md': phrases['README.zh-CN.md'].join('\n'),
    'CHANGELOG.md': changelog,
  };
}

describe('check-docs-counts', () => {
  it('derives whole-domain, typed, path and allow counts from the build', () => {
    assert.deepEqual(countsFromBuild(rules, report), {
      total: 5,
      wholeDomainRules: 2,
      wholeDomainHosts: 4,
      typedRules: 1,
      typedHosts: 2,
      pathRules: 1,
      allowRules: 1,
    });
  });

  it('rejects a compile report from a different build', () => {
    assert.throws(() => countsFromBuild(rules, { output: { ...report.output, rules: 6 } }), /does not match/);
  });

  it('passes when both READMEs and the newest changelog count match', () => {
    const counts = countsFromBuild(rules, report);
    assert.deepEqual(checkDocs(docsFor(counts), counts, pins), []);
  });

  it('formats large numbers with thousands separators', () => {
    const counts = { total: 1880, wholeDomainRules: 216, wholeDomainHosts: 107660, typedRules: 10, typedHosts: 35, pathRules: 1652, allowRules: 2 };
    assert.ok(expectedPhrases(counts, pins)['README.md'].includes('216 whole-domain rules covering 107,660 domains'));
    assert.ok(expectedPhrases(counts, pins)['README.zh-CN.md'].includes('共 1,880 条静态规则'));
  });

  it('reports every stale README phrase after a list refresh', () => {
    const counts = countsFromBuild(rules, report);
    const stale = docsFor({ ...counts, total: 4, pathRules: 0 });
    const problems = checkDocs(stale, counts, pins);
    assert.ok(problems.some(p => p.startsWith('README.md: expected "5 static rules"')));
    assert.ok(problems.some(p => p.startsWith('README.zh-CN.md: expected "1 条 EasyList 主机加路径规则"')));
    assert.ok(problems.some(p => p === 'CHANGELOG.md: newest rule count is 4, build has 5'));
  });

  it('uses the first rule count in the changelog as the newest one', () => {
    const counts = countsFromBuild(rules, report);
    const changelog = '## [Unreleased]\n\n### Changed\n\n- Other change.\n\n## [0.1.0]\n\n- Ruleset (5 rules).\n\n## [0.0.1]\n\n- Ruleset (3 rules).\n';
    assert.deepEqual(checkDocs(docsFor(counts, changelog), counts, pins), []);
    const missingEntry = changelog.replace('(5 rules)', '(4 rules)');
    assert.deepEqual(checkDocs(docsFor(counts, missingEntry), counts, pins), ['CHANGELOG.md: newest rule count is 4, build has 5']);
  });

  it('requires the pinned list versions in both READMEs', () => {
    const counts = countsFromBuild(rules, report);
    const moved = structuredClone(lock);
    moved.lists[1].commit = 'd'.repeat(40);
    const problems = checkDocs(docsFor(counts), counts, pinsFromLock(moved, '0.2.0'));
    assert.equal(problems.length, 2);
    assert.ok(problems.every(p => p.includes('d'.repeat(40))));
  });

  it('quotes the commit of every list and the hash of single-file lists', () => {
    assert.deepEqual(pins.phrases, ['a'.repeat(40), 'b'.repeat(64), 'c'.repeat(40)]);
  });

  it('requires the package version in both READMEs', () => {
    const counts = countsFromBuild(rules, report);
    const problems = checkDocs(docsFor(counts), counts, pinsFromLock(lock, '0.2.1'));
    assert.deepEqual(problems, ['README.md: expected "(version 0.2.1)"', 'README.zh-CN.md: expected "（0.2.1）"']);
  });
});
