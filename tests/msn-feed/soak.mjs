import assert from 'node:assert/strict';
import os from 'node:os';
import {access, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

import {attachPageSession, closeBrowserCleanly, launchBrowser} from '../perf/benchmark.mjs';
import {DEFAULT_BROWSER, DEFAULT_DIST_DIR, round2} from '../perf/lib.mjs';
import {analyzeHeapSnapshot, captureHeapSnapshot, forceGarbageCollection} from './heap-snapshot.mjs';
import {REAL_DOM_FIXTURE_PATH} from './real-fixture.mjs';
import {renderSoakReplayHtml} from './soak-fixture.mjs';
import {
  aggregateExperiment,
  countHeapNodesByTypeAndName,
  extractCdpPerfMetrics,
  formatObserverAccounting,
  formatTextReport,
  sampleWindowsBrowserTree,
} from './soak-metrics.mjs';

const HEAP_SENTINEL_TARGETS = [
  'RemovedPromotedCardSentinel',
  'RemovedNormalCardSentinel',
  'RemovedLayoutSentinel',
];

const NATIVE_OBSERVER_TARGETS = [
  {type: 'native', name: 'MutationObserver'},
  {type: 'native', name: 'MutationObserverRegistration'},
];

function printUsage() {
  console.log(`Usage: node tests/msn-feed/soak.mjs [options]

Long-duration MSN feed soak benchmark comparing the same production extension in
MSN Paused vs MSN Enabled states (toggled via product popup.html + page reload).

Options:
  --extension <dir>          Built production extension directory (default: ./dist)
  --site-url <url>           Target MSN URL (default: https://www.msn.com/en-nz)
  --browser <path>           Chromium/Edge binary path (env: TEST_BROWSER)
  --pairs <n>                Interleaved Paused/Enabled pairs (default: 3)
  --segments <n>             Equal active-scroll segments per run (default: 4)
  --ticks-per-segment <n>    Deterministic ticks per scroll segment (default: 488)
  --tick-interval-ms <ms>    Target pacing interval per tick in ms (default: 250)
  --idle-sec <n>             Post-scroll quiescent idle seconds (default: 122)
  --max-dynamic-bands <n>    Max rolling dynamic bands (cap = 6 + 6*n feed cards, default: 10)
  --seed <n>                 Deterministic PRNG seed (default: 20261204)
  --heap-snapshot <mode>     Diagnostic post-GC HeapSnapshot: all | first-pair | none (default: all)
  --snapshot-dir <dir>       Optional external dir to persist raw .heapsnapshot files
  --out <file>               Write full JSON report to file
  --text-out <file>          Write formatted text summary to file
  -h, --help                 Show this help
`);
}

function parseIntOpt(raw, name, min = 0) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`${name} must be an integer >= ${min}, got: ${raw}`);
  }
  return n;
}

