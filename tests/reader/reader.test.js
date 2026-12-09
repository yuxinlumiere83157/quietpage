import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { bundleReader, normalizeSiteRule } from '../../build.mjs';

const readerUrl = new URL('../../runtime/reader.js', import.meta.url);
const cleanerUrl = new URL('../../runtime/cleaners/json-cleaner.js', import.meta.url);
const shadowFilterUrl = new URL('../../runtime/cleaners/shadow-card-filter.js', import.meta.url);
const demoRuleUrl = new URL('../../rules/demo.json', import.meta.url);

const [readerSource, cleanerSource, shadowFilterSource, demoSite] = await Promise.all([
  readFile(readerUrl, 'utf8'),
  readFile(cleanerUrl, 'utf8'),
  readFile(shadowFilterUrl, 'utf8'),
  readFile(demoRuleUrl, 'utf8').then(JSON.parse),
]);

const originalJsonDescriptor = Object.getOwnPropertyDescriptor(Response.prototype, 'json');

function installReader(t, { site = demoSite, origin = site.origin } = {}) {
  const beforeJson = Object.getOwnPropertyDescriptor(Response.prototype, 'json');
  const hadLocation = Object.hasOwn(globalThis, 'location');
  const beforeLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const bundled = bundleReader(readerSource, cleanerSource, structuredClone(site), shadowFilterSource);

  Object.defineProperty(globalThis, 'location', {
    value: { origin },
    configurable: true,
    writable: true,
  });

  t.after(() => {
    Object.defineProperty(Response.prototype, 'json', beforeJson);
    if (hadLocation) {
      Object.defineProperty(globalThis, 'location', beforeLocation);
    } else {
      delete globalThis.location;
    }
  });

  vm.runInThisContext(bundled, { filename: 'dist-demo/demo.js' });
  return { bundled };
}

function createRawResponse(body, url, init = { headers: { 'content-type': 'application/json' } }) {
  const response = new Response(body, init);
  if (url !== undefined) {
    Object.defineProperty(response, 'url', {
      value: url,
      configurable: true,
    });
  }
  return response;
}

function createJsonResponse(value, url, init) {
  return createRawResponse(JSON.stringify(value), url, init);
}

test('exact URL match removes only items with type === "ad" and preserves order and metadata', async (t) => {
  installReader(t);

  const payload = {
    meta: { page: 1, source: 'feed' },
    items: [
      { id: 1, type: 'story' },
      { id: 2, type: 'ad' },
      { id: 3, type: 'video' },
      { id: 4, type: 'AD' },
      { id: 5, type: 'ad-banner' },
      { id: 6, type: 'ad' },
      { id: 7 },
      null,
      'ad',
      { id: 8, type: 'article' },
    ],
  };

  const response = createJsonResponse(payload, `${demoSite.origin}${demoSite.jsonPath}`);
  const data = await response.json();

  assert.deepEqual(data, {
    meta: { page: 1, source: 'feed' },
    items: [
      { id: 1, type: 'story' },
      { id: 3, type: 'video' },
      { id: 4, type: 'AD' },
      { id: 5, type: 'ad-banner' },
      { id: 7 },
      null,
      'ad',
      { id: 8, type: 'article' },
    ],
  });
});

test('exact URL match returns empty items array when all items are ads', async (t) => {
  installReader(t);

  const response = createJsonResponse(
    { items: [{ id: 1, type: 'ad' }, { id: 2, type: 'ad' }] },
    `${demoSite.origin}${demoSite.jsonPath}`,
  );
  const data = await response.json();

  assert.deepEqual(data, { items: [] });
});

test('pathname match cleans URLs with query strings or fragments', async (t) => {
  installReader(t);

  const payload = {
    items: [
      { id: 1, type: 'story' },
      { id: 2, type: 'ad' },
      { id: 3, type: 'news' },
    ],
  };

  const matchedUrls = [
    `${demoSite.origin}${demoSite.jsonPath}?page=2`,
    `${demoSite.origin}${demoSite.jsonPath}?page=2&cursor=abc#top`,
    `${demoSite.origin}${demoSite.jsonPath}#feed`,
  ];

  for (const url of matchedUrls) {
    const response = createJsonResponse(payload, url);
    const data = await response.json();
    assert.deepEqual(data, {
      items: [
        { id: 1, type: 'story' },
        { id: 3, type: 'news' },
      ],
    });
  }
});

