import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import crypto from 'node:crypto';
import {existsSync} from 'node:fs';
import {cp, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

import {attachPageSession, closeBrowserCleanly} from '../perf/benchmark.mjs';
import {CdpClient} from '../perf/cdp.mjs';
import {BLOCKED_HOSTS, DEFAULT_BROWSER, DEFAULT_DIST_DIR} from '../perf/lib.mjs';

const execFileAsync = promisify(execFile);
const PROBE_AD_HOST = BLOCKED_HOSTS[0];
const MSN_FIXTURE_DIR = fileURLToPath(new URL('../fixtures/sites/msn', import.meta.url));
const GIF_1X1 = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64',
);

function parseArgs(argv) {
  const opts = {
    browser: process.env.TEST_BROWSER || (process.platform === 'linux' ? '/usr/bin/chromium' : DEFAULT_BROWSER),
    distDir: DEFAULT_DIST_DIR,
    out: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--browser' && argv[i + 1]) {
      opts.browser = argv[++i];
    } else if (arg === '--dist' && argv[i + 1]) {
      opts.distDir = resolve(argv[++i]);
    } else if (arg === '--out' && argv[i + 1]) {
      opts.out = resolve(argv[++i]);
    }
  }
  return opts;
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
    `subjectAltName=DNS:probe.test,DNS:unrelated.test,DNS:www.msn.com,DNS:assets.msn.com,DNS:${PROBE_AD_HOST}`,
    '',
  ].join('\n');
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
  return {key, cert, spkiHash};
}

