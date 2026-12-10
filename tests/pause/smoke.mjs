import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import {realpathSync} from 'node:fs';
import {cp, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {launchBrowser, closeBrowserCleanly, attachPageSession} from '../perf/benchmark.mjs';
import {DEFAULT_BROWSER, DEFAULT_DIST_DIR, BLOCKED_HOSTS} from '../perf/lib.mjs';
import {readLock} from '../../scripts/lists-lock.mjs';

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const binary = process.env.TEST_BROWSER || DEFAULT_BROWSER;
// CDP-loaded extensions are session-scoped. The normal-install restart suite
// exercises Chrome persistence without re-installing on the second launch.
const transientInstall = /(?:^|[\\/])chrome\.exe$/i.test(binary);
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
// The extension is installed while the browser starts and Chrome loads its static
// ruleset asynchronously, so a navigation right after start can race it. start()
// therefore polls readiness signals (never a fixed sleep), up to this limit.
const READY_TIMEOUT_MS = 20000;
// The settings page has one switch per list in lists.lock.json.
const LIST_COUNT = readLock().lists.length;
const READY_POLL_MS = 100;

/**
 * Loopback page whose image request goes to a host every prod dist blocks
 * (`BLOCKED_HOSTS[0]`). The image request reaches this server only if DNR let it
 * through; the page request must reach it, so a page that failed to load never
 * passes for a blocked image.
 */
async function startReadyProbe() {
  const pages = new Set();
  const images = new Set();
  const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const url = new URL(req.url, 'http://localhost');
    const n = url.searchParams.get('n');
    if (url.pathname === '/ready-probe.gif') {
      images.add(n);
      res.writeHead(200, {'Content-Type': 'image/gif'});
      return res.end(GIF);
    }
    if (url.pathname !== '/') { res.writeHead(204); return res.end(); }
    pages.add(n);
    res.writeHead(200, {'Content-Type': 'text/html'});
    res.end('<img onerror="window.probeImage = \'error\'" onload="window.probeImage = \'load\'" src="http://' +
      BLOCKED_HOSTS[0] + ':' + server.address().port + '/ready-probe.gif?n=' + encodeURIComponent(n) + '">');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return {
    pageUrl: n => 'http://ready-probe.test:' + server.address().port + '/?n=' + n,
    pageServed: n => pages.has(String(n)),
    imageServed: n => images.has(String(n)),
    // Drop the browser's keep-alive sockets instead of waiting for them to idle out.
    close: () => new Promise(r => { server.close(r); server.closeAllConnections(); }),
  };
}

export function createController(distDir, profileDir) {
  let browser = null;
  let sid = null;

  async function start() {
    browser = await launchBrowser({browserBinary: binary, distDir, loadExtension: true, profileDir});
    sid = await attachPageSession(browser.cdp);
    await waitForRulesetReady();
    return {cdp: browser.cdp, sid};
  }
  async function stop() {
    if (!browser) return;
    await closeBrowserCleanly(browser.proc, browser.cdp);
    browser = null;
    sid = null;
  }
  /**
   * `chrome.declarativeNetRequest.getEnabledRulesets()` from this extension's service
   * worker. Chrome's component extensions run workers too (one is also called
   * `background.js`), so the worker is identified by the dist manifest's name.
   */
  async function enabledRulesets() {
    const {name} = JSON.parse(await readFile(join(distDir, 'manifest.json'), 'utf8'));
    const {targetInfos} = await browser.cdp.send('Target.getTargets');
    const workers = targetInfos.filter(t => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'));
    for (const worker of workers) {
      const {sessionId} = await browser.cdp.send('Target.attachToTarget', {targetId: worker.targetId, flatten: true});
      try {
        const {result, exceptionDetails} = await browser.cdp.send('Runtime.evaluate', {
          expression: `chrome.runtime.getManifest().name === ${JSON.stringify(name)}
            ? chrome.declarativeNetRequest.getEnabledRulesets() : null`,
          awaitPromise: true, returnByValue: true,
        }, sessionId, READY_TIMEOUT_MS);
        if (exceptionDetails) continue;  // worker still starting up
        if (result.value) return result.value;
      } finally {
        await browser.cdp.send('Target.detachFromTarget', {sessionId}).catch(() => {});
      }
    }
    throw Error(`${name} service worker not running yet`);
  }
  /**
   * Resolves once (1) the extension reports the static `anti_ad` ruleset as enabled
   * (Chrome answers DNR API calls only after its initial ruleset load) and (2) a
   * request to a listed host from a local probe page is actually blocked.
   * Throws after READY_TIMEOUT_MS with the last observed state.
   */
  async function waitForRulesetReady() {
    const started = performance.now();
    const deadline = started + READY_TIMEOUT_MS;
    const timeout = (what, last) =>
      Error(`Static ruleset not ready within ${READY_TIMEOUT_MS} ms: ${what} (last: ${last})`);

    let last = 'not checked';
    for (;;) {
      try {
        const ids = await enabledRulesets();
        if (ids.includes('anti_ad')) break;
        last = 'enabled rulesets ' + JSON.stringify(ids);
      } catch (err) {
        last = err.message;
      }
      if (performance.now() > deadline) throw timeout('anti_ad not enabled', last);
      await delay(READY_POLL_MS);
    }
    const enabledAt = performance.now();

    const probe = await startReadyProbe();
    let probes = 0;
    try {
      for (let n = 1; ; n++) {
        probes = n;
        await navigate(probe.pageUrl(n));
        const image = await evaluate('window.probeImage');
        if (probe.pageServed(n) && !probe.imageServed(n) && image === 'error') break;
        if (performance.now() > deadline) {
          throw timeout('probe image not blocked',
            `${n} probes, page served ${probe.pageServed(n)}, image served ${probe.imageServed(n)}, image ${image}`);
        }
        await delay(READY_POLL_MS);
      }
    } finally {
      await probe.close();
    }
    const ms = t => Math.round(t - started);
    console.log(`Static ruleset ready after ${ms(performance.now())} ms ` +
      `(anti_ad enabled at ${ms(enabledAt)} ms, probe blocked on attempt ${probes})`);
  }
  async function navigate(url) {
    const loaded = browser.cdp.waitForEvent('Page.loadEventFired', (_, id) => id === sid);
    await browser.cdp.send('Page.navigate', {url}, sid);
    await loaded;
  }
  async function evaluate(expression) {
    const result = await browser.cdp.send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true}, sid);
    if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  }
  async function extensionId() {
    await navigate('chrome://extensions/');
    return evaluate("chrome.developerPrivate.getExtensionsInfo().then(xs=>xs.find(x=>x.name==='Quietpage').id)");
  }
  /**
   * Loads the extension folder again, as Chrome does for an update: same extension ID,
   * storage and dynamic rules kept, static rulesets reset to the manifest defaults.
   */
  async function reloadExtension() {
    const before = await extensionId();
    const {id} = await browser.cdp.send('Extensions.loadUnpacked', {path: distDir});
    assert.equal(id, before, 'reloaded under the same extension ID');
  }
  async function openPopup(site) {
    const id = await extensionId();
    // Headless has no toolbar click to grant activeTab. Supply only that query result.
    // The shipped popup code and all dynamic-rule operations execute in the real extension.
    const {identifier} = await browser.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: "if(location.protocol==='chrome-extension:') chrome.tabs.query=async()=>[{url:" + JSON.stringify(site) + "}]"
    }, sid);
    try { await navigate('chrome-extension://' + id + '/popup.html'); }
    finally { await browser.cdp.send('Page.removeScriptToEvaluateOnNewDocument', {identifier}, sid); }
  }
  async function waitFor(expression) {
    for (let i = 0; i < 100; i++) {
      if (await evaluate(expression)) return;
      await delay(50);
    }
    throw Error('Condition not reached: ' + expression + ' | body=' + await evaluate('document.body.innerText'));
  }
  async function toggle(site, shouldPause) {
    await openPopup(site);
    await waitFor("document.querySelector('#toggle').dataset.action === " + JSON.stringify(shouldPause ? 'pause' : 'resume'));
    await evaluate("document.querySelector('#toggle').click()");
    await waitFor("document.querySelector('#status').dataset.state === 'changed'");
  }

  return {start, stop, navigate, evaluate, openPopup, waitFor, toggle, extensionId, reloadExtension,
    enabledRulesets, ready: waitForRulesetReady, browser: () => browser, session: () => sid};
}

