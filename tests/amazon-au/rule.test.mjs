import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { normalizeSiteRule } from '../../build.mjs';
import { evaluateLiveControlReport } from './live-control.mjs';

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

const EXPECTED_HIDE_SELECTORS = [
  'div.s-main-slot.s-result-list > div[data-component-type="s-search-result"].AdHolder:has(a.puis-sponsored-label-text)',
  'div.s-main-slot.s-result-list > div.s-result-item.s-widget:not([data-component-type="s-search-result"]):has([data-component-type="s-searchgrid-carousel"]):has(a.s-widget-sponsored-label-text)',
  'div.s-main-slot.s-result-list > div.s-result-item.s-widget:not([data-component-type="s-search-result"]):has([data-component-type="sbv-video-single-product"]):has(span.puis-sponsored-label-text)',
];

test('rules/amazon_au.json is a valid CSS-only search-grid rule for https://www.amazon.com.au', async () => {
  const raw = JSON.parse(await readFile(join(repoRoot, 'rules/amazon_au.json'), 'utf8'));
  const normalized = normalizeSiteRule(raw, 'amazon_au.json');

  assert.equal(normalized.id, 'amazon_au');
  assert.equal(normalized.origin, 'https://www.amazon.com.au');
  assert.equal(normalized.hostname, 'www.amazon.com.au');
  assert.deepEqual(normalized.jsonRules, []);
  assert.deepEqual(normalized.blockRules, []);
  assert.deepEqual(normalized.shadowCardFilters, []);
  assert.deepEqual(normalized.hideSelectors, EXPECTED_HIDE_SELECTORS);
});

