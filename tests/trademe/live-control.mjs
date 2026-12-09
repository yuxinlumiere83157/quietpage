import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { attachPageSession, closeBrowserCleanly } from '../perf/benchmark.mjs';
import { CdpClient } from '../perf/cdp.mjs';
import { DEFAULT_BROWSER, DEFAULT_DIST_DIR } from '../perf/lib.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const LAPTOP_URL = 'https://www.trademe.co.nz/a/search?search_string=laptop';
const IPHONE_URL = 'https://www.trademe.co.nz/a/search?search_string=iphone';
const TARGET_ORIGIN = 'https://www.trademe.co.nz';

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

const RULE = JSON.parse(await readFile(join(REPO_ROOT, 'rules/trademe.json'), 'utf8'));
const SELECTOR = RULE.hideSelectors[0];

const INSPECT_LIVE_EXPR = `((selector) => {
  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0 || el.hidden) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  const galleryRoot = document.querySelector('div.tm-marketplace-search-results_results-gallery');
  const resultsEl = document.querySelector('tm-search-results');
  const row = document.querySelector('tg-row.tm-search-results__row');
  const allSponsoredTags = [...document.querySelectorAll('tm-sponsored-listings-tag')];
  const matchedCards = [...document.querySelectorAll(selector)];

  const matchedSamples = matchedCards.map((col) => {
    const r = col.getBoundingClientRect();
    const link = col.querySelector('a[href*="/listing/"]');
    const idMatch = link?.getAttribute('href')?.match(/\\/listing\\/(\\d+)/);
    return {
      listingIdMasked: idMatch ? 'listing-***' + idMatch[1].slice(-4) : null,
      inDom: col.isConnected,
      display: getComputedStyle(col).display,
      visible: isVisible(col),
      w: Math.round(r.width),
      h: Math.round(r.height),
    };
  });

  const allCols = row ? [...row.children].filter((el) => el.tagName.toLowerCase() === 'tg-col') : [];
  const organicCols = allCols.filter((col) => !col.classList.contains('ad-card') && !col.querySelector(':scope > tm-sponsored-listings-tag') && col.querySelector('a[href*="/listing/"]'));
  const visibleOrganic = organicCols.filter(isVisible);
  const hiddenOrganic = organicCols.filter((c) => !isVisible(c));

  // Verify first visible organic card is hit-test clickable at link center
  let organicClickProbe = null;
  if (visibleOrganic.length > 0) {
    const firstLink = visibleOrganic[0].querySelector('a[href*="/listing/"]');
    if (firstLink) {
      firstLink.scrollIntoView({ block: 'center' });
      const lr = firstLink.getBoundingClientRect();
      const cx = Math.round(lr.left + lr.width / 2);
      const cy = Math.round(lr.top + lr.height / 2);
      const hit = document.elementFromPoint(cx, cy);
      organicClickProbe = {
        visible: isVisible(firstLink),
        hasHref: Boolean(firstLink.getAttribute('href')),
        clickableAtCenter: Boolean(hit && visibleOrganic[0].contains(hit)),
        rect: { w: Math.round(lr.width), h: Math.round(lr.height) },
      };
    }
  }

  // Layout gap / reflow check on first 6 visible cards in row
  const visibleListingCols = allCols.filter((col) => !col.classList.contains('ad-card') && isVisible(col) && col.querySelector('a[href*="/listing/"]'));
  const firstRowBoxes = visibleListingCols.slice(0, 6).map((col) => {
    const r = col.getBoundingClientRect();
    return {
      x: Math.round(r.x),
      y: Math.round(r.y),
      w: Math.round(r.width),
      h: Math.round(r.height),
      isSponsored: Boolean(col.querySelector(':scope > tm-sponsored-listings-tag')),
    };
  });
  let row1UniformGap = null;
  if (firstRowBoxes.length >= 3) {
    const sameTop = Math.abs(firstRowBoxes[0].y - firstRowBoxes[1].y) <= 4 && Math.abs(firstRowBoxes[1].y - firstRowBoxes[2].y) <= 4;
    const gap01 = firstRowBoxes[1].x - (firstRowBoxes[0].x + firstRowBoxes[0].w);
    const gap12 = firstRowBoxes[2].x - (firstRowBoxes[1].x + firstRowBoxes[1].w);
    row1UniformGap = {
      sameTop,
      gap01,
      gap12,
      rowLeftEdgeX: firstRowBoxes[0].x,
      rowContainerX: row ? Math.round(row.getBoundingClientRect().x) : null,
      noLeadingBlankHole: row ? Math.abs(firstRowBoxes[0].x - row.getBoundingClientRect().x) <= 24 : null,
    };
  }

  // Describe first sponsored tag's ancestor chain (useful for view-switch inspection)
  const describe = (el) => {
    const cls = typeof el.className === 'string' && el.className.trim()
      ? '.' + el.className.trim().split(/\\s+/).slice(0, 3).join('.')
      : '';
    return el.tagName.toLowerCase() + cls;
  };
  let firstTagAncestors = null;
  if (allSponsoredTags[0]) {
    firstTagAncestors = [];
    let cur = allSponsoredTags[0];
    for (let i = 0; i < 8 && cur && cur !== document.body; i++) {
      firstTagAncestors.push({ desc: describe(cur), visible: isVisible(cur), display: getComputedStyle(cur).display });
      cur = cur.parentElement;
    }
  }

  return {
    href: location.href,
    hasGalleryContainer: Boolean(galleryRoot),
    resultsParentClass: resultsEl?.parentElement?.className || null,
    totalSponsoredTagsInDom: allSponsoredTags.length,
    visibleSponsoredTags: allSponsoredTags.filter(isVisible).length,
    matchedInDom: matchedCards.length,
    matchedHidden: matchedCards.filter((c) => !isVisible(c)).length,
    matchedVisible: matchedCards.filter(isVisible).length,
    matchedSamples,
    organicTotal: organicCols.length,
    organicVisible: visibleOrganic.length,
    organicHidden: hiddenOrganic.length,
    organicClickProbe,
    firstRowBoxes: firstRowBoxes.slice(0, 3),
    row1UniformGap,
    firstTagAncestors,
  };
})(${JSON.stringify(SELECTOR)})`;

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const profileDir = await mkdtemp(join(tmpdir(), 'quietpage-trademe-live-'));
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
      const loaded = cdp.waitForEvent('Page.loadEventFired', (_, id) => id === sid, 25000);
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
      const label = shouldPause ? '暂停此站点' : '恢复此站点';
      assert.equal(await waitFor(`document.querySelector('#toggle')?.textContent === ${JSON.stringify(label)}`, 8000), true);
      await evaluate("document.querySelector('#toggle').click()");
      assert.equal(await waitFor("document.querySelector('#status')?.textContent.includes('刷新页面后生效')", 8000), true);
    };

    const waitResults = async () => {
      await waitFor("document.querySelectorAll('tg-row.tm-search-results__row a[href*=\"/listing/\"]').length > 5", 15000);
      await delay(2500);
    };

    // 1. Laptop: Enabled (default)
    await navigate(LAPTOP_URL);
    await waitResults();
    const laptopEnabled = await evaluate(INSPECT_LIVE_EXPR);

    // 2. Laptop: Spot-check pagination (Page 2) while enabled
    const clickedPage2 = await evaluate(`(() => {
      const links = [...document.querySelectorAll('a[href*="page=2"]')];
      if (links[0]) { links[0].click(); return links[0].getAttribute('href'); }
      return null;
    })()`);
    let laptopPage2Enabled = null;
    if (clickedPage2) {
      await delay(5000);
      await waitResults();
      laptopPage2Enabled = await evaluate(INSPECT_LIVE_EXPR);
    }

    // 3. Laptop: Inspect whether a List-view toggle is present in the Marketplace gallery toolbar
    const viewToggleInfo = await evaluate(`(() => {
      const toggle = [...document.querySelectorAll('main button, [class*="search"] button, [class*="view"] button')]
        .find((btn) =>
          !/browse-dropdown|global-browse/i.test(btn.className || '') &&
          (/^list$/i.test((btn.innerText || '').trim()) ||
            /list view|switch to list|display as list/i.test((btn.getAttribute('aria-label') || '') + ' ' + (btn.getAttribute('title') || ''))),
        );
      if (!toggle) return { found: false, clicked: false };
      toggle.click();
      return { found: true, clicked: true, text: (toggle.innerText || '').trim(), aria: toggle.getAttribute('aria-label') || '' };
    })()`);
    let laptopListViewEnabled = null;
    if (viewToggleInfo?.clicked) {
      await delay(3500);
      laptopListViewEnabled = await evaluate(INSPECT_LIVE_EXPR);
    }

    // 4. Laptop: Pause via real product popup -> reload -> verify sponsored visible again
    await togglePause(`${TARGET_ORIGIN}/`, true);
    await navigate(LAPTOP_URL);
    await waitResults();
    const laptopPaused = await evaluate(INSPECT_LIVE_EXPR);

    // 5. Re-enable via real product popup -> navigate to iPhone search -> verify enabled control
    await togglePause(`${TARGET_ORIGIN}/`, false);
    await navigate(IPHONE_URL);
    await waitResults();
    const iphoneEnabled = await evaluate(INSPECT_LIVE_EXPR);

    // Assertions when live ads are served
    for (const [name, sample] of [
      ['laptopEnabled', laptopEnabled],
      ['iphoneEnabled', iphoneEnabled],
    ]) {
      assert.ok(sample.organicVisible > 0, `${name}: normal organic cards must be visible`);
      assert.equal(sample.organicHidden, 0, `${name}: normal organic cards must not be hidden`);
      assert.equal(sample.organicClickProbe?.clickableAtCenter, true, `${name}: normal organic card must be clickable`);
      if (sample.matchedInDom > 0) {
        assert.equal(sample.matchedHidden, sample.matchedInDom, `${name}: all matched sponsored cards must be hidden`);
        assert.equal(sample.matchedVisible, 0, `${name}: zero matched sponsored cards may remain visible`);
        assert.equal(sample.row1UniformGap?.noLeadingBlankHole, true, `${name}: hiding must not leave a leading blank hole`);
      }
    }
    if (laptopPaused.matchedInDom > 0) {
      assert.equal(laptopPaused.matchedVisible, laptopPaused.matchedInDom, 'laptopPaused: sponsored card must reappear when paused');
    }

    console.log(JSON.stringify({
      status: 'PASS',
      browser: version.Browser,
      selector: SELECTOR,
      laptopEnabled,
      laptopPaused,
      laptopPage2Enabled,
      viewToggleInfo,
      laptopListViewEnabled,
      iphoneEnabled,
    }, null, 2));
  } finally {
    if (cdp) await closeBrowserCleanly(proc, cdp);
    else {
      try { proc.kill('SIGTERM'); } catch {}
    }
    if (dirname(resolve(profileDir)) === resolve(tmpdir())) {
      await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