test('other paths and non-matching origins with the same JSON structure keep original items untouched', async (t) => {
  installReader(t);

  const payload = {
    items: [
      { id: 1, type: 'story' },
      { id: 2, type: 'ad' },
      { id: 3, type: 'news' },
    ],
  };

  const unmatchedUrls = [
    `${demoSite.origin}/normal.json`,
    `${demoSite.origin}/api${demoSite.jsonPath}`,
    `${demoSite.origin}${demoSite.jsonPath}/extra`,
    `${demoSite.origin}:8080${demoSite.jsonPath}`,
    `http://filter-demo.localhost.evil.test${demoSite.jsonPath}`,
    `http://other.localhost${demoSite.jsonPath}`,
    `https://filter-demo.localhost${demoSite.jsonPath}`,
    '',
    undefined,
  ];

  for (const url of unmatchedUrls) {
    const response = createJsonResponse(payload, url);
    const data = await response.json();
    assert.deepEqual(data, payload, `expected untouched payload for url=${String(url)}`);
  }
});

test('empty array on matched URL is preserved', async (t) => {
  installReader(t);

  const response = createJsonResponse(
    { items: [], total: 0 },
    `${demoSite.origin}${demoSite.jsonPath}`,
  );
  const data = await response.json();

  assert.deepEqual(data, { items: [], total: 0 });
});

test('non-array items field or non-object JSON values on matched URL are returned unchanged', async (t) => {
  installReader(t);

  const matchedUrl = `${demoSite.origin}${demoSite.jsonPath}`;
  const samples = [
    { items: 'not-an-array' },
    { items: { type: 'ad' } },
    { items: null },
    { items: 123 },
    { other: [{ type: 'ad' }] },
    null,
    'plain-string',
    42,
    true,
    [{ type: 'ad' }, { type: 'story' }],
  ];

  for (const sample of samples) {
    const response = createJsonResponse(sample, matchedUrl);
    const data = await response.json();
    assert.deepEqual(data, sample);
  }
});

test('invalid JSON rejects with SyntaxError on both matched and unmatched URLs', async (t) => {
  installReader(t);

  const matchedInvalid = createRawResponse('{invalid json', `${demoSite.origin}${demoSite.jsonPath}`);
  await assert.rejects(() => matchedInvalid.json(), SyntaxError);

  const matchedEmpty = createRawResponse('', `${demoSite.origin}${demoSite.jsonPath}`);
  await assert.rejects(() => matchedEmpty.json(), SyntaxError);

  const unmatchedInvalid = createRawResponse('{invalid json', `${demoSite.origin}/normal.json`);
  await assert.rejects(() => unmatchedInvalid.json(), SyntaxError);
});

test('already consumed response rejects with TypeError on both matched and unmatched URLs', async (t) => {
  installReader(t);

  const matchedRes = createJsonResponse(
    { items: [{ id: 1, type: 'ad' }, { id: 2, type: 'story' }] },
    `${demoSite.origin}${demoSite.jsonPath}`,
  );
  await matchedRes.text();
  assert.equal(matchedRes.bodyUsed, true);
  await assert.rejects(() => matchedRes.json(), TypeError);

  const matchedSecondJson = createJsonResponse(
    { items: [{ id: 1, type: 'ad' }, { id: 2, type: 'story' }] },
    `${demoSite.origin}${demoSite.jsonPath}`,
  );
  assert.deepEqual(await matchedSecondJson.json(), { items: [{ id: 2, type: 'story' }] });
  await assert.rejects(() => matchedSecondJson.json(), TypeError);

  const unmatchedRes = createJsonResponse(
    { items: [{ id: 1, type: 'ad' }] },
    `${demoSite.origin}/normal.json`,
  );
  await unmatchedRes.text();
  assert.equal(unmatchedRes.bodyUsed, true);
  await assert.rejects(() => unmatchedRes.json(), TypeError);
});

