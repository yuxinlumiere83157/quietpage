import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {renderSoakReplayHtml} from './soak-fixture.mjs';
import {
  aggregateExperiment,
  computeIntervalMetrics,
  countHeapNodesByTypeAndName,
  extractCdpPerfMetrics,
  formatObserverAccounting,
  formatReportTitle,
  linearSlope,
  pickPageRendererProcess,
  selectProcessTree,
} from './soak-metrics.mjs';
import {buildInterleavedPairs, parseArgs} from './soak.mjs';

describe('tests/msn-feed/soak-fixture.mjs', () => {
  it('renders 5-layer real DOM soak page with zero built-in hiding rules and bounded WeakRef ring buffer', async () => {
    const html = await renderSoakReplayHtml({seed: 42, maxDynamicBands: 8});
    assert.match(html, /<entry-point id="entry-point-hp-wc"/);
    assert.match(html, /id="AA29nEUY"/);
    assert.match(html, /id="nativead-river-3"/);
    assert.match(html, /id="nativead-river-4"/);
    assert.match(html, /id="ce-sponsored-title"/);
    assert.match(html, /id="out-of-chain-host"/);
    assert.match(html, /id="moved-card-container"/);
    assert.match(html, /const MAX_DYNAMIC_BANDS = 8;/);
    assert.match(html, /window\.__MSN_SOAK__/);
    assert.doesNotMatch(html, /display\s*:\s*none/i);
    assert.doesNotMatch(html, /visibility\s*:\s*hidden/i);
  });
});

