import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {
  assessPairedDelta,
  buildInterleavedSchedule,
  computePairedSummary,
  detectOutliers,
  formatReport,
  matchPatternCoversUrl,
  median,
  parseCliArgs,
  summarizeMetric,
  twoSidedSignTestPValue,
  verifyNavigationResult,
} from './lib.mjs';
import {selectProcessTree} from './win-memory.mjs';
import {buildLaunchArgs} from './benchmark.mjs';

it('preserves loopback routing for benchmarks unless a live page is explicitly requested', () => {
  const options = {browserBinary:'msedge.exe', distDir:'dist', profileDir:'profile', loadExtension:true};
  const offline = buildLaunchArgs(options).args;
  const live = buildLaunchArgs({...options,live:true}).args;
  assert.ok(offline.includes('--host-resolver-rules=MAP * 127.0.0.1'));
  assert.ok(offline.includes('--no-proxy-server'));
  assert.ok(!live.some(arg=>arg.startsWith('--host-resolver-rules') || arg==='--no-proxy-server'));
  assert.ok(live.includes('--load-extension=dist'));
});

describe('tests/perf/lib.mjs', () => {
  it('computes exact median for odd and even sample counts without mutating input', () => {
    const odd = [30, 10, 20];
    assert.equal(median(odd), 20);
    assert.deepEqual(odd, [30, 10, 20]);

    const even = [40, 10, 30, 20];
    assert.equal(median(even), 25);
    assert.deepEqual(even, [40, 10, 30, 20]);

    assert.throws(() => median([]), RangeError);
    assert.throws(() => median([1, Number.NaN]), TypeError);
  });

  it('summarizes metric with sample count, median, min, max, and raw values', () => {
    const s = summarizeMetric([100.126, 95.441, 120.004, 102.555]);
    assert.equal(s.n, 4);
    assert.equal(s.median, 101.34);
    assert.equal(s.min, 95.44);
    assert.equal(s.max, 120);
    assert.deepEqual(s.raw, [100.13, 95.44, 120, 102.56]);
  });

  it('builds counterbalanced AB/BA interleaved schedule', () => {
    const sched = buildInterleavedSchedule(3);
    assert.deepEqual(
      sched.map((s) => `${s.round}:${s.group}`),
      [
        '1:baseline',
        '1:extension',
        '2:extension',
        '2:baseline',
        '3:baseline',
        '3:extension',
      ],
    );
    assert.throws(() => buildInterleavedSchedule(0), RangeError);
  });

  it('parses CLI options and environment defaults', () => {
    const opts = parseCliArgs(
      ['--rounds', '4', '--warm-navs', '2', '--allowed-requests', '30', '--blocked-requests', '2', '--json'],
      {TEST_BROWSER: 'C:/custom/edge.exe'},
    );
    assert.equal(opts.browser, 'C:/custom/edge.exe');
    assert.equal(opts.rounds, 4);
    assert.equal(opts.warmNavs, 2);
    assert.equal(opts.allowedRequests, 30);
    assert.equal(opts.blockedRequests, 2);
    assert.equal(opts.json, true);

    assert.throws(() => parseCliArgs(['--unknown'], {}), /Unknown option/);
    assert.throws(() => parseCliArgs(['--rounds', '0'], {}), RangeError);
  });

  it('verifies baseline and extension navigation results strictly', () => {
    verifyNavigationResult({
      group: 'baseline',
      navId: 'n1',
      expectedAllowed: 60,
      expectedBlocked: 4,
      pageResult: {
        done: true,
        navId: 'n1',
        totalInitiated: 64,
        allowedLoaded: 60,
        allowedFailed: 0,
        blockedLoaded: 4,
        blockedFailed: 0,
      },
      serverCounts: {docHits: 1, allowedHits: 60, blockedHits: 4, unexpectedHits: 0},
    });

    verifyNavigationResult({
      group: 'extension',
      navId: 'n2',
      expectedAllowed: 60,
      expectedBlocked: 4,
      pageResult: {
        done: true,
        navId: 'n2',
        totalInitiated: 64,
        allowedLoaded: 60,
        allowedFailed: 0,
        blockedLoaded: 0,
        blockedFailed: 4,
      },
      serverCounts: {docHits: 1, allowedHits: 60, blockedHits: 0, unexpectedHits: 0},
    });

    // Fails if extension did not block probe requests
    assert.throws(() =>
      verifyNavigationResult({
        group: 'extension',
        navId: 'n3',
        expectedAllowed: 60,
        expectedBlocked: 4,
        pageResult: {
          done: true,
          navId: 'n3',
          totalInitiated: 64,
          allowedLoaded: 60,
          allowedFailed: 0,
          blockedLoaded: 1,
          blockedFailed: 3,
        },
        serverCounts: {docHits: 1, allowedHits: 60, blockedHits: 1, unexpectedHits: 0},
      }),
    );

    // Fails if an allowed request was missing on server
    assert.throws(() =>
      verifyNavigationResult({
        group: 'baseline',
        navId: 'n4',
        expectedAllowed: 60,
        expectedBlocked: 4,
        pageResult: {
          done: true,
          navId: 'n4',
          totalInitiated: 64,
          allowedLoaded: 60,
          allowedFailed: 0,
          blockedLoaded: 4,
          blockedFailed: 0,
        },
        serverCounts: {docHits: 1, allowedHits: 59, blockedHits: 4, unexpectedHits: 0},
      }),
    );
  });

  it('formats report with browser version, memory scope/moment, raw values, median, and noise notes', () => {
    const sample = summarizeMetric([10, 20, 30]);
    const text = formatReport({
      meta: {
        timestamp: '2026-12-03T00:00:00.000Z',
        os: 'Windows_NT 10.0 (x64)',
        nodeVersion: 'v24.19.0',
        cpuModel: 'Test CPU',
        cpuCores: 8,
        totalMemGiB: 16,
        browserBinary: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
        browserVersion: {product: 'Edg/158.0.4370.45', revision: '@abc', jsVersion: '15.8'},
        distStats: {rules: 100, domains: 50000, totalBytes: 2000000},
      },
      config: {
        distDir: 'D:/quietpage/dist',
        rounds: 3,
        warmNavs: 2,
        allowedRequests: 60,
        blockedRequests: 4,
        totalRequestsPerNav: 65,
        blockedHostsUsed: ['000491b06a.com'],
        settleMs: 200,
        executionOrder: ['1:baseline', '1:extension'],
      },
      memorySpec: {
        processScope: 'Entire browser process tree',
        coldSamplingMoment: 'After cold nav + 200ms',
        warmSamplingMoment: 'After warm nav + 200ms',
        counters: 'WorkingSetSize + PrivatePageCount',
      },
      verification: {
        totalNavigationsVerified: 18,
        baseline: {docHits: 9, allowedHits: 540, blockedHits: 36, blockedVerified: 0},
        extension: {docHits: 9, allowedHits: 540, blockedHits: 0, blockedVerified: 36},
      },
      summary: {
        baseline: {
          coldStartMs: sample,
          warmNavMs: sample,
          coldWorkingSetMiB: sample,
          coldPrivateMiB: sample,
          warmWorkingSetMiB: sample,
          warmPrivateMiB: sample,
          coldProcessCount: sample,
          warmProcessCount: sample,
        },
        extension: {
          coldStartMs: sample,
          warmNavMs: sample,
          coldWorkingSetMiB: sample,
          coldPrivateMiB: sample,
          warmWorkingSetMiB: sample,
          warmPrivateMiB: sample,
          coldProcessCount: sample,
          warmProcessCount: sample,
        },
      },
    });

    assert.match(text, /Edg\/158\.0\.4370\.45/);
    assert.match(text, /Process Scope\s+:/);
    assert.match(text, /Cold Sample At\s+:/);
    assert.match(text, /median=20/);
    assert.match(text, /raw=\[10, 20, 30\]/);
    assert.match(text, /Environmental Noise Notes/);
  });

  it('allows --blocked-requests 0 and parses --expect-version and --candidate-zip', () => {
    const opts = parseCliArgs(
      ['--blocked-requests', '0', '--expect-version', '0.1.0', '--candidate-zip', 'dist-candidate/test.zip'],
      {},
    );
    assert.equal(opts.blockedRequests, 0);
    assert.equal(opts.expectVersion, '0.1.0');
    assert.ok(opts.candidateZip.endsWith('test.zip'));
    assert.throws(() => parseCliArgs(['--blocked-requests', '-1'], {}), RangeError);
  });

  it('aggregates warm navs per launch before computing paired round deltas and noise verdicts', () => {
    const makeRun = (round, slot, group, coldMs, warmMsList, coldPriv, coldWs, warmPriv, warmWs, procs = 14) => ({
      round,
      slot,
      group,
      cold: {
        coldStartMs: coldMs,
        memory: {privateMiB: coldPriv, workingSetMiB: coldWs, processCount: procs},
      },
      warm: warmMsList.map((warmNavMs) => ({warmNavMs})),
      warmMemory: {privateMiB: warmPriv, workingSetMiB: warmWs, processCount: procs},
    });

    const runs = [];
    // 8 paired rounds: coldStart has clear +70ms effect; warmNav has noise around 0ms
    const coldDeltas = [70, 72, 68, 75, 69, 71, 74, 73];
    const warmBase = [
      [50, 52, 54], [51, 53, 55], [49, 51, 53], [52, 54, 56],
      [50, 52, 54], [51, 52, 53], [50, 51, 52], [49, 52, 55],
    ];
    const warmExt = [
      [51, 53, 55], [50, 52, 54], [50, 52, 54], [51, 53, 55],
      [51, 53, 55], [50, 51, 52], [51, 52, 53], [48, 51, 54],
    ];
    for (let i = 0; i < 8; i++) {
      const r = i + 1;
      const bFirst = r % 2 === 1;
      const bRun = makeRun(r, bFirst ? 1 : 2, 'baseline', 500 + i, warmBase[i], 300, 680, 320, 700, 14);
      const eRun = makeRun(r, bFirst ? 2 : 1, 'extension', 500 + i + coldDeltas[i], warmExt[i], 305, 685, 325, 705, 14);
      runs.push(bFirst ? bRun : eRun, bFirst ? eRun : bRun);
    }

    const paired = computePairedSummary(runs);
    assert.equal(paired.coldStartMs.pairedDelta.n, 8);
    assert.equal(paired.coldStartMs.pairedDelta.median, 71.5);
    assert.equal(paired.coldStartMs.pairedDelta.positiveCount, 8);
    assert.equal(paired.coldStartMs.assessment.distinguishable, true);
    assert.equal(paired.coldStartMs.assessment.verdict, '高于无扩展');

    // Per-launch warm nav medians: deltas alternate +1, -1, +1, -1, +1, -1, +1, -1
    assert.deepEqual(paired.warmNavLaunchMedianMs.pairedDelta.raw, [1, -1, 1, -1, 1, -1, 1, -1]);
    assert.equal(paired.warmNavLaunchMedianMs.pairedDelta.median, 0);
    assert.equal(paired.warmNavLaunchMedianMs.assessment.distinguishable, false);
    assert.equal(paired.warmNavLaunchMedianMs.assessment.verdict, '本次分辨不出差异');
    assert.equal(paired.coldProcessCount.assessment.verdict, '本次分辨不出差异');
  });

  it('flags Tukey 1.5xIQR outliers without dropping raw samples', () => {
    const res = detectOutliers([
      {round: 1, value: 500},
      {round: 2, value: 505},
      {round: 3, value: 502},
      {round: 4, value: 498},
      {round: 5, value: 504},
      {round: 6, value: 501},
      {round: 7, value: 1200},
    ]);
    assert.equal(res.outliers.length, 1);
    assert.equal(res.outliers[0].round, 7);
    assert.equal(res.outliers[0].direction, 'high');
    assert.equal(twoSidedSignTestPValue(8, 0), 0.0078);
    assert.equal(twoSidedSignTestPValue(4, 4), 1);
    assert.equal(
      assessPairedDelta({median: 1.2, q1: -2, q3: 4, iqr: 6, positiveCount: 5, negativeCount: 3}).verdict,
      '本次分辨不出差异',
    );
  });

  it('matches Chrome extension match patterns accurately for site script scope checks', () => {
    const generalUrl = 'http://perf-page.localhost:54321/?nav=r1-s1-extension-cold';
    assert.equal(matchPatternCoversUrl('https://www.msn.com/*', generalUrl), false);
    assert.equal(matchPatternCoversUrl('https://www.trademe.co.nz/*', generalUrl), false);
    assert.equal(matchPatternCoversUrl('https://www.msn.com/*', 'https://www.msn.com/en-nz/feed'), true);
    assert.equal(matchPatternCoversUrl('https://www.trademe.co.nz/*', 'https://www.trademe.co.nz/a/marketplace'), true);
    assert.equal(matchPatternCoversUrl('<all_urls>', generalUrl), true);
    assert.equal(matchPatternCoversUrl('http://perf-page.localhost/*', generalUrl), true);
    assert.equal(matchPatternCoversUrl('*://*.localhost/*', generalUrl), true);
  });

  it('rejects stale Windows PID-reuse collisions when walking browser process tree', () => {
    const procs = [
      {pid: 1000, parentPid: 500, name: 'msedge.exe', creationTimeMs: 200000},
      {pid: 1001, parentPid: 1000, name: 'msedge.exe', creationTimeMs: 200050},
      {pid: 1002, parentPid: 1001, name: 'msedge.exe', creationTimeMs: 200090},
      // Unrelated older process whose exited parent happened to have PID 1000
      {pid: 31308, parentPid: 1000, name: 'lghub_agent.exe', creationTimeMs: 10000},
      {pid: 31309, parentPid: 31308, name: 'lghub_system_tray.exe', creationTimeMs: 10050},
    ];
    const tree = selectProcessTree(procs, 1000);
    assert.deepEqual(
      tree.map((p) => p.pid),
      [1000, 1001, 1002],
    );
  });
});
