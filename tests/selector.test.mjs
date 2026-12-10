import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { splitSelectorList, validateSelector, validateSelectors } from '../runtime/selector.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const VALID = [
  '#ad_300', '.ad-banner', "div.ad > a[href^='https://ads.']", 'AD-SLOT', '#\\31 280_adv', '*', '*.a',
  '.box:has(> .sponsored)', '.box:has(+ .x, ~ .y)', 'li:not(.keep):nth-child(2n+1)', ':is(aside, section) .promo',
  'a:HOVER', '*|div', '|div', '[*|x]', '[|x]', 'li:nth-child(-n+3)', 'li:nth-child(2n of .a, .b)', 'li:nth-child(odd)',
  'li:nth-child( 2n + 1 )', 'li:nth-child(+n)', 'li:nth-child(n-1)', 'li:nth-last-of-type(3)', 'a[x=y i]', 'a[x="y" s]',
  'a[ x ~= "y" ]', 'a[x|="en"]', 'a[x$=".js"]', 'a[x*=ad]', ':is()', ':is(.a, ::before)', ':where(:has-text(x))',
  ':not(.a, .b)', 'div > p + ul ~ span', 'div\tp', ':root', ':scope > div', 'p:empty', 'p:first-of-type',
  'input:placeholder-shown', '.a\\,b', '[data-x="a,b"]', '#é', '.-x', '.--x', 'div:not(:has(.ad))',
  ':has(:is(.a, .b))', 'div[x]', 'a:nth-child(2n+1 of :has(.x))', 'a:nth-child(n+ 1)', ':is(a, b[))', ':is(a, .[))', ':is(a, 0 url(x.png))', ':is(a, 0 url( "x y" ))', 'a |b', 'a[x="b"', 'a:is(',
];
const INVALID = [
  '', 'div{', 'a /* x */', 'div::before', 'div:before', 'div:AFTER', 'svg|rect', '[svg|x]', '& .x', ':unknown-state',
  'div:lang(en)', '[', '.a .', '#1x', ':has(:has(a))', 'a >', '> a', 'a,,', ':not()', ':has()',
  'div:host', 'a:nth-child()', 'a:nth-child(2.5n)', 'a:nth-child(2n of )', 'a:nth-of-type(2n of .a)',
  '[x=1]', '[x="a" j]', 'a b c >', '. a', 'a. b', 'a#', '@media', 'div:first-child()', '<!--', 'a;b', 'a!b', 'div*',
  '1a', 'a:has-text', ':is(a, 0[))', ':has(:is(a,0.[))', ':where(a, "x\n)', ':is(a, 0 url(x y))', ':is(a, 0 url(x"))', ':is(a, 0 url(x\x01))', '::selection', ':nth-child', 'a:not(::before)', 'a[x="b" i i]',
];
const PROCEDURAL = [
  'div:has-text(Sponsored)', '.x:-abp-contains(Ad)', '.card:has(span:has-text(Promoted))', 'div:style(display: none)',
  'html:xpath(//div)', '.x:upward(2)', '.x:matches-css(display: block)', 'a:not(:contains(x))', 'A:HAS-TEXT(x)',
];

describe('selector validation', () => {
  it('accepts plain CSS', () => {
    for (const css of VALID) assert.deepEqual(validateSelector(css), { ok: true, css: css.trim() }, css);
  });
  it('rejects what a stylesheet cannot match', () => {
    for (const css of INVALID) assert.deepEqual(validateSelector(css), { ok: false, reason: 'invalidSelector' }, css);
  });
  it('reports extended syntax as procedural', () => {
    for (const css of PROCEDURAL) assert.deepEqual(validateSelector(css), { ok: false, reason: 'procedural' }, css);
  });
  it('splits at top-level commas only', () => {
    assert.deepEqual(splitSelectorList('.a, :is(.b, .c), [x=","], .d\\,e'), ['.a', ' :is(.b, .c)', ' [x=","]', ' .d\\,e']);
    assert.deepEqual(validateSelectors('.a, div::before').map(result => result.ok), [true, false]);
  });
});

/** Deterministic pseudo-random numbers (xorshift32). */
function rng(seed) {
  let state = seed >>> 0;
  return limit => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state % limit;
  };
}

const ALPHABET = ' ()[]:.,#>+~*|=^$\'"\\-_aisnhdoftvurl0129\x01';

