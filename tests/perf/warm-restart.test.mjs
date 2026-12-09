import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {describe, it} from 'node:test';

import {
  buildWarmRestartArgs,
  createRunDirectory,
  computeValidPairedSummary,
  parseWarmRestartArgs,
} from './warm-restart.mjs';

describe('tests/perf/warm-restart.mjs', () => {
  it('isolates each run and preserves existing files in the requested directory', async (t) => {
    const parent = await mkdtemp(join(tmpdir(), 'restart-test-'));
    t.after(() => rm(parent, {recursive: true, force: true}));
    const existing = join(parent, 'keep.txt');
    await writeFile(existing, 'keep');
    const first = await createRunDirectory(parent);
    const second = await createRunDirectory(parent);
    assert.notEqual(first, second);
    assert.equal(dirname(first), dirname(second));
    await rm(first, {recursive: true});
    await writeFile(join(second, 'result'), 'ok');
    assert.equal(await readFile(existing, 'utf8'), 'keep');
  });

  it('builds identical flagless launch args with no extension install flags', () => {
    const args = buildWarmRestartArgs('C:\\temp\\profile-a');
    assert.ok(args.includes('--user-data-dir=C:\\temp\\profile-a'));
    assert.ok(!args.some((a) => a.startsWith('--load-extension')));
    assert.ok(!args.some((a) => a.startsWith('--disable-extensions')));
    assert.ok(!args.includes('--enable-unsafe-extension-debugging'));
    assert.ok(!args.includes('--headless=new'));
  });

  it('parses CLI arguments cleanly', () => {
    const opts = parseWarmRestartArgs([
      '--rounds', '7',
      '--allowed-requests', '60',
      '--expect-version', '0.1.0',
      '--keep',
    ]);
    assert.equal(opts.rounds, 7);
    assert.equal(opts.allowedRequests, 60);
    assert.equal(opts.expectVersion, '0.1.0');
    assert.equal(opts.keep, true);
  });

  it('excludes invalid rounds from paired summary while preserving failure reasons', () => {
    const mkRun = (round, group, valid, readyMs, privMiB, reasons = []) => ({
      round,
      slot: group === 'baseline' ? 1 : 2,
      group,
      valid,
      invalidReasons: reasons,
      timing: {restartToReadyMs: readyMs, spawnToWsMs: 200, pageNavMs: 60},
      memory: {privateMiB: privMiB, workingSetMiB: privMiB + 200, processCount: group === 'extension' ? 9 : 8},
    });
    const runs = [
      mkRun(1, 'baseline', true, 470, 160),
      mkRun(1, 'extension', false, 460, 161, ['extension_absent_after_restart']),
      mkRun(2, 'baseline', true, 480, 162),
      mkRun(2, 'extension', true, 490, 185),
    ];
    const summary = computeValidPairedSummary(runs);
    assert.equal(summary.totalPairs, 2);
    assert.equal(summary.validPairs, 1);
    assert.equal(summary.invalidRounds.length, 1);
    assert.deepEqual(summary.invalidRounds[0].extensionReasons, ['extension_absent_after_restart']);
    assert.equal(summary.metrics.restartToReadyMs.pairedDelta.median, 10);
    assert.equal(summary.metrics.privateMiB.pairedDelta.median, 23);
  });
});
