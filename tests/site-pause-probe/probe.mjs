import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import crypto from 'node:crypto';
import {existsSync} from 'node:fs';
import {cp, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

import {attachPageSession, closeBrowserCleanly} from '../perf/benchmark.mjs';
import {CdpClient} from '../perf/cdp.mjs';
import {DEFAULT_BROWSER} from '../perf/lib.mjs';

const execFileAsync = promisify(execFile);
const EXT_DIR = fileURLToPath(new URL('./extension', import.meta.url));
const GIF_1X1 = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64',
);

const KNOWN_BROWSERS =
  process.platform === 'linux'
    ? [
        {
          name: 'Chromium',
          candidates: [
            process.env.TEST_BROWSER,
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/usr/bin/google-chrome',
          ].filter(Boolean),
        },
      ]
    : [
        {
          name: 'Edge',
          candidates: [
            process.env.TEST_EDGE_BROWSER,
            'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
            'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
          ].filter(Boolean),
        },
        {
          name: 'Chrome',
          candidates: [
            process.env.TEST_CHROME_BROWSER,
            'C:/Program Files/Google/Chrome/Application/chrome.exe',
            'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
            process.env.LOCALAPPDATA
              ? join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe')
              : null,
          ].filter(Boolean),
        },
      ];

function parseArgs(argv) {
  const opts = {
    browser: null,
    allBrowsers: false,
    legacy: false,
    out: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--browser' && argv[i + 1]) {
      opts.browser = argv[++i];
    } else if (arg === '--all-browsers') {
      opts.allBrowsers = true;
    } else if (arg === '--legacy') {
      opts.legacy = true;
    } else if (arg === '--out' && argv[i + 1]) {
      opts.out = resolve(argv[++i]);
    }
  }
  return opts;
}

function resolveBrowsers(opts) {
  if (opts.browser) {
    return [{name: 'Custom', path: opts.browser, available: existsSync(opts.browser)}];
  }
  if (!opts.allBrowsers) {
    const fallback = process.env.TEST_BROWSER || DEFAULT_BROWSER;
    return [{name: 'Default', path: fallback, available: existsSync(fallback)}];
  }
  return KNOWN_BROWSERS.map((entry) => {
    const found = entry.candidates.find((p) => existsSync(p)) || null;
    return {name: entry.name, path: found, available: Boolean(found)};
  });
}

async function generateSelfSignedCert(certDir) {
  const keyPath = join(certDir, 'key.pem');
  const certPath = join(certDir, 'cert.pem');
  const cnfPath = join(certDir, 'openssl.cnf');
  const cnf = [
    '[req]',
    'distinguished_name=dn',
    'x509_extensions=v3',
    'prompt=no',
    '[dn]',
    'CN=probe.test',
    '[v3]',
    'basicConstraints=CA:FALSE',
    'keyUsage=digitalSignature,keyEncipherment',
    'extendedKeyUsage=serverAuth',
    'subjectAltName=DNS:probe.test,DNS:probe-ad.test',
    '',
  ].join('\n');
  try {
    await writeFile(cnfPath, cnf, 'utf8');
    await execFileAsync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-config',
        cnfPath,
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '1',
      ],
      {windowsHide: true},
    );
    const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
    const spkiDer = crypto.createPublicKey(cert).export({type: 'spki', format: 'der'});
    const spkiHash = crypto.createHash('sha256').update(spkiDer).digest('base64');
    return {ok: true, key, cert, spkiHash, error: null};
  } catch (error) {
    return {ok: false, key: null, cert: null, spkiHash: null, error: error?.message || String(error)};
  }
}