/** Random edits of the examples, to reach the parser's error paths. */
function mutations(bases, count, seed) {
  const random = rng(seed);
  const out = [];
  for (let n = 0; n < count; n++) {
    let text = bases[random(bases.length)];
    for (let edits = 1 + random(3); edits > 0; edits--) {
      const at = random(text.length + 1);
      const c = ALPHABET[random(ALPHABET.length)];
      const kind = random(3);
      text = kind === 0 ? text.slice(0, at) + c + text.slice(at)
        : kind === 1 ? text.slice(0, at) + text.slice(at + 1)
          : text.slice(0, at) + c + text.slice(at + 1);
    }
    out.push(text);
  }
  return out;
}

/** Selectors of the pinned lists' hiding rules, when the lists have been restored. */
async function listSelectors() {
  const selectors = [];
  for (const name of ['easylist.txt', 'easylistchina.txt', 'easyprivacy.txt']) {
    const path = resolve(REPO_ROOT, name);
    if (!existsSync(path)) continue;
    for (const line of (await readFile(path, 'utf8')).split(/\r?\n/)) {
      const match = /^[^!\[][^#]*?#[@?]?#(.*)$/.exec(line.trim());
      if (match) selectors.push(match[1]);
    }
  }
  return selectors;
}

/** Parts the compiler classifies before selector parsing, or that cannot be one line. */
function comparable(part) {
  const body = part.trim();
  return body !== '' && !body.startsWith('^') && !body.startsWith('+js(') && !/[{}\r\n]/.test(part);
}

describe('selector validation against the domain compiler', () => {
  let work;
  let compiler;

  before(async () => {
    work = await mkdtemp(join(tmpdir(), 'quietpage-selector-'));
    await execFileAsync('cargo', ['build', '--quiet', '--locked', '-p', 'domain-compiler'], {
      cwd: REPO_ROOT,
      env: { ...process.env, CARGO_NET_OFFLINE: 'true' },
      windowsHide: true,
    });
    compiler = resolve(REPO_ROOT, 'target', 'debug', process.platform === 'win32' ? 'domain-compiler.exe' : 'domain-compiler');
  });
  after(() => rm(work, { recursive: true, force: true }));

  it('accepts, rejects and classifies like the compiler', async () => {
    const fromLists = await listSelectors();
    const sample = fromLists.filter((_, i) => i % 50 === 0);
    const corpus = [...VALID, ...INVALID, ...PROCEDURAL, ...fromLists,
      ...mutations([...VALID, ...INVALID, ...PROCEDURAL, ...sample], 20000, 0x5e1ec7)];
    const parts = [...new Set(corpus.flatMap(splitSelectorList).filter(comparable))];

    // One source per expected outcome; the compiler reports counts per source.
    const groups = { ok: [], procedural: [], invalidSelector: [] };
    parts.forEach((part, i) => {
      const result = validateSelector(part);
      groups[result.ok ? 'ok' : result.reason].push(`s${i}.test##${part}`);
    });
    const inputs = [];
    for (const [name, lines] of Object.entries(groups)) {
      const path = join(work, `${name}.txt`);
      await writeFile(path, `[Adblock Plus 2.0]\n||selector-test.invalid^\n${lines.join('\n')}\n`);
      inputs.push(path);
    }
    const report = join(work, 'report.json');
    const cosmetic = join(work, 'cosmetic.json');
    await execFileAsync(compiler, ['--report', report, '--cosmetic', cosmetic, ...inputs, join(work, 'out.json')],
      { windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    const { sites } = JSON.parse(await readFile(cosmetic, 'utf8'));
    const sources = JSON.parse(await readFile(report, 'utf8')).cosmetic.sources;

    const compiled = line => Boolean(sites[line.slice(0, line.indexOf('##'))]);
    const disagree = [
      ...groups.ok.filter(line => !compiled(line)).map(line => 'compiler rejects ' + line),
      ...[...groups.procedural, ...groups.invalidSelector].filter(compiled).map(line => 'compiler accepts ' + line),
    ];
    assert.deepEqual(disagree.slice(0, 20), [], `${disagree.length} disagreements`);
    const [ok, procedural, invalid] = sources;
    assert.equal(ok.hideLines, groups.ok.length);
    assert.equal(procedural.skipped.procedural, groups.procedural.length, 'procedural classification');
    assert.equal(invalid.skipped.invalidSelector, groups.invalidSelector.length, 'invalid classification');
    console.log(`# ${parts.length} selectors compared (${fromLists.length} from the lists): ` +
      `${groups.ok.length} valid, ${groups.procedural.length} procedural, ${groups.invalidSelector.length} invalid`);
  });
});