function buildPageHtml({hostname, port, withMsnFeed, msnApiOrigin}) {
  const portSuffix = port === 443 ? '' : `:${port}`;
  const probeUrl = `https://${PROBE_AD_HOST}${portSuffix}/probe.gif`;
  const msnScript = withMsnFeed
    ? `window.__FEED_PROMISE__ = fetch(${JSON.stringify(`${msnApiOrigin}/resolver/api/resolve/v3/config/?expType=AppConfig`)}, {cache: 'no-store'}).then((r) => r.json());`
    : 'window.__FEED_PROMISE__ = Promise.resolve(null);';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Product HTTPS Pause Probe (${hostname}${portSuffix})</title>
  <script>
    window.__PROBE_RESULT__ = new Promise((resolve) => {
      window.__resolveProbe = resolve;
    });
    ${msnScript}
  </script>
</head>
<body>
  <main>HTTPS probe on https://${hostname}${portSuffix}</main>
  <img id="probe-img"
       src="${probeUrl}"
       onload="window.__resolveProbe({loaded: true, failed: false})"
       onerror="window.__resolveProbe({loaded: false, failed: true})"
       alt="probe">
</body>
</html>`;
}

async function createTlsLoopbackServer({label, requestedPort, tls, msnInput, getMsnApiOrigin}) {
  let docHits = 0;
  let probeHits = 0;
  let feedHits = 0;
  const requests = [];
  let actualPort = requestedPort;

  const server = https.createServer({key: tls.key, cert: tls.cert}, (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const hostHeader = (req.headers.host || '').toLowerCase();
    const hostname = hostHeader.split(':')[0] || 'probe.test';
    const {pathname} = new URL(req.url || '/', 'https://127.0.0.1');
    requests.push({host: hostHeader, pathname});

    if (pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (pathname === '/probe.gif') {
      probeHits++;
      res.writeHead(200, {'Content-Type': 'image/gif'});
      res.end(GIF_1X1);
      return;
    }
    if (pathname === '/resolver/api/resolve/v3/config/') {
      feedHits++;
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(JSON.stringify(msnInput));
      return;
    }
    if (pathname === '/' || pathname === '/en-nz') {
      docHits++;
      const withMsnFeed = pathname === '/en-nz';
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(
        buildPageHtml({
          hostname,
          port: actualPort,
          withMsnFeed,
          msnApiOrigin: getMsnApiOrigin(),
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(requestedPort, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  actualPort = server.address().port;

  return {
    label,
    port: actualPort,
    resetHits() {
      docHits = 0;
      probeHits = 0;
      feedHits = 0;
      requests.length = 0;
    },
    getHits() {
      return {docHits, probeHits, feedHits};
    },
    getRequests() {
      return [...requests];
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    },
  };
}

async function launchBrowserWithExtension({browserBinary, extDir, profileDir, spkiHash}) {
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
    `--ignore-certificate-errors-spki-list=${spkiHash}`,
    '--enable-unsafe-extension-debugging',
    '--remote-debugging-port=0',
    '--host-resolver-rules=MAP * 127.0.0.1',
    `--user-data-dir=${profileDir}`,
    `--load-extension=${extDir}`,
    `--disable-extensions-except=${extDir}`,
    'about:blank',
  ];

  const proc = spawn(browserBinary, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });

  const stderrChunks = [];
  const wsUrl = await new Promise((resolveWs, rejectWs) => {
    const timer = setTimeout(() => {
      rejectWs(new Error(`Browser WS timeout. stderr:\n${stderrChunks.join('')}`));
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
      rejectWs(new Error(`Browser exited prematurely (${code}, ${signal}). stderr:\n${stderrChunks.join('')}`));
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

async function reload(cdp, sid) {
  const loaded = cdp.waitForEvent('Page.loadEventFired', (_, id) => id === sid);
  await cdp.send('Page.reload', {ignoreCache: true}, sid);
  await loaded;
}

async function createExtraPageSession(cdp) {
  const {targetId} = await cdp.send('Target.createTarget', {url: 'about:blank'});
  const {sessionId} = await cdp.send('Target.attachToTarget', {targetId, flatten: true});
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Security.setIgnoreCertificateErrors', {ignore: true}, sessionId);
  return sessionId;
}

async function waitForIn(cdp, sid, expr) {
  for (let i = 0; i < 100; i++) {
    if (await evalIn(cdp, sid, expr)) return;
    await delay(50);
  }
  throw new Error(`Condition not reached: ${expr}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  assert.ok(existsSync(opts.browser), `Browser binary not found: ${opts.browser}`);
  assert.ok(existsSync(join(opts.distDir, 'manifest.json')), `Built dist/ not found: ${opts.distDir}`);

  const manifest = JSON.parse(await readFile(join(opts.distDir, 'manifest.json'), 'utf8'));
  const msnInput = JSON.parse(await readFile(join(MSN_FIXTURE_DIR, 'input.json'), 'utf8'));
  const msnExpected = JSON.parse(await readFile(join(MSN_FIXTURE_DIR, 'expected.json'), 'utf8'));

  const certDir = await mkdtemp(join(os.tmpdir(), 'quietpage-prod-https-cert-'));
  const extTempDir = await mkdtemp(join(os.tmpdir(), 'quietpage-prod-https-ext-'));
  const profileDir = await mkdtemp(join(os.tmpdir(), 'quietpage-prod-https-prof-'));
  await cp(opts.distDir, extTempDir, {recursive: true});

  const tls = await generateSelfSignedCert(certDir);
  const httpsDefault = await createTlsLoopbackServer({
    label: 'httpsDefault',
    requestedPort: 443,
    tls,
    msnInput,
    getMsnApiOrigin: () => 'https://assets.msn.com',
  });
  const httpsAlt = await createTlsLoopbackServer({
    label: 'httpsAlt',
    requestedPort: 0,
    tls,
    msnInput,
    getMsnApiOrigin: () => 'https://assets.msn.com',
  });

  let browser = null;
  try {
    browser = await launchBrowserWithExtension({
      browserBinary: opts.browser,
      extDir: extTempDir,
      profileDir,
      spkiHash: tls.spkiHash,
    });
    const browserVersion = await browser.cdp.send('Browser.getVersion');
    const pageSid = await attachPageSession(browser.cdp);
    await browser.cdp.send('Security.setIgnoreCertificateErrors', {ignore: true}, pageSid);
    const popupSid = await createExtraPageSession(browser.cdp);

    // Discover loaded product extension ID
    await navigate(browser.cdp, popupSid, 'chrome://extensions/');
    let extId = null;
    for (let i = 0; i < 30; i++) {
      extId = await evalIn(
        browser.cdp,
        popupSid,
        "chrome.developerPrivate.getExtensionsInfo().then(xs => xs.find(x => x.name === 'Quietpage')?.id || null)",
      );
      if (extId) break;
      await delay(100);
    }
    assert.ok(extId, 'Product extension "Quietpage" did not load');

    async function openProductPopup(tabUrl) {
      const {identifier} = await browser.cdp.send(
        'Page.addScriptToEvaluateOnNewDocument',
        {
          source: `if (location.protocol === 'chrome-extension:') {
            chrome.tabs.query = async () => [{ url: ${JSON.stringify(tabUrl)} }];
          }`,
        },
        popupSid,
      );
      try {
        await navigate(browser.cdp, popupSid, `chrome-extension://${extId}/popup.html`);
      } finally {
        await browser.cdp.send('Page.removeScriptToEvaluateOnNewDocument', {identifier}, popupSid);
      }
      await waitForIn(browser.cdp, popupSid, "!document.querySelector('#toggle').hidden");
    }

    async function readExtensionState() {
      const state = await evalIn(
        browser.cdp,
        popupSid,
        `(async () => {
          const dynamicRules = await chrome.declarativeNetRequest.getDynamicRules();
          const registeredScripts = await chrome.scripting.getRegisteredContentScripts();
          return {
            popupOrigin: document.querySelector('#origin')?.textContent || null,
            popupStatus: document.querySelector('#status')?.textContent || null,
            popupButton: document.querySelector('#toggle')?.textContent || null,
            dynamicRules,
            registeredScripts: registeredScripts.map((s) => ({
              id: s.id,
              matches: s.matches,
              excludeMatches: s.excludeMatches || [],
              world: s.world || 'ISOLATED',
            })),
          };
        })()`,
      );
      return state;
    }

    async function toggleViaPopup(tabUrl, shouldPause) {
      await openProductPopup(tabUrl);
      const expectedBeforeBtn = shouldPause ? '暂停此站点' : '恢复此站点';
      await waitForIn(
        browser.cdp,
        popupSid,
        `document.querySelector('#toggle').textContent === ${JSON.stringify(expectedBeforeBtn)}`,
      );
      const before = await readExtensionState();
      await evalIn(browser.cdp, popupSid, "document.querySelector('#toggle').click()");
      await waitForIn(
        browser.cdp,
        popupSid,
        "document.querySelector('#status').textContent.includes('刷新页面后生效')",
      );
      const after = await readExtensionState();
      return {tabUrlPassedToPopup: tabUrl, before, after};
    }

    async function inspectUrl(url, server, {doReload = false, expectMsnFeed = false} = {}) {
      httpsDefault.resetHits();
      httpsAlt.resetHits();
      let navError = null;
      if (doReload) {
        await reload(browser.cdp, pageSid);
      } else {
        const navRes = await navigate(browser.cdp, pageSid, url);
        navError = navRes?.errorText || null;
      }
      const pageState = await evalIn(
        browser.cdp,
        pageSid,
        `(async () => {
          const probe = await window.__PROBE_RESULT__;
          const feed = await window.__FEED_PROMISE__;
          return {
            origin: location.origin,
            href: location.href,
            title: document.title,
            probe,
            feed,
          };
        })()`,
      );
      const serverHits = server.getHits();
      const apiHits = httpsDefault.getHits().feedHits;
      let msnCleaned = null;
      if (expectMsnFeed) {
        msnCleaned = JSON.stringify(pageState.feed) === JSON.stringify(msnExpected);
      }
      return {
        requestedUrl: doReload ? `reload(${pageState.href})` : url,
        navError,
        actualOrigin: pageState.origin,
        actualHref: pageState.href,
        title: pageState.title,
        probeImgLoaded: pageState.probe.loaded,
        probeImgFailed: pageState.probe.failed,
        serverDocHits: serverHits.docHits,
        serverProbeHits: serverHits.probeHits,
        serverFeedHits: expectMsnFeed ? apiHits : serverHits.feedHits,
        msnCleaned,
        msnRawUnchanged: expectMsnFeed ? JSON.stringify(pageState.feed) === JSON.stringify(msnInput) : null,
      };
    }

    // Wait for background.js startup registration of msn:js and trademe:css
    await openProductPopup('https://www.msn.com/');
    await waitForIn(
      browser.cdp,
      popupSid,
      `chrome.scripting.getRegisteredContentScripts().then(xs => {
        const ids = xs.map(x => x.id);
        return ids.includes('msn:js') && ids.includes('trademe:css');
      })`,
    );

    const altPort = httpsAlt.port;
    const scenarios = [];

    function record(id, title, passed, details) {
      const entry = {id, title, status: passed ? 'PASS' : 'FAIL', details};
      scenarios.push(entry);
      console.log(`[${entry.status}] ${id}: ${title}`);
    }

    // Case 1: Default 443 via product popup
    {
      const baseline = await inspectUrl('https://probe.test/', httpsDefault);
      const pauseOp = await toggleViaPopup(baseline.actualHref, true);
      const afterPauseReload = await inspectUrl('https://probe.test/', httpsDefault, {doReload: true});
      const sameDomainAltPort = await inspectUrl(`https://probe.test:${altPort}/`, httpsAlt);
      const unrelated443 = await inspectUrl('https://unrelated.test/', httpsDefault);
      const unrelatedAlt = await inspectUrl(`https://unrelated.test:${altPort}/`, httpsAlt);
      await inspectUrl('https://probe.test/', httpsDefault); // return tab to probe.test before reload
      const resumeOp = await toggleViaPopup('https://probe.test/', false);
      const afterResumeReload = await inspectUrl('https://probe.test/', httpsDefault, {doReload: true});

      const dnrPaused = pauseOp.after.dynamicRules;
      const ok =
        baseline.actualOrigin === 'https://probe.test' &&
        baseline.serverDocHits === 1 &&
        baseline.serverProbeHits === 0 &&
        pauseOp.after.popupOrigin === 'https://probe.test' &&
        dnrPaused.length === 1 &&
        dnrPaused[0].condition.urlFilter === '|https://probe.test/' &&
        afterPauseReload.serverDocHits === 1 &&
        afterPauseReload.serverProbeHits === 1 &&
        afterPauseReload.probeImgLoaded === true &&
        sameDomainAltPort.actualOrigin === `https://probe.test:${altPort}` &&
        sameDomainAltPort.serverDocHits === 1 &&
        sameDomainAltPort.serverProbeHits === 0 &&
        unrelated443.actualOrigin === 'https://unrelated.test' &&
        unrelated443.serverDocHits === 1 &&
        unrelated443.serverProbeHits === 0 &&
        unrelatedAlt.serverDocHits === 1 &&
        unrelatedAlt.serverProbeHits === 0 &&
        resumeOp.after.dynamicRules.length === 0 &&
        afterResumeReload.serverDocHits === 1 &&
        afterResumeReload.serverProbeHits === 0;

      record(
        'product-popup-https-default-443',
        'Product popup real TLS default 443 (https://probe.test/): pause, reload, isolation, resume',
        ok,
        {
          baseline,
          pauseOp: {
            tabUrlPassedToPopup: pauseOp.tabUrlPassedToPopup,
            popupOrigin: pauseOp.after.popupOrigin,
            popupStatus: pauseOp.after.popupStatus,
            dnrRules: pauseOp.after.dynamicRules,
          },
          afterPauseReload,
          sameDomainAltPort,
          unrelated443,
          unrelatedAlt,
          resumeOp: {
            popupStatus: resumeOp.after.popupStatus,
            dnrRules: resumeOp.after.dynamicRules,
          },
          afterResumeReload,
        },
      );
    }

    // Case 2: Explicit :443 via product popup
    {
      const baseline = await inspectUrl('https://probe.test:443/', httpsDefault);
      // Pass explicit :443 URL to popup to confirm URL().origin normalization too
      const pauseOp = await toggleViaPopup('https://probe.test:443/', true);
      const afterPauseReload = await inspectUrl('https://probe.test:443/', httpsDefault, {doReload: true});
      const afterPauseExplicitNav = await inspectUrl('https://probe.test:443/', httpsDefault);
      const sameDomainAltPort = await inspectUrl(`https://probe.test:${altPort}/`, httpsAlt);
      const unrelated443 = await inspectUrl('https://unrelated.test:443/', httpsDefault);
      await inspectUrl('https://probe.test:443/', httpsDefault);
      const resumeOp = await toggleViaPopup('https://probe.test:443/', false);
      const afterResumeReload = await inspectUrl('https://probe.test:443/', httpsDefault, {doReload: true});

      const dnrPaused = pauseOp.after.dynamicRules;
      const ok =
        baseline.actualOrigin === 'https://probe.test' &&
        baseline.actualHref === 'https://probe.test/' &&
        baseline.serverDocHits === 1 &&
        baseline.serverProbeHits === 0 &&
        pauseOp.after.popupOrigin === 'https://probe.test' &&
        dnrPaused.length === 1 &&
        dnrPaused[0].condition.urlFilter === '|https://probe.test/' &&
        afterPauseReload.serverDocHits === 1 &&
        afterPauseReload.serverProbeHits === 1 &&
        afterPauseExplicitNav.serverDocHits === 1 &&
        afterPauseExplicitNav.serverProbeHits === 1 &&
        sameDomainAltPort.serverDocHits === 1 &&
        sameDomainAltPort.serverProbeHits === 0 &&
        unrelated443.actualOrigin === 'https://unrelated.test' &&
        unrelated443.serverDocHits === 1 &&
        unrelated443.serverProbeHits === 0 &&
        resumeOp.after.dynamicRules.length === 0 &&
        afterResumeReload.serverDocHits === 1 &&
        afterResumeReload.serverProbeHits === 0;

      record(
        'product-popup-https-explicit-443',
        'Product popup real TLS explicit :443 (https://probe.test:443/): normalization, pause, reload, isolation, resume',
        ok,
        {
          baseline,
          pauseOp: {
            tabUrlPassedToPopup: pauseOp.tabUrlPassedToPopup,
            popupOrigin: pauseOp.after.popupOrigin,
            popupStatus: pauseOp.after.popupStatus,
            dnrRules: pauseOp.after.dynamicRules,
          },
          afterPauseReload,
          afterPauseExplicitNav,
          sameDomainAltPort,
          unrelated443,
          resumeOp: {
            popupStatus: resumeOp.after.popupStatus,
            dnrRules: resumeOp.after.dynamicRules,
          },
          afterResumeReload,
        },
      );
    }

    // Case 3: Non-default HTTPS port via product popup
    {
      const altUrl = `https://probe.test:${altPort}/`;
      const baseline = await inspectUrl(altUrl, httpsAlt);
      const pauseOp = await toggleViaPopup(baseline.actualHref, true);
      const afterPauseReload = await inspectUrl(altUrl, httpsAlt, {doReload: true});
      const sameDomain443 = await inspectUrl('https://probe.test/', httpsDefault);
      const sameDomainExplicit443 = await inspectUrl('https://probe.test:443/', httpsDefault);
      const unrelatedAlt = await inspectUrl(`https://unrelated.test:${altPort}/`, httpsAlt);
      const unrelated443 = await inspectUrl('https://unrelated.test/', httpsDefault);
      await inspectUrl(altUrl, httpsAlt);
      const resumeOp = await toggleViaPopup(altUrl, false);
      const afterResumeReload = await inspectUrl(altUrl, httpsAlt, {doReload: true});

      const dnrPaused = pauseOp.after.dynamicRules;
      const ok =
        baseline.actualOrigin === `https://probe.test:${altPort}` &&
        baseline.serverDocHits === 1 &&
        baseline.serverProbeHits === 0 &&
        pauseOp.after.popupOrigin === `https://probe.test:${altPort}` &&
        dnrPaused.length === 1 &&
        dnrPaused[0].condition.urlFilter === `|https://probe.test:${altPort}/` &&
        afterPauseReload.serverDocHits === 1 &&
        afterPauseReload.serverProbeHits === 1 &&
        sameDomain443.serverDocHits === 1 &&
        sameDomain443.serverProbeHits === 0 &&
        sameDomainExplicit443.serverDocHits === 1 &&
        sameDomainExplicit443.serverProbeHits === 0 &&
        unrelatedAlt.serverDocHits === 1 &&
        unrelatedAlt.serverProbeHits === 0 &&
        unrelated443.serverDocHits === 1 &&
        unrelated443.serverProbeHits === 0 &&
        resumeOp.after.dynamicRules.length === 0 &&
        afterResumeReload.serverDocHits === 1 &&
        afterResumeReload.serverProbeHits === 0;

      record(
        'product-popup-https-non-default-port',
        `Product popup real TLS non-default port (https://probe.test:${altPort}/): pause, reload, isolation, resume`,
        ok,
        {
          baseline,
          pauseOp: {
            tabUrlPassedToPopup: pauseOp.tabUrlPassedToPopup,
            popupOrigin: pauseOp.after.popupOrigin,
            popupStatus: pauseOp.after.popupStatus,
            dnrRules: pauseOp.after.dynamicRules,
          },
          afterPauseReload,
          sameDomain443,
          sameDomainExplicit443,
          unrelatedAlt,
          unrelated443,
          resumeOp: {
            popupStatus: resumeOp.after.popupStatus,
            dnrRules: resumeOp.after.dynamicRules,
          },
          afterResumeReload,
        },
      );
    }

    // Case 4: Dual pause (443 + altPort) -> resume only 443 via product popup
    {
      const altUrl = `https://probe.test:${altPort}/`;
      const p443 = await toggleViaPopup('https://probe.test/', true);
      const pAlt = await toggleViaPopup(altUrl, true);
      const both443 = await inspectUrl('https://probe.test/', httpsDefault);
      const bothExplicit443 = await inspectUrl('https://probe.test:443/', httpsDefault);
      const bothAlt = await inspectUrl(altUrl, httpsAlt);
      const bothUnrelated = await inspectUrl('https://unrelated.test/', httpsDefault);

      const r443 = await toggleViaPopup('https://probe.test/', false);
      const afterResume443 = await inspectUrl('https://probe.test/', httpsDefault);
      const afterResumeExplicit443 = await inspectUrl('https://probe.test:443/', httpsDefault);
      const afterResumeAlt = await inspectUrl(altUrl, httpsAlt);

      const rAlt = await toggleViaPopup(altUrl, false);
      const finalAlt = await inspectUrl(altUrl, httpsAlt);

      const ok =
        p443.after.dynamicRules.length === 1 &&
        pAlt.after.dynamicRules.length === 2 &&
        both443.serverProbeHits === 1 &&
        bothExplicit443.serverProbeHits === 1 &&
        bothAlt.serverProbeHits === 1 &&
        bothUnrelated.serverProbeHits === 0 &&
        r443.after.dynamicRules.length === 1 &&
        r443.after.dynamicRules[0].condition.urlFilter === `|https://probe.test:${altPort}/` &&
        afterResume443.serverProbeHits === 0 &&
        afterResumeExplicit443.serverProbeHits === 0 &&
        afterResumeAlt.serverProbeHits === 1 &&
        rAlt.after.dynamicRules.length === 0 &&
        finalAlt.serverProbeHits === 0;

      record(
        'product-popup-https-dual-pause-resume-443',
        'Product popup real TLS: pause 443 + non-default port, resume only 443 -> non-default stays paused',
        ok,
        {
          bothPausedDnrRules: pAlt.after.dynamicRules,
          both443,
          bothExplicit443,
          bothAlt,
          bothUnrelated,
          afterResume443DnrRules: r443.after.dynamicRules,
          afterResume443,
          afterResumeExplicit443,
          afterResumeAlt,
          finalDnrRules: rAlt.after.dynamicRules,
          finalAlt,
        },
      );
    }

    // Case 5: Product built-in scripted site (https://www.msn.com) over real TLS 443, explicit :443, non-default port, unrelated site
    {
      const msn443Url = 'https://www.msn.com/en-nz';
      const msnExplicit443Url = 'https://www.msn.com:443/en-nz';
      const msnAltUrl = `https://www.msn.com:${altPort}/en-nz`;
      const unrelatedUrl = 'https://unrelated.test/en-nz';

      const base443 = await inspectUrl(msn443Url, httpsDefault, {expectMsnFeed: true});
      const baseAlt = await inspectUrl(msnAltUrl, httpsAlt, {expectMsnFeed: true});
      const baseUnrelated = await inspectUrl(unrelatedUrl, httpsDefault, {expectMsnFeed: true});

      // Pause default 443 via explicit :443 URL in popup
      const pause443 = await toggleViaPopup(msnExplicit443Url, true);
      const msnScriptAfter443Pause = pause443.after.registeredScripts.find((s) => s.id === 'msn:js');

      await inspectUrl(msn443Url, httpsDefault, {expectMsnFeed: true});
      const paused443Reload = await inspectUrl(msn443Url, httpsDefault, {doReload: true, expectMsnFeed: true});
      const pausedExplicit443 = await inspectUrl(msnExplicit443Url, httpsDefault, {expectMsnFeed: true});
      const pausedCheckAlt = await inspectUrl(msnAltUrl, httpsAlt, {expectMsnFeed: true});
      const pausedCheckUnrelated = await inspectUrl(unrelatedUrl, httpsDefault, {expectMsnFeed: true});

      // Also pause altPort -> both paused; then resume only 443 -> altPort remains paused
      const pauseAlt = await toggleViaPopup(msnAltUrl, true);
      const msnScriptBothPaused = pauseAlt.after.registeredScripts.find((s) => s.id === 'msn:js');
      const bothAlt = await inspectUrl(msnAltUrl, httpsAlt, {expectMsnFeed: true});

      const resume443 = await toggleViaPopup(msn443Url, false);
      const msnScriptAfterResume443 = resume443.after.registeredScripts.find((s) => s.id === 'msn:js');
      const afterResume443 = await inspectUrl(msn443Url, httpsDefault, {expectMsnFeed: true});
      const afterResumeAlt = await inspectUrl(msnAltUrl, httpsAlt, {expectMsnFeed: true});

      const resumeAlt = await toggleViaPopup(msnAltUrl, false);
      const msnScriptFinal = resumeAlt.after.registeredScripts.find((s) => s.id === 'msn:js');
      const finalAlt = await inspectUrl(msnAltUrl, httpsAlt, {expectMsnFeed: true});

      const ok =
        base443.serverProbeHits === 0 &&
        base443.msnCleaned === true &&
        baseAlt.serverProbeHits === 0 &&
        baseAlt.msnCleaned === true &&
        baseUnrelated.serverProbeHits === 0 &&
        baseUnrelated.msnRawUnchanged === true &&
        pause443.after.dynamicRules.length === 1 &&
        pause443.after.dynamicRules[0].condition.urlFilter === '|https://www.msn.com/' &&
        JSON.stringify(msnScriptAfter443Pause?.excludeMatches) === JSON.stringify(['https://www.msn.com:443/*']) &&
        paused443Reload.serverProbeHits === 1 &&
        paused443Reload.msnRawUnchanged === true &&
        pausedExplicit443.serverProbeHits === 1 &&
        pausedExplicit443.msnRawUnchanged === true &&
        pausedCheckAlt.serverProbeHits === 0 &&
        pausedCheckAlt.msnCleaned === true &&
        pausedCheckUnrelated.serverProbeHits === 0 &&
        pausedCheckUnrelated.msnRawUnchanged === true &&
        JSON.stringify(msnScriptBothPaused?.excludeMatches) ===
          JSON.stringify(['https://www.msn.com:443/*', `https://www.msn.com:${altPort}/*`].sort()) &&
        bothAlt.serverProbeHits === 1 &&
        bothAlt.msnRawUnchanged === true &&
        JSON.stringify(msnScriptAfterResume443?.excludeMatches) ===
          JSON.stringify([`https://www.msn.com:${altPort}/*`]) &&
        afterResume443.serverProbeHits === 0 &&
        afterResume443.msnCleaned === true &&
        afterResumeAlt.serverProbeHits === 1 &&
        afterResumeAlt.msnRawUnchanged === true &&
        resumeAlt.after.dynamicRules.length === 0 &&
        JSON.stringify(msnScriptFinal?.excludeMatches) === JSON.stringify([]) &&
        finalAlt.serverProbeHits === 0 &&
        finalAlt.msnCleaned === true;

      record(
        'product-popup-scripted-msn-real-tls',
        'Product built-in scripted site (https://www.msn.com) real TLS: DNR + excludeMatches across 443, :443, alt port, unrelated',
        ok,
        {
          base443,
          baseAlt,
          baseUnrelated,
          pause443: {
            dnrRules: pause443.after.dynamicRules,
            msnScript: msnScriptAfter443Pause,
          },
          paused443Reload,
          pausedExplicit443,
          pausedCheckAlt,
          pausedCheckUnrelated,
          bothPaused: {
            dnrRules: pauseAlt.after.dynamicRules,
            msnScript: msnScriptBothPaused,
            bothAlt,
          },
          afterResume443Only: {
            dnrRules: resume443.after.dynamicRules,
            msnScript: msnScriptAfterResume443,
            afterResume443,
            afterResumeAlt,
          },
          finalRestored: {
            dnrRules: resumeAlt.after.dynamicRules,
            msnScript: msnScriptFinal,
            finalAlt,
          },
        },
      );
    }

    const passedCount = scenarios.filter((s) => s.status === 'PASS').length;
    const failedCount = scenarios.filter((s) => s.status === 'FAIL').length;

    const report = {
      timestamp: new Date().toISOString(),
      mode: 'product-popup-real-tls-acceptance',
      extension: {
        name: manifest.name,
        version: manifest.version,
        hostPermissions: manifest.host_permissions || [],
        serviceWorker: manifest.background?.service_worker || null,
      },
      browser: {
        binary: opts.browser,
        version: browserVersion,
      },
      servers: {
        httpsDefault: {port: httpsDefault.port},
        httpsAlt: {port: httpsAlt.port},
        blockedProbeHost: PROBE_AD_HOST,
      },
      totals: {
        passed: passedCount,
        failed: failedCount,
      },
      scenarios,
    };

    if (opts.out) {
      await writeFile(opts.out, JSON.stringify(report, null, 2) + '\n', 'utf8');
    }

    console.log(
      `\nProduct Popup Real-TLS Summary (${browserVersion.product}): ${passedCount} PASS, ${failedCount} FAIL.`,
    );
    if (failedCount > 0) {
      process.exitCode = 1;
    }
  } finally {
    if (browser) await closeBrowserCleanly(browser.proc, browser.cdp);
    await Promise.all([httpsDefault.close(), httpsAlt.close()]);
    for (const dir of [certDir, extTempDir, profileDir]) {
      if (dirname(resolve(dir)) === resolve(os.tmpdir())) {
        await rm(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
      }
    }
  }
}

await main();