function buildProbePageHtml({protocol, port}) {
  const isDefaultPort =
    (protocol === 'http:' && port === 80) || (protocol === 'https:' && port === 443);
  const portSuffix = isDefaultPort ? '' : `:${port}`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Site Pause Probe (${protocol}//probe.test${portSuffix})</title>
  <script>
    window.__FIRST_SCRIPT_FETCH__ = fetch('/api/feed', {cache: 'no-store'})
      .then((res) => res.json())
      .then((data) => {
        window.__FIRST_SCRIPT_DATA__ = data;
        return data;
      });
  </script>
</head>
<body>
  <main>Loopback probe on ${protocol}//probe.test${portSuffix}</main>
  <img id="ad-img" src="${protocol}//probe-ad.test${portSuffix}/ad.gif" alt="ad">
</body>
</html>`;
}

async function tryCreateLoopbackServer({label, protocol, requestedPort, tls}) {
  if (protocol === 'https:' && !tls?.ok) {
    return {
      label,
      available: false,
      reason: `TLS unavailable: ${tls?.error || 'no certificate'}`,
      async close() {},
    };
  }

  let adHits = 0;
  let feedHits = 0;
  let docHits = 0;
  let actualPort = requestedPort;
  let origin = '';

  const handler = (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const {pathname} = new URL(req.url || '/', 'http://127.0.0.1');

    if (pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (pathname === '/ad.gif') {
      adHits++;
      res.writeHead(200, {'Content-Type': 'image/gif'});
      res.end(GIF_1X1);
      return;
    }
    if (pathname === '/api/feed') {
      feedHits++;
      res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'});
      res.end(
        JSON.stringify({
          sourceOrigin: origin,
          label,
          adBanner: 'promo-slot',
          items: [
            {id: 'c1', kind: 'content'},
            {id: 'a1', kind: 'ad'},
          ],
        }),
      );
      return;
    }
    if (pathname === '/') {
      docHits++;
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(buildProbePageHtml({protocol, port: actualPort}));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  };

  const server =
    protocol === 'https:'
      ? https.createServer({key: tls.key, cert: tls.cert}, handler)
      : http.createServer(handler);
  if (protocol === 'https:') {
    server.on('tlsClientError', (err) => {
      console.error(`[tlsClientError ${label}] ${err?.message || err}`);
    });
  }

  try {
    await new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(requestedPort, '127.0.0.1', () => {
        server.off('error', rejectListen);
        resolveListen();
      });
    });
  } catch (error) {
    return {
      label,
      available: false,
      reason: `Cannot bind 127.0.0.1:${requestedPort} (${error?.code || error?.message})`,
      async close() {},
    };
  }

  actualPort = server.address().port;
  const isDefaultPort =
    (protocol === 'http:' && actualPort === 80) ||
    (protocol === 'https:' && actualPort === 443);
  origin = `${protocol}//probe.test${isDefaultPort ? '' : `:${actualPort}`}`;

  return {
    label,
    protocol,
    port: actualPort,
    origin,
    available: true,
    reason: null,
    resetHits() {
      adHits = 0;
      feedHits = 0;
      docHits = 0;
    },
    getHits() {
      return {docHits, feedHits, adHits};
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    },
  };
}

async function launchProbeBrowser({browserBinary, browserName, extDir, profileDir, spkiHash}) {
  const isBrandedChrome =
    browserName === 'Chrome' || /chrome\.exe$/i.test(browserBinary || '');
  const isLinux = process.platform === 'linux';
  const args = [
    '--headless=new',
    '--disable-gpu',
    ...(isLinux ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    '--no-first-run',
    '--no-default-browser-check',
    '--no-proxy-server',
    '--disable-background-networking',
    '--disable-sync',
    '--metrics-recording-only',
    '--ignore-certificate-errors',
    ...(spkiHash ? [`--ignore-certificate-errors-spki-list=${spkiHash}`] : []),
    '--enable-unsafe-extension-debugging',
    '--remote-debugging-port=0',
    '--host-resolver-rules=MAP * 127.0.0.1',
    `--user-data-dir=${profileDir}`,
    ...(isBrandedChrome
      ? []
      : [`--load-extension=${extDir}`, `--disable-extensions-except=${extDir}`]),
    'about:blank',
  ];

  const proc = spawn(browserBinary, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });

  const stderrChunks = [];
  const wsUrl = await new Promise((resolveWs, rejectWs) => {
    const timer = setTimeout(() => {
      rejectWs(
        new Error(`Browser did not expose DevTools WS in time. stderr:\n${stderrChunks.join('')}`),
      );
    }, 20000);

    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderrChunks.push(text);
      const match = text.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) {
        clearTimeout(timer);
        resolveWs(match[1]);
      }
    });

    proc.once('error', (err) => {
      clearTimeout(timer);
      rejectWs(err);
    });

    proc.once('exit', (code, signal) => {
      clearTimeout(timer);
      rejectWs(
        new Error(
          `Browser exited prematurely (code=${code}, signal=${signal}). stderr:\n${stderrChunks.join('')}`,
        ),
      );
    });
  });

  const cdp = await CdpClient.connect(wsUrl);
  await cdp.send('Security.setIgnoreCertificateErrors', {ignore: true});
  return {proc, cdp};
}

async function evalIn(cdp, sid, expression) {
  const res = await cdp.send(
    'Runtime.evaluate',
    {expression, awaitPromise: true, returnByValue: true},
    sid,
  );
  if (res.exceptionDetails) {
    throw new Error(`Runtime.evaluate failed: ${JSON.stringify(res.exceptionDetails)}`);
  }
  return res.result.value;
}

async function navigate(cdp, sid, url) {
  const loaded = cdp.waitForEvent('Page.loadEventFired', (_, id) => id === sid);
  const res = await cdp.send('Page.navigate', {url}, sid);
  await loaded;
  return res;
}

async function reloadPage(cdp, sid) {
  const loaded = cdp.waitForEvent('Page.loadEventFired', (_, id) => id === sid);
  await cdp.send('Page.reload', {ignoreCache: true}, sid);
  await loaded;
}

async function createExtraPageSession(cdp) {
  const {targetId} = await cdp.send('Target.createTarget', {url: 'about:blank'});
  const {sessionId} = await cdp.send('Target.attachToTarget', {targetId, flatten: true});
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  return sessionId;
}

async function openController(cdp, ctrlSid, extDir) {
  await navigate(cdp, ctrlSid, 'chrome://extensions/');
  let extId = null;
  let loadedViaCdpFallback = false;
  for (let i = 0; i < 15; i++) {
    extId = await evalIn(
      cdp,
      ctrlSid,
      "chrome.developerPrivate.getExtensionsInfo().then(xs => xs.find(x => x.name === 'Site Pause Probe')?.id || null)",
    );
    if (extId) break;
    await delay(100);
  }
  if (!extId && extDir) {
    // Branded Google Chrome 137+ disables --load-extension; fall back to documented CDP Extensions.loadUnpacked.
    try {
      const loaded = await cdp.send('Extensions.loadUnpacked', {path: extDir});
      extId = loaded?.id || null;
      loadedViaCdpFallback = Boolean(extId);
    } catch {
      // handled by assertion below
    }
  }
  assert.ok(extId, 'Temporary extension "Site Pause Probe" was not loaded');

  await navigate(cdp, ctrlSid, `chrome-extension://${extId}/controller.html`);
  for (let i = 0; i < 40; i++) {
    const ready = await evalIn(cdp, ctrlSid, 'Boolean(window.probeApi)');
    if (ready) break;
    await delay(50);
  }
  assert.ok(await evalIn(cdp, ctrlSid, 'Boolean(window.probeApi)'), 'controller.js did not initialize');
  return {extId, loadedViaCdpFallback};
}

