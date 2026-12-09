import assert from 'node:assert/strict';
import os from 'node:os';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { attachPageSession, closeBrowserCleanly, launchBrowser } from '../perf/benchmark.mjs';
import { DEFAULT_BROWSER, DEFAULT_DIST_DIR } from '../perf/lib.mjs';
import { setAllListsEnabled } from '../list-switches.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const FIXTURE_PATH = join(REPO_ROOT, 'tests/fixtures/sites/amazon-au/dom-fixture.html');
const TARGET_URL = 'https://www.amazon.com.au/s?k=wireless+headphones';
const TARGET_ORIGIN = 'https://www.amazon.com.au';

function parseArgs(argv, env = process.env) {
  const opts = {
    distDir: resolve(env.TEST_DIST || DEFAULT_DIST_DIR),
    browser: env.TEST_BROWSER || DEFAULT_BROWSER,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--extension' || a === '--dist') opts.distDir = resolve(argv[++i]);
    else if (a === '--browser') opts.browser = argv[++i];
    else if (a === '--keep-lists') opts.keepLists = true;
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node tests/amazon-au/replay.mjs [--extension <distDir>] [--browser <path>] [--keep-lists]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return opts;
}

async function buildReplayHtml() {
  const fixtureHtml = await readFile(FIXTURE_PATH, 'utf8');
  const scriptBlock = `
  <script>
    window.__CLICKED_HREFS = [];
    document.addEventListener('click', (e) => {
      const a = e.target.closest('a[href]');
      if (a) {
        e.preventDefault();
        window.__CLICKED_HREFS.push(a.getAttribute('href'));
      }
    });

    window.__AMZ_REPLAY__ = {
      isVisible(el) {
        if (!el || !el.isConnected) return false;
        const s = getComputedStyle(el);
        if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      },
      inspectCard(selector) {
        const el = document.querySelector(selector);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const link = el.querySelector('h2 a[href], a[href]:not([href^="javascript:"])');
        let clickableAtCenter = null;
        if (link && this.isVisible(el)) {
          link.scrollIntoView({ block: 'center', inline: 'center' });
          const lr = link.getBoundingClientRect();
          const hit = lr.width > 0 && lr.height > 0
            ? document.elementFromPoint(Math.round(lr.left + lr.width / 2), Math.round(lr.top + lr.height / 2))
            : null;
          clickableAtCenter = Boolean(hit && el.contains(hit));
        }
        return {
          inDom: true,
          display: getComputedStyle(el).display,
          visible: this.isVisible(el),
          rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
          clickableAtCenter,
        };
      },
      clickAsin(asin) {
        const link = document.querySelector('[data-asin="' + asin + '"] h2 a[href]');
        if (!link || !this.isVisible(link)) return false;
        const before = window.__CLICKED_HREFS.length;
        link.click();
        return window.__CLICKED_HREFS.length === before + 1;
      },
      getGridReflowInfo() {
        const slot = document.querySelector('div.s-main-slot.s-result-list');
        const sr = slot.getBoundingClientRect();
        const visibleResults = [...slot.querySelectorAll(':scope > div[data-component-type="s-search-result"]')]
          .filter((el) => this.isVisible(el))
          .map((el) => {
            const r = el.getBoundingClientRect();
            return {
              asin: el.getAttribute('data-asin'),
              x: Math.round(r.x),
              y: Math.round(r.y),
              w: Math.round(r.width),
              h: Math.round(r.height),
            };
          });
        return {
          slotRect: { x: Math.round(sr.x), y: Math.round(sr.y), w: Math.round(sr.width), h: Math.round(sr.height) },
          visibleResults,
        };
      },
    };
  </script>
</body>`;
  return fixtureHtml.replace(/<\/body>/i, scriptBlock);
}

async function createSession(opts, profileDir) {
  const browser = await launchBrowser({
    browserBinary: opts.browser,
    distDir: opts.distDir,
    loadExtension: true,
    profileDir,
  });
  const sid = await attachPageSession(browser.cdp);
  await browser.cdp.send('Page.enable', {}, sid);
  await browser.cdp.send('Runtime.enable', {}, sid);

  const navigate = async (url) => {
    const loaded = browser.cdp.waitForEvent('Page.loadEventFired', (_, id) => id === sid, 20000);
    await browser.cdp.send('Page.navigate', { url }, sid);
    await loaded;
  };
  const evaluate = async (expression) => {
    const res = await browser.cdp.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sid,
    );
    if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails));
    return res.result.value;
  };
  const waitFor = async (expression, timeoutMs = 10000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (await evaluate(expression)) return true;
      await delay(100);
    }
    throw new Error(`Timed out waiting for: ${expression}`);
  };
  const openPopup = async (siteUrl) => {
    await navigate('chrome://extensions/');
    const id = await evaluate(
      "chrome.developerPrivate.getExtensionsInfo().then(xs => xs.find(x => x.name === 'Quietpage')?.id)",
    );
    assert.ok(id, 'Quietpage extension must be loaded');
    const { identifier } = await browser.cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      {
        source: `if (location.protocol === 'chrome-extension:') chrome.tabs.query = async () => [{url: ${JSON.stringify(siteUrl)}}];`,
      },
      sid,
    );
    try {
      await navigate(`chrome-extension://${id}/popup.html`);
    } finally {
      await browser.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }, sid);
    }
  };
  const togglePause = async (siteUrl, shouldPause) => {
    await openPopup(siteUrl);
    const label = shouldPause ? 'pause' : 'resume';
    await waitFor(`document.querySelector('#toggle')?.dataset.action === ${JSON.stringify(label)}`);
    await evaluate("document.querySelector('#toggle').click()");
    await waitFor("document.querySelector('#status')?.dataset.state === 'changed'");
    return evaluate('chrome.scripting.getRegisteredContentScripts()');
  };
  const close = () => closeBrowserCleanly(browser.proc, browser.cdp);

  return { cdp: browser.cdp, sid, navigate, evaluate, waitFor, openPopup, togglePause, close };
}

