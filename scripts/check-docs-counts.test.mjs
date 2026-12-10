import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkDocs, cosmeticCountsFromBuild, countsFromBuild, expectedPhrases, pinsFromLock, strictCountsFromBuild, totalRules } from './check-docs-counts.mjs';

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
const otherCounts = { total: 3, wholeDomainHosts: 0, wholeDomainRules: 0, typedRules: 0, typedHosts: 0, pathRules: 3, allowRules: 0 };
/** Two lists: the fixture build (on by default) and a path-only list (off). */
const listsWith = counts => [
  { name: 'One', defaultEnabled: true, counts },
  { name: 'Two', defaultEnabled: false, counts: otherCounts },
];

function docsFor(lists, changelog = `## [0.2.0]\n\n- Refreshed lists (${totalRules(lists)} rules).\n`) {
  const phrases = expectedPhrases(lists, pins);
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
    const lists = listsWith(countsFromBuild(rules, report));
    assert.deepEqual(checkDocs(docsFor(lists), lists, pins), []);
  });

  it('writes one table row per list and the totals, with thousands separators', () => {
    const counts = { total: 1880, wholeDomainRules: 216, wholeDomainHosts: 107660, typedRules: 10, typedHosts: 35, pathRules: 1652, allowRules: 2 };
    const phrases = expectedPhrases(listsWith(counts), pins);
    assert.ok(phrases['README.md'].includes('| One | on | 1,880 | 107,660 | 10 | 1,652 | 2 |'));
    assert.ok(phrases['README.md'].includes('| Two | off | 3 | 0 | 0 | 3 | 0 |'));
    assert.ok(phrases['README.md'].includes('1,883 static rules in 2 lists'));
    assert.ok(phrases['README.md'].includes('1,880 of them in the lists that are on by default'));
    assert.ok(phrases['README.zh-CN.md'].includes('| One | 开启 | 1,880 | 107,660 | 10 | 1,652 | 2 |'));
    assert.ok(phrases['README.zh-CN.md'].includes('2 个列表共 1,883 条静态规则'));
    assert.ok(phrases['README.zh-CN.md'].includes('默认开启的列表共 1,880 条'));
  });

  it('leaves out the on-by-default subtotal when every list is on by default', () => {
    const lists = listsWith(countsFromBuild(rules, report)).map(list => ({ ...list, defaultEnabled: true }));
    const phrases = expectedPhrases(lists, pins);
    assert.ok(phrases['README.md'].includes('| Two | on | 3 | 0 | 0 | 3 | 0 |'));
    assert.ok(!phrases['README.md'].some(p => p.includes('on by default')));
    assert.ok(!phrases['README.zh-CN.md'].some(p => p.includes('默认开启的列表共')));
  });

  it('reports every stale README phrase after a list refresh', () => {
    const lists = listsWith(countsFromBuild(rules, report));
    const stale = docsFor(listsWith({ ...lists[0].counts, total: 4, pathRules: 0 }));
    const problems = checkDocs(stale, lists, pins);
    assert.ok(problems.some(p => p.startsWith('README.md: expected "8 static rules in 2 lists"')));
    assert.ok(problems.some(p => p.startsWith('README.zh-CN.md: expected "| One | 开启 | 5 | 4 | 1 | 1 | 1 |"')));
    assert.ok(problems.some(p => p === 'CHANGELOG.md: newest rule count is 7, build has 8'));
  });

  it('uses the first rule count in the changelog as the newest one', () => {
    const lists = listsWith(countsFromBuild(rules, report));
    const changelog = '## [Unreleased]\n\n### Changed\n\n- Other change.\n\n## [0.1.0]\n\n- Ruleset (8 rules).\n\n## [0.0.1]\n\n- Ruleset (3 rules).\n';
    assert.deepEqual(checkDocs(docsFor(lists, changelog), lists, pins), []);
    const missingEntry = changelog.replace('(8 rules)', '(5 rules)');
    assert.deepEqual(checkDocs(docsFor(lists, missingEntry), lists, pins), ['CHANGELOG.md: newest rule count is 5, build has 8']);
  });

  it('requires the pinned list versions in both READMEs', () => {
    const lists = listsWith(countsFromBuild(rules, report));
    const moved = structuredClone(lock);
    moved.lists[1].commit = 'd'.repeat(40);
    const problems = checkDocs(docsFor(lists), lists, pinsFromLock(moved, '0.2.0'));
    assert.equal(problems.length, 2);
    assert.ok(problems.every(p => p.includes('d'.repeat(40))));
  });

  it('quotes the commit of every list and the hash of single-file lists', () => {
    assert.deepEqual(pins.phrases, ['a'.repeat(40), 'b'.repeat(64), 'c'.repeat(40)]);
  });

  it('quotes a commit shared by lists from the same repository once', () => {
    const shared = structuredClone(lock);
    shared.lists[1].commit = shared.lists[0].commit;
    assert.deepEqual(pinsFromLock(shared, '0.2.0').phrases, ['a'.repeat(40), 'b'.repeat(64)]);
  });

  it('requires the package version in both READMEs', () => {
    const lists = listsWith(countsFromBuild(rules, report));
    const problems = checkDocs(docsFor(lists), lists, pinsFromLock(lock, '0.2.1'));
    assert.deepEqual(problems, ['README.md: expected "(version 0.2.1)"', 'README.zh-CN.md: expected "（0.2.1）"']);
  });
  describe('element hiding', () => {
    const data = {
      generic: { ids: { a: ['#a'] }, classes: { b: ['.b', 'div > .b'] }, other: ['[x]'] },
      sites: { 'one.test': { hide: ['.p', '.q'] }, 'two.test': { allow: ['.b'] } },
      genericHide: [],
      elemHide: [],
    };
    const cosmeticReport = { ...report, cosmetic: { output: { genericSelectors: 4, siteSelectors: 2, sites: 2 } } };

    it('counts selectors and sites and checks them against the report', () => {
      assert.deepEqual(cosmeticCountsFromBuild(data, cosmeticReport), { genericSelectors: 4, siteSelectors: 2, sites: 2 });
      assert.equal(cosmeticCountsFromBuild(null, report), null, 'no element hiding');
      assert.throws(() => cosmeticCountsFromBuild(data, report), /does not match/);
      assert.throws(() => cosmeticCountsFromBuild(null, cosmeticReport), /data missing/);
    });

    it('adds a table row per list with element hiding rules', () => {
      const lists = listsWith(countsFromBuild(rules, report));
      lists[0].cosmetic = { genericSelectors: 13632, siteSelectors: 16660, sites: 8236 };
      const phrases = expectedPhrases(lists, pins);
      for (const file of ['README.md', 'README.zh-CN.md']) {
        assert.ok(phrases[file].includes('| One | 13,632 | 16,660 | 8,236 |'), file);
        assert.equal(phrases[file].filter(phrase => phrase.startsWith('| Two |')).length, 1, 'no element hiding row for Two');
      }
    });
  });

  describe('strict blocking', () => {
    const strictReport = { strict: { output: { hosts: 2, excluded: 1 } } };
    const data = { hosts: ['a.test', 'b.test'], excluded: ['ok.a.test'] };

    it('counts hosts and checks them against the report', () => {
      assert.deepEqual(strictCountsFromBuild(data, strictReport), { hosts: 2 });
      assert.equal(strictCountsFromBuild(null, report), null);
      assert.equal(strictCountsFromBuild(null, { strict: { output: { hosts: 0, excluded: 0 } } }), null);
      assert.throws(() => strictCountsFromBuild(null, strictReport), /data missing/);
      assert.throws(() => strictCountsFromBuild({ ...data, excluded: [] }, strictReport), /does not match/);
    });

    it('leaves lists without a ruleset out of the rule counts and adds a strict blocking row per list', () => {
      const lists = [
        ...listsWith(countsFromBuild(rules, report)),
        { name: 'Hosts', defaultEnabled: true, counts: null, cosmetic: null, strict: { hosts: 2481 } },
      ];
      lists[0].strict = { hosts: 543 };
      assert.equal(totalRules(lists), 8);
      const phrases = expectedPhrases(lists, pins);
      assert.ok(phrases['README.md'].includes('8 static rules in 2 lists'));
      assert.ok(phrases['README.zh-CN.md'].includes('2 个列表共 8 条静态规则'));
      for (const [file, on] of [['README.md', 'on'], ['README.zh-CN.md', '开启']]) {
        assert.ok(phrases[file].includes(`| One | ${on} | 543 |`), file);
        assert.ok(phrases[file].includes(`| Hosts | ${on} | 2,481 |`), file);
        assert.equal(phrases[file].filter(phrase => phrase.startsWith('| Hosts |')).length, 1, 'no block list row for Hosts');
      }
      assert.deepEqual(checkDocs(docsFor(lists), lists, pins), []);
    });
  });
});
