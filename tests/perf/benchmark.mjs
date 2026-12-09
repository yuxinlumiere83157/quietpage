import {createHash} from 'node:crypto';
import http from 'node:http';
import {pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import {access, copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile} from 'node:fs/promises';
import os from 'node:os';
import {join, resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';

import {compareAscii, createDeterministicZip} from '../../scripts/zip.mjs';
import {CdpClient} from './cdp.mjs';
import {
  ALLOWED_HOST,
  BLOCKED_HOSTS,
  PAGE_HOST,
  buildInterleavedSchedule,
  computePairedSummary,
  formatReport,
  matchPatternCoversUrl,
  parseCliArgs,
  round2,
  summarizeLaunchWarmNavs,
  summarizeMetric,
  verifyNavigationResult,
} from './lib.mjs';
import {killProcessTreeWindows, sampleWindowsProcessTreeMemory} from './win-memory.mjs';

// Valid 43-byte 1x1 transparent GIF
const GIF_1X1 = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64',
);
const JSON_OK = Buffer.from('{"ok":true}');

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function printUsage() {
  console.log(`Usage: node tests/perf/benchmark.mjs [options]

Optional Windows local browser performance baseline for Quietpage.
Compares the same browser on the same offline page: no-extension (baseline) vs dist (extension).

Options:
  --rule-cost             Compare loaded empty vs full rulesets on allowed requests only
  --rounds <n>            Interleaved AB/BA rounds (default: 5, env: PERF_ROUNDS)
  --warm-navs <n>         Warm navigations per launch (default: 3, env: PERF_WARM_NAVS)
  --allowed-requests <n>  Fixed allowed 3p subresources per nav (default: 60, env: PERF_ALLOWED_REQUESTS)
  --blocked-requests <n>  Fixed blocked 3p probe subresources per nav, 0 allowed (default: 4, env: PERF_BLOCKED_REQUESTS)
  --settle-ms <ms>        Delay after nav completion before memory sample (default: 200, env: PERF_SETTLE_MS)
  --browser <path>        Chromium/Edge binary path (env: TEST_BROWSER)
  --dist <dir>            Built extension directory (default: ./dist)
  --expect-version <ver>  Assert manifest.json version matches <ver> (env: PERF_EXPECT_VERSION)
  --candidate-zip <file>  Assert deterministic ZIP hash of dist matches <file> (env: PERF_CANDIDATE_ZIP)
  --json                  Print full JSON report instead of text summary
  --out <file>            Write full JSON report to file
  -h, --help              Show this help
`);
}

async function productionFiles(distDir) {
  const entries = await readdir(distDir, {withFileTypes: true});
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort(compareAscii);
}

export async function inspectDist(distDir, {expectVersion = null, candidateZip = null} = {}) {
  const resolvedDist = resolve(distDir);
  const manifestPath = join(resolvedDist, 'manifest.json');
  const rulesPath = join(resolvedDist, 'anti_ad.json');
  await access(manifestPath);
  await access(rulesPath);

  const fileNames = await productionFiles(resolvedDist);
  const fileRecords = [];
  const zipInputs = [];
  let totalBytes = 0;
  for (const name of fileNames) {
    const filePath = join(resolvedDist, name);
    const data = await readFile(filePath);
    totalBytes += data.length;
    fileRecords.push({
      path: name,
      bytes: data.length,
      sha256: sha256Hex(data),
    });
    zipInputs.push({name, data});
  }

  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (expectVersion && manifest.version !== expectVersion) {
    throw new Error(
      `Extension version mismatch in ${manifestPath}: expected ${expectVersion}, got ${manifest.version}`,
    );
  }

  const {buffer: zipBuffer} = createDeterministicZip(zipInputs);
  const deterministicZipSha256 = sha256Hex(zipBuffer);

  let candidateZipInfo = null;
  if (candidateZip) {
    const zipData = await readFile(candidateZip);
    const zipSha256 = sha256Hex(zipData);
    const matchesDist = zipSha256 === deterministicZipSha256;
    if (!matchesDist) {
      throw new Error(
        `Candidate ZIP hash mismatch: ${candidateZip} (${zipSha256}) !== deterministic dist ZIP (${deterministicZipSha256})`,
      );
    }
    candidateZipInfo = {
      path: resolve(candidateZip),
      bytes: zipData.length,
      sha256: zipSha256,
      matchesDist,
    };
  }

  const hostPermissions = Array.isArray(manifest.host_permissions)
    ? [...manifest.host_permissions].sort()
    : [];
  const staticContentScripts = Array.isArray(manifest.content_scripts)
    ? manifest.content_scripts
    : [];

  const generalSampleUrl = `http://${PAGE_HOST}:80/`;
  const allowedSampleUrl = `http://${ALLOWED_HOST}:80/`;
  for (const pattern of hostPermissions) {
    if (matchPatternCoversUrl(pattern, generalSampleUrl) || matchPatternCoversUrl(pattern, allowedSampleUrl)) {
      throw new Error(`Unexpected host_permission "${pattern}" covers general benchmark page`);
    }
  }
  for (const cs of staticContentScripts) {
    for (const pattern of cs.matches || []) {
      if (matchPatternCoversUrl(pattern, generalSampleUrl) || matchPatternCoversUrl(pattern, allowedSampleUrl)) {
        throw new Error(`Unexpected static content_script match "${pattern}" covers general benchmark page`);
      }
    }
  }

  const rulesRaw = await readFile(rulesPath, 'utf8');
  const rules = JSON.parse(rulesRaw);
  const domainSet = new Set();
  for (const rule of rules) {
    for (const d of rule?.condition?.requestDomains || []) {
      domainSet.add(d);
    }
  }

  // DNR requestDomains includes descendants of every indexed domain.
  const covered = (host) =>
    host.split('.').some((_, index, labels) => domainSet.has(labels.slice(index).join('.')));
  for (const host of BLOCKED_HOSTS) {
    if (!covered(host)) {
      throw new Error(`Expected blocked probe host "${host}" not found in ${rulesPath}`);
    }
  }
  if (covered(ALLOWED_HOST)) {
    throw new Error(`Allowed host "${ALLOWED_HOST}" unexpectedly present in ${rulesPath}`);
  }

  return {
    distDir: resolvedDist,
    manifestName: manifest.name,
    manifestVersion: manifest.version,
    backgroundServiceWorker: manifest.background?.service_worker ?? null,
    hostPermissions,
    staticContentScripts,
    rules: rules.length,
    domains: domainSet.size,
    totalBytes,
    deterministicZipSha256,
    candidateZip: candidateZipInfo,
    files: fileRecords,
  };
}

function buildOfflinePageHtml({navId, port, allowedRequests, blockedRequests}) {
  const tasks = [];
  for (let i = 0; i < allowedRequests; i++) {
    const isFetch = i % 3 === 2;
    tasks.push({
      kind: 'allowed',
      type: isFetch ? 'fetch' : 'img',
      url: `http://${ALLOWED_HOST}:${port}/a/${navId}/${i}.${isFetch ? 'json' : 'gif'}`,
    });
  }
  for (let i = 0; i < blockedRequests; i++) {
    const isFetch = i % 2 === 1;
    const host = BLOCKED_HOSTS[i % BLOCKED_HOSTS.length];
    tasks.push({
      kind: 'blocked',
      type: isFetch ? 'fetch' : 'img',
      url: `http://${host}:${port}/p/${navId}/${i}.${isFetch ? 'json' : 'gif'}`,
    });
  }

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <link rel="icon" href="data:,">
  <title>Quietpage Perf ${navId}</title>
</head>
<body>
  <main id="app">Quietpage Offline Perf Fixture (${navId})</main>
  <div id="media"></div>
  <script>
    (async () => {
      const navId = ${JSON.stringify(navId)};
      const tasks = ${JSON.stringify(tasks)};
      const container = document.getElementById('media');
      let allowedLoaded = 0;
      let allowedFailed = 0;
      let blockedLoaded = 0;
      let blockedFailed = 0;
      const failedUrls = [];

      const runTask = (task) => {
        if (task.type === 'img') {
          return new Promise((resolve) => {
            const img = new Image();
            img.onload = () => {
              if (task.kind === 'allowed') allowedLoaded++;
              else blockedLoaded++;
              resolve();
            };
            img.onerror = () => {
              if (task.kind === 'allowed') allowedFailed++;
              else blockedFailed++;
              failedUrls.push(task.url);
              resolve();
            };
            img.src = task.url;
            container.appendChild(img);
          });
        }
        return fetch(task.url, {cache: 'no-store'})
          .then((res) => {
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.json();
          })
          .then((data) => {
            if (!data || data.ok !== true) throw new Error('bad payload');
            if (task.kind === 'allowed') allowedLoaded++;
            else blockedLoaded++;
          })
          .catch((err) => {
            if (task.kind === 'allowed') allowedFailed++;
            else blockedFailed++;
            failedUrls.push(task.url + ' (' + (err && err.message ? err.message : 'fetch error') + ')');
          });
      };

      const loadDone = new Promise((resolve) => {
        if (document.readyState === 'complete') resolve();
        else window.addEventListener('load', resolve, {once: true});
      });

      await Promise.all([loadDone, ...tasks.map(runTask)]);

      const navEntry = performance.getEntriesByType('navigation')[0];
      const result = {
        done: true,
        navId,
        totalInitiated: tasks.length,
        allowedLoaded,
        allowedFailed,
        blockedLoaded,
        blockedFailed,
        failedUrls,
        domContentLoadedMs: navEntry ? Math.round(navEntry.domContentLoadedEventEnd * 100) / 100 : null,
        loadEventMs: navEntry ? Math.round(navEntry.loadEventEnd * 100) / 100 : null,
      };
      window.__PERF_RESULT__ = result;
      if (typeof window.__perfDone === 'function') {
        window.__perfDone(JSON.stringify(result));
      }
    })();
  </script>
</body>
</html>`;
}

export function createOfflineServer({allowedRequests, blockedRequests}) {
  const counters = new Map();
  let port = 0;

  const ensureCounter = (navId) => {
    let c = counters.get(navId);
    if (!c) {
      c = {docHits: 0, allowedHits: 0, blockedHits: 0, unexpectedHits: 0};
      counters.set(navId, c);
    }
    return c;
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');

    if (url.pathname === '/favicon.ico') {
      res.statusCode = 204;
      res.end();
      return;
    }

    if (url.pathname === '/') {
      const navId = url.searchParams.get('nav') || 'unknown';
      const c = ensureCounter(navId);
      c.docHits++;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      const probe = url.searchParams.has('verify');
      res.end(buildOfflinePageHtml({navId, port, allowedRequests: probe ? 1 : allowedRequests,
        blockedRequests: probe ? 1 : blockedRequests}));
      return;
    }

    const match = url.pathname.match(/^\/(a|p)\/([^/]+)\/\d+\.(gif|json)$/);
    if (match) {
      const [, kind, navId, ext] = match;
      const c = ensureCounter(navId);
      if (kind === 'a') c.allowedHits++;
      else c.blockedHits++;

      if (ext === 'gif') {
        res.setHeader('Content-Type', 'image/gif');
        res.end(GIF_1X1);
      } else {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.end(JSON_OK);
      }
      return;
    }

    const fallback = ensureCounter('__unexpected__');
    fallback.unexpectedHits++;
    res.statusCode = 404;
    res.end('not found');
  });

  return {
    async start() {
      await new Promise((resolveStart) => server.listen(0, '127.0.0.1', resolveStart));
      port = server.address().port;
      return port;
    },
    resetNav(navId) {
      counters.set(navId, {docHits: 0, allowedHits: 0, blockedHits: 0, unexpectedHits: 0});
    },
    getCounts(navId) {
      return counters.get(navId) || {docHits: 0, allowedHits: 0, blockedHits: 0, unexpectedHits: 0};
    },
    getUnexpectedGlobal() {
      return counters.get('__unexpected__')?.unexpectedHits || 0;
    },
    async close() {
      await new Promise((resolveClose) => server.close(resolveClose));
    },
  };
}

async function removeDirWithRetry(dirPath, retries = 8) {
  for (let i = 0; i < retries; i++) {
    try {
      await rm(dirPath, {recursive: true, force: true});
      return;
    } catch {
      await delay(250);
    }
  }
}

export function buildLaunchArgs({browserBinary, distDir, loadExtension, profileDir, live = false}) {
  const hostRules = 'MAP * 127.0.0.1';
  const loadViaCdp = loadExtension && /[\\/]chrome\.exe$/i.test(browserBinary);
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    ...(live ? ['--window-size=1280,900'] : ['--no-proxy-server']),
    '--disable-background-networking',
    '--disable-sync',
    '--metrics-recording-only',
    '--remote-debugging-port=0',
    ...(live ? [] : [`--host-resolver-rules=${hostRules}`]),
    `--user-data-dir=${profileDir}`,
    ...(loadViaCdp
      ? ['--enable-unsafe-extension-debugging']
      : loadExtension
        ? [`--load-extension=${distDir}`, `--disable-extensions-except=${distDir}`]
        : ['--disable-extensions']),
    'about:blank',
  ];
  return {args, loadViaCdp};
}

export async function launchBrowser({browserBinary, distDir, loadExtension, profileDir, live = false}) {
  const {args, loadViaCdp} = buildLaunchArgs({browserBinary, distDir, loadExtension, profileDir, live});

  const tSpawn = performance.now();
  const proc = spawn(browserBinary, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });

  const stderrChunks = [];
  const wsUrl = await new Promise((resolveWs, rejectWs) => {
    const timer = setTimeout(() => {
      rejectWs(new Error(`Browser did not expose DevTools WS in time. stderr:\n${stderrChunks.join('')}`));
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
  if (loadViaCdp) {
    try {
      await cdp.send('Extensions.loadUnpacked', {path:distDir});
    } catch (error) {
      await closeBrowserCleanly(proc, cdp);
      throw error;
    }
  }
  return {proc, cdp, tSpawn};
}

export async function attachPageSession(cdp) {
  const {targetInfos} = await cdp.send('Target.getTargets');
  let pageTarget = targetInfos.find((t) => t.type === 'page');
  if (!pageTarget) {
    const created = await cdp.send('Target.createTarget', {url: 'about:blank'});
    pageTarget = {targetId: created.targetId};
  }
  const {sessionId} = await cdp.send('Target.attachToTarget', {
    targetId: pageTarget.targetId,
    flatten: true,
  });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Runtime.addBinding', {name: '__perfDone'}, sessionId);
  return sessionId;
}

export async function navigateAndAwaitDone(cdp, sessionId, url, navId) {
  const donePromise = cdp.waitForEvent(
    'Runtime.bindingCalled',
    (params, sid) => {
      if (sid !== sessionId || params.name !== '__perfDone') return false;
      try {
        const parsed = JSON.parse(params.payload);
        return parsed.navId === navId;
      } catch {
        return false;
      }
    },
    30000,
  );

  await cdp.send('Page.navigate', {url}, sessionId);
  const {params} = await donePromise;
  return JSON.parse(params.payload);
}

async function navigateToBlank(cdp, sessionId) {
  const loadPromise = cdp.waitForEvent(
    'Page.loadEventFired',
    (_params, sid) => sid === sessionId,
    15000,
  );
  await cdp.send('Page.navigate', {url: 'about:blank'}, sessionId);
  await loadPromise;
}

export async function closeBrowserCleanly(proc, cdp) {
  const exitPromise = new Promise((resolveExit) => {
    if (proc.exitCode !== null) resolveExit();
    else proc.once('exit', resolveExit);
  });

  try {
    await cdp.send('Browser.close', {}, undefined, 5000);
  } catch {
    // fallback below
  }
  cdp.close();

  const exited = await Promise.race([
    exitPromise.then(() => true),
    delay(5000).then(() => false),
  ]);

  if (!exited) {
    await killProcessTreeWindows(proc.pid);
    await Promise.race([exitPromise, delay(3000)]);
  }
}

async function verifyExtensionPostMeasurement({
  cdp,
  sessionId,
  group,
  coldNavId,
  coldUrl,
  port,
  server,
  distStats,
  needDnrProbe,
}) {
  let dnrProbe = null;
  if (needDnrProbe) {
    const navId = coldNavId + '-verify';
    server.resetNav(navId);
    const pageResult = await navigateAndAwaitDone(
      cdp,
      sessionId,
      `http://${PAGE_HOST}:${port}/?nav=${encodeURIComponent(navId)}&verify=1`,
      navId,
    );
    const serverCounts = server.getCounts(navId);
    verifyNavigationResult({
      group,
      navId,
      expectedAllowed: 1,
      expectedBlocked: 1,
      pageResult,
      serverCounts,
    });
    dnrProbe = {
      navId,
      allowedHits: serverCounts.allowedHits,
      blockedHits: serverCounts.blockedHits,
      blockedFailed: pageResult.blockedFailed,
    };
  }

  const extLoad = cdp.waitForEvent('Page.loadEventFired', (_, sid) => sid === sessionId, 15000);
  await cdp.send('Page.navigate', {url: 'chrome://extensions/'}, sessionId);
  await extLoad;
  const infoRes = await cdp.send(
    'Runtime.evaluate',
    {
      expression: `chrome.developerPrivate.getExtensionsInfo().then(xs => xs.filter(x => x.name === ${JSON.stringify(distStats.manifestName)}).map(x => ({id: x.id, name: x.name, version: x.version, state: x.state, location: x.location})))`,
      awaitPromise: true,
      returnByValue: true,
    },
    sessionId,
  );
  const matchedExts = infoRes?.result?.value;
  if (!Array.isArray(matchedExts) || matchedExts.length !== 1) {
    throw new Error(`Could not find unique loaded extension "${distStats.manifestName}": ${JSON.stringify(infoRes)}`);
  }
  const extInfo = matchedExts[0];
  if (extInfo.state !== 'ENABLED') {
    throw new Error(`Loaded extension not ENABLED: ${JSON.stringify(extInfo)}`);
  }
  if (extInfo.version !== distStats.manifestVersion) {
    throw new Error(
      `Loaded extension version mismatch: expected ${distStats.manifestVersion}, got ${extInfo.version}`,
    );
  }

  let siteScripts = null;
  if (group === 'extension' && distStats.backgroundServiceWorker) {
    const popupLoad = cdp.waitForEvent('Page.loadEventFired', (_, sid) => sid === sessionId, 15000);
    await cdp.send('Page.navigate', {url: `chrome-extension://${extInfo.id}/popup.html`}, sessionId);
    await popupLoad;

    const deadline = Date.now() + 3000;
    let runtimeState = null;
    while (true) {
      const stateRes = await cdp.send(
        'Runtime.evaluate',
        {
          expression: `Promise.all([
            chrome.scripting.getRegisteredContentScripts(),
            chrome.declarativeNetRequest.getEnabledRulesets(),
            chrome.declarativeNetRequest.getDynamicRules(),
          ]).then(([scripts, rulesets, dynamicRules]) => ({
            scripts: scripts.map(s => ({
              id: s.id,
              matches: s.matches || [],
              excludeMatches: s.excludeMatches || [],
              js: s.js || [],
              css: s.css || [],
              world: s.world || null,
            })).sort((a, b) => a.id.localeCompare(b.id)),
            rulesets: [...rulesets].sort(),
            dynamicRulesCount: dynamicRules.length,
          }))`,
          awaitPromise: true,
          returnByValue: true,
        },
        sessionId,
      );
      runtimeState = stateRes?.result?.value;
      if (runtimeState && runtimeState.scripts.length > 0) break;
      if (Date.now() >= deadline) break;
      await delay(100);
    }

    if (!runtimeState || !Array.isArray(runtimeState.scripts)) {
      throw new Error(`Could not inspect registered content scripts: ${JSON.stringify(runtimeState)}`);
    }
    if (!runtimeState.rulesets.includes('anti_ad')) {
      throw new Error(`Expected anti_ad ruleset enabled, got: ${JSON.stringify(runtimeState.rulesets)}`);
    }
    if (runtimeState.dynamicRulesCount !== 0) {
      throw new Error(`Expected 0 dynamic pause rules in fresh profile, got: ${runtimeState.dynamicRulesCount}`);
    }

    let generalPageMatched = false;
    for (const script of runtimeState.scripts) {
      for (const pattern of script.matches) {
        if (matchPatternCoversUrl(pattern, coldUrl)) {
          generalPageMatched = true;
          throw new Error(
            `Registered script "${script.id}" pattern "${pattern}" unexpectedly matches general page "${coldUrl}"`,
          );
        }
      }
    }

    const registeredMatches = [...new Set(runtimeState.scripts.flatMap((s) => s.matches))].sort();
    for (const hp of distStats.hostPermissions) {
      if (!registeredMatches.includes(hp)) {
        throw new Error(
          `Expected site script match "${hp}" not registered at runtime: ${JSON.stringify(runtimeState.scripts)}`,
        );
      }
    }

    siteScripts = {
      enabledRulesets: runtimeState.rulesets,
      dynamicRulesCount: runtimeState.dynamicRulesCount,
      registeredScripts: runtimeState.scripts,
      generalPageMatched,
    };
  }

  return {
    extensionInfo: extInfo,
    dnrProbe,
    siteScripts,
  };
}

