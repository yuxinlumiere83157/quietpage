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
  'example.com##.ad',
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
    const text = ['! comment', '[Adblock Plus 2.0]', '', '||ok.example.com^', 'example.com##.ad', '  ||example.com^$domain=a.com  ', '||localhost^'].join('\n');
    const { rules, errors } = compileCustomRules(text);
    assert.equal(rules.length, 1);
    assert.deepEqual(errors, [
      { line: 5, text: 'example.com##.ad', code: 'cosmetic', detail: '' },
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
});
