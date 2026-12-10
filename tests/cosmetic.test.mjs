import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  appendRule,
  customSelectors,
  forgetSettings,
  genericSelectors,
  handleCosmeticMessage,
  handlePickerSave,
  hidingCss,
  pickerSite,
  hostLevels,
  levelKeys,
  siteContext,
  WILDCARD_SUFFIX_LABELS,
} from '../runtime/cosmetic.js';
import { SETTINGS_KEY } from '../runtime/settings.js';
import { compileCustomRules } from '../runtime/custom-rules.js';

/** Compiler output for one list, in the format of dist/cosmetic/<ruleset>.json. */
const DATA = {
  generic: {
    ids: { ad_top: ['#ad_top'] },
    classes: { banner: ['.banner', 'div.box > .banner'], promo: ['.promo'] },
    other: ['[data-ad]'],
  },
  sites: {
    'news.test': { hide: ['.news-ad'], allow: ['.banner'] },
    'm.news.test': { exclude: ['.news-ad'] },
    'x.m.news.test': { hide: ['.news-ad'] },
    'shop.test': { genericExclude: ['.promo'] },
    'store.*': { hide: ['.store-ad', '.store-promo'], allow: ['.promo'] },
    'store.co.*': { hide: ['.store-co'] },
    'store.de': { exclude: ['.store-ad'] },
  },
  genericHide: ['plain.test'],
  elemHide: ['clean.test'],
};

test('hostLevels lists the parents first', () => {
  assert.deepEqual(hostLevels('a.b.test'), ['test', 'b.test', 'a.b.test']);
  assert.deepEqual(hostLevels('localhost'), ['localhost']);
});

test('site rules: exclusions and exceptions per level', () => {
  assert.deepEqual(siteContext(DATA, 'www.news.test').site, ['.news-ad']);
  assert.deepEqual(siteContext(DATA, 'm.news.test').site, [], 'excluded below news.test');
  assert.deepEqual(siteContext(DATA, 'x.m.news.test').site, ['.news-ad'], 'a narrower rule hides again');
  assert.equal(siteContext(DATA, 'a.clean.test'), null, '$elemhide hides nothing');
  assert.equal(siteContext(DATA, 'plain.test').generic, false, '$generichide');
});

test('levelKeys: the level, then name.* for a one-label and a two-label suffix', () => {
  assert.deepEqual(levelKeys('store.co.uk'), ['store.co.uk', 'store.co.*', 'store.*']);
  assert.deepEqual(levelKeys('store.de'), ['store.de', 'store.*']);
  assert.deepEqual(levelKeys('store.example.uk'), ['store.example.uk', 'store.example.*']);
  assert.deepEqual(levelKeys('test'), ['test']);
});

test('the wildcard suffix labels equal the compiler\'s', () => {
  const source = readFileSync(new URL('../crates/domain-compiler/src/cosmetic.rs', import.meta.url), 'utf8');
  const match = source.match(/pub const WILDCARD_SUFFIX_LABELS: \[&str; (\d+)\] = \[([^\]]*)\];/);
  assert.ok(match, 'WILDCARD_SUFFIX_LABELS in cosmetic.rs');
  const labels = [...match[2].matchAll(/"([a-z]+)"/g)].map(m => m[1]);
  assert.equal(labels.length, Number(match[1]));
  assert.deepEqual(WILDCARD_SUFFIX_LABELS, labels);
});

test('wildcard sites: name.* on any suffix, exact sites and exclusions win within a level', () => {
  assert.deepEqual(siteContext(DATA, 'www.store.fr').site.sort(), ['.store-ad', '.store-promo']);
  assert.deepEqual(siteContext(DATA, 'store.com.au').site.sort(), ['.store-ad', '.store-promo']);
  assert.deepEqual(siteContext(DATA, 'store.co.uk').site.sort(), ['.store-ad', '.store-co', '.store-promo']);
  assert.deepEqual(siteContext(DATA, 'm.store.de').site, ['.store-promo'], 'store.de excludes .store-ad');
  assert.deepEqual(siteContext(DATA, 'store.example.uk').site, [], 'example is not a known second level');
  assert.deepEqual(siteContext(DATA, 'mystore.fr').site, []);
  assert.deepEqual(genericSelectors(DATA, siteContext(DATA, 'store.fr'), [], ['promo'], false), [], 'store.*#@#.promo');
});

