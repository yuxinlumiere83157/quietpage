import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import {mkdtemp, rm} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

import {attachPageSession, closeBrowserCleanly, launchBrowser} from '../perf/benchmark.mjs';
import {DEFAULT_BROWSER} from '../perf/lib.mjs';
import {setAllListsEnabled} from '../list-switches.mjs';
import {
  DEFAULT_FIXTURE_PATH,
  TEST_ONLY_FILTERS,
  assertCounterexampleInvariants,
  assertFeedState,
  assertRecycleResult,
  expectedVisibilityMap,
  loadFixture,
  renderReplayHtml,
} from './lib.mjs';
import {REAL_DOM_FIXTURE_PATH, renderRealDomReplayHtml} from './real-fixture.mjs';

function printUsage() {
  console.log(`Usage: node tests/msn-feed/replay.mjs [options]

Offline MSN feed replay & regression test harness.
Reuses local HTTP server, headless Edge/Chrome launcher, and product pause popup semantics.

Options:
  --fixture <path>      Path to JSON fixture (default: tests/msn-feed/fixtures/synthetic.json)
  --keep-lists          Keep the block lists on (by default they are switched off, so that only
                        the site rule hides anything; see tests/list-switches.mjs)
  --real-fixture        Load captured real Declarative Shadow DOM fixture (tests/fixtures/sites/msn-feed/dom-fixture.html)
  --extension <dir>     Built extension directory to test real product behavior + pause/enable/pause
  --site-url <url>      Optional site URL when using --extension (e.g. https://www.msn.com/en-nz)
  --inject-bug <name>   Run assertions directly against a test-only buggy filter (expects non-zero exit):
                        bug-false-positive-size | bug-false-positive-text | bug-stale-recycle
  --browser <path>      Chromium/Edge binary path (env: TEST_BROWSER)
  --serve-only          Start local replay page HTTP server and wait for Ctrl+C
  -h, --help            Show this help
`);
}

