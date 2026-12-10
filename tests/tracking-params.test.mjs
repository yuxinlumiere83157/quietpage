import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { TRACKING_PARAMS_RULESET, bundleLists, trackingParamsRules } from '../build.mjs';
import { trackingParamsErrors } from '../scripts/check-budget.mjs';

const PARAMS = ['fbclid', 'gclid', 'utm_source', 'x.y'];

/** A DNR URL filter of the form `?name^` or `&name^` as a regular expression. */
function filterRegex(urlFilter) {
  const literal = urlFilter.slice(0, -1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // `^` matches a separator (anything but a letter, digit, `_`, `-`, `.` or `%`) or the end.
  return new RegExp(literal + '(?:[^A-Za-z0-9_.%-]|$)');
}

/** What Chrome does with the rules: whether one matches `url`, and the address without the parameters. */
function apply(rules, url) {
  const parsed = new URL(url);
  const target = parsed.href.slice(0, parsed.hash ? -parsed.hash.length : undefined);
  const rule = rules.find(candidate => filterRegex(candidate.condition.urlFilter).test(target));
  if (!rule) return null;
  const remove = new Set(rule.action.redirect.transform.queryTransform.removeParams);
  const kept = parsed.search.slice(1).split('&').filter(pair => pair && !remove.has(pair.split('=')[0]));
  parsed.search = kept.length ? '?' + kept.join('&') : '';
  return parsed.href;
}

describe('tracking parameter rule', () => {
  const rules = trackingParamsRules(PARAMS);

  it('redirects top-level navigations without the listed parameters, two rules per parameter', () => {
    assert.deepEqual(rules.map(rule => [rule.id, rule.condition.urlFilter]), [
      [1, '?fbclid^'], [2, '&fbclid^'], [3, '?gclid^'], [4, '&gclid^'],
      [5, '?utm_source^'], [6, '&utm_source^'], [7, '?x.y^'], [8, '&x.y^'],
    ]);
    for (const rule of rules) {
      assert.deepEqual(rule.condition.resourceTypes, ['main_frame']);
      assert.equal(rule.condition.isUrlFilterCaseSensitive, true);
      assert.deepEqual(rule.action.redirect.transform.queryTransform.removeParams, PARAMS);
    }
    assert.deepEqual(trackingParamsErrors(rules), []);
  });

  it('matches addresses with a listed parameter and keeps the other parameters', () => {
    const cases = [
      ['https://a.test/p?utm_source=x&id=7', 'https://a.test/p?id=7'],
      ['https://a.test/p?id=7&fbclid=abc#top', 'https://a.test/p?id=7#top'],
      ['https://a.test/?gclid', 'https://a.test/'],
      ['https://a.test/?gclid&q=1', 'https://a.test/?q=1'],
      ['https://a.test/?x.y=1', 'https://a.test/'],
    ];
    for (const [url, expected] of cases) assert.equal(apply(rules, url), expected, url);
  });

  it('leaves other addresses alone', () => {
    for (const url of [
      'https://a.test/utm_source=x',
      'https://a.test/?my_utm_source=1',
      'https://a.test/?utm_sourcex=1',
      'https://a.test/?UTM_SOURCE=1',
      'https://a.test/?xay=1',
      'https://a.test/#?gclid=1',
    ]) {
      assert.equal(apply(rules, url), null, url);
    }
  });

  it('rejects names that Chrome would not match literally', () => {
    assert.throws(() => trackingParamsRules([]), /Invalid/);
    assert.throws(() => trackingParamsRules(['a|b']), /Invalid/);
    assert.throws(() => trackingParamsRules(['a^b']), /Invalid/);
    assert.throws(() => trackingParamsRules(['a b']), /Invalid/);
  });

  it('is checked by the budget', () => {
    const errors = changed => trackingParamsErrors(changed).length;
    const first = rules[0];
    assert.equal(errors([]), 1);
    assert.equal(errors(rules.slice(1)), 1, 'missing rule');
    assert.equal(errors([...rules.slice(0, -1), { ...first, id: 99 }]), 1, 'duplicate filter');
    assert.equal(errors([{ ...first, condition: { ...first.condition, resourceTypes: ['main_frame', 'sub_frame'] } }, ...rules.slice(1)]), 1);
    assert.equal(errors([{ ...first, condition: { ...first.condition, urlFilter: '?other^' } }, ...rules.slice(1)]), 1, 'unlisted name');
    assert.equal(errors([{ ...first, action: { type: 'redirect', redirect: { url: 'https://a.test/' } } }, ...rules.slice(1)]), 1);
    assert.equal(errors([{ ...first, action: { type: 'block' } }, ...rules.slice(1)]), 1);
  });

  it('is filled into lists.js with the list entries', async () => {
    const template = await readFile(new URL('../runtime/lists.js', import.meta.url), 'utf8');
    const bundled = bundleLists(template, [{ ruleset: 'a' }], { ruleset: TRACKING_PARAMS_RULESET, params: 27 });
    assert.match(bundled, /export const LISTS = \[\{"ruleset":"a"\}\];/);
    assert.match(bundled, /export const TRACKING_PARAMS = \{"ruleset":"tracking_params","params":27\};/);
    assert.match(bundleLists(template, []), /export const TRACKING_PARAMS = null;/);
  });
});

describe('built-in tracking parameter list', () => {
  it('names the source of every parameter', async () => {
    const text = await readFile(new URL('../lists/tracking-parameters.txt', import.meta.url), 'utf8');
    assert.ok(text.startsWith('[Adblock Plus 2.0]\n'));
    let source = false;
    const names = [];
    for (const line of text.split('\n').slice(1)) {
      if (line === '!' || line === '') source = false;
      else if (/^! https:\/\//.test(line)) source = true;
      else if (line.startsWith('$removeparam=')) {
        assert.ok(source, `${line} has no source`);
        names.push(line.slice('$removeparam='.length));
      }
    }
    assert.equal(new Set(names).size, names.length, 'no duplicates');
    assert.ok(names.includes('utm_source') && names.includes('fbclid') && names.includes('msclkid'));
  });
});