test('generic rules are picked by id and class, minus exceptions', () => {
  const other = siteContext(DATA, 'other.test');
  assert.deepEqual(genericSelectors(DATA, other, ['ad_top'], ['banner'], true),
    ['[data-ad]', '#ad_top', '.banner', 'div.box > .banner']);
  assert.deepEqual(genericSelectors(DATA, other, [], ['promo'], false), ['.promo'], 'later batches skip `other`');
  assert.deepEqual(genericSelectors(DATA, siteContext(DATA, 'news.test'), [], ['banner'], false), ['div.box > .banner'], '#@# exception');
  assert.deepEqual(genericSelectors(DATA, siteContext(DATA, 'a.shop.test'), [], ['promo'], false), [], '~shop.test');
  assert.deepEqual(genericSelectors(DATA, siteContext(DATA, 'plain.test'), ['ad_top'], [], true), []);
  assert.deepEqual(genericSelectors(DATA, other, ['constructor', '__proto__'], ['hasOwnProperty'], false), [],
    'names of Object.prototype members are ordinary names');
});

test('hidingCss writes one rule per selector', () => {
  assert.equal(hidingCss(['.b', '.a', '.b']), '.a{display:none!important}\n.b{display:none!important}');
});

function fakeApi({ settings, data = DATA } = {}) {
  const inserted = [];
  return {
    inserted,
    api: {
      storage: { local: { get: async () => (settings ? { [SETTINGS_KEY]: settings } : {}) } },
      runtime: { getURL: () => 'data:application/json,' + encodeURIComponent(JSON.stringify(data)) },
      scripting: { insertCSS: async details => { inserted.push(details); } },
    },
  };
}

let listId = 0;
function lists() {
  // A fresh data path per test, because the worker caches the data per path.
  listId += 1;
  return [{ ruleset: 'easylist', defaultEnabled: true, cosmetic: `cosmetic/easylist-${listId}.json` }];
}

const settingsWith = (overrides = {}) => ({ version: 1, lists: { easylist: true }, pausedOrigins: [], customRules: '', ...overrides });
const sender = (url, extra = {}) => ({ tab: { id: 7, url }, frameId: 0, documentId: 'doc-1', url, ...extra });

test('the first message injects site rules and rules without id or class as user styles', async () => {
  forgetSettings();
  const { api, inserted } = fakeApi({ settings: settingsWith() });
  const reply = await handleCosmeticMessage({ type: 'cosmetic', first: true, ids: [], classes: ['promo'] },
    sender('https://www.news.test/page'), api, lists());
  assert.deepEqual(reply, { active: true });
  assert.equal(inserted.length, 1);
  assert.deepEqual(inserted[0].target, { tabId: 7, documentIds: ['doc-1'] });
  assert.equal(inserted[0].origin, 'USER');
  assert.equal(inserted[0].css, ['.news-ad', '.promo', '[data-ad]'].map(css => css + '{display:none!important}').join('\n'));
});

test('a paused site gets no styles, in any frame', async () => {
  forgetSettings();
  const { api, inserted } = fakeApi({ settings: settingsWith({ pausedOrigins: ['https://www.news.test'] }) });
  const top = await handleCosmeticMessage({ type: 'cosmetic', first: true, ids: [], classes: ['promo'] },
    sender('https://www.news.test/'), api, lists());
  const frame = await handleCosmeticMessage({ type: 'cosmetic', first: true, ids: [], classes: ['promo'] },
    sender('https://www.news.test/', { frameId: 3, url: 'https://ads.example/frame' }), api, lists());
  assert.deepEqual([top, frame], [{ active: false }, { active: false }]);
  assert.equal(inserted.length, 0);
});