test('wrapper preserves prototype descriptor flags and restores original Response.prototype.json between cases', async (t) => {
  assert.equal(Response.prototype.json, originalJsonDescriptor.value);

  installReader(t, {
    site: { ...demoSite, jsonPath: '/custom.json' },
    origin: 'http://custom.localhost',
  });

  const wrappedDescriptor = Object.getOwnPropertyDescriptor(Response.prototype, 'json');
  assert.notEqual(wrappedDescriptor.value, originalJsonDescriptor.value);
  assert.equal(wrappedDescriptor.enumerable, originalJsonDescriptor.enumerable);
  assert.equal(wrappedDescriptor.configurable, originalJsonDescriptor.configurable);
  assert.equal(wrappedDescriptor.writable, originalJsonDescriptor.writable);
  assert.equal(wrappedDescriptor.value.name, 'json');

  const response = createJsonResponse(
    { items: [{ id: 1, type: 'ad' }, { id: 2, type: 'keep' }] },
    'http://custom.localhost/custom.json',
  );
  assert.deepEqual(await response.json(), { items: [{ id: 2, type: 'keep' }] });
});

test('previous test restored Response.prototype.json cleanly', () => {
  const currentDescriptor = Object.getOwnPropertyDescriptor(Response.prototype, 'json');
  assert.deepEqual(currentDescriptor, originalJsonDescriptor);
});

test('nested path data.items is cleaned via shared cleaner using arrayKey or arrayPath', async (t) => {
  for (const override of [{ arrayKey: 'data.items' }, { arrayPath: ['data', 'items'] }]) {
    await t.test(JSON.stringify(override), async (st) => {
      installReader(st, { site: { ...demoSite, ...override } });

      const payload = {
        meta: { page: 2 },
        data: {
          cursor: 'next',
          other: [{ id: 99, type: 'ad' }],
          items: [
            { id: 1, type: 'story' },
            { id: 2, type: 'ad' },
            { id: 3, type: 'AD' },
            { id: 4, type: 'video' },
          ],
        },
      };

      const response = createJsonResponse(payload, `${demoSite.origin}${demoSite.jsonPath}`);
      const data = await response.json();

      assert.deepEqual(data, {
        meta: { page: 2 },
        data: {
          cursor: 'next',
          other: [{ id: 99, type: 'ad' }],
          items: [
            { id: 1, type: 'story' },
            { id: 3, type: 'AD' },
            { id: 4, type: 'video' },
          ],
        },
      });
    });
  }
});

test('no-match response on matched URL returns the exact original parsed object reference', async (t) => {
  const parsed = {
    meta: { page: 1 },
    data: {
      items: [
        { id: 1, type: 'story' },
        { id: 2, type: 'news' },
      ],
    },
  };

  const FakeResponse = {
    prototype: {
      json() {
        return Promise.resolve(parsed);
      },
    },
  };

  const bundled = bundleReader(readerSource, cleanerSource, {
    ...demoSite,
    arrayKey: 'data.items',
  });
  const context = vm.createContext({
    location: { origin: demoSite.origin },
    Response: FakeResponse,
  });
  vm.runInContext(bundled, context, { filename: 'dist-demo/demo.js' });

  const result = await FakeResponse.prototype.json.call({
    url: `${demoSite.origin}${demoSite.jsonPath}`,
  });
  assert.equal(result, parsed);
});

