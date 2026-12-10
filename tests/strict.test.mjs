import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ALLOW_ONCE_PRIORITY,
  STRICT_PRIORITY,
  STRICT_RULE_FIRST_ID,
  allowOnce,
  forgetTab,
  isValidSite,
  loadStrictEntries,
  siteOf,
  strictRules,
} from '../runtime/strict.js';
import { CUSTOM_RULE_FIRST_ID, PAUSE_PRIORITY } from '../runtime/settings.js';
import { CUSTOM_ALLOW_PRIORITY, MAX_CUSTOM_RULES } from '../runtime/custom-rules.js';

const PAGE = 'chrome-extension://abc/blocked.html';

function fakeSessionRules(rules = []) {
  const state = { rules };
  return {
    state,
    declarativeNetRequest: {
      getSessionRules: async () => structuredClone(state.rules),
      updateSessionRules: async ({ removeRuleIds = [], addRules = [] }) => {
        state.rules = state.rules.filter(rule => !removeRuleIds.includes(rule.id)).concat(structuredClone(addRules));
      },
    },
  };
}

describe('strict blocking rules', () => {
  it('redirects top-level navigations to the warning page with the address in the fragment', () => {
    const rules = strictRules([
      { ruleset: 'easylist', hosts: ['scam.test'], excluded: ['ok.scam.test'] },
      { ruleset: 'empty', hosts: [], excluded: [] },
      { ruleset: 'urlhaus', hosts: ['bad.test', 'worse.test'], excluded: [] },
    ], ['allowed.test'], PAGE);
    assert.deepEqual(rules, [
      {
        id: STRICT_RULE_FIRST_ID,
        priority: STRICT_PRIORITY,
        action: { type: 'redirect', redirect: { regexSubstitution: `${PAGE}?list=easylist#\\0` } },
        condition: {
          regexFilter: '^.+$',
          requestDomains: ['scam.test'],
          excludedRequestDomains: ['allowed.test', 'ok.scam.test'],
          resourceTypes: ['main_frame'],
        },
      },
      {
        id: STRICT_RULE_FIRST_ID + 1,
        priority: STRICT_PRIORITY,
        action: { type: 'redirect', redirect: { regexSubstitution: `${PAGE}?list=urlhaus#\\0` } },
        condition: {
          regexFilter: '^.+$',
          requestDomains: ['bad.test', 'worse.test'],
          excludedRequestDomains: ['allowed.test'],
          resourceTypes: ['main_frame'],
        },
      },
    ]);
    assert.equal(strictRules([{ ruleset: 'x', hosts: ['a.test'], excluded: [] }], [], PAGE)[0].condition.excludedRequestDomains, undefined);
  });

  it('keeps its ids and priorities apart from the other dynamic rules', () => {
    assert.ok(STRICT_RULE_FIRST_ID >= CUSTOM_RULE_FIRST_ID + MAX_CUSTOM_RULES);
    // Pausing wins over "continue once", which wins over the redirect; custom allow rules
    // never match top-level navigations, so their priority does not matter here.
    assert.ok(PAUSE_PRIORITY > ALLOW_ONCE_PRIORITY && ALLOW_ONCE_PRIORITY > STRICT_PRIORITY);
    assert.ok(CUSTOM_ALLOW_PRIORITY > 0);
  });

  it('reads the site of an address', () => {
    assert.equal(siteOf('https://Sub.Bad.test:8443/a?b#c'), 'sub.bad.test');
    assert.equal(siteOf('http://bad.test'), 'bad.test');
    // The compiler keeps IPv4 hosts too; some malicious site lists name servers by address.
    assert.equal(siteOf('http://192.0.2.7/x'), '192.0.2.7');
    for (const bad of ['', 'not a url', 'ftp://bad.test/', 'https://[::1]/', 'https://localhost/', 'chrome://settings']) {
      assert.equal(siteOf(bad), null, bad);
    }
    assert.equal(isValidSite('a-b.test'), true);
    assert.equal(isValidSite('-a.test'), false);
  });
});

describe('strict blocking in Chrome', () => {
  it('loads the hosts of the enabled lists once', async () => {
    const lists = [
      { ruleset: 'easylist', strict: 'strict/easylist.json' },
      { ruleset: 'easyprivacy' },
      { ruleset: 'urlhaus', strict: 'strict/urlhaus.json' },
    ];
    const fetched = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async url => {
      fetched.push(url);
      return { ok: true, json: async () => ({ hosts: [url.split('/').pop()], excluded: [] }) };
    };
    try {
      const api = { runtime: { getURL: path => `chrome-extension://abc/${path}` } };
      const on = { lists: { easylist: true, easyprivacy: true, urlhaus: false } };
      assert.deepEqual(await loadStrictEntries(lists, on, api), [{ ruleset: 'easylist', hosts: ['easylist.json'], excluded: [] }]);
      await loadStrictEntries(lists, on, api);
      assert.deepEqual(fetched, ['chrome-extension://abc/strict/easylist.json']);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('allows a site once per tab and forgets the rules of a closed tab', async () => {
    const api = fakeSessionRules([{ id: 7, priority: 1, action: { type: 'block' }, condition: { tabIds: [9] } }]);
    await allowOnce(3, 'bad.test', api);
    await allowOnce(3, 'bad.test', api);
    await allowOnce(4, 'bad.test', api);
    assert.deepEqual(api.state.rules.map(rule => [rule.id, rule.condition.tabIds]), [[7, [9]], [8, [3]], [9, [4]]]);
    assert.deepEqual(api.state.rules[1], {
      id: 8,
      priority: ALLOW_ONCE_PRIORITY,
      action: { type: 'allow' },
      condition: { requestDomains: ['bad.test'], resourceTypes: ['main_frame'], tabIds: [3] },
    });
    await forgetTab(3, api);
    assert.deepEqual(api.state.rules.map(rule => rule.id), [7, 9]);
    await forgetTab(5, api);
    assert.equal(api.state.rules.length, 2);
  });
});