export function parseArgs(argv, env = process.env) {
  const opts = {
    extensionDir: resolve(DEFAULT_DIST_DIR),
    siteUrl: 'https://www.msn.com/en-nz',
    browser: env.TEST_BROWSER || DEFAULT_BROWSER,
    pairs: 3,
    segments: 4,
    ticksPerSegment: 488,
    tickIntervalMs: 250,
    idleSec: 122,
    maxDynamicBands: 10,
    seed: 20261204,
    heapSnapshot: 'all',
    snapshotDir: null,
    out: null,
    textOut: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for option ${arg}`);
      return argv[++i];
    };
    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '--extension':
        opts.extensionDir = resolve(next());
        break;
      case '--site-url':
        opts.siteUrl = next();
        break;
      case '--browser':
        opts.browser = next();
        break;
      case '--pairs':
        opts.pairs = parseIntOpt(next(), '--pairs', 1);
        break;
      case '--segments':
        opts.segments = parseIntOpt(next(), '--segments', 2);
        break;
      case '--ticks-per-segment':
        opts.ticksPerSegment = parseIntOpt(next(), '--ticks-per-segment', 1);
        break;
      case '--tick-interval-ms':
        opts.tickIntervalMs = parseIntOpt(next(), '--tick-interval-ms', 20);
        break;
      case '--idle-sec':
        opts.idleSec = parseIntOpt(next(), '--idle-sec', 2);
        break;
      case '--max-dynamic-bands':
        opts.maxDynamicBands = parseIntOpt(next(), '--max-dynamic-bands', 1);
        break;
      case '--seed':
        opts.seed = parseIntOpt(next(), '--seed', 0);
        break;
      case '--heap-snapshot': {
        const mode = next();
        if (!['all', 'first-pair', 'none'].includes(mode)) {
          throw new Error(`Invalid --heap-snapshot: ${mode}`);
        }
        opts.heapSnapshot = mode;
        break;
      }
      case '--snapshot-dir':
        opts.snapshotDir = resolve(next());
        break;
      case '--out':
        opts.out = resolve(next());
        break;
      case '--text-out':
        opts.textOut = resolve(next());
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

export function buildInterleavedPairs(pairs) {
  const schedule = [];
  for (let p = 1; p <= pairs; p += 1) {
    const order = p % 2 === 1 ? ['paused', 'enabled'] : ['enabled', 'paused'];
    for (const group of order) {
      schedule.push({pairIndex: p, group});
    }
  }
  return schedule;
}

function segmentCheckpointName(segIdx, totalSegments) {
  if (segIdx === totalSegments) return 'scroll_end';
  if (totalSegments === 4) {
    return ['scroll_q1', 'scroll_mid', 'scroll_q3', 'scroll_end'][segIdx - 1];
  }
  if (segIdx === Math.floor(totalSegments / 2)) return 'scroll_mid';
  return `scroll_s${segIdx}`;
}

async function runSingleSoak({opts, html, pairIndex, group}) {
  const filterActive = group === 'enabled';
  const profileDir = await mkdtemp(join(os.tmpdir(), `quietpage-msn-soak-${group}-`));
  const targetOrigin = new URL(opts.siteUrl).origin;
  let browser = null;
  let deliveryError = null;

  try {
    browser = await launchBrowser({
      browserBinary: opts.browser,
      distDir: opts.extensionDir,
      loadExtension: true,
      profileDir,
    });
    const cdp = browser.cdp;
    const sid = await attachPageSession(cdp);
    await cdp.send('Performance.enable', {}, sid);
    const browserVersion = await cdp.send('Browser.getVersion');

    cdp.on('Fetch.requestPaused', ({requestId}, sessionId) => {
      if (sessionId !== sid) return;
      cdp
        .send(
          'Fetch.fulfillRequest',
          {
            requestId,
            responseCode: 200,
            responseHeaders: [
              {name: 'Content-Type', value: 'text/html; charset=utf-8'},
              {name: 'Cache-Control', value: 'no-store'},
            ],
            body: Buffer.from(html).toString('base64'),
          },
          sid,
        )
        .catch((err) => {
          deliveryError = err;
        });
    });
    await cdp.send('Fetch.enable', {patterns: [{urlPattern: `${targetOrigin}/*`}]}, sid);

    async function navigateOn(sessionId, url) {
      const loaded = cdp.waitForEvent('Page.loadEventFired', (_, id) => id === sessionId, 20000);
      await cdp.send('Page.navigate', {url}, sessionId);
      await loaded;
    }

    async function reloadMainPage() {
      const loaded = cdp.waitForEvent('Page.loadEventFired', (_, id) => id === sid, 20000);
      await cdp.send('Page.reload', {ignoreCache: true}, sid);
      await loaded;
    }

    async function evaluateOn(sessionId, expression, timeoutMs = 120000) {
      const res = await cdp.send(
        'Runtime.evaluate',
        {expression, awaitPromise: true, returnByValue: true},
        sessionId,
        timeoutMs,
      );
      if (res.exceptionDetails) {
        throw new Error(`Page evaluation failed: ${JSON.stringify(res.exceptionDetails)}`);
      }
      return res.result.value;
    }

    async function waitForOn(sessionId, expression, timeoutMs = 8000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await evaluateOn(sessionId, expression, 10000)) return;
        await delay(50);
      }
      throw new Error(`Condition not reached within ${timeoutMs}ms: ${expression}`);
    }

    async function settleMainPage() {
      await evaluateOn(
        sid,
        'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 40))))',
      );
    }

    /**
     * Exercises the exact product popup toggle flow in a separate tab, verifies the
     * product reload-required message, closes the popup tab, and reloads the MSN tab.
     */
    async function toggleViaProductPopupAndReload(shouldPause) {
      const {targetId} = await cdp.send('Target.createTarget', {url: 'about:blank'});
      const {sessionId: popupSid} = await cdp.send('Target.attachToTarget', {
        targetId,
        flatten: true,
      });
      await cdp.send('Page.enable', {}, popupSid);
      await cdp.send('Runtime.enable', {}, popupSid);

      const popupTrace = {initialButton: null, transitions: [], finalStatus: null, finalButton: null};
      try {
        await navigateOn(popupSid, 'chrome://extensions/');
        const extId = await evaluateOn(
          popupSid,
          "chrome.developerPrivate.getExtensionsInfo().then(xs => xs.find(x => x.name === 'Quietpage')?.id)",
        );
        if (!extId) throw new Error('Quietpage extension not found in chrome://extensions/');

        const {identifier} = await cdp.send(
          'Page.addScriptToEvaluateOnNewDocument',
          {
            source: `if (location.protocol === 'chrome-extension:') chrome.tabs.query = async () => [{url: ${JSON.stringify(opts.siteUrl)}}];`,
          },
          popupSid,
        );
        try {
          await navigateOn(popupSid, `chrome-extension://${extId}/popup.html`);
        } finally {
          await cdp.send('Page.removeScriptToEvaluateOnNewDocument', {identifier}, popupSid);
        }

        await waitForOn(
          popupSid,
          "(() => { const t = document.querySelector('#toggle')?.textContent; return t === '暂停此站点' || t === '恢复此站点'; })()",
        );
        popupTrace.initialButton = await evaluateOn(popupSid, "document.querySelector('#toggle').textContent");

        const clickAndExpect = async (clickLabel, expectedStatusSubstring, expectedNextButton) => {
          const cur = await evaluateOn(popupSid, "document.querySelector('#toggle').textContent");
          assert.equal(cur, clickLabel, `Expected popup button "${clickLabel}", got "${cur}"`);
          await evaluateOn(popupSid, "document.querySelector('#toggle').click()");
          await waitForOn(
            popupSid,
            `document.querySelector('#status')?.textContent.includes(${JSON.stringify(expectedStatusSubstring)})`,
          );
          await waitForOn(
            popupSid,
            `document.querySelector('#toggle')?.textContent === ${JSON.stringify(expectedNextButton)}`,
          );
          const statusText = await evaluateOn(popupSid, "document.querySelector('#status').textContent");
          popupTrace.transitions.push({clicked: clickLabel, status: statusText, nextButton: expectedNextButton});
        };

        if (shouldPause) {
          // Default enabled -> click Pause -> reload required
          await clickAndExpect('暂停此站点', '此站点已暂停过滤。刷新页面后生效。', '恢复此站点');
        } else {
          // Exercise full Pause -> Resume round-trip via popup so Enabled also undergoes explicit popup toggle + reload
          await clickAndExpect('暂停此站点', '此站点已暂停过滤。刷新页面后生效。', '恢复此站点');
          await clickAndExpect('恢复此站点', '此站点已开启过滤。刷新页面后生效。', '暂停此站点');
        }

        popupTrace.finalStatus = await evaluateOn(popupSid, "document.querySelector('#status').textContent");
        popupTrace.finalButton = await evaluateOn(popupSid, "document.querySelector('#toggle').textContent");
      } finally {
        await cdp.send('Target.closeTarget', {targetId});
      }

      // Product semantics: reload MSN tab for pause/resume to take effect
      await reloadMainPage();
      await settleMainPage();
      return popupTrace;
    }

    // Step 1: Open MSN page initially, toggle via product popup, then reload per product semantics
    await navigateOn(sid, opts.siteUrl);
    await settleMainPage();
    const popupTrace = await toggleViaProductPopupAndReload(!filterActive);

    const runT0 = performance.now();
    const startedAt = new Date().toISOString();
    let lockedRendererPid = null;
    const checkpoints = [];

    /**
     * Enforces the required stage order:
     *   1. FIRST verify visibility & DOM node identity (read-only, zero DOM mutations)
     *   2. THEN sample CDP renderer CPU/JS heap/DOM nodes, Windows OS renderer CPU/memory, and filter counters
     */
    async function verifyAndSampleCheckpoint(name, {expectAtCap}) {
      // 1. Visibility & node identity assertions BEFORE sampling performance metrics
      const verification = await evaluateOn(
        sid,
        `window.__MSN_SOAK__.verifyStageReadOnly(${JSON.stringify({expectFilterActive: filterActive, expectAtCap})})`,
      );
      assert.equal(
        verification.ok,
        true,
        `[pair=${pairIndex} group=${group} stage=${name}] verification failed: ${JSON.stringify(verification.failures)} | tickFailures=${JSON.stringify(verification.tickAssertionFailures)}`,
      );

      // 2. Sample performance & filter counters
      const {metrics} = await cdp.send('Performance.getMetrics', {}, sid);
      const cdpPerf = extractCdpPerfMetrics(metrics);
      const osPerf = await sampleWindowsBrowserTree(browser.proc.pid, {
        preferredRendererPid: lockedRendererPid,
        cdpProcessTimeMs: cdpPerf.processTimeMs,
      });
      if (
        lockedRendererPid === null &&
        osPerf.rendererPid !== null &&
        (osPerf.rendererCandidateCount === 1 || cdpPerf.processTimeMs >= 1000)
      ) {
        lockedRendererPid = osPerf.rendererPid;
      }

      const ops = await evaluateOn(sid, 'window.__MSN_SOAK__.getOpCounters()');
      const rawFilterStats = await evaluateOn(sid, 'window.__MSN_SOAK__.getFilterStats()');
      if (filterActive) {
        assert.ok(rawFilterStats !== null, `[pair=${pairIndex} group=${group} stage=${name}] expected shadowFilterStats to be present when enabled`);
      } else {
        assert.equal(
          rawFilterStats,
          null,
          `[pair=${pairIndex} group=${group} stage=${name}] expected shadowFilterStats === null when paused`,
        );
      }

      const observers = formatObserverAccounting(rawFilterStats, verification.activeLayoutCount);
      const cp = {
        name,
        timestamp: new Date().toISOString(),
        elapsedWallMs: round2(performance.now() - runT0),
        verification,
        ops,
        cdp: cdpPerf,
        os: osPerf,
        observers,
      };
      checkpoints.push(cp);

      process.stderr.write(
        `[soak] p${pairIndex}/${opts.pairs} ${group.padEnd(7)} | ${name.padEnd(10)} | ` +
          `t=${String(round2(cp.elapsedWallMs / 1000)).padStart(6)}s | ` +
          `cards=${verification.activeFeedCards}/${verification.totalConnectedCards} | ` +
          `chg=${ops.totalCardChanges} | cpu=${cdpPerf.processTimeMs}ms (os=${osPerf.rendererCpuMs}ms) | ` +
          `heap=${cdpPerf.jsHeapUsedMiB}MiB nodes=${cdpPerf.nodes} priv=${osPerf.rendererPrivateMiB}MiB | ` +
          `cumObs=${observers.cumulativeObserversCreated}\n`,
      );
      return cp;
    }

    // Checkpoint 0: Initial post-reload state (before ramp-up)
    await verifyAndSampleCheckpoint('t0_initial', {expectAtCap: false});

    // Ramp-up to exact steady-state card cap
    await evaluateOn(sid, `window.__MSN_SOAK__.runRampUp(${JSON.stringify({expectFilterActive: filterActive})})`);
    await settleMainPage();

    // Checkpoint 1: Steady-state Start (at exact active card cap)
    await verifyAndSampleCheckpoint('start', {expectAtCap: true});

    // Steady-state scroll segments (identical deterministic tick sequence in Paused and Enabled)
    const chunkStats = [];
    const maxChunkTicks = Math.max(1, Math.min(opts.ticksPerSegment, 120));
    for (let seg = 1; seg <= opts.segments; seg += 1) {
      let remaining = opts.ticksPerSegment;
      while (remaining > 0) {
        const batch = Math.min(remaining, maxChunkTicks);
        const timeoutMs = Math.max(60000, batch * opts.tickIntervalMs * 4);
        const res = await evaluateOn(
          sid,
          `window.__MSN_SOAK__.runPacedChunk(${JSON.stringify({
            ticks: batch,
            tickIntervalMs: opts.tickIntervalMs,
            expectFilterActive: filterActive,
          })})`,
          timeoutMs,
        );
        assert.equal(
          res.assertionFailureCount,
          0,
          `[pair=${pairIndex} group=${group} seg=${seg}] tick assertions failed: ${JSON.stringify(res.assertionFailures)}`,
        );
        chunkStats.push({
          segment: seg,
          ticksExecuted: res.ticksExecuted,
          elapsedMs: res.elapsedMs,
          avgTickWorkMs: res.avgTickWorkMs,
          maxTickWorkMs: res.maxTickWorkMs,
          overrunTicks: res.overrunTicks,
        });
        remaining -= batch;
      }
      const stageName = segmentCheckpointName(seg, opts.segments);
      await verifyAndSampleCheckpoint(stageName, {expectAtCap: true});
    }

    // Post-scroll quiescent idle phase (ZERO DOM mutations, ZERO scrolling)
    const firstHalfIdleMs = Math.floor((opts.idleSec * 1000) / 2);
    const secondHalfIdleMs = opts.idleSec * 1000 - firstHalfIdleMs;
    await delay(firstHalfIdleMs);
    await verifyAndSampleCheckpoint('idle_mid', {expectAtCap: true});

    await delay(secondHalfIdleMs);
    await verifyAndSampleCheckpoint('idle_end', {expectAtCap: true});

    // --- Separate Post-Idle Liveness & Diagnostic Forced-GC Pass (strictly isolated from natural data) ---
    await evaluateOn(sid, `window.__MSN_SOAK__.runOneSoakTick(${JSON.stringify(filterActive)})`);
    const postIdleLiveness = await evaluateOn(
      sid,
      `window.__MSN_SOAK__.verifyStageReadOnly(${JSON.stringify({expectFilterActive: filterActive, expectAtCap: true})})`,
    );
    assert.equal(
      postIdleLiveness.ok,
      true,
      `[pair=${pairIndex} group=${group}] post-idle liveness check failed: ${JSON.stringify(postIdleLiveness.failures)}`,
    );

    await forceGarbageCollection(cdp, sid, 3);
    await settleMainPage();
    await forceGarbageCollection(cdp, sid, 2);
    const {metrics: postGcRaw} = await cdp.send('Performance.getMetrics', {}, sid);
    const postGcCdp = extractCdpPerfMetrics(postGcRaw);
    const postGcOs = await sampleWindowsBrowserTree(browser.proc.pid, {
      preferredRendererPid: lockedRendererPid,
      cdpProcessTimeMs: postGcCdp.processTimeMs,
    });
    const weakProbes = await evaluateOn(sid, 'window.__MSN_SOAK__.getWeakProbeSummary()');

    let heapSnapshot = null;
    const shouldTakeSnapshot =
      opts.heapSnapshot === 'all' || (opts.heapSnapshot === 'first-pair' && pairIndex === 1);
    if (shouldTakeSnapshot) {
      const savePath = opts.snapshotDir
        ? join(opts.snapshotDir, `soak-p${pairIndex}-${group}.heapsnapshot`)
        : null;
      const cap = await captureHeapSnapshot(cdp, sid, {savePath});
      const analyzed = analyzeHeapSnapshot(cap.snapshot, HEAP_SENTINEL_TARGETS, {maxPathsPerName: 2, maxDepth: 32});
      const nativeCounts = countHeapNodesByTypeAndName(cap.snapshot, NATIVE_OBSERVER_TARGETS);
      heapSnapshot = {
        bytes: cap.bytes,
        savePath: cap.savePath,
        nodeCount: analyzed.nodeCount,
        edgeCount: analyzed.edgeCount,
        nativeCounts,
        targets: {
          RemovedPromotedCardSentinel: analyzed.targets.RemovedPromotedCardSentinel,
          RemovedNormalCardSentinel: analyzed.targets.RemovedNormalCardSentinel,
          RemovedLayoutSentinel: analyzed.targets.RemovedLayoutSentinel,
        },
      };
    }

    // Reconcile early checkpoints (t0_initial/start) to the verified active renderer PID
    // when multiple renderers had tied low CPU before scroll_q1.
    if (lockedRendererPid !== null) {
      for (const cp of checkpoints) {
        if (cp.os.rendererPid !== lockedRendererPid && Array.isArray(cp.os.rendererCandidates)) {
          const match = cp.os.rendererCandidates.find((c) => c.pid === lockedRendererPid);
          if (match) {
            cp.os.rendererPid = match.pid;
            cp.os.rendererUserCpuMs = match.userCpuMs;
            cp.os.rendererKernelCpuMs = match.kernelCpuMs;
            cp.os.rendererCpuMs = match.cpuMs;
            cp.os.rendererPrivateMiB = match.privateMiB;
            cp.os.rendererWorkingSetMiB = match.workingSetMiB;
          }
        }
      }
    }

    const finishedAt = new Date().toISOString();
    if (deliveryError) throw deliveryError;

    return {
      pairIndex,
      group,
      startedAt,
      finishedAt,
      browserVersion,
      popupTrace,
      checkpoints,
      chunkStats,
      diagnostic: {
        note: 'Diagnostic data collected strictly AFTER idle_end natural checkpoint; forced GC was NEVER executed during natural scroll or idle phases.',
        postIdleLivenessOk: postIdleLiveness.ok,
        postGcCdp,
        postGcOs,
        weakProbes,
        heapSnapshot,
      },
    };
  } finally {
    if (browser) {
      await closeBrowserCleanly(browser.proc, browser.cdp);
    }
    if (dirname(resolve(profileDir)) === resolve(os.tmpdir())) {
      await rm(profileDir, {recursive: true, force: true, maxRetries: 6, retryDelay: 250});
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2), process.env);
  if (opts.help) {
    printUsage();
    return;
  }
  if (process.platform !== 'win32') {
    throw new Error('This Windows MSN soak harness requires win32 for Win32_Process CPU/memory sampling.');
  }

  await access(opts.browser);
  await access(join(opts.extensionDir, 'manifest.json'));
  await access(join(opts.extensionDir, 'msn.js'));
  const manifest = JSON.parse(await readFile(join(opts.extensionDir, 'manifest.json'), 'utf8'));
  const extension = {name: manifest.name, version: manifest.version};

  const html = await renderSoakReplayHtml({
    fixturePath: REAL_DOM_FIXTURE_PATH,
    seed: opts.seed,
    maxDynamicBands: opts.maxDynamicBands,
  });

  const schedule = buildInterleavedPairs(opts.pairs);
  const startedAt = new Date().toISOString();
  const runs = [];
  let browserVersion = null;

  for (const step of schedule) {
    process.stderr.write(`\n[soak] === Starting pair ${step.pairIndex}/${opts.pairs} (${step.group}) ===\n`);
    const runResult = await runSingleSoak({
      opts,
      html,
      pairIndex: step.pairIndex,
      group: step.group,
    });
    if (!browserVersion) browserVersion = runResult.browserVersion;
    runs.push(runResult);
    if (opts.out) {
      await mkdir(dirname(opts.out), {recursive: true});
      await writeFile(
        opts.out,
        JSON.stringify({inProgress: true, startedAt, completedRuns: runs.length, totalRuns: schedule.length, runs}, null, 2),
        'utf8',
      );
    }
  }

  const finishedAt = new Date().toISOString();
  const summary = aggregateExperiment(runs);
  const cpus = os.cpus();

  const report = {
    startedAt,
    finishedAt,
    meta: {
      os: `${os.type()} ${os.release()} (${os.arch()})`,
      nodeVersion: process.version,
      cpuModel: cpus[0]?.model?.trim() || 'unknown',
      cpuCores: cpus.length,
      totalMemGiB: round2(os.totalmem() / 1024 ** 3),
    },
    browserVersion,
    config: {
      extensionDir: opts.extensionDir,
      extension,
      siteUrl: opts.siteUrl,
      browser: opts.browser,
      fixturePath: REAL_DOM_FIXTURE_PATH,
      pairs: opts.pairs,
      executionOrder: schedule.map((s) => `p${s.pairIndex}:${s.group}`),
      segments: opts.segments,
      ticksPerSegment: opts.ticksPerSegment,
      tickIntervalMs: opts.tickIntervalMs,
      idleSec: opts.idleSec,
      maxDynamicBands: opts.maxDynamicBands,
      steadyFeedCardCap: 6 + opts.maxDynamicBands * 6,
      steadyTotalConnectedCardCap: 8 + opts.maxDynamicBands * 6,
      cardChangesPerTick: 18,
      seed: opts.seed,
      heapSnapshot: opts.heapSnapshot,
    },
    observerSemantics: {
      cumulativeField: 'window[Symbol.for("quietpage.shadowFilterStats")].observerCount',
      cumulativeMeaning:
        'Monotonic count of MutationObserver instances created since page load. Production shadow-card-filter.js never decrements this counter when layout bands are removed.',
      activeObserverVerification:
        'Production stats do not export a live active-observer counter. Expected connected observers = 3 persistent (topObs, attrObs, shadowObs) + 3 upper chain containers + activeLayoutCount; actual live MutationObserver instances in V8 heap are verified separately in diagnostic.heapSnapshot after forced GC.',
    },
    summary,
    runs,
  };

  const textReport = formatTextReport(report);

  if (opts.out) {
    await mkdir(dirname(opts.out), {recursive: true});
    await writeFile(opts.out, JSON.stringify(report, null, 2), 'utf8');
  }
  if (opts.textOut) {
    await mkdir(dirname(opts.textOut), {recursive: true});
    await writeFile(opts.textOut, textReport + '\n', 'utf8');
  }

  console.log(textReport);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[soak] FAILED:', err);
    process.exitCode = 1;
  });
}
