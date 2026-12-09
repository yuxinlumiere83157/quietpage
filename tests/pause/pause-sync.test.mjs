import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildScriptDefinitions,
  getExcludeMatchesForSite,
  originToExcludeMatch,
  syncSiteScripts,
} from '../../runtime/pause-sync.js';

test('originToExcludeMatch normalizes default and explicit ports', () => {
  assert.equal(originToExcludeMatch('http://example.com'), 'http://example.com:80/*');
  assert.equal(originToExcludeMatch('https://example.com'), 'https://example.com:443/*');
  assert.equal(originToExcludeMatch('http://example.com:8080'), 'http://example.com:8080/*');
  assert.equal(originToExcludeMatch('https://example.com:8443'), 'https://example.com:8443/*');
  assert.throws(() => originToExcludeMatch('chrome://settings'), /Unsupported origin protocol/);
});

test('getExcludeMatchesForSite filters by protocol, hostname, and optional site port', () => {
  const paused = [
    'http://example.com',
    'http://example.com:8080',
    'https://example.com',
    'http://sub.example.com',
    'http://other.test:3000',
  ];
  assert.deepEqual(getExcludeMatchesForSite('http://example.com', paused), [
    'http://example.com:80/*',
    'http://example.com:8080/*',
  ]);
  assert.deepEqual(getExcludeMatchesForSite('https://example.com', paused), [
    'https://example.com:443/*',
  ]);
  assert.deepEqual(getExcludeMatchesForSite('http://example.com:8080', paused), [
    'http://example.com:8080/*',
  ]);
});

test('buildScriptDefinitions separates MAIN-world JS and isolated CSS IDs', () => {
  const defs = buildScriptDefinitions(
    [
      { id: 'site_a', origin: 'https://a.example', js: 'site_a.js', css: 'site_a.css' },
      { id: 'site_b', origin: 'http://b.example', css: 'site_b.css' },
    ],
    ['https://a.example', 'https://a.example:8443', 'http://b.example:3000'],
  );

  assert.deepEqual(defs, [
    {
      id: 'site_a:js',
      js: ['site_a.js'],
      matches: ['https://a.example/*'],
      excludeMatches: ['https://a.example:443/*', 'https://a.example:8443/*'],
      allFrames: true,
      runAt: 'document_start',
      world: 'MAIN',
      persistAcrossSessions: true,
    },
    {
      id: 'site_a:css',
      css: ['site_a.css'],
      matches: ['https://a.example/*'],
      excludeMatches: ['https://a.example:443/*', 'https://a.example:8443/*'],
      allFrames: true,
      runAt: 'document_start',
      persistAcrossSessions: true,
    },
    {
      id: 'site_b:css',
      css: ['site_b.css'],
      matches: ['http://b.example/*'],
      excludeMatches: ['http://b.example:3000/*'],
      allFrames: true,
      runAt: 'document_start',
      persistAcrossSessions: true,
    },
  ]);
});

test('syncSiteScripts registers new IDs, updates existing IDs, and removes stale IDs', async () => {
  const registered = new Map([
    ['stale:js', { id: 'stale:js', matches: ['http://old.example/*'], excludeMatches: [] }],
    ['site_a:js', { id: 'site_a:js', matches: ['http://a.example/*'], excludeMatches: [] }],
  ]);
  const calls = { unregister: [], update: [], register: [] };
  const api = {
    declarativeNetRequest: {
      async getDynamicRules() {
        return [
          {
            id: 1,
            priority: 100,
            action: { type: 'allowAllRequests' },
            condition: { urlFilter: '|http://a.example:8080/', resourceTypes: ['main_frame'] },
          },
          {
            id: 2,
            priority: 1,
            action: { type: 'block' },
            condition: { urlFilter: '|http://ignored.example/', resourceTypes: ['image'] },
          },
        ];
      },
    },
    scripting: {
      async getRegisteredContentScripts() {
        return [...registered.values()];
      },
      async unregisterContentScripts({ ids }) {
        calls.unregister.push(ids);
        for (const id of ids) registered.delete(id);
      },
      async updateContentScripts(defs) {
        calls.update.push(defs);
        for (const def of defs) registered.set(def.id, def);
      },
      async registerContentScripts(defs) {
        calls.register.push(defs);
        for (const def of defs) registered.set(def.id, def);
      },
    },
  };

  const result = await syncSiteScripts(
    [{ id: 'site_a', origin: 'http://a.example', js: 'site_a.js', css: 'site_a.css' }],
    api,
  );

  assert.deepEqual(result, {
    pausedOrigins: ['http://a.example:8080'],
    registered: ['site_a:js', 'site_a:css'],
    removed: ['stale:js'],
  });
  assert.deepEqual(calls.unregister, [['stale:js']]);
  assert.equal(calls.update.length, 1);
  assert.equal(calls.update[0][0].id, 'site_a:js');
  assert.deepEqual(calls.update[0][0].excludeMatches, ['http://a.example:8080/*']);
  assert.equal(calls.register.length, 1);
  assert.equal(calls.register[0][0].id, 'site_a:css');
  assert.equal('world' in calls.register[0][0], false);
  assert.deepEqual(calls.register[0][0].excludeMatches, ['http://a.example:8080/*']);
});

test('the element hiding script runs on every http(s) page except paused origins', () => {
  const sites = [{ id: 'site_a', origin: 'https://a.example', css: 'site_a.css' }];
  const paused = ['https://b.example', 'http://c.example:8080', 'https://a.example'];
  assert.deepEqual(buildScriptDefinitions(sites, paused).map((def) => def.id), ['site_a:css']);
  const defs = buildScriptDefinitions(sites, paused, { cosmetic: true });
  assert.deepEqual(defs.map((def) => def.id), ['cosmetic', 'site_a:css']);
  assert.deepEqual(defs[0], {
    id: 'cosmetic',
    js: ['cosmetic-content.js'],
    matches: ['http://*/*', 'https://*/*'],
    excludeMatches: ['http://c.example:8080/*', 'https://a.example:443/*', 'https://b.example:443/*'],
    allFrames: true,
    runAt: 'document_start',
    persistAcrossSessions: true,
  });
  assert.equal('world' in defs[0], false, 'isolated world');
});