/**
 * Page whose main frame and cross-site child frame both request an image from a listed
 * host. `check(ctl, site, paused)` loads the page and asserts whether the images got through.
 */
async function startImageFixture() {
  const hits = [];
  const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const {pathname} = new URL(req.url, 'http://localhost');
    if (pathname === '/main.gif' || pathname === '/child.gif') {
      hits.push(pathname);
      res.writeHead(200, {'Content-Type': 'image/gif'});
      return res.end(GIF);
    }
    if (pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    const p = server.address().port;
    res.setHeader('Content-Type', 'text/html');
    const child = pathname === '/child';
    const settled = child
      ? "parent.postMessage('child-probe-settled', '*')"
      : "window.mainSettled = true";
    const setup = child ? '' : "<script>onmessage = e => { if (e.source === frames[0] && e.data === 'child-probe-settled') window.childSettled = true }</script>";
    res.end(setup + '<img onload="' + settled + '" onerror="' + settled + '" src="http://' +
      BLOCKED_HOSTS[0] + ':' + p + (child ? '/child.gif' : '/main.gif') + '">' +
      (child ? '' : '<iframe src="http://frame.test:' + p + '/child"></iframe>'));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const origin = 'http://pause.test:' + server.address().port;
  return {
    origin,
    sibling: origin.replace('pause.test', 'child.pause.test'),
    async check(ctl, site, paused) {
      hits.length = 0;
      await ctl.navigate(site);
      await ctl.waitFor('window.mainSettled && window.childSettled');
      assert.deepEqual([...hits].sort(), paused ? ['/child.gif', '/main.gif'] : []);
      console.log(site, paused ? 'allowed main+child' : 'blocked main+child');
    },
    close: () => new Promise(r => { server.close(r); server.closeAllConnections(); }),
  };
}

async function runDefaultProdSmoke() {
  const fixture = await startImageFixture();
  const {origin, sibling} = fixture;
  const profileDir = await mkdtemp(join(os.tmpdir(), 'quietpage-pause-'));
  const ctl = createController(DEFAULT_DIST_DIR, profileDir);
  const checkRequests = (site, paused) => fixture.check(ctl, site, paused);

  try {
    await ctl.start();
    await checkRequests(origin, false);
    await ctl.toggle(origin, true);
    await checkRequests(origin, true);
    await checkRequests(sibling, false);
    if (!transientInstall) {
      await ctl.stop();
      await ctl.start();
      await checkRequests(origin, true);
    }
    await ctl.toggle(origin, false);
    await checkRequests(origin, false);
    await ctl.openPopup('chrome://settings/');
    await ctl.waitFor("document.querySelector('#toggle').hidden && document.querySelector('#status').dataset.state === 'unsupported'");
    console.log('Pause, isolation, resume and restricted page passed');
  } finally {
    await ctl.stop();
    await fixture.close();
    if (dirname(resolve(profileDir)) === resolve(os.tmpdir())) {
      await rm(profileDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
    }
  }
}

async function runScriptedSiteProdSmoke() {
  const workDir = await mkdtemp(join(os.tmpdir(), 'quietpage-script-pause-'));
  const rulesDir = join(workDir, 'rules');
  const distDir = join(workDir, 'dist');
  const domainsFile = join(workDir, 'domains.txt');
  const profileDir = join(workDir, 'profile');
  await mkdir(rulesDir, {recursive: true});
  await mkdir(profileDir, {recursive: true});
  await writeFile(domainsFile, BLOCKED_HOSTS[0] + '\n');
  await writeFile(
    join(rulesDir, 'site_smoke.json'),
    JSON.stringify({
      id: 'site_smoke',
      origin: 'http://script-pause.test',
      thirdParty: BLOCKED_HOSTS[0],
      blockPath: '/sponsor.gif',
      jsonRules: [
        {path: '/feed.json', arrayPath: ['items'], field: 'type', equals: 'ad'},
      ],
      hideSelectors: ['.smoke-ad-card'],
    }),
  );

  await exec(
    process.execPath,
    ['build.mjs', '--mode', 'prod', '--rules-dir', rulesDir, '--domains', domainsFile, '--out', distDir],
    {cwd: repoRoot},
  );

  function createSiteServer() {
    const hits = [];
    const server = http.createServer((req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const {pathname} = new URL(req.url, 'http://localhost');
      if (pathname === '/sponsor.gif') {
        hits.push(pathname);
        res.writeHead(200, {'Content-Type': 'image/gif'});
        return res.end(GIF);
      }
      if (pathname === '/feed.json') {
        res.writeHead(200, {'Content-Type': 'application/json'});
        return res.end(JSON.stringify({items: [{id: 1, type: 'post'}, {id: 2, type: 'ad'}]}));
      }
      if (pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
      const p = server.address().port;
      res.writeHead(200, {'Content-Type': 'text/html'});
      res.end(
        '<!doctype html><meta charset="utf-8">' +
        '<div id="ad-card" class="smoke-ad-card">Sponsored</div>' +
        '<img src="http://' + BLOCKED_HOSTS[0] + ':' + p + '/sponsor.gif">' +
        '<script>window.__feedPromise = fetch("/feed.json").then(r => r.json());</script>'
      );
    });
    return {server, hits};
  }

  const srvA = createSiteServer();
  const srvB = createSiteServer();
  await new Promise(r => srvA.server.listen(0, '127.0.0.1', r));
  await new Promise(r => srvB.server.listen(0, '127.0.0.1', r));
  const originA = 'http://script-pause.test:' + srvA.server.address().port;
  const originB = 'http://script-pause.test:' + srvB.server.address().port;
  const ctl = createController(distDir, profileDir);

  async function checkSite(origin, hits, expectedPaused) {
    hits.length = 0;
    await ctl.navigate(origin);
    const state = await ctl.evaluate(`(async () => {
      const feed = await window.__feedPromise;
      const display = getComputedStyle(document.querySelector('#ad-card')).display;
      return {items: feed.items, display};
    })()`);
    if (expectedPaused) {
      assert.deepEqual(hits, ['/sponsor.gif'], `${origin} expected DNR request allowed`);
      assert.deepEqual(state.items.map(x => x.type), ['post', 'ad'], `${origin} expected JSON uncleaned`);
      assert.notEqual(state.display, 'none', `${origin} expected CSS unhidden`);
    } else {
      assert.deepEqual(hits, [], `${origin} expected DNR request blocked`);
      assert.deepEqual(state.items.map(x => x.type), ['post'], `${origin} expected JSON cleaned in MAIN world`);
      assert.equal(state.display, 'none', `${origin} expected CSS hidden`);
    }
    console.log(origin, expectedPaused ? 'paused (DNR+JSON+CSS bypassed)' : 'active (DNR+JSON+CSS applied)');
  }

  try {
    await ctl.start();
    // Wait for background.js onInstalled to register site_smoke:js and site_smoke:css
    await ctl.openPopup(originA);
    await ctl.waitFor(`chrome.scripting.getRegisteredContentScripts().then(xs => {
      const ids = xs.map(x => x.id).sort();
      return ids.includes('site_smoke:js') && ids.includes('site_smoke:css');
    })`);

    // 1. Default enabled: DNR + MAIN world JSON + CSS all active on both ports
    await checkSite(originA, srvA.hits, false);
    await checkSite(originB, srvB.hits, false);

    // 2. Pause originA via popup -> DNR + JSON + CSS bypassed on originA
    await ctl.toggle(originA, true);
    await checkSite(originA, srvA.hits, true);

    // 3. Same host, different port (originB) stays fully filtered
    await checkSite(originB, srvB.hits, false);

    // 4. Restart browser -> pause state preserved on originA, originB still active
    if (!transientInstall) {
      await ctl.stop();
      await ctl.start();
      await checkSite(originA, srvA.hits, true);
      await checkSite(originB, srvB.hits, false);
    }

    // 5. Resume originA via popup -> DNR + JSON + CSS all restored
    await ctl.toggle(originA, false);
    await checkSite(originA, srvA.hits, false);
    console.log('Scripted site pause, port isolation and resume passed');
  } finally {
    await ctl.stop();
    srvA.server.close();
    srvB.server.close();
    if (dirname(resolve(workDir)) === resolve(os.tmpdir())) {
      await rm(workDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
    }
  }
}

async function runMsnReplay() {
  const fixture = name => readFile(new URL('../fixtures/sites/msn/' + name, import.meta.url), 'utf8').then(JSON.parse);
  const [input, expected] = await Promise.all([fixture('input.json'), fixture('expected.json')]);
  const site = 'https://www.msn.com';
  const api = 'https://assets.msn.com/resolver/api/resolve/v3/config/?expType=AppConfig';
  const profile = await mkdtemp(join(os.tmpdir(), 'quietpage-msn-replay-'));
  const ctl = createController(DEFAULT_DIST_DIR, profile);
  try {
    const {cdp, sid} = await ctl.start();
    await ctl.openPopup(site);
    await ctl.waitFor("chrome.scripting.getRegisteredContentScripts().then(xs => xs.some(x => x.id === 'msn:js'))");
    let deliveryError;
    cdp.on('Fetch.requestPaused', ({requestId, request}) => {
      const isApi = request.url === api;
      const body = isApi ? JSON.stringify(input) : '<!doctype html><script>window.feed = fetch(' +
        JSON.stringify(api) + ').then(response => response.json())</script>';
      cdp.send('Fetch.fulfillRequest', {requestId, responseCode: 200, responseHeaders: [
        {name:'Content-Type', value:isApi ? 'application/json' : 'text/html'},
        {name:'Access-Control-Allow-Origin', value:'*'}, {name:'Cache-Control',value:'no-store'}
      ], body:Buffer.from(body).toString('base64')}, sid).catch(err => { deliveryError = err; });
    });
    await cdp.send('Fetch.enable', {patterns: [
      {urlPattern:'https://*.msn.com/*'}, {urlPattern:'https://www.msn.com:8443/*'}, {urlPattern:'https://control.test/*'}
    ]}, sid);
    const check = async (origin, payload) => {
      await ctl.navigate(origin + '/en-nz');
      assert.deepEqual(await ctl.evaluate('window.feed'), payload, origin);
      if (deliveryError) throw deliveryError;
    };
    await check(site, expected);
    await check('https://control.test', input);
    await ctl.toggle(site, true);
    await check(site, input);
    await check(site + ':8443', expected);
    await ctl.toggle(site, false);
    await check(site, expected);
    console.log('MSN production HTTPS fixture replay passed: active, unrelated site, paused, alternate port, resumed');
  } finally {
    await ctl.stop();
    if (dirname(resolve(profile)) === resolve(os.tmpdir())) {
      await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:250});
    }
  }
}

async function runPartialFailureSmoke() {
  const site = 'https://www.msn.com';
  const profile = await mkdtemp(join(os.tmpdir(), 'quietpage-rollback-'));
  const ctl = createController(DEFAULT_DIST_DIR, profile);
  const snapshot = () => ctl.evaluate(`(async () => ({
    rules: (await chrome.declarativeNetRequest.getDynamicRules()).sort((a,b) => a.id - b.id),
    scripts: (await chrome.scripting.getRegisteredContentScripts()).sort((a,b) => a.id.localeCompare(b.id))
  }))()`);
  try {
    await ctl.start();
    await ctl.toggle('https://control.test', true);
    for (const shouldPause of [true, false]) {
      await ctl.openPopup(site);
      const buttonText = shouldPause ? 'pause' : 'resume';
      const buttonReady = "document.querySelector('#toggle').dataset.action === " + JSON.stringify(buttonText);
      await ctl.waitFor(buttonReady);
      const before = await snapshot();
      await ctl.evaluate(`(async () => {
        await chrome.scripting.unregisterContentScripts({ids:['trademe:css']});
        const original = chrome.scripting.registerContentScripts.bind(chrome.scripting);
        chrome.scripting.registerContentScripts = async defs => {
          chrome.scripting.registerContentScripts = original;
          const [msn] = await chrome.scripting.getRegisteredContentScripts({ids:['msn:js']});
          window.partialExcludes = msn.excludeMatches || [];
          throw Error('test registration interrupted');
        };
        document.querySelector('#toggle').click();
      })()`);
      await ctl.waitFor("!document.querySelector('#toggle').disabled && document.querySelector('#status').textContent.includes('test registration interrupted')");
      assert.deepEqual(await ctl.evaluate('window.partialExcludes'), shouldPause ? [site + ':443/*'] : []);
      assert.deepEqual(await snapshot(), before, 'DNR and both site registrations after failed ' + buttonText);
      assert.ok(await ctl.evaluate(buttonReady));
      await ctl.evaluate("document.querySelector('#toggle').click()");
      await ctl.waitFor("document.querySelector('#status').dataset.state === 'changed'");
      const after = await snapshot();
      assert.equal(after.rules.some(r=>r.condition.urlFilter==='|'+site+'/'), shouldPause);
      assert.ok(after.rules.some(r=>r.condition.urlFilter==='|https://control.test/'));
      assert.deepEqual(after.scripts.find(s=>s.id==='msn:js').excludeMatches || [], shouldPause ? [site+':443/*'] : []);
    }
    console.log('Partial registration failures recovered on pause and resume; both retries passed.');
  } finally {
    await ctl.stop();
    await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:250});
  }
}

