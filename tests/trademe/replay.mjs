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
const FIXTURE_PATH = join(REPO_ROOT, 'tests/fixtures/sites/trademe/dom-fixture.html');
const TARGET_URL = 'https://www.trademe.co.nz/a/marketplace/computers/laptops/laptops/search?search_string=laptop';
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
    else if (a === '--keep-lists') opts.keepLists = true;
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node tests/trademe/replay.mjs [--extension <distDir>] [--browser <path>] [--keep-lists]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return opts;
}

async function buildReplayHtml() {
  const fixtureHtml = await readFile(FIXTURE_PATH, 'utf8');
  const bodyMatch = fixtureHtml.match(/<body>([\s\S]*?)<\/body>/i);
  if (!bodyMatch) throw new Error('dom-fixture.html missing <body>');

  // Inject SuperFeatured counterexample (100005), single-signal counterexamples inside gallery row,
  // and out-of-scope counterexamples outside gallery ancestor, while preserving dom-fixture.html cards verbatim.
  const extraInsideRow = `
            <!-- 5. Negative example C: IsSuperFeatured organic listing without Sponsored tag (100005) -->
            <tg-col flexcontents="true" sm="12" order="5" class="l-col l-col--has-flex-contents ng-star-inserted">
              <tm-search-card-switcher compact="false">
                <tm-marketplace-search-card class="tm-marketplace-search-card--super-feature ng-star-inserted">
                  <div class="tm-marketplace-search-card__wrapper ng-star-inserted">
                    <div class="tm-marketplace-search-card__card o-card">
                      <a rel="nofollow" class="tm-marketplace-search-card__detail-section tm-marketplace-search-card__detail-section--link" href="/a/marketplace/computers/laptops/laptops/toshiba/listing/100005">
                        <div class="tm-marketplace-search-card__location">Auckland</div>
                        <div class="tm-marketplace-search-card__title">Toshiba Dynabook Portage X40-G (SuperFeatured)</div>
                        <div class="tm-marketplace-search-card__price">$599.00</div>
                      </a>
                    </div>
                  </div>
                </tm-marketplace-search-card>
              </tm-search-card-switcher>
            </tg-col>

            <!-- 6. Single-signal counterexample A: cards-flex class without direct tm-sponsored-listings-tag -->
            <tg-col id="ce-class-only" flexcontents="true" sm="12" class="tm-display-s-listing__cards-flex l-col l-col--has-flex-contents ng-star-inserted">
              <tm-search-card-switcher compact="false">
                <a class="tm-marketplace-search-card__detail-section--link" href="/a/marketplace/computers/laptops/laptops/other/listing/100091">
                  Class-only Counterexample
                </a>
              </tm-search-card-switcher>
            </tg-col>

            <!-- 7. Single-signal counterexample B: nested (non-direct-child) tm-sponsored-listings-tag -->
            <tg-col id="ce-nested-tag" flexcontents="true" sm="12" class="tm-display-s-listing__cards-flex l-col l-col--has-flex-contents ng-star-inserted">
              <div class="nested-wrapper">
                <tm-sponsored-listings-tag><button type="button">Sponsored</button></tm-sponsored-listings-tag>
              </div>
              <a class="tm-marketplace-search-card__detail-section--link" href="/a/marketplace/computers/laptops/laptops/other/listing/100092">
                Nested-tag Counterexample
              </a>
            </tg-col>`;

  const patchedBody = bodyMatch[1].replace('</tg-row>', `${extraInsideRow}\n          </tg-row>`);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Trade Me Gallery CSS Offline Replay</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 12px; font-family: sans-serif; }
    tg-row.tm-search-results__row { display: flex; flex-wrap: wrap; width: 720px; }
    tg-col { display: block; width: 33.3333%; flex: 0 0 auto; padding: 6px; }
    tg-col.ad-card { display: none; }
    .tm-marketplace-search-card__card, a.tm-marketplace-search-card__detail-section--link {
      display: block; min-height: 70px; border: 1px solid #ccc; padding: 8px; color: #111; text-decoration: none;
    }
    .out-of-scope-section { margin-top: 24px; padding: 12px; border: 1px dashed #888; }
  </style>
</head>
<body>
${patchedBody}

  <!-- Out-of-scope counterexample A: same row/col/tag structure outside gallery ancestor (e.g. list container) -->
  <section class="out-of-scope-section">
    <div class="tm-marketplace-search-results_results-list">
      <tm-search-results class="tm-search-results">
        <div class="tm-search-results__container">
          <tg-row class="tm-search-results__row l-row">
            <tg-col id="oos-list-sponsored" class="tm-display-s-listing__cards-flex l-col l-col--has-flex-contents">
              <tm-sponsored-listings-tag><button type="button">Sponsored</button></tm-sponsored-listings-tag>
              <a class="tm-marketplace-search-card__detail-section--link" href="/a/marketplace/computers/laptops/laptops/dell/listing/100099">
                Out-of-scope List View Same-Tag Card
              </a>
            </tg-col>
          </tg-row>
        </div>
      </tm-search-results>
    </div>

    <!-- Out-of-scope counterexample B: standalone same-named tag outside gallery -->
    <div id="oos-standalone-tag">
      <tm-sponsored-listings-tag><button type="button">Sponsored info</button></tm-sponsored-listings-tag>
    </div>
  </section>

  <script>
    window.__CLICKED_HREFS = [];
    document.addEventListener('click', (e) => {
      const a = e.target.closest('a[href]');
      if (a) {
        e.preventDefault();
        window.__CLICKED_HREFS.push(a.getAttribute('href'));
      }
    });

    window.__TM_REPLAY__ = {
      isVisible(el) {
        if (!el || !el.isConnected) return false;
        const s = getComputedStyle(el);
        if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      },
      inspectCardByListing(id) {
        const link = document.querySelector('a[href*="/listing/' + id + '"]');
        const col = link ? link.closest('tg-col') : null;
        if (!col) return null;
        const r = col.getBoundingClientRect();
        if (this.isVisible(col)) {
          link.scrollIntoView({ block: 'center', inline: 'center' });
        }
        const lr = link.getBoundingClientRect();
        const cx = Math.round(lr.left + lr.width / 2);
        const cy = Math.round(lr.top + lr.height / 2);
        const hit = lr.width > 0 && lr.height > 0 ? document.elementFromPoint(cx, cy) : null;
        return {
          inDom: true,
          display: getComputedStyle(col).display,
          visible: this.isVisible(col),
          rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
          clickableAtCenter: Boolean(hit && col.contains(hit)),
        };
      },
      inspectById(elId) {
        const el = document.getElementById(elId);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          inDom: true,
          display: getComputedStyle(el).display,
          visible: this.isVisible(el),
          rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
        };
      },
      clickListing(id) {
        const link = document.querySelector('a[href*="/listing/' + id + '"]');
        if (!link) return false;
        const before = window.__CLICKED_HREFS.length;
        link.click();
        return window.__CLICKED_HREFS.length === before + 1 && window.__CLICKED_HREFS.at(-1).includes('/listing/' + id);
      },
      appendDynamicCards() {
        const row = document.querySelector('div.tm-marketplace-search-results_results-gallery tg-row.tm-search-results__row');
        if (!row || document.querySelector('a[href*="/listing/100006"]')) return false;
        const promo = document.createElement('tg-col');
        promo.className = 'tm-display-s-listing__cards-flex l-col l-col--has-flex-contents ng-star-inserted';
        promo.innerHTML =
          '<tm-sponsored-listings-tag class="tm-display-sponsored-listing__section-gallery"><button type="button">Sponsored</button></tm-sponsored-listings-tag>' +
          '<tm-search-card-switcher><a class="tm-marketplace-search-card__detail-section--link" href="/a/marketplace/computers/laptops/laptops/dell/listing/100006">Dynamic Sponsored Card</a></tm-search-card-switcher>';
        const organic = document.createElement('tg-col');
        organic.className = 'l-col l-col--has-flex-contents ng-star-inserted';
        organic.innerHTML =
          '<tm-search-card-switcher><a class="tm-marketplace-search-card__detail-section--link" href="/a/marketplace/computers/laptops/laptops/hp/listing/100007">Dynamic Organic Card</a></tm-search-card-switcher>';
        row.append(promo, organic);
        return true;
      },
      getGalleryReflowInfo() {
        const row = document.querySelector('div.tm-marketplace-search-results_results-gallery tg-row.tm-search-results__row');
        const visibleCols = [...row.children].filter((c) => this.isVisible(c)).map((c) => {
          const r = c.getBoundingClientRect();
          const a = c.querySelector('a[href]');
          return { href: a ? a.getAttribute('href') : null, x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
        });
        return { visibleCount: visibleCols.length, firstThree: visibleCols.slice(0, 3) };
      },
    };
  </script>
</body>
</html>`;
}

async function createSession(opts, profileDir) {
  const browser = await launchBrowser({
    browserBinary: opts.browser,
    distDir: opts.distDir,
    loadExtension: true,
    profileDir,
  });
  const sid = await attachPageSession(browser.cdp);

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
  const waitFor = async (expression, timeoutMs = 6000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (await evaluate(expression)) return;
      await delay(50);
    }
    throw new Error(`Timeout waiting for: ${expression}`);
  };
  const openPopup = async (siteUrl) => {
    await navigate('chrome://extensions/');
    const id = await evaluate(
      "chrome.developerPrivate.getExtensionsInfo().then(xs => xs.find(x => x.name === 'Quietpage')?.id)",
    );
    assert.ok(id, 'Quietpage extension must be installed');
    const { identifier } = await browser.cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      { source: `if (location.protocol === 'chrome-extension:') chrome.tabs.query = async () => [{url: ${JSON.stringify(siteUrl)}}];` },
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

  const promo1 = await session.evaluate("window.__TM_REPLAY__.inspectCardByListing('100001')");
  const organic = await session.evaluate("window.__TM_REPLAY__.inspectCardByListing('100002')");
  const featured = await session.evaluate("window.__TM_REPLAY__.inspectCardByListing('100004')");
  const superFeatured = await session.evaluate("window.__TM_REPLAY__.inspectCardByListing('100005')");
  const ceClassOnly = await session.evaluate("window.__TM_REPLAY__.inspectById('ce-class-only')");
  const ceNestedTag = await session.evaluate("window.__TM_REPLAY__.inspectById('ce-nested-tag')");
  const oosList = await session.evaluate("window.__TM_REPLAY__.inspectById('oos-list-sponsored')");
  const oosStandalone = await session.evaluate("window.__TM_REPLAY__.inspectById('oos-standalone-tag')");
  const reflow = await session.evaluate('window.__TM_REPLAY__.getGalleryReflowInfo()');

  assert.equal(promo1?.inDom, true, `[${label}] promoted 100001 must remain in DOM`);
  assert.equal(promo1?.visible, !filterActive, `[${label}] promoted 100001 visibility`);
  if (filterActive) {
    assert.equal(promo1.display, 'none', `[${label}] promoted 100001 display must be none`);
    assert.equal(reflow.firstThree[0]?.href?.includes('/listing/100002'), true, `[${label}] normal 100002 must reflow into first slot with no blank gap`);
  }

  for (const [name, id, card] of [
    ['adjacent organic', '100002', organic],
    ['Featured counterexample', '100004', featured],
    ['SuperFeatured counterexample', '100005', superFeatured],
  ]) {
    assert.equal(card?.visible, true, `[${label}] ${name} (${id}) must stay visible`);
    assert.equal(card?.clickableAtCenter, true, `[${label}] ${name} (${id}) must be hit-test clickable`);
    assert.equal(
      await session.evaluate(`window.__TM_REPLAY__.clickListing('${id}')`),
      true,
      `[${label}] ${name} (${id}) click event must fire`,
    );
  }

  assert.equal(ceClassOnly?.visible, true, `[${label}] class-only counterexample must stay visible`);
  assert.equal(ceNestedTag?.visible, true, `[${label}] nested-tag counterexample must stay visible`);
  assert.equal(oosList?.visible, true, `[${label}] out-of-scope list-view same-tag card must stay visible`);
  assert.equal(oosStandalone?.visible, true, `[${label}] out-of-scope standalone tag must stay visible`);

  // Dynamic append check
  assert.equal(await session.evaluate('window.__TM_REPLAY__.appendDynamicCards()'), true);
  await session.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
  const dynPromo = await session.evaluate("window.__TM_REPLAY__.inspectCardByListing('100006')");
  const dynOrganic = await session.evaluate("window.__TM_REPLAY__.inspectCardByListing('100007')");
  assert.equal(dynPromo?.inDom, true, `[${label}] dynamic promoted 100006 must be in DOM`);
  assert.equal(dynPromo?.visible, !filterActive, `[${label}] dynamic promoted 100006 visibility`);
  assert.equal(dynOrganic?.visible, true, `[${label}] dynamic organic 100007 must stay visible`);
  assert.equal(await session.evaluate("window.__TM_REPLAY__.clickListing('100007')"), true);

  return {
    label,
    filterActive,
    promo1Visible: promo1.visible,
    promo1Display: promo1.display,
    dynPromoVisible: dynPromo.visible,
    organicClickable: organic.clickableAtCenter,
    featuredClickable: featured.clickableAtCenter,
    superFeaturedClickable: superFeatured.clickableAtCenter,
    oosVisible: oosList.visible && oosStandalone.visible,
    firstVisibleSlotHref: reflow.firstThree[0]?.href,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const replayHtml = await buildReplayHtml();
  const profileDir = await mkdtemp(join(os.tmpdir(), 'quietpage-trademe-replay-'));
  const session = await createSession(opts, profileDir);

  try {
    // Site rules alone; see tests/list-switches.mjs.
    if (!opts.keepLists) await setAllListsEnabled(session, false);
    const version = await session.cdp.send('Browser.getVersion');

    // Verify registered scripts before any pause toggle: only trademe:css (no trademe:js) + msn:js intact
    await session.openPopup(`${TARGET_ORIGIN}/`);
    await session.waitFor("document.querySelector('#toggle')?.dataset.action === 'pause'");
    const initialScripts = await session.evaluate('chrome.scripting.getRegisteredContentScripts()');
    const trademeCss = initialScripts.find((s) => s.id === 'trademe:css');
    const trademeJs = initialScripts.find((s) => s.id === 'trademe:js');
    const msnJs = initialScripts.find((s) => s.id === 'msn:js');

    assert.ok(trademeCss, 'trademe:css must be registered');
    assert.deepEqual(trademeCss.css, ['trademe.css']);
    assert.deepEqual(trademeCss.matches, ['https://www.trademe.co.nz/*']);
    assert.equal(trademeCss.js, undefined, 'trademe:css must not register JS');
    assert.equal(trademeJs, undefined, 'trademe:js must not be registered');
    assert.ok(msnJs, 'existing msn:js must remain registered');
    assert.deepEqual(msnJs.js, ['msn.js']);

    // Intercept https://www.trademe.co.nz/* offline via CDP Fetch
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
    // 1. Initial enabled baseline
    results.push(await verifyReplayState(session, { filterActive: true, label: 'initial-enabled' }));

    // 2. Product popup: Pause -> reload & check
    const scriptsPaused1 = await session.togglePause(`${TARGET_ORIGIN}/`, true);
    const tmPaused1 = scriptsPaused1.find((s) => s.id === 'trademe:css');
    const msnWhileTmPaused = scriptsPaused1.find((s) => s.id === 'msn:js');
    assert.deepEqual(tmPaused1?.excludeMatches, ['https://www.trademe.co.nz:443/*'], 'paused trademe:css must exclude explicit default port 443');
    assert.equal(msnWhileTmPaused?.excludeMatches?.length || 0, 0, 'pausing Trade Me must not pause MSN');
    results.push(await verifyReplayState(session, { filterActive: false, label: 'paused-1' }));

    // 3. Product popup: Enable -> reload & check
    const scriptsEnabled = await session.togglePause(`${TARGET_ORIGIN}/`, false);
    const tmEnabled = scriptsEnabled.find((s) => s.id === 'trademe:css');
    assert.equal(tmEnabled?.excludeMatches?.length || 0, 0, 'resumed trademe:css must clear excludeMatches');
    results.push(await verifyReplayState(session, { filterActive: true, label: 'enabled-after-resume' }));

    // 4. Product popup: Pause again -> reload & check
    const scriptsPaused2 = await session.togglePause(`${TARGET_ORIGIN}/`, true);
    const tmPaused2 = scriptsPaused2.find((s) => s.id === 'trademe:css');
    assert.deepEqual(tmPaused2?.excludeMatches, ['https://www.trademe.co.nz:443/*'], 're-paused trademe:css must exclude explicit default port 443');
    results.push(await verifyReplayState(session, { filterActive: false, label: 'paused-2' }));

    assert.equal(fetchError, null, `CDP Fetch delivery failed: ${fetchError}`);

    console.log(JSON.stringify({
      status: 'PASS',
      browser: version.product,
      distDir: opts.distDir,
      registeredScriptIds: initialScripts.map((s) => s.id).sort(),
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
