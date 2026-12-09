import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { attachPageSession, closeBrowserCleanly } from '../perf/benchmark.mjs';
import { CdpClient } from '../perf/cdp.mjs';
import { DEFAULT_BROWSER, DEFAULT_DIST_DIR } from '../perf/lib.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SEARCH_URL = 'https://www.amazon.com.au/s?k=wireless+headphones';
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
  }
  return opts;
}

async function waitForDevToolsPort(userDataDir, timeoutMs = 20000) {
  const portFile = join(userDataDir, 'DevToolsActivePort');
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const text = await readFile(portFile, 'utf8');
      const port = Number(text.trim().split(/\r?\n/)[0]);
      if (Number.isInteger(port) && port > 0) return port;
    } catch {}
    await delay(150);
  }
  throw new Error('Timed out waiting for DevToolsActivePort');
}

const RULE = JSON.parse(await readFile(join(REPO_ROOT, 'rules/amazon_au.json'), 'utf8'));
const [CARD_SELECTOR, CAROUSEL_WIDGET_SELECTOR, VIDEO_WIDGET_SELECTOR] = RULE.hideSelectors;
assert.ok(CARD_SELECTOR && CAROUSEL_WIDGET_SELECTOR && VIDEO_WIDGET_SELECTOR, 'rules/amazon_au.json must define all 3 hideSelectors');

