import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { cleanJson } from '../../../../runtime/cleaners/json-cleaner.js';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Reference minimal predicate required by Trade Me (`Conclusion ②`):
 * removes array items whose own property `rule.field` is a non-null plain object.
 * Preserves immutability and returns original `input` reference on miss or type mismatch.
 */
function cleanJsonByOwnObjectField(input, rule) {
  let current = input;
  for (const segment of rule.path) {
    if (!isPlainObject(current) || !Object.hasOwn(current, segment)) return input;
    current = current[segment];
  }
  if (!Array.isArray(current)) return input;

  let filtered = null;
  for (let i = 0; i < current.length; i += 1) {
    const item = current[i];
    const matched =
      isPlainObject(item) &&
      Object.hasOwn(item, rule.field) &&
      isPlainObject(item[rule.field]);
    if (matched) {
      if (filtered === null) filtered = current.slice(0, i);
    } else if (filtered !== null) {
      filtered.push(item);
    }
  }
  if (filtered === null) return input;

  const ancestors = [];
  current = input;
  for (const segment of rule.path) {
    ancestors.push(current);
    current = current[segment];
  }
  let next = filtered;
  for (let i = rule.path.length - 1; i >= 0; i -= 1) {
    next = { ...ancestors[i], [rule.path[i]]: next };
  }
  return next;
}

/**
 * Reference minimal `Response.body` ReadableStream JSON cleaner (simulating Angular FetchBackend's
 * `response.body.getReader()` consumption path) with fail-open pass-through on any parse/type error.
 */
function wrapJsonReadableStream(rawStream, rule) {
  return new ReadableStream({
    async start(controller) {
      const reader = rawStream.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            chunks.push(value);
            total += value.byteLength;
          }
        }
      } catch (err) {
        controller.error(err);
        return;
      }

      const combined = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        combined.set(c, offset);
        offset += c.byteLength;
      }

      let outBytes = combined;
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(combined);
        const parsed = JSON.parse(text);
        const cleaned = cleanJsonByOwnObjectField(parsed, rule);
        if (cleaned !== parsed) {
          outBytes = new TextEncoder().encode(JSON.stringify(cleaned));
        }
      } catch {
        // Fail-open: emit original bytes unchanged on invalid UTF-8 / invalid JSON / cleaner error
        outBytes = combined;
      }

      if (outBytes.byteLength > 0) {
        controller.enqueue(outBytes);
      }
      controller.close();
    },
  });
}

async function readStreamToBytes(stream) {
  const reader = stream.getReader();
  const parts = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    total += value.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    merged.set(p, offset);
    offset += p.byteLength;
  }
  return merged;
}

const input = JSON.parse(await readFile(new URL('./input.json', import.meta.url), 'utf8'));
const expected = JSON.parse(await readFile(new URL('./expected.json', import.meta.url), 'utf8'));
const domHtml = await readFile(new URL('./dom-fixture.html', import.meta.url), 'utf8');
const rule = { path: ['List'], field: 'Sponsored' };

// 1. Prove current cleanJson cannot express own-object-property presence
assert.throws(
  () => cleanJson(input, { path: ['List'], field: 'Sponsored', equals: {} }),
  TypeError,
  'Current cleanJson must reject non-scalar equals',
);
assert.equal(
  cleanJson(input, { path: ['List'], field: 'Sponsored', equals: true }),
  input,
  'Scalar equals: true does not match Trade Me Sponsored object payload',
);

// 2. Verify sanitized laptop fixture: input.json -> expected.json
const cleaned = cleanJsonByOwnObjectField(input, rule);
assert.notEqual(cleaned, input);
assert.deepEqual(cleaned, expected);
assert.equal(input.List.length, 5, 'Original input must not be mutated');
assert.equal(cleaned.List.length, 4, 'Only Sponsored item 100001 should be removed');
assert.deepEqual(
  cleaned.List.map((item) => item.ListingId),
  [100002, 100003, 100004, 100005],
  'Remaining organic items (including PromotionId=2, IsFeatured, IsSuperFeatured) keep exact order',
);
assert.equal(cleanJsonByOwnObjectField(cleaned, rule), cleaned, 'Second pass must be idempotent');