function parseArgs(argv, env = process.env) {
  const opts = {
    fixturePath: DEFAULT_FIXTURE_PATH,
    realFixture: false,
    extensionDir: null,
    siteUrl: null,
    injectBug: null,
    browser: env.TEST_BROWSER || DEFAULT_BROWSER,
    serveOnly: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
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
      case '--fixture':
        opts.fixturePath = resolve(next());
        break;
      case '--real-fixture':
        opts.realFixture = true;
        break;
      case '--extension':
        opts.extensionDir = resolve(next());
        break;
      case '--site-url':
        opts.siteUrl = next();
        break;
      case '--inject-bug':
        opts.injectBug = next();
        break;
      case '--browser':
        opts.browser = next();
        break;
      case '--keep-lists':
        opts.keepLists = true;
        break;
      case '--serve-only':
        opts.serveOnly = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

export async function startReplayServer(html) {
  const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const {pathname} = new URL(req.url || '/', 'http://127.0.0.1');
    if (pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    return res.end(html);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const {port} = server.address();
  return {
    port,
    url: `http://msn-replay.localhost:${port}/`,
    async close() {
      await new Promise((r) => server.close(r));
    },
  };
}

function createBrowserSession({browserBinary, extensionDir, profileDir}) {
  let browser = null;
  let sid = null;

  async function start() {
    browser = await launchBrowser({
      browserBinary,
      distDir: extensionDir || '',
      loadExtension: Boolean(extensionDir),
      profileDir,
    });
    sid = await attachPageSession(browser.cdp);
    return {cdp: browser.cdp, sid};
  }

  async function stop() {
    if (!browser) return;
    await closeBrowserCleanly(browser.proc, browser.cdp);
    browser = null;
    sid = null;
  }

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

  async function addDocumentScript(source) {
    const {identifier} = await browser.cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      {source},
      sid,
    );
    return identifier;
  }

  async function removeDocumentScript(identifier) {
    await browser.cdp.send('Page.removeScriptToEvaluateOnNewDocument', {identifier}, sid);
  }

  // Reuses the exact product popup pause/resume flow from tests/pause/smoke.mjs
  async function openPopup(siteUrl) {
    await navigate('chrome://extensions/');
    const id = await evaluate(
      "chrome.developerPrivate.getExtensionsInfo().then(xs => xs.find(x => x.name === 'Quietpage')?.id)",
    );
    if (!id) throw new Error('Quietpage extension not found in chrome://extensions/');
    const identifier = await addDocumentScript(
      `if (location.protocol === 'chrome-extension:') chrome.tabs.query = async () => [{url: ${JSON.stringify(siteUrl)}}];`,
    );
    try {
      await navigate(`chrome-extension://${id}/popup.html`);
    } finally {
      await removeDocumentScript(identifier);
    }
  }

  async function togglePause(siteUrl, shouldPause) {
    await openPopup(siteUrl);
    const expectedLabel = shouldPause ? 'pause' : 'resume';
    await waitFor(`document.querySelector('#toggle')?.dataset.action === ${JSON.stringify(expectedLabel)}`);
    await evaluate("document.querySelector('#toggle').click()");
    await waitFor("document.querySelector('#status')?.dataset.state === 'changed'");
  }

  return {
    start,
    stop,
    navigate,
    evaluate,
    waitFor,
    addDocumentScript,
    removeDocumentScript,
    openPopup,
    togglePause,
  };
}

async function settleMutations(session) {
  await session.evaluate(
    'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 40))))',
  );
}

/**
 * Runs the complete feed verification cycle on the current page URL:
 * 1. Initial viewport cards (promoted, normal, same-size video counterexample, "Sponsored" title counterexample)
 * 2. Scroll-appended cards (promoted, normal)
 * 3. DOM node recycling: promoted -> normal (same node identity + visible again)
 * 4. DOM node recycling: normal -> promoted (same node identity + hidden when filterActive)
 */
async function verifyFeedCycle(session, {url, fixture, filterActive, label}) {
  await session.navigate(url);
  await settleMutations(session);

  // 1. Initial viewport
  const initialSnapshot = await session.evaluate('window.__MSN_REPLAY__.inspectAll()');
  assertFeedState(
    initialSnapshot,
    expectedVisibilityMap(fixture.cards.initial, filterActive),
    `${label}:initial`,
  );
  assertCounterexampleInvariants(initialSnapshot, fixture);

  // 2. Scroll append
  const appended = await session.evaluate('window.__MSN_REPLAY__.triggerScroll()');
  assert.equal(appended, true, `[${label}:scroll] expected scroll to append cards`);
  await settleMutations(session);

  const afterScrollSnapshot = await session.evaluate('window.__MSN_REPLAY__.inspectAll()');
  assertFeedState(
    afterScrollSnapshot,
    expectedVisibilityMap([...fixture.cards.initial, ...fixture.cards.scroll], filterActive),
    `${label}:scroll`,
  );

  // 3. Recycle promoted -> normal on the exact same DOM host node
  const p2n = await session.evaluate("window.__MSN_REPLAY__.recycleCard('promotedToNormal')");
  await settleMutations(session);
  const p2nCard = await session.evaluate(
    `window.__MSN_REPLAY__.inspectCard(${JSON.stringify(p2n.cardId)})`,
  );
  assertRecycleResult({
    recycleInfo: p2n,
    cardSnapshot: p2nCard,
    expectedKind: 'normal',
    expectedVisible: true,
    contextLabel: `${label}:recycle-promoted-to-normal`,
  });

  // 4. Recycle normal -> promoted on the exact same DOM host node
  const n2p = await session.evaluate("window.__MSN_REPLAY__.recycleCard('normalToPromoted')");
  await settleMutations(session);
  const n2pCard = await session.evaluate(
    `window.__MSN_REPLAY__.inspectCard(${JSON.stringify(n2p.cardId)})`,
  );
  assertRecycleResult({
    recycleInfo: n2p,
    cardSnapshot: n2pCard,
    expectedKind: 'promoted',
    expectedVisible: !filterActive,
    contextLabel: `${label}:recycle-normal-to-promoted`,
  });
}

async function runWithTempProfile({browserBinary, extensionDir, keepLists}, fn) {
  const profileDir = await mkdtemp(join(os.tmpdir(), 'quietpage-msn-feed-replay-'));
  const session = createBrowserSession({browserBinary, extensionDir, profileDir});
  try {
    const handles = await session.start();
    // Site rules alone; see tests/list-switches.mjs.
    if (extensionDir && !keepLists) await setAllListsEnabled(session, false);
    return await fn(session, handles);
  } finally {
    await session.stop();
    if (dirname(resolve(profileDir)) === resolve(os.tmpdir())) {
      await rm(profileDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
    }
  }
}

async function runRealFixtureProductAcceptance({opts, passed}) {
  if (!opts.extensionDir) {
    throw new Error('--real-fixture product acceptance requires --extension <distDir>');
  }
  const realHtml = await renderRealDomReplayHtml(REAL_DOM_FIXTURE_PATH);
  const targetUrl = opts.siteUrl || 'https://www.msn.com/en-nz';
  const targetOrigin = new URL(targetUrl).origin;
  const SCROLL_BATCHES = 10;

  let browserVersion = null;
  let shadowCheck = null;
  let pausedGrid = null;
  let enabledGrid = null;
  let scrollPerfOff = null;
  let scrollPerfOn = null;
  let filterStats = null;

  await runWithTempProfile(
    {browserBinary: opts.browser, extensionDir: opts.extensionDir, keepLists: opts.keepLists},
    async (session, {cdp, sid}) => {
      browserVersion = await cdp.send('Browser.getVersion');
      let deliveryError = null;
      cdp.on('Fetch.requestPaused', ({requestId}) => {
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
              body: Buffer.from(realHtml).toString('base64'),
            },
            sid,
          )
          .catch((err) => {
            deliveryError = err;
          });
      });
      await cdp.send('Fetch.enable', {patterns: [{urlPattern: `${targetOrigin}/*`}]}, sid);

      const assertInitialCards = (cards, filterActive, label) => {
        assert.equal(cards['nativead-river-3']?.visible, !filterActive, `[${label}] nativead-river-3 visibility`);
        assert.equal(cards['nativead-river-4']?.visible, !filterActive, `[${label}] nativead-river-4 visibility`);
        assert.equal(cards['AA29nEUY']?.visible, true, `[${label}] adjacent 300x304 normal video card must stay visible`);
        assert.equal(cards['ce-sponsored-title']?.visible, true, `[${label}] normal card with "Sponsored" in title must stay visible`);
        assert.equal(cards['ce-only-ad-attr']?.visible, true, `[${label}] single-signal [ad]-only card must stay visible`);
        assert.equal(cards['ce-only-native-label']?.visible, true, `[${label}] single-signal label-only card must stay visible`);
      };

      // 1. Pause via product popup -> reload -> verify unfiltered baseline + 5 open shadow roots + OFF scroll perf
      await session.togglePause(targetOrigin + '/', true);
      await session.navigate(targetUrl);
      await settleMutations(session);

      shadowCheck = await session.evaluate('window.__MSN_REAL_REPLAY__.verifyFiveShadowLayers()');
      assert.equal(shadowCheck.allFiveOpen, true, 'All 5 open ShadowRoots must exist');
      assert.equal(shadowCheck.ownerFromLabelAId, 'nativead-river-3');
      assert.equal(shadowCheck.ownerFromLabelBId, 'nativead-river-4');
      assert.equal(shadowCheck.videoCardId, 'AA29nEUY');
      assert.equal(shadowCheck.videoCardWidth, 300);
      assert.equal(shadowCheck.videoCardHeight, 304);
      passed.push('real-dom:5-open-shadow-roots + label->cs-responsive-card + adjacent 300x304 video AA29nEUY');

      const pausedCards = await session.evaluate('window.__MSN_REAL_REPLAY__.inspectAll()');
      assertInitialCards(pausedCards, false, 'paused-1');
      assert.equal(await session.evaluate('window.__MSN_REAL_REPLAY__.getFilterStats()'), null, 'Filter must not run while paused');
      pausedGrid = await session.evaluate('window.__MSN_REAL_REPLAY__.getGridMetrics()');
      scrollPerfOff = await session.evaluate(`window.__MSN_REAL_REPLAY__.appendScrollBatches(${SCROLL_BATCHES})`);
      await settleMutations(session);
      const pausedAfterScroll = await session.evaluate('window.__MSN_REAL_REPLAY__.inspectAll()');
      for (const id of scrollPerfOff.createdIds) {
        assert.equal(pausedAfterScroll[id]?.visible, true, `[paused-1:scroll] ${id} must stay visible while paused`);
      }
      passed.push('real-dom:paused-1 (all cards + scroll batches visible, filter inactive)');

      // 2. Enable via product popup -> reload -> verify initial, single-signal counterexamples, grid, scroll perf, bidirectional recycle
      await session.togglePause(targetOrigin + '/', false);
      await session.navigate(targetUrl);
      await settleMutations(session);

      const enabledCards = await session.evaluate('window.__MSN_REAL_REPLAY__.inspectAll()');
      assertInitialCards(enabledCards, true, 'enabled');
      enabledGrid = await session.evaluate('window.__MSN_REAL_REPLAY__.getGridMetrics()');
      passed.push('real-dom:enabled-initial (both promoted cards hidden; normal video + Sponsored-title + 2 single-signal counterexamples visible)');

      // Out-of-scope counterexample: same-named cs-responsive-feed-layout created via attachShadow outside entry-point chain
      await session.evaluate('window.__MSN_REAL_REPLAY__.createOutOfScopeLayout()');
      await settleMutations(session);
      const outOfScopeCard = await session.evaluate("window.__MSN_REAL_REPLAY__.inspectOutOfScopeCard('out-of-scope-ad')");
      assert.equal(
        outOfScopeCard?.visible,
        true,
        `[enabled:out-of-scope] card outside target feed container chain was falsely hidden (got ${JSON.stringify(outOfScopeCard)})`,
      );
      passed.push('real-dom:out-of-scope-counterexample (dynamic attachShadow cs-responsive-feed-layout outside feed chain stays visible)');

      // Move an already-hidden card (nativead-river-3) out of the target feed chain -> must restore visibility, while nativead-river-4 in feed stays hidden
      const moved = await session.evaluate("window.__MSN_REAL_REPLAY__.moveHiddenCardOutOfTargetChain('nativead-river-3')");
      await settleMutations(session);
      const movedCardState = await session.evaluate("window.__MSN_REAL_REPLAY__.inspectOutOfScopeCard('nativead-river-3')");
      const feedAfterMove = await session.evaluate('window.__MSN_REAL_REPLAY__.inspectAll()');
      assert.equal(moved.sameNode, true);
      assert.equal(
        movedCardState?.visible,
        true,
        `[enabled:move-out] previously hidden host moved out of target chain must restore visibility (got ${JSON.stringify(movedCardState)})`,
      );
      assert.equal(
        feedAfterMove['nativead-river-4']?.visible,
        false,
        '[enabled:move-out] promoted card remaining inside target feed chain must stay hidden',
      );
      passed.push('real-dom:move-out-restores-visibility (moved hidden host restored visible; remaining feed promoted card still hidden)');

      scrollPerfOn = await session.evaluate(`window.__MSN_REAL_REPLAY__.appendScrollBatches(${SCROLL_BATCHES})`);
      await settleMutations(session);
      const enabledAfterScroll = await session.evaluate('window.__MSN_REAL_REPLAY__.inspectAll()');
      for (let b = 1; b <= SCROLL_BATCHES; b += 1) {
        assert.equal(enabledAfterScroll[`scroll-${b}-promoted`]?.visible, false, `scroll-${b}-promoted must be hidden`);
        assert.equal(enabledAfterScroll[`scroll-${b}-normal`]?.visible, true, `scroll-${b}-normal must be visible`);
        assert.equal(enabledAfterScroll[`scroll-${b}-only-ad`]?.visible, true, `scroll-${b}-only-ad must be visible`);
        assert.equal(enabledAfterScroll[`scroll-${b}-sponsored-title`]?.visible, true, `scroll-${b}-sponsored-title must be visible`);
      }
      passed.push(`real-dom:enabled-scroll (${SCROLL_BATCHES} dynamic attachShadow batches = ${scrollPerfOn.createdIds.length} cards verified)`);

      // Bidirectional same-node recycling
      const p2n = await session.evaluate('window.__MSN_REAL_REPLAY__.recyclePromotedToNormal()');
      await settleMutations(session);
      const afterP2n = await session.evaluate('window.__MSN_REAL_REPLAY__.inspectAll()');
      assert.equal(p2n.sameNode, true);
      assert.equal(afterP2n['nativead-river-4']?.sameRegisteredNode, true);
      assert.equal(afterP2n['nativead-river-4']?.visible, true, 'Recycled promoted->normal card must become visible on same node');

      const n2p = await session.evaluate('window.__MSN_REAL_REPLAY__.recycleNormalToPromoted()');
      await settleMutations(session);
      const afterN2p = await session.evaluate('window.__MSN_REAL_REPLAY__.inspectAll()');
      assert.equal(n2p.sameNode, true);
      assert.equal(afterN2p['ce-sponsored-title']?.sameRegisteredNode, true);
      assert.equal(afterN2p['ce-sponsored-title']?.visible, false, 'Recycled normal->promoted card must become hidden on same node');
      passed.push('real-dom:bidirectional-recycle (promoted->normal unhidden & normal->promoted hidden on exact same DOM hosts)');

      filterStats = await session.evaluate('window.__MSN_REAL_REPLAY__.getFilterStats()');

      // 3. Pause again via product popup -> reload -> verify unhidden again
      await session.togglePause(targetOrigin + '/', true);
      await session.navigate(targetUrl);
      await settleMutations(session);
      const paused2Cards = await session.evaluate('window.__MSN_REAL_REPLAY__.inspectAll()');
      assertInitialCards(paused2Cards, false, 'paused-2');
      assert.equal(await session.evaluate('window.__MSN_REAL_REPLAY__.getFilterStats()'), null);
      passed.push('real-dom:paused-2 (second pause + reload restores both promoted cards)');

      if (deliveryError) throw deliveryError;
    },
  );

  const adjacentShifted = ['AA29nEUY', 'ce-sponsored-title', 'ce-only-ad-attr', 'ce-only-native-label'].some((id) => {
    const a = pausedGrid.slotRects[id];
    const b = enabledGrid.slotRects[id];
    return a.x !== b.x || a.y !== b.y || a.width !== b.width || a.height !== b.height;
  });

  console.log('=== MSN Feed Real DOM Fixture Product Acceptance ===');
  console.log(`Browser : ${browserVersion?.product} (${opts.browser})`);
  console.log(`Fixture : ${REAL_DOM_FIXTURE_PATH} (real Declarative Shadow DOM, zero test reference filter)`);
  console.log(`Ext Dist: ${opts.extensionDir}`);
  console.log(`5-Layer : ${JSON.stringify(shadowCheck)}`);
  console.log(`Grid    : layoutPaused=${pausedGrid.layoutWidth}x${pausedGrid.layoutHeight}, layoutEnabled=${enabledGrid.layoutWidth}x${enabledGrid.layoutHeight}, adjacentCardsShifted=${adjacentShifted}`);
  console.log(`          pausedSlots =${JSON.stringify(pausedGrid.slotRects)}`);
  console.log(`          enabledSlots=${JSON.stringify(enabledGrid.slotRects)}`);
  console.log(`Scroll  : batches=${SCROLL_BATCHES} (${scrollPerfOff.createdIds.length} dynamic cards) | OFF=${scrollPerfOff.elapsedMs}ms | ON=${scrollPerfOn.elapsedMs}ms`);
  console.log(`Observer: ${JSON.stringify(filterStats)}`);
  console.log('');
  for (const item of passed) console.log(`  [PASS] ${item}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2), process.env);
  if (opts.help) {
    printUsage();
    return;
  }

  if (opts.realFixture) {
    const passed = [];
    await runRealFixtureProductAcceptance({opts, passed});
    return;
  }

  const fixture = await loadFixture(opts.fixturePath);
  const html = renderReplayHtml(fixture);
  const server = await startReplayServer(html);

  if (opts.serveOnly) {
    console.log(`MSN feed replay server listening at ${server.url}`);
    console.log(`Fixture: ${opts.fixturePath} (synthetic=${Boolean(fixture.synthetic)})`);
    process.on('SIGINT', async () => {
      await server.close();
      process.exit(0);
    });
    return;
  }

  const passed = [];
  const failed = [];
  const skipped = [];
  const negativeControls = [];

  try {
    // Mode 1: Direct buggy-filter injection (demonstrates real non-zero exit code on failure)
    if (opts.injectBug) {
      const script = TEST_ONLY_FILTERS[opts.injectBug];
      if (!script) {
        throw new Error(
          `Unknown --inject-bug "${opts.injectBug}". Expected one of: ${Object.keys(TEST_ONLY_FILTERS)
            .filter((k) => k.startsWith('bug-'))
            .join(', ')}`,
        );
      }
      await runWithTempProfile({browserBinary: opts.browser, extensionDir: null}, async (session) => {
        const id = await session.addDocumentScript(script);
        try {
          await verifyFeedCycle(session, {
            url: server.url,
            fixture,
            filterActive: true,
            label: `inject-bug:${opts.injectBug}`,
          });
        } finally {
          await session.removeDocumentScript(id);
        }
      });
      console.error(`[UNEXPECTED PASS] Buggy filter "${opts.injectBug}" was not caught.`);
      process.exitCode = 1;
      return;
    }

    // Mode 2: Real built extension mode (for product integration)
    if (opts.extensionDir) {
      const targetUrl = opts.siteUrl || server.url;
      const targetOrigin = new URL(targetUrl).origin;
      await runWithTempProfile(
        {browserBinary: opts.browser, extensionDir: opts.extensionDir, keepLists: opts.keepLists},
        async (session, {cdp, sid}) => {
          let deliveryError = null;
          if (opts.siteUrl && targetUrl.startsWith('https://')) {
            cdp.on('Fetch.requestPaused', ({requestId}) => {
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
          }

          // 1. Initial enabled state
          await verifyFeedCycle(session, {
            url: targetUrl,
            fixture,
            filterActive: true,
            label: 'product:initial-enabled',
          });
          passed.push('product:initial-enabled (initial + scroll + counterexamples + recycle)');

          // 2. Pause -> reload -> verify unhidden
          await session.togglePause(targetOrigin + '/', true);
          await verifyFeedCycle(session, {
            url: targetUrl,
            fixture,
            filterActive: false,
            label: 'product:paused-1',
          });
          passed.push('product:paused-1 (pause + reload restores promoted cards)');

          // 3. Enable -> reload -> verify hidden again
          await session.togglePause(targetOrigin + '/', false);
          await verifyFeedCycle(session, {
            url: targetUrl,
            fixture,
            filterActive: true,
            label: 'product:re-enabled',
          });
          passed.push('product:re-enabled (resume + reload re-applies filtering + recycle)');

          // 4. Pause again -> reload -> verify unhidden again
          await session.togglePause(targetOrigin + '/', true);
          await verifyFeedCycle(session, {
            url: targetUrl,
            fixture,
            filterActive: false,
            label: 'product:paused-2',
          });
          passed.push('product:paused-2 (second pause + reload restores promoted cards)');

          if (deliveryError) throw deliveryError;
        },
      );
    } else {
      // Mode 3: Default harness verification mode (runs in real headless browser, no product extension yet)
      await runWithTempProfile({browserBinary: opts.browser, extensionDir: null}, async (session) => {
        // Suite A: Replay page baseline (proves harness itself hides nothing)
        await verifyFeedCycle(session, {
          url: server.url,
          fixture,
          filterActive: false,
          label: 'baseline-unfiltered',
        });
        passed.push(
          'baseline-unfiltered: initial, same-size video (300x250), "Sponsored" title, scroll append, recycle node identity (0 cards hidden by harness)',
        );

        // Suite B: Test-only reference filter self-check (proves well-behaved filter passes all assertions)
        const refId = await session.addDocumentScript(TEST_ONLY_FILTERS.reference);
        try {
          await verifyFeedCycle(session, {
            url: server.url,
            fixture,
            filterActive: true,
            label: 'harness-reference-filter',
          });
          passed.push(
            'harness-reference-filter: per-card visibility for initial/scroll, counterexamples preserved, promoted->normal unhidden on same node, normal->promoted hidden on same node',
          );
        } finally {
          await session.removeDocumentScript(refId);
        }

        // Suite C: Negative controls (proves assertions catch false positives and stale recycle bugs)
        for (const [bugName, expectedPattern] of [
          ['bug-false-positive-size', /counterexample-same-size-video/],
          ['bug-false-positive-text', /counterexample-sponsored-title/],
          ['bug-stale-recycle', /recycle-promoted-to-normal.*expected visible=true, got visible=false/],
        ]) {
          const bugId = await session.addDocumentScript(TEST_ONLY_FILTERS[bugName]);
          let caughtError = null;
          try {
            await verifyFeedCycle(session, {
              url: server.url,
              fixture,
              filterActive: true,
              label: `negative-control:${bugName}`,
            });
          } catch (err) {
            caughtError = err;
          } finally {
            await session.removeDocumentScript(bugId);
          }

          if (!caughtError) {
            failed.push(`negative-control:${bugName} did not fail as expected`);
          } else {
            assert.match(
              caughtError.message,
              expectedPattern,
              `negative-control:${bugName} failed with unexpected error: ${caughtError.message}`,
            );
            negativeControls.push({bug: bugName, caughtError: caughtError.message});
            passed.push(`negative-control:${bugName} caught expected AssertionError`);
          }
        }
      });

      // Suite D: Product extension & pause -> enable -> pause, not counted as passed
      skipped.push(
        'product-extension:initial+scroll+recycle (PENDING product integration; run with --extension <dir>)',
      );
      skipped.push(
        'product-extension:pause->enable->pause with reload semantics (PENDING product integration; run with --extension <dir>)',
      );
    }
  } finally {
    await server.close();
  }

  console.log('=== MSN Feed Offline Replay Report ===');
  console.log(`Fixture : ${opts.fixturePath} (synthetic=${Boolean(fixture.synthetic)})`);
  console.log(`Mode    : ${opts.extensionDir ? `product extension (${opts.extensionDir})` : 'harness self-check + negative controls'}`);
  console.log(`Summary : passed=${passed.length}, failed=${failed.length}, skipped=${skipped.length} (skipped not counted as passed)`);
  console.log('');
  console.log('Passed assertions:');
  for (const item of passed) console.log(`  [PASS] ${item}`);
  if (negativeControls.length > 0) {
    console.log('');
    console.log('Negative controls (actual errors caught):');
    for (const nc of negativeControls) {
      console.log(`  [CAUGHT ${nc.bug}] ${nc.caughtError}`);
    }
  }
  if (skipped.length > 0) {
    console.log('');
    console.log('Skipped / pending product integration (not counted as passed):');
    for (const item of skipped) console.log(`  [SKIP] ${item}`);
  }
  if (failed.length > 0) {
    console.log('');
    console.log('Failed assertions:');
    for (const item of failed) console.log(`  [FAIL] ${item}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[msn-feed-replay] FAILED:', err.message || err);
    process.exitCode = 1;
  });
}
