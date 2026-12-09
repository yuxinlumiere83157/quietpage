import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { normalizeSiteRule } from '../../build.mjs';

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

test('rules/trademe.json is a valid CSS-only gallery-scoped rule for https://www.trademe.co.nz', async () => {
  const raw = JSON.parse(await readFile(join(repoRoot, 'rules/trademe.json'), 'utf8'));
  const normalized = normalizeSiteRule(raw, 'trademe.json');

  assert.equal(normalized.id, 'trademe');
  assert.equal(normalized.origin, 'https://www.trademe.co.nz');
  assert.equal(normalized.hostname, 'www.trademe.co.nz');
  assert.deepEqual(normalized.jsonRules, []);
  assert.deepEqual(normalized.blockRules, []);
  assert.deepEqual(normalized.shadowCardFilters, []);
  assert.equal(normalized.hideSelectors.length, 1);

  const sel = normalized.hideSelectors[0];
  assert.ok(sel.includes('tm-marketplace-search-results_results-gallery'), 'must scope to gallery ancestor');
  assert.ok(sel.includes('tm-search-results'), 'must include search results container');
  assert.ok(sel.includes('tg-row.tm-search-results__row'), 'must scope to search row');
  assert.ok(sel.includes('> tg-col.tm-display-s-listing__cards-flex:has(> tm-sponsored-listings-tag)'), 'must bind direct single-card container and direct tm-sponsored-listings-tag');
});

test('prod build registers only CSS for Trade Me and keeps MSN JS + exact host_permissions', async () => {
  const outDir = await mkdtemp(join(tmpdir(), 'quietpage-trademe-build-'));
  try {
    await exec(process.execPath, ['build.mjs', '--mode', 'prod', '--out', outDir], { cwd: repoRoot });

    const manifest = JSON.parse(await readFile(join(outDir, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.host_permissions, [
      'https://www.amazon.com.au/*',
      'https://www.msn.com/*',
      'https://www.trademe.co.nz/*',
    ]);

    const css = await readFile(join(outDir, 'trademe.css'), 'utf8');
    assert.ok(css.includes('tm-marketplace-search-results_results-gallery'));
    assert.ok(css.includes(':has(> tm-sponsored-listings-tag)'));
    assert.ok(css.includes('{ display: none !important; }'));

    await assert.rejects(() => stat(join(outDir, 'trademe.js')), { code: 'ENOENT' });
    await stat(join(outDir, 'msn.js'));

    const pauseSync = await readFile(join(outDir, 'pause-sync.js'), 'utf8');
    assert.ok(
      pauseSync.includes('{"id":"trademe","origin":"https://www.trademe.co.nz","css":"trademe.css"}'),
      'pause-sync must register CSS-only definition for trademe',
    );
    assert.ok(
      pauseSync.includes('{"id":"msn","origin":"https://www.msn.com","js":"msn.js"}'),
      'pause-sync must preserve existing msn JS definition',
    );
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});