const INSPECT_LIVE_EXPR = `((selectors) => {
  const { cardSelector, carouselWidgetSelector, videoWidgetSelector } = selectors;

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0 || el.hidden) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function summarize(nodes) {
    const visible = nodes.filter(isVisible).length;
    const hidden = nodes.length - visible;
    return {
      inDom: nodes.length,
      hidden,
      visible,
    };
  }

  const slot = document.querySelector('div.s-main-slot.s-result-list');
  const allResults = [...document.querySelectorAll('div.s-main-slot.s-result-list > div[data-component-type="s-search-result"]')];
  const sponsoredCards = allResults.filter((el) => el.matches(cardSelector));
  const organicCards = allResults.filter((el) => !el.matches(cardSelector));

  const sponsoredHidden = sponsoredCards.filter((c) => !isVisible(c)).length;
  const sponsoredVisible = sponsoredCards.filter(isVisible).length;
  const organicVisible = organicCards.filter(isVisible).length;
  const organicHidden = organicCards.filter((c) => !isVisible(c)).length;

  const allWidgets = [
    ...document.querySelectorAll(
      'div.s-main-slot.s-result-list > div.s-result-item.s-widget:not([data-component-type="s-search-result"])',
    ),
  ];
  const sponsoredCarouselWidgets = allWidgets.filter((el) => el.matches(carouselWidgetSelector));
  const sponsoredVideoWidgets = allWidgets.filter((el) => el.matches(videoWidgetSelector));
  const organicWidgets = allWidgets.filter(
    (el) => !el.matches(carouselWidgetSelector) && !el.matches(videoWidgetSelector),
  );

  const carouselStats = summarize(sponsoredCarouselWidgets);
  const videoStats = summarize(sponsoredVideoWidgets);
  const sponsoredWidgetsInDom = carouselStats.inDom + videoStats.inDom;
  const sponsoredWidgetsHidden = carouselStats.hidden + videoStats.hidden;
  const sponsoredWidgetsVisible = carouselStats.visible + videoStats.visible;
  const organicWidgetsVisible = organicWidgets.filter(isVisible).length;
  const organicWidgetsHiddenNodes = organicWidgets.filter((el) => !isVisible(el));
  const organicWidgetsHidden = organicWidgetsHiddenNodes.length;
  const organicWidgetsHiddenDetails = organicWidgetsHiddenNodes.slice(0, 5).map((el) => {
    const r = el.getBoundingClientRect();
    return {
      celWidget: el.getAttribute('data-cel-widget'),
      display: getComputedStyle(el).display,
      w: Math.round(r.width),
      h: Math.round(r.height),
    };
  });

  let visibleSponsoredTextInSlot = 0;
  if (slot) {
    const walker = document.createTreeWalker(slot, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (node.textContent && node.textContent.trim() === 'Sponsored') {
        const parent = node.parentElement;
        if (parent && isVisible(parent)) visibleSponsoredTextInSlot++;
      }
    }
  }

  const visibleResults = allResults.filter(isVisible);
  const firstRowBoxes = visibleResults.slice(0, 3).map((el) => {
    const r = el.getBoundingClientRect();
    return {
      dataIndex: el.getAttribute('data-index'),
      isSponsored: el.matches(cardSelector),
      x: Math.round(r.x),
      y: Math.round(r.y),
      w: Math.round(r.width),
      h: Math.round(r.height),
    };
  });

  const slotRect = slot ? slot.getBoundingClientRect() : null;
  const noLeadingBlankHole =
    slotRect && firstRowBoxes.length >= 3
      ? Math.abs(firstRowBoxes[0].x - slotRect.x) <= 24 &&
        Math.abs(firstRowBoxes[0].y - firstRowBoxes[1].y) <= 4 &&
        Math.abs(firstRowBoxes[1].y - firstRowBoxes[2].y) <= 4
      : null;

  const nextLink = document.querySelector('a.s-pagination-next');

  const cardSampleStatus = sponsoredCards.length > 0 ? 'sufficient' : 'insufficient_samples';
  const carouselSampleStatus = carouselStats.inDom > 0 ? 'sufficient' : 'insufficient_samples';
  const videoSampleStatus = videoStats.inDom > 0 ? 'sufficient' : 'insufficient_samples';
  const widgetSampleStatus =
    carouselSampleStatus === 'sufficient' && videoSampleStatus === 'sufficient'
      ? 'sufficient'
      : 'insufficient_samples';

  return {
    href: location.href,
    totalSearchResults: allResults.length,
    sponsoredInDom: sponsoredCards.length,
    sponsoredHidden,
    sponsoredVisible,
    organicTotal: organicCards.length,
    organicVisible,
    organicHidden,
    totalWidgets: allWidgets.length,
    sponsoredCarousel: carouselStats,
    sponsoredVideo: videoStats,
    sponsoredWidgetsInDom,
    sponsoredWidgetsHidden,
    sponsoredWidgetsVisible,
    organicWidgetsTotal: organicWidgets.length,
    organicWidgetsVisible,
    organicWidgetsHidden,
    organicWidgetsHiddenDetails,
    visibleSponsoredTextInSlot,
    firstRowBoxes,
    noLeadingBlankHole,
    nextPageHref: nextLink ? nextLink.getAttribute('href') : null,
    cardSampleStatus,
    carouselSampleStatus,
    videoSampleStatus,
    widgetSampleStatus,
    sampleStatus:
      cardSampleStatus === 'sufficient' &&
      carouselSampleStatus === 'sufficient' &&
      videoSampleStatus === 'sufficient'
        ? 'sufficient'
        : 'insufficient_samples',
  };
})(${JSON.stringify({
  cardSelector: CARD_SELECTOR,
  carouselWidgetSelector: CAROUSEL_WIDGET_SELECTOR,
  videoWidgetSelector: VIDEO_WIDGET_SELECTOR,
})})`;

function evaluateCardStage(step, mode) {
  if (!step) return 'INSUFFICIENT_SAMPLES';
  if (step.organicHidden !== 0) return 'FAIL';
  if (step.organicVisible <= 0) return 'INSUFFICIENT_SAMPLES';
  const inDom = Number(step.sponsoredInDom || 0);
  if (inDom <= 0) return 'INSUFFICIENT_SAMPLES';
  if (mode === 'paused') {
    return step.sponsoredVisible === inDom && step.sponsoredHidden === 0 ? 'PASS' : 'FAIL';
  }
  return step.sponsoredHidden === inDom && step.sponsoredVisible === 0 && step.noLeadingBlankHole === true
    ? 'PASS'
    : 'FAIL';
}