export async function runSingleLaunch({
  browserBinary,
  distDir,
  distStats,
  group,
  round,
  slot,
  ruleCost,
  loadExtension = ruleCost || group === 'extension',
  idleSeconds = 0,
  port,
  server,
  allowedRequests,
  blockedRequests,
  warmNavs,
  settleMs,
}) {
  const profileDir = await mkdtemp(resolve(os.tmpdir(), `quietpage-perf-${group}-`));
  let proc = null;
  let cdp = null;

  try {
    if (loadExtension) {
      const copy = join(profileDir, 'extension');
      await mkdir(copy);
      for (const file of await productionFiles(distDir)) {
        await copyFile(join(distDir, file), join(copy, file));
      }
      if (ruleCost && group === 'baseline') await writeFile(join(copy, 'anti_ad.json'), '[]');
      distDir = copy;
    }
    const launched = await launchBrowser({browserBinary, distDir, loadExtension, profileDir});
    proc = launched.proc;
    cdp = launched.cdp;

    const browserVersion = await cdp.send('Browser.getVersion');
    const sessionId = await attachPageSession(cdp);

    // 1. Cold start navigation
    const coldNavId = `r${round}-s${slot}-${group}-cold`;
    server.resetNav(coldNavId);
    const coldUrl = `http://${PAGE_HOST}:${port}/?nav=${encodeURIComponent(coldNavId)}`;
    const coldPageResult = await navigateAndAwaitDone(cdp, sessionId, coldUrl, coldNavId);
    const coldStartMs = performance.now() - launched.tSpawn;
    const coldServerCounts = server.getCounts(coldNavId);

    verifyNavigationResult({
      group,
      navId: coldNavId,
      expectedAllowed: allowedRequests,
      expectedBlocked: blockedRequests,
      pageResult: coldPageResult,
      serverCounts: coldServerCounts,
    });

    if (settleMs > 0) await delay(settleMs);
    const coldMemory = await sampleWindowsProcessTreeMemory(proc.pid);

    // 2. Warm navigations in the same browser process & tab
    const warmSamples = [];
    for (let w = 1; w <= warmNavs; w++) {
      await navigateToBlank(cdp, sessionId);
      const warmNavId = `r${round}-s${slot}-${group}-warm${w}`;
      server.resetNav(warmNavId);
      const warmUrl = `http://${PAGE_HOST}:${port}/?nav=${encodeURIComponent(warmNavId)}`;
      const tWarm0 = performance.now();
      const warmPageResult = await navigateAndAwaitDone(cdp, sessionId, warmUrl, warmNavId);
      const warmNavMs = performance.now() - tWarm0;
      const warmServerCounts = server.getCounts(warmNavId);

      verifyNavigationResult({
        group,
        navId: warmNavId,
        expectedAllowed: allowedRequests,
        expectedBlocked: blockedRequests,
        pageResult: warmPageResult,
        serverCounts: warmServerCounts,
      });

      warmSamples.push({
        navId: warmNavId,
        warmNavMs: round2(warmNavMs),
        pageResult: warmPageResult,
        serverCounts: warmServerCounts,
      });
    }

    if (settleMs > 0) await delay(settleMs);
    const warmMemory = await sampleWindowsProcessTreeMemory(proc.pid);

    let idleSample;
    if (idleSeconds > 0) {
      const workers = async () => {
        const {targetInfos} = await cdp.send('Target.getTargets');
        return targetInfos.filter(target => target.type === 'service_worker' &&
          target.url.startsWith('chrome-extension://')).map(target => target.url);
      };
      const before = await workers();
      const start = performance.now();
      await delay(idleSeconds * 1000);
      const after = await workers();
      idleSample = {before, after, elapsedMs: performance.now() - start,
        memory: await sampleWindowsProcessTreeMemory(proc.pid)};
    }

    let postChecks = null;
    if (loadExtension) {
      postChecks = await verifyExtensionPostMeasurement({
        cdp,
        sessionId,
        group,
        coldNavId,
        coldUrl,
        port,
        server,
        distStats,
        needDnrProbe: ruleCost || blockedRequests === 0,
      });
    }

    return {
      round,
      slot,
      group,
      browserVersion,
      cold: {
        navId: coldNavId,
        coldStartMs: round2(coldStartMs),
        pageResult: coldPageResult,
        serverCounts: coldServerCounts,
        memory: coldMemory,
      },
      warm: warmSamples,
      warmSummary: summarizeLaunchWarmNavs(warmSamples),
      warmMemory,
      ...(idleSample && {idleSample}),
      postChecks,
    };
  } finally {
    if (proc && cdp) {
      await closeBrowserCleanly(proc, cdp);
    } else if (proc) {
      await killProcessTreeWindows(proc.pid);
    }
    await removeDirWithRetry(profileDir);
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2), process.env);
  if (opts.help) {
    printUsage();
    return;
  }

  if (process.platform !== 'win32') {
    console.error('This optional local performance test is designed for Windows (win32).');
    process.exitCode = 1;
    return;
  }

  await access(opts.browser);
  const distStats = await inspectDist(opts.distDir, {
    expectVersion: opts.expectVersion,
    candidateZip: opts.candidateZip,
  });
  if (opts.ruleCost) opts.blockedRequests = 0;

  const schedule = buildInterleavedSchedule(opts.rounds);
  const server = createOfflineServer({
    allowedRequests: opts.allowedRequests,
    blockedRequests: opts.blockedRequests,
  });
  const port = await server.start();

  const runs = [];
  let browserVersion = null;

  try {
    for (const step of schedule) {
      if (!opts.json) {
        process.stderr.write(
          `[perf] round ${step.round}/${opts.rounds} slot ${step.slot}/2 (${step.group})...\n`,
        );
      }
      const runResult = await runSingleLaunch({
        browserBinary: opts.browser,
        distDir: opts.distDir,
        distStats,
        group: step.group,
        round: step.round,
        slot: step.slot,
        ruleCost: Boolean(opts.ruleCost),
        port,
        server,
        allowedRequests: opts.allowedRequests,
        blockedRequests: opts.blockedRequests,
        warmNavs: opts.warmNavs,
        settleMs: opts.settleMs,
      });
      if (!browserVersion) {
        browserVersion = runResult.browserVersion;
      } else if (browserVersion.product !== runResult.browserVersion.product) {
        throw new Error(
          `Browser version changed mid-run: ${browserVersion.product} vs ${runResult.browserVersion.product}`,
        );
      }
      runs.push(runResult);
    }
  } finally {
    await server.close();
  }

  if (server.getUnexpectedGlobal() !== 0) {
    throw new Error(`Unexpected global server hits observed: ${server.getUnexpectedGlobal()}`);
  }

  const collectGroup = (groupName) => {
    const groupRuns = runs.filter((r) => r.group === groupName);
    return {
      coldStartMs: summarizeMetric(groupRuns.map((r) => r.cold.coldStartMs)),
      warmNavMs: summarizeMetric(groupRuns.flatMap((r) => r.warm.map((w) => w.warmNavMs))),
      warmNavLaunchMedianMs: summarizeMetric(groupRuns.map((r) => r.warmSummary.median)),
      warmNavLaunchMeanMs: summarizeMetric(groupRuns.map((r) => r.warmSummary.mean)),
      coldWorkingSetMiB: summarizeMetric(groupRuns.map((r) => r.cold.memory.workingSetMiB)),
      coldPrivateMiB: summarizeMetric(groupRuns.map((r) => r.cold.memory.privateMiB)),
      warmWorkingSetMiB: summarizeMetric(groupRuns.map((r) => r.warmMemory.workingSetMiB)),
      warmPrivateMiB: summarizeMetric(groupRuns.map((r) => r.warmMemory.privateMiB)),
      coldProcessCount: summarizeMetric(groupRuns.map((r) => r.cold.memory.processCount)),
      warmProcessCount: summarizeMetric(groupRuns.map((r) => r.warmMemory.processCount)),
    };
  };

  const sumVerification = (groupName) => {
    const groupRuns = runs.filter((r) => r.group === groupName);
    let docHits = 0;
    let allowedHits = 0;
    let blockedHits = 0;
    let blockedVerified = 0;
    for (const r of groupRuns) {
      docHits += r.cold.serverCounts.docHits;
      allowedHits += r.cold.serverCounts.allowedHits;
      blockedHits += r.cold.serverCounts.blockedHits;
      blockedVerified += r.cold.pageResult.blockedFailed;
      for (const w of r.warm) {
        docHits += w.serverCounts.docHits;
        allowedHits += w.serverCounts.allowedHits;
        blockedHits += w.serverCounts.blockedHits;
        blockedVerified += w.pageResult.blockedFailed;
      }
    }
    return {docHits, allowedHits, blockedHits, blockedVerified};
  };

  const pairedSummary = computePairedSummary(runs);

  const extLaunchTemplate = buildLaunchArgs({
    browserBinary: opts.browser,
    distDir: '<tempProfile>/extension',
    loadExtension: true,
    profileDir: '<tempProfile>',
  });
  const baseLaunchTemplate = buildLaunchArgs({
    browserBinary: opts.browser,
    distDir: '<tempProfile>/extension',
    loadExtension: Boolean(opts.ruleCost),
    profileDir: '<tempProfile>',
  });

  const extPostChecks = runs.filter((r) => r.group === 'extension').map((r) => r.postChecks);
  const firstSiteScripts = extPostChecks.find((c) => c?.siteScripts)?.siteScripts || null;
  const siteScriptScope = {
    staticContentScriptCount: distStats.staticContentScripts.length,
    hostPermissions: distStats.hostPermissions,
    registeredScripts: firstSiteScripts ? firstSiteScripts.registeredScripts : [],
    generalPageMatched: firstSiteScripts ? firstSiteScripts.generalPageMatched : false,
    verifiedAcrossExtensionRuns: extPostChecks.filter((c) => c?.siteScripts && !c.siteScripts.generalPageMatched).length,
    totalExtensionRuns: extPostChecks.length,
  };

  const workloadKind = opts.ruleCost
    ? 'rule-cost'
    : opts.blockedRequests === 0
      ? 'all-allowed'
      : 'dnr-blocking';

  const cpus = os.cpus();
  const report = {
    meta: {
      timestamp: new Date().toISOString(),
      os: `${os.type()} ${os.release()} (${os.arch()})`,
      nodeVersion: process.version,
      cpuModel: cpus[0]?.model?.trim() || 'unknown',
      cpuCores: cpus.length,
      totalMemGiB: round2(os.totalmem() / (1024 ** 3)),
      browserBinary: opts.browser,
      browserVersion,
      distStats,
    },
    config: {
      workloadKind,
      ruleCost: Boolean(opts.ruleCost),
      distDir: opts.distDir,
      rounds: opts.rounds,
      warmNavs: opts.warmNavs,
      allowedRequests: opts.allowedRequests,
      blockedRequests: opts.blockedRequests,
      totalRequestsPerNav: 1 + opts.allowedRequests + opts.blockedRequests,
      blockedHostsUsed: BLOCKED_HOSTS.slice(0, Math.min(opts.blockedRequests, BLOCKED_HOSTS.length)),
      settleMs: opts.settleMs,
      executionOrder: schedule.map((s) => `${s.round}:${s.group}`),
      launchArgs: {
        baseline: baseLaunchTemplate.args,
        extension: extLaunchTemplate.args,
        loadViaCdp: extLaunchTemplate.loadViaCdp,
      },
      cachePolicy: {
        coldStartScope:
          'New browser process tree + brand-new temporary --user-data-dir profile + fresh extension directory copy without _metadata; OS filesystem page cache remains warm across launches.',
        httpCache:
          'All offline server responses set Cache-Control: no-store, no-cache, must-revalidate and Pragma: no-cache; fetch() uses cache: "no-store"; warm navs navigate via about:blank between loads.',
        extensionRulesetIndex:
          'Each extension launch copies only production files (excluding _metadata), so browser rebuilds indexed DNR ruleset on cold start; warm navs reuse the in-process indexed ruleset.',
        osPageCache:
          'Not a cold OS reboot: Windows file-system page cache holds browser binaries/DLLs warm across interleaved launches.',
      },
    },
    memorySpec: {
      processScope:
        'Entire browser process tree for the run (root browser PID + all descendant processes: browser, renderer, network/utility, gpu).',
      coldSamplingMoment: `Immediately after the cold navigation finishes (load + all ${opts.allowedRequests + opts.blockedRequests} subresources settled and verified) + ${opts.settleMs}ms settle delay.`,
      warmSamplingMoment: `Immediately after warm navigation #${opts.warmNavs} finishes (load + all ${opts.allowedRequests + opts.blockedRequests} subresources settled and verified) + ${opts.settleMs}ms settle delay.`,
      counters:
        'Win32_Process.WorkingSetSize (Working Set, MiB) and Win32_Process.PrivatePageCount (Private Bytes, MiB), summed across the process tree.',
    },
    verification: {
      totalNavigationsVerified: runs.length * (1 + opts.warmNavs),
      baseline: sumVerification('baseline'),
      extension: sumVerification('extension'),
      siteScriptScope,
      postMeasurementDnrProbesVerified: extPostChecks.filter((c) => c?.dnrProbe?.blockedHits === 0 && c?.dnrProbe?.blockedFailed === 1).length,
    },
    summary: {
      baseline: collectGroup('baseline'),
      extension: collectGroup('extension'),
    },
    pairedSummary,
    runs,
  };

  if (opts.out) {
    await writeFile(opts.out, JSON.stringify(report, null, 2), 'utf8');
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReport(report));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch((err) => {
  console.error('[perf] FAILED:', err);
  process.exitCode = 1;
});