/**
 * Options page and popup against the production build: list switches, custom rules with
 * per-line errors, the paused-site list, import, and the popup's block count and matched
 * rules. Reading matched rules needs activeTab from a toolbar click, which headless Chrome
 * cannot do, so this test loads a copy of the build that also has the
 * declarativeNetRequestFeedback permission; the shipped build does not.
 */
async function runSettingsSmoke() {
  const work = await mkdtemp(join(os.tmpdir(), 'quietpage-settings-'));
  const distDir = join(work, 'dist');
  await cp(DEFAULT_DIST_DIR, distDir, {recursive: true, filter: src => !src.includes('_metadata')});
  const manifest = JSON.parse(await readFile(join(distDir, 'manifest.json'), 'utf8'));
  manifest.permissions.push('declarativeNetRequestFeedback');
  await writeFile(join(distDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

  const hits = [];
  const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const {pathname} = new URL(req.url, 'http://localhost');
    if (pathname.endsWith('.gif')) {
      hits.push(req.headers.host.split(':')[0]);
      res.writeHead(200, {'Content-Type': 'image/gif'});
      return res.end(GIF);
    }
    if (pathname !== '/') { res.writeHead(204); return res.end(); }
    const p = server.address().port;
    const images = ['custom-block.test', BLOCKED_HOSTS[0]].map(host =>
      `<img onload="window.settled++" onerror="window.settled++" src="http://${host}:${p}/x.gif">`);
    res.writeHead(200, {'Content-Type': 'text/html'});
    res.end('<script>window.settled = 0</script>' + images.join(''));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const site = 'http://custom.test:' + server.address().port;
  const ctl = createController(distDir, join(work, 'profile'));
  const loadSite = async () => {
    hits.length = 0;
    await ctl.navigate(site + '/');
    await ctl.waitFor('window.settled === 2');
    return [...hits].sort();
  };
  try {
    await ctl.start();
    const id = await ctl.extensionId();
    const options = 'chrome-extension://' + id + '/options.html';
    assert.deepEqual(await loadSite(), ['custom-block.test'], 'only the listed host is blocked before custom rules');

    // Custom rules: block a new host, allow a listed one, report an unsupported line.
    await ctl.navigate(options);
    await ctl.waitFor(`document.querySelectorAll('#lists input').length === ${LIST_COUNT}`);
    await ctl.evaluate(`document.querySelector('#custom').value = ${JSON.stringify(
      ['! test rules', '||custom-block.test^', '@@||' + BLOCKED_HOSTS[0] + '^', 'example.com#@#.ad'].join('\n'))};
      document.querySelector('#save-rules').click()`);
    await ctl.waitFor("document.querySelector('#rules-status').dataset.state === 'saved'");
    const ruleErrors = await ctl.evaluate("[...document.querySelectorAll('#rule-errors li')].map(li => li.textContent)");
    assert.equal(ruleErrors.length, 1);
    assert.match(ruleErrors[0], /4.*example\.com#@#\.ad/);
    assert.deepEqual(await loadSite(), [BLOCKED_HOSTS[0]], 'custom block and custom allow applied');
    console.log('Custom rules: block, allow over a list rule, per-line error passed');

    // Popup in a second tab: block count and matched rules of the page tab.
    const {cdp} = {cdp: ctl.browser().cdp};
    const {targetId} = await cdp.send('Target.createTarget', {url: 'about:blank'});
    const {sessionId: popupSid} = await cdp.send('Target.attachToTarget', {targetId, flatten: true});
    await cdp.send('Page.enable', {}, popupSid);
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {source: `if (location.protocol === 'chrome-extension:') {
      chrome.tabs.query = async () => {
        const {rulesMatchedInfo} = await chrome.declarativeNetRequest.getMatchedRules();
        return [{id: rulesMatchedInfo.find(info => info.tabId >= 0).tabId, url: ${JSON.stringify(site + '/')}}];
      };
    }`}, popupSid);
    const popupEval = async expression => {
      const result = await cdp.send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true}, popupSid);
      if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    const loaded = cdp.waitForEvent('Page.loadEventFired', (_, sid) => sid === popupSid);
    await cdp.send('Page.navigate', {url: 'chrome-extension://' + id + '/popup.html'}, popupSid);
    await loaded;
    for (let i = 0; !(await popupEval("document.querySelector('#count').textContent")); i++) {
      if (i > 100) throw Error('Popup block count not shown: ' + await popupEval('document.body.innerText'));
      await delay(50);
    }
    const popup = await popupEval(`({
      count: document.querySelector('#count').textContent,
      matches: [...document.querySelectorAll('#matches li')].map(li => li.textContent),
    })`);
    assert.match(popup.count, /\b1\b/, 'one blocked request');
    // The toolbar badge shows Chrome's count of blocked requests for the tab.
    assert.equal(await popupEval(`chrome.declarativeNetRequest.getMatchedRules().then(({rulesMatchedInfo}) =>
      chrome.action.getBadgeText({tabId: rulesMatchedInfo.find(info => info.tabId >= 0).tabId}))`), '1');
    assert.equal(popup.matches.length, 2, JSON.stringify(popup.matches));
    assert.ok(popup.matches.some(text => text.includes('||custom-block.test^')));
    assert.ok(popup.matches.some(text => text.includes('@@||' + BLOCKED_HOSTS[0] + '^')));
    await cdp.send('Browser.grantPermissions', {origin: 'chrome-extension://' + id,
      permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite']});
    await popupEval("document.querySelector('#copy').click()");
    for (let i = 0; (await popupEval("document.querySelector('#status').dataset.state")) !== 'copied'; i++) {
      if (i > 100) throw Error('Diagnostics not copied: ' + await popupEval("document.querySelector('#status').textContent"));
      await delay(50);
    }
    const diagnostics = await popupEval('navigator.clipboard.readText()');
    for (const line of ['URL: ' + site + '/', 'Lists: anti-AD (on), EasyList (on), EasyPrivacy (on), EasyList China (on)',
      'Custom rules: 2 active, 1 skipped', 'Blocked on this page: 1']) {
      assert.ok(diagnostics.includes(line), 'diagnostics: ' + line + '\n' + diagnostics);
    }
    console.log('Popup block count, badge, matched rules and diagnostics passed:', JSON.stringify(popup));

    // Pause from the popup, then remove the site from the options page.
    await popupEval("document.querySelector('#toggle').click()");
    for (let i = 0; (await popupEval("document.querySelector('#status').dataset.state")) !== 'changed'; i++) {
      if (i > 100) throw Error('Pause failed');
      await delay(50);
    }
    await cdp.send('Target.closeTarget', {targetId});
    assert.deepEqual(await loadSite(), ['custom-block.test', BLOCKED_HOSTS[0]].sort(), 'paused site loads everything');
    await ctl.navigate(options);
    await ctl.waitFor(`document.querySelector('#paused button')?.dataset.origin === ${JSON.stringify(site)}`);
    await ctl.evaluate("document.querySelector('#paused button').click()");
    await ctl.waitFor("document.querySelector('#paused-status').dataset.state === 'saved' && !document.querySelector('#paused button')");
    assert.deepEqual(await loadSite(), [BLOCKED_HOSTS[0]], 'removed from the paused sites');

    // List switches.
    await ctl.navigate(options);
    await ctl.waitFor(`document.querySelectorAll('#lists input').length === ${LIST_COUNT}`);
    await ctl.evaluate("document.querySelector('#lists input[data-ruleset=easylist]').click()");
    await ctl.waitFor("document.querySelector('#lists-status').dataset.state === 'saved'");
    assert.deepEqual((await ctl.enabledRulesets()).sort(), ['anti_ad', 'easylist_china', 'easyprivacy', 'tracking_params']);

    // Import replaces everything; a bad file is rejected without changes.
    const importFile = async text => ctl.evaluate(`(() => {
      const input = document.querySelector('#import-file');
      const files = new DataTransfer();
      files.items.add(new File([${JSON.stringify(text)}], 'settings.json', {type: 'application/json'}));
      input.files = files.files;
      input.dispatchEvent(new Event('change'));
    })()`);
    await importFile('{"version":1}');
    await ctl.waitFor("document.querySelector('#backup-status').dataset.state === 'error'");
    assert.deepEqual((await ctl.enabledRulesets()).sort(), ['anti_ad', 'easylist_china', 'easyprivacy', 'tracking_params']);
    await importFile(JSON.stringify({format: 'quietpage-settings', version: 1,
      lists: {anti_ad: true, easylist: true, easyprivacy: false, easylist_china: true},
      pausedOrigins: ['https://www.example.com'], customRules: ''}));
    await ctl.waitFor("document.querySelector('#backup-status').dataset.state === 'saved'");
    assert.deepEqual((await ctl.enabledRulesets()).sort(), ['anti_ad', 'easylist', 'easylist_china', 'tracking_params']);
    assert.equal(await ctl.evaluate("document.querySelector('#custom').value"), '');
    const rules = await ctl.evaluate('chrome.declarativeNetRequest.getDynamicRules()');
    // The pause rule, then one strict blocking redirect per enabled list with strict blocking hosts.
    assert.deepEqual(rules.map(rule => rule.action.type === 'redirect' ? 'redirect' : rule.condition.urlFilter),
      ['|https://www.example.com/', 'redirect', 'redirect']);
    assert.deepEqual(await loadSite(), ['custom-block.test'], 'imported settings dropped the custom rules');
    console.log('Paused-site removal, list switches and import passed');
  } finally {
    await ctl.stop();
    await new Promise(r => { server.close(r); server.closeAllConnections(); });
    await rm(work, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
  }
}

/**
 * In-place upgrade from the v0.1.0 release: pause a site with 0.1.0, replace the files in
 * the same folder with the current build and reload the extension, as an update does. The
 * pause must survive (migrated into the settings store), and a list switched off must stay
 * off across a further reload, although Chrome resets rulesets to the manifest defaults.
 */
async function runUpgradeSmoke() {
  const work = await mkdtemp(join(os.tmpdir(), 'quietpage-upgrade-'));
  const oldSource = join(work, 'v0.1.0');
  const extDir = join(work, 'extension');
  const fixture = await startImageFixture();
  const {origin, sibling} = fixture;
  const ctl = createController(extDir, join(work, 'profile'));
  try {
    await mkdir(oldSource);
    const {stdout: archive} = await exec('git', ['archive', '--format=tar', 'v0.1.0'],
      {cwd: repoRoot, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024});
    await writeFile(join(work, 'v0.1.0.tar'), archive);
    await exec('tar', ['-xf', join(work, 'v0.1.0.tar'), '-C', oldSource]);
    for (const list of ['domains.txt', 'easylist.txt']) await cp(join(repoRoot, list), join(oldSource, list));
    await exec(process.execPath, ['build.mjs', '--mode', 'prod', '--domains', 'domains.txt', '--domains', 'easylist.txt', '--out', extDir],
      {cwd: oldSource, env: {...process.env, CARGO_TARGET_DIR: join(repoRoot, 'target'), CARGO_NET_OFFLINE: 'true'}});
    assert.equal(JSON.parse(await readFile(join(extDir, 'manifest.json'), 'utf8')).version, '0.1.0');

    await ctl.start();
    // Pause with the 0.1.0 popup (its text is the only state it exposes).
    await ctl.openPopup(origin);
    await ctl.waitFor("document.querySelector('#toggle').textContent === '暂停此站点'");
    await ctl.evaluate("document.querySelector('#toggle').click()");
    await ctl.waitFor("document.querySelector('#status').textContent.includes('刷新页面后生效')");
    await fixture.check(ctl, origin, true);
    console.log('0.1.0 installed and', origin, 'paused');

    await rm(extDir, {recursive: true, force: true});
    await cp(DEFAULT_DIST_DIR, extDir, {recursive: true, filter: src => !src.includes('_metadata')});
    const version = JSON.parse(await readFile(join(extDir, 'manifest.json'), 'utf8')).version;
    assert.notEqual(version, '0.1.0', 'the current build has a newer version');
    const waitForRulesets = async expected => {
      for (let i = 0; ; i++) {
        let enabled = null;
        try { enabled = (await ctl.enabledRulesets()).sort(); } catch (error) { enabled = error.message; }
        if (JSON.stringify(enabled) === JSON.stringify(expected)) return;
        if (i > 200) {
          const info = await ctl.evaluate("location.href.startsWith('chrome://extensions') ? chrome.developerPrivate.getExtensionsInfo().then(xs => xs.filter(x => x.name === 'Quietpage').map(x => ({state: x.state, version: x.version, disableReasons: x.disableReasons, location: x.location, path: x.prettifiedPath}))) : location.href").catch(e => e.message);
          throw Error(`Enabled rulesets ${JSON.stringify(enabled)}, expected ${JSON.stringify(expected)}; ${JSON.stringify(info)}`);
        }
        await delay(100);
      }
    };
    await ctl.reloadExtension();
    await waitForRulesets(['anti_ad', 'easylist', 'easylist_china', 'easyprivacy', 'tracking_params']);
    await ctl.openPopup(origin);
    await ctl.waitFor("document.querySelector('#toggle').dataset.action === 'resume'");
    const settings = await ctl.evaluate("chrome.storage.local.get('settings').then(items => items.settings)");
    assert.deepEqual(settings.pausedOrigins, [origin]);
    assert.equal(await ctl.evaluate('chrome.runtime.getManifest().version'), version);
    await fixture.check(ctl, origin, true);
    await fixture.check(ctl, sibling, false);
    console.log(`Upgraded to ${version}: pause kept, default lists enabled`);

    await ctl.navigate('chrome-extension://' + await ctl.extensionId() + '/options.html');
    await ctl.waitFor(`document.querySelectorAll('#lists input').length === ${LIST_COUNT}`);
    await ctl.evaluate("document.querySelector('#lists input[data-ruleset=easylist]').click()");
    await ctl.waitFor("document.querySelector('#lists-status').dataset.state === 'saved'");
    await ctl.reloadExtension();
    await delay(500);
    await waitForRulesets(['anti_ad', 'easylist_china', 'easyprivacy', 'tracking_params']);
    await fixture.check(ctl, origin, true);
    console.log('List switch and pause kept across a further reload');

    await ctl.toggle(origin, false);
    await fixture.check(ctl, origin, false);
    console.log('Resume after upgrade passed');
  } finally {
    await ctl.stop();
    await fixture.close();
    await rm(work, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
  }
}

const isMain = Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (!isMain) {
  // Imported for createController (tests/cosmetic/smoke.mjs).
} else if (process.argv.includes('--settings')) {
  await runSettingsSmoke();
} else if (process.argv.includes('--upgrade')) {
  await runUpgradeSmoke();
} else if (process.argv.includes('--partial-failure')) {
  await runPartialFailureSmoke();
} else if (process.argv.includes('--msn')) {
  await runMsnReplay();
} else {
  if (transientInstall) console.log('Session-only CDP install: use pnpm run smoke:persistence for the Chrome restart test.');
  await runDefaultProdSmoke();
  await runScriptedSiteProdSmoke();
}