test('a list switched off hides nothing', async () => {
  forgetSettings();
  const { api, inserted } = fakeApi({ settings: settingsWith({ lists: { easylist: false } }) });
  const reply = await handleCosmeticMessage({ type: 'cosmetic', first: true, ids: [], classes: ['promo'] },
    sender('https://other.test/'), api, lists());
  assert.deepEqual(reply, { active: false });
  assert.equal(inserted.length, 0);
});

test('$generichide keeps site rules and stops the content script; $elemhide injects nothing', async () => {
  forgetSettings();
  const data = { ...DATA, sites: { ...DATA.sites, 'plain.test': { hide: ['.own-ad'] } } };
  const { api, inserted } = fakeApi({ settings: settingsWith(), data });
  const generic = await handleCosmeticMessage({ type: 'cosmetic', first: true, ids: ['ad_top'], classes: [] },
    sender('https://plain.test/'), api, lists());
  assert.deepEqual(generic, { active: false });
  assert.equal(inserted.at(-1).css, '.own-ad{display:none!important}');
  const elem = await handleCosmeticMessage({ type: 'cosmetic', first: true, ids: ['ad_top'], classes: [] },
    sender('https://clean.test/'), api, lists());
  assert.deepEqual(elem, { active: false });
  assert.equal(inserted.length, 1);
});

test('non-http frames and messages without a tab are ignored', async () => {
  forgetSettings();
  const { api, inserted } = fakeApi({ settings: settingsWith() });
  for (const from of [sender('chrome://newtab/'), { url: 'https://other.test/', frameId: 0 }]) {
    assert.deepEqual(await handleCosmeticMessage({ type: 'cosmetic', first: true }, from, api, lists()), { active: false });
  }
  assert.equal(inserted.length, 0);
});

test('custom hiding rules: sites, subdomains, wildcards and exclusions', () => {
  const { hiding } = compileCustomRules([
    '##.everywhere',
    'news.test##.news',
    '~m.news.test##.not-mobile',
    'store.*,~store.de##.store',
    'news.test,~m.news.test##.desktop',
    'x.m.news.test##.desktop',
  ].join('\n'));
  const on = host => customSelectors(hiding, host).sort();
  assert.deepEqual(on('other.test'), ['.everywhere', '.not-mobile']);
  assert.deepEqual(on('www.news.test'), ['.desktop', '.everywhere', '.news', '.not-mobile']);
  assert.deepEqual(on('a.m.news.test'), ['.everywhere', '.news']);
  assert.deepEqual(on('x.m.news.test'), ['.desktop', '.everywhere', '.news'], 'a more specific site wins over an exclusion');
  assert.deepEqual(on('store.co.uk'), ['.everywhere', '.not-mobile', '.store']);
  assert.deepEqual(on('m.store.de'), ['.everywhere', '.not-mobile']);
});

test('custom hiding rules apply with the lists off, and not on paused sites', async () => {
  const customRules = 'news.test##.mine\n||ads.test^';
  forgetSettings();
  let { api, inserted } = fakeApi({ settings: settingsWith({ lists: { easylist: false }, customRules }) });
  assert.deepEqual(await handleCosmeticMessage({ type: 'cosmetic', first: true, ids: [], classes: [] },
    sender('https://www.news.test/'), api, lists()), { active: false });
  assert.equal(inserted.at(-1).css, '.mine{display:none!important}');
  assert.equal(inserted.length, 1);
  await handleCosmeticMessage({ type: 'cosmetic', first: false, ids: [], classes: ['promo'] },
    sender('https://www.news.test/'), api, lists());
  assert.equal(inserted.length, 1, 'only with the first message');

  forgetSettings();
  ({ api, inserted } = fakeApi({ settings: settingsWith({ customRules }) }));
  await handleCosmeticMessage({ type: 'cosmetic', first: true, ids: [], classes: [] }, sender('https://www.news.test/'), api, lists());
  assert.equal(inserted.at(-1).css, ['.mine', '.news-ad', '[data-ad]'].map(css => css + '{display:none!important}').join('\n'),
    'together with the list rules');

  forgetSettings();
  ({ api, inserted } = fakeApi({ settings: settingsWith({ customRules, pausedOrigins: ['https://www.news.test'] }) }));
  assert.deepEqual(await handleCosmeticMessage({ type: 'cosmetic', first: true, ids: [], classes: [] },
    sender('https://www.news.test/'), api, lists()), { active: false });
  assert.equal(inserted.length, 0);
});

