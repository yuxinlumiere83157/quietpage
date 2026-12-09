import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanJson } from '../../runtime/cleaners/json-cleaner.js';

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  Object.freeze(value);
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return value;
}

test('top-level path ["items"] removes matching objects and preserves order, references, and metadata', () => {
  const meta = { page: 1, source: 'feed' };
  const keep1 = { id: 1, type: 'story' };
  const ad1 = { id: 2, type: 'ad' };
  const keep2 = { id: 3, type: 'video' };
  const ad2 = { id: 4, type: 'ad' };
  const input = {
    meta,
    total: 4,
    items: [keep1, ad1, keep2, ad2],
  };

  const rule = { path: ['items'], field: 'type', equals: 'ad' };
  const result = cleanJson(input, rule);

  assert.notEqual(result, input);
  assert.notEqual(result.items, input.items);
  assert.equal(result.meta, meta);
  assert.equal(result.total, 4);
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0], keep1);
  assert.equal(result.items[1], keep2);

  // Original input is not mutated
  assert.equal(input.items.length, 4);
  assert.equal(input.items[1], ad1);
  assert.equal(input.items[3], ad2);
});

test('nested path ["data", "items"] copies only changed array and its ancestors', () => {
  const meta = { requestId: 'req-1' };
  const paging = { cursor: 'next-2' };
  const untouchedList = [{ id: 99, type: 'ad' }];
  const keep1 = { id: 1, type: 'article' };
  const ad = { id: 2, type: 'ad' };
  const keep2 = { id: 3, type: 'photo' };
  const input = {
    meta,
    data: {
      paging,
      untouchedList,
      items: [keep1, ad, keep2],
    },
  };

  const rule = { path: ['data', 'items'], field: 'type', equals: 'ad' };
  const result = cleanJson(input, rule);

  // Ancestors and changed array are copied
  assert.notEqual(result, input);
  assert.notEqual(result.data, input.data);
  assert.notEqual(result.data.items, input.data.items);

  // Sibling metadata and untouched branches keep exact references
  assert.equal(result.meta, meta);
  assert.equal(result.data.paging, paging);
  assert.equal(result.data.untouchedList, untouchedList);

  // Kept items preserve order and references
  assert.equal(result.data.items.length, 2);
  assert.equal(result.data.items[0], keep1);
  assert.equal(result.data.items[1], keep2);

  // Original input is untouched
  assert.equal(input.data.items.length, 3);
  assert.equal(input.data.items[1], ad);
});

test('returns original input reference when no items match', () => {
  const input = {
    meta: { page: 1 },
    data: {
      items: [
        { id: 1, type: 'story' },
        { id: 2, type: 'news' },
      ],
    },
  };

  const result = cleanJson(input, { path: ['data', 'items'], field: 'type', equals: 'ad' });
  assert.equal(result, input);
});

test('empty array returns original input reference for both top-level and nested paths', () => {
  const topLevel = { items: [], total: 0 };
  assert.equal(
    cleanJson(topLevel, { path: ['items'], field: 'type', equals: 'ad' }),
    topLevel,
  );

  const nested = { data: { items: [], total: 0 }, meta: { ok: true } };
  assert.equal(
    cleanJson(nested, { path: ['data', 'items'], field: 'type', equals: 'ad' }),
    nested,
  );
});

test('all-ad array returns a new structure with an empty array and preserves metadata', () => {
  const meta = { page: 2 };
  const input = {
    meta,
    data: {
      items: [
        { id: 1, type: 'ad' },
        { id: 2, type: 'ad' },
      ],
    },
  };

  const result = cleanJson(input, { path: ['data', 'items'], field: 'type', equals: 'ad' });

  assert.notEqual(result, input);
  assert.notEqual(result.data, input.data);
  assert.equal(result.meta, meta);
  assert.deepEqual(result.data.items, []);
  assert.equal(input.data.items.length, 2);
});

test('similar-but-not-equal values and inherited properties are not removed', () => {
  const inherited = Object.create({ type: 'ad' });
  inherited.id = 10;

  const coerceObj = { id: 11, type: { toString: () => 'ad' } };
  const keptItems = [
    { id: 1, type: 'AD' },
    { id: 2, type: ' ad' },
    { id: 3, type: 'ad ' },
    { id: 4, type: 'ad-banner' },
    { id: 5, type: '' },
    { id: 6, type: null },
    { id: 7, type: undefined },
    { id: 8, type: 123 },
    { id: 9, type: true },
    inherited,
    coerceObj,
    { id: 12, type: ['ad'] },
    { id: 13 },
    'ad',
    42,
    ['ad'],
  ];

  // When only similar-but-not-equal values exist, original input reference is returned
  const noMatchInput = { items: keptItems };
  assert.equal(
    cleanJson(noMatchInput, { path: ['items'], field: 'type', equals: 'ad' }),
    noMatchInput,
  );

  // When mixed with an exact match, only the exact match is removed and all others keep references
  const exactAd = { id: 99, type: 'ad' };
  const mixedInput = { items: [...keptItems, exactAd] };
  const cleaned = cleanJson(mixedInput, { path: ['items'], field: 'type', equals: 'ad' });

  assert.notEqual(cleaned, mixedInput);
  assert.equal(cleaned.items.length, keptItems.length);
  for (let i = 0; i < keptItems.length; i += 1) {
    assert.equal(cleaned.items[i], keptItems[i]);
  }
});

