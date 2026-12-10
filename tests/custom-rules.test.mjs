import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it, before, after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  CUSTOM_ALLOW_PRIORITY,
  CUSTOM_BLOCK_PRIORITY,
  DEFAULT_BLOCK_TYPES,
  MAX_CUSTOM_HIDING_RULES,
  compileCustomRules,
} from '../runtime/custom-rules.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const FILLER = 'quietpage-filler.test';

const SUPPORTED = [
  '||ads.example.com^',
  '||Ads.Example.com^$third-party',
  '||ads.example.com^$all',
  '||cdn.example.com^$script,third-party',
  '||cdn.example.com^$image,stylesheet',
  '||cdn.example.com^$subdocument,3p',
  '||example.com/ads/banner.js',
  '||example.com/ads/*$script,3p',
  '||example.com/track?id=$xmlhttprequest',
];
const UNSUPPORTED = [
  'example.com#@#.ad',
  '/ads[0-9]+/',
  'ad-banner',
  '|https://example.com/ad',
  '||example.com^$domain=foo.com',
  '||example.com^$~script',
  '||example.com^$popup',
  '||example.com^$frame',
  '||example.com^$script,all',
  '||example.com/ad$all',
  '||localhost^',
  '||-bad.example.com^',
  '||example.com/a|b',
  '||ex*mple.com^',
  '||example.com$script',
  '||example.com/ad$script$image',
];

describe('custom rules', () => {
  it('converts block rules like the compiler', () => {
    const { rules, errors } = compileCustomRules(SUPPORTED.join('\n'));
    assert.deepEqual(errors, []);
    assert.deepEqual(rules[0], {
      action: { type: 'block' },
      condition: { domainType: 'thirdParty', requestDomains: ['ads.example.com'], resourceTypes: DEFAULT_BLOCK_TYPES },
      priority: CUSTOM_BLOCK_PRIORITY,
    });
    assert.equal(rules.length, SUPPORTED.length - 2, 'the two rules equal to the first are dropped');
    assert.deepEqual(rules[1].condition, { domainType: 'thirdParty', requestDomains: ['cdn.example.com'], resourceTypes: ['script'] });
    assert.deepEqual(rules[4].condition, { isUrlFilterCaseSensitive: false, urlFilter: '||example.com/ads/banner.js' });
  });

  it('turns @@ into allow rules that take precedence over blocks', () => {
    const { rules, errors } = compileCustomRules('@@||cdn.example.com^\n@@||cdn.example.com^$image,third-party\n@@||example.com/ok.js');
    assert.deepEqual(errors, []);
    assert.deepEqual(rules.map(rule => [rule.action.type, rule.priority, rule.condition]), [
      ['allow', CUSTOM_ALLOW_PRIORITY, { requestDomains: ['cdn.example.com'] }],
      ['allow', CUSTOM_ALLOW_PRIORITY, { domainType: 'thirdParty', requestDomains: ['cdn.example.com'], resourceTypes: ['image'] }],
      ['allow', CUSTOM_ALLOW_PRIORITY, { isUrlFilterCaseSensitive: false, urlFilter: '||example.com/ok.js' }],
    ]);
    assert.ok(CUSTOM_ALLOW_PRIORITY > CUSTOM_BLOCK_PRIORITY && CUSTOM_ALLOW_PRIORITY > 2, 'above the static scoped allow rules');
  });

  it('reports each unsupported line with its line number and reason', () => {
    const text = ['! comment', '[Adblock Plus 2.0]', '', '||ok.example.com^', 'example.com#@#.ad', '  ||example.com^$domain=a.com  ', '||localhost^'].join('\n');
    const { rules, errors } = compileCustomRules(text);
    assert.equal(rules.length, 1);
    assert.deepEqual(errors, [
      { line: 5, text: 'example.com#@#.ad', code: 'unhide', detail: '' },
      { line: 6, text: '||example.com^$domain=a.com', code: 'domainScoped', detail: 'domain=a.com' },
      { line: 7, text: '||localhost^', code: 'invalidHost', detail: 'localhost' },
    ]);
  });

  it('gives a reason for every unsupported example', () => {
    for (const line of UNSUPPORTED) {
      const { rules, errors } = compileCustomRules(line);
      assert.equal(rules.length, 0, line);
      assert.equal(errors.length, 1, line);
    }
  });
});

const HIDING = [
  ['##.ad-banner', [], [], ['.ad-banner']],
  ['example.com##.promo, div > #top-ad', ['example.com'], [], ['.promo', 'div > #top-ad']],
  ['Example.com,~Shop.Example.com,amazon.*##.sponsored', ['amazon.*', 'example.com'], ['shop.example.com'], ['.sponsored']],
  ['~example.com##[data-ad]', [], ['example.com'], ['[data-ad]']],
  ['example.com##.card:has(> .label-ad)', ['example.com'], [], ['.card:has(> .label-ad)']],
];
const HIDING_UNSUPPORTED = [
  ['example.com#@#.ad', 'unhide', ''],
  ['example.com#?#.ad:has-text(Ad)', 'procedural', ''],
  ['example.com##.ad:has-text(Ad)', 'procedural', '.ad:has-text(Ad)'],
  ['example.com#$#.ad { display: none }', 'scriptlet', ''],
  ['example.com##+js(nobab)', 'scriptlet', ''],
  ['example.com##^script:has-text(ad)', 'htmlFilter', ''],
  ['example.com##.ad { color: red }', 'styleRule', ''],
  ['example.com##', 'malformed', ''],
  ['example.com##.ad::before', 'invalidSelector', '.ad::before'],
  ['example.com##.ok, :unknown', 'invalidSelector', ':unknown'],
  ['~amazon.*##.ad', 'invalidDomain', '~amazon.*'],
  ['localhost##.ad', 'invalidDomain', 'localhost'],
];

