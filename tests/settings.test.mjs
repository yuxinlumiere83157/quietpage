import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EXPORT_FORMAT,
  SETTINGS_KEY,
  SettingsError,
  applySettings,
  defaultSettings,
  dynamicRulesFor,
  exportSettings,
  importSettings,
  loadSettings,
  migrateSettings,
  normalizeSettings,
  pauseRule,
  reconcile,
  rulesetStates,
  updateSettings,
} from '../runtime/settings.js';

const LISTS = [
  { ruleset: 'anti_ad', name: 'anti-AD', defaultEnabled: true },
  { ruleset: 'easylist', name: 'EasyList', defaultEnabled: true },
  { ruleset: 'easylist_china', name: 'EasyList China', defaultEnabled: false },
];

/** Pause rule exactly as version 0.1.0 wrote it: first free id, no other dynamic rules. */
const legacyPause = (id, origin) => ({
  id, priority: 100, action: { type: 'allowAllRequests' },
  condition: { urlFilter: '|' + origin + '/', resourceTypes: ['main_frame'] },
});

/** In-memory stand-in for the chrome.* calls the settings module makes. */
function fakeChrome({ stored, dynamicRules = [], enabled = ['anti_ad', 'easylist'], failDynamicUpdate = 0 } = {}) {
  const state = { storage: stored === undefined ? {} : { [SETTINGS_KEY]: structuredClone(stored) }, dynamicRules, enabled: new Set(enabled) };
  let failures = failDynamicUpdate;
  return {
    state,
    storage: {
      local: {
        get: async key => (key in state.storage ? { [key]: structuredClone(state.storage[key]) } : {}),
        set: async items => Object.assign(state.storage, structuredClone(items)),
      },
    },
    declarativeNetRequest: {
      getEnabledRulesets: async () => [...state.enabled],
      updateEnabledRulesets: async ({ enableRulesetIds = [], disableRulesetIds = [] }) => {
        for (const id of disableRulesetIds) state.enabled.delete(id);
        for (const id of enableRulesetIds) state.enabled.add(id);
      },
      getDynamicRules: async () => structuredClone(state.dynamicRules),
      updateDynamicRules: async ({ removeRuleIds = [], addRules = [] }) => {
        if (failures-- > 0) throw new Error('quota exceeded');
        state.dynamicRules = state.dynamicRules.filter(rule => !removeRuleIds.includes(rule.id)).concat(structuredClone(addRules));
      },
    },
  };
}

describe('settings', () => {
  it('starts from the list defaults', () => {
    assert.deepEqual(defaultSettings(LISTS), {
      version: 1,
      lists: { anti_ad: true, easylist: true, easylist_china: false },
      pausedOrigins: [],
      customRules: '',
      allowedSites: [],
      removeTrackingParams: true,
    });
  });

  it('keeps the tracking parameter switch and enables its ruleset with it', () => {
    assert.equal(normalizeSettings({ version: 1 }, LISTS).removeTrackingParams, true, 'on for settings stored before the switch');
    assert.equal(normalizeSettings({ version: 1, removeTrackingParams: false }, LISTS).removeTrackingParams, false);
    assert.throws(() => normalizeSettings({ version: 1, removeTrackingParams: 'no' }, LISTS), /must be true or false/);
    const lists = [...LISTS, { ruleset: 'hosts', defaultEnabled: true, strict: 'strict/hosts.json' }];
    const settings = { ...defaultSettings(lists), removeTrackingParams: false };
    const states = rulesetStates(settings, lists, { ruleset: 'tracking_params', params: 27 });
    assert.deepEqual(states, [['anti_ad', true], ['easylist', true], ['easylist_china', false], ['tracking_params', false]]);
    assert.ok(!states.some(([ruleset]) => ruleset === 'hosts'), 'lists for strict blocking only have no ruleset');
    assert.ok(!rulesetStates(settings, lists, null).some(([ruleset]) => ruleset === 'tracking_params'));
  });

  it('keeps the sites allowed through strict blocking unique and sorted', () => {
    const settings = normalizeSettings({ version: 1, allowedSites: ['b.test', 'a.test', 'b.test'] }, LISTS);
    assert.deepEqual(settings.allowedSites, ['a.test', 'b.test']);
    // Settings stored by versions without strict blocking have none.
    assert.deepEqual(normalizeSettings({ version: 1 }, LISTS).allowedSites, []);
    for (const bad of ['https://a.test', 'A.test', 'localhost', 'a..test']) {
      assert.throws(() => normalizeSettings({ version: 1, allowedSites: [bad] }, LISTS), /Not a site/, bad);
    }
    assert.throws(() => normalizeSettings({ version: 1, allowedSites: 'a.test' }, LISTS), /must be an array/);
  });

  it('migrates the paused sites of 0.1.0 from its dynamic rules', () => {
    const rules = [
      legacyPause(2, 'https://www.msn.com'),
      legacyPause(1, 'http://pause.test:8080'),
      { id: 3, priority: 1, action: { type: 'block' }, condition: { urlFilter: '||other.test^' } },
    ];
    assert.deepEqual(migrateSettings(undefined, rules, LISTS).pausedOrigins, ['http://pause.test:8080', 'https://www.msn.com']);
  });

  it('adds new lists with their defaults and drops lists that no longer exist', () => {
    const settings = migrateSettings({ version: 1, lists: { anti_ad: false, removed: true }, pausedOrigins: [], customRules: '' }, [], LISTS);
    assert.deepEqual(settings.lists, { anti_ad: false, easylist: true, easylist_china: false });
  });

  it('rejects settings it cannot use', () => {
    assert.throws(() => normalizeSettings({ version: 2 }, LISTS), /Unsupported settings version: 2/);
    assert.throws(() => normalizeSettings({ version: 1, lists: { anti_ad: 'yes' } }, LISTS), /must be true or false/);
    assert.throws(() => normalizeSettings({ version: 1, pausedOrigins: ['https://a.test/path'] }, LISTS), /Not an http\(s\) origin/);
    assert.throws(() => normalizeSettings({ version: 1, pausedOrigins: ['chrome://settings'] }, LISTS), SettingsError);
  });

  it('numbers pause rules from 1 and custom rules after them', () => {
    const rules = dynamicRulesFor({ ...defaultSettings(LISTS), pausedOrigins: ['https://a.test'], customRules: '||ads.test^\nbad line' });
    assert.deepEqual(rules.map(rule => [rule.id, rule.action.type]), [[1, 'allowAllRequests'], [10000, 'block']]);
    assert.deepEqual(rules[0], pauseRule(1, 'https://a.test'));
  });

  it('adds the strict blocking rules after the custom rules, excluding the allowed sites', () => {
    const settings = { ...defaultSettings(LISTS), customRules: '||ads.test^', allowedSites: ['ok.bad.test'] };
    const entries = [{ ruleset: 'easylist', hosts: ['bad.test'], excluded: [] }];
    const rules = dynamicRulesFor(settings, entries, 'chrome-extension://id/blocked.html');
    assert.deepEqual(rules.map(rule => [rule.id, rule.action.type]), [[10000, 'block'], [20000, 'redirect']]);
    assert.deepEqual(rules[1].condition.excludedRequestDomains, ['ok.bad.test']);
  });

  it('round-trips through export and import', () => {
    const settings = { ...defaultSettings(LISTS), pausedOrigins: ['https://a.test'], customRules: '||ads.test^', allowedSites: ['a.test'] };
    const text = JSON.stringify(exportSettings(settings, '0.2.0'));
    assert.equal(JSON.parse(text).format, EXPORT_FORMAT);
    assert.deepEqual(importSettings(text, LISTS), settings);
    assert.throws(() => importSettings('{"version":1}', LISTS), /not a Quietpage settings export/);
    assert.throws(() => importSettings('not json', LISTS), /not valid JSON/);
  });
});