test('handles null at root, intermediate path, target path, and inside array', () => {
  const topRule = { path: ['items'], field: 'type', equals: 'ad' };
  const nestedRule = { path: ['data', 'items'], field: 'type', equals: 'ad' };

  assert.equal(cleanJson(null, topRule), null);
  assert.equal(cleanJson(null, nestedRule), null);

  const nullIntermediate = { data: null };
  assert.equal(cleanJson(nullIntermediate, nestedRule), nullIntermediate);

  const nullTarget = { data: { items: null } };
  assert.equal(cleanJson(nullTarget, nestedRule), nullTarget);

  const onlyNulls = { items: [null, null] };
  assert.equal(cleanJson(onlyNulls, topRule), onlyNulls);

  const mixedWithNull = {
    data: {
      items: [null, { id: 1, type: 'ad' }, { id: 2, type: 'story' }, null],
    },
  };
  const cleaned = cleanJson(mixedWithNull, nestedRule);
  assert.notEqual(cleaned, mixedWithNull);
  assert.deepEqual(cleaned, {
    data: {
      items: [null, { id: 2, type: 'story' }, null],
    },
  });
  assert.equal(cleaned.data.items[1], mixedWithNull.data.items[2]);
});

test('missing path or changed field types return original input reference', () => {
  const nestedRule = { path: ['data', 'items'], field: 'type', equals: 'ad' };
  const samples = [
    undefined,
    'plain-string',
    123,
    true,
    [{ type: 'ad' }],
    {},
    { other: [{ type: 'ad' }] },
    { data: 'not-an-object' },
    { data: 42 },
    { data: [{ items: [{ type: 'ad' }] }] },
    { data: {} },
    { data: { items: 'not-an-array' } },
    { data: { items: { type: 'ad' } } },
    { data: { items: 0 } },
  ];

  for (const sample of samples) {
    assert.equal(cleanJson(sample, nestedRule), sample);
  }
});

test('repeated cleaning is idempotent and returns same reference on second pass', () => {
  const rule = { path: ['data', 'items'], field: 'type', equals: 'ad' };
  const input = {
    meta: { page: 1 },
    data: {
      items: [
        { id: 1, type: 'story' },
        { id: 2, type: 'ad' },
        { id: 3, type: 'video' },
      ],
    },
  };

  const once = cleanJson(input, rule);
  const twice = cleanJson(once, rule);

  assert.notEqual(once, input);
  assert.equal(twice, once);
  assert.deepEqual(once, {
    meta: { page: 1 },
    data: {
      items: [
        { id: 1, type: 'story' },
        { id: 3, type: 'video' },
      ],
    },
  });
});

test('deeply frozen input does not throw and preserves immutability', () => {
  const rule = { path: ['data', 'items'], field: 'type', equals: 'ad' };

  const frozenWithMatch = deepFreeze({
    meta: { page: 1 },
    data: {
      extra: { flag: true },
      items: [
        { id: 1, type: 'story' },
        { id: 2, type: 'ad' },
        { id: 3, type: 'article' },
      ],
    },
  });

  const cleaned = cleanJson(frozenWithMatch, rule);
  assert.notEqual(cleaned, frozenWithMatch);
  assert.notEqual(cleaned.data, frozenWithMatch.data);
  assert.equal(cleaned.meta, frozenWithMatch.meta);
  assert.equal(cleaned.data.extra, frozenWithMatch.data.extra);
  assert.equal(cleaned.data.items.length, 2);
  assert.equal(cleaned.data.items[0], frozenWithMatch.data.items[0]);
  assert.equal(cleaned.data.items[1], frozenWithMatch.data.items[2]);
  assert.equal(frozenWithMatch.data.items.length, 3);

  const frozenNoMatch = deepFreeze({
    data: {
      items: [{ id: 1, type: 'story' }],
    },
  });
  assert.equal(cleanJson(frozenNoMatch, rule), frozenNoMatch);
});

test('supports boolean and finite number equals strictly without type coercion', () => {
  const input = {
    tiles: [
      { id: 1, isAd: true },
      { id: 2, isAd: false },
      { id: 3, isAd: 'true' },
      { id: 4, isAd: 1 },
      { id: 5 },
    ],
  };

  const boolResult = cleanJson(input, { path: ['tiles'], field: 'isAd', equals: true });
  assert.deepEqual(boolResult, {
    tiles: [
      { id: 2, isAd: false },
      { id: 3, isAd: 'true' },
      { id: 4, isAd: 1 },
      { id: 5 },
    ],
  });

  const numResult = cleanJson(input, { path: ['tiles'], field: 'isAd', equals: 1 });
  assert.deepEqual(numResult, {
    tiles: [
      { id: 1, isAd: true },
      { id: 2, isAd: false },
      { id: 3, isAd: 'true' },
      { id: 5 },
    ],
  });
});

test('rejects invalid rule definitions with TypeError', () => {
  const input = { items: [] };
  const invalidRules = [
    null,
    undefined,
    'items',
    { path: [], field: 'type', equals: 'ad' },
    { path: 'items', field: 'type', equals: 'ad' },
    { path: [''], field: 'type', equals: 'ad' },
    { path: ['data', 1], field: 'type', equals: 'ad' },
    { path: ['items'], field: '', equals: 'ad' },
    { path: ['items'], field: 123, equals: 'ad' },
    { path: ['items'], field: 'type', equals: null },
    { path: ['items'], field: 'type', equals: undefined },
    { path: ['items'], field: 'type', equals: Number.NaN },
    { path: ['items'], field: 'type', equals: Number.POSITIVE_INFINITY },
    { path: ['items'], field: 'type', equals: {} },
    { path: ['items'], field: 'type', equals: ['ad'] },
  ];

  for (const badRule of invalidRules) {
    assert.throws(() => cleanJson(input, badRule), TypeError);
  }
});