// 3. Verify multi-sponsored interleaved pattern (observed on iphone query)
const iphoneStyle = {
  Page: 1,
  PageSize: 58,
  List: [
    { ListingId: 200001, PromotionId: 1, Sponsored: { TopSortProductId: 'p1', TopSortResolveBidId: 'b1', TopSortUniqueId: 'u1' } },
    { ListingId: 200002, PromotionId: 2 },
    { ListingId: 200003, PromotionId: 1 },
    { ListingId: 200004, PromotionId: 1, Sponsored: { TopSortProductId: 'p2', TopSortResolveBidId: 'b2', TopSortUniqueId: 'u2' } },
    { ListingId: 200005, PromotionId: 1 },
  ],
};
const iphoneCleaned = cleanJsonByOwnObjectField(iphoneStyle, rule);
assert.deepEqual(
  iphoneCleaned.List.map((item) => item.ListingId),
  [200002, 200003, 200005],
);

// 4. Negative controls (false-positive guards) & fail-open pass-through
const inheritedSponsored = Object.create({ Sponsored: { TopSortProductId: 'proto' } });
inheritedSponsored.ListingId = 300006;

const negativeControls = {
  List: [
    { ListingId: 300001, Sponsored: null },
    { ListingId: 300002, Sponsored: false },
    { ListingId: 300003, Sponsored: true },
    { ListingId: 300004, Sponsored: 'Sponsored' },
    { ListingId: 300005, Sponsored: ['topsort'] },
    inheritedSponsored,
    { ListingId: 300007, Title: 'Sponsored style case (not an ad)', PromotionId: 2, IsFeatured: true, IsSuperFeatured: true },
  ],
};
assert.equal(
  cleanJsonByOwnObjectField(negativeControls, rule),
  negativeControls,
  'Non-object, null, primitive, array, inherited Sponsored, and IsFeatured items must pass through unchanged',
);

for (const malformed of [null, {}, { List: null }, { List: 'not-array' }]) {
  assert.equal(cleanJsonByOwnObjectField(malformed, rule), malformed);
}

// 5. ReadableStream (Response.body.getReader()) simulation: valid JSON & fail-open malformed JSON
const jsonResponse = new Response(JSON.stringify(input), {
  headers: { 'content-type': 'application/json' },
});
const cleanedBytes = await readStreamToBytes(wrapJsonReadableStream(jsonResponse.body, rule));
assert.deepEqual(JSON.parse(new TextDecoder().decode(cleanedBytes)), expected);

const brokenPayload = '{"List":[{"ListingId":100001,"Sponsored":{';
const brokenResponse = new Response(brokenPayload, {
  headers: { 'content-type': 'application/json' },
});
const passThroughBytes = await readStreamToBytes(wrapJsonReadableStream(brokenResponse.body, rule));
assert.equal(
  new TextDecoder().decode(passThroughBytes),
  brokenPayload,
  'Malformed JSON stream must pass through byte-for-byte unchanged',
);

// 6. Sanitization & DOM fixture ID consistency checks
assert.ok(domHtml.includes('/listing/100001'), 'DOM fixture must contain sponsored substitute ID 100001');
assert.ok(domHtml.includes('/listing/100002'), 'DOM fixture must contain normal organic substitute ID 100002');
assert.ok(domHtml.includes('/listing/100004'), 'DOM fixture must contain IsFeatured organic substitute ID 100004');
assert.ok(!domHtml.includes('rsqid='), 'DOM fixture must not contain tracking query params');
assert.ok(domHtml.includes('tm-sponsored-listings-tag'), 'DOM fixture must preserve sponsored tag');

console.log('PASS: Trade Me offline fixture, stream-reader reference, negative controls, and sanitization checks (6/6)');