test('prod build registers only CSS for Amazon AU and preserves MSN JS + Trade Me CSS + exact host_permissions', async () => {
  const outDir = await mkdtemp(join(tmpdir(), 'quietpage-amazon-au-build-'));
  try {
    await exec(process.execPath, ['build.mjs', '--mode', 'prod', '--out', outDir], { cwd: repoRoot });

    const manifest = JSON.parse(await readFile(join(outDir, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.host_permissions, [
      'https://www.amazon.com.au/*',
      'https://www.msn.com/*',
      'https://www.trademe.co.nz/*',
    ]);

    const css = await readFile(join(outDir, 'amazon_au.css'), 'utf8');
    for (const selector of EXPECTED_HIDE_SELECTORS) {
      assert.ok(css.includes(selector), `amazon_au.css must include selector: ${selector}`);
    }
    assert.ok(css.includes('{ display: none !important; }'));

    await assert.rejects(() => stat(join(outDir, 'amazon_au.js')), { code: 'ENOENT' });
    await stat(join(outDir, 'msn.js'));
    await stat(join(outDir, 'trademe.css'));

    const pauseSync = await readFile(join(outDir, 'pause-sync.js'), 'utf8');
    assert.ok(
      pauseSync.includes('{"id":"amazon_au","origin":"https://www.amazon.com.au","css":"amazon_au.css"}'),
      'pause-sync must register CSS-only definition for amazon_au',
    );
    assert.ok(
      pauseSync.includes('{"id":"msn","origin":"https://www.msn.com","js":"msn.js"}'),
      'pause-sync must preserve existing msn JS definition',
    );
    assert.ok(
      pauseSync.includes('{"id":"trademe","origin":"https://www.trademe.co.nz","css":"trademe.css"}'),
      'pause-sync must preserve existing trademe CSS definition',
    );
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

function makeLiveStep({
  mode = 'enabled',
  cards = 12,
  carousel = 1,
  video = 2,
  organicVisible = 48,
  organicHidden = 0,
  organicWidgetsHidden = 0,
  noLeadingBlankHole = true,
} = {}) {
  const isPaused = mode === 'paused';
  return {
    sponsoredInDom: cards,
    sponsoredHidden: isPaused ? 0 : cards,
    sponsoredVisible: isPaused ? cards : 0,
    organicVisible,
    organicHidden,
    sponsoredCarousel: {
      inDom: carousel,
      hidden: isPaused ? 0 : carousel,
      visible: isPaused ? carousel : 0,
    },
    sponsoredVideo: {
      inDom: video,
      hidden: isPaused ? 0 : video,
      visible: isPaused ? video : 0,
    },
    organicWidgetsHidden,
    noLeadingBlankHole,
  };
}

test('evaluateLiveControlReport reports INSUFFICIENT_SAMPLES when only carousel is present (no video)', () => {
  const report = evaluateLiveControlReport({
    page1Enabled: makeLiveStep({ mode: 'enabled', carousel: 1, video: 0 }),
    page1Paused: makeLiveStep({ mode: 'paused', carousel: 1, video: 0 }),
    page1Resumed: makeLiveStep({ mode: 'enabled', carousel: 1, video: 0 }),
    page2Enabled: makeLiveStep({ mode: 'enabled', carousel: 1, video: 0 }),
  });

  assert.equal(report.status, 'INSUFFICIENT_SAMPLES');
  assert.equal(report.categories.searchResultCards.status, 'PASS');
  assert.equal(report.categories.sponsoredCarousel.status, 'PASS');
  assert.equal(report.categories.sponsoredVideo.status, 'INSUFFICIENT_SAMPLES');
  assert.equal(report.page2.searchResultCards, 'PASS');
  assert.equal(report.page2.sponsoredCarousel, 'PASS');
  assert.equal(report.page2.sponsoredVideo, 'INSUFFICIENT_SAMPLES');
  assert.equal(report.page2.status, 'INSUFFICIENT_SAMPLES');
});

test('evaluateLiveControlReport reports INSUFFICIENT_SAMPLES when only video is present (no carousel)', () => {
  const report = evaluateLiveControlReport({
    page1Enabled: makeLiveStep({ mode: 'enabled', carousel: 0, video: 2 }),
    page1Paused: makeLiveStep({ mode: 'paused', carousel: 0, video: 2 }),
    page1Resumed: makeLiveStep({ mode: 'enabled', carousel: 0, video: 2 }),
    page2Enabled: makeLiveStep({ mode: 'enabled', carousel: 0, video: 1 }),
  });

  assert.equal(report.status, 'INSUFFICIENT_SAMPLES');
  assert.equal(report.categories.searchResultCards.status, 'PASS');
  assert.equal(report.categories.sponsoredCarousel.status, 'INSUFFICIENT_SAMPLES');
  assert.equal(report.categories.sponsoredVideo.status, 'PASS');
  assert.equal(report.page2.sponsoredCarousel, 'INSUFFICIENT_SAMPLES');
  assert.equal(report.page2.sponsoredVideo, 'PASS');
  assert.equal(report.page2.status, 'INSUFFICIENT_SAMPLES');
});

test('evaluateLiveControlReport reports INSUFFICIENT_SAMPLES when paused stage misses a category sample', () => {
  const report = evaluateLiveControlReport({
    page1Enabled: makeLiveStep({ mode: 'enabled', carousel: 1, video: 2 }),
    page1Paused: makeLiveStep({ mode: 'paused', carousel: 0, video: 2 }),
    page1Resumed: makeLiveStep({ mode: 'enabled', carousel: 1, video: 2 }),
    page2Enabled: makeLiveStep({ mode: 'enabled', carousel: 1, video: 1 }),
  });

  assert.equal(report.status, 'INSUFFICIENT_SAMPLES');
  assert.equal(report.categories.searchResultCards.status, 'PASS');
  assert.equal(report.categories.sponsoredCarousel.status, 'INSUFFICIENT_SAMPLES');
  assert.equal(report.categories.sponsoredCarousel.stages.page1Enabled, 'PASS');
  assert.equal(report.categories.sponsoredCarousel.stages.page1Paused, 'INSUFFICIENT_SAMPLES');
  assert.equal(report.categories.sponsoredCarousel.stages.page1Resumed, 'PASS');
  assert.equal(report.categories.sponsoredVideo.status, 'PASS');
  assert.equal(report.page2.status, 'PASS');
});

test('evaluateLiveControlReport keeps Page 2 coverage independent from Page 1 samples', () => {
  const report = evaluateLiveControlReport({
    page1Enabled: makeLiveStep({ mode: 'enabled', carousel: 1, video: 2 }),
    page1Paused: makeLiveStep({ mode: 'paused', carousel: 1, video: 2 }),
    page1Resumed: makeLiveStep({ mode: 'enabled', carousel: 1, video: 2 }),
    page2Enabled: makeLiveStep({ mode: 'enabled', carousel: 1, video: 0 }),
  });

  assert.equal(report.categories.searchResultCards.status, 'PASS');
  assert.equal(report.categories.sponsoredCarousel.status, 'PASS');
  assert.equal(report.categories.sponsoredVideo.status, 'PASS');
  assert.equal(report.page2.searchResultCards, 'PASS');
  assert.equal(report.page2.sponsoredCarousel, 'PASS');
  assert.equal(report.page2.sponsoredVideo, 'INSUFFICIENT_SAMPLES');
  assert.equal(report.page2.status, 'INSUFFICIENT_SAMPLES');
  assert.equal(report.status, 'INSUFFICIENT_SAMPLES');
});

test('evaluateLiveControlReport reports PASS when all three categories have samples and pass across all required stages', () => {
  const report = evaluateLiveControlReport({
    page1Enabled: makeLiveStep({ mode: 'enabled', carousel: 1, video: 2 }),
    page1Paused: makeLiveStep({ mode: 'paused', carousel: 1, video: 2 }),
    page1Resumed: makeLiveStep({ mode: 'enabled', carousel: 1, video: 2 }),
    page2Enabled: makeLiveStep({ mode: 'enabled', carousel: 1, video: 1 }),
  });

  assert.equal(report.status, 'PASS');
  assert.equal(report.categories.searchResultCards.status, 'PASS');
  assert.equal(report.categories.sponsoredCarousel.status, 'PASS');
  assert.equal(report.categories.sponsoredVideo.status, 'PASS');
  assert.equal(report.page2.status, 'PASS');
  assert.equal(report.page2.searchResultCards, 'PASS');
  assert.equal(report.page2.sponsoredCarousel, 'PASS');
  assert.equal(report.page2.sponsoredVideo, 'PASS');
});
