import assert from 'node:assert/strict';
import os from 'node:os';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

import {attachPageSession, closeBrowserCleanly, launchBrowser} from '../perf/benchmark.mjs';
import {setAllListsEnabled} from '../list-switches.mjs';
import {DEFAULT_BROWSER, round2, summarizeMetric} from '../perf/lib.mjs';
import {sampleWindowsProcessTreeMemory} from '../perf/win-memory.mjs';
import {analyzeHeapSnapshot, captureHeapSnapshot, forceGarbageCollection} from './heap-snapshot.mjs';
import {renderLifecycleReplayHtml} from './lifecycle-fixture.mjs';
import {REAL_DOM_FIXTURE_PATH} from './real-fixture.mjs';

const SENTINEL_NAMES = [
  'RemovedPromotedCardSentinel',
  'RemovedNormalCardSentinel',
  'RemovedLayoutSentinel',
  'RemovedEntryPointSentinel',
  'NegativeControlCardSentinel',
];

function printUsage() {
  console.log(`Usage: node tests/msn-feed/lifecycle.mjs [options]

MSN long-session lifecycle, node reclamation, and subtree-move verification harness.
Compares Enabled vs Paused (via product popup + reload) on the 5-layer open Shadow DOM fixture.

Options:
  --mode <mode>         full | benchmark | regression (default: regression)
  --extension <dir>     Built extension directory (required)
  --site-url <url>      Target MSN URL (default: https://www.msn.com/en-nz)
  --browser <path>      Chromium/Edge binary path (env: TEST_BROWSER)
  --sessions <n>        Independent sessions per group in benchmark/full mode (default: 3)
  --warmup <n>          Warmup cycles per session (default: 2)
  --cycles <n>          Measured steady-state cycles per session (default: 24)
  --seed <n>            Deterministic PRNG seed (default: 20261203)
  --snapshot-dir <dir>  Optional local directory to persist .heapsnapshot files (outside git)
  --out <file>          Optional JSON report output file
  --keep-lists          Keep the block lists on (by default they are switched off, so that only
                        the site rule hides anything; see tests/list-switches.mjs)
  --report-only         Do not exit non-zero on product defect findings (for baseline evidence capture)
  -h, --help            Show this help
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
    mode: 'regression',
    extensionDir: null,
    siteUrl: 'https://www.msn.com/en-nz',
    browser: env.TEST_BROWSER || DEFAULT_BROWSER,
    sessions: 3,
    warmup: 2,
    cycles: 24,
    seed: 20261203,
    snapshotDir: null,
    out: null,
    reportOnly: false,
    keepLists: false,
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
      case '--mode':
        opts.mode = next();
        if (!['full', 'benchmark', 'regression'].includes(opts.mode)) {
          throw new Error(`Invalid --mode: ${opts.mode}`);
        }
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
      case '--keep-lists':
        opts.keepLists = true;
        break;
      case '--sessions':
        opts.sessions = parseIntOpt(next(), '--sessions', 1);
        break;
      case '--warmup':
        opts.warmup = parseIntOpt(next(), '--warmup', 0);
        break;
      case '--cycles':
        opts.cycles = parseIntOpt(next(), '--cycles', 1);
        break;
      case '--seed':
        opts.seed = parseIntOpt(next(), '--seed', 0);
        break;
      case '--snapshot-dir':
        opts.snapshotDir = resolve(next());
        break;
      case '--out':
        opts.out = resolve(next());
        break;
      case '--report-only':
        opts.reportOnly = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

async function runWithSession({browserBinary, extensionDir, html, siteUrl, keepLists}, fn) {
  const profileDir = await mkdtemp(join(os.tmpdir(), 'quietpage-msn-lifecycle-'));
  const targetOrigin = new URL(siteUrl).origin;
  let browser = null;
  let sid = null;
  let deliveryError = null;

  try {
    browser = await launchBrowser({
      browserBinary,
      distDir: extensionDir,
      loadExtension: true,
      profileDir,
    });
    sid = await attachPageSession(browser.cdp);
    await browser.cdp.send('Performance.enable', {}, sid);
    const browserVersion = await browser.cdp.send('Browser.getVersion');

    browser.cdp.on('Fetch.requestPaused', ({requestId}) => {
      browser.cdp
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
    await browser.cdp.send('Fetch.enable', {patterns: [{urlPattern: `${targetOrigin}/*`}]}, sid);

    async function navigate(url) {
      const loaded = browser.cdp.waitForEvent('Page.loadEventFired', (_, id) => id === sid, 20000);
      await browser.cdp.send('Page.navigate', {url}, sid);
      await loaded;
    }

    async function evaluate(expression) {
      const res = await browser.cdp.send(
        'Runtime.evaluate',
        {expression, awaitPromise: true, returnByValue: true},
        sid,
        60000,
      );
      if (res.exceptionDetails) {
        throw new Error(`Page evaluation failed: ${JSON.stringify(res.exceptionDetails)}`);
      }
      return res.result.value;
    }

    async function waitFor(expression, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await evaluate(expression)) return;
        await delay(50);
      }
      throw new Error(`Condition not reached within ${timeoutMs}ms: ${expression}`);
    }

    async function openPopup(originSlash) {
      await navigate('chrome://extensions/');
      const id = await evaluate(
        "chrome.developerPrivate.getExtensionsInfo().then(xs => xs.find(x => x.name === 'Quietpage')?.id)",
      );
      if (!id) throw new Error('Quietpage extension not found in chrome://extensions/');
      const {identifier} = await browser.cdp.send(
        'Page.addScriptToEvaluateOnNewDocument',
        {
          source: `if (location.protocol === 'chrome-extension:') chrome.tabs.query = async () => [{url: ${JSON.stringify(originSlash)}}];`,
        },
        sid,
      );
      try {
        await navigate(`chrome-extension://${id}/popup.html`);
      } finally {
        await browser.cdp.send('Page.removeScriptToEvaluateOnNewDocument', {identifier}, sid);
      }
    }

    async function setPaused(shouldPause) {
      await openPopup(targetOrigin + '/');
      const wantAction = shouldPause ? 'pause' : 'resume';
      const otherAction = shouldPause ? 'resume' : 'pause';
      await waitFor(
        `(() => { const t = document.querySelector('#toggle')?.dataset.action; return t === ${JSON.stringify(wantAction)} || t === ${JSON.stringify(otherAction)}; })()`,
      );
      const currentAction = await evaluate("document.querySelector('#toggle')?.dataset.action");
      if (currentAction === wantAction) {
        await evaluate("document.querySelector('#toggle').click()");
        await waitFor("document.querySelector('#status')?.dataset.state === 'changed'");
      }
    }

    async function settlePage() {
      await evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 40))))');
    }

    async function samplePerfMetrics() {
      const {metrics} = await browser.cdp.send('Performance.getMetrics', {}, sid);
      const map = Object.fromEntries(metrics.map((m) => [m.name, m.value]));
      const MiB = 1024 * 1024;
      return {
        nodes: map.Nodes ?? null,
        documents: map.Documents ?? null,
        jsEventListeners: map.JSEventListeners ?? null,
        jsHeapUsedMiB: map.JSHeapUsedSize != null ? round2(map.JSHeapUsedSize / MiB) : null,
        jsHeapTotalMiB: map.JSHeapTotalSize != null ? round2(map.JSHeapTotalSize / MiB) : null,
      };
    }

    async function sampleProcessTree() {
      const mem = await sampleWindowsProcessTreeMemory(browser.proc.pid);
      return {
        processCount: mem.processCount,
        privateMiB: round2(mem.privateMiB),
        workingSetMiB: round2(mem.workingSetMiB),
      };
    }

    const session = {
      cdp: browser.cdp,
      sid,
      pid: browser.proc.pid,
      browserVersion,
      navigate,
      evaluate,
      setPaused,
      settlePage,
      samplePerfMetrics,
      sampleProcessTree,
    };

    // Site rules alone; see tests/list-switches.mjs.
    if (!keepLists) await setAllListsEnabled(session, false);
    const result = await fn(session);
    if (deliveryError) throw deliveryError;
    return result;
  } finally {
    if (browser) {
      await closeBrowserCleanly(browser.proc, browser.cdp);
    }
    if (dirname(resolve(profileDir)) === resolve(os.tmpdir())) {
      await rm(profileDir, {recursive: true, force: true, maxRetries: 6, retryDelay: 250});
    }
  }
}

async function runBenchmarkSession({opts, html, group, sessionIndex}) {
  const filterActive = group === 'enabled';
  return runWithSession(
    {browserBinary: opts.browser, extensionDir: opts.extensionDir, html, siteUrl: opts.siteUrl, keepLists: opts.keepLists},
    async (session) => {
      if (filterActive) {
        await session.setPaused(false);
      } else {
        await session.setPaused(true);
      }
      await session.navigate(opts.siteUrl);
      await session.settlePage();

      // Verify initial page state
      const initialFeed = await session.evaluate('window.__MSN_LIFECYCLE__.inspectActiveFeed()');
      assert.equal(initialFeed.layoutCount, 1, `[${group}:s${sessionIndex}] initial layoutCount`);
      assert.equal(initialFeed.totalCards, 6, `[${group}:s${sessionIndex}] initial totalCards`);
      assert.equal(initialFeed.promotedCount, 2, `[${group}:s${sessionIndex}] initial promotedCount`);
      assert.equal(initialFeed.normalVisible, 4, `[${group}:s${sessionIndex}] initial normalVisible`);
      if (filterActive) {
        assert.equal(initialFeed.promotedHidden, 2, `[${group}:s${sessionIndex}] enabled must hide 2 initial promoted cards`);
      } else {
        assert.equal(initialFeed.promotedHidden, 0, `[${group}:s${sessionIndex}] paused must show 2 initial promoted cards`);
        assert.equal(await session.evaluate('window.__MSN_LIFECYCLE__.getFilterStats()'), null);
      }

      // Warmup cycles (excluded from steady-state deltas)
      for (let w = 1; w <= opts.warmup; w += 1) {
        const res = await session.evaluate(
          `window.__MSN_LIFECYCLE__.runSteadyStateCycle(${-opts.warmup + w - 1}, {expectFilterActive: ${filterActive}})`,
        );
        assert.equal(res.endActiveCardCount, 6);
        assert.equal(res.endActiveLayoutCount, 1);
      }
      // Reset weak probes after warmup so measured probes reflect measured cycles cleanly.
      await session.evaluate('window.__MSN_LIFECYCLE__.clearWeakProbes()');
      await session.settlePage();

      const startAt = new Date().toISOString();
      const baselinePerf = await session.samplePerfMetrics();
      const baselineProcMem = await session.sampleProcessTree();
      const baselineStats = await session.evaluate('window.__MSN_LIFECYCLE__.getFilterStats()');

      // Natural-run measured cycles (no forced GC)
      const checkpointSet = new Set([
        Math.max(1, Math.floor(opts.cycles / 3)),
        Math.max(1, Math.floor((2 * opts.cycles) / 3)),
        opts.cycles,
      ]);
      const cycles = [];
      for (let c = 1; c <= opts.cycles; c += 1) {
        const cRes = await session.evaluate(
          `window.__MSN_LIFECYCLE__.runSteadyStateCycle(${c}, {expectFilterActive: ${filterActive}})`,
        );
        // Verify invariants inside every cycle
        assert.equal(cRes.endActiveCardCount, 6, `[${group}:s${sessionIndex}:c${c}] endActiveCardCount`);
        assert.equal(cRes.endActiveLayoutCount, 1, `[${group}:s${sessionIndex}:c${c}] endActiveLayoutCount`);
        assert.equal(cRes.endNormalVisible, 4, `[${group}:s${sessionIndex}:c${c}] endNormalVisible`);
        assert.equal(
          cRes.endPromotedHidden,
          filterActive ? 2 : 0,
          `[${group}:s${sessionIndex}:c${c}] endPromotedHidden`,
        );
        assert.equal(cRes.insertedCheck.adPlainVisible, !filterActive);
        assert.equal(cRes.insertedCheck.adFlexVisible, !filterActive);
        assert.equal(cRes.insertedCheck.bandBAdImpVisible, !filterActive);
        assert.equal(cRes.insertedCheck.normalVisible, true);
        assert.equal(cRes.insertedCheck.onlyAdVisible, true);
        assert.equal(cRes.insertedCheck.onlyLabelVisible, true);
        assert.equal(cRes.recycleMid.p2nVisible, true);
        assert.equal(cRes.recycleMid.n2pVisible, !filterActive);
        assert.equal(cRes.recycleEnd.pRestoredHidden, filterActive);
        assert.equal(cRes.recycleEnd.nRestoredVisible, true);
        assert.equal(cRes.recycleEnd.nRestoredInlineDisplay, 'flex');
        assert.equal(cRes.detachedOutState.visible, true);
        assert.equal(cRes.detachedOutState.inlineDisplay, 'flex');
        assert.equal(cRes.detachedOutState.inlineDisplayPriority, '');
        assert.equal(cRes.reattachedInState.visible, !filterActive);

        const perf = await session.samplePerfMetrics();
        const procMem = checkpointSet.has(c) ? await session.sampleProcessTree() : null;
        cycles.push({
          cycle: c,
          timestamp: new Date().toISOString(),
          insertSyncMs: cRes.insertSyncMs,
          removeSyncMs: cRes.removeSyncMs,
          totalMs: cRes.totalMs,
          perf,
          procMem,
          stats: cRes.stats
            ? {
                observerCount: cRes.stats.observerCount,
                callbackCount: cRes.stats.callbackCount,
                mutationsProcessed: cRes.stats.mutationsProcessed,
                nodesProcessed: cRes.stats.nodesProcessed,
                cardsEvaluated: cRes.stats.cardsEvaluated,
                cardsHidden: cRes.stats.cardsHidden,
                cardsRestored: cRes.stats.cardsRestored,
                attachShadowHits: cRes.stats.attachShadowHits,
              }
            : null,
        });
      }

      const endNaturalAt = new Date().toISOString();
      const endNaturalPerf = cycles[cycles.length - 1].perf;
      const endNaturalProcMem = cycles[cycles.length - 1].procMem;

      // Separate diagnostic pass: forced GC + WeakRef check (+ HeapSnapshot on session 1)
      await forceGarbageCollection(session.cdp, session.sid, 3);
      await session.settlePage();
      await forceGarbageCollection(session.cdp, session.sid, 2);
      const postGcPerf = await session.samplePerfMetrics();
      const postGcProcMem = await session.sampleProcessTree();
      const weakSummary = await session.evaluate('window.__MSN_LIFECYCLE__.getWeakProbeSummary()');

      let heapAnalysis = null;
      if (sessionIndex === 1) {
        const snapPath = opts.snapshotDir
          ? join(opts.snapshotDir, `steady-${group}-s${sessionIndex}.heapsnapshot`)
          : null;
        const cap = await captureHeapSnapshot(session.cdp, session.sid, {savePath: snapPath});
        const analyzed = analyzeHeapSnapshot(cap.snapshot, SENTINEL_NAMES);
        heapAnalysis = {
          bytes: cap.bytes,
          savePath: cap.savePath,
          nodeCount: analyzed.nodeCount,
          targets: analyzed.targets,
        };
      }

      return {
        group,
        sessionIndex,
        browserVersion: session.browserVersion,
        startAt,
        endNaturalAt,
        baselinePerf,
        baselineProcMem,
        baselineStats,
        endNaturalPerf,
        endNaturalProcMem,
        postGcPerf,
        postGcProcMem,
        deltas: {
          nodesNatural: endNaturalPerf.nodes - baselinePerf.nodes,
          nodesPostGc: postGcPerf.nodes - baselinePerf.nodes,
          documentsPostGc: postGcPerf.documents - baselinePerf.documents,
          jsHeapUsedNaturalMiB: round2(endNaturalPerf.jsHeapUsedMiB - baselinePerf.jsHeapUsedMiB),
          jsHeapUsedPostGcMiB: round2(postGcPerf.jsHeapUsedMiB - baselinePerf.jsHeapUsedMiB),
          privateNaturalMiB: round2(endNaturalProcMem.privateMiB - baselineProcMem.privateMiB),
          privatePostGcMiB: round2(postGcProcMem.privateMiB - baselineProcMem.privateMiB),
        },
        timing: {
          insertSyncMs: summarizeMetric(cycles.map((c) => c.insertSyncMs)),
          removeSyncMs: summarizeMetric(cycles.map((c) => c.removeSyncMs)),
          totalMs: summarizeMetric(cycles.map((c) => c.totalMs)),
        },
        weakSummary,
        heapAnalysis,
        cycles,
      };
    },
  );
}

/**
 * Runs all deterministic lifecycle & retention edge-case checks on the extension:
 *  1. Negative control (proves WeakRef + HeapSnapshot catch retained removed cards + print retaining chain)
 *  2. Permanent removal of top-level <entry-point> with no subsequent feed mutations (GC + HeapSnapshot)
 *  3. Permanent removal of light-DOM wrapper containing <entry-point> (GC + HeapSnapshot)
 *  4. Subtree moves to other containers (layout -> light DOM + re-attach; entry-point -> shadowRoot + back)
 *     verifying original inline display, priority, and actual visibility
 *  5. Replacing <entry-point> after initial bootstrap (off-DOM attachShadow + Declarative Shadow DOM setHTMLUnsafe)
 */
async function runLifecycleEdgeCases({opts, html}) {
  const findings = [];
  const cases = {};
  let browserVersion = null;

  const recordCheck = (name, ok, detail) => {
    findings.push({name, ok, detail});
  };

  // --- Case 1: Negative Control + Steady-State Card/Layout Removal GC Proof ---
  cases.negativeControlAndSteadyRemoval = await runWithSession(
    {browserBinary: opts.browser, extensionDir: opts.extensionDir, html, siteUrl: opts.siteUrl, keepLists: opts.keepLists},
    async (session) => {
      browserVersion = session.browserVersion;
      await session.setPaused(false);
      await session.navigate(opts.siteUrl);
      await session.settlePage();

      // Run 3 steady-state cycles (removes 36 cards + 6 layouts without fixture retention)
      for (let i = 1; i <= 3; i += 1) {
        await session.evaluate(`window.__MSN_LIFECYCLE__.runSteadyStateCycle(${i}, {expectFilterActive: true})`);
      }
      // Install 2 intentionally retained negative-control cards
      const negSetup = await session.evaluate('window.__MSN_LIFECYCLE__.installNegativeControlRetainedCards(2)');

      await forceGarbageCollection(session.cdp, session.sid, 3);
      await session.settlePage();
      await forceGarbageCollection(session.cdp, session.sid, 2);
      const weakWithNeg = await session.evaluate('window.__MSN_LIFECYCLE__.getWeakProbeSummary()');

      const snapPath = opts.snapshotDir ? join(opts.snapshotDir, 'case1-negative-control.heapsnapshot') : null;
      const cap = await captureHeapSnapshot(session.cdp, session.sid, {savePath: snapPath});
      const analyzed = analyzeHeapSnapshot(cap.snapshot, SENTINEL_NAMES);

      // Release negative control and confirm those 2 cards now get collected.
      await session.evaluate('window.__MSN_LIFECYCLE__.releaseNegativeControl()');
      await forceGarbageCollection(session.cdp, session.sid, 3);
      await session.settlePage();
      await forceGarbageCollection(session.cdp, session.sid, 2);
      const weakAfterRelease = await session.evaluate('window.__MSN_LIFECYCLE__.getWeakProbeSummary()');

      const negCaught =
        weakWithNeg.byKind['negative-control']?.aliveNodes === 2 &&
        analyzed.targets.NegativeControlCardSentinel.count === 2;
      const negReleased = weakAfterRelease.byKind['negative-control']?.aliveNodes === 0;
      const steadyPromotedRetained =
        (weakWithNeg.byKind['cycle-card-remove-promoted']?.aliveNodes || 0) +
        (weakWithNeg.byKind['cycle-whole-layout-promoted']?.aliveNodes || 0);
      const steadyNormalRetained =
        (weakWithNeg.byKind['cycle-card-remove-normal']?.aliveNodes || 0) +
        (weakWithNeg.byKind['cycle-whole-layout-normal']?.aliveNodes || 0);
      const steadyLayoutRetained =
        (weakWithNeg.byKind['cycle-layout-remove-empty']?.aliveNodes || 0) +
        (weakWithNeg.byKind['cycle-layout-remove-whole']?.aliveNodes || 0);

      recordCheck(
        'negative-control-detects-retained-cards',
        negCaught && negReleased,
        {negCaught, negReleased, heapNegCount: analyzed.targets.NegativeControlCardSentinel.count},
      );
      recordCheck(
        'steady-card-and-layout-removal-reclaimed',
        steadyPromotedRetained === 0 && steadyNormalRetained === 0 && steadyLayoutRetained === 0,
        {steadyPromotedRetained, steadyNormalRetained, steadyLayoutRetained},
      );

      return {
        negSetup,
        weakWithNeg,
        weakAfterRelease,
        heapSummary: {
          bytes: cap.bytes,
          savePath: cap.savePath,
          targets: analyzed.targets,
        },
      };
    },
  );

  // --- Case 2: Permanent removal of top-level <entry-point> with no subsequent feed mutations ---
  cases.permanentRemoveEntryPoint = await runWithSession(
    {browserBinary: opts.browser, extensionDir: opts.extensionDir, html, siteUrl: opts.siteUrl, keepLists: opts.keepLists},
    async (session) => {
      await session.setPaused(false);
      await session.navigate(opts.siteUrl);
      await session.settlePage();

      const beforePerf = await session.samplePerfMetrics();
      const scenario = await session.evaluate('window.__MSN_LIFECYCLE__.scenarioPermanentRemoveEntryPoint()');
      assert.equal(scenario.beforeRemove.ad3Visible, false);
      assert.equal(scenario.beforeRemove.ad4Visible, false);
      assert.equal(scenario.beforeRemove.extraAdVisible, false);
      assert.equal(scenario.beforeRemove.extraNormalVisible, true);
      assert.equal(scenario.entryPointConnected, false);
      assert.equal(scenario.normalContentVisible, true);

      await forceGarbageCollection(session.cdp, session.sid, 3);
      await session.settlePage();
      await forceGarbageCollection(session.cdp, session.sid, 2);

      const afterGcPerf = await session.samplePerfMetrics();
      const weakSummary = await session.evaluate('window.__MSN_LIFECYCLE__.getWeakProbeSummary()');
      const snapPath = opts.snapshotDir ? join(opts.snapshotDir, 'case2-ep-permanent-remove.heapsnapshot') : null;
      const cap = await captureHeapSnapshot(session.cdp, session.sid, {savePath: snapPath});
      const analyzed = analyzeHeapSnapshot(cap.snapshot, SENTINEL_NAMES);

      const retainedPromoted = weakSummary.byKind['ep-perm-remove-promoted']?.aliveNodes ?? 0;
      const retainedEp = weakSummary.byKind['ep-perm-remove-ep']?.aliveNodes ?? 0;
      const retainedLayout = weakSummary.byKind['ep-perm-remove-layout']?.aliveNodes ?? 0;
      recordCheck(
        'permanent-remove-entry-point-reclaimed',
        retainedPromoted === 0 && retainedEp === 0 && retainedLayout === 0,
        {
          retainedPromoted,
          retainedLayout,
          retainedEp,
          heapPromotedCount: analyzed.targets.RemovedPromotedCardSentinel.count,
          heapEpCount: analyzed.targets.RemovedEntryPointSentinel.count,
        },
      );

      return {
        beforePerf,
        afterGcPerf,
        scenario,
        weakSummary,
        heapSummary: {
          bytes: cap.bytes,
          savePath: cap.savePath,
          targets: analyzed.targets,
        },
      };
    },
  );

  // --- Case 3: Permanent removal of light-DOM wrapper containing <entry-point> ---
  cases.permanentRemoveWrapper = await runWithSession(
    {browserBinary: opts.browser, extensionDir: opts.extensionDir, html, siteUrl: opts.siteUrl, keepLists: opts.keepLists},
    async (session) => {
      await session.setPaused(false);
      await session.navigate(opts.siteUrl);
      await session.settlePage();

      const scenario = await session.evaluate('window.__MSN_LIFECYCLE__.scenarioPermanentRemoveWrapper()');
      assert.equal(scenario.beforeRemove.ad3Visible, false);
      assert.equal(scenario.beforeRemove.ad4Visible, false);

      await forceGarbageCollection(session.cdp, session.sid, 3);
      await session.settlePage();
      await forceGarbageCollection(session.cdp, session.sid, 2);

      const weakSummary = await session.evaluate('window.__MSN_LIFECYCLE__.getWeakProbeSummary()');
      const retainedPromoted = weakSummary.byKind['wrapper-remove-promoted']?.aliveNodes ?? 0;
      const retainedEp = weakSummary.byKind['wrapper-remove-ep']?.aliveNodes ?? 0;
      recordCheck(
        'permanent-remove-wrapper-reclaimed',
        retainedPromoted === 0 && retainedEp === 0,
        {retainedPromoted, retainedEp},
      );

      return {scenario, weakSummary};
    },
  );

  // --- Case 4: Move full subtrees to other containers (light DOM & shadow DOM) + inline display + reattach ---
  cases.moveSubtreesToOtherContainers = await runWithSession(
    {browserBinary: opts.browser, extensionDir: opts.extensionDir, html, siteUrl: opts.siteUrl, keepLists: opts.keepLists},
    async (session) => {
      await session.setPaused(false);
      await session.navigate(opts.siteUrl);
      await session.settlePage();

      const res = await session.evaluate('window.__MSN_LIFECYCLE__.scenarioMoveSubtreesToOtherContainers()');

      // C1: Layout moved to light DOM #other-container -> all cards visible with exact original inline display/priority
      const c1OutOk =
        res.afterLayoutMoveOut.plain.visible === true &&
        res.afterLayoutMoveOut.plain.inlineDisplay === '' &&
        res.afterLayoutMoveOut.plain.inlineDisplayPriority === '' &&
        res.afterLayoutMoveOut.flex.visible === true &&
        res.afterLayoutMoveOut.flex.inlineDisplay === 'flex' &&
        res.afterLayoutMoveOut.flex.inlineDisplayPriority === '' &&
        res.afterLayoutMoveOut.flex.computedDisplay === 'flex' &&
        res.afterLayoutMoveOut.imp.visible === true &&
        res.afterLayoutMoveOut.imp.inlineDisplay === 'grid' &&
        res.afterLayoutMoveOut.imp.inlineDisplayPriority === 'important' &&
        res.afterLayoutMoveOut.imp.computedDisplay === 'grid' &&
        res.afterLayoutMoveOut.norm.visible === true &&
        res.afterLayoutMoveOut.norm.inlineDisplay === 'inline-block' &&
        res.afterLayoutMoveOut.normalPageContentVisible === true;

      recordCheck('subtree-move-layout-out-restores-inline-display-and-visibility', c1OutOk, res.afterLayoutMoveOut);

      // C1-reattach: Layout moved back into cs-super-container -> promoted cards hidden again, normal stays visible
      const c1ReattachOk =
        res.afterLayoutReattach.plain.visible === false &&
        res.afterLayoutReattach.flex.visible === false &&
        res.afterLayoutReattach.imp.visible === false &&
        res.afterLayoutReattach.norm.visible === true;
      recordCheck('subtree-move-layout-reattach-refilters', c1ReattachOk, res.afterLayoutReattach);

      // C2: Entire <entry-point> moved into another shadowRoot (#other-shadow-shell) -> out of verified chain.
      // All previously hidden cards inside it must restore visibility + original inline display + priority.
      const c2OutOk =
        res.afterEpMoveToShadow.epRootIsDocument === false &&
        res.afterEpMoveToShadow.ad3.visible === true &&
        res.afterEpMoveToShadow.ad3.inlineDisplay === '' &&
        res.afterEpMoveToShadow.epMoveFlex.visible === true &&
        res.afterEpMoveToShadow.epMoveFlex.inlineDisplay === 'flex' &&
        res.afterEpMoveToShadow.epMoveFlex.inlineDisplayPriority === '' &&
        res.afterEpMoveToShadow.epMoveFlex.computedDisplay === 'flex' &&
        res.afterEpMoveToShadow.epMoveImp.visible === true &&
        res.afterEpMoveToShadow.epMoveImp.inlineDisplay === 'block' &&
        res.afterEpMoveToShadow.epMoveImp.inlineDisplayPriority === 'important' &&
        res.afterEpMoveToShadow.video.visible === true &&
        res.afterEpMoveToShadow.shellNormalVisible === true &&
        res.afterEpMoveToShadow.normalPageContentVisible === true;
      recordCheck('subtree-move-entry-point-out-of-document-restores-visibility', c2OutOk, res.afterEpMoveToShadow);

      // C3: Move <entry-point> back into document -> promoted cards must be hidden again.
      const c3BackOk =
        res.afterEpMoveBackToDoc.epRootIsDocument === true &&
        res.afterEpMoveBackToDoc.ad3.visible === false &&
        res.afterEpMoveBackToDoc.epMoveFlex.visible === false &&
        res.afterEpMoveBackToDoc.epMoveImp.visible === false &&
        res.afterEpMoveBackToDoc.video.visible === true;
      recordCheck('subtree-move-entry-point-back-to-document-refilters', c3BackOk, res.afterEpMoveBackToDoc);

      return res;
    },
  );

  // --- Case 5: Replace <entry-point> after initial bootstrap (topObs disconnected) ---
  cases.replaceEntryPointAfterBootstrap = await runWithSession(
    {browserBinary: opts.browser, extensionDir: opts.extensionDir, html, siteUrl: opts.siteUrl, keepLists: opts.keepLists},
    async (session) => {
      await session.setPaused(false);
      await session.navigate(opts.siteUrl);
      await session.settlePage();

      const res = await session.evaluate('window.__MSN_LIFECYCLE__.scenarioReplaceEntryPointAfterBootstrap()');

      const d1Ok = res.d1Result.ad?.visible === false && res.d1Result.normal?.visible === true;
      const d2Ok = res.d2Result.hasD2Layout === true && res.d2Result.ad?.visible === false && res.d2Result.normal?.visible === true;
      recordCheck('replace-entry-point-offdom-after-bootstrap-filters', d1Ok, res.d1Result);
      recordCheck('replace-entry-point-declarative-shadow-after-bootstrap-filters', d2Ok, res.d2Result);

      return res;
    },
  );

  return {browserVersion, findings, cases};
}

function summarizeGroupSessions(sessions) {
  return {
    sessions: sessions.length,
    cyclesPerSession: sessions[0]?.cycles.length || 0,
    insertSyncMedianMs: summarizeMetric(sessions.map((s) => s.timing.insertSyncMs.median)),
    removeSyncMedianMs: summarizeMetric(sessions.map((s) => s.timing.removeSyncMs.median)),
    cycleTotalMedianMs: summarizeMetric(sessions.map((s) => s.timing.totalMs.median)),
    nodesNaturalDelta: summarizeMetric(sessions.map((s) => s.deltas.nodesNatural)),
    nodesPostGcDelta: summarizeMetric(sessions.map((s) => s.deltas.nodesPostGc)),
    documentsPostGcDelta: summarizeMetric(sessions.map((s) => s.deltas.documentsPostGc)),
    jsHeapNaturalDeltaMiB: summarizeMetric(sessions.map((s) => s.deltas.jsHeapUsedNaturalMiB)),
    jsHeapPostGcDeltaMiB: summarizeMetric(sessions.map((s) => s.deltas.jsHeapUsedPostGcMiB)),
    privateNaturalDeltaMiB: summarizeMetric(sessions.map((s) => s.deltas.privateNaturalMiB)),
    privatePostGcDeltaMiB: summarizeMetric(sessions.map((s) => s.deltas.privatePostGcMiB)),
    weakProbesAliveNodes: sessions.map((s) => s.weakSummary.aliveNodes),
    weakProbesTotal: sessions.map((s) => s.weakSummary.total),
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2), process.env);
  if (opts.help) {
    printUsage();
    return;
  }
  if (!opts.extensionDir) {
    throw new Error('--extension <dir> is required');
  }

  const html = await renderLifecycleReplayHtml({
    fixturePath: REAL_DOM_FIXTURE_PATH,
    seed: opts.seed,
  });

  const report = {
    startedAt: new Date().toISOString(),
    mode: opts.mode,
    config: {
      extensionDir: opts.extensionDir,
      siteUrl: opts.siteUrl,
      browser: opts.browser,
      sessions: opts.sessions,
      warmup: opts.warmup,
      cycles: opts.cycles,
      seed: opts.seed,
      fixturePath: REAL_DOM_FIXTURE_PATH,
    },
    browserVersion: null,
    benchmark: null,
    edgeCases: null,
  };

  if (opts.mode === 'benchmark' || opts.mode === 'full') {
    const enabledSessions = [];
    const pausedSessions = [];
    // Interleaved Paused / Enabled schedule (AB / BA / AB)
    for (let s = 1; s <= opts.sessions; s += 1) {
      const order = s % 2 === 1 ? ['paused', 'enabled'] : ['enabled', 'paused'];
      for (const group of order) {
        process.stderr.write(`[lifecycle] benchmark session ${s}/${opts.sessions} (${group})...\n`);
        const res = await runBenchmarkSession({opts, html, group, sessionIndex: s});
        if (!report.browserVersion) report.browserVersion = res.browserVersion;
        if (group === 'enabled') enabledSessions.push(res);
        else pausedSessions.push(res);
      }
    }
    report.benchmark = {
      summary: {
        paused: summarizeGroupSessions(pausedSessions),
        enabled: summarizeGroupSessions(enabledSessions),
      },
      sessions: {
        paused: pausedSessions,
        enabled: enabledSessions,
      },
    };
  }

  if (opts.mode === 'regression' || opts.mode === 'full') {
    process.stderr.write('[lifecycle] running edge-case & retention suite...\n');
    const edge = await runLifecycleEdgeCases({opts, html});
    if (!report.browserVersion) report.browserVersion = edge.browserVersion;
    report.edgeCases = edge;
  }

  report.finishedAt = new Date().toISOString();

  if (opts.out) {
    await mkdir(dirname(opts.out), {recursive: true});
    await writeFile(opts.out, JSON.stringify(report, null, 2), 'utf8');
  }

  console.log('=== MSN Long-Session Lifecycle & Node Reclamation Report ===');
  console.log(`Browser  : ${report.browserVersion?.product} (${opts.browser})`);
  console.log(`Extension: ${opts.extensionDir}`);
  console.log(`Mode     : ${opts.mode} | seed=${opts.seed}`);

  if (report.benchmark) {
    const p = report.benchmark.summary.paused;
    const e = report.benchmark.summary.enabled;
    console.log('');
    console.log(`--- Steady-State Benchmark (${opts.sessions} sessions/group, ${opts.warmup} warmup + ${opts.cycles} cycles) ---`);
    console.log(`  Paused  : insertMed=${p.insertSyncMedianMs.median}ms | removeMed=${p.removeSyncMedianMs.median}ms | nodesPostGcDelta=${p.nodesPostGcDelta.median} | heapPostGcDelta=${p.jsHeapPostGcDeltaMiB.median} MiB | privatePostGcDelta=${p.privatePostGcDeltaMiB.median} MiB | weakAlive=[${p.weakProbesAliveNodes.join(',')}] / [${p.weakProbesTotal.join(',')}]`);
    console.log(`  Enabled : insertMed=${e.insertSyncMedianMs.median}ms | removeMed=${e.removeSyncMedianMs.median}ms | nodesPostGcDelta=${e.nodesPostGcDelta.median} | heapPostGcDelta=${e.jsHeapPostGcDeltaMiB.median} MiB | privatePostGcDelta=${e.privatePostGcDeltaMiB.median} MiB | weakAlive=[${e.weakProbesAliveNodes.join(',')}] / [${e.weakProbesTotal.join(',')}]`);
  }

  let failedCount = 0;
  if (report.edgeCases) {
    console.log('');
    console.log('--- Lifecycle Edge-Case & Retention Checks ---');
    for (const f of report.edgeCases.findings) {
      const tag = f.ok ? '[PASS]' : '[FAIL]';
      if (!f.ok) failedCount += 1;
      console.log(`  ${tag} ${f.name}`);
      if (!f.ok) {
        console.log(`         detail: ${JSON.stringify(f.detail)}`);
      }
    }
  }

  if (opts.out) {
    console.log(`\nReport saved to: ${opts.out}`);
  }

  if (failedCount > 0 && !opts.reportOnly) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[msn-lifecycle] FAILED:', err.stack || err.message || err);
    process.exitCode = 1;
  });
}