async function inspectSite(cdp, pageSid, server, {reload = false} = {}) {
  server.resetHits();
  let navError = null;
  if (reload) {
    await reloadPage(cdp, pageSid);
  } else {
    const navRes = await navigate(cdp, pageSid, `${server.origin}/`);
    navError = navRes?.errorText || null;
  }

  const pageData = await evalIn(
    cdp,
    pageSid,
    `(async () => {
      const data = await window.__FIRST_SCRIPT_FETCH__;
      return {
        href: location.href,
        title: document.title,
        hasFetchPromise: Boolean(window.__FIRST_SCRIPT_FETCH__),
        cleanerInstalled: Boolean(window.__quietpage_PROBE_CLEANER_INSTALLED__),
        cleanedByMainWorld: Boolean(data && data.cleanedByMainWorld),
        hasAdItem: Array.isArray(data?.items) && data.items.some((i) => i.kind === 'ad'),
        hasAdBanner: Boolean(data && 'adBanner' in data),
        itemIds: Array.isArray(data?.items) ? data.items.map((i) => i.id) : [],
      };
    })()`,
  );
  const hits = server.getHits();
  return {
    origin: server.origin,
    label: server.label,
    navError,
    ...pageData,
    dnrBlockedAd: hits.adHits === 0,
    hits,
  };
}

function isActiveResult(r) {
  return (
    r.navError === null &&
    r.hasFetchPromise === true &&
    r.hits.docHits >= 1 &&
    r.hits.feedHits >= 1 &&
    r.dnrBlockedAd === true &&
    r.cleanerInstalled === true &&
    r.cleanedByMainWorld === true &&
    r.hasAdItem === false &&
    r.hasAdBanner === false
  );
}

function isPausedResult(r) {
  return (
    r.navError === null &&
    r.hasFetchPromise === true &&
    r.hits.docHits >= 1 &&
    r.hits.feedHits >= 1 &&
    r.dnrBlockedAd === false &&
    r.hits.adHits >= 1 &&
    r.cleanerInstalled === false &&
    r.cleanedByMainWorld === false &&
    r.hasAdItem === true &&
    r.hasAdBanner === true
  );
}

function summarizeSite(r) {
  return `${r.label}(${r.origin}: docHits=${r.hits.docHits}, feedHits=${r.hits.feedHits}, adHits=${r.hits.adHits}, cleaner=${r.cleanerInstalled}, adItem=${r.hasAdItem})`;
}

function recordResult(results, entry) {
  results.push(entry);
  console.log(`[${entry.status}] ${entry.id}: ${entry.title}`);
  if (entry.status === 'UNTESTED') {
    console.log(`           reason  : ${entry.reason}`);
  } else {
    console.log(`           expected: ${entry.expected}`);
    console.log(`           actual  : ${entry.actual}`);
  }
}