describe('settings in Chrome', () => {
  it('keeps the paused sites of an upgraded 0.1.0 install and applies the list defaults', async () => {
    const api = fakeChrome({
      dynamicRules: [legacyPause(1, 'https://www.msn.com'), legacyPause(2, 'http://pause.test:8080')],
      enabled: ['anti_ad', 'easylist', 'easylist_china'],
    });
    const settings = await reconcile(api, LISTS);
    assert.deepEqual(settings.pausedOrigins, ['http://pause.test:8080', 'https://www.msn.com']);
    assert.deepEqual(api.state.storage[SETTINGS_KEY], settings, 'migrated settings are stored');
    assert.deepEqual([...api.state.enabled].sort(), ['anti_ad', 'easylist']);
    assert.deepEqual(api.state.dynamicRules, [pauseRule(1, 'http://pause.test:8080'), pauseRule(2, 'https://www.msn.com')]);
  });

  it('migrates only once: later loads read the stored settings', async () => {
    const api = fakeChrome({ dynamicRules: [legacyPause(1, 'https://a.test')] });
    await loadSettings(api, LISTS);
    api.state.dynamicRules = [];
    assert.deepEqual((await loadSettings(api, LISTS)).pausedOrigins, ['https://a.test']);
  });

  it('does not rewrite dynamic rules that already match', async () => {
    const api = fakeChrome({ stored: { ...defaultSettings(LISTS), pausedOrigins: ['https://a.test'] } });
    await reconcile(api, LISTS);
    api.declarativeNetRequest.updateDynamicRules = async () => assert.fail('unexpected update');
    await reconcile(api, LISTS);
  });

  it('stores a change only after it was applied, and rolls back on failure', async () => {
    const api = fakeChrome({ stored: defaultSettings(LISTS) });
    await reconcile(api, LISTS);
    await updateSettings(settings => { settings.pausedOrigins.push('https://a.test'); }, api, LISTS);
    assert.deepEqual(api.state.storage[SETTINGS_KEY].pausedOrigins, ['https://a.test']);

    const before = structuredClone(api.state);
    let failures = 1;
    const update = api.declarativeNetRequest.updateDynamicRules;
    api.declarativeNetRequest.updateDynamicRules = async change => {
      if (failures-- > 0) throw new Error('quota exceeded');
      return update(change);
    };
    await assert.rejects(
      updateSettings(settings => { settings.lists.easylist = false; settings.customRules = '||ads.test^'; }, api, LISTS),
      /quota exceeded/,
    );
    assert.deepEqual(api.state.storage, before.storage, 'stored settings unchanged');
    assert.deepEqual([...api.state.enabled].sort(), [...before.enabled].sort(), 'ruleset change rolled back');
    assert.deepEqual(api.state.dynamicRules, before.dynamicRules);
  });

  it('applies list switches with one ruleset update', async () => {
    const api = fakeChrome({ stored: defaultSettings(LISTS) });
    const calls = [];
    const update = api.declarativeNetRequest.updateEnabledRulesets;
    api.declarativeNetRequest.updateEnabledRulesets = async change => { calls.push(change); return update(change); };
    await applySettings({ ...defaultSettings(LISTS), lists: { anti_ad: false, easylist: true, easylist_china: true } }, api);
    assert.deepEqual(calls, [{ enableRulesetIds: ['easylist_china'], disableRulesetIds: ['anti_ad'] }]);
  });
});