describe('tests/msn-feed/soak-metrics.mjs', () => {
  it('rejects PID-reuse collisions when walking Windows process tree', () => {
    const procs = [
      {pid: 100, parentPid: 1, creationTimeMs: 5000, processType: 'browser'},
      {pid: 200, parentPid: 100, creationTimeMs: 5100, processType: 'renderer'},
      // Stale older process whose dead parent happened to have PID 100
      {pid: 300, parentPid: 100, creationTimeMs: 1000, processType: 'renderer'},
    ];
    const selected = selectProcessTree(procs, 100);
    assert.deepEqual(
      selected.map((p) => p.pid).sort((a, b) => a - b),
      [100, 200],
    );
  });

  it('picks non-extension page renderer matching CDP ProcessTime', () => {
    const procs = [
      {pid: 10, processType: 'browser', isExtensionProcess: false, cpuMs: 500},
      {pid: 20, processType: 'renderer', isExtensionProcess: true, cpuMs: 120},
      {pid: 30, processType: 'renderer', isExtensionProcess: false, cpuMs: 12},
      {pid: 40, processType: 'renderer', isExtensionProcess: false, cpuMs: 125},
    ];
    const picked = pickPageRendererProcess(procs, {cdpProcessTimeMs: 124});
    assert.equal(picked?.pid, 40);
    const locked = pickPageRendererProcess(procs, {preferredPid: 30, cdpProcessTimeMs: 124});
    assert.equal(locked?.pid, 30);
  });

  it('distinguishes cumulative observers created from expected active connected observers', () => {
    const paused = formatObserverAccounting(null, 11);
    assert.equal(paused.filterInstalled, false);
    assert.equal(paused.cumulativeObserversCreated, 0);
    assert.equal(paused.expectedActiveConnectedObservers, 0);

    const enabled = formatObserverAccounting(
      {
        observerCount: 512,
        callbackCount: 9000,
        mutationsProcessed: 18000,
        nodesProcessed: 40000,
        cardsEvaluated: 25000,
        cardsHidden: 5000,
        cardsRestored: 4978,
        attachShadowHits: 12000,
        observedScopes: ['a', 'b'],
      },
      11,
    );
    assert.equal(enabled.cumulativeObserversCreated, 512);
    assert.equal(enabled.expectedActiveConnectedObservers, 17);
    assert.equal(enabled.activeObserversDirectlyExported, false);
    assert.match(enabled.fieldSemantics, /CUMULATIVE/);
  });

  it('computes CPU cost per 1000 card changes, slopes, and paired Enabled - Paused deltas', () => {
    const mkCp = (name, wallMs, changes, cdpCpuMs, osCpuMs, heapMiB, nodes, privMiB, cumObs, callbacks) => ({
      name,
      elapsedWallMs: wallMs,
      verification: {ok: true, activeFeedCards: 66, totalConnectedCards: 68, activeLayoutCount: 11},
      ops: {
        totalCardChanges: changes,
        appends: Math.floor(changes / 3),
        removals: Math.floor(changes / 3),
        recyclesPromotedToNormal: Math.floor(changes / 9),
        recyclesNormalToPromoted: Math.floor(changes / 9),
        movesOutOfChain: Math.floor(changes / 18),
        movesBackToChain: Math.floor(changes / 18),
      },
      cdp: extractCdpPerfMetrics([
        {name: 'ProcessTime', value: cdpCpuMs / 1000},
        {name: 'ThreadTime', value: cdpCpuMs / 1000},
        {name: 'TaskDuration', value: (cdpCpuMs * 0.8) / 1000},
        {name: 'ScriptDuration', value: (cdpCpuMs * 0.4) / 1000},
        {name: 'RecalcStyleDuration', value: 0.01},
        {name: 'LayoutDuration', value: 0.01},
        {name: 'JSHeapUsedSize', value: heapMiB * 1024 * 1024},
        {name: 'JSHeapTotalSize', value: (heapMiB + 2) * 1024 * 1024},
        {name: 'Nodes', value: nodes},
        {name: 'Documents', value: 1},
        {name: 'LayoutObjects', value: 200},
        {name: 'JSEventListeners', value: 5},
      ]),
      os: {
        rendererPid: 1234,
        rendererCpuMs: osCpuMs,
        treeCpuMs: osCpuMs + 50,
        rendererPrivateMiB: privMiB,
        treePrivateMiB: privMiB + 80,
        treeWorkingSetMiB: privMiB + 100,
      },
      observers: formatObserverAccounting(
        callbacks === null
          ? null
          : {
              observerCount: cumObs,
              callbackCount: callbacks,
              mutationsProcessed: callbacks * 2,
              nodesProcessed: callbacks * 3,
              cardsEvaluated: callbacks * 2,
              cardsHidden: Math.floor(callbacks / 2),
              cardsRestored: Math.floor(callbacks / 2),
              attachShadowHits: callbacks,
              observedScopes: [],
            },
        11,
      ),
    });

    const pRun = {
      pairIndex: 1,
      group: 'paused',
      checkpoints: [
        mkCp('start', 10000, 100, 100, 100, 10, 500, 50, 0, null),
        mkCp('scroll_mid', 130000, 2100, 500, 500, 10.5, 510, 51, 0, null),
        mkCp('scroll_end', 250000, 4100, 900, 900, 11.0, 520, 52, 0, null),
        mkCp('idle_end', 370000, 4100, 910, 910, 10.2, 500, 50.5, 0, null),
      ],
      diagnostic: null,
    };
    const eRun = {
      pairIndex: 1,
      group: 'enabled',
      checkpoints: [
        mkCp('start', 10000, 100, 120, 120, 11, 500, 52, 17, 100),
        mkCp('scroll_mid', 130000, 2100, 620, 620, 11.5, 510, 53, 120, 1100),
        mkCp('scroll_end', 250000, 4100, 1120, 1120, 12.0, 520, 54, 223, 2100),
        mkCp('idle_end', 370000, 4100, 1130, 1130, 11.1, 500, 52.5, 223, 2100),
      ],
      diagnostic: null,
    };

    const seg = computeIntervalMetrics(eRun.checkpoints[0], eRun.checkpoints[2]);
    assert.equal(seg.cardChangesDelta, 4000);
    assert.equal(seg.cpu.rendererProcessCpuDeltaMs, 1000);
    assert.equal(seg.cpu.cpuMsPer1000CardChanges, 250);
    assert.equal(seg.filterDelta.cumulativeObserversCreatedDelta, 206);

    const agg = aggregateExperiment([pRun, eRun]);
    assert.equal(agg.paused.cpuMsPer1000CardChanges.median, 200);
    assert.equal(agg.enabled.cpuMsPer1000CardChanges.median, 250);
    assert.equal(agg.pairedDeltaMedians.cpuMsPer1000CardChangesDelta.median, 50);
    assert.equal(linearSlope([0, 2, 4], [10, 10.5, 11]), 0.25);
  });

  it('builds counterbalanced interleaved pairs and parses CLI options', () => {
    const sched = buildInterleavedPairs(3);
    assert.deepEqual(
      sched.map((s) => `${s.pairIndex}:${s.group}`),
      ['1:paused', '1:enabled', '2:enabled', '2:paused', '3:paused', '3:enabled'],
    );
    const opts = parseArgs(['--pairs', '3', '--ticks-per-segment', '488', '--idle-sec', '122']);
    assert.equal(opts.pairs, 3);
    assert.equal(opts.ticksPerSegment, 488);
    assert.equal(opts.idleSec, 122);
  });

  it('counts native MutationObserver nodes in V8 heap snapshots', () => {
    const snap = {
      snapshot: {
        meta: {
          node_fields: ['type', 'name', 'id', 'self_size', 'edge_count'],
          node_types: [['synthetic', 'object', 'native'], 'string', 'number', 'number', 'number'],
        },
        node_count: 4,
      },
      nodes: [
        2, 0, 1, 0, 0,
        2, 0, 2, 0, 0,
        2, 1, 3, 0, 0,
        1, 0, 4, 0, 0,
      ],
      strings: ['MutationObserver', 'MutationObserverRegistration'],
    };
    const counts = countHeapNodesByTypeAndName(snap, [
      {type: 'native', name: 'MutationObserver'},
      {type: 'native', name: 'MutationObserverRegistration'},
    ]);
    assert.equal(counts['native:MutationObserver'], 2);
    assert.equal(counts['native:MutationObserverRegistration'], 1);
  });

  it('derives the report title from the manifest under test instead of a hardcoded product version', () => {
    assert.equal(
      formatReportTitle({name: 'Quietpage', version: '0.1.0'}),
      '=== MSN Feed Long-Duration Soak Performance Report (Quietpage 0.1.0) ===',
    );
    assert.equal(
      formatReportTitle({name: ' Quietpage ', version: ' 9.8.7 '}),
      '=== MSN Feed Long-Duration Soak Performance Report (Quietpage 9.8.7) ===',
    );
    for (const missing of [undefined, null, {}, {name: 'Quietpage'}, {version: '0.1.0'}, {name: '', version: '0.1.0'}]) {
      assert.equal(formatReportTitle(missing), '=== MSN Feed Long-Duration Soak Performance Report ===');
    }
  });
});