async function runLegacyCounterexample(browserSpec, servers, extTempDir) {
  const profileDir = await mkdtemp(join(os.tmpdir(), 'quietpage-legacy-probe-'));
  let browser = null;
  let pageSid = null;
  let ctrlSid = null;
  const results = [];
  let browserVersion = null;

  try {
    browser = await launchProbeBrowser({
      browserBinary: browserSpec.path,
      browserName: browserSpec.name,
      extDir: extTempDir,
      profileDir,
    });
    browserVersion = await browser.cdp.send('Browser.getVersion');
    pageSid = await attachPageSession(browser.cdp);
    await browser.cdp.send('Security.setIgnoreCertificateErrors', {ignore: true}, pageSid);
    ctrlSid = await createExtraPageSession(browser.cdp);
    await openController(browser.cdp, ctrlSid, extTempDir);

    const ctrlCall = (expr) => evalIn(browser.cdp, ctrlSid, expr);
    for (let i = 0; i < 40; i++) {
      const s = await ctrlCall('window.probeApi.getMatrixState()');
      if (s.scriptRegistered) break;
      await delay(100);
    }

    const {httpAltA, httpAltB} = servers;
    const beforeA = await inspectSite(browser.cdp, pageSid, httpAltA);
    const beforeB = await inspectSite(browser.cdp, pageSid, httpAltB);
    assert.ok(isActiveResult(beforeA) && isActiveResult(beforeB), 'Baseline before legacy pause failed');

    await ctrlCall(`window.probeApi.legacyUnregisterPause(${JSON.stringify(httpAltA.origin)})`);
    const afterA = await inspectSite(browser.cdp, pageSid, httpAltA);
    const afterB = await inspectSite(browser.cdp, pageSid, httpAltB);

    const passed = isPausedResult(afterA) && isActiveResult(afterB);
    recordResult(results, {
      id: 'legacy-unregister-other-port',
      title: 'Legacy counterexample: unregisterContentScripts on portA leaks pause to portB',
      status: passed ? 'PASS' : 'FAIL',
      expected: 'exact origin scope: portA paused, portB STILL blocked by DNR AND STILL cleaned',
      actual: `${summarizeSite(afterA)} | ${summarizeSite(afterB)}`,
      evidence: {afterA, afterB},
    });

    await ctrlCall('window.probeApi.legacyReRegisterAll()');

    return {
      browserName: browserSpec.name,
      browserBinary: browserSpec.path,
      browserVersion,
      mode: 'legacy-counterexample',
      results,
      passedCount: results.filter((r) => r.status === 'PASS').length,
      failedCount: results.filter((r) => r.status === 'FAIL').length,
      untestedCount: results.filter((r) => r.status === 'UNTESTED').length,
    };
  } finally {
    if (browser) await closeBrowserCleanly(browser.proc, browser.cdp);
    if (dirname(resolve(profileDir)) === resolve(os.tmpdir())) {
      await rm(profileDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
    }
  }
}

async function runCandidateMatrixForBrowser(browserSpec, servers, extTempDir, spkiHash) {
  const profileDir = await mkdtemp(join(os.tmpdir(), 'quietpage-matrix-probe-'));
  let browser = null;
  let pageSid = null;
  let ctrlSid = null;
  let browserVersion = null;
  let lastLoadedViaCdpFallback = false;
  const results = [];

  async function startBrowser() {
    browser = await launchProbeBrowser({
      browserBinary: browserSpec.path,
      browserName: browserSpec.name,
      extDir: extTempDir,
      profileDir,
      spkiHash,
    });
    browserVersion = await browser.cdp.send('Browser.getVersion');
    pageSid = await attachPageSession(browser.cdp);
    await browser.cdp.send('Security.setIgnoreCertificateErrors', {ignore: true}, pageSid);
    ctrlSid = await createExtraPageSession(browser.cdp);
    const ctrlInfo = await openController(browser.cdp, ctrlSid, extTempDir);
    lastLoadedViaCdpFallback = ctrlInfo.loadedViaCdpFallback;
  }

  async function stopBrowser() {
    if (!browser) return;
    await closeBrowserCleanly(browser.proc, browser.cdp);
    browser = null;
    pageSid = null;
    ctrlSid = null;
  }

  const ctrlCall = (expr) => evalIn(browser.cdp, ctrlSid, expr);
  const {httpDefault, httpAltA, httpAltB, httpsDefault, httpsAltA} = servers;

  try {
    await startBrowser();

    let initState = null;
    for (let i = 0; i < 40; i++) {
      initState = await ctrlCall('window.probeApi.getMatrixState()');
      if (initState.scriptRegistered) break;
      await delay(100);
    }
    assert.equal(initState.scriptRegistered, true, 'Initial dynamic script registration did not complete');

    // Preflight HTTPS reachability (local AV/TLS inspection may intercept self-signed loopback HTTPS).
    let httpsEnvReason = null;
    const httpsProbeServer = httpsDefault.available
      ? httpsDefault
      : httpsAltA.available
        ? httpsAltA
        : null;
    if (httpsProbeServer) {
      const preflight = await inspectSite(browser.cdp, pageSid, httpsProbeServer);
      if (preflight.hits.docHits === 0 || !preflight.hasFetchPromise) {
        httpsEnvReason = `Host environment intercepted self-signed HTTPS loopback (title=${JSON.stringify(preflight.title)}, navError=${JSON.stringify(preflight.navError)}, docHits=${preflight.hits.docHits})`;
      }
    }

    const httpsDefaultUsable = httpsDefault.available && !httpsEnvReason;
    const httpsAltAUsable = httpsAltA.available && !httpsEnvReason;
    const allAvailableServers = [
      httpDefault,
      httpAltA,
      httpAltB,
      ...(httpsDefaultUsable ? [httpsDefault] : []),
      ...(httpsAltAUsable ? [httpsAltA] : []),
    ].filter((s) => s.available);

    // 1. Baseline: all usable origins active
    const baselineChecks = [];
    for (const srv of allAvailableServers) {
      baselineChecks.push(await inspectSite(browser.cdp, pageSid, srv));
    }
    recordResult(results, {
      id: '1-baseline-all-active',
      title: 'Baseline: all usable origins active (DNR blocks + first-script Response.json() cleaned)',
      status: baselineChecks.every(isActiveResult) ? 'PASS' : 'FAIL',
      expected: 'All usable origins have adHits=0, cleanerInstalled=true, hasAdItem=false',
      actual: baselineChecks.map(summarizeSite).join(' | '),
      evidence: baselineChecks,
    });

    // 2. HTTP default port (port 80) isolation
    if (!httpDefault.available) {
      recordResult(results, {
        id: '2-http-default-port-80',
        title: 'HTTP default port (http://probe.test:80) pause isolation',
        status: 'UNTESTED',
        reason: httpDefault.reason,
      });
    } else {
      const pRes = await ctrlCall(`window.probeApi.setPaused(${JSON.stringify(httpDefault.origin)}, true)`);
      assert.equal(pRes.ok, true);
      const rDefault = await inspectSite(browser.cdp, pageSid, httpDefault);
      const rAltA = await inspectSite(browser.cdp, pageSid, httpAltA);
      const rHttps = httpsDefaultUsable
        ? await inspectSite(browser.cdp, pageSid, httpsDefault)
        : null;
      await ctrlCall(`window.probeApi.setPaused(${JSON.stringify(httpDefault.origin)}, false)`);
      const rResumed = await inspectSite(browser.cdp, pageSid, httpDefault);

      const ok =
        isPausedResult(rDefault) &&
        isActiveResult(rAltA) &&
        (!rHttps || isActiveResult(rHttps)) &&
        isActiveResult(rResumed);
      recordResult(results, {
        id: '2-http-default-port-80',
        title: 'HTTP default port (http://probe.test) pause isolates from HTTP non-default & HTTPS',
        status: ok ? 'PASS' : 'FAIL',
        expected: 'httpDefault paused (excludeMatches http://probe.test:80/*); httpAltA & usable HTTPS stay active; resume restores httpDefault',
        actual: `excludeMatches=${JSON.stringify(pRes.state.storedExcludeMatches)} | ${[rDefault, rAltA, rHttps, rResumed].filter(Boolean).map(summarizeSite).join(' | ')}`,
        evidence: {pauseState: pRes.state, rDefault, rAltA, rHttps, rResumed},
      });
    }

    // 3a. HTTPS default port (port 443) isolation
    if (!httpsDefaultUsable) {
      recordResult(results, {
        id: '3a-https-default-port-443',
        title: 'HTTPS default port (https://probe.test:443) pause isolation',
        status: 'UNTESTED',
        reason: httpsEnvReason || httpsDefault.reason,
      });
    } else {
      const pRes = await ctrlCall(`window.probeApi.setPaused(${JSON.stringify(httpsDefault.origin)}, true)`);
      assert.equal(pRes.ok, true);
      const rDefault = await inspectSite(browser.cdp, pageSid, httpsDefault);
      const rHttpsAlt = httpsAltAUsable
        ? await inspectSite(browser.cdp, pageSid, httpsAltA)
        : null;
      const rHttp = httpDefault.available
        ? await inspectSite(browser.cdp, pageSid, httpDefault)
        : null;
      await ctrlCall(`window.probeApi.setPaused(${JSON.stringify(httpsDefault.origin)}, false)`);
      const rResumed = await inspectSite(browser.cdp, pageSid, httpsDefault);

      const ok =
        isPausedResult(rDefault) &&
        (!rHttpsAlt || isActiveResult(rHttpsAlt)) &&
        (!rHttp || isActiveResult(rHttp)) &&
        isActiveResult(rResumed);
      recordResult(results, {
        id: '3a-https-default-port-443',
        title: 'HTTPS default port (https://probe.test) pause isolates from HTTPS non-default & HTTP',
        status: ok ? 'PASS' : 'FAIL',
        expected: 'httpsDefault paused (docHits>=1, adHits>=1, raw JSON, excludeMatches https://probe.test:443/*); httpsAltA & httpDefault stay active; resume restores httpsDefault',
        actual: `excludeMatches=${JSON.stringify(pRes.state.storedExcludeMatches)} | ${[rDefault, rHttpsAlt, rHttp, rResumed].filter(Boolean).map(summarizeSite).join(' | ')}`,
        evidence: {pauseState: pRes.state, rDefault, rHttpsAlt, rHttp, rResumed},
      });
    }

    // 3b. HTTPS non-default port isolation
    if (!httpsAltAUsable) {
      recordResult(results, {
        id: '3b-https-non-default-port',
        title: 'HTTPS non-default port pause isolation',
        status: 'UNTESTED',
        reason: httpsEnvReason || httpsAltA.reason,
      });
    } else {
      const pRes = await ctrlCall(`window.probeApi.setPaused(${JSON.stringify(httpsAltA.origin)}, true)`);
      assert.equal(pRes.ok, true);
      const rHttpsAlt = await inspectSite(browser.cdp, pageSid, httpsAltA);
      const rHttpsDef = httpsDefaultUsable
        ? await inspectSite(browser.cdp, pageSid, httpsDefault)
        : null;
      const rHttpAlt = await inspectSite(browser.cdp, pageSid, httpAltA);
      await ctrlCall(`window.probeApi.setPaused(${JSON.stringify(httpsAltA.origin)}, false)`);
      const rResumed = await inspectSite(browser.cdp, pageSid, httpsAltA);

      const ok =
        isPausedResult(rHttpsAlt) &&
        (!rHttpsDef || isActiveResult(rHttpsDef)) &&
        isActiveResult(rHttpAlt) &&
        isActiveResult(rResumed);
      recordResult(results, {
        id: '3b-https-non-default-port',
        title: 'HTTPS non-default port pause isolates from HTTPS default port 443 and HTTP',
        status: ok ? 'PASS' : 'FAIL',
        expected: 'httpsAltA paused (docHits>=1, adHits>=1, raw JSON); httpsDefault (443) & httpAltA stay active; resume restores httpsAltA',
        actual: `excludeMatches=${JSON.stringify(pRes.state.storedExcludeMatches)} | ${[rHttpsAlt, rHttpsDef, rHttpAlt, rResumed].filter(Boolean).map(summarizeSite).join(' | ')}`,
        evidence: {pauseState: pRes.state, rHttpsAlt, rHttpsDef, rHttpAlt, rResumed},
      });
    }

    // 3c. HTTPS: pause BOTH default 443 and non-default port on same host, then resume ONLY default 443
    if (!httpsDefaultUsable || !httpsAltAUsable) {
      recordResult(results, {
        id: '3c-https-pause-two-resume-one',
        title: 'HTTPS: pause default 443 + non-default port, resume only 443 -> non-default stays paused',
        status: 'UNTESTED',
        reason: httpsEnvReason || httpsDefault.reason || httpsAltA.reason,
      });
    } else {
      const pDef = await ctrlCall(`window.probeApi.setPaused(${JSON.stringify(httpsDefault.origin)}, true)`);
      const pAlt = await ctrlCall(`window.probeApi.setPaused(${JSON.stringify(httpsAltA.origin)}, true)`);
      assert.equal(pDef.ok && pAlt.ok, true);
      const bothDef = await inspectSite(browser.cdp, pageSid, httpsDefault);
      const bothAlt = await inspectSite(browser.cdp, pageSid, httpsAltA);
      const bothHttp = httpDefault.available
        ? await inspectSite(browser.cdp, pageSid, httpDefault)
        : null;

      // Resume ONLY default 443; non-default HTTPS port must remain paused
      const resDef = await ctrlCall(`window.probeApi.setPaused(${JSON.stringify(httpsDefault.origin)}, false)`);
      assert.equal(resDef.ok, true);
      const afterDef = await inspectSite(browser.cdp, pageSid, httpsDefault);
      const afterAlt = await inspectSite(browser.cdp, pageSid, httpsAltA);

      // Clean up non-default HTTPS pause
      await ctrlCall(`window.probeApi.setPaused(${JSON.stringify(httpsAltA.origin)}, false)`);

      const ok =
        isPausedResult(bothDef) &&
        isPausedResult(bothAlt) &&
        (!bothHttp || isActiveResult(bothHttp)) &&
        resDef.state.consistent &&
        isActiveResult(afterDef) &&
        isPausedResult(afterAlt);
      recordResult(results, {
        id: '3c-https-pause-two-resume-one',
        title: 'HTTPS: pause default 443 + non-default port, resume only 443 -> non-default stays paused',
        status: ok ? 'PASS' : 'FAIL',
        expected: 'Both HTTPS origins paused (docHits>=1, adHits>=1, raw JSON); after resuming only 443, 443 is active (adHits=0, cleaned) while non-default HTTPS port stays paused (adHits>=1, raw JSON)',
        actual: `bothPaused(${summarizeSite(bothDef)} | ${summarizeSite(bothAlt)}) -> afterResume443(excludeMatches=${JSON.stringify(resDef.state.storedExcludeMatches)}, ${summarizeSite(afterDef)} | ${summarizeSite(afterAlt)})`,
        evidence: {bothPausedState: pAlt.state, bothDef, bothAlt, bothHttp, afterResumeState: resDef.state, afterDef, afterAlt},
      });
    }

    // 4a. HTTP non-default port isolation
    {
      const pRes = await ctrlCall(`window.probeApi.setPaused(${JSON.stringify(httpAltA.origin)}, true)`);
      assert.equal(pRes.ok, true);
      const rA = await inspectSite(browser.cdp, pageSid, httpAltA);
      const rB = await inspectSite(browser.cdp, pageSid, httpAltB);
      const rDef = httpDefault.available
        ? await inspectSite(browser.cdp, pageSid, httpDefault)
        : null;
      await ctrlCall(`window.probeApi.setPaused(${JSON.stringify(httpAltA.origin)}, false)`);
      const rAResumed = await inspectSite(browser.cdp, pageSid, httpAltA);

      const ok =
        isPausedResult(rA) &&
        isActiveResult(rB) &&
        (!rDef || isActiveResult(rDef)) &&
        isActiveResult(rAResumed);
      recordResult(results, {
        id: '4a-http-non-default-port',
        title: 'HTTP non-default port pause isolates from sibling port and default port 80',
        status: ok ? 'PASS' : 'FAIL',
        expected: 'httpAltA paused; httpAltB & httpDefault stay active; resume restores httpAltA',
        actual: `excludeMatches=${JSON.stringify(pRes.state.storedExcludeMatches)} | ${[rA, rB, rDef, rAResumed].filter(Boolean).map(summarizeSite).join(' | ')}`,
        evidence: {pauseState: pRes.state, rA, rB, rDef, rAResumed},
      });
    }

    // 5a. Same host: pause TWO origins simultaneously (httpAltA + httpAltB)
    const pTwoA = await ctrlCall(`window.probeApi.setPaused(${JSON.stringify(httpAltA.origin)}, true)`);
    const pTwoB = await ctrlCall(`window.probeApi.setPaused(${JSON.stringify(httpAltB.origin)}, true)`);
    assert.equal(pTwoA.ok && pTwoB.ok, true);
    const twoA = await inspectSite(browser.cdp, pageSid, httpAltA);
    const twoB = await inspectSite(browser.cdp, pageSid, httpAltB);
    const twoDef = httpDefault.available
      ? await inspectSite(browser.cdp, pageSid, httpDefault)
      : null;
    recordResult(results, {
      id: '5a-pause-two-origins-same-host',
      title: 'Pause two origins on same host (httpAltA + httpAltB) while third origin stays active',
      status:
        isPausedResult(twoA) && isPausedResult(twoB) && (!twoDef || isActiveResult(twoDef))
          ? 'PASS'
          : 'FAIL',
      expected: 'Both httpAltA and httpAltB paused; httpDefault (port 80) stays active',
      actual: `excludeMatches=${JSON.stringify(pTwoB.state.storedExcludeMatches)} | ${[twoA, twoB, twoDef].filter(Boolean).map(summarizeSite).join(' | ')}`,
      evidence: {state: pTwoB.state, twoA, twoB, twoDef},
    });

    // 5b. Resume ONLY ONE of the two paused origins (resume httpAltA, keep httpAltB paused)
    const resumeOne = await ctrlCall(`window.probeApi.setPaused(${JSON.stringify(httpAltA.origin)}, false)`);
    assert.equal(resumeOne.ok, true);
    const partialA = await inspectSite(browser.cdp, pageSid, httpAltA);
    const partialB = await inspectSite(browser.cdp, pageSid, httpAltB);
    recordResult(results, {
      id: '5b-resume-one-of-two-origins',
      title: 'Resume only httpAltA while httpAltB remains paused on the same host',
      status:
        resumeOne.state.consistent && isActiveResult(partialA) && isPausedResult(partialB)
          ? 'PASS'
          : 'FAIL',
      expected: 'httpAltA back to active (adHits=0, cleaned); httpAltB STILL paused (adHits=1, raw JSON)',
      actual: `excludeMatches=${JSON.stringify(resumeOne.state.storedExcludeMatches)} | ${summarizeSite(partialA)} | ${summarizeSite(partialB)}`,
      evidence: {state: resumeOne.state, partialA, partialB},
    });

    // 5c. Browser restart after partial resume (httpAltA active, httpAltB still paused)
    await stopBrowser();
    await startBrowser();
    if (lastLoadedViaCdpFallback) {
      recordResult(results, {
        id: '5c-restart-after-partial-resume',
        title: 'Browser restart preserves partial resume (httpAltA active, httpAltB still paused)',
        status: 'UNTESTED',
        reason: `${browserVersion?.product || browserSpec.name} disables --load-extension; CDP Extensions.loadUnpacked is session-only and does not persist unpacked extension state across browser restart`,
      });
    } else {
      const stateAfterRestart = await ctrlCall('window.probeApi.getMatrixState()');
      const postRestartA = await inspectSite(browser.cdp, pageSid, httpAltA);
      const postRestartB = await inspectSite(browser.cdp, pageSid, httpAltB);
      const postRestartDef = httpDefault.available
        ? await inspectSite(browser.cdp, pageSid, httpDefault)
        : null;
      recordResult(results, {
        id: '5c-restart-after-partial-resume',
        title: 'Browser restart preserves partial resume (httpAltA active, httpAltB still paused)',
        status:
          stateAfterRestart.consistent &&
          isActiveResult(postRestartA) &&
          isPausedResult(postRestartB) &&
          (!postRestartDef || isActiveResult(postRestartDef))
            ? 'PASS'
            : 'FAIL',
        expected: 'consistent=true, httpAltA & httpDefault stay active and httpAltB stays paused across restart',
        actual: `consistent=${stateAfterRestart.consistent}, excludeMatches=${JSON.stringify(stateAfterRestart.storedExcludeMatches)} | ${[postRestartA, postRestartB, postRestartDef].filter(Boolean).map(summarizeSite).join(' | ')}`,
        evidence: {state: stateAfterRestart, postRestartA, postRestartB, postRestartDef},
      });
    }

    // Clear all pauses before mid-way failure tests
    await ctrlCall('window.probeApi.clearAllPauses()');

    // 6a. Mid-way failure between DNR write and scripting excludeMatches update -> automatic rollback
    const failRollback = await ctrlCall(
      `window.probeApi.setPaused(${JSON.stringify(httpAltA.origin)}, true, {failScriptStep: true, skipRollback: false})`,
    );
    const pageAfterRollback = await inspectSite(browser.cdp, pageSid, httpAltA);
    recordResult(results, {
      id: '6a-midway-failure-rollback',
      title: 'Mid-way failure between DNR write and scripting update -> automatic rollback',
      status:
        failRollback.ok === false &&
        failRollback.rolledBack === true &&
        failRollback.state.consistent === true &&
        failRollback.state.pausedOrigins.length === 0 &&
        isActiveResult(pageAfterRollback)
          ? 'PASS'
          : 'FAIL',
      expected: 'Error returned, DNR rolled back, consistent=true, httpAltA remains blocked & cleaned',
      actual: `ok=${failRollback.ok}, rolledBack=${failRollback.rolledBack}, consistent=${failRollback.state.consistent} | ${summarizeSite(pageAfterRollback)}`,
      evidence: {failRollback, pageAfterRollback},
    });

    // 6b. Mid-way crash without rollback -> split-brain observed -> reconcile() converges
    const failCrash = await ctrlCall(
      `window.probeApi.setPaused(${JSON.stringify(httpAltA.origin)}, true, {failScriptStep: true, skipRollback: true})`,
    );
    const splitBrainA = await inspectSite(browser.cdp, pageSid, httpAltA);
    const reconciled = await ctrlCall('window.probeApi.reconcile()');
    const afterReconcileA = await inspectSite(browser.cdp, pageSid, httpAltA, {reload: true});
    const afterReconcileB = await inspectSite(browser.cdp, pageSid, httpAltB);
    recordResult(results, {
      id: '6b-midway-crash-reconcile',
      title: 'Mid-way crash leaving split-brain (DNR paused, excludeMatches missing) -> reconcile()',
      status:
        failCrash.state.consistent === false &&
        splitBrainA.dnrBlockedAd === false &&
        splitBrainA.hasAdItem === false &&
        reconciled.consistent === true &&
        isPausedResult(afterReconcileA) &&
        isActiveResult(afterReconcileB)
          ? 'PASS'
          : 'FAIL',
      expected: 'Split-brain live (adHits=1, still cleaned); reconcile() converges excludeMatches -> httpAltA fully paused, httpAltB stays active',
      actual: `before(consistent=${failCrash.state.consistent}, ${summarizeSite(splitBrainA)}) -> after(consistent=${reconciled.consistent}, excludeMatches=${JSON.stringify(reconciled.storedExcludeMatches)}, ${summarizeSite(afterReconcileA)} | ${summarizeSite(afterReconcileB)})`,
      evidence: {failCrash, splitBrainA, reconciled, afterReconcileA, afterReconcileB},
    });

    return {
      browserName: browserSpec.name,
      browserBinary: browserSpec.path,
      browserVersion,
      mode: 'excludeMatches-candidate',
      results,
      passedCount: results.filter((r) => r.status === 'PASS').length,
      failedCount: results.filter((r) => r.status === 'FAIL').length,
      untestedCount: results.filter((r) => r.status === 'UNTESTED').length,
    };
  } finally {
    await stopBrowser();
    if (dirname(resolve(profileDir)) === resolve(os.tmpdir())) {
      await rm(profileDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const browsers = resolveBrowsers(opts);
  const certDir = await mkdtemp(join(os.tmpdir(), 'quietpage-probe-cert-'));
  const extTempDir = await mkdtemp(join(os.tmpdir(), 'quietpage-site-pause-ext-'));
  await cp(EXT_DIR, extTempDir, {recursive: true});

  const tls = opts.legacy ? {ok: false, error: 'not needed in legacy mode'} : await generateSelfSignedCert(certDir);

  const servers = {
    httpDefault: opts.legacy
      ? {label: 'httpDefault', available: false, reason: 'not needed in legacy mode', async close() {}}
      : await tryCreateLoopbackServer({label: 'httpDefault', protocol: 'http:', requestedPort: 80}),
    httpAltA: await tryCreateLoopbackServer({label: 'httpAltA', protocol: 'http:', requestedPort: 0}),
    httpAltB: await tryCreateLoopbackServer({label: 'httpAltB', protocol: 'http:', requestedPort: 0}),
    httpsDefault: opts.legacy
      ? {label: 'httpsDefault', available: false, reason: 'not needed in legacy mode', async close() {}}
      : await tryCreateLoopbackServer({label: 'httpsDefault', protocol: 'https:', requestedPort: 443, tls}),
    httpsAltA: opts.legacy
      ? {label: 'httpsAltA', available: false, reason: 'not needed in legacy mode', async close() {}}
      : await tryCreateLoopbackServer({label: 'httpsAltA', protocol: 'https:', requestedPort: 0, tls}),
  };

  try {
    const browserRuns = [];
    for (const browserSpec of browsers) {
      if (!browserSpec.available) {
        console.log(`\n=== ${browserSpec.name}: UNTESTED (binary not found) ===`);
        browserRuns.push({
          browserName: browserSpec.name,
          browserBinary: browserSpec.path,
          browserVersion: null,
          mode: opts.legacy ? 'legacy-counterexample' : 'excludeMatches-candidate',
          status: 'UNTESTED',
          reason: 'Browser binary not installed in environment',
          results: [],
          passedCount: 0,
          failedCount: 0,
          untestedCount: 1,
        });
        continue;
      }

      console.log(
        `\n=== Running ${opts.legacy ? 'LEGACY COUNTEREXAMPLE' : 'CANDIDATE MATRIX'} on ${browserSpec.name} (${browserSpec.path}) ===`,
      );
      const run = opts.legacy
        ? await runLegacyCounterexample(browserSpec, servers, extTempDir)
        : await runCandidateMatrixForBrowser(browserSpec, servers, extTempDir, tls.spkiHash);
      console.log(
        `--- ${browserSpec.name} (${run.browserVersion?.product || 'unknown'}): ${run.passedCount} PASS, ${run.failedCount} FAIL, ${run.untestedCount} UNTESTED ---`,
      );
      browserRuns.push(run);
    }

    const totalPassed = browserRuns.reduce((s, r) => s + r.passedCount, 0);
    const totalFailed = browserRuns.reduce((s, r) => s + r.failedCount, 0);
    const totalUntested = browserRuns.reduce((s, r) => s + r.untestedCount, 0);

    const report = {
      timestamp: new Date().toISOString(),
      mode: opts.legacy ? 'legacy-counterexample' : 'excludeMatches-candidate',
      servers: Object.fromEntries(
        Object.entries(servers).map(([k, v]) => [
          k,
          {available: v.available, origin: v.origin || null, port: v.port || null, reason: v.reason || null},
        ]),
      ),
      totals: {passed: totalPassed, failed: totalFailed, untested: totalUntested},
      browserRuns,
    };

    if (opts.out) {
      await writeFile(opts.out, JSON.stringify(report, null, 2) + '\n', 'utf8');
    }

    console.log(
      `\nOverall (${report.mode}): ${totalPassed} PASS, ${totalFailed} FAIL, ${totalUntested} UNTESTED.`,
    );

    if (totalFailed > 0 || totalPassed === 0) {
      process.exitCode = 1;
    }
  } finally {
    await Promise.all(Object.values(servers).map((s) => s.close()));
    if (dirname(resolve(certDir)) === resolve(os.tmpdir())) {
      await rm(certDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
    }
    if (dirname(resolve(extTempDir)) === resolve(os.tmpdir())) {
      await rm(extTempDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
    }
  }
}

await main();