test('picked rules are saved for the page\'s site', () => {
  assert.equal(pickerSite('https://www.news.test/a'), 'news.test');
  assert.equal(pickerSite('http://m.news.test:8080/'), 'm.news.test');
  assert.equal(pickerSite('https://www.test/'), 'www.test');
  assert.equal(appendRule('', 'a.test##.x'), 'a.test##.x\n');
  assert.equal(appendRule('||ads.test^', 'a.test##.x'), '||ads.test^\na.test##.x\n');
  assert.equal(appendRule('a.test##.x\n', 'a.test##.x'), 'a.test##.x\n');
});

/** Chrome APIs used by updateSettings and the picker, in memory. */
function pickerApi(settings) {
  const state = { storage: { [SETTINGS_KEY]: structuredClone(settings) }, dynamicRules: [], inserted: [] };
  return {
    state,
    i18n: { getMessage: (key, [detail]) => `${key}: ${detail}` },
    storage: {
      local: {
        get: async key => (key in state.storage ? { [key]: structuredClone(state.storage[key]) } : {}),
        set: async items => Object.assign(state.storage, structuredClone(items)),
      },
    },
    declarativeNetRequest: {
      getEnabledRulesets: async () => ['easylist'],
      updateEnabledRulesets: async () => {},
      getDynamicRules: async () => structuredClone(state.dynamicRules),
      updateDynamicRules: async ({ addRules }) => { state.dynamicRules = structuredClone(addRules); },
    },
    scripting: {
      insertCSS: async details => { state.inserted.push(details); },
      getRegisteredContentScripts: async () => [],
      registerContentScripts: async () => {},
      updateContentScripts: async () => {},
      unregisterContentScripts: async () => {},
    },
  };
}

test('the picker saves a validated rule and applies it at once', async () => {
  const listsForTest = [{ ruleset: 'easylist', defaultEnabled: true }];
  const api = pickerApi(settingsWith({ customRules: '||ads.test^' }));
  const top = sender('https://www.news.test/page');
  assert.deepEqual(await handlePickerSave({ type: 'picker-save', selector: ' div.promo > a ' }, top, api, listsForTest),
    { ok: true, rule: 'news.test##div.promo > a' });
  assert.equal(api.state.storage[SETTINGS_KEY].customRules, '||ads.test^\nnews.test##div.promo > a\n');
  assert.equal(api.state.dynamicRules.length, 1, 'the network rule is kept');
  assert.deepEqual(api.state.inserted, [{ target: { tabId: 7, documentIds: ['doc-1'] }, css: 'div.promo > a{display:none!important}', origin: 'USER' }]);

  await handlePickerSave({ type: 'picker-save', selector: 'div.promo > a' }, top, api, listsForTest);
  assert.equal(api.state.storage[SETTINGS_KEY].customRules, '||ads.test^\nnews.test##div.promo > a\n', 'saved once');

  const rejected = await handlePickerSave({ type: 'picker-save', selector: 'div::before' }, top, api, listsForTest);
  assert.deepEqual(rejected, { ok: false, error: 'ruleError_invalidSelector: div::before' });
  const frame = await handlePickerSave({ type: 'picker-save', selector: '.x' }, sender('https://www.news.test/', { frameId: 2 }), api, listsForTest);
  assert.equal(frame.ok, false, 'only from the top frame');
  assert.equal(api.state.inserted.length, 2);

  const paused = pickerApi(settingsWith({ pausedOrigins: ['https://www.news.test'] }));
  assert.equal((await handlePickerSave({ type: 'picker-save', selector: '.x' }, top, paused, listsForTest)).ok, true);
  assert.equal(paused.state.storage[SETTINGS_KEY].customRules, 'news.test##.x\n');
  assert.equal(paused.state.inserted.length, 0, 'saved, not applied, on a paused site');
});