function evaluateWidgetStage(step, key, mode) {
  if (!step) return 'INSUFFICIENT_SAMPLES';
  if (step.organicWidgetsHidden !== 0) return 'FAIL';
  const stats = step[key];
  const inDom = Number(stats?.inDom || 0);
  if (inDom <= 0) return 'INSUFFICIENT_SAMPLES';
  if (mode === 'paused') {
    return stats.visible === inDom && stats.hidden === 0 ? 'PASS' : 'FAIL';
  }
  return stats.hidden === inDom && stats.visible === 0 ? 'PASS' : 'FAIL';
}

function combineStatuses(statuses) {
  if (statuses.includes('FAIL')) return 'FAIL';
  if (statuses.every((s) => s === 'PASS')) return 'PASS';
  return 'INSUFFICIENT_SAMPLES';
}

export function evaluateLiveControlReport({ page1Enabled, page1Paused, page1Resumed, page2Enabled }) {
  const cardStages = {
    page1Enabled: evaluateCardStage(page1Enabled, 'enabled'),
    page1Paused: evaluateCardStage(page1Paused, 'paused'),
    page1Resumed: evaluateCardStage(page1Resumed, 'enabled'),
  };
  const carouselStages = {
    page1Enabled: evaluateWidgetStage(page1Enabled, 'sponsoredCarousel', 'enabled'),
    page1Paused: evaluateWidgetStage(page1Paused, 'sponsoredCarousel', 'paused'),
    page1Resumed: evaluateWidgetStage(page1Resumed, 'sponsoredCarousel', 'enabled'),
  };
  const videoStages = {
    page1Enabled: evaluateWidgetStage(page1Enabled, 'sponsoredVideo', 'enabled'),
    page1Paused: evaluateWidgetStage(page1Paused, 'sponsoredVideo', 'paused'),
    page1Resumed: evaluateWidgetStage(page1Resumed, 'sponsoredVideo', 'enabled'),
  };

  const categories = {
    searchResultCards: {
      status: combineStatuses(Object.values(cardStages)),
      stages: cardStages,
    },
    sponsoredCarousel: {
      status: combineStatuses(Object.values(carouselStages)),
      stages: carouselStages,
    },
    sponsoredVideo: {
      status: combineStatuses(Object.values(videoStages)),
      stages: videoStages,
    },
  };

  const page2Categories = {
    searchResultCards: evaluateCardStage(page2Enabled, 'enabled'),
    sponsoredCarousel: evaluateWidgetStage(page2Enabled, 'sponsoredCarousel', 'enabled'),
    sponsoredVideo: evaluateWidgetStage(page2Enabled, 'sponsoredVideo', 'enabled'),
  };
  const page2 = {
    status: combineStatuses(Object.values(page2Categories)),
    ...page2Categories,
  };

  const status = combineStatuses([
    categories.searchResultCards.status,
    categories.sponsoredCarousel.status,
    categories.sponsoredVideo.status,
    page2.status,
  ]);

  return {
    status,
    categories,
    page2,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const profileDir = await mkdtemp(join(tmpdir(), 'quietpage-amazon-au-live-'));
  const proc = spawn(
    opts.browser,
    [
      `--user-data-dir=${profileDir}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--window-size=1280,900',
      `--disable-extensions-except=${opts.distDir}`,
      `--load-extension=${opts.distDir}`,
      'about:blank',
    ],
    { stdio: 'ignore', windowsHide: false },
  );

  let cdp;
  try {
    const port = await waitForDevToolsPort(profileDir);
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    cdp = await CdpClient.connect(version.webSocketDebuggerUrl);
    const sid = await attachPageSession(cdp);
    await cdp.send('Page.enable', {}, sid);
    await cdp.send('Runtime.enable', {}, sid);

    const navigate = async (url) => {
      const loaded = cdp.waitForEvent('Page.loadEventFired', (_, id) => id === sid, 30000);
      await cdp.send('Page.navigate', { url }, sid);
      await loaded;
    };
    const evaluate = async (expression) => {
      const res = await cdp.send(
        'Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true },
        sid,
      );
      if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails));
      return res.result.value;
    };
    const waitFor = async (expression, timeoutMs = 15000) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        if (await evaluate(expression)) return true;
        await delay(150);
      }
      return false;
    };
    const openPopup = async (siteUrl) => {
      await navigate('chrome://extensions/');
      const id = await evaluate(
        "chrome.developerPrivate.getExtensionsInfo().then(xs => xs.find(x => x.name === 'Quietpage')?.id)",
      );
      assert.ok(id, 'Quietpage extension must be loaded');
      const { identifier } = await cdp.send(
        'Page.addScriptToEvaluateOnNewDocument',
        { source: `if (location.protocol === 'chrome-extension:') chrome.tabs.query = async () => [{url: ${JSON.stringify(siteUrl)}}];` },
        sid,
      );
      try {
        await navigate(`chrome-extension://${id}/popup.html`);
      } finally {
        await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }, sid);
      }
    };
    const togglePause = async (siteUrl, shouldPause) => {
      await openPopup(siteUrl);
      const label = shouldPause ? 'pause' : 'resume';
      assert.equal(await waitFor(`document.querySelector('#toggle')?.dataset.action === ${JSON.stringify(label)}`, 8000), true);
      await evaluate("document.querySelector('#toggle').click()");
      assert.equal(await waitFor("document.querySelector('#status')?.dataset.state === 'changed'", 8000), true);
      return evaluate('chrome.scripting.getRegisteredContentScripts()');
    };
    const waitResults = async () => {
      await waitFor("document.querySelectorAll('div.s-main-slot.s-result-list > div[data-component-type=\"s-search-result\"]').length > 10", 15000);
      await delay(1500);
      await evaluate('window.scrollTo(0, 1800)');
      await delay(1200);
      await evaluate('window.scrollTo(0, 3600)');
      await delay(1200);
      await evaluate('window.scrollTo(0, 0)');
      await delay(800);
    };

    const assertEnabledStep = (step, label) => {
      assert.equal(step.organicHidden, 0, `${label} must have 0 organic card false-hides`);
      assert.equal(step.organicWidgetsHidden, 0, `${label} must have 0 organic s-widget false-hides`);
      if (step.sponsoredInDom > 0) {
        assert.equal(step.sponsoredHidden, step.sponsoredInDom, `${label} must hide all sponsored cards`);
        assert.equal(step.sponsoredVisible, 0);
        assert.equal(step.noLeadingBlankHole, true, `${label} must reflow without leading blank hole`);
      }
      if (step.sponsoredCarousel.inDom > 0) {
        assert.equal(step.sponsoredCarousel.hidden, step.sponsoredCarousel.inDom, `${label} must hide all sponsored carousel s-widgets`);
        assert.equal(step.sponsoredCarousel.visible, 0);
      }
      if (step.sponsoredVideo.inDom > 0) {
        assert.equal(step.sponsoredVideo.hidden, step.sponsoredVideo.inDom, `${label} must hide all sponsored video s-widgets`);
        assert.equal(step.sponsoredVideo.visible, 0);
      }
    };

    const assertPausedStep = (step, label) => {
      assert.equal(step.organicHidden, 0, `${label} must have 0 organic card false-hides`);
      assert.equal(step.organicWidgetsHidden, 0, `${label} must have 0 organic s-widget false-hides`);
      if (step.sponsoredInDom > 0) {
        assert.equal(step.sponsoredVisible, step.sponsoredInDom, `${label} must restore all sponsored cards`);
        assert.equal(step.sponsoredHidden, 0);
      }
      if (step.sponsoredCarousel.inDom > 0) {
        assert.equal(step.sponsoredCarousel.visible, step.sponsoredCarousel.inDom, `${label} must restore all sponsored carousel s-widgets`);
        assert.equal(step.sponsoredCarousel.hidden, 0);
      }
      if (step.sponsoredVideo.inDom > 0) {
        assert.equal(step.sponsoredVideo.visible, step.sponsoredVideo.inDom, `${label} must restore all sponsored video s-widgets`);
        assert.equal(step.sponsoredVideo.hidden, 0);
      }
    };

    // 1. Page 1: Enabled
    await navigate(SEARCH_URL);
    await waitResults();
    const page1Enabled = await evaluate(INSPECT_LIVE_EXPR);
    assertEnabledStep(page1Enabled, 'Page 1 enabled');

    // 2. Popup Pause -> Reload & verify MSN/Trade Me untouched
    const scriptsPaused = await togglePause(`${TARGET_ORIGIN}/`, true);
    const amzPaused = scriptsPaused.find((s) => s.id === 'amazon_au:css');
    const msnPausedCheck = scriptsPaused.find((s) => s.id === 'msn:js');
    const tmPausedCheck = scriptsPaused.find((s) => s.id === 'trademe:css');
    assert.deepEqual(amzPaused?.excludeMatches, ['https://www.amazon.com.au:443/*']);
    assert.equal(msnPausedCheck?.excludeMatches?.length || 0, 0);
    assert.equal(tmPausedCheck?.excludeMatches?.length || 0, 0);

    await navigate(SEARCH_URL);
    await waitResults();
    const page1Paused = await evaluate(INSPECT_LIVE_EXPR);
    assertPausedStep(page1Paused, 'Page 1 paused');

    // 3. Popup Resume -> Reload & verify
    const scriptsResumed = await togglePause(`${TARGET_ORIGIN}/`, false);
    const amzResumed = scriptsResumed.find((s) => s.id === 'amazon_au:css');
    assert.equal(amzResumed?.excludeMatches?.length || 0, 0);

    await navigate(SEARCH_URL);
    await waitResults();
    const page1Resumed = await evaluate(INSPECT_LIVE_EXPR);
    assertEnabledStep(page1Resumed, 'Page 1 resumed');

    // 4. Pagination: Page 2 (Enabled)
    assert.ok(page1Resumed.nextPageHref, 'Page 1 must provide nextPageHref for Page 2');
    const page2Url = new URL(page1Resumed.nextPageHref, page1Resumed.href).href;
    await navigate(page2Url);
    await waitResults();
    const page2Enabled = await evaluate(INSPECT_LIVE_EXPR);
    assertEnabledStep(page2Enabled, 'Page 2 enabled');

    const report = evaluateLiveControlReport({
      page1Enabled,
      page1Paused,
      page1Resumed,
      page2Enabled,
    });

    console.log(JSON.stringify({
      status: report.status,
      categories: report.categories,
      page2: report.page2,
      browser: version.Browser,
      distDir: opts.distDir,
      observedAt: new Date().toISOString(),
      steps: {
        page1Enabled,
        page1Paused,
        page1Resumed,
        page2Enabled,
      },
    }, null, 2));
  } finally {
    await closeBrowserCleanly(proc, cdp).catch(() => {});
    if (dirname(resolve(profileDir)) === resolve(tmpdir())) {
      await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }).catch(() => {});
    }
  }
}

function isEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  // realpath both sides: macOS tmpdir symlinks vs ESM realpath'd module URL else mismatch silently.
  const entry = realpathSync(resolve(process.argv[1]));
  const self = realpathSync(fileURLToPath(metaUrl));
  return process.platform === 'win32'
    ? entry.toLowerCase() === self.toLowerCase()
    : entry === self;
}

if (isEntrypoint(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
