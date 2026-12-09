import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(FIXTURE_DIR, '../../../..');
const EXPECTED_SELECTORS = [
  'div.s-main-slot.s-result-list > div[data-component-type="s-search-result"].AdHolder:has(a.puis-sponsored-label-text)',
  'div.s-main-slot.s-result-list > div.s-result-item.s-widget:not([data-component-type="s-search-result"]):has([data-component-type="s-searchgrid-carousel"]):has(a.s-widget-sponsored-label-text)',
  'div.s-main-slot.s-result-list > div.s-result-item.s-widget:not([data-component-type="s-search-result"]):has([data-component-type="sbv-video-single-product"]):has(span.puis-sponsored-label-text)',
];

const rule = JSON.parse(await readFile(join(REPO_ROOT, 'rules/amazon_au.json'), 'utf8'));
const html = await readFile(join(FIXTURE_DIR, 'dom-fixture.html'), 'utf8');
const notes = await readFile(join(REPO_ROOT, 'docs/sites/amazon-au.md'), 'utf8');

// 1. Candidate selectors match rules/amazon_au.json and pass build.mjs isValidSelector constraints.
assert.deepEqual(rule.hideSelectors, EXPECTED_SELECTORS, 'rules/amazon_au.json hideSelectors must match expected dual-signal selectors');
for (const selector of EXPECTED_SELECTORS) {
  assert.equal(selector, selector.trim());
  assert.equal(/[{};@\r\n]/.test(selector), false, 'Selector must not contain block/control chars');
  assert.equal(selector.includes('/*') || selector.includes('*/'), false);
}
assert.ok(notes.includes(EXPECTED_SELECTORS[0]), 'docs/sites/amazon-au.md must document the search-result selector');

// 2. Sanitization checks: no real Amazon ASINs (B0...), tracking params, cookies, or tokens.
for (const [name, text] of [['dom-fixture.html', html], ['docs/sites/amazon-au.md', notes]]) {
  assert.equal(/\bB0[A-Z0-9]{8}\b/.test(text), false, `${name} must not contain real 10-char B0 ASINs`);
  assert.equal(/[?&](?:qid|xpid|dib|sprefix|crid|rsqid)=/i.test(text), false, `${name} must not contain tracking params`);
  assert.equal(/session[-]id=|ubid[-_]|x[-]main|csrf|tag=|Cookie:/i.test(text), false, `${name} must not contain session cookies or tracking tokens`);
}

// 3. Positive and negative fixture coverage checks.
assert.ok(html.includes('data-asin="TESTASIN001"') && html.includes('data-asin="TESTASIN002"'), 'Must include 2 positive search-result cards');
assert.ok(
  html.includes('MAIN-FEATURED_ASINS_LIST-1') &&
    html.includes('s-searchgrid-carousel') &&
    html.includes('s-widget-sponsored-label-text') &&
    html.includes('/dp/TESTASIN009'),
  'Must include positive Sponsored carousel s-widget',
);
assert.ok(
  html.includes('MAIN-VIDEO_SINGLE_PRODUCT-1') &&
    html.includes('sbv-video-single-product') &&
    html.includes('puis-sponsored-label-text') &&
    html.includes('/dp/TESTASIN010'),
  'Must include positive Sponsored Brands video s-widget',
);
assert.ok(html.includes("Amazon's Choice"), 'Must include Amazon Choice organic negative control');
assert.ok(html.includes('Not Sponsored Review Edition'), 'Must include organic title containing Sponsored');
assert.ok(html.includes('Single-Signal Guard Card (AdHolder Class Only)'), 'Must include AdHolder-only guard');
assert.ok(html.includes('Single-Signal Guard Card (Label Without AdHolder)'), 'Must include label-only guard');
assert.ok(html.includes("Today's deals"), 'Must include out-of-scope s-widget carousel');
assert.ok(html.includes('MAIN-MESSAGING-1') && html.includes('<h2>Results</h2>'), 'Must include normal Results s-widget');
assert.ok(html.includes('MAIN-MESSAGING-2') && html.includes('<h2>More results</h2>'), 'Must include normal More results s-widget');
assert.ok(html.includes('MAIN-RELATED-1') && html.includes('Related searches'), 'Must include normal Related searches s-widget');
assert.ok(html.includes('MAIN-PAGINATION-1') && html.includes('s-pagination-next'), 'Must include normal Pagination s-widget');
assert.ok(html.includes('MAIN-FEEDBACK-1') && html.includes('Need help?'), 'Must include normal Need help? s-widget');
assert.ok(html.includes('MAIN-ORGANIC_CAROUSEL-1') && html.includes('/dp/TESTASIN011'), 'Must include unlabelled s-searchgrid-carousel guard');
assert.ok(html.includes('MAIN-ORGANIC_VIDEO-1') && html.includes('/dp/TESTASIN012'), 'Must include unlabelled sbv-video-single-product guard');
assert.ok(html.includes('Out-of-Container Card Must Not Match'), 'Must include out-of-container card guard');
assert.ok(html.includes('OUTSIDE-CAROUSEL-1') && html.includes('OUTSIDE-VIDEO-1'), 'Must include out-of-container s-widget guards');

console.log('PASS: Amazon AU offline fixture, selector syntax, and sanitization checks (3/3)');