async function verifyReplayState(session, { filterActive, label }) {
  await session.navigate(TARGET_URL);
  await session.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');

  const promo1 = await session.evaluate(`window.__AMZ_REPLAY__.inspectCard('[data-asin="TESTASIN001"]')`);
  const promo2 = await session.evaluate(`window.__AMZ_REPLAY__.inspectCard('[data-asin="TESTASIN002"]')`);
  const promoCarouselWidget = await session.evaluate(`window.__AMZ_REPLAY__.inspectCard('[data-cel-widget="MAIN-FEATURED_ASINS_LIST-1"]')`);
  const promoVideoWidget = await session.evaluate(`window.__AMZ_REPLAY__.inspectCard('[data-cel-widget="MAIN-VIDEO_SINGLE_PRODUCT-1"]')`);
  const organicChoice = await session.evaluate(`window.__AMZ_REPLAY__.inspectCard('[data-asin="TESTASIN003"]')`);
  const organicSponsoredTitle = await session.evaluate(`window.__AMZ_REPLAY__.inspectCard('[data-asin="TESTASIN004"]')`);
  const guardAdHolderOnly = await session.evaluate(`window.__AMZ_REPLAY__.inspectCard('[data-asin="TESTASIN005"]')`);
  const guardLabelOnly = await session.evaluate(`window.__AMZ_REPLAY__.inspectCard('[data-asin="TESTASIN006"]')`);
  const widgetDeals = await session.evaluate(`window.__AMZ_REPLAY__.inspectCard('[data-cel-widget="search_result_9"]')`);
  const widgetResults = await session.evaluate(`window.__AMZ_REPLAY__.inspectCard('[data-cel-widget="MAIN-MESSAGING-1"]')`);
  const widgetMoreResults = await session.evaluate(`window.__AMZ_REPLAY__.inspectCard('[data-cel-widget="MAIN-MESSAGING-2"]')`);
  const widgetRelated = await session.evaluate(`window.__AMZ_REPLAY__.inspectCard('[data-cel-widget="MAIN-RELATED-1"]')`);
  const widgetPagination = await session.evaluate(`window.__AMZ_REPLAY__.inspectCard('[data-cel-widget="MAIN-PAGINATION-1"]')`);
  const widgetNeedHelp = await session.evaluate(`window.__AMZ_REPLAY__.inspectCard('[data-cel-widget="MAIN-FEEDBACK-1"]')`);
  const guardUnlabelledCarousel = await session.evaluate(`window.__AMZ_REPLAY__.inspectCard('[data-cel-widget="MAIN-ORGANIC_CAROUSEL-1"]')`);
  const guardUnlabelledVideo = await session.evaluate(`window.__AMZ_REPLAY__.inspectCard('[data-cel-widget="MAIN-ORGANIC_VIDEO-1"]')`);
  const outOfContainer = await session.evaluate(`window.__AMZ_REPLAY__.inspectCard('[data-asin="TESTASIN008"]')`);
  const outOfContainerCarousel = await session.evaluate(`window.__AMZ_REPLAY__.inspectCard('[data-cel-widget="OUTSIDE-CAROUSEL-1"]')`);
  const outOfContainerVideo = await session.evaluate(`window.__AMZ_REPLAY__.inspectCard('[data-cel-widget="OUTSIDE-VIDEO-1"]')`);
  const reflow = await session.evaluate('window.__AMZ_REPLAY__.getGridReflowInfo()');

  for (const [name, card] of [
    ['Sponsored A (TESTASIN001)', promo1],
    ['Sponsored B (TESTASIN002)', promo2],
    ['Sponsored Carousel s-widget (MAIN-FEATURED_ASINS_LIST-1)', promoCarouselWidget],
    ['Sponsored Brands Video s-widget (MAIN-VIDEO_SINGLE_PRODUCT-1)', promoVideoWidget],
  ]) {
    assert.equal(card?.inDom, true, `[${label}] ${name} must remain in DOM`);
    assert.equal(card?.visible, !filterActive, `[${label}] ${name} visibility mismatch`);
    if (filterActive) {
      assert.equal(card.display, 'none', `[${label}] ${name} display must be none`);
    }
  }

  for (const [name, asin, card] of [
    ["Amazon's Choice organic", 'TESTASIN003', organicChoice],
    ['Sponsored-in-title organic', 'TESTASIN004', organicSponsoredTitle],
    ['AdHolder-only single-signal', 'TESTASIN005', guardAdHolderOnly],
    ['Label-only single-signal', 'TESTASIN006', guardLabelOnly],
  ]) {
    assert.equal(card?.visible, true, `[${label}] ${name} (${asin}) must stay visible`);
    assert.equal(card?.clickableAtCenter, true, `[${label}] ${name} (${asin}) must be hit-test clickable`);
    assert.equal(await session.evaluate(`window.__AMZ_REPLAY__.clickAsin(${JSON.stringify(asin)})`), true, `[${label}] ${name} click must fire`);
  }

  for (const [name, node, expectInteractive] of [
    ['out-of-scope Today\'s deals s-widget', widgetDeals, false],
    ['normal Results s-widget', widgetResults, false],
    ['normal More results s-widget', widgetMoreResults, false],
    ['normal Related searches s-widget', widgetRelated, true],
    ['normal Pagination s-widget', widgetPagination, true],
    ['normal Need help? s-widget', widgetNeedHelp, true],
    ['unlabelled s-searchgrid-carousel guard', guardUnlabelledCarousel, true],
    ['unlabelled sbv-video-single-product guard', guardUnlabelledVideo, true],
    ['out-of-container card (TESTASIN008)', outOfContainer, true],
    ['out-of-container sponsored carousel s-widget', outOfContainerCarousel, true],
    ['out-of-container sponsored video s-widget', outOfContainerVideo, true],
  ]) {
    assert.equal(node?.visible, true, `[${label}] ${name} must stay visible`);
    if (expectInteractive) {
      assert.equal(node?.clickableAtCenter, true, `[${label}] ${name} must be hit-test clickable`);
    }
  }

  let reflowVerified = false;
  if (filterActive) {
    assert.deepEqual(
      reflow.visibleResults.map((c) => c.asin),
      ['TESTASIN003', 'TESTASIN004', 'TESTASIN005', 'TESTASIN006'],
      `[${label}] only non-ad search result cards should remain visible in grid`,
    );
    const [c0, c1, c2] = reflow.visibleResults;
    assert.ok(Math.abs(c0.x - reflow.slotRect.x) <= 2, `[${label}] first organic card must reflow to grid left edge`);
    assert.ok(Math.abs(c0.y - reflow.slotRect.y) <= 2, `[${label}] first organic card must reflow to grid top edge`);
    assert.equal(c0.y, c1.y, `[${label}] first row cards 0 and 1 must share top y`);
    assert.equal(c1.y, c2.y, `[${label}] first row cards 1 and 2 must share top y`);
    assert.equal(c1.x - (c0.x + c0.w), 0, `[${label}] zero horizontal gap between row 1 col 0 and col 1`);
    assert.equal(c2.x - (c1.x + c1.w), 0, `[${label}] zero horizontal gap between row 1 col 1 and col 2`);
    reflowVerified = true;
  }

  return {
    label,
    filterActive,
    promo1Visible: promo1.visible,
    promo2Visible: promo2.visible,
    promoCarouselWidgetVisible: promoCarouselWidget.visible,
    promoVideoWidgetVisible: promoVideoWidget.visible,
    organicChoiceVisible: organicChoice.visible,
    organicSponsoredTitleVisible: organicSponsoredTitle.visible,
    guardAdHolderOnlyVisible: guardAdHolderOnly.visible,
    guardLabelOnlyVisible: guardLabelOnly.visible,
    widgetDealsVisible: widgetDeals.visible,
    widgetResultsVisible: widgetResults.visible,
    widgetMoreResultsVisible: widgetMoreResults.visible,
    widgetRelatedVisible: widgetRelated.visible,
    widgetPaginationVisible: widgetPagination.visible,
    widgetNeedHelpVisible: widgetNeedHelp.visible,
    guardUnlabelledCarouselVisible: guardUnlabelledCarousel.visible,
    guardUnlabelledVideoVisible: guardUnlabelledVideo.visible,
    outOfContainerVisible: outOfContainer.visible,
    outOfContainerCarouselVisible: outOfContainerCarousel.visible,
    outOfContainerVideoVisible: outOfContainerVideo.visible,
    reflowVerified,
    firstRowAsins: reflow.visibleResults.slice(0, 3).map((c) => c.asin),
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const replayHtml = await buildReplayHtml();
  const profileDir = await mkdtemp(join(os.tmpdir(), 'quietpage-amazon-au-replay-'));
  const session = await createSession(opts, profileDir);

  try {
    // Site rules alone; see tests/list-switches.mjs.
    if (!opts.keepLists) await setAllListsEnabled(session, false);
    const version = await session.cdp.send('Browser.getVersion');

    // 1. Verify dynamic registrations: amazon_au:css only (no amazon_au:js), msn:js & trademe:css intact
    await session.openPopup(`${TARGET_ORIGIN}/`);
    await session.waitFor("document.querySelector('#toggle')?.dataset.action === 'pause'");
    const initialScripts = await session.evaluate('chrome.scripting.getRegisteredContentScripts()');
    const amzCss = initialScripts.find((s) => s.id === 'amazon_au:css');
    const amzJs = initialScripts.find((s) => s.id === 'amazon_au:js');
    const msnJs = initialScripts.find((s) => s.id === 'msn:js');
    const trademeCss = initialScripts.find((s) => s.id === 'trademe:css');

    assert.ok(amzCss, 'amazon_au:css must be registered');
    assert.deepEqual(amzCss.css, ['amazon_au.css']);
    assert.deepEqual(amzCss.matches, ['https://www.amazon.com.au/*']);
    assert.equal(amzCss.js, undefined, 'amazon_au:css must not register JS');
    assert.equal(amzJs, undefined, 'amazon_au:js must not be registered');
    assert.ok(msnJs, 'msn:js must remain registered');
    assert.ok(trademeCss, 'trademe:css must remain registered');

    // Intercept https://www.amazon.com.au/* offline via CDP Fetch
    let fetchError = null;
    session.cdp.on('Fetch.requestPaused', ({ requestId }) => {
      session.cdp
        .send(
          'Fetch.fulfillRequest',
          {
            requestId,
            responseCode: 200,
            responseHeaders: [
              { name: 'Content-Type', value: 'text/html; charset=utf-8' },
              { name: 'Cache-Control', value: 'no-store' },
            ],
            body: Buffer.from(replayHtml).toString('base64'),
          },
          session.sid,
        )
        .catch((err) => {
          fetchError = err;
        });
    });
    await session.cdp.send('Fetch.enable', { patterns: [{ urlPattern: `${TARGET_ORIGIN}/*` }] }, session.sid);

    const results = [];
    // Step A: Enabled
    results.push(await verifyReplayState(session, { filterActive: true, label: 'initial-enabled' }));

    // Step B: Pause Amazon via product popup -> reload & verify MSN/Trade Me untouched
    const scriptsPaused = await session.togglePause(`${TARGET_ORIGIN}/`, true);
    const amzPaused = scriptsPaused.find((s) => s.id === 'amazon_au:css');
    const msnWhileAmzPaused = scriptsPaused.find((s) => s.id === 'msn:js');
    const tmWhileAmzPaused = scriptsPaused.find((s) => s.id === 'trademe:css');
    assert.deepEqual(amzPaused?.excludeMatches, ['https://www.amazon.com.au:443/*']);
    assert.equal(msnWhileAmzPaused?.excludeMatches?.length || 0, 0, 'pausing Amazon AU must not pause MSN');
    assert.equal(tmWhileAmzPaused?.excludeMatches?.length || 0, 0, 'pausing Amazon AU must not pause Trade Me');
    results.push(await verifyReplayState(session, { filterActive: false, label: 'paused-after-reload' }));

    // Step C: Resume Amazon via product popup -> reload & verify MSN/Trade Me still untouched
    const scriptsResumed = await session.togglePause(`${TARGET_ORIGIN}/`, false);
    const amzResumed = scriptsResumed.find((s) => s.id === 'amazon_au:css');
    const msnAfterResume = scriptsResumed.find((s) => s.id === 'msn:js');
    const tmAfterResume = scriptsResumed.find((s) => s.id === 'trademe:css');
    assert.equal(amzResumed?.excludeMatches?.length || 0, 0, 'resumed amazon_au:css must clear excludeMatches');
    assert.equal(msnAfterResume?.excludeMatches?.length || 0, 0, 'MSN pause state must remain unchanged');
    assert.equal(tmAfterResume?.excludeMatches?.length || 0, 0, 'Trade Me pause state must remain unchanged');
    results.push(await verifyReplayState(session, { filterActive: true, label: 'resumed-after-reload' }));

    assert.equal(fetchError, null, `CDP Fetch delivery failed: ${fetchError}`);

    console.log(JSON.stringify({
      status: 'PASS',
      browser: version.product,
      distDir: opts.distDir,
      registeredScriptIds: initialScripts.map((s) => s.id).sort(),
      pauseIsolationVerified: {
        amazonPausedExcludeMatches: amzPaused.excludeMatches,
        msnExcludeMatchesWhileAmazonPaused: msnWhileAmzPaused.excludeMatches || [],
        trademeExcludeMatchesWhileAmazonPaused: tmWhileAmzPaused.excludeMatches || [],
        amazonResumedExcludeMatches: amzResumed.excludeMatches || [],
      },
      states: results,
    }, null, 2));
  } finally {
    await session.close();
    if (dirname(resolve(profileDir)) === resolve(os.tmpdir())) {
      await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