describe('custom element hiding rules', () => {
  it('reads sites, exclusions and selectors', () => {
    const { hiding, rules, errors } = compileCustomRules(HIDING.map(([line]) => line).join('\n'));
    assert.deepEqual(errors, []);
    assert.equal(rules.length, 0);
    assert.deepEqual(hiding.map(({ include, exclude, selectors }) => [include, exclude, selectors]),
      HIDING.map(([, include, exclude, selectors]) => [include, exclude, selectors]));
  });

  it('reports what it cannot apply, per line', () => {
    for (const [line, code, detail] of HIDING_UNSUPPORTED) {
      const { hiding, errors } = compileCustomRules(line);
      assert.equal(hiding.length, 0, line);
      assert.deepEqual(errors, [{ line: 1, text: line, code, detail }], line);
    }
  });

  it('keeps network and element hiding rules apart and drops repeated lines', () => {
    const { rules, hiding, errors } = compileCustomRules('||ads.example.com^\nexample.com##.ad\nexample.com##.ad\n||example.com/#top');
    assert.deepEqual(errors, []);
    assert.equal(rules.length, 2);
    assert.deepEqual(hiding.map(rule => rule.text), ['example.com##.ad']);
  });

  it('limits the number of element hiding rules', () => {
    const lines = Array.from({ length: MAX_CUSTOM_HIDING_RULES + 1 }, (_, i) => `##.ad-${i}`);
    const { hiding, errors } = compileCustomRules(lines.join('\n'));
    assert.equal(hiding.length, MAX_CUSTOM_HIDING_RULES);
    assert.deepEqual(errors.map(error => error.code), ['tooMany']);
  });
});

describe('custom rules against the domain compiler', () => {
  let work;
  let compiler;

  before(async () => {
    work = await mkdtemp(join(tmpdir(), 'quietpage-custom-rules-'));
    await execFileAsync('cargo', ['build', '--quiet', '--locked', '-p', 'domain-compiler'], {
      cwd: REPO_ROOT,
      env: { ...process.env, CARGO_NET_OFFLINE: 'true' },
      windowsHide: true,
    });
    compiler = resolve(REPO_ROOT, 'target', 'debug', process.platform === 'win32' ? 'domain-compiler.exe' : 'domain-compiler');
  });
  after(() => rm(work, { recursive: true, force: true }));

  /** Compiles one line plus a filler host; returns the line's conditions and whether it was skipped. */
  async function compileLine(line, n) {
    const input = join(work, `line-${n}.txt`);
    const output = join(work, `line-${n}.json`);
    const report = join(work, `line-${n}.report.json`);
    await writeFile(input, `[Adblock Plus 2.0]\n||${FILLER}^\n${line}\n`);
    await execFileAsync(compiler, ['--report', report, input, output], { windowsHide: true });
    const rules = JSON.parse(await readFile(output, 'utf8'));
    const { sources: [source] } = JSON.parse(await readFile(report, 'utf8'));
    const conditions = rules.map(({ condition }) => {
      const domains = condition.requestDomains?.filter(host => host !== FILLER);
      return domains && domains.length === 0 ? null : { ...condition, ...(domains ? { requestDomains: domains } : {}) };
    }).filter(Boolean);
    return { conditions, skipped: source.skippedTotal > 0 };
  }

  it('accepts and converts exactly what the compiler compiles', async () => {
    let n = 0;
    for (const line of SUPPORTED) {
      const expected = await compileLine(line, n++);
      const { rules, errors } = compileCustomRules(line);
      assert.equal(expected.skipped, false, `compiler skipped ${line}`);
      assert.deepEqual(errors, [], line);
      assert.deepEqual(rules.map(rule => rule.condition), expected.conditions, line);
    }
    for (const line of UNSUPPORTED) {
      const expected = await compileLine(line, n++);
      assert.ok(expected.skipped || line.startsWith('|https'), `compiler compiled ${line}`);
      assert.deepEqual(expected.conditions, [], line);
      assert.equal(compileCustomRules(line).errors.length, 1, line);
    }
  });

  it('accepts element hiding rules the compiler compiles, for the same sites', async () => {
    const input = join(work, 'hiding.txt');
    const output = join(work, 'hiding.json');
    const cosmetic = join(work, 'hiding.cosmetic.json');
    const report = join(work, 'hiding.report.json');
    await writeFile(input, `[Adblock Plus 2.0]\n||${FILLER}^\n${HIDING.map(([line]) => line).join('\n')}\n` +
      HIDING_UNSUPPORTED.map(([line]) => line).join('\n') + '\n');
    await execFileAsync(compiler, ['--report', report, '--cosmetic', cosmetic, input, output], { windowsHide: true });
    const data = JSON.parse(await readFile(cosmetic, 'utf8'));
    const { cosmetic: { sources: [source] } } = JSON.parse(await readFile(report, 'utf8'));
    // Stricter than the compiler: a line with one bad selector in a list is rejected as a
    // whole (the compiler keeps the valid ones), and `#@#` is only supported in lists.
    assert.equal(source.hideLines, HIDING.length + 1, 'with the partly valid selector list');
    assert.equal(source.unhideLines, 1);
    assert.equal(source.skippedTotal, HIDING_UNSUPPORTED.length - 1, 'every other unsupported line, and the bad selector');
    for (const [, include, , selectors] of HIDING) {
      for (const site of include) {
        for (const css of selectors) assert.ok(data.sites[site]?.hide?.includes(css), `${site}##${css}`);
      }
    }
  });
});
