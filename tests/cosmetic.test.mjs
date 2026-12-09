import assert from 'node:assert/strict';
import test from 'node:test';

import {
  forgetSettings,
  genericSelectors,
  handleCosmeticMessage,
  hidingCss,
  hostLevels,
  siteContext,
} from '../runtime/cosmetic.js';
import { SETTINGS_KEY } from '../runtime/settings.js';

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