test('bundled demo reader embeds shared json-cleaner without ESM syntax or global leaks', (t) => {
  const { bundled } = installReader(t);

  assert.match(bundled, /function cleanJson\(/);
  assert.doesNotMatch(bundled, /\bexport\s+function\s+cleanJson\b/);
  assert.doesNotMatch(bundled, /\/\* CLEANER \*\//);
  assert.doesNotMatch(bundled, /= SITE;/);
  assert.equal('cleanJson' in globalThis, false);
  assert.equal('SITE' in globalThis, false);
});

test('Proxy wrapper conceals injected source from Function.prototype.toString', (t) => {
  installReader(t);

  const ownStr = Response.prototype.json.toString();
  const fnStr = Function.prototype.toString.call(Response.prototype.json);

  assert.match(ownStr, /\[native code\]/);
  assert.match(fnStr, /\[native code\]/);
  assert.doesNotMatch(ownStr, /cleanJson/);
  assert.doesNotMatch(fnStr, /cleanJson/);
});

test('hook falls back to original parsed data if cleaning throws', async () => {
  const parsed = {};
  Object.defineProperty(parsed, 'items', {
    enumerable: true,
    get() {
      throw new Error('hostile getter');
    },
  });

  const FakeResponse = {
    prototype: {
      json() {
        return Promise.resolve(parsed);
      },
    },
  };

  const bundled = bundleReader(readerSource, cleanerSource, demoSite);
  const context = vm.createContext({
    location: { origin: demoSite.origin },
    Response: FakeResponse,
  });
  vm.runInContext(bundled, context, { filename: 'dist-demo/demo.js' });

  const result = await FakeResponse.prototype.json.call({
    url: `${demoSite.origin}${demoSite.jsonPath}?from=test`,
  });
  assert.equal(result, parsed);
});

test('multi-endpoint jsonRules cleans multiple paths and multiple rules per path', async (t) => {
  installReader(t, {
    origin: 'https://feed.example',
    site: {
      id: 'multi',
      origin: 'https://feed.example',
      jsonRules: [
        { path: '/api/feed', arrayPath: ['data', 'cards'], field: 'kind', equals: 'ad' },
        { path: '/api/feed', arrayPath: ['data', 'cards'], field: 'kind', equals: 'sponsored' },
        { path: '/api/search', arrayPath: ['results'], field: 'label', equals: 'Promoted Content' },
      ],
    },
  });

  const feedRes = createJsonResponse(
    {
      data: {
        cards: [
          { id: 1, kind: 'post' },
          { id: 2, kind: 'ad' },
          { id: 3, kind: 'sponsored' },
          { id: 4, kind: 'video' },
        ],
      },
    },
    'https://feed.example/api/feed?cursor=10',
  );
  assert.deepEqual(await feedRes.json(), {
    data: {
      cards: [
        { id: 1, kind: 'post' },
        { id: 4, kind: 'video' },
      ],
    },
  });

  const searchRes = createJsonResponse(
    {
      results: [
        { id: 'a', label: 'Organic' },
        { id: 'b', label: 'Promoted Content' },
      ],
    },
    'https://feed.example/api/search?q=laptop',
  );
  assert.deepEqual(await searchRes.json(), {
    results: [{ id: 'a', label: 'Organic' }],
  });
});

test('real-world MSN fixture cleans cross-origin assets.msn.com tiles using boolean isAd and slash path segment', async (t) => {
  const [msnInput, msnExpected] = await Promise.all([
    readFile(new URL('../fixtures/sites/msn/input.json', import.meta.url), 'utf8').then(JSON.parse),
    readFile(new URL('../fixtures/sites/msn/expected.json', import.meta.url), 'utf8').then(JSON.parse),
  ]);

  const normalizedMsnRule = normalizeSiteRule(
    JSON.parse(await readFile(new URL('../../rules/msn.json', import.meta.url), 'utf8')),
    'msn.json',
  );

  installReader(t, {
    origin: 'https://www.msn.com',
    site: normalizedMsnRule,
  });

  const apiUrl =
    'https://assets.msn.com/resolver/api/resolve/v3/config/?expType=AppConfig&apptype=homePage';
  const response = createJsonResponse(msnInput, apiUrl);
  const cleaned = await response.json();
  assert.deepEqual(cleaned, msnExpected);

  // Exercise both observed config keys using the same sanitized shortcut sample.
  const defaults = 'MeStripeWC/default';
  const waterfall = 'MeStripeWC/waterfall';
  const mixed = {configs: {...msnInput.configs, [waterfall]: msnInput.configs[defaults],
    unrelated: msnInput.configs[defaults]}};
  const both = await createJsonResponse(mixed, apiUrl).json();
  assert.deepEqual(both.configs[waterfall], msnExpected.configs[defaults]);
  assert.deepEqual(both.configs[defaults], msnExpected.configs[defaults]);
  assert.deepEqual(both.configs.unrelated, msnInput.configs[defaults]);

  // Already-clean payload stays untouched
  const cleanResponse = createJsonResponse(msnExpected, apiUrl);
  assert.deepEqual(await cleanResponse.json(), msnExpected);
});
